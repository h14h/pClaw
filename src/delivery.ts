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

export type Reply =
	/** Text written alongside tool calls, mid-run. */
	| { kind: "interim"; text: string }
	/** The run's answer; `text` is undefined when it's empty, and `silent` when the model chose NO_REPLY. */
	| { kind: "final"; text?: string; silent: boolean }
	/**
	 * A model request that failed. The harness may retry it, writing a new entry for each attempt, so this is only said
	 * if nothing follows it before the run ends.
	 */
	| { kind: "error"; text: string };

export function readReply(entry: EntryRecord): Reply | undefined {
	if (!AssistantEntry.is(entry)) return undefined;
	const message = entry.model?.[0] as AssistantMessage | undefined;
	return message === undefined ? undefined : readAssistantReply(message);
}

export function readAssistantReply(message: AssistantMessage): Reply | undefined {
	if (message.stopReason === "aborted") return undefined;
	if (message.stopReason === "error") return { kind: "error", text: describeModelError(message.errorMessage) };
	const text = message.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.filter((text, index, texts) => index === 0 || text !== texts[index - 1])
		.join("")
		.trim();
	if (message.stopReason === "toolUse") return { kind: "interim", text };
	const silent = text.startsWith(SILENT);
	return { kind: "final", ...(text === "" || silent ? {} : { text }), silent };
}

/** A provider turning requests away for load, which passes. Quota and billing limits don't, so they read as errors. */
const BUSY = /overloaded|high demand|at capacity|server_busy|currently busy|rate.?limit|too many requests|service.?(?:is.?)?(?:temporarily.?)?unavailable|(?<![a-z0-9])(?:429|503|529)(?![a-z0-9])/i;
const LIMIT = /quota|billing|usage limit|out of budget/i;

/** A provider error as one plain line. Providers wrap JSON in JSON; the innermost message is the readable part. */
export function describeModelError(raw: string | undefined): string {
	if (raw !== undefined && BUSY.test(raw) && !LIMIT.test(raw)) return "(the model's overloaded right now and couldn't answer. try again in a minute.)";
	let message = raw?.trim() ?? "";
	for (let depth = 0; depth < 4; depth++) {
		const inner = innerMessage(message);
		if (inner === undefined) break;
		message = inner.trim();
	}
	message = message.replace(/\s+/g, " ");
	if (message.length > 200) message = `${message.slice(0, 199)}…`;
	return `(something broke on my end: ${message === "" ? "unknown error" : message})`;
}

function innerMessage(text: string): string | undefined {
	const start = text.indexOf("{");
	if (start === -1) return undefined;
	try {
		const parsed: unknown = JSON.parse(text.slice(start));
		const error = typeof parsed === "object" && parsed !== null && "error" in parsed ? parsed.error : parsed;
		if (typeof error === "string") return error;
		if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") return error.message;
	} catch {}
	return undefined;
}

/**
 * Collapses one run into one message. Models often say something before a tool call ("I'll check") and again after it
 * ("checking now"); only the answer goes out. Keep the longest interim if it's at least 100 characters and the final
 * is absent, silent, or less than half as long, appending a distinct final. Empty finals and runs ending at a tool call
 * still fall back to interim text (`delegate` ends the run as soon as the worker starts). A failed request is held
 * too: anything after it (a retry's answer, another failed attempt) replaces it, and it goes out only on `flush`.
 */
export function replyCollector() {
	let interim: string[] = [];
	let error: string | undefined;
	const flush = (): string | undefined => {
		const held = error === undefined ? interim : [...interim, error];
		interim = [];
		error = undefined;
		return held.length === 0 ? undefined : held.join("\n\n");
	};
	const take = (reply: Reply): string | undefined => {
		if (reply.kind === "error") {
			error = reply.text;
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
	return { take, flush };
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
	const askOf = async (user: EntryId | undefined): Promise<string | undefined> => {
		if (user === undefined || options.askOf === undefined) return undefined;
		try {
			return await options.askOf(user);
		} catch (error) {
			console.warn("[pclaw] couldn't resolve which message a reply answers", error);
			return undefined;
		}
	};
	const send = async (text: string | undefined, entry: EntryId | undefined, user: EntryId | undefined) => {
		if (text === undefined || entry === undefined) return;
		try {
			const replyTo = await askOf(user);
			await outbox.send(text, entry, replyTo === undefined ? undefined : { replyTo });
		} catch (error) {
			console.error("[pclaw] delivery failed", error);
		}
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
	const sendInOrder = (entry: EntryRecord) => {
		lastQueued = entry.id;
		const user = lastUser;
		queue = queue.then(async () => {
			const reply = readReply(entry);
			if ((reply?.kind === "interim" && reply.text !== "") || reply?.kind === "error") {
				heldEntry = entry.id;
				heldUser = user;
			}
			const fromHeld = reply?.kind === "final" && reply.text === undefined;
			await send(reply === undefined ? undefined : collector.take(reply), fromHeld ? heldEntry : entry.id, fromHeld ? heldUser : user);
			await saveDelivered(entry.id);
		});
	};
	/** A run ended (or a new one began) with text still held: send it. */
	const flushInOrder = () => {
		queue = queue.then(() => send(collector.flush(), heldEntry, heldUser));
	};
	const userInOrder = (entry: EntryRecord) => {
		flushInOrder();
		lastUser = entry.id;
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
			lastUser = recent.find((entry) => UserEntry.is(entry))?.id;
			const end = latest.id;
			lastQueued = end;
			queue = queue.then(() => saveDelivered(end));
			return end;
		}

		// Seed `lastUser` from the latest user entry at or before `last` in case an assistant reply follows right after.
		const before = (await conversation.entries({ maxEntryId: last, order: "descending" }, 20, undefined, context)).items;
		lastUser = before.find((entry) => UserEntry.is(entry))?.id;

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

	const take = (entry: EntryRecord) => {
		if (entry.id <= seen) return;
		seen = entry.id;
		if (AssistantEntry.is(entry)) sendInOrder(entry);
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
		for (const entry of value.entries) take(entry);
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
