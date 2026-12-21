import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, type Cursor, type EntryId, type EntryRecord, ResetEntry } from "@earendil-works/pi-durable";

/**
 * Connected apps (src/extensions/mcp.ts) read things like bank balances, and those answers stay in the conversation
 * they were given in. Once an app has been read, everything pclaw says for the rest of that session may repeat it, so
 * none of it goes into notes, session summaries, or the recall index, which other chats and channels can read. What
 * the person said themselves is still kept.
 */

/** Every connected app's tools are named `app__<app>__<tool>`; it's how their calls are recognized in a transcript. */
export const APP_TOOL_PREFIX = "app__";

function readsApp(entry: EntryRecord): boolean {
	if (!AssistantEntry.is(entry)) return false;
	const message = entry.model?.[0];
	return message?.role === "assistant" && message.content.some((part) => part.type === "toolCall" && part.name.startsWith(APP_TOOL_PREFIX));
}

/** Call once per entry, oldest first: whether what pclaw says there is private. `started` is the state before the first. */
export function privateTracker(started = false): (entry: EntryRecord) => boolean {
	let on = started;
	return (entry) => {
		if (ResetEntry.is(entry)) on = false;
		else if (readsApp(entry)) on = true;
		return on;
	};
}

/** Replies and reactions carry a copy of the pclaw message they're about; keep that it happened, not what it said. */
export function dropQuotes(text: string): string {
	return text.replace(/\[(replying to|quoting|reacted \S+ to) your ([^\n]*?): "[\s\S]*?"\](?=\n|$)/g, "[$1 your $2]");
}

type ReadEntries = (
	query: { maxEntryId?: EntryId; order: "descending" },
	limit: number,
	cursor: Cursor | undefined,
	context: Context,
) => Promise<{ items: readonly EntryRecord[]; next?: Cursor }>;

/** Whether the session was already private just before `entryId`, for readers that pick up partway through one. */
export async function privateBefore(read: ReadEntries, entryId: EntryId, context: Context): Promise<boolean> {
	if (Number(entryId) <= 0) return false;
	let cursor: Cursor | undefined;
	do {
		const page = await read({ maxEntryId: (Number(entryId) - 1) as EntryId, order: "descending" }, 200, cursor, context);
		for (const entry of page.items) {
			if (ResetEntry.is(entry)) return false;
			if (readsApp(entry)) return true;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return false;
}
