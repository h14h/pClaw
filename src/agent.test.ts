import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context as ModelContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openAgent } from "./agent.ts";
import { type Config, defaults } from "./config.ts";
import { decisionClient } from "./decisions.ts";
import { deliver } from "./delivery.ts";
import { NotesUpdate } from "./extensions/memory.ts";
import { Notes } from "./extensions/notes.ts";
import { Reactions } from "./extensions/reactions.ts";
import { type WorkerOptions, Workers } from "./extensions/workers.ts";
import { museTranscript, parseMuseSession } from "./muse.ts";
import { cleanupNotes, daySince } from "./notes-cleanup.ts";
import type { StatusLines } from "./status-lines.ts";

const context = BACKGROUND_CONTEXT;
const config: Config = { ...defaults, provider: "faux", model: "faux-1", thinkingLevel: "off", timeZone: "America/Los_Angeles" };

let dir: string;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), "pclaw-test-"));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

/** A stand-in for pi: logs its session id and message, and answers with a fixed report. */
async function fakeWorkers(): Promise<WorkerOptions> {
	const command = join(dir, "fake-pi.sh");
	await writeFile(
		command,
		`#!/bin/sh
session=""
while [ $# -gt 1 ]; do
  if [ "$1" = "--session-id" ]; then session="$2"; fi
  shift
done
printf 'session=%s message=%s\\n' "$session" "$1" | tr '\\n' ' ' >> "${join(dir, "worker-calls.log")}"
echo >> "${join(dir, "worker-calls.log")}"
echo "walnut case is \\$135, ships free"
`,
	);
	await chmod(command, 0o755);
	return {
		command,
		provider: "xai",
		model: "grok-4.7",
		thinkingLevel: "high",
		timeoutMs: 10_000,
		cwd: join(dir, "work"),
		sessionDir: join(dir, "worker-sessions"),
		promptFile: join(dir, "worker.md"),
		toolsFile: join(dir, "worker-tools.ts"),
		cliFile: join(dir, "worker-cli.ts"),
		museCommand: join(dir, "fake-muse.sh"),
		piFallback: { provider: "xai", model: "grok-4.7" },
		quickThinkingLevel: "medium",
		skills: [],
	};
}

function setup() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	return { faux, models };
}

function inbox() {
	const sent: string[] = [];
	let waiting: (() => void) | undefined;
	return {
		sent,
		outbox: {
			async send(text: string) {
				sent.push(text);
				waiting?.();
			},
			working() {},
		},
		/** Resolve once `count` messages have been sent, or fail after `ms`. */
		until(count: number, ms = 10_000) {
			return new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`only got ${JSON.stringify(sent)}`)), ms);
				const check = () => {
					if (sent.length >= count) {
						clearTimeout(timer);
						resolve();
					}
				};
				waiting = check;
				check();
			});
		},
	};
}

/** Every request's system prompt and messages, so tests can see what the model saw. */
function lastRequestText(requests: ModelContext[]): string {
	return JSON.stringify(requests.at(-1));
}

test("a reply reaches the outbox and remember writes the notes file", async () => {
	const { faux, models } = setup();
	const requests: ModelContext[] = [];
	const notes = new Notes(join(dir, "notes-1.md"));
	faux.setResponses([
		(request) => {
			requests.push(request);
			return fauxAssistantMessage(fauxToolCall("remember", { note: "Sister Maya has surgery Tuesday" }), {
				stopReason: "toolUse",
			});
		},
		(request) => {
			requests.push(request);
			return fauxAssistantMessage("got it. hope it goes smoothly");
		},
	]);
	const storage = await openNodeSqliteStorage(join(dir, "reply.sqlite"));
	const agent = await openAgent(storage, { config, models, notes, workers: await fakeWorkers() }, context);
	const conversation = await agent.conversationFor("test:dm", context);
	const { sent, outbox, until } = inbox();
	const delivery = await deliver(agent.harness, conversation.id, outbox, context);

	await conversation.submit({ type: "input", content: "my sister maya has surgery tuesday" }, context);
	await until(1);

	assert.deepEqual(sent, ["got it. hope it goes smoothly"]);
	assert.match(notes.read(), /- Sister Maya has surgery Tuesday/);
	assert.match(lastRequestText(requests), /These instructions govern your user-facing voice/);
	assert.match(lastRequestText(requests), /You.re pclaw/);
	await delivery.stop();
	await agent.harness.close(context);
});

