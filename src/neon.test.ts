import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openAgent } from "./agent.ts";
import { defaults, type Config } from "./config.ts";
import { startDashboard } from "./dashboard/server.ts";
import type { WorkerDetail } from "./dashboard/types.ts";
import { pageReadsIn, workerItems } from "./dashboard/views.ts";
import { workerActivitySince } from "./extensions/jobs.ts";
import { Notes } from "./extensions/notes.ts";
import { prepareWorkspace, runWorker, workerOptions, Workers } from "./extensions/workers.ts";
import { type LiveWorkerHandle, WorkerRunEndedError } from "./muse-msp.ts";
import { runNeon } from "./neon.ts";
import { runRemoteGemini } from "./remote-gemini.ts";
import { formatWorkerProgress } from "./worker-progress.ts";
import trial from "../profiles/gemini-4-hydrogen/trial.json" with { type: "json" };

function setup(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pclaw-neon-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config: Config = {
		...defaults, ...trial, provider: "faux", model: "faux-1", thinkingLevel: "off", allowT3: false,
		workerThinkingLevel: "high", workerQuickThinkingLevel: "medium",
	};
	const worker = workerOptions(config, { work: join(dir, "work"), workerSessions: join(dir, "sessions") });
	worker.timeoutMs = 10000;
	prepareWorkspace(worker);
	const models = createModels();
	const neon = fauxProvider({ provider: "google", api: "fake-google", models: [{ id: trial.workerModel }] });
	models.setProvider(neon.provider);
	worker.models = models;
	return { dir, config, worker, neon, models };
}

async function until(condition: () => boolean | Promise<boolean>) {
	const end = Date.now() + 6000;
	while (!(await condition())) {
		if (Date.now() > end) throw new Error("Timed out waiting for worker activity");
		await delay(15);
	}
}

test("local worker streams tools, redirects in the same conversation and runs queued work last", async (t) => {
	const { dir, worker } = setup(t);
	worker.agyCommand = join(dir, "fake-agy");
	writeFileSync(worker.agyCommand, `#!/usr/bin/env node
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0,"utf8")).message.content;
const emit = event => console.log(JSON.stringify(event));
const step = update => emit({event:"step_update",step_update:update});
emit({event:"init",conversation_id:"same-session"});
step({step_type:"user_input",state:"DONE",step_index:0});
if (!process.argv.includes("--conversation")) {
 const tool={step_type:"tool",step_index:1,tool_name:"call_mcp_tool",tool_info:{parameters:{ServerName:"pclaw",ToolName:"read_page",Arguments:{url:"https://example.org/"}}}};
 step({...tool,state:"ACTIVE"});
 step({...tool,state:"ACTIVE"});
 const timer=setInterval(()=>{
  if(!fs.existsSync("finish")) return;
  clearInterval(timer);
  step({...tool,state:"DONE",tool_info:{...tool.tool_info,output:"example body"}});
 },10);
 setTimeout(()=>process.exit(1),5000);
} else {
 if(!process.argv.includes("same-session"))process.exit(2);
 const response=input.includes("new scope")?"corrected":"queued";
 step({step_type:"agent_response",state:"ACTIVE",step_index:2,text_delta:response,thinking:"PRIVATE"});
 step({step_type:"agent_response",state:"DONE",step_index:2});
 emit({event:"result",result:{status:"SUCCESS",conversation_id:"same-session",response}});
}
`, { mode: 0o700 });
	let handle!: LiveWorkerHandle;
	const read = () => workerItems(worker.sessionDir, "local");
	const task = runWorker(worker, "local", "read sources", undefined, "quick", undefined, (h) => { handle = h; });
	await until(() => read().some((item) => item.kind === "tool"));
	assert.match(formatWorkerProgress(read(), Date.now()), /read_page.*example.org/);
	assert.equal((await handle.steer("new scope")).disposition, "steered");
	assert.equal((await handle.queue("afterwards")).disposition, "queued");
	writeFileSync(join(worker.cwd, "finish"), "");
	const result = await task;
	assert.equal(result.ok, true);
	assert.match(result.output, /^queued[\s\S]*corrected$/);
	assert.deepEqual(read().map((item) => item.kind), ["from-pclaw", "tool", "from-pclaw", "text", "from-pclaw", "text"]);
	const jsonl = readFileSync(join(worker.sessionDir, "neon_local.jsonl"), "utf8");
	assert.deepEqual(pageReadsIn(jsonl), { total: 1, failures: [] });
	assert.doesNotMatch(jsonl, /PRIVATE/);
	await assert.rejects(handle.steer("late"), WorkerRunEndedError);
});

