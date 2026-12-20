import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context as ModelContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openAgent } from "./agent.ts";
import { jobBoard, jobCard, serves, typingTargets } from "./channels/discord.ts";
import { type Config, defaults } from "./config.ts";
import type { WorkerItem } from "./dashboard/types.ts";
import { type Answers, armOf, decisionClient, messageGuidance, messageQuestions, parseTemplates, readTurn, turnGuidance } from "./decisions.ts";
import { compareLanes, compareModalities, type LogEvent, summarize } from "./decision-report.ts";
import { deliver } from "./delivery.ts";
import { describeActivity, type Job, type JobBackend, JobStore, type JobSurface, readItems, type ThreadItem, type ThreadView, turnEnded } from "./extensions/jobs.ts";
import { Workers } from "./extensions/workers.ts";
import { Notes } from "./extensions/notes.ts";
import { applyProfile, createProfile, listProfiles, loadProfile, profileFor } from "./profiles.ts";
import { frontPrompt, readPrompt, useProfile } from "./prompts.ts";
import { memoLabel, transcribe } from "./speech.ts";
import { T3Client, T3Down } from "./t3-client.ts";

const context = BACKGROUND_CONTEXT;
const config: Config = { ...defaults, provider: "faux", model: "faux-1", thinkingLevel: "off", timeZone: "America/Chicago", t3AllowSend: true };

let dir: string;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), "pclaw-jobs-"));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

const noul = (value: number) => ({ noul: value });
const choice = (value: string, confidence = 0.8) => ({ choice: value, confidence });
const NEEDS_YOU: Answers = {
	asks_owner: noul(0.8),
	real_decision: noul(0.9),
	failed: noul(0.05),
	waiting_on_system: noul(0.1),
	job_complete: noul(0.05),
	hard_to_undo: noul(0.1),
};

/** A decision server that gives `answers`, or fails when there are none. */
function decisionServer(answers: Answers | undefined): typeof fetch {
	return (async () => {
		if (answers === undefined) throw new Error("connection refused");
		return new Response(JSON.stringify({ answers }), { status: 200 });
	}) as typeof fetch;
}

function fakeBackend() {
	const running: ThreadView = { status: "running", activeRunId: "run-1", latestRunId: "run-1", pendingRequestCount: 0, runCount: 1, itemCount: 2, settled: false };
	const state = {
		view: running,
		items: [{ type: "assistant_message", text: "Should the map use tiles or a heightmap?" }] as ThreadItem[],
		activityItems: undefined as ThreadItem[] | undefined,
		launched: [] as Record<string, unknown>[],
		sent: [] as string[],
		interrupted: 0,
		settled: 0,
		down: false,
	};
	const up = () => {
		if (state.down) throw new T3Down("T3 isn't answering at t3.test (ECONNREFUSED).");
	};
	const backend: JobBackend = {
		launch: async (args) => {
			up();
			state.launched.push(args);
			return { threadId: "t3-thread" };
		},
		peek: async () => state.view,
		read: async (_thread, _env, from, view) => {
			const items = view === "activity" && state.activityItems !== undefined ? state.activityItems : state.items;
			return { items, position: from + items.length };
		},
		pending: async () => [],
		send: async (_thread, _env, message) => void state.sent.push(message),
		interrupt: async () => void state.interrupted++,
		settle: async () => void state.settled++,
		projects: async () => {
			up();
			return [{ id: "p-game", title: "hexfall", machine: "pc1", environmentId: "env-pc1", hasRepo: true }];
		},
		machines: async () => {
			up();
			return [{ machine: "mp1" }, { machine: "pc1", environmentId: "env-pc1" }, { machine: "mm1", environmentId: "env-mm1" }];
		},
		linkFor: async (thread) => `https://t3.example/${thread}`,
	};
	return { state, backend, running };
}

function fakeSurface(conversation: () => Promise<Awaited<ReturnType<JobSurface["conversation"]>>>) {
	const cards: string[] = [];
	const shared: string[] = [];
	const notes: string[] = [];
	const surface: JobSurface = {
		open: async (job) => (job.origin.startsWith("discord:dm:") ? undefined : { discordThreadId: "777", cardMessageId: "778" }),
		card: async (job) => void cards.push(job.state),
		note: async (_job, text) => void notes.push(text),
		board: async () => undefined,
		conversation,
		remember: async (_job, text) => void shared.push(text),
	};
	return { surface, cards, shared, notes };
}

function setup(name: string, answers: Answers | undefined, holdout = 0) {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const log = join(dir, `${name}.jsonl`);
	const decisions = decisionClient({ url: "http://decide.test", logFile: log, holdout, fetchFn: decisionServer(answers) });
	return { faux, models, decisions, log, store: new JobStore(join(dir, `${name}.json`)) };
}

const lastMessage = (request: ModelContext) => JSON.stringify(request.messages.at(-1));
const summary = (state: string, line: string) => () => fauxAssistantMessage(JSON.stringify({ state, line }));
const start = (args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage([fauxText("on it"), fauxToolCall("start_job", args)], { stopReason: "toolUse" });

async function open(name: string, parts: ReturnType<typeof setup>, backend: JobBackend, refreshMs = 3_600_000, address = "discord:channel:42", workerItems?: () => WorkerItem[]) {
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, `${name}.sqlite`)),
		{ config, models: parts.models, notes: new Notes(join(dir, `${name}-notes.md`)), decisions: parts.decisions, jobStore: parts.store, jobBackend: backend, ...(workerItems === undefined ? {} : { workerItems }) },
		context,
	);
	const conversation = await agent.conversationFor(address, context);
	const replies: string[] = [];
	const outbox = {
		async send(text: string) {
			// "on it" answers in the channel; everything after that is in the job's thread.
			replies.push(`${agent.jobs.delivery(text === "on it" ? "discord:channel:42" : "discord:thread:777", text)}: ${text}`);
		},
		working() {},
	};
	const delivery = await deliver(agent.harness, conversation.id, outbox, context);
	const { surface, cards, shared, notes } = fakeSurface(async () => conversation);
	agent.jobs.surface.current = surface;
	const keeper = agent.jobs.startKeeper(context, 3_600_000, refreshMs);
	/** Wait out everything submitted so far. */
	const idle = async () => {
		for (let quiet = 0, i = 0; quiet < 5 && i < 1_000; i++) {
			const live = await agent.harness.snapshot(LiveDoc, conversation.id, context);
			quiet = live?.run === undefined ? quiet + 1 : 0;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};
	const close = async () => {
		keeper.stop();
		await delivery.stop();
		await agent.harness.close(context);
	};
	return { agent, conversation, replies, cards, shared, notes, keeper, idle, close };
}

