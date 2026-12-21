import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import { changeCardMessage, mayPress } from "./channels/discord.ts";
import { type Config, defaults } from "./config.ts";
import { startDashboard } from "./dashboard/server.ts";
import { deliver } from "./delivery.ts";
import { extractSessionTranscript } from "./episodes.ts";
import { buttonId, type CardSurface, type ChangeCard, parseButton, quotable } from "./extensions/change-cards.ts";
import { FollowUps, nextWeekday } from "./extensions/follow-ups.ts";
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
async function fakeApp(t: TestContext, options: { grants?: string; tools?: unknown[]; respond?: (name: string, args: Record<string, unknown>) => string } = {}) {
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
		if (rpc.method === "tools/list") return json(200, { jsonrpc: "2.0", id: rpc.id, result: rpc.params.cursor === undefined ? { tools: (options.tools ?? TOOLS).slice(0, 1), nextCursor: "2" } : { tools: (options.tools ?? TOOLS).slice(1) } });
		state.calls.push({ name: rpc.params.name, arguments: rpc.params.arguments });
		const result = { jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: options.respond?.(rpc.params.name, rpc.params.arguments as Record<string, unknown>) ?? "Checking: $4,242.42" }] } };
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

type Edits = { category_id?: string; tag_ids?: string[]; notes?: string; review_status?: string };

/** Monarch as its editing tools behave: tags are replaced, bulk edits come in batches, and errors can look like answers. */
function fakeMonarch() {
	const row = (id: string, merchant: string, amount: number, more: Record<string, unknown> = {}) => ({ id, date: "2026-10-0" + id, pending: false, merchant, amount, formatted_amount: `$${amount}`, category_id: "c0", tag_ids: [] as string[], notes: "", review_status: "needs_review", ...more });
	const state = {
		transactions: new Map([row("1", "Corner <@1> [Grocer](https://evil.example)", 40), row("2", "Corner <@1> [Grocer](https://evil.example)", 60), row("3", "Rail Co", 90, { tag_ids: ["t1"], notes: "window seat" }), row("4", "Pending Cafe", 5, { pending: true })].map((each) => [each.id, each])),
		tags: [{ id: "t1", name: "Travel" }],
		rules: [{ id: "r1" }] as Record<string, unknown>[],
		batches: new Map<string, Map<string, Edits>>(),
		writes: [] as string[],
		/** Answer edits with an error that isn't marked as one. */
		refuse: false,
		/** Leave change_batch_id out. */
		batchless: false,
	};
	const names: Record<string, string> = { c0: "Uncategorized", c1: "Groceries", c2: "Travel & Vacation" };
	const respond = (name: string, args: Record<string, unknown>): string => {
		assert.equal(args.intent, "organizing_finances");
		if (name === "GetCategories") return JSON.stringify({ category_groups: [{ categories: [...Object.entries(names).map(([id, label]) => ({ id, name: label })), { id: "c9", name: "Old", is_disabled: true }] }] });
		if (name === "GetTags") return JSON.stringify({ tags: state.tags });
		if (name === "ListRules") return JSON.stringify({ rules: state.rules });
		if (name === "GetTransactions") {
			const { transaction_ids: ids } = JSON.parse(args.filters as string) as { transaction_ids: string[] };
			const found = ids.flatMap((id) => state.transactions.get(id) ?? []);
			if (found.length === 0) return "No transactions matched.";
			// Empty fields are left out.
			return JSON.stringify({ transactions: found.map(({ tag_ids, notes, ...rest }) => ({ ...rest, category: names[rest.category_id], ...(tag_ids.length === 0 ? {} : { tag_ids }), ...(notes === "" ? {} : { notes }) })) });
		}
		state.writes.push(name);
		if (state.refuse) return "ERROR: something went wrong";
		if (name === "CreateTag") return state.tags.push({ id: `t${state.tags.length + 1}`, name: args.name as string }), "Tag created";
		if (name === "CreateRule") return state.rules.push({ id: `r${state.rules.length + 1}`, ...args }), "Rule created";
		if (name === "DeleteRule") return (state.rules = state.rules.filter((rule) => rule.id !== args.rule_id)), "Rule deleted";
		if (name === "BulkUpdateTransactions") {
			const before = new Map<string, Edits>();
			for (const id of args.transaction_ids as string[]) {
				const transaction = state.transactions.get(id)!;
				before.set(id, structuredClone({ category_id: transaction.category_id, tag_ids: transaction.tag_ids, notes: transaction.notes, review_status: transaction.review_status }));
				Object.assign(transaction, JSON.parse(args.updates as string));
			}
			const id = `b${state.batches.size + 1}`;
			state.batches.set(id, before);
			return JSON.stringify(state.batchless ? { ok: true } : { summary: { change_batch_id: id } });
		}
		if (name === "RevertTransactionChangeBatch") {
			for (const [id, was] of state.batches.get(args.batch_id as string)!) Object.assign(state.transactions.get(id)!, was);
			return JSON.stringify({ pending_transaction_count: 0 });
		}
		throw new Error(`unexpected ${name}`);
	};
	return { state, respond };
}

