import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { offsetMinutes } from "./time.ts";

/**
 * Limits on messages nobody asked for, and a record of how each one went.
 *
 * Every follow-up that comes due is logged with what these limits make of it, then with whether the bot spoke or stayed
 * quiet. Only the bot's own ideas are ever held: a reminder someone asked for goes out when they asked for it, and one
 * from before this was tracked counts as asked for. Nothing is held until `enforce` is on, so until then this only
 * watches (`pnpm outreach` sums it up).
 *
 * The log has no message text, just a fingerprint to spot repeats: with several users it would be their conversations.
 */

export type OutreachConfig = {
	/** Hold messages outside these limits until they fit. Off by default: they're only logged. */
	enforce?: boolean;
	/** Local hours, start to end, when the bot's own ideas wait. Default [22, 8]. */
	quietHours?: [number, number];
	/** How many of the bot's own ideas may go out in one conversation in a local day. Default 6. */
	perDay?: number;
};

export type HoldReason = "quiet-hours" | "daily-limit";

export type OutreachRecord = { at: string; id: string; conversation: string } & (
	| { event: "due"; asked?: boolean; hold?: HoldReason[]; until?: string }
	| { event: "sent"; chars: number; fingerprint: string; repeat?: true }
	| { event: "silent" }
);

type NewRecord = OutreachRecord extends infer Each ? (Each extends OutreachRecord ? Omit<Each, "at"> : never) : never;

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** Under a day, so a daily reminder worded the same each time isn't a repeat. */
const REPEAT_MS = 20 * HOUR;

const localDay = (at: number, timeZone: string) => Math.floor((at + offsetMinutes(at, timeZone) * 60_000) / DAY);
const localHour = (at: number, timeZone: string) => (((at + offsetMinutes(at, timeZone) * 60_000) % DAY) + DAY) % DAY / HOUR;
const inHours = (hour: number, [start, end]: readonly [number, number]) => (start <= end ? hour >= start && hour < end : hour >= start || hour < end);

/** The next time after `at` when the local clock reads `hour`:00. */
function nextHour(at: number, hour: number, timeZone: string): number {
	const wait = (hour - localHour(at, timeZone) + 24) % 24 || 24;
	const next = at + wait * HOUR;
	// Keep the wall-clock hour when the clocks change in between.
	return next + (offsetMinutes(at, timeZone) - offsetMinutes(next, timeZone)) * 60_000;
}

export class Outreach {
	readonly #file: string;
	readonly #quiet: readonly [number, number];
	readonly #perDay: number;
	readonly #now: () => number;
	readonly enforce: boolean;