test("NO_REPLY is not delivered", async () => {
	const { faux, models } = setup();
	faux.setResponses([fauxAssistantMessage("NO_REPLY"), fauxAssistantMessage("still here")]);
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "silent.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-2.md")), workers: await fakeWorkers() },
		context,
	);
	const conversation = await agent.conversationFor("test:dm", context);
	const { sent, outbox, until } = inbox();
	const delivery = await deliver(agent.harness, conversation.id, outbox, context);
	await (await conversation.submit({ type: "input", content: "<follow-up>stale</follow-up>" }, context)).wait(context);
	await conversation.submit({ type: "input", content: "you there?" }, context);
	await until(1);
	assert.deepEqual(sent, ["still here"]);
	await delivery.stop();
	await agent.harness.close(context);
});

/** An outbox that logs sends and status lines in order, and a status writer that says which attempt it's on. */
function statusHarness() {
	const events: string[] = [];
	const outbox = {
		async send(text: string) {
			events.push(`send: ${text}`);
		},
		working() {},
		async status(text: string | undefined) {
			events.push(text === undefined ? "status down" : `status: ${text}`);
		},
	};
	const statusLines: StatusLines = {
		async write(failure, { retrying, earlier = [] }) {
			return `${failure.kind}, ${retrying ? "retrying" : "gave up"} after ${earlier.length} said`;
		},
		async warm() {},
	};
	return { events, outbox, statusLines };
}

const busy = JSON.stringify({ error: { message: "This model is currently experiencing high demand.", code: 503, status: "Service Unavailable" } });

test("a model error the harness retries shows a passing status line, then only the answer", async () => {
	const { faux, models } = setup();
	faux.setResponses([
		fauxAssistantMessage([], { stopReason: "error", errorMessage: busy }),
		fauxAssistantMessage("they're building cli tools with it"),
	]);
	const { events, outbox, statusLines } = statusHarness();
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "retry.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-retry.md")), workers: await fakeWorkers(), retryDelayMs: 200, statusLines },
		context,
	);
	try {
		const conversation = await agent.conversationFor("test:dm", context);
		const delivery = await deliver(agent.harness, conversation.id, outbox, context, { status: statusLines });
		await (await conversation.submit({ type: "input", content: "what are they building with it?" }, context)).wait(context);
		await delivery.stop();
		assert.deepEqual(events, ["status: busy, retrying after 0 said", "send: they're building cli tools with it", "status down"]);
	} finally {
		await agent.harness.close(context);
	}
});

test("out of retries, each attempt replaces the status line and one final line goes out", async () => {
	const { faux, models } = setup();
	faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage([], { stopReason: "error", errorMessage: busy })));
	const { events, outbox, statusLines } = statusHarness();
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "retry-out.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-retry-out.md")), workers: await fakeWorkers(), retryDelayMs: 100, statusLines },
		context,
	);
	try {
		const conversation = await agent.conversationFor("test:dm", context);
		const delivery = await deliver(agent.harness, conversation.id, outbox, context, { status: statusLines });
		await (await conversation.submit({ type: "input", content: "what are they building with it?" }, context)).wait(context).catch(() => undefined);
		await new Promise((resolve) => setTimeout(resolve, 200));
		await delivery.stop();
		assert.deepEqual(events, [
			"status: busy, retrying after 0 said",
			"status: busy, retrying after 1 said",
			"status: busy, retrying after 2 said",
			"send: busy, gave up after 3 said",
			"status down",
		]);
	} finally {
		await agent.harness.close(context);
	}
});

test("without a status writer or a status surface, a failed run still says one plain line", async () => {
	const { faux, models } = setup();
	faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage([], { stopReason: "error", errorMessage: busy })));
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "retry-plain.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-retry-plain.md")), workers: await fakeWorkers(), retryDelayMs: 100 },
		context,
	);
	try {
		const conversation = await agent.conversationFor("test:dm", context);
		const { sent, outbox, until } = inbox();
		const delivery = await deliver(agent.harness, conversation.id, outbox, context, { status: agent.statusLines });
		await conversation.submit({ type: "input", content: "what are they building with it?" }, context);
		await until(1);
		await delivery.stop();
		assert.deepEqual(sent, ["AI provider's overloaded, so I've stopped retrying. Send that again in a minute."]);
	} finally {
		await agent.harness.close(context);
	}
});

