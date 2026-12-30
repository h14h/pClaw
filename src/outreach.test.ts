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
import { Outreach, type OutreachConfig, OutreachSettings, summarize } from "./outreach.ts";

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
	assert.match(summarize(outreach.records()), /3 follow-ups came due .*: 3 the bot's own idea[\s\S]*sent 3 and stayed quiet on 0\. 1 repeated[\s\S]* 0 of those were made to wait/);
	assert.throws(() => new Outreach({ file, config: { quietHours: [22, 24] } }), /quietHours/);
});

test("a log that can't be written or read never costs a message", (t) => {
	t.mock.method(console, "error", () => {});
	const outreach = new Outreach({ file: folder(t), config: { enforce: true, perDay: 1 }, now: () => at("2026-12-30T10:00:00") });
	assert.equal(outreach.due({ id: "a", conversation: "1", asked: false, timeZone: ZONE }), undefined);
	// Someone who said stop is still left alone.
	assert.equal(outreach.due({ id: "a", conversation: "1", asked: false, timeZone: ZONE, personal: { level: "replies" } }), "drop");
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

test("the lower of the person's choice and the bot's ceiling wins, and groups never get check-ins", (t) => {
	const make = (config?: OutreachConfig, defaultLevel?: "offers") => new Outreach({ file: join(folder(t), "o.jsonl"), ...(config === undefined ? {} : { config }), ...(defaultLevel === undefined ? {} : { defaultLevel }) });
	assert.equal(make().levelFor(), "check-ins");
	assert.equal(make().levelFor({ level: "replies" }), "replies");
	assert.equal(make().levelFor({}, true), "offers");
	assert.equal(make(undefined, "offers").levelFor({ level: "check-ins" }), "offers");
	// A higher ceiling lets people opt in without moving anyone who hasn't.
	assert.equal(make({ maxLevel: "check-ins" }, "offers").levelFor(), "offers");
	assert.equal(make({ maxLevel: "check-ins" }, "offers").levelFor({ level: "check-ins" }), "check-ins");
	assert.equal(make({ maxLevel: "replies" }).levelFor(), "replies");
	assert.throws(() => make({ level: "check-ins", maxLevel: "offers" }), /above maxLevel/);
	assert.throws(() => make({ level: "loud" as "offers" }), /has to be|have to be/);
});

test("someone's own quiet hours apply even while the bot's are only watching", (t) => {
	const { outreach, clock } = limits(t, "2026-12-30T21:00:00");
	const due = (asked: boolean, quietHours: [number, number] | false) => outreach.due({ id: "a", conversation: "1", asked, timeZone: ZONE, personal: { quietHours } });
	assert.equal(due(false, [20, 10]), at("2026-12-31T10:00:00"));
	assert.equal(due(true, [20, 10]), undefined);
	clock.now = at("2026-12-30T23:30:00");
	assert.equal(due(false, false), undefined);
	const last = outreach.records().at(-1);
	assert.ok(last?.event === "due" && last.hold === undefined);
});

test("damaged settings mean the quietest level, not the default", (t) => {
	t.mock.method(console, "error", () => {});
	const file = join(folder(t), "outreach.json");
	const settings = new OutreachSettings(file);
	assert.deepEqual(settings.read(), {});
	for (const damaged of ["{", "null", '{"level":"loud"}', '{"quietHours":[22]}', '{"muted":"work"}']) {
		writeFileSync(file, damaged);
		assert.deepEqual(settings.read(), { level: "replies" }, damaged);
	}
	settings.write({ level: "offers", muted: ["work"] });
	assert.deepEqual(settings.read(), { level: "offers", muted: ["work"] });
	assert.equal(statSync(file).mode & 0o777, 0o600);
});

async function bot(t: TestContext, outreach?: OutreachConfig, extra: Partial<Config> = {}, address = "test:dm") {
	const dir = folder(t);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const config: Config = { ...defaults, provider: "faux", model: "faux-1", thinkingLevel: "off", timeZone: ZONE, t3Url: "", allowT3: false, ...(outreach === undefined ? {} : { outreach }), ...extra };
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "a.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes.md")), workers: workerOptions(config, { work: join(dir, "work"), workerSessions: join(dir, "sessions") }), homeDir: dir },
		context,
	);
	const conversation = await agent.conversationFor(address, context);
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
	return { agent, conversation, faux, sent, records, until, dir };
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

const call = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: "toolUse" });
const soon = (ms = 100) => new Date(Date.now() + ms).toISOString();
/** What tools said and the system prompt, as the model got them. */
const seen = (request: unknown) => JSON.stringify(request);

test("saying stop drops check-ins already scheduled, and reminders still arrive", async (t) => {
	const { agent, conversation, faux, sent, records, until, dir } = await bot(t);
	faux.setResponses([
		() => call("follow_up", { at: soon(1_500), note: "how was the show", asked: false, repeat: "daily" }),
		() => call("follow_up", { at: soon(1_500), note: "take the bins out", asked: true }),
		fauxAssistantMessage("have fun"),
		call("check_in_settings", { level: "replies" }),
		fauxAssistantMessage("got it, i'll stop"),
		fauxAssistantMessage("bins!"),
	]);
	await conversation.submit({ type: "input", content: "off to a show, remind me about the bins" }, context);
	await until(() => sent.length === 1);
	await conversation.submit({ type: "input", content: "stop checking in on me" }, context);
	await until(() => sent.length === 3 && records().filter((record) => record.event === "due").length === 2);
	assert.deepEqual(sent, ["have fun", "got it, i'll stop", "bins!"]);
	const dropped = records().filter((record) => record.event === "due" && record.held);
	assert.deepEqual(dropped.map((record) => record.event === "due" && [record.asked, record.level, record.hold]), [[false, "replies", ["level"]]]);
	await until(async () => Object.keys((await agent.harness.snapshot(FollowUps, conversation.id, context))?.items ?? {}).length === 0);
	assert.deepEqual(new OutreachSettings(join(dir, "outreach.json")).read(), { level: "replies" });
});

