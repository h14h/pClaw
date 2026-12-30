import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type ConversationId,
	defineDoc,
	type EntryId,
	type EntryRecord,
	type Harness,
	type LiveState,
	UserEntry,
} from "@earendil-works/pi-durable";
import { classifyModelError, describeModelError, type ModelFailure, type StatusLines } from "./status-lines.ts";

/** What delivery knows about an outgoing reply beyond its text. */
export type SendMeta = {
	/**
	 * The person's message this reply answers ("telegram:<id>", "discord:<id>"): the one that started the run, or, for a
	 * worker's report, the one that asked for the job. A channel may thread the reply to it.
	 */
	replyTo?: string;
};

/** Where a conversation's replies go: a Discord DM, a terminal. */
export type Outbox = {
	/** `entry` is the transcript entry the text came from, so a channel can map its messages back to it. */
	send(text: string, entry: EntryId, meta?: SendMeta): Promise<void>;
	/** Called with true when the agent starts working on something and false when it's done. */
	working(busy: boolean): void;
	/**
	 * Show a passing status line (a failed model request being retried), replacing the one shown before; undefined
	 * takes it down. A channel without one just gets the final word through `send`.
	 */
	status?(text: string | undefined): Promise<void>;
};

/** The last assistant entry sent out, so a restart neither drops nor repeats replies. */
const Delivered = defineDoc<{ last?: EntryId }>({
	kind: "pclaw.delivered",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

export const SILENT = "NO_REPLY";
/** NO_REPLY as the last word, bare or in markdown. */
const TRAILING_SILENT = /(?<![\w"'“])[`*_]*NO_REPLY[`*_]*[.\s]*$/;

/** How a follow-up reads in the transcript (`wakeMessage` in src/extensions/follow-ups.ts). */
const FOLLOW_UP = /^\[[^\]\n]*\]\n<follow-up>/;
function isFollowUp(entry: EntryRecord): boolean {
	const message = entry.model?.[0];
	if (message?.role !== "user") return false;
	return FOLLOW_UP.test(typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
}

/**
 * An `Outbox.status` that dissolves: each line goes up before the one it replaces comes down, so the chat never gaps,
 * and undefined takes the last one down.
 */
export function dissolvingStatus<Id>(post: (text: string) => Promise<Id | undefined>, remove: (id: Id) => Promise<void>) {
	let current: Id | undefined;
	return async (text: string | undefined): Promise<void> => {
		const previous = current;
		current = undefined;
		if (text !== undefined) current = await post(text);
		if (previous !== undefined) await remove(previous);
	};
}

export type Reply =
	/** Text written alongside tool calls, mid-run. */
	| { kind: "interim"; text: string }
	/**
	 * The run's answer; `text` is undefined when it's empty, and `silent` when the model chose NO_REPLY. `trailing` is
	 * NO_REPLY after other text: silence when nobody asked, and otherwise an answer to send without it.
	 */
	| { kind: "final"; text?: string; silent: boolean; trailing?: true }
	/**
	 * A model request that failed. The harness may retry it, writing a new entry for each attempt, so this is only said
	 * if nothing follows it before the run ends.
	 */
	| { kind: "error"; text: string; failure: ModelFailure };

export function readReply(entry: EntryRecord): Reply | undefined {
	if (!AssistantEntry.is(entry)) return undefined;
	const message = entry.model?.[0] as AssistantMessage | undefined;
	return message === undefined ? undefined : readAssistantReply(message);
}

export function readAssistantReply(message: AssistantMessage): Reply | undefined {
	if (message.stopReason === "aborted") return undefined;
	if (message.stopReason === "error") {
		return { kind: "error", text: describeModelError(message.errorMessage), failure: classifyModelError(message.errorMessage) };
	}
	const text = message.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.filter((text, index, texts) => index === 0 || text !== texts[index - 1])
		.join("")
		.trim();
	if (message.stopReason === "toolUse") return { kind: "interim", text };
	const silent = text.startsWith(SILENT);
	const answer = silent ? "" : text.replace(TRAILING_SILENT, "").trimEnd();
	return { kind: "final", ...(answer === "" ? {} : { text: answer }), silent, ...(!silent && answer !== text ? { trailing: true as const } : {}) };
}

/**
 * Collapses one run into one message. Models often say something before a tool call ("I'll check") and again after it
 * ("checking now"); only the answer goes out. Keep the longest interim if it's at least 100 characters and the final
 * is absent, silent, or less than half as long, appending a distinct final. Empty finals and runs ending at a tool call
 * still fall back to interim text (`delegate` ends the run as soon as the worker starts). A failed request is held
 * too: anything after it (a retry's answer, another failed attempt) replaces it, and it goes out only on `flush`.
 *
 * When nobody asked (`unprompted`), choosing silence means silence: what was written along the way is dropped.
 */
export function replyCollector() {
	let interim: string[] = [];
	let error: Extract<Reply, { kind: "error" }> | undefined;
	const flush = (): string | undefined => {
		const held = error === undefined ? interim : [...interim, error.text];
		interim = [];
		error = undefined;
		return held.length === 0 ? undefined : held.join("\n\n");
	};
	const take = (reply: Reply, unprompted = false): string | undefined => {
		if (unprompted && reply.kind === "final" && (reply.silent || reply.trailing === true)) {
			interim = [];
			error = undefined;
			return undefined;
		}
		if (reply.kind === "error") {
			error = reply;
			return undefined;
		}
		error = undefined;
		if (reply.kind === "interim") {
			if (reply.text !== "") interim.push(reply.text);
			return undefined;
		}
		const longest = interim.reduce((best, text) => text.length > best.length ? text : best, "");
		const held = flush();
		if (longest.length >= 100 && (reply.text?.length ?? 0) < longest.length / 2) {
			return reply.silent || reply.text === undefined || longest.includes(reply.text) ? longest : `${longest}\n\n${reply.text}`;
		}
		return reply.silent ? undefined : (reply.text ?? held);
	};
	/** The failed request `flush` would end with, if any: its text is the last part of what `flush` returns. */
	const heldError = () => error;
	return { take, flush, heldError };
}

/**
 * Send every new assistant reply in a conversation to `outbox`, in order. Replies written while nothing was attached
 * (pclaw was restarting, a follow-up fired during a Discord outage) go out on attach. The first attach to a
 * conversation starts from its end.
 */
export async function deliver(
	harness: Harness,
	conversationId: ConversationId,
	outbox: Outbox,
	context: Context,
	options: {
		/**
		 * The message ref a user entry stands for (see `SendMeta.replyTo`). Replies are matched to the newest user entry
		 * before them in the transcript, which is durable, so this holds after the run ends or pclaw restarts.
		 */
		askOf?: (userEntry: EntryId) => Promise<string | undefined>;
		/** Writes failed-request lines in the bot's voice; without it they're the plain ones. */
		status?: StatusLines;
		/** Told how each follow-up ended: the text that was sent, or undefined when the model stayed quiet. */
		onFollowUp?: (userEntry: EntryId, text: string | undefined) => Promise<void>;
	} = {},
): Promise<{ stop(): Promise<void> }> {
	const conversation = await harness.conversation(conversationId, context);
	if (conversation === undefined) throw new Error(`No conversation ${conversationId}`);

	let queue = Promise.resolve();
	let lastQueued: EntryId | undefined;
	const collector = replyCollector();
	let heldEntry: EntryId | undefined;
	let heldUser: EntryId | undefined;
	/** The newest user entry seen so far in transcript order: what the next assistant entry answers. */
	let lastUser: EntryId | undefined;
	/** User entries that are follow-ups coming due, so what answers them wasn't asked for. */
	const followUps = new Set<EntryId>();
	const answering = (entry: EntryRecord | undefined) => {
		lastUser = entry?.id;
		if (entry !== undefined && isFollowUp(entry)) followUps.add(entry.id);
	};
	const followUpEnded = async (user: EntryId | undefined, text: string | undefined) => {
		if (user === undefined || !followUps.has(user)) return;
		await options.onFollowUp?.(user, text).catch((error: unknown) => console.warn("[pclaw] couldn't log how a follow-up ended", error));
	};
	const askOf = async (user: EntryId | undefined): Promise<string | undefined> => {
		if (user === undefined || options.askOf === undefined) return undefined;
		try {
			return await options.askOf(user);
		} catch (error) {
			console.warn("[pclaw] couldn't resolve which message a reply answers", error);
			return undefined;
		}
	};
	/** A status line is up (see `Outbox.status`). */
	let statusShown = false;
	/** Bumped by anything that makes a status line being written stale: an answer, a new run. */
	let statusEpoch = 0;
	/** The status lines this run has shown, so the next one says something new. */
	let said: string[] = [];
	const clearStatus = async () => {
		if (!statusShown) return;
		statusShown = false;
		try {
			await outbox.status?.(undefined);
		} catch (error) {
			console.error("[pclaw] couldn't take down a status line", error);
		}
	};
	const staleStatus = () => {
		statusEpoch++;
		said = [];
	};
	const send = async (text: string | undefined, entry: EntryId | undefined, user: EntryId | undefined) => {
		if (text === undefined || entry === undefined) return;
		try {
			const replyTo = await askOf(user);
			await outbox.send(text, entry, replyTo === undefined ? undefined : { replyTo });
			await followUpEnded(user, text);
		} catch (error) {
			console.error("[pclaw] delivery failed", error);
		}
		// The answer (or the final word on a failure) replaces the status line, after it lands so the chat never gaps.
		await clearStatus();
	};
	/** A failed request the harness will retry: say so while it waits, written off the queue so no answer waits on it. */
	const showRetrying = (failure: ModelFailure) => {
		if (outbox.status === undefined || options.status === undefined) return;
		const epoch = statusEpoch;
		void options.status.write(failure, { retrying: true, earlier: said }).then((line) => {
			if (epoch !== statusEpoch) return;
			said.push(line);
			queue = queue.then(async () => {
				if (epoch !== statusEpoch) return;
				try {
					await outbox.status?.(line);
					statusShown = true;
				} catch (error) {
					console.error("[pclaw] couldn't show a status line", error);
				}
			});
		});
	};
	const saveDelivered = async (entryId: EntryId) => {
		try {
			await conversation.commit(async (tx) => {
				(await tx.doc(Delivered, conversationId)).last = entryId;
			}, context);
		} catch (error) {
			if (error instanceof Error && /Session is closed/i.test(error.message)) return;
			throw error;
		}
	};
	/** `live` is the conversation's live state as of this entry, when it came in live rather than in a catch-up. */
	const sendInOrder = (entry: EntryRecord, live?: LiveState) => {
		lastQueued = entry.id;
		const user = lastUser;
		const read = readReply(entry);
		if (read?.kind === "error") {
			if (live?.generation?.retry !== undefined) showRetrying(read.failure);
		} else if (read !== undefined) {
			staleStatus();
		}
		queue = queue.then(async () => {
			const reply = read;
			if ((reply?.kind === "interim" && reply.text !== "") || reply?.kind === "error") {
				heldEntry = entry.id;
				heldUser = user;
			}
			const fromHeld = reply?.kind === "final" && reply.text === undefined;
			const text = reply === undefined ? undefined : collector.take(reply, user !== undefined && followUps.has(user));
			await send(text, fromHeld ? heldEntry : entry.id, fromHeld ? heldUser : user);
			if (reply?.kind === "final" && text === undefined) await followUpEnded(user, undefined);
			// The retry got somewhere (an answer, or text alongside tools): the status line is done, sent or not.
			if (reply !== undefined && reply.kind !== "error") await clearStatus();
			await saveDelivered(entry.id);
		});
	};
	/** A run ended (or a new one began) with text still held: send it. */
	const flushInOrder = () => {
		queue = queue.then(async () => {
			const failed = collector.heldError();
			let text = collector.flush();
			if (text !== undefined && failed !== undefined && options.status !== undefined) {
				const line = await options.status.write(failed.failure, { retrying: false, earlier: said });
				text = `${text.slice(0, text.length - failed.text.length)}${line}`;
			}
			if (failed !== undefined) staleStatus();
			if (text === undefined) await clearStatus();
			else await send(text, heldEntry, heldUser);
		});
	};
	const userInOrder = (entry: EntryRecord) => {
		staleStatus();
		flushInOrder();
		answering(entry);
	};

	// Attach first, then read the transcript, so nothing committed in between is missed. Entry IDs only grow, so
	// anything past `seen` is new. Reading raw `conversation.entries()` past `Delivered.last` (rather than scanning
	// `conversation.context().entries`) ensures a `pi.reset` or compaction between restarts never drops replies.
	const watch = await conversation.watch(context);
	const catchUp = async (last: EntryId | undefined): Promise<number> => {
		if (last === undefined) {
			const latest = (await conversation.entries({ order: "descending" }, 1, undefined, context)).items[0];
			if (latest === undefined) return 0;
			const recent = (await conversation.entries({ maxEntryId: latest.id, order: "descending" }, 20, undefined, context)).items;
			answering(recent.find((entry) => UserEntry.is(entry)));
			const end = latest.id;
			lastQueued = end;
			queue = queue.then(() => saveDelivered(end));
			return end;
		}

		// Seed `lastUser` from the latest user entry at or before `last` in case an assistant reply follows right after.
		const before = (await conversation.entries({ maxEntryId: last, order: "descending" }, 20, undefined, context)).items;
		answering(before.find((entry) => UserEntry.is(entry)));

		let high: number = last;
		let cursor: Parameters<typeof conversation.entries>[2];
		do {
			const page = await conversation.entries({ minEntryId: (last + 1) as EntryId, order: "ascending" }, 200, cursor, context);
			for (const entry of page.items) {
				if (entry.id > high) high = entry.id;
				if (AssistantEntry.is(entry)) sendInOrder(entry);
				else if (UserEntry.is(entry)) userInOrder(entry);
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return high;
	};
	lastQueued = (await harness.snapshot(Delivered, conversationId, context))?.last;
	const caughtUpTo = await catchUp(lastQueued);
	let seen = Math.max(caughtUpTo, watch.value.entries.at(-1)?.id ?? 0);
	const busy = (view: typeof watch.value) => (view.docs["pi.live"] as LiveState | undefined)?.run !== undefined;
	let working = busy(watch.value);
	if (working) outbox.working(true);

	const take = (entry: EntryRecord, live?: LiveState) => {
		if (entry.id <= seen) return;
		seen = entry.id;
		if (AssistantEntry.is(entry)) sendInOrder(entry, live);
		else if (UserEntry.is(entry)) userInOrder(entry);
	};
	watch.start(async (call) => {
		if (call.kind === "failed") {
			console.error("[pclaw] delivery watch failed", call.error);
			return;
		}
		const { value } = call;
		// More appended at once than the window holds: page in what fell off the front.
		if (value.before !== undefined && value.before > seen) {
			let cursor: Parameters<typeof conversation.entries>[2];
			do {
				const page = await conversation.entries({ minEntryId: (seen + 1) as EntryId, maxEntryId: value.before, order: "ascending" }, 100, cursor, context);
				for (const entry of page.items) take(entry);
				cursor = page.next;
			} while (cursor !== undefined);
		}
		const live = value.docs["pi.live"] as LiveState | undefined;
		for (const entry of value.entries) take(entry, live);
		const now = busy(value);
		if (now !== working) {
			working = now;
			outbox.working(now);
		}
		// A run that ended with text still held: send it. Also covers a run that started and ended between callbacks.
		if (!now) flushInOrder();
	});
	return {
		stop: async () => {
			await watch.stop();
			await queue;
		},
	};
}