test("a job launches in T3, stays quiet while running, and wakes the model with a hint when a turn ends", async () => {
	const parts = setup("flow", NEEDS_YOU);
	const { state, backend, running } = fakeBackend();
	const requests: ModelContext[] = [];
	parts.faux.setResponses([
		start({ title: "Map proof", brief: "Build a desert map.", project: "hexfall", emoji: "🗺️" }),
		summary("needs_you", "Needs a call on tiles or a heightmap."),
		(request) => {
			requests.push(request);
			return fauxAssistantMessage([fauxToolCall("ping_owner", { job: parts.store.all()[0]!.id })], { stopReason: "toolUse" });
		},
		fauxAssistantMessage("tiles or a heightmap? i'd go heightmap"),
	]);
	const { conversation, replies, cards, keeper, idle, close } = await open("flow", parts, backend);

	await conversation.submit({ type: "input", content: "build me a desert map on the game project", requestId: "discord:9" }, context);
	await idle();
	const job = parts.store.all()[0]!;
	assert.equal(state.launched.length, 1);
	assert.equal(state.launched[0]!.environmentId, "env-pc1");
	assert.equal(state.launched[0]!.projectId, "p-game");
	assert.deepEqual(state.launched[0]!.workspaceStrategy, { type: "worktree", baseRef: "main" });
	assert.match(String(state.launched[0]!.message), /Build a desert map\.$/);
	assert.equal(job.discordThreadId, "777");
	assert.equal(job.machine, "pc1");

	await keeper.tick();
	assert.equal(requests.length, 0, "a running job wakes nothing");

	state.view = { ...running, status: "completed", activeRunId: null };
	await keeper.tick();
	await idle();
	assert.equal(parts.store.get(job.id)!.state, "needs_you");
	assert.equal(parts.store.get(job.id)!.status, "Needs a call on tiles or a heightmap.");
	assert.ok(cards.includes("needs_you"));
	const update = lastMessage(requests[0]!);
	assert.match(update, /<job-update job=/);
	assert.match(update, /<guidance read=/);
	assert.match(update, /worth interrupting/);
	assert.equal(replies.at(-1), "ping: tiles or a heightmap? i'd go heightmap");
	assert.equal(parts.store.get(job.id)!.pingNext, undefined);

	await keeper.tick();
	assert.equal(requests.length, 1, "the same turn is reported once");
	await close();
	const log = (await readFile(parts.log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { type: string; mode?: string });
	assert.deepEqual(log.map((event) => event.type), ["job", "decision", "guidance", "wake", "delivery"]);
	assert.equal(log.at(-1)!.mode, "ping");
});

test("with the decision model down, a job update still reaches the model, with no hint", async () => {
	const parts = setup("down", undefined);
	const { state, backend, running } = fakeBackend();
	const requests: ModelContext[] = [];
	parts.faux.setResponses([
		start({ title: "Scratch", brief: "Check something." }),
		summary("done", "All done."),
		(request) => {
			requests.push(request);
			return fauxAssistantMessage("NO_REPLY");
		},
	]);
	const { conversation, replies, keeper, idle, close } = await open("down", parts, backend);
	await conversation.submit({ type: "input", content: "check it", requestId: "discord:9" }, context);
	await idle();
	assert.equal(state.launched[0]!.scratch, true);
	state.view = { ...running, status: "completed", activeRunId: null };
	await keeper.tick();
	await idle();
	assert.match(lastMessage(requests[0]!), /<job-update/);
	assert.doesNotMatch(lastMessage(requests[0]!), /<guidance/);
	assert.equal(parts.store.all()[0]!.state, "done");
	assert.deepEqual(replies, ["moved: on it"], "a line written with the call goes in the thread");
	await close();
});

test("a machine with no projects can still run a scratch job", async () => {
	const parts = setup("scratch", NEEDS_YOU);
	const { state, backend } = fakeBackend();
	parts.faux.setResponses([start({ title: "Check", brief: "Run hostname.", machine: "MM1" })]);
	const { conversation, idle, close } = await open("scratch", parts, backend);
	await conversation.submit({ type: "input", content: "check mm1", requestId: "discord:9" }, context);
	await idle();
	assert.equal(state.launched[0]!.environmentId, "env-mm1");
	assert.equal(state.launched[0]!.scratch, true);
	assert.equal(parts.store.all()[0]!.machine, "mm1");
	await close();
});

test("a worker's thread gets updates in its own words, and only when there's something to say", async () => {
	const parts = setup("worker", { milestone: noul(0.8) });
	const { backend } = fakeBackend();
	const seen: ModelContext[] = [];
	const update = (status: string, message: string | null) => (request: ModelContext) => {
		seen.push(request);
		return fauxAssistantMessage(JSON.stringify({ status, message }));
	};
	parts.faux.setResponses([update("Reading the ledger", "two of these look stuck on docking, checking why."), update("Still on the ledger", null)]);
	const items: WorkerItem[] = [];
	const { agent, conversation, notes, cards, shared, keeper, close } = await open("worker", parts, backend, 0, "discord:channel:42", () => items);
	const setStatus = (status: "working" | "idle") =>
		conversation.commit(async (tx) => {
			(await tx.doc(Workers, conversation.id)).workers["docking-status"] = { sessionId: "session", brief: "Check docking.", status, updatedAt: 1 };
		}, context);
	await setStatus("working");
	const session = await agent.jobs.openSession({ name: "docking-status", brief: "Check docking.", sessionId: "session", conversationId: conversation.id, ask: "discord:9" }, context);
	assert.equal(session?.id, conversation.id);
	const job = parts.store.all()[0]!;
	assert.equal(job.title, "docking status");
	assert.equal(job.discordThreadId, "777");

	await keeper.tick();
	assert.deepEqual(notes, [], "nothing new, nothing to say");
	items.push({ kind: "tool", at: 1, name: "bash", args: { command: "ledger:status --issue 3117" }, result: "Dock settlement: verified" });
	await keeper.tick();
	assert.deepEqual(notes, ["two of these look stuck on docking, checking why."]);
	assert.equal(parts.store.get(job.id)!.status, "Reading the ledger");
	assert.match(JSON.stringify(seen[0]), /texting the user/, "it's pclaw's voice");
	assert.match(lastMessage(seen[0]!), /real step forward/);

	items.push({ kind: "tool", at: 2, name: "bash", args: { command: "gh issue view 3124" }, result: "open" });
	await keeper.tick();
	assert.equal(notes.length, 1, "more of the same stays off the thread");
	assert.equal(parts.store.get(job.id)!.status, "Still on the ledger", "but the card keeps up");
	assert.match(lastMessage(seen[1]!), /stuck on docking/, "it knows what it said");

	await agent.jobs.workerReporting({ name: "docking-status", conversationId: conversation.id, ok: true }, context);
	assert.equal(parts.store.get(job.id)!.state, "done");
	assert.equal(agent.jobs.delivery("discord:thread:777", "all clear, none of them are stuck.\nmore detail"), "ping", "the result reaches them");
	assert.equal(parts.store.get(job.id)!.status, "all clear, none of them are stuck.");
	assert.deepEqual(shared, ["all clear, none of them are stuck.\nmore detail"], "the channel remembers it");
	assert.equal(agent.jobs.delivery("discord:thread:777", "anything else?"), "silent");
	assert.equal(parts.store.get(job.id)!.status, "all clear, none of them are stuck.", "follow-up chat doesn't overwrite the finished worker's card");
	assert.equal(shared.length, 1);
	assert.equal(cards.at(-1), "done");
	await setStatus("idle");
	await keeper.tick();
	assert.equal(parts.store.get(job.id)!.state, "done");
	await close();
});

test("a finished worker doesn't ping someone who's already in its thread", async () => {
	const parts = setup("here", NEEDS_YOU);
	const { backend } = fakeBackend();
	const { agent, conversation, close } = await open("here", parts, backend);
	await agent.jobs.openSession({ name: "w", brief: "b", sessionId: "s", conversationId: conversation.id }, context);
	await agent.jobs.guideMessage({ id: "1", text: "how's it going", channel: "w", discordThreadId: "777" });
	await agent.jobs.workerReporting({ name: "w", conversationId: conversation.id, ok: true }, context);
	assert.equal(agent.jobs.delivery("discord:thread:777", "done"), "silent");
	await close();
});

test("delegating in a channel moves the worker into its thread, with its report and follow-ups", async () => {
	const parts = setup("session", undefined);
	const { backend } = fakeBackend();
	const command = join(dir, "fake-pi.sh");
	await writeFile(command, "#!/bin/sh\necho 'none of them are stuck'\n");
	await chmod(command, 0o755);
	const reports: string[] = [];
	parts.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("delegate", { name: "docking", brief: "Check docking." })], { stopReason: "toolUse" }),
		(request) => {
			reports.push(lastMessage(request));
			return fauxAssistantMessage("all clear, nothing's stuck");
		},
	]);
	const workers = { command, provider: "xai", model: "w", thinkingLevel: "high", timeoutMs: 10_000, cwd: join(dir, "work"), sessionDir: join(dir, "sessions"), promptFile: join(dir, "w.md"), toolsFile: join(dir, "t.ts"), cliFile: join(dir, "c.ts"), museCommand: "muse", piFallback: { provider: "xai", model: "w" }, quickThinkingLevel: "medium", skills: [] };
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "session.sqlite")),
		{ config, models: parts.models, notes: new Notes(join(dir, "session-notes.md")), decisions: parts.decisions, jobStore: parts.store, jobBackend: backend, workers },
		context,
	);
	const channel = await agent.conversationFor("discord:channel:42", context);
	const thread = await agent.conversationFor("discord:thread:777", context);
	const { surface } = fakeSurface(async () => thread);
	agent.jobs.surface.current = surface;
	const inChannel: string[] = [];
	const inThread: string[] = [];
	const quiet = () => undefined;
	const channelDelivery = await deliver(agent.harness, channel.id, { send: async (text) => void inChannel.push(text), working: quiet }, context);
	const threadDelivery = await deliver(agent.harness, thread.id, { send: async (text) => void inThread.push(text), working: quiet }, context);

	await channel.submit({ type: "input", content: "are my sessions stuck?", requestId: "discord:9" }, context);
	for (let i = 0; i < 500 && inThread.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));

	assert.deepEqual(inThread, ["all clear, nothing's stuck"]);
	assert.deepEqual(inChannel, [], "the channel stays clean");
	assert.match(reports[0]!, /<worker-report worker=\\"docking\\" status=\\"done\\">/);
	assert.equal((await agent.harness.snapshot(Workers, channel.id, context))?.workers.docking, undefined);
	assert.equal((await agent.harness.snapshot(Workers, thread.id, context))?.workers.docking?.status, "idle");
	assert.equal(parts.store.all()[0]!.state, "done");
	await channelDelivery.stop();
	await threadDelivery.stop();
	await agent.harness.close(context);
});