	constructor(options: { file: string; config?: OutreachConfig | undefined; now?: (() => number) | undefined }) {
		this.#file = options.file;
		this.#quiet = options.config?.quietHours ?? [22, 8];
		this.#perDay = options.config?.perDay ?? 6;
		this.enforce = options.config?.enforce === true;
		this.#now = options.now ?? Date.now;
		if (this.#quiet.length !== 2 || this.#quiet.some((hour) => !Number.isInteger(hour) || hour < 0 || hour > 23)) throw new Error("config.outreach.quietHours has to be two hours from 0 to 23, like [22, 8].");
		if (!Number.isInteger(this.#perDay) || this.#perDay < 1) throw new Error("config.outreach.perDay has to be a whole number, 1 or more.");
	}

	records(): OutreachRecord[] {
		if (!existsSync(this.#file)) return [];
		return readFileSync(this.#file, "utf8")
			.split("\n")
			.flatMap((line) => {
				try {
					return line === "" ? [] : [JSON.parse(line) as OutreachRecord];
				} catch {
					return [];
				}
			});
	}

	/** A guardrail's bookkeeping must never cost anyone a message. */
	#write(record: NewRecord): void {
		try {
			appendFileSync(this.#file, `${JSON.stringify({ at: new Date(this.#now()).toISOString(), ...record })}\n`, { mode: 0o600 });
		} catch (error) {
			console.error("[pclaw] couldn't log a follow-up", error);
		}
	}

	/** A follow-up came due. Returns when to try again if it should wait. */
	due(item: { id: string; conversation: string; asked?: boolean | undefined; timeZone: string }): number | undefined {
		const at = this.#now();
		const hold: HoldReason[] = [];
		let until: number | undefined;
		try {
			const records = this.records();
			const ideas = new Set(records.flatMap((record) => (record.event === "due" && record.asked === false ? [record.id] : [])));
			const today = new Set(
				records.flatMap((record) =>
					record.event === "sent" && record.conversation === item.conversation && ideas.has(record.id) && localDay(Date.parse(record.at), item.timeZone) === localDay(at, item.timeZone) ? [record.id] : [],
				),
			);
			if (inHours(localHour(at, item.timeZone), this.#quiet)) {
				hold.push("quiet-hours");
				until = nextHour(at, this.#quiet[1], item.timeZone);
			}
			if (today.size >= this.#perDay) {
				hold.push("daily-limit");
				const midnight = nextHour(at, 0, item.timeZone);
				until = inHours(0, this.#quiet) ? nextHour(midnight, this.#quiet[1], item.timeZone) : midnight;
			}
		} catch (error) {
			console.error("[pclaw] couldn't check the follow-up limits, letting it through", error);
			return undefined;
		}
		const idea = item.asked === false;
		this.#write({
			event: "due",
			id: item.id,
			conversation: item.conversation,
			...(item.asked === undefined ? {} : { asked: item.asked }),
			...(hold.length === 0 ? {} : { hold }),
			...(idea && until !== undefined ? { until: new Date(until).toISOString() } : {}),
		});
		return this.enforce && idea ? until : undefined;
	}

	/** How a follow-up ended: what was sent, or undefined for silence. */
	outcome(item: { id: string; conversation: string }, text: string | undefined): void {
		if (text === undefined) return this.#write({ event: "silent", ...item });
		const fingerprint = createHash("sha256").update(text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()).digest("hex").slice(0, 16);
		let repeat = false;
		try {
			const since = this.#now() - REPEAT_MS;
			repeat = this.records().some((record) => record.event === "sent" && record.conversation === item.conversation && record.fingerprint === fingerprint && Date.parse(record.at) > since);
		} catch {
			// Only a note in the log.
		}
		this.#write({ event: "sent", ...item, chars: text.length, fingerprint, ...(repeat ? { repeat: true as const } : {}) });
	}
}

/** What the log says, in a few lines. */
export function summarize(records: readonly OutreachRecord[], enforce: boolean): string {
	// One that was held, or cut off by a restart, comes due more than once.
	const due = new Map<string, Extract<OutreachRecord, { event: "due" }>>();
	for (const record of records) {
		if (record.event !== "due") continue;
		const hold = [...new Set([...(due.get(record.id)?.hold ?? []), ...(record.hold ?? [])])];
		due.set(record.id, { ...record, at: due.get(record.id)?.at ?? record.at, ...(hold.length === 0 ? {} : { hold }) });
	}
	if (due.size === 0) return "No follow-ups have come due since this was turned on.";
	const all = [...due.values()];
	const ideas = all.filter((record) => record.asked === false);
	const sent = records.filter((record) => record.event === "sent");
	const held = (reason: HoldReason) => ideas.filter((record) => record.hold?.includes(reason)).length;
	return [
		`${all.length} follow-ups came due since ${all[0]!.at.slice(0, 10)}: ${ideas.length} the bot's own idea, ${all.filter((record) => record.asked === true).length} asked for, ${all.filter((record) => record.asked === undefined).length} from before this was tracked.`,
		`It sent ${sent.length} and stayed quiet on ${records.filter((record) => record.event === "silent").length}. ${sent.filter((record) => record.repeat).length} repeated something from the last 20 hours.`,
		`Of its own ideas, ${held("quiet-hours")} fell in quiet hours and ${held("daily-limit")} went over the daily limit. ${enforce ? "They were held." : "They went ahead: the limits are only watching."}`,
	].join("\n");
}
