import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context as ModelContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openAgent } from "./agent.ts";
import { type Config, defaults } from "./config.ts";
import { startDashboard } from "./dashboard/server.ts";
import { deliver } from "./delivery.ts";
import { extractSessionTranscript } from "./episodes.ts";
import { conversationText } from "./extensions/memory.ts";
import { Notes } from "./extensions/notes.ts";
import { workerOptions } from "./extensions/workers.ts";
import { McpConnection, McpSignInNeeded } from "./mcp-client.ts";
import { daySince } from "./notes-cleanup.ts";
import { dropQuotes } from "./private-answers.ts";

const TOOLS = [
	{ name: "get_accounts", description: "List accounts with balances", inputSchema: { type: "object", properties: { kind: { type: "string" } } }, annotations: { readOnlyHint: true } },
	{ name: "update_transaction", description: "Change a transaction", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false } },
	{ name: "mystery", description: "Not annotated", inputSchema: { type: "object", properties: {} } },
];

/** A remote MCP server with sign-in: single-use codes and refresh tokens, event-stream replies, and paged tools. */
async function fakeApp(t: TestContext, options: { grants?: string } = {}) {
	const state = { token: "", refresh: "", refreshes: 0, calls: [] as { name: string; arguments: unknown }[], challenge: "", registered: undefined as Record<string, unknown> | undefined, sessions: 0, session: "", down: false };
	const issue = () => {
		state.token = `access-${Math.random()}`;
		state.refresh = `refresh-${Math.random()}`;
		return { access_token: state.token, refresh_token: state.refresh, expires_in: 3600, scope: options.grants ?? "mcp:read" };
	};
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		const path = request.url ?? "/";
		const json = (status: number, value: unknown, headers: Record<string, string> = {}) => response.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(value));
		if (path === "/.well-known/oauth-protected-resource/mcp") return json(200, { resource: `${url}/mcp`, authorization_servers: [url] });
		if (path === "/.well-known/oauth-authorization-server") return json(200, { authorization_endpoint: `${url}/authorize`, token_endpoint: `${url}/token`, registration_endpoint: `${url}/register` });
		if (path === "/register") {
			state.registered = JSON.parse(body) as Record<string, unknown>;
			return json(201, { client_id: "client-1" });
		}
		if (path === "/token") {
			if (state.down) return json(503, {});
			const form = new URLSearchParams(body);
			if (form.get("grant_type") === "refresh_token") {
				if (form.get("refresh_token") !== state.refresh) return json(400, { error: "invalid_grant" });
				state.refreshes++;
				return json(200, issue());
			}
			const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
			return form.get("code") === "good-code" && challenge === state.challenge ? json(200, issue()) : json(400, { error: "invalid_grant" });
		}
		if (path !== "/mcp") return json(404, {});
		if (request.headers.authorization !== `Bearer ${state.token}`) return json(401, {});
		const rpc = JSON.parse(body) as { id?: string; method: string; params: { name: string; arguments: unknown; cursor?: string } };
		if (rpc.method === "initialize") {
			state.session = `s${++state.sessions}`;
			return json(200, { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }, { "Mcp-Session-Id": state.session });
		}
		if (request.headers["mcp-session-id"] !== state.session) return json(404, {});
		if (rpc.id === undefined) return response.writeHead(202).end();
		if (rpc.method === "tools/list") return json(200, { jsonrpc: "2.0", id: rpc.id, result: rpc.params.cursor === undefined ? { tools: TOOLS.slice(0, 1), nextCursor: "2" } : { tools: TOOLS.slice(1) } });
		state.calls.push({ name: rpc.params.name, arguments: rpc.params.arguments });
		const result = { jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "Checking: $4,242.42" }] } };
		// A notification first, and the answer split over data lines.
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\nevent: message\n${JSON.stringify(result, null, 1).split("\n").map((line) => `data: ${line}`).join("\n")}\n\n`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	return {
		state,
		url: `${url}/mcp`,
		/** What the owner's browser does: approve, and land on the local address. */
		approve(authorize: string): URL {
			const at = new URL(authorize);
			state.challenge = at.searchParams.get("code_challenge") ?? "";
			const back = new URL(at.searchParams.get("redirect_uri")!);
			back.searchParams.set("code", "good-code");
			back.searchParams.set("state", at.searchParams.get("state")!);
			return back;
		},
	};
}

function folder(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "pclaw-mcp-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function connect(url: string, file: string) {
	return new McpConnection({ server: { id: "bank", name: "Bank", url, scope: "mcp:read" }, file, redirectUri: "http://localhost:7421/callback", clientName: "Pinchy" });
}

async function signIn(app: Awaited<ReturnType<typeof fakeApp>>, connection: McpConnection) {
	const back = app.approve(await connection.startSignIn());
	await connection.finishSignIn(back.searchParams.get("code")!, back.searchParams.get("state")!);
}

test("signing in registers read-only, keeps the token private, and reads every page of tools", async (t) => {
	const app = await fakeApp(t);
	const file = join(folder(t), "bank.json");
	const connection = connect(app.url, file);
	await assert.rejects(connection.call("get_accounts", {}), McpSignInNeeded);
	await assert.rejects(connection.finishSignIn("good-code", "made-up"), /no longer the current one/);
	await signIn(app, connection);
	assert.equal(app.state.registered?.scope, "mcp:read");
	assert.deepEqual(app.state.registered?.redirect_uris, ["http://localhost:7421/callback"]);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(JSON.parse(readFileSync(file, "utf8")).pending, undefined);
	assert.deepEqual((await connection.refreshTools()).map((tool) => tool.name), ["get_accounts", "update_transaction", "mystery"]);
	assert.deepEqual(await connection.call("get_accounts", { kind: "cash" }), { text: "Checking: $4,242.42", isError: false });
	// The same file for another server isn't used: its token must not go there.
	assert.equal(connect("https://elsewhere.example/mcp", file).connected, false);
});

test("a sign-in that grants more than was asked for is refused", async (t) => {
	const app = await fakeApp(t, { grants: "mcp:read mcp:write" });
	const connection = connect(app.url, join(folder(t), "bank.json"));
	await assert.rejects(signIn(app, connection), /more than was asked for \(mcp:write\)/);
	assert.equal(connection.connected, false);
});

test("an expired token refreshes once for parallel calls, a lost session restarts, and only a refused refresh signs out", async (t) => {
	const app = await fakeApp(t);
	const connection = connect(app.url, join(folder(t), "bank.json"));
	await signIn(app, connection);
	await connection.call("get_accounts", {});
	app.state.token = "rotated";
	await Promise.all([1, 2, 3].map(() => connection.call("get_accounts", {})));
	assert.equal(app.state.refreshes, 1);
	app.state.session = "restarted";
	await Promise.all([1, 2].map(() => connection.call("get_accounts", {})));
	app.state.token = "rotated again";
	app.state.down = true;
	await assert.rejects(connection.call("get_accounts", {}), /sign-in server failed \(HTTP 503\)/);
	assert.equal(connection.connected, true);
	app.state.down = false;
	app.state.refresh = "revoked";
	await assert.rejects(connection.call("get_accounts", {}), McpSignInNeeded);
	assert.equal(connection.connected, false);
});

test("the owner connects an app from the dashboard and asks about it in their DM; nothing reaches channels, notes, or recall", async (t) => {
	const app = await fakeApp(t);
	const dir = folder(t);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const config: Config = {
		...defaults,
		provider: "faux",
		model: "faux-1",
		thinkingLevel: "off",
		discordOwnerId: "1",
		dashboardUrl: "https://claw.example/",
		mcpServers: { bank: { name: "Bank", url: app.url, scope: "mcp:read", about: "their money" } },
	};
	const notes = new Notes(join(dir, "notes.md"));
	const workers = { ...workerOptions(config, { work: join(dir, "work"), workerSessions: join(dir, "sessions") }) };
	const agent = await openAgent(await openNodeSqliteStorage(join(dir, "a.sqlite")), { config, models, notes, workers, homeDir: dir }, context);
	const dashboard = await startDashboard({ agent, config, models, notes, workers, port: 0 }, context);
	t.after(async () => {
		await dashboard.stop();
		await agent.harness.close(context);
	});
	const base = `http://127.0.0.1:${dashboard.port}`;
	const post = (path: string, fields: Record<string, string> = {}, origin = base) => fetch(`${base}${path}`, { method: "POST", redirect: "manual", headers: { Origin: origin }, body: new URLSearchParams(fields) });

	const requests: ModelContext[] = [];
	const say = async (address: string, content: string, ...replies: ReturnType<typeof fauxAssistantMessage>[]) => {
		faux.setResponses(replies.map((reply) => (request: ModelContext) => (requests.push(JSON.parse(JSON.stringify(request)) as ModelContext), reply)));
		const conversation = await agent.conversationFor(address, context);
		let done = () => {};
		const answered = new Promise<void>((resolve) => (done = resolve));
		const delivery = await deliver(agent.harness, conversation.id, { async send() { done(); }, working() {} }, context);
		await conversation.submit({ type: "input", content }, context);
		await answered;
		await delivery.stop();
		return conversation;
	};
	const seen = () => JSON.stringify(requests.at(-1));

	// Not connected: the DM gets the link, a channel hears nothing about it.
	await say("discord:dm:1", "how much is in checking?", fauxAssistantMessage("connect it first"));
	assert.match(seen(), /Bank \(their money\): not connected[^"]*https:\/\/claw\.example\/connect\/bank/);
	await say("discord:channel:9", "hi", fauxAssistantMessage("hey"));
	assert.doesNotMatch(seen(), /connected-apps|claw\.example/);
	await say("discord:dm:2", "hi", fauxAssistantMessage("hey"));
	assert.doesNotMatch(seen(), /connected-apps|claw\.example/);

	// Sign in.
	assert.equal((await fetch(`${base}/connect/nope`)).status, 404);
	assert.match(await (await fetch(`${base}/connect/bank`)).text(), /Open Bank/);
	assert.equal((await post("/connect/bank/start", {}, "https://evil.example")).status, 403);
	const started = await post("/connect/bank/start");
	assert.equal(started.status, 303);
	const back = app.approve(started.headers.get("location")!);
	assert.equal((await post("/connect/bank/finish", { address: "not an address" })).status, 400);
	const cancelled = await fetch(`${base}/callback?error=access_denied&error_description=${encodeURIComponent("<b>no</b>")}`);
	assert.equal(cancelled.status, 400);
	assert.doesNotMatch(await cancelled.text(), /<b>no/);
	const finished = await post("/connect/bank/finish", { address: back.toString() });
	assert.equal(finished.status, 200);
	assert.match(await finished.text(), /can use 1 of its 3 tools/);

	// Ask: the tool is found by search, and only the read-only one is there.
	const dm = await say(
		"discord:dm:1",
		"[now]\nhow much is in checking?",
		fauxAssistantMessage(fauxToolCall("tool_search", { query: "bank accounts balances update transaction mystery" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("app__bank__get_accounts", { kind: "cash" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("You have $4,242.42 in checking"),
	);
	assert.deepEqual(app.state.calls, [{ name: "get_accounts", arguments: { kind: "cash" } }]);
	assert.match(seen(), /Checking: \$4,242\.42/);
	const appTools = async (conversation: typeof dm) => {
		const { tools, deferred } = await conversation.agent(context);
		return [...tools, ...deferred].map((tool) => tool.name).filter((name) => name.startsWith("app__"));
	};
	assert.deepEqual(await appTools(dm), ["app__bank__get_accounts"]);
	assert.deepEqual(await appTools(await agent.conversationFor("discord:channel:9", context)), []);
	await say("discord:dm:1", '[now]\n[replying to your message from Mon: "You have $4,242.42 in checking"]\nis that a lot?', fauxAssistantMessage("4242.42 is plenty"));

	// A channel can't call it even by name.
	await say("discord:channel:9", "checking?", fauxAssistantMessage(fauxToolCall("app__bank__get_accounts", {}), { stopReason: "toolUse" }), fauxAssistantMessage("can't here"));
	assert.equal(app.state.calls.length, 1);
	assert.doesNotMatch(seen(), /4,242/);

	// What pclaw said stays out of recall, notes, and summaries; what they said is kept.
	const leak = /4,?242/;
	await agent.searchIndex.backfillAll(agent.harness, context);
	const hits = JSON.stringify(agent.searchIndex.search({ userId: "owner", query: "checking", limit: 20 }));
	assert.match(hits, /how much is in checking/);
	assert.doesNotMatch(hits, leak);
	// Indexing picks up partway through the same session.
	await say("discord:dm:1", "[now]\nand again?", fauxAssistantMessage("still 4242.42 plenty"));
	await agent.searchIndex.backfillAll(agent.harness, context);
	assert.deepEqual(agent.searchIndex.search({ userId: "owner", query: "plenty", limit: 20 }), []);
	const entries = [...(await dm.entries({ order: "ascending" }, 200, undefined, context)).items];
	for (const lines of [conversationText(entries).lines, extractSessionTranscript(entries).lines, conversationText(entries.slice(-2), true).lines]) {
		assert.match(lines.join("\n"), /them: /);
		assert.doesNotMatch(lines.join("\n"), leak);
	}
	assert.doesNotMatch((await daySince(agent, 0, context)).conversation, leak);

	let reviewed = "";
	faux.setResponses([(request) => ((reviewed = JSON.stringify(request)), fauxAssistantMessage('{"add":[],"remove":[]}'))]);
	await agent.flushMemory(dm.id, context);
	assert.match(reviewed, /how much is in checking/);
	assert.doesNotMatch(reviewed, leak);

	// A new session starts clean.
	await dm.reset(undefined, context);
	await say("discord:dm:1", "[now]\nbest hammock?", fauxAssistantMessage("a Warbonnet hammock"));
	await agent.searchIndex.backfillAll(agent.harness, context);
	assert.match(JSON.stringify(agent.searchIndex.search({ userId: "owner", query: "warbonnet" })), /Warbonnet/);
});

test("quotes of pclaw's own messages lose their text, and theirs keep it", () => {
	assert.equal(dropQuotes('[replying to your message from Mon 13:10: "You have\n$5"]\nok'), "[replying to your message from Mon 13:10]\nok");
	assert.equal(dropQuotes('[reacted 👍 to your message from Mon: "You have $5"]'), "[reacted 👍 to your message from Mon]");
	assert.equal(dropQuotes('[replying to their own message from Mon: "I have $5"]\nok'), '[replying to their own message from Mon: "I have $5"]\nok');
});

test("multi-user bots don't get connected apps", async (t) => {
	const dir = folder(t);
	const models = createModels();
	models.setProvider(fauxProvider().provider);
	const config: Config = { ...defaults, provider: "faux", model: "faux-1", users: { ann: { name: "Ann", telegram: "1" } }, telegramOwnerId: "1", mcpServers: { bank: { name: "Bank", url: "http://127.0.0.1:1/mcp" } } };
	const agent = await openAgent(await openNodeSqliteStorage(join(dir, "a.sqlite")), { config, models, notes: new Notes(join(dir, "n.md")), homeDir: dir, workers: workerOptions(config, { work: join(dir, "work"), workerSessions: join(dir, "sessions") }) }, context);
	assert.equal(agent.apps, undefined);
	await agent.harness.close(context);
});