test("remote steering preserves the running command and drops the remaining stale calls", async (t) => {
	const { worker, neon } = setup(t);
	let handle!: LiveWorkerHandle;
	const executed: string[] = [];
	const prompts: string[] = [];
	neon.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "first" }), fauxToolCall("bash", { command: "stale" })], { stopReason: "toolUse" }),
		(req) => { prompts.push(JSON.stringify(req.messages)); return fauxAssistantMessage("updated"); },
		(req) => { prompts.push(JSON.stringify(req.messages)); return fauxAssistantMessage("follow-up"); },
	]);
	const result = await runRemoteGemini({
		sessionId: "remote", sessionDir: worker.sessionDir, message: "original", workerOptions: worker, timeoutMs: 5000,
		job: { provider: worker.provider, model: worker.model }, thinking: "medium", onHandle(h) { handle = h; },
	}, {
		async shell(command) {
			executed.push(command);
			await handle.steer("revised");
			await handle.queue("later");
			return "remember this";
		},
		async getFile() { throw new Error("unexpected"); },
	});
	assert.deepEqual(executed, ["first"]);
	assert.match(prompts[0]!, /remember this.*Interrupted.*revised/);
	assert.doesNotMatch(prompts[0]!, /later/);
	assert.match(prompts[1]!, /updated.*later/);
	assert.match(result.output, /^follow-up[\s\S]*updated/);
	assert.deepEqual(workerItems(worker.sessionDir, "remote").map((item) => item.kind), ["from-pclaw", "tool", "from-pclaw", "text", "from-pclaw", "text"]);
});

test("on a service restart the brief, corrections and queued work survive together", async (t) => {
	const { dir } = setup(t);
	const controller = new AbortController();
	let handle!: LiveWorkerHandle;
	const req = { sessionId: "restart", sessionDir: dir, message: "original", timeoutMs: 5000, onHandle(h: LiveWorkerHandle) { handle = h; } };
	await assert.rejects(runNeon({ ...req, signal: controller.signal }, async () => {
		await handle.steer("correction");
		await handle.queue("follow-up");
		controller.abort();
		return { ok: true, output: "stale" };
	}));
	const seen: string[] = [];
	await runNeon({ ...req, message: "resume" }, async ({ message }) => {
		seen.push(message);
		return { ok: true, output: "done" };
	});
	assert.deepEqual(seen, ["original\n\nresume\n\ncorrection", "follow-up"]);
	assert.ok(!existsSync(join(dir, "neon_restart.pending")));
});

test("Grug chat can redirect, queue and stop while its dashboard follows the user's live session", async (t) => {
	const { dir, config, worker, neon, models } = setup(t);
	const front = fauxProvider();
	models.setProvider(front.provider);
	config.users = { test: { name: "Test", telegram: "808", sandbox: { type: "ssh", host: "test.example" } } };
	const sshCommand = join(dir, "ssh");
	writeFileSync(sshCommand, '#!/bin/sh\ncat >/dev/null\necho vm-output\n', { mode: 0o700 });
	const notes = new Notes(join(dir, "notes.md"));
	const agent = await openAgent(await openNodeSqliteStorage(join(dir, "worker.sqlite")), {
		config, models, notes, workers: worker, homeDir: dir, sshCommand,
	}, context);
	const conv = await agent.conversationFor("telegram:dm:808", context);
	const dashboard = await startDashboard({ agent, config, models, notes, workers: worker, port: 0 }, context);
	const url = "http://127.0.0.1:" + dashboard.port;
	const stream = await fetch(url + "/api/events", { signal: AbortSignal.timeout(15000) });
	const reader = stream.body!.getReader();
	const state = async () => (await agent.harness.snapshot(Workers, conv.id, context))?.workers.check;
	const send = async (content: string) => {
		const submitted = await conv.submit({ type: "input", content }, context);
		await submitted.wait(context);
	};
	const action = (name: string, args: Record<string, string>) =>
		fauxAssistantMessage([fauxText("okay"), fauxToolCall(name, { name: "check", ...args })], { stopReason: "toolUse" });
	const reports: string[] = [];
	front.setResponses([
		action("delegate", { brief: "run a check", depth: "quick" }),
		action("message_worker", { message: "adjust it" }),
		action("message_worker", { message: "do this later", mode: "queue" }),
		(req) => { reports.push(JSON.stringify(req.messages.at(-1))); return fauxAssistantMessage("finished"); },
		action("message_worker", { message: "one more" }),
		action("stop_worker", {}), fauxAssistantMessage("stopped"),
	]);
	let aborted = 0;
	const block = async (signal?: AbortSignal) => {
		if (!signal) throw new Error("expected cancellation signal");
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		aborted++;
		return fauxAssistantMessage("superseded");
	};
	const gate = Promise.withResolvers<void>();
	const inputs: string[] = [];
	neon.setResponses([
		fauxAssistantMessage(fauxToolCall("bash", { command: "echo hello" }), { stopReason: "toolUse" }),
		(_req, opts) => block(opts?.signal),
		async (req) => { inputs.push(JSON.stringify(req.messages)); await gate.promise; return fauxAssistantMessage("first answer"); },
		(req) => { inputs.push(JSON.stringify(req.messages)); return fauxAssistantMessage("last answer"); },
		(_req, opts) => block(opts?.signal),
	]);
	try {
		await send("start");
		await until(() => neon.state.callCount === 2);
		let events = "";
		while (!events.includes('"scope":"worker"')) {
			const { done, value } = await reader.read();
			if (done) break;
			events += new TextDecoder().decode(value);
		}
		assert.match(events, /"scope":"worker".*"name":"check"/);
		const detail = await (await fetch(url + "/api/conversations/" + conv.id + "/workers/check")).json() as WorkerDetail;
		assert.equal(detail.status, "working");
		assert.equal(detail.model.thinkingLevel, "medium");
		assert.match(JSON.stringify(detail.transcript), /echo hello.*vm-output/);
		assert.match(formatWorkerProgress(agent.workerItems((await state())!.sessionId), Date.now()), /echo hello/);
		await send("change");
		await until(() => inputs.length === 1);
		await send("later");
		gate.resolve();
		await until(async () => reports.length === 1 && (await state())?.status === "idle");
		assert.match(inputs[0]!, /vm-output.*adjust it/);
		assert.doesNotMatch(inputs[0]!, /superseded|do this later/);
		assert.match(inputs[1]!, /first answer.*do this later/);
		assert.match(reports[0]!, /last answer.*first answer/);
		await send("resume");
		await until(() => neon.state.callCount === 5);
		await send("stop");
		await until(async () => (await state())?.status === "stopped");
		assert.equal(aborted, 2);
		assert.equal(reports.length, 1);
	} finally {
		gate.resolve();
		await reader.cancel();
		await dashboard.stop();
		await agent.harness.close(context);
		agent.searchIndex.close();
	}
});