test("a worker in a DM needs no thread", async () => {
	const parts = setup("worker-dm", NEEDS_YOU);
	const { backend } = fakeBackend();
	const { agent, conversation, close } = await open("worker-dm", parts, backend, 3_600_000, "discord:dm:1");
	assert.equal(await agent.jobs.openSession({ name: "x", brief: "y", sessionId: "s", conversationId: conversation.id }, context), undefined);
	assert.equal(parts.store.all().length, 0);
	await close();
});

test("a background job in a DM gets no Discord thread, reports where it started, and settles its T3 thread", async () => {
	const parts = setup("background", { ...NEEDS_YOU, asks_owner: noul(0.05), job_complete: noul(0.9) });
	const { state, backend, running } = fakeBackend();
	state.items = [{ type: "assistant_message", text: "Godot 4.7.2." }];
	const requests: ModelContext[] = [];
	parts.faux.setResponses([
		start({ title: "Godot version", brief: "Read the version.", machine: "pc1", background: true }),
		summary("done", "It's 4.7.2."),
		(request) => {
			requests.push(request);
			return fauxAssistantMessage("it's 4.7.2");
		},
	]);
	const { conversation, keeper, idle, close } = await open("background", parts, backend, 3_600_000, "discord:dm:1");
	await conversation.submit({ type: "input", content: "what godot is on pc1", requestId: "discord:9" }, context);
	await idle();
	const job = parts.store.all()[0]!;
	assert.equal(job.discordThreadId, undefined);
	state.view = { ...running, status: "completed", activeRunId: null };
	await keeper.tick();
	await idle();
	assert.match(lastMessage(requests[0]!), /surface=\\"none\\"/);
	assert.equal(state.settled, 1);
	state.view = { ...state.view, settled: true };
	await keeper.tick();
	assert.equal(parts.store.get(job.id)!.state, "closed");
	await close();
});

test("a control event logs the hint but doesn't show it", async () => {
	const parts = setup("control", NEEDS_YOU, 1);
	const { state, backend, running } = fakeBackend();
	const requests: ModelContext[] = [];
	parts.faux.setResponses([
		start({ title: "Scratch", brief: "Check something." }),
		summary("needs_you", "Waiting."),
		(request) => {
			requests.push(request);
			return fauxAssistantMessage("NO_REPLY");
		},
	]);
	const { conversation, keeper, idle, close } = await open("control", parts, backend);
	await conversation.submit({ type: "input", content: "check it", requestId: "discord:9" }, context);
	await idle();
	state.view = { ...running, status: "completed", activeRunId: null };
	await keeper.tick();
	await idle();
	assert.doesNotMatch(lastMessage(requests[0]!), /<guidance/);
	const log = await readFile(parts.log, "utf8");
	assert.match(log, /"type":"guidance".*"shown":false/);
	await close();
});

test("the card refreshes mid-turn without waking anyone, and the turn's end still has the agent's last words", async () => {
	const parts = setup("refresh", NEEDS_YOU);
	const { state, backend, running } = fakeBackend();
	const requests: ModelContext[] = [];
	parts.faux.setResponses([
		start({ title: "Scratch", brief: "Check something." }),
		() => fauxAssistantMessage(JSON.stringify({ status: "Asking about tiles.", message: null })),
		summary("needs_you", "Needs a call."),
		(request) => {
			requests.push(request);
			return fauxAssistantMessage("NO_REPLY");
		},
	]);
	const { conversation, keeper, idle, close } = await open("refresh", parts, backend, 0);
	await conversation.submit({ type: "input", content: "check it", requestId: "discord:9" }, context);
	await idle();
	await keeper.tick();
	assert.equal(parts.store.all()[0]!.status, "Asking about tiles.");
	assert.equal(requests.length, 0);
	state.items = [];
	state.view = { ...running, status: "completed", activeRunId: null };
	await keeper.tick();
	await idle();
	assert.match(lastMessage(requests[0]!), /tiles or a heightmap/);
	await close();
});

