import { existsSync, readFileSync } from "node:fs";
import { type FetchMessageObject, ImapFlow, type ListResponse, type MessageStructureObject, type SearchObject } from "imapflow";
import { type AddressObject, simpleParser } from "mailparser";
import { writePrivate } from "./config.ts";
import { buildRawEmail, stripHtml } from "./google.ts";

/**
 * The owner's Proton Mail, through Proton Mail Bridge (deploy/proton-bridge.service). Proton has no mail API; Bridge
 * signs in, decrypts, and serves the mailbox over IMAP on this machine only.
 *
 * What pclaw holds is the password Bridge made for local mail apps, in a 0600 file. It isn't the Proton password and
 * is no use away from this machine. There's no SMTP here and nothing goes to Trash except a draft being replaced, so
 * pclaw can't send or delete mail whatever a model asks for.
 */

/** Bridge isn't running, or doesn't accept the password. The owner or an agent on this machine has to fix it. */
export class ProtonUnavailable extends Error {}

export type ProtonAttachment = { part: string; filename: string; mimeType: string; size: number };

export type ProtonMessage = {
	id: string;
	folder: string;
	date: string;
	from: string;
	to: string;
	cc?: string;
	subject: string;
	unread: boolean;
	starred: boolean;
	attachments: ProtonAttachment[];
	body: string;
	truncated: boolean;
};

export type ProtonSearch = {
	folder?: string;
	text?: string;
	from?: string;
	to?: string;
	subject?: string;
	since?: string;
	before?: string;
	unread?: boolean;
	starred?: boolean;
	maxResults?: number;
};

export type ProtonAction = "archive" | "inbox" | "spam" | "move" | "label" | "read" | "unread" | "star" | "unstar";

export type ProtonDraft = {
	to?: string[];
	cc?: string[];
	bcc?: string[];
	subject?: string;
	body: string;
	replyToId?: string;
	/** A draft this one takes the place of. It goes to Trash once the new one is saved. */
	replacesId?: string;
};

/** The part of ImapFlow used here, so tests can stand in for it. */
export type ImapClient = Pick<
	ImapFlow,
	"connect" | "logout" | "close" | "list" | "getMailboxLock" | "mailbox" | "search" | "fetchAll" | "messageMove" | "messageCopy" | "messageFlagsAdd" | "messageFlagsRemove" | "append" | "download"
>;

const SNIPPET_BYTES = 48 * 1024;
const BODY_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_THREAD = 30;
/** Bridge's names for Proton's own folders. It has no SPECIAL-USE, so ImapFlow can't tell which one is All Mail. */
const ALL_MAIL = "All Mail";
const DRAFTS = "Drafts";
const TRASH = "Trash";
const FOLDER_OF = { inbox: "INBOX", archive: "Archive", spam: "Spam" } as const;
export const MAX_ORGANIZE = 100;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `<folder>#<uidvalidity>#<uid>`: IMAP numbers messages per folder, and starts over when uidvalidity changes. */
type MessageRef = { folder: string; validity: string; uid: number };
const idOf = ({ folder, validity, uid }: MessageRef) => `${folder}#${validity}#${uid}`;
function parseId(id: string): MessageRef {
	const match = /^(.+)#(\d+)#(\d+)$/s.exec(id);
	if (match === null) throw new Error(`"${id}" isn't a message id. Use one from a search.`);
	return { folder: match[1]!, validity: match[2]!, uid: Number(match[3]) };
}

function attachmentsOf(node: MessageStructureObject | undefined): ProtonAttachment[] {
	if (node === undefined) return [];
	if (node.childNodes !== undefined && node.childNodes.length > 0) return node.childNodes.flatMap(attachmentsOf);
	const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
	if (filename === undefined && node.disposition !== "attachment") return [];
	return [{ part: node.part ?? "1", filename: filename ?? "attachment", mimeType: node.type, size: node.size ?? 0 }];
}

const addresses = (value: AddressObject | AddressObject[] | undefined): string => (value === undefined ? "" : [value].flat().map((each) => each.text).join(", "));
const bareAddresses = (value: AddressObject | AddressObject[] | undefined): string[] =>
	value === undefined ? [] : [value].flat().flatMap((each) => each.value.flatMap((entry) => (entry.address ? [entry.address] : (entry.group ?? []).flatMap((member) => member.address ?? []))));

