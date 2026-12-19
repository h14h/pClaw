import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createModels, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { resolvePage } from "./agy-reader.ts";
import { defaults } from "./config.ts";
import { decisionClient, type Questions } from "./decisions.ts";
import { prepareWorkspace, runWorker, workerOptions } from "./extensions/workers.ts";
import { listProfiles, loadProfile, registerProfiles } from "./profiles.ts";
import trial from "../profiles/gemini-4-helium/trial.json" with { type: "json" };

function scratch(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pclaw-gemini-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("trial profile loads the Helium model with minimal thinking, its own rates, and no duplicates", async () => {
	const models = createModels();
	await registerProfiles(models, listProfiles().map((name) => loadProfile(name)));
	const profile = loadProfile(trial.profile);
	assert.equal(profile.thinkingLevel, "minimal");
	const model = models.getModel("google", "gemini-4-helium");
	assert.equal(model?.cost.input, 1.5);
	assert.equal(model?.cost.output, 7.5);
	assert.equal(model?.cost.cacheRead, 0.075);
	assert.equal(model?.maxTokens, 65536);
	assert.ok(model && getSupportedThinkingLevels(model).includes("minimal"));
	const bg = models.getModel("google", trial.backgroundModel);
	assert.equal(bg?.id, "gemini-3.5-flash-lite");
	assert.equal(bg?.cost.input, 0.3);
	assert.equal(bg?.cost.output, 2.5);
	const googleIds = models.getModels("google").map((each) => each.id);
	assert.equal(googleIds.length, new Set(googleIds).size);
});

test("Gemini Decisions uses the key only in the header and keeps named answers", async (t) => {
	const logFile = join(scratch(t), "log");
	const gemini = { model: trial.decisionModel, apiKey: "test-secret" };
	const questions: Questions = {
		fresh: { type: "noul", instructions: "Current?" },
		size: { type: "choice", instructions: "Which?", criteria: { quick: "Small", deep: "Large" } },
	};
	const answers = { fresh: { noul: 0.9 }, size: { choice: "quick", confidence: 0.8 } };
	let status = 200;
	const client = decisionClient({ gemini, logFile, fetchFn: async (url, init) => {
		assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/decisions");
		assert.equal(new Headers(init?.headers).get("x-goog-api-key"), gemini.apiKey);
		assert.deepEqual(JSON.parse(String(init?.body)), { model: gemini.model, input: "example", questions });
		return status === 200 ? Response.json({ answers }) : new Response(gemini.apiKey, { status });
	} });
	const request = { id: "trial", site: "message" as const, state: "example", questions };
	const result = await client.ask(request);
	assert.equal(result?.backend, "gemini");
	assert.deepEqual(result?.answers, answers);
	status = 403;
	assert.equal(await client.ask(request), undefined);
	assert.doesNotMatch(readFileSync(logFile, "utf8"), /test-secret/);
});

test("Antigravity needs a dedicated launcher and resumes its own conversation over stdin", async (t) => {
	const dir = scratch(t);
	const options = workerOptions({ ...defaults, ...trial, workerCommand: join(dir, "no-pi"), workerThinkingLevel: "high", workerQuickThinkingLevel: "medium" },
		{ work: dir, workerSessions: dir });
	prepareWorkspace(options);
	assert.equal((await runWorker(options, "job", "hello")).ok, false);
	options.agyCommand = join(dir, "fake-agy");
	writeFileSync(options.agyCommand, `#!/bin/sh
set -eu
test -z "\${GEMINI_API_KEY:-}"
read -r input
echo "$input" >> prompts
echo "$@" >> calls
echo '{"event":"init"}'
echo '{"event":"result","result":{"status":"SUCCESS","conversation_id":"isolated","response":"eight"}}'
`, { mode: 0o700 });
	assert.deepEqual(await runWorker(options, "job", "count folders", undefined, "quick"), { ok: true, output: "eight" });
	assert.equal((await runWorker(options, "job", "and now?")).ok, true);
	const [first, second] = readFileSync(join(dir, "calls"), "utf8").split("\n");
	assert.match(first!, /--model gemini-4-neon-medium/);
	for (const args of [first!, second!]) {
		assert.match(args, /mcp\(pclaw\/read_page\)/);
		assert.doesNotMatch(args, /read_url|skip-permissions/);
	}
	assert.doesNotMatch(first!, /--conversation|count folders/);
	assert.match(second!, /--model gemini-4-neon-high.*--conversation isolated/);
	assert.match(readFileSync(join(dir, "prompts"), "utf8"), /count folders/);
});

test("page reads reject local destinations, including a public name resolving to a tailnet address", async () => {
	const publicDNS = async () => "93.184.216.34";
	for (const raw of ["http://example.org", "https://example.org:8443", "https://name:pass@example.org",
		"https://localhost", "https://127.0.0.1", "https://[::ffff:7f00:1]", "file:///etc/passwd"]) {
		await assert.rejects(resolvePage(new URL(raw), publicDNS), /public HTTPS/);
	}
	const url = new URL("https://example.org/page");
	for (const address of ["100.80.1.2", "169.254.169.254", "192.168.1.1", "127.0.0.1", "10.0.0.5"]) {
		await assert.rejects(resolvePage(url, async () => address), /private/);
	}
	assert.equal(await resolvePage(url, publicDNS), "93.184.216.34");
});

test("the isolated launcher supplies a read_page tool without opening up the shell", (t) => {
	if (process.platform !== "linux" || spawnSync("bwrap", ["--version"]).status !== 0) return t.skip("Linux trial only");
	const dir = scratch(t);
	// Replace only the agent. Exercise the actual mount, configuration and stdio server.
	writeFileSync(join(dir, "agy"), `#!/bin/bash
set -eu
test -z "\${GEMINI_API_KEY:-}"
exec /opt/pclaw/node --input-type=module - <<'PROBE'
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const config = JSON.parse(readFileSync(process.env.HOME + '/.gemini/config/mcp_config.json', 'utf8'));
const {command,args} = config.mcpServers.pclaw;
const messages = [
 {method:'initialize',params:{protocolVersion:'2025-06-18'}},
 {method:'tools/list'},
 {method:'tools/call',params:{name:'read_page',arguments:{url:'https://127.0.0.1/'}}},
];
const input = messages.map((m,id)=>JSON.stringify({jsonrpc:'2.0',id,...m})).join('\\n')+'\\n';
const result = spawnSync(command,args,{input,encoding:'utf8'});
process.stderr.write(result.stderr);
process.stdout.write(result.stdout);
process.exit(result.status ?? 1);
PROBE
`, { mode: 0o700 });
	const probe = spawnSync("scripts/trial-agy.sh", [], {
		env: { HOME: dir, PATH: `${dir}:${process.env.PATH}`, GEMINI_API_KEY: "must-not-leak" },
		encoding: "utf8", timeout: 10_000,
	});
	assert.equal(probe.status, 0, probe.stderr);
	const results = probe.stdout.trim().split("\n").map((line) => JSON.parse(line).result);
	assert.deepEqual(results[1].tools.map((tool: {name: string}) => tool.name), ["read_page"]);
	assert.equal(results[2].isError, true);
	assert.match(results[2].content[0].text, /public|private/i);
});

test("SSH Neon uses host inference, sends only the command to the correct VM and resumes the same session", async (t) => {
	const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
	const { createSshSandbox } = await import("./sandbox.ts");
	const dir = scratch(t);
	const sshCommand = join(dir, "ssh");
	writeFileSync(sshCommand, `#!/bin/sh
set -eu
test -z "\${GEMINI_API_KEY:-}"
echo "$@" > "${dir}/args"
cat > "${dir}/command"
echo "probe-output"
`, { mode: 0o700 });
	const sandbox = createSshSandbox({ host: "one.example", sshCommand, cleanupCommand: "" });
	const faux = fauxProvider({ provider: "google", models: [{ id: trial.workerModel }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const worker = workerOptions({ ...defaults, ...trial, workerThinkingLevel: "high", workerQuickThinkingLevel: "medium" },
		{ work: dir, workerSessions: dir });
	worker.models = models;
	const requests: string[] = [];
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("bash", { command: "hostname" }), { stopReason: "toolUse" }),
		(request) => { requests.push(JSON.stringify(request.messages)); return fauxAssistantMessage("first done"); },
		(request) => { requests.push(JSON.stringify(request.messages)); return fauxAssistantMessage("second done"); },
	]);
	const run = (message: string) => sandbox.runWorker({
		sessionId: "session", sessionDir: dir, message, thinking: "medium",
		job: { provider: trial.workerProvider, model: trial.workerModel }, timeoutMs: 5000, workerOptions: worker,
	});
	assert.deepEqual(await run("private task"), { ok: true, output: "first done" });
	assert.equal(readFileSync(join(dir, "command"), "utf8"), "hostname\n");
	const args = readFileSync(join(dir, "args"), "utf8");
	assert.match(args, /one\.example .*bash -s/);
	assert.doesNotMatch(args, /hostname|private task/);
	assert.match(requests[0]!, /probe-output/);
	assert.deepEqual(await run("follow-up"), { ok: true, output: "second done" });
	assert.match(requests[1]!, /private task.*first done.*follow-up/);
});

test("SSH Antigravity bridges bash and view_image to the user's VM over a per-run MCP socket while denying local tools", async (t) => {
	const { createSshSandbox } = await import("./sandbox.ts");
	const dir = scratch(t);
	const sshCommand = join(dir, "ssh");
	writeFileSync(sshCommand, `#!/bin/sh
set -eu
echo "$@" > "${dir}/ssh-args"
cat > "${dir}/ssh-cmd"
echo "vm-hello-42"
`, { mode: 0o700 });
	const fakeAgy = join(dir, "fake-agy");
	writeFileSync(fakeAgy, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(dir, "agy-args"))}, JSON.stringify(process.argv.slice(2)));
const sock = process.env.PCLAW_AGY_VM_SOCK;
if (!sock) process.exit(2);
const messages = [
	{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
	{ jsonrpc: "2.0", id: 2, method: "tools/list" },
	{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bash", arguments: { command: "uname -n" } } },
];
const res = spawnSync(process.execPath, [${JSON.stringify(join(process.cwd(), "src/agy-vm-mcp.ts"))}], {
	env: { ...process.env, PCLAW_VM_SOCK: sock },
	input: messages.map((m) => JSON.stringify(m)).join("\\n") + "\\n",
	encoding: "utf8",
});
if (res.status !== 0) { console.error(res.stderr); process.exit(3); }
const replies = res.stdout.trim().split("\\n").map((l) => JSON.parse(l));
const toolNames = replies[1].result.tools.map((tool) => tool.name);
const bashOut = replies[2].result.content[0].text.trim();
console.log(JSON.stringify({ event: "init", conversation_id: "vm-conv-1" }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool", step_index: 1, state: "DONE", tool_name: "call_mcp_tool", tool_info: { parameters: { ServerName: "pclaw", ToolName: "bash", Arguments: { command: "uname -n" } }, output: bashOut } } }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: "vm-conv-1", response: toolNames.join(",") + " :: " + bashOut } }));
`, { mode: 0o700 });
	const sandbox = createSshSandbox({ host: "grug-max", sshCommand, cleanupCommand: "" });
	const worker = workerOptions({ ...defaults, ...trial, workerThinkingLevel: "high", workerQuickThinkingLevel: "medium" },
		{ work: dir, workerSessions: dir });
	prepareWorkspace(worker);
	worker.agyCommand = fakeAgy;
	const out = await sandbox.runWorker({
		sessionId: "vm-sess", sessionDir: dir, message: "check vm", thinking: "medium",
		job: { provider: "antigravity", model: "gemini-4-neon" }, timeoutMs: 10_000, workerOptions: worker,
	});
	assert.equal(out.ok, true);
	assert.match(out.output, /bash,view_image,search,read_page :: Exit 0\nvm-hello-42/);
	assert.equal(readFileSync(join(dir, "ssh-cmd"), "utf8"), "uname -n\n");
	assert.match(readFileSync(join(dir, "ssh-args"), "utf8"), /grug-max/);
	const agyArgs = JSON.parse(readFileSync(join(dir, "agy-args"), "utf8")) as string[];
	const settingsIdx = agyArgs.indexOf("--settings");
	const settings = JSON.parse(agyArgs[settingsIdx + 1]!) as { permissions: { allow: string[]; deny: string[] } };
	assert.deepEqual(settings.permissions.allow, ["mcp(pclaw/*)"]);
	assert.deepEqual(settings.permissions.deny, ["command(*)", "read_file(*)", "write_file(*)"]);
	const transcript = readFileSync(join(dir, "neon_vm-sess.jsonl"), "utf8");
	assert.match(transcript, /"name":"bash"/);
	assert.equal(readFileSync(join(dir, "agy_vm-sess.txt"), "utf8"), "vm-conv-1");
});