test("a follow-up fires after a restart and its reply is delivered", async () => {
	const file = join(dir, "follow-up.sqlite");
	const notes = new Notes(join(dir, "notes-3.md"));
	const due = new Date(Date.now() + 2_000).toISOString();

	// First process: schedule the follow-up, then shut down before it is due.
	{
		const { faux, models } = setup();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("follow_up", { at: due, note: "ask how the interview went", asked: false }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("good luck today"),
		]);
		const agent = await openAgent(await openNodeSqliteStorage(file), { config, models, notes, workers: await fakeWorkers() }, context);
		const conversation = await agent.conversationFor("test:dm", context);
		const { outbox, until } = inbox();
		const delivery = await deliver(agent.harness, conversation.id, outbox, context);
		await conversation.submit({ type: "input", content: "interview at 2, wish me luck" }, context);
		await until(1);
		await delivery.stop();
		await agent.harness.close(context);
	}

	// Second process: the sleeping follow-up resumes, comes due, and its answer goes out.
	{
		const { faux, models } = setup();
		let wake = "";
		faux.setResponses([
			(request) => {
				wake = JSON.stringify(request.messages.at(-1));
				return fauxAssistantMessage([fauxText("how'd the interview go?")]);
			},
		]);
		const agent = await openAgent(await openNodeSqliteStorage(file), { config, models, notes, workers: await fakeWorkers() }, context);
		const conversation = await agent.conversationFor("test:dm", context);
		const { sent, outbox, until } = inbox();
		const delivery = await deliver(agent.harness, conversation.id, outbox, context);
		await until(1);
		assert.deepEqual(sent, ["how'd the interview go?"]);
		assert.match(wake, /<follow-up>ask how the interview went<\/follow-up>/);
		await delivery.stop();
		await agent.harness.close(context);
	}
});

test("delegate runs a worker, its report comes back, and message_worker reuses its session", async () => {
	const { faux, models } = setup();
	const reports: string[] = [];
	const lastMessage = (request: ModelContext) => JSON.stringify(request.messages.at(-1));
	faux.setResponses([
		// delegate ends the turn, so the line written with the call is the reply.
		fauxAssistantMessage([fauxText("on it"), fauxToolCall("delegate", { name: "nas", brief: "find a walnut NAS case under $200" })], {
			stopReason: "toolUse",
		}),
		(request) => {
			reports.push(lastMessage(request));
			return fauxAssistantMessage("walnut case is $135 and ships free");
		},
		fauxAssistantMessage([fauxText("asking"), fauxToolCall("message_worker", { name: "nas", message: "check it fits 4 drives" })], {
			stopReason: "toolUse",
		}),
		(request) => {
			reports.push(lastMessage(request));
			return fauxAssistantMessage("yep, it fits");
		},
	]);
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "workers.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-4.md")), workers: await fakeWorkers(), decisions: decisionClient({ logFile: join(dir, "workers.jsonl") }) },
		context,
	);
	const conversation = await agent.conversationFor("test:dm", context);
	const { sent, outbox, until } = inbox();
	const delivery = await deliver(agent.harness, conversation.id, outbox, context);

	await conversation.submit({ type: "input", content: "find me a nice NAS case" }, context);
	await until(2);
	const logged = JSON.parse((await readFile(join(dir, "workers.jsonl"), "utf8")).split("\n")[0]!) as { type: string; name: string; ok: boolean; ms: number };
	assert.deepEqual([logged.type, logged.name, logged.ok], ["worker", "nas", true]);
	assert.ok(logged.ms >= 0);
	await conversation.submit({ type: "input", content: "does it fit 4 drives?" }, context);
	await until(4);

	assert.deepEqual(sent, ["on it", "walnut case is $135 and ships free", "asking", "yep, it fits"]);
	assert.match(reports[0]!, /<worker-report worker=\\"nas\\" status=\\"done\\">/);
	assert.match(reports[0]!, /walnut case is \$135/);
	const calls = (await readFile(join(dir, "worker-calls.log"), "utf8")).trim().split("\n");
	assert.equal(calls.length, 2);
	assert.match(calls[0]!, /find a walnut NAS case under \$200/);
	assert.match(calls[1]!, /check it fits 4 drives/);
	const session = (line: string) => /session=(\S+)/.exec(line)?.[1];
	assert.equal(session(calls[0]!), session(calls[1]!));
	await delivery.stop();
	await agent.harness.close(context);
});