test("tracking an existing T3 thread doesn't report its old turns", async () => {
	const parts = setup("adopt", NEEDS_YOU);
	const { state, backend, running } = fakeBackend();
	state.view = { ...running, status: "completed", activeRunId: null, itemCount: 50 };
	parts.faux.setResponses([start({ title: "Theirs", thread_id: "existing", machine: "pc1" })]);
	const { conversation, keeper, idle, close } = await open("adopt", parts, backend);
	await conversation.submit({ type: "input", content: "keep an eye on that thread", requestId: "discord:9" }, context);
	await idle();
	await keeper.tick();
	const job = parts.store.all()[0]!;
	assert.equal(job.threadId, "existing");
	assert.equal(job.state, "idle");
	assert.equal(state.launched.length, 0);
	assert.equal(state.sent.length, 0);
	await close();
});

test("a turn counts as ended on what T3 reports, including pending questions mid-run", () => {
	const view = (patch: Partial<ThreadView>): ThreadView => ({ status: "running", activeRunId: "r", latestRunId: "r", pendingRequestCount: 0, runCount: 1, itemCount: 1, settled: false, ...patch });
	assert.equal(turnEnded(view({})), false);
	assert.equal(turnEnded(view({ status: "preparing" })), false);
	assert.equal(turnEnded(view({ status: "idle", runCount: 0 })), false);
	assert.equal(turnEnded(view({ pendingRequestCount: 1 })), true);
	assert.equal(turnEnded(view({ status: "completed" })), true);
	assert.equal(turnEnded(view({ status: "failed" })), true);
});

test("reading a thread finds the agent's last words and who spoke to it last", () => {
	assert.deepEqual(readItems([{ type: "user_message", creationSource: "mcp", text: "go" }, { type: "assistant_message", text: "done" }]), { lastMessage: "done", ownerDriving: false });
	assert.equal(readItems([{ type: "user_message", creationSource: "web", text: "try again" }]).ownerDriving, true);
	assert.deepEqual(
		readItems([{ type: "error", title: "Provider session failed to open", text: "Failed to open antigravity provider session." }]),
		{ lastError: "Provider session failed to open: Failed to open antigravity provider session.", ownerDriving: false },
	);
});

test("every template a read can pick exists", () => {
	const templates = parseTemplates(readPrompt("guidance"));
	const outcomes = ["finished", "needs_owner", "procedural", "blocked", "still_going"].map((name) => `turn.${name}`);
	const names = [...outcomes, "surface.ping", "surface.note", "surface.card", "no_news", "owner_driving", "caution"];
	names.push("message.t3_job", "message.quick_worker", "message.fresh", "message.machine_check", "message.project", "message.voice", "message.thinking_aloud", "message.status", "message.steer", "message.too_loud", "message.too_quiet", "follow_up.wait");
	for (const name of names) assert.ok(templates[name], `missing template ${name}`);
});

test("a turn's read combines d1's answers with what's known for certain", () => {
	const away = { ownerDriving: false, repeat: false };
	assert.deepEqual(readTurn(NEEDS_YOU, away), { outcome: "needs_owner", surface: "ping" });
	assert.deepEqual(readTurn({ ...NEEDS_YOU, asks_owner: noul(0.45) }, away), { outcome: "needs_owner", surface: "ping" }, "asks sit just under one half");
	assert.deepEqual(readTurn(NEEDS_YOU, { ownerDriving: true, repeat: false }), { outcome: "needs_owner", surface: "card" }, "they're already there");
	assert.deepEqual(readTurn(NEEDS_YOU, { ownerDriving: false, repeat: true }), { outcome: "needs_owner", surface: "card" }, "they've heard it");
	assert.equal(readTurn({ ...NEEDS_YOU, real_decision: noul(0.2) }, away).outcome, "procedural");
	assert.equal(readTurn({ ...NEEDS_YOU, asks_owner: noul(0.1), waiting_on_system: noul(0.95) }, away).outcome, "still_going");
	assert.equal(readTurn({ ...NEEDS_YOU, asks_owner: noul(0.1), failed: noul(0.9) }, away).outcome, "blocked");
	assert.deepEqual(readTurn({ ...NEEDS_YOU, asks_owner: noul(0.1), job_complete: noul(0.9) }, away), { outcome: "finished", surface: "ping" });
	const lowFailed = { asks_owner: noul(0.03), real_decision: noul(0.15), failed: noul(0.15), waiting_on_system: noul(0.07), job_complete: noul(0.09), hard_to_undo: noul(0.03) };
	assert.deepEqual(readTurn(lowFailed, { ownerDriving: false, repeat: false, failed: true }), { outcome: "blocked", surface: "ping" }, "a T3-reported failed run always pings as blocked");
	assert.deepEqual(readTurn(lowFailed, { ownerDriving: true, repeat: false, failed: true }), { outcome: "blocked", surface: "card" }, "unless the owner is already driving");
});

