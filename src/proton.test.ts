import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context as ModelContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ListResponse, SearchObject } from "imapflow";
import { openAgent } from "./agent.ts";
import { type Config, defaults } from "./config.ts";
import { deliver } from "./delivery.ts";
import { Notes } from "./extensions/notes.ts";
import { workerOptions } from "./extensions/workers.ts";
import { stripHtml } from "./google.ts";
import { type ImapClient, ProtonMail, ProtonUnavailable } from "./proton.ts";

const ME = "me@work.test";
const VALIDITY = 7n;
const mail = (headers: string, body: string) => `${headers.trim().replace(/\n/g, "\r\n")}\r\n\r\n${body}`;
const INVOICE = mail(
	`From: Ana Ruiz <ana@client.test>\nReply-To: billing@client.test\nTo: ${ME}\nSubject: March invoice\nMessage-ID: <a@client.test>\nDate: Mon, 28 Dec 2026 10:00:00 +0000\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary=B`,
	"--B\r\nContent-Type: text/html\r\n\r\n<!-- <b>x</b> --><table><tr><td>Total</td><td>$1,200</td></tr></table><p>It&#8217;s due Friday</p>\r\n--B--\r\n",
);
const REPLY = mail(`From: ${ME}\nTo: ana@client.test\nSubject: Re: March invoice\nMessage-ID: <b@work.test>\nReferences: <a@client.test>\nDate: Mon, 28 Dec 2026 11:00:00 +0000`, "Thanks");
const SALE = mail(`From: news@list.test\nTo: ${ME}\nSubject: Sale\nMessage-ID: <c@list.test>\nDate: Tue, 29 Dec 2026 11:00:00 +0000`, "Buy");

type Stored = { uid: number; source: string; flags: Set<string> };

/** Bridge in memory, as far as src/proton.ts uses it. Like the real one, it doesn't say what each folder is for. */
function fakeBridge() {
	const boxes = new Map<string, { messages: Stored[]; next: number }>();
	const add = (path: string, source: string, flags: string[] = []) => {
		const box = boxes.get(path)!;
		box.messages.push({ uid: box.next, source, flags: new Set(flags) });
		return box.next++;
	};
	for (const path of ["INBOX", "Drafts", "Archive", "Spam", "Trash", "All Mail", "Folders/Clients", "Labels/Invoices"]) boxes.set(path, { messages: [], next: 1 });
	add("INBOX", INVOICE);
	add("INBOX", SALE);
	for (const source of [INVOICE, REPLY, SALE]) add("All Mail", source);
	const calls: string[] = [];

	const connect = (password: string): ImapClient => {
		let open = "";
		const here = () => boxes.get(open)!;
		const pick = (range: unknown) => here().messages.filter((message) => (range as number[]).includes(message.uid));
		const transfer = (kind: "move" | "copy") => async (range: unknown, target: string | string[]) => {
			calls.push(`${kind} ${open} -> ${String(target)}`);
			const map = new Map<number, number>();
			for (const message of pick(range)) map.set(message.uid, add(String(target), message.source, [...message.flags]));
			if (kind === "move") here().messages = here().messages.filter((message) => !map.has(message.uid));
			return { path: open, destination: String(target), uidValidity: VALIDITY, uidMap: map };
		};
		const flag = (change: "add" | "delete") => async (range: unknown, flags: string[]) => {
			for (const message of pick(range)) for (const each of flags) message.flags[change](each);
			return true;
		};
		const matches = (message: Stored, query: SearchObject): boolean => {
			const head = message.source.split("\r\n\r\n")[0]!;
			return (
				(query.uid === undefined || String(query.uid).split(",").includes(String(message.uid))) &&
				(query.from === undefined || new RegExp(`^From:.*${query.from}`, "im").test(head)) &&
				(query.header === undefined || Object.entries(query.header).every(([name, value]) => new RegExp(`^${name}:.*${String(value)}`, "im").test(head))) &&
				(query.or === undefined || query.or.some((each) => matches(message, each)))
			);
		};
		const client = {
			async connect() {
				if (password !== "bridge-pass") throw Object.assign(new Error("Command failed"), { authenticationFailed: true });
			},
			async logout() {},
			close() {},
			get mailbox() {
				return { uidValidity: VALIDITY };
			},
			list: async () => [...boxes.keys()].map((path) => ({ path, name: path.split("/").at(-1)!, flags: new Set() }) as unknown as ListResponse),
			async getMailboxLock(path: string) {
				open = path;
				return { path, release() {} };
			},
			search: async (query: SearchObject) => here().messages.filter((message) => matches(message, query)).map((message) => message.uid),
			fetchAll: async (range: unknown) =>
				pick(range).map((message) => ({ seq: message.uid, uid: message.uid, flags: message.flags, size: message.source.length, source: Buffer.from(message.source), bodyStructure: { type: "text/plain", part: "1", disposition: "attachment", dispositionParameters: { filename: "../inv.pdf" } } })),
			messageMove: transfer("move"),
			messageCopy: transfer("copy"),
			messageFlagsAdd: flag("add"),
			messageFlagsRemove: flag("delete"),
			append: async (path: string, content: Buffer, flags: string[]) => ({ destination: path, uid: add(path, content.toString(), flags), uidValidity: VALIDITY }),
			download: async () => ({ content: Readable.from([Buffer.from("%PDF")]) }),
		};
		return client as unknown as ImapClient;
	};
	return { boxes, calls, connect };
}