/** A stand-in for `muse serve` (MSP v1 JSON-RPC over stdio): logs session id, args, and prompt, and streams MSP events. */
async function fakeMuse(): Promise<string> {
	const command = join(dir, "fake-muse.mjs");
	const logPath = join(dir, "muse-calls.log");
	const statePath = join(dir, "muse-sessions.json");
	await writeFile(
		command,
		`#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const stateFile = ${JSON.stringify(statePath)};
const loadSessions = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {});
const saveSessions = (s) => writeFileSync(stateFile, JSON.stringify(s));
let sessionId = "";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		send({ id: msg.id, result: { serverInfo: { name: "fake-muse", version: "1.0.0" } } });
	} else if (msg.method === "session/start") {
		sessionId = msg.params.sessionId;
		const sessions = loadSessions();
		sessions[sessionId] = true;
		saveSessions(sessions);
		send({ id: msg.id, result: { session: { sessionId, approvalMode: { mode: msg.params.approvalMode ?? "allowAll" } } } });
	} else if (msg.method === "session/resume") {
		const sessions = loadSessions();
		if (!sessions[msg.params.sessionId]) {
			send({ id: msg.id, error: { code: -32020, message: "session not found", data: { kind: "sessionNotFound" } } });
			return;
		}
		sessionId = msg.params.sessionId;
		send({ id: msg.id, result: { session: { sessionId, approvalMode: { mode: "allowAll" } } } });
	} else if (msg.method === "turn/start") {
		const prompt = msg.params.input.map((p) => p.text ?? "").join("\\n");
		const turnId = msg.params.commandId;
		appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ session: sessionId, prompt, args }) + "\\n");
		send({ id: msg.id, result: { commandId: msg.params.commandId, disposition: "started", startedNewTurn: true, status: "accepted", turnId } });
		send({ method: "turn/started", params: { sessionId, turnId, commandId: msg.params.commandId } });
		send({ method: "item/completed", params: { sessionId, item: { itemId: "u-" + turnId, kind: "userMessage", status: "completed", text: prompt, turnId } } });
		send({ method: "item/completed", params: { sessionId, item: { itemId: "t-" + turnId, kind: "toolCall", status: "completed", tool: "bash", args: JSON.stringify({ command: "ls" }), visibleOutput: "notes.txt", turnId } } });
		const reply = prompt.includes("fits") ? "yep, it fits" : "walnut case is $135";
		send({ method: "item/completed", params: { sessionId, item: { itemId: "a-" + turnId, kind: "agentMessage", messagePhase: "finalAnswer", status: "completed", text: reply, turnId } } });
		send({ method: "turn/completed", params: { sessionId, turnId, terminal: "completed" } });
	} else if (msg.method === "session/leave") {
		send({ id: msg.id, result: { commandId: msg.params.commandId, status: "accepted" } });
		process.exit(0);
	}
});
`,
	);
	await chmod(command, 0o755);
	return command;
}