/** An owner's pclaw signed in to the fake Monarch with edit access, and a chat app that shows its lists. */
async function monarchAgent(t: TestContext, options: { scope?: string } = {}) {
	const scope = options.scope ?? "mcp:read mcp:write";
	const monarch = fakeMonarch();
	const reads = ["GetTransactions", "GetCategories", "GetTags", "ListRules"];
	const writes = ["BulkUpdateTransactions", "RevertTransactionChangeBatch", "CreateTag", "CreateRule", "DeleteRule"];
	const app = await fakeApp(t, { grants: scope, respond: monarch.respond, tools: [...reads, ...writes].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: reads.includes(name) } })) });
	const dir = folder(t);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const config: Config = { ...defaults, provider: "faux", model: "faux-1", thinkingLevel: "off", timeZone: "America/Denver", discordOwnerId: "1", mcpServers: { monarch: { name: "Monarch", url: app.url, scope, edit: "monarch" } } };
	const open = async () => openAgent(await openNodeSqliteStorage(join(dir, "a.sqlite")), { config, models, notes: new Notes(join(dir, "n.md")), homeDir: dir, workers: workerOptions(config, { work: join(dir, "work"), workerSessions: join(dir, "sessions") }), appSettleMs: 1 }, context);
	const agent = await open();
	t.after(() => agent.harness.close(context));
	const cards = new Map<string, ChangeCard>();
	const surface: CardSurface = {
		async send(_address, card) {
			const id = `m${cards.size + 1}`;
			cards.set(id, structuredClone(card));
			return id;
		},
		async edit(_address, id, card) {
			cards.set(id, structuredClone(card));
		},
	};
	agent.apps!.registerCards("discord", surface);
	const say = async (content: string, ...replies: ReturnType<typeof fauxAssistantMessage>[]) => {
		let last = "";
		faux.setResponses(replies.map((reply) => (request: ModelContext) => ((last = JSON.stringify(request)), reply)));
		const conversation = await agent.conversationFor("discord:dm:1", context);
		let done = () => {};
		const answered = new Promise<void>((resolve) => (done = resolve));
		const delivery = await deliver(agent.harness, conversation.id, { async send() { done(); }, working() {} }, context);
		await conversation.submit({ type: "input", content }, context);
		await answered;
		await delivery.stop();
		return last;
	};
	const use = (tool: string, args: object) =>
		say("go on", fauxAssistantMessage(fauxToolCall("tool_search", { query: `monarch ${tool} suggest list undo changes` }), { stopReason: "toolUse" }), fauxAssistantMessage(fauxToolCall(`app__monarch__${tool}`, args as Parameters<typeof fauxToolCall>[1]), { stopReason: "toolUse" }), fauxAssistantMessage("ok"));
	const press = (list: number, action: "approve" | "dismiss" | "undo", address = "discord:dm:1") => agent.apps!.press(address, list, action);
	const connect = async () => {
		const back = app.approve(await agent.apps!.get("monarch")!.connection.startSignIn());
		await agent.apps!.finishSignIn(back.searchParams.get("code")!, back.searchParams.get("state")!);
	};
	await say("hi", fauxAssistantMessage("hey"));
	return { monarch: monarch.state, agent, cards, say, use, press, connect, file: join(dir, "mcp", "monarch-changes.json") };
}

const SUGGESTION = {
	transactions: [
		{ transaction_ids: ["1", "2"], category: "groceries", review_status: "reviewed" },
		{ transaction_ids: ["3"], add_tags: ["Lisbon trip"], note: "for the trip" },
	],
	rules: [{ merchant_contains: ["corner"], category: "Groceries" }],
};