function setup(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pclaw-proton-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bridge = fakeBridge();
	const file = join(dir, "proton.json");
	const proton = new ProtonMail({ address: ME, file, connect: bridge.connect });
	return { dir, file, bridge, proton };
}

test("the Bridge password is kept private, and a wrong or missing one says what's wrong", async (t) => {
	const { file, proton } = setup(t);
	assert.equal(proton.connected, false);
	await assert.rejects(proton.search(), ProtonUnavailable);
	proton.savePassword("wrong");
	await assert.rejects(proton.search(), (error: Error) => error instanceof ProtonUnavailable && !error.message.includes("wrong"));
	proton.savePassword("bridge-pass");
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal((await proton.search()).matches, 2);
	await assert.rejects(new ProtonMail({ address: ME, file, port: 9 }).search(), /isn't answering/);
});

test("search and read: newest first, HTML-only mail as text, whole threads", async (t) => {
	const { proton } = setup(t);
	proton.savePassword("bridge-pass");
	const { messages } = await proton.search();
	assert.deepEqual(messages.map((message) => message.subject), ["Sale", "March invoice"]);
	const invoice = await proton.read(messages[1]!.id);
	assert.equal(invoice.body, "Total $1,200\nIt’s due Friday");
	assert.equal(invoice.unread, true);
	assert.deepEqual((await proton.thread(invoice.id)).messages.map((message) => message.from), ['"Ana Ruiz" <ana@client.test>', ME]);
	await assert.rejects(proton.search({ since: "last week" }), /has to be a date/);
	await assert.rejects(proton.search({ folder: "Nope" }), /no folder or label called "Nope"/);
	await assert.rejects(proton.read("INBOX#6#1"), /out of date/);
	await assert.rejects(proton.read("INBOX#7#99"), /isn't there any more/);
});

test("organize files and marks, counts what really changed, and never deletes", async (t) => {
	const { bridge, proton } = setup(t);
	proton.savePassword("bridge-pass");
	const filed = await proton.organize(["INBOX#7#2", "INBOX#7#99"], "archive");
	assert.deepEqual([filed.changed, filed.asked, filed.newIds], [1, 2, ["Archive#7#1"]]);
	await proton.organize(["INBOX#7#1"], "label", "invoices");
	assert.equal(bridge.boxes.get("INBOX")!.messages.length, 1);
	// All Mail is a view: Proton refuses to move out of it.
	await proton.organize(["All Mail#7#1"], "move", "Clients");
	assert.deepEqual(bridge.calls, ["move INBOX -> Archive", "copy INBOX -> Labels/Invoices", "copy All Mail -> Folders/Clients"]);
	await proton.organize(["INBOX#7#1"], "read");
	assert.equal((await proton.read("INBOX#7#1")).unread, false);
	await assert.rejects(proton.organize(["INBOX#7#1"], "move", "Trash"), /no folder or label called "Trash"/);
	assert.equal(bridge.boxes.get("Trash")!.messages.length, 0);
});

test("drafts answer the right person in the thread, and a revision replaces only a draft", async (t) => {
	const { bridge, proton } = setup(t);
	proton.savePassword("bridge-pass");
	const first = await proton.createDraft({ body: "Paid.", replyToId: "INBOX#7#1", cc: ["x@y.test\r\nBcc: evil@z.test"] });
	assert.deepEqual([first.to, first.subject], [["billing@client.test"], "Re: March invoice"]);
	const saved = bridge.boxes.get("Drafts")!.messages[0]!;
	assert.match(saved.source, new RegExp(`^From: ${ME}\r\n`));
	assert.match(saved.source, /\r\nReferences: <a@client\.test>\r\n/);
	assert.doesNotMatch(saved.source, /^Bcc:/m);
	assert.ok(saved.flags.has("\\Draft"));
	await proton.createDraft({ body: "Paid today.", replyToId: "INBOX#7#1", replacesId: first.id! });
	assert.equal(bridge.boxes.get("Drafts")!.messages.length, 1);
	assert.equal(bridge.boxes.get("Trash")!.messages.length, 1);
	await assert.rejects(proton.createDraft({ body: "x", replacesId: "INBOX#7#1" }), /Only a message in Drafts/);
	// Answering their own message carries on with the person they wrote to.
	assert.deepEqual((await proton.createDraft({ body: "Any news?", replyToId: "All Mail#7#2" })).to, ["ana@client.test"]);
});

test("stripHtml unescapes once", () => {
	assert.equal(stripHtml("<p>a &amp;lt; b&nbsp;&#x2014; &bogus; c</p>"), "a &lt; b — &bogus; c");
});

test("only the owner's DM can reach the mail", async (t) => {
	const { dir, proton } = setup(t);
	proton.savePassword("bridge-pass");
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const config: Config = { ...defaults, provider: "faux", model: "faux-1", thinkingLevel: "off", discordOwnerId: "owner-1", t3Url: "", allowT3: false };
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "a.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes.md")), workers: workerOptions(config, { work: join(dir, "work"), workerSessions: join(dir, "sessions") }), homeDir: dir, proton },
		context,
	);
	t.after(() => agent.harness.close(context));
	const requests: string[] = [];
	const say = async (address: string, ...replies: ReturnType<typeof fauxAssistantMessage>[]) => {
		faux.setResponses(replies.map((reply) => (request: ModelContext) => (requests.push(JSON.stringify(request)), reply)));
		const conversation = await agent.conversationFor(address, context);
		let done = () => {};
		const answered = new Promise<void>((resolve) => (done = resolve));
		const delivery = await deliver(agent.harness, conversation.id, { async send() { done(); }, working() {} }, context);
		await conversation.submit({ type: "input", content: "any new work email?" }, context);
		await answered;
		await delivery.stop();
		return conversation.agent(context);
	};

	const dm = await say(
		"discord:dm:owner-1",
		fauxAssistantMessage([fauxToolCall("tool_search", { query: "app__proton__search" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("app__proton__search", { from: "ana" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("tool_search", { query: "app__proton__save_attachment" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("app__proton__save_attachment", { message_id: "INBOX#7#1", part: "1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("One from Ana."),
	);
	assert.ok(dm.tools.some((tool) => tool.name === "app__proton__search"));
	assert.match(requests[0]!, /You can work in their work email, me@work\.test/);
	assert.match(requests[2]!, /due Friday/);
	const path = /([^"\\]+-inv\.pdf)/.exec(requests[4]!)![1]!;
	assert.ok(path.startsWith(join(dir, "inbox")));
	assert.equal(readFileSync(path, "utf8"), "%PDF");
	assert.ok(!requests.join().includes("bridge-pass"));

	const channel = await say("discord:channel:proj-1", fauxAssistantMessage("Hi."));
	assert.doesNotMatch(requests.at(-1)!, /me@work\.test/);
	assert.ok(![...channel.tools, ...channel.deferred].some((tool) => tool.name.startsWith("app__proton__")));
});
