import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openAgent } from "./agent.ts";
import { type Config, defaults } from "./config.ts";
import { deliver, readAssistantReply, replyCollector } from "./delivery.ts";
import { FollowUps } from "./extensions/follow-ups.ts";
import { Notes } from "./extensions/notes.ts";
import { workerOptions } from "./extensions/workers.ts";
import { Outreach, type OutreachConfig, summarize } from "./outreach.ts";

const ZONE = "America/Chicago";
const at = (local: string) => Date.parse(`${local}-06:00`);
const NOTE = "Going through the last ten days of transactions now, starting with the ones that still have no category on them.";

function folder(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "pclaw-outreach-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function limits(t: TestContext, start: string, config?: OutreachConfig) {
	const clock = { now: at(start) };
	const file = join(folder(t), "outreach.jsonl");
	const outreach = new Outreach({ file, config, now: () => clock.now });
	const due = (id: string, asked = false, conversation = "1") => outreach.due({ id, conversation, asked, timeZone: ZONE });
	return { clock, file, outreach, due };
}

test("watching only: nothing is ever held, but what would have been is logged", (t) => {
	const { due, outreach } = limits(t, "2026-12-30T23:30:00");
	assert.equal(due("a"), undefined);
	const [record] = outreach.records();
	assert.ok(record?.event === "due" && record.hold?.[0] === "quiet-hours" && record.until === "2026-12-31T14:00:00.000Z");
});

test("enforced: the bot's own ideas wait for morning, and reminders people asked for never do", (t) => {
	const { clock, due, outreach } = limits(t, "2026-12-30T23:30:00", { enforce: true });
	assert.equal(due("idea"), at("2026-12-31T08:00:00"));
	assert.equal(due("asked", true), undefined);
	assert.equal(outreach.due({ id: "from before this was tracked", conversation: "1", timeZone: ZONE }), undefined);
	clock.now = at("2026-12-31T07:59:00");
	assert.equal(due("idea"), at("2026-12-31T08:00:00"));
	clock.now = at("2026-12-31T08:00:00");
	assert.equal(due("idea"), undefined);
	// Clocks go forward at 2am on 14 March 2027: still 8 in the morning there.
	clock.now = Date.parse("2027-03-14T05:30:00Z");
	assert.equal(due("spring"), Date.parse("2027-03-14T13:00:00Z"));
});

test("the daily limit counts only the bot's own ideas that were sent, in that conversation, that day", (t) => {
	const { clock, due, outreach } = limits(t, "2026-12-30T10:00:00", { enforce: true, perDay: 2 });
	const send = (id: string, asked: boolean, conversation = "1") => {
		due(id, asked, conversation);
		outreach.outcome({ id, conversation }, `hello ${id}`);
	};
	send("one", false);
	send("asked", true);
	send("elsewhere", false, "2");
	due("quiet", false);
	outreach.outcome({ id: "quiet", conversation: "1" }, undefined);
	assert.equal(due("two"), undefined);
	outreach.outcome({ id: "two", conversation: "1" }, "hello two");
	assert.equal(due("three"), at("2026-12-31T08:00:00"));
	assert.equal(due("asked too", true), undefined);
	clock.now = at("2026-12-31T08:00:00");
	assert.equal(due("three"), undefined);
});

