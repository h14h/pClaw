import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { writePrivate } from "./config.ts";
import { offsetMinutes } from "./time.ts";

/**
 * Limits on messages nobody asked for, and a record of how each one went.
 *
 * Every follow-up that comes due is logged with what these limits make of it, then with whether the bot spoke or stayed
 * quiet. Only the bot's own ideas are ever held: a reminder someone asked for goes out when they asked for it, and one
 * from before this was tracked counts as asked for. Nothing is held until `enforce` is on, so until then this only
 * watches (`pnpm outreach` sums it up).
 *
 * What a person is allowed to get is separate, and always enforced: the owner sets the most a bot may do (`maxLevel`),
 * each person picks anything up to it, and the lower one wins. See docs/proactivity.md.
 *
 * The log has no message text, just a fingerprint to spot repeats: with several users it would be their conversations.
 */

/** How much a bot may message someone unasked, quietest first. Reminders people ask for go out at every level. */
export const LEVELS = ["replies", "offers", "check-ins"] as const;
export type Level = (typeof LEVELS)[number];
const lower = (a: Level, b: Level): Level => (LEVELS.indexOf(a) <= LEVELS.indexOf(b) ? a : b);
const higher = (a: Level, b: Level): Level => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);
const isLevel = (value: unknown): value is Level => LEVELS.includes(value as Level);
const isHours = (value: unknown): value is [number, number] => Array.isArray(value) && value.length === 2 && value.every((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23);

/** What one person chose for themselves. Anything missing is the bot's default. */
export type PersonalOutreach = {
	level?: Level;
	/** Their own hours, which always apply. `false` is none at all. */
	quietHours?: [number, number] | false;
	/** Topics not to bring up unasked. */
	muted?: string[];
};

/** One person's choices, in a file of their own. */
export class OutreachSettings {
	readonly file: string;

	constructor(file: string) {
		this.file = file;
	}

	/** A file that can't be read means the quietest level: someone who said stop must not hear from us because of damage. */
	read(): PersonalOutreach {
		if (!existsSync(this.file)) return {};
		try {
			const stored = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, unknown>;
			const { level, quietHours, muted } = stored;
			if ((level !== undefined && !isLevel(level)) || (quietHours !== undefined && quietHours !== false && !isHours(quietHours)) || (muted !== undefined && !(Array.isArray(muted) && muted.every((topic) => typeof topic === "string")))) {
				throw new Error("it has a value that isn't allowed");
			}
			return stored as PersonalOutreach;
		} catch (error) {
			console.error(`[pclaw] couldn't read ${this.file}, so no unasked messages for them`, error);
			return { level: "replies" };
		}
	}

	write(next: PersonalOutreach): void {
		writePrivate(this.file, `${JSON.stringify(next, null, "\t")}\n`);
	}
}

export type OutreachConfig = {
	/** Where people start until they choose. Default "check-ins" with a single owner, "offers" with several users. */
	level?: Level;
	/** The most anyone can choose. Default: the same as where people start, or that default if it's higher. */
	maxLevel?: Level;
	/** Hold messages outside these limits until they fit. Off by default: they're only logged. */
	enforce?: boolean;
	/** Local hours, start to end, when the bot's own ideas wait. Default [22, 8]. */
	quietHours?: [number, number];
	/** How many of the bot's own ideas may go out in one conversation in a local day. Default 6. */
	perDay?: number;
};

export type HoldReason = "level" | "quiet-hours" | "daily-limit";

export type OutreachRecord = { at: string; id: string; conversation: string } & (
	/** `hold` is every limit it was over, and `held` means it really was stopped: dropped for `level`, delayed otherwise. */
	| { event: "due"; asked?: boolean; level?: Level; hold?: HoldReason[]; until?: string; held?: true }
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
	/** Where people start, and the most they can choose. */
	readonly start: Level;
	readonly max: Level;

	constructor(options: { file: string; config?: OutreachConfig | undefined; now?: (() => number) | undefined; defaultLevel?: Level }) {
		const { level, maxLevel } = options.config ?? {};
		for (const each of [level, maxLevel]) if (each !== undefined && !isLevel(each)) throw new Error(`config.outreach.level and maxLevel have to be one of: ${LEVELS.join(", ")}.`);
		const usual = options.defaultLevel ?? "check-ins";
		this.max = maxLevel ?? higher(level ?? usual, usual);
		this.start = level ?? lower(usual, this.max);
		if (lower(this.start, this.max) !== this.start) throw new Error("config.outreach.level is above maxLevel.");
		this.#file = options.file;
		this.#quiet = options.config?.quietHours ?? [22, 8];
		this.#perDay = options.config?.perDay ?? 6;
		this.enforce = options.config?.enforce === true;
		this.#now = options.now ?? Date.now;
		if (!isHours(this.#quiet)) throw new Error("config.outreach.quietHours has to be two hours from 0 to 23, like [22, 8].");
		if (!Number.isInteger(this.#perDay) || this.#perDay < 1) throw new Error("config.outreach.perDay has to be a whole number, 1 or more.");
	}

	/** What the bot may do for someone: their choice, never above the bot's. In a group nobody gets check-ins. */
	levelFor(personal: PersonalOutreach = {}, group = false): Level {
		const level = lower(personal.level ?? this.start, this.max);
		return group ? lower(level, "offers") : level;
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

	/** A follow-up came due. Returns when to try again if it should wait, or "drop" if they don't get check-ins. */
	due(item: { id: string; conversation: string; asked?: boolean | undefined; timeZone: string; personal?: PersonalOutreach; group?: boolean }): number | "drop" | undefined {
		const at = this.#now();
		const idea = item.asked === false;
		const level = this.levelFor(item.personal, item.group);
		const about = { event: "due" as const, id: item.id, conversation: item.conversation, level, ...(item.asked === undefined ? {} : { asked: item.asked }) };
		// Before anything that can fail: "stop" has to hold even when the log can't be read.
		if (idea && level !== "check-ins") {
			this.#write({ ...about, hold: ["level"], held: true });
			return "drop";
		}
		const own = item.personal?.quietHours;
		const quiet = own === false ? undefined : (own ?? this.#quiet);
		const over: { reason: HoldReason; until: number; applies: boolean }[] = [];
		if (quiet !== undefined && inHours(localHour(at, item.timeZone), quiet)) {
			over.push({ reason: "quiet-hours", until: nextHour(at, quiet[1], item.timeZone), applies: this.enforce || own !== undefined });
		}
		try {
			const records = this.records();
			const ideas = new Set(records.flatMap((record) => (record.event === "due" && record.asked === false ? [record.id] : [])));
			const today = new Set(
				records.flatMap((record) =>
					record.event === "sent" && record.conversation === item.conversation && ideas.has(record.id) && localDay(Date.parse(record.at), item.timeZone) === localDay(at, item.timeZone) ? [record.id] : [],
				),
			);
			if (today.size >= this.#perDay) {
				const midnight = nextHour(at, 0, item.timeZone);
				over.push({ reason: "daily-limit", until: quiet !== undefined && inHours(0, quiet) ? nextHour(midnight, quiet[1], item.timeZone) : midnight, applies: this.enforce });
			}
		} catch (error) {
			console.error("[pclaw] couldn't count today's follow-ups, so there's no daily limit for this one", error);
		}
		const applies = idea ? over.filter((each) => each.applies) : [];
		this.#write({
			...about,
			...(over.length === 0 ? {} : { hold: over.map((each) => each.reason) }),
			...(idea && over.length > 0 ? { until: new Date(Math.max(...over.map((each) => each.until))).toISOString() } : {}),
			...(applies.length === 0 ? {} : { held: true as const }),
		});
		return applies.length === 0 ? undefined : Math.max(...applies.map((each) => each.until));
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
export function summarize(records: readonly OutreachRecord[]): string {
	// One that was held, or cut off by a restart, comes due more than once.
	const due = new Map<string, Extract<OutreachRecord, { event: "due" }>>();
	for (const record of records) {
		if (record.event !== "due") continue;
		const hold = [...new Set([...(due.get(record.id)?.hold ?? []), ...(record.hold ?? [])])];
		const held = record.held ?? due.get(record.id)?.held;
		due.set(record.id, { ...record, at: due.get(record.id)?.at ?? record.at, ...(hold.length === 0 ? {} : { hold }), ...(held === undefined ? {} : { held }) });
	}
	if (due.size === 0) return "No follow-ups have come due since this was turned on.";
	const all = [...due.values()];
	const ideas = all.filter((record) => record.asked === false);
	const sent = records.filter((record) => record.event === "sent");
	const held = (reason: HoldReason) => ideas.filter((record) => record.hold?.includes(reason)).length;
	return [
		`${all.length} follow-ups came due since ${all[0]!.at.slice(0, 10)}: ${ideas.length} the bot's own idea, ${all.filter((record) => record.asked === true).length} asked for, ${all.filter((record) => record.asked === undefined).length} from before this was tracked.`,
		`It sent ${sent.length} and stayed quiet on ${records.filter((record) => record.event === "silent").length}. ${sent.filter((record) => record.repeat).length} repeated something from the last 20 hours.`,
		`Of its own ideas, ${held("level")} were dropped because that person doesn't get check-ins, ${held("quiet-hours")} fell in quiet hours, and ${held("daily-limit")} went over the daily limit. ${ideas.filter((record) => record.held && !record.hold?.includes("level")).length} of those were made to wait.`,
	].join("\n");
}