test("a tool completing in place counts as new progress once", () => {
	const tool = { kind: "tool" as const, at: 1, name: "search", args: {} };
	const started = workerActivitySince([tool]);
	assert.deepEqual(started.fresh, [tool]);
	const waiting = workerActivitySince([tool], 1, started.pending);
	assert.deepEqual(waiting.fresh, []);
	const result = { ...tool, result: "found" };
	const done = workerActivitySince([result], 1, waiting.pending);
	assert.deepEqual(done.fresh, [result]);
	assert.deepEqual(workerActivitySince([result], 1, done.pending).fresh, []);
});

test("Antigravity empty result after tool permission denial fails with the tool error instead of an empty report", async (t) => {
	const { dir, worker } = setup(t);
	worker.agyCommand = join(dir, "fake-agy-denied");
	writeFileSync(worker.agyCommand, `#!/usr/bin/env node
const emit = event => console.log(JSON.stringify(event));
const step = update => emit({event:"step_update",step_update:update});
emit({event:"init",conversation_id:"denied-session"});
step({step_type:"user_input",state:"DONE",step_index:0});
step({step_type:"tool",step_index:1,state:"ACTIVE",tool_name:"run_command",tool_info:{parameters:{CommandLine:"sudo -n ls"}}});
step({step_type:"tool",step_index:1,state:"ERROR",tool_name:"run_command",tool_info:{output:"",error:JSON.stringify({type:"TOOL_ERROR",message:"permission check failed for unsandboxed command: user denied permission"})}});
step({step_type:"tool",step_index:2,state:"CANCELED",tool_name:"run_command",tool_info:{parameters:{CommandLine:"df -h"},output:""}});
emit({event:"result",result:{status:"SUCCESS",conversation_id:"denied-session",response:""}});
`, { mode: 0o700 });
	const result = await runWorker(worker, "denied", "check host", undefined, "quick");
	assert.equal(result.ok, false);
	assert.match(result.output, /without a reply after a tool error/i);
	assert.match(result.output, /permission check failed for unsandboxed command/);
});

test("Antigravity empty result falls back to streamed agent_response text, or fails when nothing was said", async (t) => {
	const { dir, worker } = setup(t);
	worker.agyCommand = join(dir, "fake-agy-fallback");
	writeFileSync(worker.agyCommand, `#!/usr/bin/env node
const emit = event => console.log(JSON.stringify(event));
const step = update => emit({event:"step_update",step_update:update});
emit({event:"init",conversation_id:"fallback-session"});
step({step_type:"user_input",state:"DONE",step_index:0});
step({step_type:"agent_response",state:"ACTIVE",step_index:1,text_delta:"streamed answer"});
step({step_type:"agent_response",state:"DONE",step_index:1});
emit({event:"result",result:{status:"SUCCESS",conversation_id:"fallback-session",response:""}});
`, { mode: 0o700 });
	const streamed = await runWorker(worker, "streamed", "say hi", undefined, "quick");
	assert.equal(streamed.ok, true);
	assert.equal(streamed.output, "streamed answer");

	worker.agyCommand = join(dir, "fake-agy-empty");
	writeFileSync(worker.agyCommand, `#!/usr/bin/env node
const emit = event => console.log(JSON.stringify(event));
emit({event:"init",conversation_id:"empty-session"});
emit({event:"result",result:{status:"SUCCESS",conversation_id:"empty-session",response:"   "}});
`, { mode: 0o700 });
	const empty = await runWorker(worker, "empty", "say hi", undefined, "quick");
	assert.equal(empty.ok, false);
	assert.match(empty.output, /without a reply/i);
});