test("Monarch edits wait for the owner's tap, do exactly what the list says, and can be undone", async (t) => {
	const { monarch, agent, cards, say, use, press, connect } = await monarchAgent(t);
	await connect();
	const { tools, deferred } = await (await agent.conversationFor("discord:dm:1", context)).agent(context);
	const offered = [...tools, ...deferred].map((tool) => tool.name).filter((name) => name.startsWith("app__")).sort();
	assert.deepEqual(offered, ["GetCategories", "GetTags", "GetTransactions", "ListRules", "list_changes", "suggest_changes", "undo_changes"].map((name) => `app__monarch__${name}`));

	const original = structuredClone([...monarch.transactions.values()]);
	assert.match(await use("suggest_changes", SUGGESTION), /Nothing has changed yet/);
	const card = cards.get("m1")!;
	assert.deepEqual(card.buttons.map((button) => button.action), ["approve", "dismiss"]);
	assert.match(card.text, /^Monarch changes #1\n/);
	assert.match(card.text, /Oct 1 – Oct 2, 2 transactions, \$100\.00\): Uncategorized → Groceries; mark reviewed/);
	assert.match(card.text, /Rail Co \(Oct 3, \$90\): add tag Lisbon trip; note "for the trip"/);
	assert.match(card.text, /New tag: Lisbon trip/);
	assert.match(card.text, /From now on, "corner" → Groceries/);

	// Saying yes isn't a tap, and neither is anyone else's.
	await say("yes, approve it", fauxAssistantMessage("tap Approve"));
	await use("undo_changes", { list: 1 });
	await press(1, "approve", "discord:dm:2");
	await press(1, "approve", "discord:channel:9");
	await press(7, "approve");
	await press(1, "undo");
	assert.deepEqual(monarch.writes, []);
	assert.deepEqual([...monarch.transactions.values()], original);

	// Two quick taps apply it once.
	await Promise.all([press(1, "approve"), press(1, "approve")]);
	assert.deepEqual(monarch.writes, ["CreateTag", "BulkUpdateTransactions", "BulkUpdateTransactions", "CreateRule"]);
	assert.equal(monarch.transactions.get("1")!.category_id, "c1");
	assert.deepEqual(monarch.transactions.get("3")!.tag_ids, ["t1", "t2"]);
	assert.equal(monarch.transactions.get("3")!.notes, "window seat\nfor the trip");
	assert.deepEqual(monarch.rules[1], { id: "r2", intent: "organizing_finances", merchant_names: ["corner"], set_category_id: "c1" });
	assert.match(cards.get("m1")!.text, /Done: 3 transactions updated, 1 rule added\./);
	assert.deepEqual(cards.get("m1")!.buttons.map((button) => button.action), ["undo"]);
	assert.match(await say("did it work?", fauxAssistantMessage("yes")), /<app-change app=\\"Monarch\\" list=\\"1\\" status=\\"done\\">Done/);

	// Asking for an undo sends a button; the tap undoes it, rule included, and leaves their other rule.
	await use("undo_changes", { list: 1 });
	assert.equal(monarch.transactions.get("1")!.category_id, "c1");
	await press(1, "undo");
	assert.deepEqual([...monarch.transactions.values()], original);
	assert.deepEqual(monarch.rules, [{ id: "r1" }]);
	assert.match(cards.get("m2")!.text, /Undone\./);
	assert.deepEqual(cards.get("m2")!.buttons, []);
});