test("with several users: offers by default, each person's settings are their own, and groups have none", async (t) => {
	const users = { ana: { name: "Ana", discord: "1" }, ben: { name: "Ben", discord: "2" } };
	const { agent, conversation, faux, sent, until, dir } = await bot(t, { maxLevel: "check-ins" }, { users } as Partial<Config>, "discord:dm:1");
	const items = async (id = conversation.id) => Object.values((await agent.harness.snapshot(FollowUps, id, context))?.items ?? {});
	const requests: string[] = [];
	const then = (reply: ReturnType<typeof fauxAssistantMessage>) => (request: unknown) => {
		requests.push(seen(request));
		return reply;
	};
	const later = () => soon(60 * 60_000);
	faux.setResponses([
		then(call("follow_up", { at: later(), note: "how was the interview", asked: false })),
		then(call("follow_up", { at: later(), note: "no idea who asked" })),
		then(fauxAssistantMessage("good luck, want me to check in after?")),
	]);
	await conversation.submit({ type: "input", content: "interview tomorrow" }, context);
	await until(() => sent.length === 1);
	assert.match(requests[0]!, /No check-ins of your own here/);
	assert.match(requests[1]!, /Not scheduled: they don't get check-ins/);
	assert.deepEqual(await items(), []);

	faux.setResponses([
		then(call("follow_up", { at: later(), note: "how was the interview", asked: true })),
		then(call("check_in_settings", { level: "check-ins", mute: "work", quiet_hours: "21-9" })),
		then(call("follow_up", { at: later(), note: "how was the trip", asked: false })),
		then(fauxAssistantMessage("done")),
	]);
	await conversation.submit({ type: "input", content: "yes, and feel free to check in whenever, not about work though" }, context);
	await until(() => sent.length === 2);
	assert.deepEqual((await items()).map((item) => item.asked).sort(), [false, true]);
	assert.deepEqual(new OutreachSettings(join(dir, "users/ana/outreach.json")).read(), { quietHours: [21, 9], level: "check-ins", muted: ["work"] });

	const say = async (address: string, responses: ReturnType<typeof fauxAssistantMessage>[]) => {
		const other = await agent.conversationFor(address, context);
		const before = requests.length;
		faux.setResponses(responses.map(then));
		await other.submit({ type: "input", content: "hey" }, context);
		await until(() => requests.length === before + responses.length);
		return { other, requests: requests.slice(before) };
	};
	const ben = await say("discord:dm:2", [call("check_in_settings", {}), fauxAssistantMessage("hey")]);
	assert.match(ben.requests[1]!, /Level: offers/);
	assert.doesNotMatch(ben.requests.join(), /Don't bring these up|Not to bring up: work/);
	const group = await say("discord:channel:9", [call("check_in_settings", { level: "check-ins" }), call("follow_up", { at: later(), note: "x", asked: false }), fauxAssistantMessage("hey")]);
	assert.match(group.requests[1]!, /each person's own setting/);
	assert.match(group.requests[2]!, /Not scheduled/);
	assert.deepEqual(await items(group.other.id), []);
});

test("the ceiling can't be talked past, and muted topics come back with the bot's own ideas", async (t) => {
	const { conversation, faux, sent, until, dir } = await bot(t, { level: "offers", maxLevel: "offers" });
	const requests: string[] = [];
	const then = (reply: () => ReturnType<typeof fauxAssistantMessage>) => (request: unknown) => {
		requests.push(seen(request));
		return reply();
	};
	faux.setResponses([then(() => call("check_in_settings", { level: "check-ins" })), then(() => fauxAssistantMessage("can't"))]);
	await conversation.submit({ type: "input", content: "check in on me" }, context);
	await until(() => sent.length === 1);
	assert.match(requests[1]!, /Nothing changed: the most this bot is set up for is offers/);
	assert.deepEqual(new OutreachSettings(join(dir, "outreach.json")).read(), {});

	const free = await bot(t);
	const got: string[] = [];
	const note = (reply: () => ReturnType<typeof fauxAssistantMessage>) => (request: unknown) => {
		got.push(seen(request));
		return reply();
	};
	free.faux.setResponses([
		note(() => call("follow_up", { at: soon(600), note: "how's the gym", asked: false })),
		note(() => call("check_in_settings", { mute: "the gym" })),
		note(() => fauxAssistantMessage("ok")),
		note(() => fauxAssistantMessage("NO_REPLY")),
	]);
	await free.conversation.submit({ type: "input", content: "stop asking about the gym" }, context);
	await free.until(() => free.records().some((record) => record.event === "silent"));
	// Nobody who hasn't changed anything gets a different prompt.
	assert.doesNotMatch(got[0]!, /Don't bring these up|No check-ins of your own/);
	assert.match(got[3]!, /They asked you not to bring these up: the gym/);
	assert.deepEqual(free.sent, ["ok"]);
});