test("a Muse worker gets pclaw's worker prompt once, keeps its Muse session, and its events become the transcript", async () => {
	const { faux, models } = setup();
	faux.setResponses([
		fauxAssistantMessage([fauxText("on it"), fauxToolCall("delegate", { name: "nas", brief: "find a walnut NAS case" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("walnut case is $135"),
		fauxAssistantMessage([fauxText("asking"), fauxToolCall("message_worker", { name: "nas", message: "check it fits 4 drives" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("yep, it fits"),
	]);
	await writeFile(join(dir, "worker.md"), "WORKER RULES: never make things up.");
	const workers = { ...(await fakeWorkers()), provider: "muse", model: "muse-wonder-full-1.0", museCommand: await fakeMuse(), sessionDir: join(dir, "muse-sessions") };
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "muse-workers.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-muse.md")), workers },
		context,
	);
	const conversation = await agent.conversationFor("test:muse", context);
	const { sent, outbox, until } = inbox();
	const delivery = await deliver(agent.harness, conversation.id, outbox, context);

	await conversation.submit({ type: "input", content: "find me a nice NAS case" }, context);
	await until(2);
	await conversation.submit({ type: "input", content: "does it fit 4 drives?" }, context);
	await until(4);

	assert.deepEqual(sent, ["on it", "walnut case is $135", "asking", "yep, it fits"]);
	const calls = (await readFile(join(dir, "muse-calls.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { session: string; prompt: string; args: string[] });
	assert.equal(calls.length, 2);
	assert.equal(calls[0]!.session, calls[1]!.session);
	assert.match(calls[0]!.prompt, /WORKER RULES[\s\S]*worker-cli\.ts search[\s\S]*Message from pclaw:\n\nThis is a quick job[\s\S]*find a walnut NAS case/);
	assert.doesNotMatch(calls[1]!.prompt, /WORKER RULES/);
	assert.ok(calls[0]!.args.includes("serve") && calls[0]!.args.includes("muse-wonder-full-1.0") && calls[0]!.args.includes("--disable-sandbox"));
	const job = (await agent.harness.snapshot(Workers, conversation.id, context))?.workers.nas;
	assert.equal(job?.provider, "muse");

	const transcript = parseMuseSession(await readFile(museTranscript(workers.sessionDir, calls[0]!.session), "utf8"));
	assert.deepEqual(
		transcript.map((item) => item.kind),
		["from-pclaw", "tool", "text", "from-pclaw", "tool", "text"],
	);
	assert.match((transcript[0] as { text: string }).text, /^This is a quick job/);
	// Muse's own event times aren't wall-clock time; pclaw stamps them as they arrive.
	assert.ok(Math.abs(transcript[0]!.at - Date.now()) < 60_000);
	assert.deepEqual((transcript[1] as { args: unknown }).args, { command: "ls" });
	await delivery.stop();
	await agent.harness.close(context);
});

test("a worker cut off by a restart resumes its session instead of reporting failure", async () => {
	const file = join(dir, "resume.sqlite");
	const log = join(dir, "resume-calls.log");
	const command = join(dir, "slow-pi.sh");
	// Logs each message; the first run takes long enough to be interrupted.
	await writeFile(
		command,
		`#!/bin/sh
for last; do :; done
# Write each line in one go. The harness stops the subprocess as soon as the brief appears.
line=$(printf '%s' "$last" | tr '\\n' ' ')
printf '%s\\n' "$line" >> "${log}"
case "$last" in *restarted*) echo "resumed and finished";; *) sleep 30; echo "first run finished";; esac
`,
	);
	await chmod(command, 0o755);
	const workers = { ...(await fakeWorkers()), command };
	const notes = new Notes(join(dir, "notes-5.md"));

	{
		const { faux, models } = setup();
		faux.setResponses([
			fauxAssistantMessage([fauxText("on it"), fauxToolCall("delegate", { name: "slow", brief: "take your time" })], {
				stopReason: "toolUse",
			}),
		]);
		const agent = await openAgent(await openNodeSqliteStorage(file), { config, models, notes, workers }, context);
		const conversation = await agent.conversationFor("test:dm", context);
		const { outbox, until } = inbox();
		const delivery = await deliver(agent.harness, conversation.id, outbox, context);
		await conversation.submit({ type: "input", content: "do the slow thing" }, context);
		await until(1);
		// Let the worker start, then shut down mid-run like a service restart.
		for (let i = 0; i < 50 && !(await readFile(log, "utf8").catch(() => "")).includes("take your time"); i++) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		await delivery.stop();
		await agent.harness.close(context);
	}

	{
		const { faux, models } = setup();
		const reports: string[] = [];
		faux.setResponses([
			(request) => {
				reports.push(JSON.stringify(request.messages.at(-1)));
				return fauxAssistantMessage("all done");
			},
		]);
		const agent = await openAgent(await openNodeSqliteStorage(file), { config, models, notes, workers }, context);
		const conversation = await agent.conversationFor("test:dm", context);
		const { sent, outbox, until } = inbox();
		const delivery = await deliver(agent.harness, conversation.id, outbox, context);
		await until(1, 15_000);
		assert.deepEqual(sent, ["all done"]);
		assert.match(reports[0]!, /status=\\"done\\"/);
		assert.match(reports[0]!, /resumed and finished/);
		const calls = (await readFile(log, "utf8")).trim().split("\n");
		assert.equal(calls.length, 2);
		assert.match(calls[1]!, /pclaw restarted while you were working/);
		await delivery.stop();
		await agent.harness.close(context);
	}
});

test("the formatting guide follows the app the conversation is on, ahead of per-user notes for prompt caching", async () => {
	const { faux, models } = setup();
	const requests: ModelContext[] = [];
	const record = (request: ModelContext) => {
		requests.push(request);
		return fauxAssistantMessage("hi");
	};
	faux.setResponses([record, record]);
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "formatting.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-6.md")), workers: await fakeWorkers() },
		context,
	);
	for (const address of ["discord:dm:1", "terminal"]) {
		const conversation = await agent.conversationFor(address, context);
		await (await conversation.submit({ type: "input", content: "hey" }, context)).wait(context);
	}
	const discord = JSON.stringify(requests[0]);
	assert.match(discord, /Formatting for Discord/);
	assert.doesNotMatch(discord, /Formatting for the terminal/);
	assert.ok(discord.indexOf("<formatting>") < discord.indexOf("<notes>"), "static app formatting precedes per-user notes for shared prefix caching");
	assert.match(JSON.stringify(requests[1]), /Formatting for the terminal/);
	await agent.harness.close(context);
});

test("the memory pass updates the notes once the conversation goes quiet", async () => {
	const { faux, models } = setup();
	const notes = new Notes(join(dir, "notes-7.md"));
	notes.add("Likes oat milk");
	let memoryInput = "";
	faux.setResponses([
		fauxAssistantMessage("hope it goes smoothly"),
		(request) => {
			memoryInput = JSON.stringify(request);
			return fauxAssistantMessage(
				'```json\n{"add": ["Sister Maya has surgery Tue 2026-10-06"], "remove": ["Likes oat milk"]}\n```',
			);
		},
	]);
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "memory.sqlite")),
		{ config, models, notes, workers: await fakeWorkers(), memoryQuietMs: 300 },
		context,
	);
	const conversation = await agent.conversationFor("test:dm", context);
	await (await conversation.submit({ type: "input", content: "[Fri]\nmy sister maya has surgery tuesday" }, context)).wait(context);
	for (let i = 0; i < 50 && !notes.read().includes("Maya"); i++) await new Promise((resolve) => setTimeout(resolve, 100));

	assert.equal(notes.read(), "- Sister Maya has surgery Tue 2026-10-06\n");
	assert.match(memoryInput, /them: \[Fri\]\\nmy sister maya has surgery tuesday/);
	assert.match(memoryInput, /pclaw: hope it goes smoothly/);
	const { entries } = await conversation.context(context);
	assert.ok(entries.some((entry) => NotesUpdate.is(entry)));
	await agent.harness.close(context);
});