/** A calendar day or timestamp. Anything else would quietly search the wrong dates. */
function day(value: string, field: string): Date {
	const date = new Date(value);
	if (!/^\d{4}-\d{2}-\d{2}/.test(value) || Number.isNaN(date.getTime())) throw new Error(`${field} has to be a date like 2026-03-01.`);
	return date;
}

export class ProtonMail {
	readonly address: string;
	readonly #file: string;
	readonly #port: number;
	readonly #connect: ((password: string) => ImapClient) | undefined;

	constructor(options: { address: string; file: string; port?: number; connect?: (password: string) => ImapClient }) {
		this.address = options.address;
		this.#file = options.file;
		this.#port = options.port ?? 1143;
		this.#connect = options.connect;
	}

	#password(): string | undefined {
		if (!existsSync(this.#file)) return undefined;
		try {
			const stored = JSON.parse(readFileSync(this.#file, "utf8")) as { address?: string; password?: string };
			return stored.address === this.address && stored.password ? stored.password : undefined;
		} catch {
			return undefined;
		}
	}

	get connected(): boolean {
		return this.#password() !== undefined;
	}

	savePassword(password: string): void {
		writePrivate(this.#file, `${JSON.stringify({ address: this.address, password }, null, "\t")}\n`);
	}

	/** One connection per request. Bridge is on this machine, so that's cheap, and there's no idle one to go stale. */
	async #with<T>(work: (client: ImapClient) => Promise<T>): Promise<T> {
		const password = this.#password();
		if (password === undefined) throw new ProtonUnavailable("Proton Mail isn't connected yet.");
		const client =
			this.#connect?.(password) ??
			new ImapFlow({
				host: "127.0.0.1",
				port: this.#port,
				secure: false,
				doSTARTTLS: true,
				// Bridge signs its own certificate, and this never leaves the machine.
				tls: { rejectUnauthorized: false },
				auth: { user: this.address, pass: password },
				logger: false,
				disableAutoIdle: true,
				connectionTimeout: 10_000,
				socketTimeout: 90_000,
			});
		// ImapFlow reports a dropped connection as an event too, which would otherwise end the process.
		if (client instanceof ImapFlow) client.on("error", () => {});
		try {
			await client.connect();
		} catch (error) {
			client.close();
			if ((error as { authenticationFailed?: boolean }).authenticationFailed === true) throw new ProtonUnavailable("Proton Mail Bridge didn't accept pclaw's password.", { cause: error });
			throw new ProtonUnavailable(`Proton Mail Bridge isn't answering on this machine (${(error as { code?: string }).code ?? messageOf(error)}).`, { cause: error });
		}
		try {
			return await work(client);
		} catch (error) {
			// ImapFlow says only "Command failed"; what the server said is beside it.
			const said = (error as { responseText?: string }).responseText;
			throw said ? new Error(`Proton Mail said: ${said}`, { cause: error }) : error;
		} finally {
			await client.logout().catch(() => client.close());
		}
	}

	/** Find a folder by its path or its own name. Proton keeps the owner's under Folders/ and Labels/. */
	#find(folders: ListResponse[], name: string): ListResponse {
		const wanted = name.trim().toLowerCase();
		const exact = folders.filter((folder) => folder.path.toLowerCase() === wanted);
		const found = exact.length > 0 ? exact : folders.filter((folder) => folder.name.toLowerCase() === wanted);
		if (found.length === 1) return found[0]!;
		const what = found.length === 0 ? `There's no folder or label called "${name}".` : `More than one is called "${name}".`;
		throw new Error(`${what} Use one of: ${(found.length === 0 ? folders : found).map((folder) => folder.path).join(", ")}`);
	}

	async #open<T>(client: ImapClient, folder: string, readOnly: boolean, work: (validity: string) => Promise<T>): Promise<T> {
		const lock = await client.getMailboxLock(folder, { readOnly });
		try {
			return await work(String(client.mailbox === false ? "" : client.mailbox.uidValidity));
		} finally {
			lock.release();
		}
	}

	/** Open the folder a message id belongs to, refusing ids from before the folder was renumbered. */
	#openFor<T>(client: ImapClient, ref: Omit<MessageRef, "uid">, readOnly: boolean, work: () => Promise<T>): Promise<T> {
		return this.#open(client, ref.folder, readOnly, async (validity) => {
			if (validity !== ref.validity) throw new Error("That message id is out of date. Search again.");
			return work();
		});
	}

	async #message(raw: FetchMessageObject, folder: string, validity: string, maxChars: number, fetchedBytes: number) {
		const parsed = await simpleParser(raw.source ?? Buffer.alloc(0), { skipImageLinks: true, skipTextToHtml: true, skipHtmlToText: true });
		// The parser gives no text for a multipart message that only has HTML, and runs table cells together otherwise.
		const text = parsed.text?.trim() || stripHtml(parsed.html || "");
		const cc = addresses(parsed.cc);
		const message: ProtonMessage = {
			id: idOf({ folder, validity, uid: raw.uid }),
			folder,
			date: (parsed.date ?? (raw.internalDate === undefined ? undefined : new Date(raw.internalDate)))?.toISOString() ?? "",
			from: addresses(parsed.from),
			to: addresses(parsed.to),
			...(cc === "" ? {} : { cc }),
			subject: parsed.subject ?? "",
			unread: raw.flags?.has("\\Seen") !== true,
			starred: raw.flags?.has("\\Flagged") === true,
			attachments: attachmentsOf(raw.bodyStructure),
			body: text.slice(0, maxChars),
			truncated: text.length > maxChars || ((raw.size ?? 0) > fetchedBytes && attachmentsOf(raw.bodyStructure).length === 0),
		};
		return { message, parsed };
	}

	async #read(client: ImapClient, folder: string, validity: string, uids: number[], maxChars: number, maxBytes = BODY_BYTES) {
		if (uids.length === 0) return [];
		const raw = await client.fetchAll(uids, { uid: true, flags: true, size: true, internalDate: true, bodyStructure: true, source: { start: 0, maxLength: maxBytes } }, { uid: true });
		return Promise.all(raw.map((each) => this.#message(each, folder, validity, maxChars, maxBytes)));
	}

	async folders(): Promise<{ path: string; unread?: number; total?: number }[]> {
		return this.#with(async (client) =>
			(await client.list({ statusQuery: { messages: true, unseen: true } }))
				.filter((folder) => !folder.flags.has("\\Noselect"))
				.map(({ path, status }) => ({
					path,
					...(status?.unseen === undefined ? {} : { unread: status.unseen }),
					...(status?.messages === undefined ? {} : { total: status.messages }),
				})),
		);
	}

	/** Newest first. `body` is only the start of each message. */
	async search(options: ProtonSearch = {}): Promise<{ folder: string; matches: number; messages: ProtonMessage[] }> {
		const limit = Math.min(Math.max(Math.round(options.maxResults ?? 20), 1), 50);
		const query: SearchObject = {
			...(options.text ? { text: options.text } : {}),
			...(options.from ? { from: options.from } : {}),
			...(options.to ? { to: options.to } : {}),
			...(options.subject ? { subject: options.subject } : {}),
			...(options.since ? { since: day(options.since, "since") } : {}),
			...(options.before ? { before: day(options.before, "before") } : {}),
			...(options.unread === undefined ? {} : { seen: !options.unread }),
			...(options.starred === undefined ? {} : { flagged: options.starred }),
		};
		return this.#with(async (client) => {
			const folder = options.folder === undefined ? "INBOX" : this.#find(await client.list(), options.folder).path;
			return this.#open(client, folder, true, async (validity) => {
				const found = await client.search(Object.keys(query).length === 0 ? { all: true } : query, { uid: true });
				if (!Array.isArray(found)) throw new Error(`Proton Mail couldn't search ${folder}.`);
				const newest = [...found].sort((a, b) => b - a).slice(0, limit);
				const messages = (await this.#read(client, folder, validity, newest, 300, SNIPPET_BYTES)).map(({ message }) => message);
				return { folder, matches: found.length, messages: messages.sort((a, b) => b.date.localeCompare(a.date)) };
			});
		});
	}

	async read(id: string, maxChars = 20_000): Promise<ProtonMessage> {
		const ref = parseId(id);
		return this.#with((client) => this.#openFor(client, ref, true, async () => (await this.#one(client, ref, maxChars)).message));
	}

	async #one(client: ImapClient, ref: MessageRef, maxChars: number) {
		const [found] = await this.#read(client, ref.folder, ref.validity, [ref.uid], maxChars);
		if (found === undefined) throw new Error("That message isn't there any more. It may have been moved; search again.");
		return found;
	}

	/** The conversation a message is part of, oldest first, wherever its messages are filed. */
	async thread(id: string, maxChars = 10_000): Promise<{ messages: ProtonMessage[]; leftOut: number }> {
		const ref = parseId(id);
		return this.#with(async (client) => {
			const { message, parsed } = await this.#openFor(client, ref, true, () => this.#one(client, ref, maxChars));
			const root = [parsed.references ?? [], parsed.inReplyTo ?? [], parsed.messageId ?? []].flat()[0];
			if (root === undefined) return { messages: [message], leftOut: 0 };
			return this.#open(client, ALL_MAIL, true, async (validity) => {
				const found = await client.search({ or: [{ header: { "message-id": root } }, { header: { references: root } }, { header: { "in-reply-to": root } }] }, { uid: true });
				const uids = (Array.isArray(found) ? found : []).sort((a, b) => a - b);
				const messages = (await this.#read(client, ALL_MAIL, validity, uids.slice(-MAX_THREAD), maxChars)).map((each) => each.message);
				if (messages.length === 0) return { messages: [message], leftOut: 0 };
				return { messages: messages.sort((a, b) => a.date.localeCompare(b.date)), leftOut: Math.max(0, uids.length - MAX_THREAD) };
			});
		});
	}

	/** File, label, or mark messages. Everything here can be put back. */
	async organize(ids: string[], action: ProtonAction, destination?: string): Promise<{ changed: number; asked: number; folder?: string; newIds?: string[] }> {
		if (ids.length === 0) throw new Error("No messages were given.");
		if (ids.length > MAX_ORGANIZE) throw new Error(`That's ${ids.length} messages. Do at most ${MAX_ORGANIZE} at a time.`);
		const groups = new Map<string, Omit<MessageRef, "uid"> & { uids: Set<number> }>();
		for (const ref of ids.map(parseId)) {
			const key = `${ref.folder}#${ref.validity}`;
			const group = groups.get(key) ?? { folder: ref.folder, validity: ref.validity, uids: new Set() };
			group.uids.add(ref.uid);
			groups.set(key, group);
		}
		const asked = [...groups.values()].reduce((sum, group) => sum + group.uids.size, 0);

		return this.#with(async (client) => {
			const target = await this.#destination(client, action, destination);
			let changed = 0;
			const newIds: string[] = [];
			for (const group of groups.values()) {
				await this.#openFor(client, group, false, async () => {
					// Only count what's really there: IMAP ignores numbers that no longer exist.
					const found = await client.search({ uid: [...group.uids].join(",") }, { uid: true });
					const uids = Array.isArray(found) ? found : [];
					if (uids.length === 0 || target === group.folder) return;
					if (target === undefined) {
						const flag = action === "read" || action === "unread" ? "\\Seen" : "\\Flagged";
						const ok = await (action === "read" || action === "star" ? client.messageFlagsAdd(uids, [flag], { uid: true }) : client.messageFlagsRemove(uids, [flag], { uid: true }));
						if (!ok) throw new Error(`Proton Mail didn't change the messages in ${group.folder}.`);
					} else {
						// All Mail, Starred, and labels are views of a message filed elsewhere. Proton files it when it's copied to a
						// folder; moving would be refused, or take the label off.
						const isView = action === "label" || group.folder.startsWith("Labels/") || /^(all mail|starred)$/i.test(group.folder);
						const result = await (isView ? client.messageCopy(uids, target, { uid: true }) : client.messageMove(uids, target, { uid: true }));
						if (result === false) throw new Error(`Proton Mail didn't file the messages from ${group.folder}.`);
						if (result.uidValidity !== undefined) {
							for (const uid of result.uidMap?.values() ?? []) newIds.push(idOf({ folder: target, validity: String(result.uidValidity), uid }));
						}
					}
					changed += uids.length;
				});
			}
			return { changed, asked, ...(target === undefined ? {} : { folder: target }), ...(newIds.length === 0 || action === "label" ? {} : { newIds }) };
		});
	}

	/** Where an action files things, or undefined for ones that only mark. */
	async #destination(client: ImapClient, action: ProtonAction, name: string | undefined): Promise<string | undefined> {
		if (action === "inbox" || action === "archive" || action === "spam") return FOLDER_OF[action];
		if (action !== "move" && action !== "label") return undefined;
		if (!name) throw new Error(`Say which ${action === "move" ? "folder" : "label"}.`);
		const root = action === "move" ? "Folders/" : "Labels/";
		const choices = (await client.list()).filter((folder) => folder.path.startsWith(root));
		if (choices.length === 0) throw new Error(`They have no ${action === "move" ? "folders" : "labels"} of their own yet.`);
		return this.#find(choices, name).path;
	}

	/** Save a draft for the owner to look over and send from Proton. */
	async createDraft(input: ProtonDraft): Promise<{ id?: string; to: string[]; subject: string }> {
		return this.#with(async (client) => {
			const replaces = input.replacesId === undefined ? undefined : parseId(input.replacesId);
			if (replaces !== undefined) {
				if (replaces.folder !== DRAFTS) throw new Error("Only a message in Drafts can be replaced.");
				await this.#openFor(client, replaces, true, () => this.#one(client, replaces, 0));
			}

			let to = input.to ?? [];
			let subject = input.subject ?? "";
			let thread: { inReplyTo?: string; references?: string } = {};
			if (input.replyToId !== undefined) {
				const ref = parseId(input.replyToId);
				const { parsed } = await this.#openFor(client, ref, true, () => this.#one(client, ref, 0));
				const mine = bareAddresses(parsed.from).some((address) => address.toLowerCase() === this.address.toLowerCase());
				if (to.length === 0) to = mine ? bareAddresses(parsed.to) : bareAddresses(parsed.replyTo ?? parsed.from);
				if (subject === "" && parsed.subject) subject = /^re:/i.test(parsed.subject) ? parsed.subject : `Re: ${parsed.subject}`;
				if (parsed.messageId) thread = { inReplyTo: parsed.messageId, references: [parsed.references ?? [], parsed.messageId].flat().join(" ") };
			}

			const message = buildRawEmail({
				to,
				...(input.cc === undefined ? {} : { cc: input.cc }),
				...(input.bcc === undefined ? {} : { bcc: input.bcc }),
				subject,
				body: input.body,
				...thread,
			});
			const raw = Buffer.concat([Buffer.from(`From: ${this.address}\r\nDate: ${new Date().toUTCString().replace("GMT", "+0000")}\r\n`), Buffer.from(message, "base64url")]);
			const saved = await client.append(DRAFTS, raw, ["\\Draft", "\\Seen"]);
			if (saved === false) throw new Error("Proton Mail didn't save the draft.");

			if (replaces !== undefined) await this.#openFor(client, replaces, false, () => client.messageMove([replaces.uid], TRASH, { uid: true }));
			return {
				...(saved.uid === undefined || saved.uidValidity === undefined ? {} : { id: idOf({ folder: DRAFTS, validity: String(saved.uidValidity), uid: saved.uid }) }),
				to,
				subject,
			};
		});
	}

	async attachment(id: string, part: string): Promise<{ filename: string; data: Buffer }> {
		const ref = parseId(id);
		return this.#with((client) =>
			this.#openFor(client, ref, true, async () => {
				const { message } = await this.#one(client, ref, 0);
				const found = message.attachments.find((each) => each.part === part);
				if (found === undefined) throw new Error(`That message has no attachment ${part}. It has: ${message.attachments.map((each) => `${each.part} (${each.filename})`).join(", ") || "none"}`);
				const { content } = await client.download(String(ref.uid), part, { uid: true, maxBytes: MAX_ATTACHMENT_BYTES + 1 });
				if (content === undefined) throw new Error("Proton Mail didn't return the attachment.");
				const chunks: Buffer[] = [];
				for await (const chunk of content) chunks.push(chunk as Buffer);
				const data = Buffer.concat(chunks);
				if (data.byteLength > MAX_ATTACHMENT_BYTES) throw new Error(`${found.filename} is over 25 MB, too big to fetch.`);
				return { filename: found.filename, data };
			}),
		);
	}
}