test("hints reflect the read, and stay out of the way when nothing stands out", () => {
	const hint = turnGuidance({ ...NEEDS_YOU, hard_to_undo: noul(0.9) }, { ownerDriving: true, repeat: true })!;
	assert.match(hint, /same message as last time/);
	assert.match(hint, /already seen this/);
	assert.match(hint, /card already covers/);
	assert.match(hint, /explicit yes/);
	const chat = { job_size: choice("answer"), fresh_check: noul(0.1), asks_status: noul(0.05), noise_feedback: choice("neither"), hard_to_undo: noul(0.02) };
	assert.equal(messageGuidance(chat), undefined);
	const project = { project: "hexfall", machine: "pc1" };
	const job = messageGuidance({ ...chat, job_size: choice("t3_job") }, { project })!;
	assert.match(job, /hexfall on pc1/);
	const status = messageGuidance({ ...chat, job_size: choice("t3_job"), asks_status: noul(0.9) }, { project, liveJobs: true })!;
	assert.match(status, /asking how a job is going/);
	assert.doesNotMatch(status, /open and steer/);
	assert.doesNotMatch(messageGuidance({ ...chat, job_size: choice("quick_worker", 0.75), asks_status: noul(0.6) })!, /how a job is going/, "nothing's running");
	assert.match(messageGuidance({ ...chat, fresh_check: noul(0.9) })!, /quick_search/);
	assert.match(messageGuidance({ ...chat, fresh_check: noul(0.9) }, { namesMachine: true })!, /background: true/);
	assert.doesNotMatch(messageGuidance({ ...chat, job_size: choice("t3_job"), fresh_check: noul(0.7) })!, /right now/, "build work isn't a lookup");
	assert.equal(messageGuidance({ ...chat, job_size: choice("quick_worker", 0.6) }), undefined, "a simple question can read as research");
	const musing = { ...chat, job_size: choice("t3_job"), thinking_aloud: noul(0.9), firm_ask: noul(0.05) };
	assert.match(messageGuidance(musing)!, /thinking out loud/);
	assert.doesNotMatch(messageGuidance(musing)!, /open and steer/, "an idea isn't a job");
	const memo = messageGuidance(musing, { voice: true })!;
	assert.match(memo, /pick out the asks/);
	assert.doesNotMatch(memo, /don't start work/, "a rambling memo can end in a real ask");
	assert.ok("in_job" in messageQuestions(true));
	assert.ok(!("in_job" in messageQuestions(false)));
	assert.equal(messageGuidance({ ...chat, in_job: choice("steer", 0.49) }), undefined, "weak in_job=steer does not fire message_job");
	assert.match(messageGuidance({ ...chat, in_job: choice("steer", 0.75) })!, /message_job/);
});

test("arms are stable and split near the holdout", () => {
	assert.equal(armOf("turn:a:1", 0.2), armOf("turn:a:1", 0.2));
	const controls = Array.from({ length: 2_000 }, (_, index) => armOf(`event-${index}`, 0.2)).filter((arm) => arm === "control").length;
	assert.ok(controls > 300 && controls < 500, `${controls} controls`);
});

test("typing shows wherever work is running, so silence means nothing is", () => {
	const dm = "discord:dm:1";
	const channel = "discord:channel:2";
	const none = [{ address: dm, workers: [{ status: "idle" }] }];
	assert.deepEqual(typingTargets(none, []), []);
	assert.deepEqual(typingTargets([{ address: dm, workers: [{ status: "working" }] }], []), [dm]);
	assert.deepEqual(typingTargets([], [{ origin: dm, background: true, state: "working" }]), [dm]);
	assert.deepEqual(typingTargets([], [{ origin: dm, background: true, state: "done" }]), []);
	assert.deepEqual(typingTargets([], [{ origin: channel, state: "working", discordThreadId: "9" }]), ["discord:thread:9"], "a job's thread, even a full job");
	const worker = { origin: channel, state: "working" as const, discordThreadId: "9", worker: { name: "a", conversationId: "1" as never } };
	assert.deepEqual(typingTargets([{ address: channel, workers: [{ status: "working" }] }], [worker]), ["discord:thread:9"], "the thread, not the channel too");
	assert.deepEqual(typingTargets([{ address: channel, workers: [{ status: "working" }] }], []), [channel], "with no thread, the channel");
});

test("the board channel is never served, whatever else says so", () => {
	const listed = new Set(["board", "span"]);
	assert.equal(serves("span", listed, undefined, "board"), true);
	assert.equal(serves("board", listed, undefined, "board"), false);
	assert.equal(serves("board", listed, "Projects", "board"), false);
	assert.equal(serves("game", listed, "Projects", "board"), true);
	assert.equal(serves("other", listed, "Text Channels", "board"), false);
});

test("activity for updates leaves out secrets", () => {
	const activity = describeActivity([
		{ kind: "tool", at: 1, name: "bash", args: { command: "ledger:status" }, result: "docked\nAPI_KEY=abc123\nok" },
		{ kind: "from-pclaw", at: 2, text: "brief" },
		{ kind: "thinking", at: 3, text: "hmm" },
	]);
	assert.match(activity, /ran ledger:status/);
	assert.match(activity, /docked/);
	assert.doesNotMatch(activity, /abc123|brief|hmm/);
});

test("the card and board read at a glance", () => {
	const job: Job = { id: "a", title: "Map proof", brief: "", threadId: "t", machine: "pc1", project: "hexfall", origin: "discord:channel:1", state: "needs_you", status: "Tiles or heightmap?", told: [], startedAt: 1_000_000, updatedAt: 1_000_000, discordThreadId: "9" };
	assert.match(jobCard(job), /^🙋 Needs you · pc1 · hexfall · started <t:1000:R>\nTiles or heightmap\?$/);
	assert.match(jobCard({ ...job, worker: { name: "a", conversationId: "1" as never } }), /^🙋 Needs you · started/, "where a worker runs isn't news");
	const board = jobBoard([job, { ...job, id: "b", title: "Old", state: "done", discordThreadId: "8", updatedAt: 1_000_000 }], 1_000_000);
	assert.match(board, /🙋 <#9> · pc1/);
	assert.match(board, /Last 24 hours\*\*\n✅ <#8>/);
	assert.match(jobBoard([], 1_000_000), /Nothing running/);
});

test("voice memos go to the speech server, and a failure says so", async () => {
	const sent: unknown[] = [];
	const server = (async (_url: string, init: RequestInit) => {
		sent.push(init.body);
		return new Response(JSON.stringify({ text: "keep going on the dialog", seconds: 83.4, ms: 90 }), { status: 200 });
	}) as unknown as typeof fetch;
	const heard = await transcribe("http://speech.test/", new Uint8Array([1, 2]), server);
	assert.equal(heard.text, "keep going on the dialog");
	assert.equal(sent.length, 1);
	assert.match(memoLabel(heard.seconds), /voice memo, 1m 23s/);
	assert.match(memoLabel(9), /voice memo, 9s/);
	const down = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
	await assert.rejects(transcribe("http://speech.test", new Uint8Array([1]), down), /returned 500/);
});

test("the report compares text and voice", () => {
	const at = (minutes: number) => new Date(1_800_000_000_000 + minutes * 60_000).toISOString();
	const decision = (id: string, answers: Answers): LogEvent => ({ type: "decision", id, site: "message", ok: true, at: at(0), answers });
	const lanes = compareModalities([
		{ type: "message", id: "a", modality: "voice", words: 300, channel: "general", at: at(0) },
		decision("a", { thinking_aloud: noul(0.9), firm_ask: noul(0.1), corrects: noul(0) }),
		{ type: "message", id: "b", modality: "text", words: 8, channel: "general", at: at(5) },
		decision("b", { thinking_aloud: noul(0.1), firm_ask: noul(0.9), corrects: noul(0.9) }),
		{ type: "message", id: "c", modality: "text", words: 4, channel: "general", at: at(600) },
		decision("c", { thinking_aloud: noul(0.1), firm_ask: noul(0.9), corrects: noul(0.9) }),
	]);
	assert.deepEqual(lanes.voice, { messages: 1, medianWords: 300, thinkingAloud: 1, firmAsks: 0, corrected: 1 });
	assert.equal(lanes.text!.messages, 2);
	assert.equal(lanes.text!.corrected, 0, "a correction hours later isn't about this message");
});

test("the report compares workers with background and full jobs", () => {
	const at = (minutes: number) => new Date(1_800_000_000_000 + minutes * 60_000).toISOString();
	const events: LogEvent[] = [
		{ type: "worker", at: at(0), ok: true, ms: 120_000 },
		{ type: "worker", at: at(1), ok: false, ms: 1_800_000 },
		{ type: "job", event: "start", job: "quick", background: true, at: at(0) },
		{ type: "wake", job: "quick", state: "done", at: at(1) },
		{ type: "job", event: "start", job: "big", background: false, at: at(0) },
		{ type: "wake", job: "big", state: "failed", at: at(10) },
		{ type: "wake", job: "big", state: "done", at: at(20) },
		{ type: "job", event: "start", job: "theirs", adopted: true, at: at(0) },
	];
	const lanes = compareLanes(events);
	assert.deepEqual([lanes.worker.runs, lanes.worker.failed, lanes.worker.p50min], [2, 1, 2]);
	assert.deepEqual([lanes.background.runs, lanes.background.failed, lanes.background.p50min], [1, 0, 1]);
	assert.deepEqual([lanes.job.runs, lanes.job.failed, lanes.job.p50min], [1, 1, 10]);
});

test("the report counts what a hint did against the control arm", () => {
	const at = (minutes: number) => new Date(1_800_000_000_000 + minutes * 60_000).toISOString();
	const decision = (id: string, arm: string) => ({ type: "decision", id, site: "job-turn", arm, ok: true, ms: 100, job: "j", at: at(0), templates: "v1", answers: {} });
	const read = (id: string, surface: string) => ({ type: "guidance", id, at: at(0), surface, outcome: "finished", summaryState: "done" });
	const report = summarize([
		decision("1", "guided"),
		read("1", "ping"),
		{ type: "wake", job: "j", decision: "1", arm: "guided", at: at(0) },
		{ type: "delivery", job: "j", decision: "1", mode: "ping", at: at(1) },
		{ type: "reaction", job: "j", decision: "1", emoji: "👍", at: at(2) },
		decision("2", "guided"),
		read("2", "card"),
		{ type: "wake", job: "j", decision: "2", arm: "guided", at: at(3) },
		decision("3", "control"),
		read("3", "card"),
		{ type: "wake", job: "j", decision: "3", arm: "control", at: at(4) },
		{ type: "delivery", job: "j", decision: "3", mode: "silent", at: at(5) },
		{ type: "decision", id: "m", site: "message", arm: "guided", ok: true, ms: 90, at: at(6), templates: "v1", answers: { asks_status: { noul: 0.9 }, noise_feedback: { choice: "too_loud", confidence: 0.8 } } },
		{ type: "decision", id: "x", site: "message", arm: "guided", ok: false, ms: 1500, at: at(7), templates: "v1" },
	]);
	assert.equal(report.wakes, 3);
	assert.equal(report.pings, 1);
	assert.equal(report.pingsPerWake, 1 / 3);
	assert.equal(report.arms.guided!.followed, 2);
	assert.equal(report.arms.guided!.turns, 2);
	assert.equal(report.arms.control!.followed, 0);
	assert.equal(report.statusAsks, 1);
	assert.equal(report.tooLoud, 1);
	assert.equal(report.positiveReactions, 1);
	assert.equal(report.failed, 1);
	assert.deepEqual(report.outcomeAgreement, { agree: 3, compared: 3 });
});

test("profiles are files: a copy needs no code, and hides or rewrites tools by config", () => {
	const root = mkdtempSync(join(tmpdir(), "pclaw-profiles-"));
	mkdirSync(join(root, "base"));
	writeFileSync(join(root, "base", "profile.json"), JSON.stringify({ provider: "meta", model: "one", thinkingLevel: "medium", deferredTools: ["t3_*"], toolDescriptions: { react: "new words" } }));
	writeFileSync(join(root, "base", "voice.md"), "be brief");
	writeFileSync(join(root, "base", "TUNING.md"), "history of another model");
	const made = createProfile("other", "base", { provider: "openai-codex", model: "two", thinkingLevel: "low", catalogBase: "older" }, root);
	assert.equal(made.model, "two");
	assert.deepEqual(made.deferredTools, ["t3_*"]);
	assert.equal(readFileSync(join(made.dir, "voice.md"), "utf8"), "be brief");
	assert.equal(existsSync(join(made.dir, "TUNING.md")), false, "a tuning log belongs to its model");
	assert.deepEqual(listProfiles(root), ["base", "other"]);
	assert.equal(profileFor("openai-codex", "two", root)?.name, "other");
	assert.throws(() => createProfile("other", "base", {}, root), /already exists/);
	assert.throws(() => loadProfile("nope", root), /No profile nope/);

	const tool = (name: string) => ({ name, description: "old words" }) as never;
	const applied = applyProfile({ name: "x", tools: [tool("t3_status"), tool("react"), tool("delegate")] } as never, made);
	const [t3, react, delegate] = (applied as unknown as { tools: { description: string; deferred?: boolean }[] }).tools;
	assert.equal(t3!.deferred, true);
	assert.equal(react!.description, "new words");
	assert.equal(delegate!.deferred, undefined);
	rmSync(root, { recursive: true, force: true });
});

test("a profile's prompt overrides the shared one, and anything else falls through", () => {
	const dir = mkdtempSync(join(tmpdir(), "pclaw-overlay-"));
	writeFileSync(join(dir, "guidance.md"), "## turn.finished\nmine");
	const before = loadProfile("muse-spark-1.3").dir;
	useProfile(dir);
	assert.match(readPrompt("guidance"), /mine/);
	assert.match(readPrompt("front"), /How pclaw works/);
	useProfile(before);
	assert.match(readPrompt("voice"), /texting the user/);
	assert.doesNotMatch(frontPrompt(), /Grok/);
	rmSync(dir, { recursive: true, force: true });
});

test("a job asked for while T3 is down waits, then starts itself once, with its project and machine", async () => {
	const parts = setup("t3-down", undefined);
	const { state, backend } = fakeBackend();
	state.down = true;
	const results: string[] = [];
	parts.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("list_projects", {})], { stopReason: "toolUse" }),
		(request) => {
			results.push(lastMessage(request));
			return start({ title: "Brewer designs", brief: "Sketch brewers.", project: "hexfall", machine: "pc1" });
		},
		(request) => {
			results.push(lastMessage(request));
			return fauxAssistantMessage("t3 is down on mp1, so this is queued");
		},
	]);
	const { conversation, cards, keeper, idle, close } = await open("t3-down", parts, backend);
	await conversation.submit({ type: "input", content: "design some brewers on pc1", requestId: "discord:9" }, context);
	await idle();

	assert.doesNotMatch(results[0]!, /fetch failed|"isError":true/);
	assert.match(results[0]!, /T3 isn't answering/);
	assert.match(results[1]!, /starts (by )?itself/);
	const job = parts.store.all()[0]!;
	assert.equal(job.state, "waiting");
	assert.equal(job.machine, "pc1");
	assert.equal(job.discordThreadId, "777");
	assert.equal(state.launched.length, 0);

	await keeper.tick();
	assert.equal(parts.store.get(job.id)!.state, "waiting", "still down, so still waiting");

	state.down = false;
	await keeper.tick();
	await keeper.tick();
	const started = parts.store.get(job.id)!;
	assert.equal(started.state, "working");
	assert.equal(started.threadId, "t3-thread");
	assert.equal(started.environmentId, "env-pc1");
	assert.equal(started.link, "https://t3.example/t3-thread");
	assert.equal(state.launched.length, 1);
	assert.equal(state.launched[0]!.projectId, "p-game");
	assert.ok(cards.includes("working"));
	await close();
});

