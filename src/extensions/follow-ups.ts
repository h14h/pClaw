import type { Context } from "@earendil-works/chord/context";
import { bool, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import {
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	type DocumentReader,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { offsetMinutes, stamp } from "../time.ts";

export type Repeat = "daily" | "weekly";
/** `asked`: whether they asked for it, or it was the bot's idea. Missing on ones from before this was tracked. */
type FollowUpItem = { note: string; dueAt: number; repeat?: Repeat; asked?: boolean };

export type TimeZoneResolver = (
	read: DocumentReader,
	conversationId: ConversationId,
	context: Context,
) => Promise<string>;

/** Scheduled follow-ups of one conversation, keyed by the id of the task that will deliver each one. */
export const FollowUps = defineDoc<{ items: Record<string, FollowUpItem> }>({
	kind: "pclaw.follow-ups",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: {} }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/** `heldUntil` is set when the limits on unasked messages made it wait past its time. */
type FollowUpState = { phase: "wait" } | { phase: "fire"; heldUntil?: number };

const DAY = 24 * 60 * 60 * 1000;

/** The next occurrence at the same wall-clock time, across daylight saving changes. */
export function nextOccurrence(dueAt: number, repeat: Repeat, timeZone: string): number {
	const next = dueAt + (repeat === "daily" ? 1 : 7) * DAY;
	return next + (offsetMinutes(dueAt, timeZone) - offsetMinutes(next, timeZone)) * 60_000;
}

export function wakeMessage(note: string, at: number, timeZone: string): string {
	return `[${stamp(at, timeZone)}]\n<follow-up>${note}</follow-up>`;
}

/**
 * Sleeps until a follow-up is due, then hands it to the conversation as a new input. The sleep is stored, so it survives
 * restarts. Cancelling removes the item from the document, and the
 * task ends quietly when it wakes and finds it gone.
 */
/** A hint for a follow-up that came due, or nothing. */
export type FollowUpGuide = (id: string, note: string, timeZone?: string) => Promise<string | undefined>;

/** What someone gets unasked. See src/outreach.ts; without this there are no limits. */
export type FollowUpLimits = {
	/** Why the bot can't schedule a check-in of its own here, or nothing if it can. */
	refusal(read: DocumentReader, conversationId: ConversationId, context: Context): Promise<string | undefined>;
	/**
	 * Asked when one comes due. `until` means wait and ask again, `drop` that it's no longer wanted, and `avoid` is what
	 * they don't want brought up.
	 */
	due(
		item: { id: string; asked?: boolean | undefined; timeZone: string },
		read: DocumentReader,
		conversationId: ConversationId,
		context: Context,
	): Promise<{ until?: number; drop?: true; avoid?: string[] }>;
};

/** Names one firing of a follow-up. Its reply is matched back to it by this. */
export const FOLLOW_UP_REQUEST = "follow-up:";

export function followUpTask(timeZoneOrResolver: string | TimeZoneResolver, guide?: FollowUpGuide, limits?: FollowUpLimits) {
	const resolveTz: TimeZoneResolver =
		typeof timeZoneOrResolver === "function" ? timeZoneOrResolver : async () => timeZoneOrResolver;

	return defineTask<null, FollowUpState, null>({
		name: "pclaw.follow-up",
		version: 1,
		initial: () => ({ phase: "wait" }),
		phases: {
			wait: async (task, runtime, context) => {
				const item = (await runtime.snapshot(FollowUps, runtime.conversationId, context))?.items[task.id];
				await runtime.commit(
					() =>
						item === undefined
							? { status: "terminal", outcome: { status: "completed", result: null } }
							: { status: "sleeping", until: item.dueAt, checkpoint: { phase: "fire" } },
					context,
				);
			},
			fire: async (task, runtime, context) => {
				const item = (await runtime.snapshot(FollowUps, runtime.conversationId, context))?.items[task.id];
				const tz = await resolveTz(runtime, runtime.conversationId, context);
				let dropped = false;
				if (item !== undefined) {
					const id = `${FOLLOW_UP_REQUEST}${task.id}:${item.dueAt}`;
					const verdict = await limits?.due({ id, asked: item.asked, timeZone: tz }, runtime, runtime.conversationId, context);
					const until = verdict?.until;
					if (until !== undefined) {
						await runtime.commit(() => ({ status: "sleeping", until, checkpoint: { phase: "fire", heldUntil: until } }), context);
						return;
					}
					dropped = verdict?.drop === true;
					if (!dropped) {
						const at = Math.max(item.dueAt, task.state.checkpoint.heldUntil ?? 0);
						const conversation = await runtime.conversation(runtime.conversationId, context);
						const avoid = verdict?.avoid ?? [];
						const extra = [
							...(item.asked === false && avoid.length > 0 ? [`They asked you not to bring these up: ${avoid.join("; ")}. If this is about one of them, reply NO_REPLY.`] : []),
							...[await guide?.(id, item.note, tz)].filter((hint) => hint !== undefined),
						];
						await conversation?.submit(
							{
								type: "input",
								content: [wakeMessage(item.note, at, tz), ...extra].join("\n"),
								whenBusy: "followUp",
								// A restart between submitting and committing must not deliver it twice.
								requestId: id,
							},
							context,
						);
					}
				}
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(FollowUps, runtime.conversationId);
					const current = doc.items[task.id];
					if (current?.repeat !== undefined && !dropped) {
						current.dueAt = nextOccurrence(current.dueAt, current.repeat, tz);
						return { status: "running", checkpoint: { phase: "wait" } };
					}
					delete doc.items[task.id];
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, context);
			},
		},
		abort: async (task, runtime, context) => {
			await runtime.commit(async (tx) => {
				delete (await tx.doc(FollowUps, runtime.conversationId)).items[task.id];
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context);
		},
	});
}

/** Schedule a follow-up in a conversation. `task` is the installed extension's. */
export async function addFollowUp(tx: Tx, task: ReturnType<typeof followUpTask>, conversationId: ConversationId, item: FollowUpItem): Promise<TaskId> {
	const id = await tx.createTask(task, null, { ownership: { kind: "conversation" }, background: true });
	(await tx.doc(FollowUps, conversationId)).items[id] = item;
	return id;
}

/** The next `hour`:00 on `weekday` (0 is Sunday) in `timeZone`, at least an hour from `now`. */
export function nextWeekday(now: number, weekday: number, hour: number, timeZone: string): number {
	const HOUR = 60 * 60_000;
	const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	const format = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" });
	// Quarter hours, since some time zones aren't whole hours from UTC.
	for (let at = Math.ceil((now + HOUR) / (HOUR / 4)) * (HOUR / 4); ; at += HOUR / 4) {
		const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
		if (parts.weekday === names[weekday] && Number(parts.hour) === hour && Number(parts.minute) === 0) return at;
	}
}

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

export function followUpsExtension(
	timeZoneOrResolver: string | TimeZoneResolver,
	now: () => number = Date.now,
	guide?: FollowUpGuide,
	limits?: FollowUpLimits,
) {
	const resolveTz: TimeZoneResolver =
		typeof timeZoneOrResolver === "function" ? timeZoneOrResolver : async () => timeZoneOrResolver;
	const FollowUp = followUpTask(resolveTz, guide, limits);
	const extension = defineExtension({
		name: "pclaw.follow-ups",
		tasks: [FollowUp],
		tools: [
			defineTool({
				name: "follow_up",
				description:
					"Schedule a message to yourself that arrives at a set time, so you can check in, remind them, or " +
					"pick a thread back up. Use it for reminders they ask for and for natural follow-ups (how did the " +
					"interview go, did the package arrive). When it's due you'll get the note back and decide what to send.",
				parameters: obj({
					at: str({
						description: "When, as ISO 8601 with a UTC offset, e.g. 2026-10-03T09:00:00-07:00.",
					}),
					note: str({
						description: "What to follow up on, with enough context that it makes sense days from now.",
					}),
					repeat: opt(union([lit("daily"), lit("weekly")])),
					asked: bool({ description: "true when they asked for this reminder or check, or said yes when you offered it. false when it's your own idea." }),
				}, { open: true }),
				execute: async (args, api, context) => {
					const dueAt = Date.parse(args.at);
					if (Number.isNaN(dueAt)) throw new Error(`Couldn't read "${args.at}" as a time. Use ISO 8601 with an offset.`);
					if (dueAt < now() - 60_000) throw new Error(`${args.at} is in the past.`);
					const tz = await resolveTz(api, api.conversationId, context);
					const refusal = args.asked ? undefined : await limits?.refusal(api, api.conversationId, context);
					if (refusal !== undefined) return text(refusal);
					const item: FollowUpItem = { note: args.note, dueAt, asked: args.asked, ...(args.repeat === undefined ? {} : { repeat: args.repeat }) };
					const id = await api.commit((tx) => addFollowUp(tx, FollowUp, api.conversationId, item), context);
					const repeat = args.repeat === undefined ? "" : `, repeating ${args.repeat}`;
					return text(`Scheduled for ${stamp(dueAt, tz)}${repeat}. id: ${id}`);
				},
			}),
			defineTool({
				name: "list_follow_ups",
				description: "List the follow-ups you have scheduled, soonest first.",
				parameters: obj({}, { open: true }),
				execute: async (_args, api, context) => {
					const items = Object.entries((await api.snapshot(FollowUps, api.conversationId, context))?.items ?? {});
					if (items.length === 0) return text("Nothing scheduled.");
					const tz = await resolveTz(api, api.conversationId, context);
					items.sort(([, a], [, b]) => a.dueAt - b.dueAt);
					return text(
						items
							.map(([id, item]) => {
								const repeat = item.repeat === undefined ? "" : ` (${item.repeat})`;
								return `${id}: ${stamp(item.dueAt, tz)}${repeat}${item.asked === false ? " (your own idea)" : ""}: ${item.note}`;
							})
							.join("\n"),
					);
				},
			}),
			defineTool({
				name: "cancel_follow_up",
				description: "Cancel a scheduled follow-up by its id (from list_follow_ups).",
				parameters: obj({ id: str() }, { open: true }),
				execute: async (args, api, context) => {
					const found = await api.commit(async (tx) => {
						const doc = await tx.doc(FollowUps, api.conversationId);
						if (doc.items[args.id] === undefined) return false;
						delete doc.items[args.id];
						return true;
					}, context);
					return text(found ? "Cancelled." : `No follow-up with id ${args.id}.`);
				},
			}),
		],
	});
	return { extension, task: FollowUp };
}