test("the log is private, has no message text, notes repeats, and survives damage", (t) => {
	const { clock, file, due, outreach } = limits(t, "2026-12-30T10:00:00");
	due("a");
	outreach.outcome({ id: "a", conversation: "1" }, "Ana is waiting on the invoice!");
	due("b");
	outreach.outcome({ id: "b", conversation: "1" }, "ana is waiting on the invoice");
	clock.now += 24 * 60 * 60_000;
	due("c");
	outreach.outcome({ id: "c", conversation: "1" }, "Ana is waiting on the invoice!");
	assert.deepEqual(outreach.records().flatMap((record) => (record.event === "sent" ? [record.repeat === true] : [])), [false, true, false]);
	assert.doesNotMatch(readFileSync(file, "utf8"), /ana|invoice/i);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	writeFileSync(file, `not json\n${readFileSync(file, "utf8")}{"half`);
	assert.equal(outreach.records().length, 6);
	assert.match(summarize(outreach.records(), false), /3 follow-ups came due .*: 3 the bot's own idea[\s\S]*sent 3 and stayed quiet on 0\. 1 repeated[\s\S]*only watching/);
	assert.throws(() => new Outreach({ file, config: { quietHours: [22, 24] } }), /quietHours/);
});

test("a log that can't be written or read never costs a message", (t) => {
	t.mock.method(console, "error", () => {});
	const outreach = new Outreach({ file: folder(t), config: { enforce: true }, now: () => at("2026-12-30T23:30:00") });
	assert.equal(outreach.due({ id: "a", conversation: "1", asked: false, timeZone: ZONE }), undefined);
	outreach.outcome({ id: "a", conversation: "1" }, "hi");
});

test("NO_REPLY at the end: silence if nobody asked, otherwise the answer without it", () => {
	const read = (text: string) => readAssistantReply({ ...fauxAssistantMessage(text) } as AssistantMessage)!;
	assert.equal(replyCollector().take(read("Nothing new today.\n\nNO_REPLY"), true), undefined);
	assert.equal(replyCollector().take(read("Nothing new today. `NO_REPLY`")), "Nothing new today.");
	assert.equal(replyCollector().take(read("The bot replies NO_REPLY when it has nothing to say"), true), "The bot replies NO_REPLY when it has nothing to say");
	// What a person asked for still falls back to what was written along the way.
	const asked = replyCollector();
	asked.take({ kind: "interim", text: NOTE });
	assert.equal(asked.take(read("NO_REPLY")), NOTE);
});

async function bot(t: TestContext, outreach?: OutreachConfig) {
	const dir = folder(t);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const config: Config = { ...defaults, provider: "faux", model: "faux-1", thinkingLevel: "off", timeZone: ZONE, t3Url: "", allowT3: false, ...(outreach === undefined ? {} : { outreach }) };
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "a.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes.md")), workers: workerOptions(config, { work: join(dir, "work"), workerSessions: join(dir, "sessions") }), homeDir: dir },
		context,
	);
	const conversation = await agent.conversationFor("test:dm", context);
	const sent: string[] = [];
	const delivery = await deliver(agent.harness, conversation.id, { async send(text) { sent.push(text); }, working() {} }, context, {
		onFollowUp: (userEntry, text) => agent.followUpEnded(conversation.id, userEntry, text, context),
	});
	t.after(async () => {
		await delivery.stop();
		await agent.harness.close(context);
	});
	const records = () => new Outreach({ file: join(dir, "outreach.jsonl") }).records();
	const until = async (done: () => boolean | Promise<boolean>) => {
		for (let tries = 0; tries < 200; tries++) {
			if (await done()) return;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		assert.fail(`timed out: ${JSON.stringify({ sent, records: records() })}`);
	};
	return { agent, conversation, faux, sent, records, until };
}

test("a follow-up that ends in silence sends nothing, even after a long note along the way", async (t) => {
	const { conversation, faux, sent, records, until } = await bot(t);
	const soon = () => new Date(Date.now() + 100).toISOString();
	faux.setResponses([
		() => fauxAssistantMessage(fauxToolCall("follow_up", { at: soon(), note: "tidy up", asked: false }), { stopReason: "toolUse" }),
		fauxAssistantMessage("will do"),
		fauxAssistantMessage([fauxText(NOTE), fauxToolCall("list_follow_ups", {})], { stopReason: "toolUse" }),
		fauxAssistantMessage("NO_REPLY"),
		() => fauxAssistantMessage(fauxToolCall("follow_up", { at: soon(), note: "dentist", asked: true }), { stopReason: "toolUse" }),
		fauxAssistantMessage("ok"),
		fauxAssistantMessage("Dentist in an hour"),
	]);
	await conversation.submit({ type: "input", content: "keep my money tidy" }, context);
	await until(() => records().some((record) => record.event === "silent"));
	assert.deepEqual(sent, ["will do"]);
	await conversation.submit({ type: "input", content: "remind me about the dentist" }, context);
	await until(() => records().some((record) => record.event === "sent"));
	assert.deepEqual(sent, ["will do", "ok", "Dentist in an hour"]);
	assert.deepEqual(records().map((record) => (record.event === "due" ? `due asked=${record.asked}` : record.event)), ["due asked=false", "silent", "due asked=true", "sent"]);
	const [first, second] = records();
	assert.equal(first!.id, second!.id);
});

test("a held follow-up stays scheduled instead of being lost", async (t) => {
	const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", hourCycle: "h23" }).format(Date.now()));
	const { agent, conversation, faux, sent, records, until } = await bot(t, { enforce: true, quietHours: [hour, (hour + 2) % 24] });
	faux.setResponses([
		() => fauxAssistantMessage(fauxToolCall("follow_up", { at: new Date(Date.now() + 100).toISOString(), note: "how was it", asked: false }), { stopReason: "toolUse" }),
		fauxAssistantMessage("have fun"),
		fauxAssistantMessage("how was it?"),
	]);
	await conversation.submit({ type: "input", content: "off to the show" }, context);
	await until(() => records().length > 0);
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.deepEqual(sent, ["have fun"]);
	assert.equal(records().length, 1);
	assert.equal(Object.keys((await agent.harness.snapshot(FollowUps, conversation.id, context))?.items ?? {}).length, 1);
});