test("notes stay frozen mid-session with zero pi.system mutation after remember(), then reload fresh after pi.reset", async () => {
	const { faux, models } = setup();
	const notes = new Notes(join(dir, "notes-delta.md"));
	notes.add("Likes oat milk");
	const requests: ModelContext[] = [];
	faux.setResponses([
		(request) => {
			requests.push(request);
			return fauxAssistantMessage("noted");
		},
		(request) => {
			requests.push(request);
			return fauxAssistantMessage(fauxToolCall("remember", { note: "Sister Maya has surgery Tuesday" }), { stopReason: "toolUse" });
		},
		(request) => {
			requests.push(request);
			return fauxAssistantMessage("saved it");
		},
		(request) => {
			requests.push(request);
			return fauxAssistantMessage("still same session");
		},
		(request) => {
			requests.push(request);
			return fauxAssistantMessage("fresh session");
		},
	]);
	const agent = await openAgent(await openNodeSqliteStorage(join(dir, "notes-delta.sqlite")), { config, models, notes, workers: await fakeWorkers() }, context);
	const conversation = await agent.conversationFor("test:notes-delta", context);
	await (await conversation.submit({ type: "input", content: "hi" }, context)).wait(context);
	await (await conversation.submit({ type: "input", content: "remember my sister maya has surgery tuesday" }, context)).wait(context);
	await (await conversation.submit({ type: "input", content: "anything else?" }, context)).wait(context);

	assert.match(notes.read(), /Sister Maya has surgery Tuesday/);
	const shownBeforeReset = (await conversation.context(context)).entries.flatMap((entry) => {
		const sections = (entry.model?.[0] as { sections?: Record<string, string | null> } | undefined)?.sections;
		return sections === undefined ? [] : [sections];
	});
	// Exactly one baseline pi.system entry: zero mid-session patches or planSections re-emits.
	assert.equal(shownBeforeReset.length, 1);
	assert.equal(shownBeforeReset[0]?.["notes-changes"], undefined);
	assert.match(shownBeforeReset[0]?.notes ?? "", /Likes oat milk/);
	assert.doesNotMatch(shownBeforeReset[0]?.notes ?? "", /Sister Maya/);

	// After pi.reset, the new baseline pi.system loads the fresh notes.md snapshot.
	await conversation.reset(undefined, context);
	await (await conversation.submit({ type: "input", content: "new morning" }, context)).wait(context);
	const shownAfterReset = (await conversation.context(context)).entries.flatMap((entry) => {
		const sections = (entry.model?.[0] as { sections?: Record<string, string | null> } | undefined)?.sections;
		return sections === undefined ? [] : [sections];
	});
	assert.equal(shownAfterReset.length, 1);
	assert.match(shownAfterReset[0]?.notes ?? "", /Likes oat milk/);
	assert.match(shownAfterReset[0]?.notes ?? "", /Sister Maya has surgery Tuesday/);
	await agent.harness.close(context);
});

