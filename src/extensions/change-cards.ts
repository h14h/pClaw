/**
 * Lists of changes to a connected app that wait for the owner's tap. The model only suggests; the list the owner sees
 * is written by code from the app's own data, and only pressing its button applies it (src/extensions/monarch.ts).
 */

export type ChangeAction = "approve" | "dismiss" | "undo";
export type ChangeButton = { action: ChangeAction; label: string; primary?: boolean };
/** Plain text, never markdown: merchant names are whatever the bank sent. */
export type ChangeCard = { list: number; text: string; buttons: ChangeButton[] };

export type CardSurface = {
	/** Returns the message's id, for editing it later. */
	send(address: string, card: ChangeCard): Promise<string>;
	edit(address: string, messageId: string, card: ChangeCard): Promise<void>;
};

/** How a list starts, whichever app shows it. */
export const cardTitle = (app: string, list: number) => `${app} changes #${list}`;

/**
 * What a quote of an earlier message should say. A list of changes is named rather than copied: the model can look it
 * up, and its contents stay out of messages that notes and recall are made from.
 */
export function quotable(text: string): string {
	const match = /^(\S[^\n]{0,40}) changes #(\d+)\n•/.exec(text.trim());
	return match === null ? text : `(${match[1]} change list #${match[2]})`;
}

const BUTTON = /^app-change:(\d+):(approve|dismiss|undo)$/;
export const buttonId = (list: number, action: ChangeAction) => `app-change:${list}:${action}`;
export function parseButton(id: string): { list: number; action: ChangeAction } | undefined {
	const match = BUTTON.exec(id);
	return match === null ? undefined : { list: Number(match[1]), action: match[2] as ChangeAction };
}