test("a waiting job that can't start after all says so, and stopping one never touches T3", async () => {
	const parts = setup("t3-gone", undefined);
	const { state, backend } = fakeBackend();
	state.down = true;
	const wakes: string[] = [];
	parts.faux.setResponses([
		start({ title: "Lost", brief: "Do it.", project: "nothing-called-this" }),
		fauxAssistantMessage("queued"),
		start({ title: "Dropped", brief: "Do it." }),
		fauxAssistantMessage("queued"),
		(request) => {
			wakes.push(lastMessage(request));
			return fauxAssistantMessage("that project doesn't exist");
		},
	]);
	const { agent, conversation, keeper, idle, close } = await open("t3-gone", parts, backend);
	await conversation.submit({ type: "input", content: "one", requestId: "discord:1" }, context);
	await idle();
	await conversation.submit({ type: "input", content: "two", requestId: "discord:2" }, context);
	await idle();
	const lost = parts.store.all().find((job) => job.title === "Lost");
	const dropped = parts.store.all().find((job) => job.title === "Dropped");

	await agent.jobs.stop(dropped!.id, context);
	assert.equal(parts.store.get(dropped!.id)!.state, "stopped");
	assert.equal(state.interrupted, 0);

	state.down = false;
	await keeper.tick();
	await idle();
	assert.equal(parts.store.get(lost!.id)!.state, "failed");
	assert.match(wakes[0]!, /nothing-called-this/);
	assert.equal(state.launched.length, 0);
	await close();
});