test("Monarch lists refuse what can't be done and leave alone what changed meanwhile", async (t) => {
	const { monarch, cards, use, press, connect } = await monarchAgent(t);
	await connect();
	for (const [transactions, problem] of [
		[[{ transaction_ids: ["4"], category: "Groceries" }], /Still pending/],
		[[{ transaction_ids: ["1"], category: "Old" }], /There's no category/],
		[[{ transaction_ids: ["1", "1"], category: "Groceries" }], /appears twice/],
		[[{ transaction_ids: ["nope", "1"], category: "Groceries" }], /No transaction with id nope/],
		[[{ transaction_ids: ["1"], category: "Uncategorized" }], /already that way/],
	] as const) assert.match(await use("suggest_changes", { transactions }), problem);
	assert.match(await use("suggest_changes", { rules: [{ merchant_contains: [" "], category: "Groceries" }] }), /would catch everything/);
	assert.equal(cards.size, 0);

	await use("suggest_changes", SUGGESTION);
	await press(1, "dismiss");
	await press(1, "approve");
	assert.deepEqual(monarch.writes, []);
	assert.match(cards.get("m1")!.text, /Dismissed/);

	// They filed one themselves before tapping: theirs stays, both when applying and undoing.
	await use("suggest_changes", { transactions: [SUGGESTION.transactions[0]] });
	monarch.transactions.get("1")!.category_id = "c2";
	await press(2, "approve");
	assert.equal(monarch.transactions.get("1")!.category_id, "c2");
	assert.equal(monarch.transactions.get("2")!.category_id, "c1");
	assert.match(cards.get("m2")!.text, /1 transaction updated\. Left 1 transaction alone/);
	await press(2, "undo");
	assert.equal(monarch.transactions.get("2")!.category_id, "c0");

	// One of a batch changed since: undo puts back only the other.
	for (const batchless of [false, true]) {
		const list = batchless ? 4 : 3;
		monarch.batchless = batchless;
		for (const id of ["1", "2"]) Object.assign(monarch.transactions.get(id)!, { category_id: "c0", review_status: "needs_review" });
		await use("suggest_changes", { transactions: [SUGGESTION.transactions[0]] });
		await press(list, "approve");
		monarch.transactions.get("1")!.category_id = "c2";
		await press(list, "undo");
		assert.equal(monarch.transactions.get("1")!.category_id, "c2");
		assert.deepEqual([monarch.transactions.get("2")!.category_id, monarch.transactions.get("2")!.review_status], ["c0", "needs_review"]);
	}
	assert.match(cards.get("m4")!.text, /Undone\. Left 1 transaction alone, changed since/);
});

test("a Monarch error that looks like an answer isn't reported as done, and a restart settles a half-finished list", async (t) => {
	const { monarch, agent, cards, use, press, connect, file } = await monarchAgent(t);
	await connect();
	await use("suggest_changes", { transactions: [SUGGESTION.transactions[0]] });
	monarch.refuse = true;
	await press(1, "approve");
	assert.match(cards.get("m1")!.text, /That didn't work: 0 transactions updated\. 2 transactions didn't change\. Monarch said: ERROR/);
	assert.deepEqual(cards.get("m1")!.buttons, []);

	monarch.refuse = false;
	await use("suggest_changes", { transactions: [SUGGESTION.transactions[0]] });
	const store = JSON.parse(readFileSync(file, "utf8")) as { lists: { status: string }[] };
	assert.equal(statSync(file).mode & 0o777, 0o600);
	store.lists[1]!.status = "applying";
	writeFileSync(file, JSON.stringify(store));
	const before = monarch.writes.length;
	await agent.apps!.start();
	// It says what it finds and doesn't pick the work back up.
	assert.equal(monarch.writes.length, before);
	assert.match(cards.get("m2")!.text, /That didn't work.*A restart interrupted this/);
});

test("the weekly tidy-up is scheduled once, and only with edit access", async (t) => {
	const followUps = async (agent: Awaited<ReturnType<typeof monarchAgent>>["agent"]) =>
		Object.values((await agent.harness.snapshot(FollowUps, (await agent.conversationFor("discord:dm:1", context)).id, context))?.items ?? {});
	const editing = await monarchAgent(t);
	await editing.connect();
	await editing.agent.apps!.start();
	await editing.connect();
	const [item, ...rest] = await followUps(editing.agent);
	assert.deepEqual(rest, []);
	assert.equal(item!.repeat, "weekly");
	assert.match(new Date(item!.dueAt).toLocaleString("en-US", { timeZone: "America/Denver", weekday: "long", hour: "numeric" }), /Sunday.*5\sPM/);

	const reading = await monarchAgent(t, { scope: "mcp:read" });
	await reading.connect();
	await reading.agent.apps!.start();
	assert.deepEqual(await followUps(reading.agent), []);
	assert.doesNotMatch(await reading.say("hi", fauxAssistantMessage("hey")), /suggest_changes/);
});

test("nextWeekday finds the hour across a clock change and at least an hour out", () => {
	const at = (iso: string) => new Date(nextWeekday(Date.parse(iso), 0, 17, "America/Denver")).toISOString();
	assert.equal(at("2026-10-30T12:00:00Z"), "2026-11-02T00:00:00.000Z");
	assert.equal(at("2026-10-25T22:30:00Z"), "2026-11-02T00:00:00.000Z");
	assert.equal(at("2026-10-25T21:00:00Z"), "2026-10-25T23:00:00.000Z");
});

test("change lists are shown as plain text with buttons only the owner can use, and quotes name them", () => {
	const card: ChangeCard = { list: 12, text: "Monarch changes #12\n• *Shop* [x](https://evil.example): → Groceries", buttons: [{ action: "approve", label: "Approve", primary: true }] };
	const message = changeCardMessage(card);
	assert.doesNotMatch(message.content, /(?<!\\)\*|(?<!\\)\[x\]/);
	assert.deepEqual(message.allowedMentions, { parse: [] });
	assert.throws(() => changeCardMessage({ ...card, text: "*".repeat(1_500) }), /too long/);
	assert.equal(changeCardMessage({ ...card, text: "x".repeat(3_000), buttons: [] }).content.length, 2_000);
	assert.deepEqual(parseButton(buttonId(12, "undo")), { list: 12, action: "undo" });
	assert.equal(parseButton("app-change:12:delete"), undefined);
	assert.equal(mayPress({ user: { id: "1" }, guildId: null }, "1"), true);
	assert.equal(mayPress({ user: { id: "2" }, guildId: null }, "1"), false);
	assert.equal(mayPress({ user: { id: "1" }, guildId: "g" }, "1"), false);
	assert.equal(mayPress({ user: { id: "1" }, guildId: null }, undefined), false);
	assert.equal(quotable(message.content), "(Monarch change list #12)");
	assert.equal(quotable("I made some changes #12"), "I made some changes #12");
});