test("a thread forks its channel's conversation at the message it started on", async () => {
	const { faux, models } = setup();
	const requests: ModelContext[] = [];
	const record = (text: string) => (request: ModelContext) => {
		requests.push(request);
		return fauxAssistantMessage(text);
	};
	faux.setResponses([record("walnut N4, $135"), record("ankle stuff"), record("the N4 fits 6 drives")]);
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "fork.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-8.md")), workers: await fakeWorkers() },
		context,
	);
	const channel = await agent.conversationFor("discord:channel:1", context);
	const nas = await (await channel.submit({ type: "input", content: "which NAS case?" }, context)).wait(context);
	const forkAt = nas.status === "done" && nas.type === "input" ? nas.answer : undefined;
	assert.ok(forkAt !== undefined);
	await (await channel.submit({ type: "input", content: "different topic: my ankle" }, context)).wait(context);

	const thread = await agent.forkFor("discord:thread:9", channel, forkAt, { label: "nas build" }, context);
	await (await thread.submit({ type: "input", content: "how many drives does it fit?" }, context)).wait(context);

	const seen = JSON.stringify(requests[2]);
	assert.match(seen, /which NAS case\?/);
	assert.match(seen, /walnut N4, \$135/);
	assert.doesNotMatch(seen, /my ankle/);
	assert.equal((await agent.addresses(context))["discord:thread:9"], thread.id);
	await agent.harness.close(context);
});