test("a job's card and the typing rule treat waiting as nothing happening", () => {
	const job = { id: "j", title: "Brewer", brief: "", threadId: "", machine: "pc1", origin: "discord:channel:1", discordThreadId: "2", state: "waiting", status: "Waiting for T3 to come back.", told: [], startedAt: 0, updatedAt: 0 } satisfies Job;
	assert.match(jobCard(job), /Waiting/);
	assert.deepEqual(typingTargets([], [job]), []);
});

test("the T3 client names a down server, and picks up a session T3 forgot in a restart", async () => {
	const refused = (async () => {
		throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
	}) as typeof fetch;
	await assert.rejects(new T3Client("https://t3.test:8445", "token", refused).callTool("t3_project_list"), (error: Error) => error instanceof T3Down && /t3\.test:8445/.test(error.message));

	const badGateway = (async () => new Response("bad gateway", { status: 502 })) as typeof fetch;
	await assert.rejects(new T3Client("https://t3.test:8445", "token", badGateway).callTool("t3_project_list"), T3Down);

	const dropped = (async () => {
		throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
	}) as typeof fetch;
	await assert.rejects(new T3Client("https://t3.test:8445", "token", dropped).callTool("t3_project_list"), (error: Error) => !(error instanceof T3Down) && /UND_ERR_SOCKET/.test(error.message));

	let session = "first";
	const seen: string[] = [];
	const restarts = (async (_url: string, init: RequestInit) => {
		const { method, id } = JSON.parse(String(init.body)) as { method: string; id?: number };
		const sent = new Headers(init.headers).get("mcp-session-id");
		seen.push(method);
		if (method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: {} }), { headers: { "mcp-session-id": session, "content-type": "application/json" } });
		if (method === "notifications/initialized") return new Response("", { status: 202 });
		if (sent !== session) return new Response("", { status: 404 });
		return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: { ok: true } } }), { headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	const client = new T3Client("https://t3.test:8445", "token", restarts);
	assert.deepEqual(await client.callTool("t3_project_list"), { ok: true });
	session = "after-restart";
	seen.length = 0;
	assert.deepEqual(await client.callTool("t3_project_list"), { ok: true });
	assert.deepEqual(seen, ["tools/call", "initialize", "notifications/initialized", "tools/call"]);
});

test("a failed T3 run reads activity error items and pings as blocked instead of NO_REPLY", async () => {
	const lowScores: Answers = {
		asks_owner: noul(0.03),
		real_decision: noul(0.15),
		failed: noul(0.15),
		waiting_on_system: noul(0.07),
		job_complete: noul(0.09),
		hard_to_undo: noul(0.03),
	};
	const parts = setup("t3-error", lowScores);
	const { state, backend, running } = fakeBackend();
	const views: (string | undefined)[] = [];
	backend.read = async (_thread, _env, from, view) => {
		views.push(view);
		return {
			items: [
				{ type: "command_execution", title: "Workspace ready", text: "ok" },
				{ type: "error", title: "Provider session failed to open", text: "Failed to open antigravity provider session." },
			],
			position: from + 2,
		};
	};
	const requests: ModelContext[] = [];
	parts.faux.setResponses([
		start({ title: "mm1 check", brief: "Check mm1.", machine: "mm1" }),
		summary("blocked", "Antigravity provider session failed to open on mm1."),
		(request) => {
			requests.push(request);
			return fauxAssistantMessage([fauxToolCall("ping_owner", { job: parts.store.all()[0]!.id })], { stopReason: "toolUse" });
		},
		fauxAssistantMessage("mm1 couldn't open an antigravity session"),
	]);
	const { conversation, replies, keeper, idle, close } = await open("t3-error", parts, backend);
	await conversation.submit({ type: "input", content: "check mm1", requestId: "discord:9" }, context);
	await idle();

	state.view = { ...running, status: "failed", activeRunId: null };
	await keeper.tick();
	await idle();
	const job = parts.store.all()[0]!;
	assert.deepEqual(views, ["activity"]);
	assert.equal(job.state, "failed");
	assert.equal(job.status, "Antigravity provider session failed to open on mm1.");
	const update = lastMessage(requests[0]!);
	assert.match(update, /Error from T3:/);
	assert.match(update, /Provider session failed to open/);
	assert.doesNotMatch(update, /said nothing new/);
	assert.doesNotMatch(update, /NO_REPLY/);
	assert.match(update, /worth interrupting/);
	assert.equal(replies.at(-1), "ping: mm1 couldn't open an antigravity session");
	await close();
});