test("reactions track a delegated ask: topical badge while working, the model's pick when done", async () => {
	const { faux, models } = setup();
	faux.setResponses([
		fauxAssistantMessage(
			[fauxText("on it"), fauxToolCall("delegate", { name: "nas", brief: "find a quiet NAS case", emoji: "🖥️" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxToolCall("react", { emoji: "✅" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("walnut case is $135"),
		fauxAssistantMessage(fauxToolCall("react", { emoji: "❤️" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("NO_REPLY"),
	]);
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "reactions.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-9.md")), workers: await fakeWorkers() },
		context,
	);
	const conversation = await agent.conversationFor("discord:dm:1", context);
	const { sent, outbox, until } = inbox();
	const delivery = await deliver(agent.harness, conversation.id, outbox, context);
	const asks = async () => (await agent.harness.snapshot(Reactions, conversation.id, context))?.asks ?? {};

	await conversation.submit({ type: "input", content: "find me a NAS case", requestId: "discord:100" }, context);
	await until(1);
	assert.equal((await asks())["discord:100"], "🖥️");
	await until(2);
	assert.equal((await asks())["discord:100"], "✅");

	await (await conversation.submit({ type: "input", content: "thanks!", requestId: "discord:101" }, context)).wait(context);
	assert.equal((await asks())["discord:101"], "❤️");
	assert.deepEqual(sent, ["on it", "walnut case is $135"]);
	await delivery.stop();
	await agent.harness.close(context);
});

test("on Telegram, reactions become native ones (👀 while working) and react says when it swapped; Discord stays verbatim", async () => {
	const { faux, models } = setup();
	let reactResult = "";
	faux.setResponses([
		fauxAssistantMessage(
			[fauxText("on it"), fauxToolCall("delegate", { name: "dino", brief: "find a dinosaur museum", emoji: "🦖" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxToolCall("react", { emoji: "✅" }), { stopReason: "toolUse" }),
		(request) => {
			reactResult = JSON.stringify(request.messages.at(-1));
			return fauxAssistantMessage("field museum, open til 5");
		},
		fauxAssistantMessage(fauxToolCall("react", { emoji: "🪨" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("NO_REPLY"),
		fauxAssistantMessage(
			[fauxText("on it"), fauxToolCall("delegate", { name: "dino2", brief: "find another one", emoji: "🦖" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxToolCall("react", { emoji: "🪨" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("found one"),
	]);
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "reactions-telegram.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-9t.md")), workers: await fakeWorkers() },
		context,
	);
	const telegram = await agent.conversationFor("telegram:dm:1", context);
	const discord = await agent.conversationFor("discord:dm:2", context);
	const tg = inbox();
	const dc = inbox();
	const tgDelivery = await deliver(agent.harness, telegram.id, tg.outbox, context);
	const dcDelivery = await deliver(agent.harness, discord.id, dc.outbox, context);
	const asks = async (id: typeof telegram.id) => (await agent.harness.snapshot(Reactions, id, context))?.asks ?? {};

	await telegram.submit({ type: "input", content: "find me a dinosaur museum", requestId: "telegram:100" }, context);
	await tg.until(1);
	assert.equal((await asks(telegram.id))["telegram:100"], "👀");
	await tg.until(2);
	assert.equal((await asks(telegram.id))["telegram:100"], "👍");
	assert.match(reactResult, /Reacted 👍 \(Telegram does not support ✅/);

	await (await telegram.submit({ type: "input", content: "rock on", requestId: "telegram:101" }, context)).wait(context);
	assert.equal((await asks(telegram.id))["telegram:101"], "🗿");

	await discord.submit({ type: "input", content: "find another", requestId: "discord:300" }, context);
	await dc.until(1);
	assert.equal((await asks(discord.id))["discord:300"], "🦖");
	await dc.until(2);
	assert.equal((await asks(discord.id))["discord:300"], "🪨");
	await tgDelivery.stop();
	await dcDelivery.stop();
	await agent.harness.close(context);
});

test("a failed job marks its ask with a warning", async () => {
	const { faux, models } = setup();
	faux.setResponses([
		fauxAssistantMessage([fauxText("on it"), fauxToolCall("delegate", { name: "broken", brief: "x" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("that one failed, trying another way"),
	]);
	const workers = { ...(await fakeWorkers()), command: join(dir, "does-not-exist") };
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "reactions-fail.sqlite")),
		{ config, models, notes: new Notes(join(dir, "notes-10.md")), workers },
		context,
	);
	const conversation = await agent.conversationFor("discord:dm:1", context);
	const { outbox, until } = inbox();
	const delivery = await deliver(agent.harness, conversation.id, outbox, context);
	await conversation.submit({ type: "input", content: "do the thing", requestId: "discord:200" }, context);
	await until(2);
	assert.equal((await agent.harness.snapshot(Reactions, conversation.id, context))?.asks["discord:200"], "⚠️");
	await delivery.stop();
	await agent.harness.close(context);
});

test("the nightly cleanup reads the day, checks notes saved in it, and archives what it retires", async () => {
	const { faux, models } = setup();
	const notes = new Notes(join(dir, "notes-cleanup.md"));
	notes.add("Has a sister, Maya");
	let cleanupInput = "";
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("remember", { note: "Chose the Node 304 case" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("the node 304 fits that board"),
		(request) => {
			cleanupInput = JSON.stringify(request.messages);
			return fauxAssistantMessage('{"merge": [], "update": [], "retire": [{"id": "n2", "why": "pclaw suggested it; they didn\'t choose"}]}');
		},
	]);
	const started = Date.now();
	const agent = await openAgent(await openNodeSqliteStorage(join(dir, "cleanup.sqlite")), { config, models, notes, workers: await fakeWorkers() }, context);
	const conversation = await agent.conversationFor("test:dm", context);
	const { outbox, until } = inbox();
	const delivery = await deliver(agent.harness, conversation.id, outbox, context);
	await conversation.submit({ type: "input", content: "which case fits an itx board?" }, context);
	await until(1);

	const day = await daySince(agent, started - 1_000, context);
	assert.deepEqual([...day.saved], ["Chose the Node 304 case"]);
	assert.match(day.conversation, /## test:dm[\s\S]*them: which case fits an itx board\?[\s\S]*pclaw: the node 304 fits that board/);
	assert.equal((await daySince(agent, Date.now() + 60_000, context)).conversation, "");

	const archive = join(dir, "notes-cleanup-archive.md");
	const result = await cleanupNotes({ models, config, notes, archive }, day, "2026-11-10");
	assert.match(cleanupInput, /\[n1\] Has a sister, Maya.*\[n2\] \(new\) Chose the Node 304 case/);
	assert.equal(result.changes.length, 1);
	assert.equal(notes.read(), "- Has a sister, Maya\n");
	assert.match(await readFile(archive, "utf8"), /retired \(pclaw suggested it; they didn't choose\): Chose the Node 304 case/);
	await delivery.stop();
	await agent.harness.close(context);
});