test("start_job validates models against the target machine's capabilities and resolves bare provider names", async () => {
	const parts = setup("caps", undefined);
	const { state, backend } = fakeBackend();
	backend.capabilities = async (envId) =>
		envId === "env-mm1"
			? [
					{ providerInstanceId: "codex", driverKind: "codex", displayName: "Codex", models: [{ id: "gpt-6.3-astra", favorite: true }, { id: "gpt-6.2-sol" }], constraints: [] },
					{ providerInstanceId: "antigravity", driverKind: "antigravity", displayName: "Antigravity", models: [], constraints: ["Provider is not authenticated."] },
				]
			: [{ providerInstanceId: "antigravity", driverKind: "antigravity", displayName: "Antigravity", models: [{ id: "gemini-4-neon", favorite: true }], constraints: [] }];
	const toolResults: string[] = [];
	parts.faux.setResponses([
		// First call omits model on mm1 -> antigravity is unauthenticated on mm1 -> rejected before launch.
		start({ title: "mm1 check", brief: "Check mm1.", machine: "mm1" }),
		(request) => {
			toolResults.push(lastMessage(request));
			// Model sees the exact available providers on mm1 and retries with bare "codex".
			return start({ title: "mm1 check", brief: "Check mm1.", machine: "mm1", model: "codex" });
		},
	]);
	const { conversation, idle, close } = await open("caps", parts, backend);
	await conversation.submit({ type: "input", content: "check mm1", requestId: "discord:9" }, context);
	await idle();
	assert.match(toolResults[0]!, /Provider is not authenticated/);
	assert.match(toolResults[0]!, /codex \(gpt-6\.3-astra/);
	assert.equal(state.launched.length, 1);
	assert.deepEqual(state.launched[0]!.modelSelection, { instanceId: "codex", model: "gpt-6.3-astra" });
	assert.equal(parts.store.all().length, 1);
	assert.equal(parts.store.all()[0]!.model, "codex/gpt-6.3-astra");
	await close();
});

test("guideMessage skips in_job for finished workers and failed jobs, and includes job_state for live T3 jobs", async () => {
	const asked: { questions: string[]; state: Record<string, unknown> }[] = [];
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const decisions = decisionClient({
		url: "http://decide.test",
		logFile: join(dir, "in-job-gate.jsonl"),
		holdout: 0,
		fetchFn: (async (_url: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { state: string; questions: Record<string, unknown> };
			asked.push({ questions: Object.keys(body.questions), state: JSON.parse(body.state) as Record<string, unknown> });
			const answers: Answers = {
				job_size: choice("answer"),
				fresh_check: noul(0.1),
				...(Object.hasOwn(body.questions, "in_job") ? { in_job: choice("steer", 0.9) } : {}),
			};
			return new Response(JSON.stringify({ answers }), { status: 200 });
		}) as typeof fetch,
	});
	const store = new JobStore(join(dir, "in-job-gate.json"));
	const { backend } = fakeBackend();
	const { agent, close } = await open("in-job-gate", { faux, models, decisions, log: join(dir, "in-job-gate.jsonl"), store }, backend);
	try {
		// 1. Finished worker in thread 777: no in_job question.
		store.put({ id: "w-1", title: "beer", brief: "", threadId: "s", worker: { name: "beer", conversationId: 1 as never }, machine: "mp1", origin: "discord:channel:42", discordThreadId: "777", state: "done", status: "blocked", told: [], startedAt: 1, updatedAt: 1 });
		const wHint = await agent.jobs.guideMessage({ id: "m1", text: "try codex on mm1", channel: "beer", discordThreadId: "777" });
		assert.equal(asked.at(-1)!.questions.includes("in_job"), false);
		assert.equal(wHint, undefined);

		// 2. Failed T3 job in thread 777: no in_job question.
		store.put({ id: "j-fail", title: "mm1", brief: "", threadId: "t1", machine: "mm1", origin: "discord:thread:777", discordThreadId: "777", state: "failed", status: "err", told: [], startedAt: 2, updatedAt: 2 });
		const fHint = await agent.jobs.guideMessage({ id: "m2", text: "why did it fail?", channel: "beer", discordThreadId: "777" });
		assert.equal(asked.at(-1)!.questions.includes("in_job"), false);
		assert.equal(fHint, undefined);

		// 3. Working T3 job in thread 777: asks in_job and passes job_state.
		store.put({ id: "j-live", title: "pc1", brief: "", threadId: "t2", machine: "pc1", origin: "discord:thread:777", discordThreadId: "777", state: "working", status: "running", told: [], startedAt: 3, updatedAt: 3 });
		const lHint = await agent.jobs.guideMessage({ id: "m3", text: "skip duneyrr", channel: "beer", discordThreadId: "777" });
		assert.equal(asked.at(-1)!.questions.includes("in_job"), true);
		assert.equal(asked.at(-1)!.state.job_state, "working");
		assert.match(lHint ?? "", /message_job/);
	} finally {
		await close();
	}
});

test("refreshRunning falls back to activity view for tool-only T3 progress", async () => {
	const parts = setup("tool-progress", { milestone: noul(0.8) });
	const { state, backend } = fakeBackend();
	const seen: ModelContext[] = [];
	parts.faux.setResponses([
		start({ title: "mm1 browser", brief: "Check Mariano's.", machine: "mm1", background: true }),
		(request) => {
			seen.push(request);
			return fauxAssistantMessage(JSON.stringify({ status: "Checking South Loop pickup in Chrome", message: "checking mariano's south loop in chrome now." }));
		},
	]);
	const { conversation, notes, keeper, idle, close } = await open("tool-progress", parts, backend, 0);
	try {
		await conversation.submit({ type: "input", content: "check marianos", requestId: "discord:9" }, context);
		await idle();
		// Running turn with tool activity only (no assistant_message in messages view).
		state.view = { status: "running", activeRunId: "r1", latestRunId: "r1", pendingRequestCount: 0, runCount: 1, itemCount: 5, settled: false };
		state.items = [];
		state.activityItems = [
			{ type: "dynamic_tool", status: "completed", title: "Checking Google Chrome" },
			{ type: "dynamic_tool", status: "completed", title: "Locating Mariano's pickup selector" },
		];
		await keeper.tick();
		assert.equal(seen.length, 1);
		assert.match(lastMessage(seen[0]!), /Locating Mariano's pickup selector/);
		assert.equal(parts.store.all()[0]!.status, "Checking South Loop pickup in Chrome");
		assert.deepEqual(notes, ["on it", "checking mariano's south loop in chrome now."]);
	} finally {
		await close();
	}
});

test("failed background jobs auto-settle and activeJobsFor reports live jobs in the same conversation", async () => {
	const parts = setup("bg-fail", { job_complete: noul(0.1), needs_owner: noul(0.1), blocked: noul(0.1), procedural: noul(0.1), ping: noul(0.1) });
	const { state, backend } = fakeBackend();
	parts.faux.setResponses([
		start({ title: "bg check", brief: "Check site.", machine: "mm1", background: true }),
		fauxAssistantMessage(JSON.stringify({ state: "blocked", line: "Provider errored." })),
		fauxAssistantMessage("that failed on mm1."),
	]);
	const { agent, conversation, keeper, idle, close } = await open("bg-fail", parts, backend);
	try {
		await conversation.submit({ type: "input", content: "check site", requestId: "discord:9" }, context);
		await idle();
		const activeBefore = await agent.jobs.activeJobsFor(conversation.id, context);
		assert.equal(activeBefore.length, 1);
		assert.match(activeBefore[0]!, /bg check/);

		state.view = { status: "failed", activeRunId: null, latestRunId: "r1", pendingRequestCount: 0, runCount: 1, itemCount: 2, settled: false };
		state.activityItems = [{ type: "error", title: "Run failed", text: "Model crashed" }];
		await keeper.tick();
		await idle();
		assert.equal(state.settled, 1, "failed background job should auto-settle after pclaw reads the error");
		assert.equal((await agent.jobs.activeJobsFor(conversation.id, context)).length, 0);
	} finally {
		await close();
	}
});
