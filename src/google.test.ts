import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context as ModelContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openAgent } from "./agent.ts";
import { type Config, defaults } from "./config.ts";
import { startDashboard } from "./dashboard/server.ts";
import { deliver } from "./delivery.ts";
import { Notes } from "./extensions/notes.ts";
import { workerOptions } from "./extensions/workers.ts";
import { buildRawEmail, GoogleSignInNeeded, GoogleWorkspaceClient } from "./google.ts";
import { callGoogleSocket, GOOGLE_WORKER_TOOLS, startGoogleMcpBridge } from "./google-worker-mcp.ts";

const AGY_READER = fileURLToPath(new URL("./agy-reader.ts", import.meta.url));
const FAKE_PDF = Buffer.from("%PDF-1.4\n%fake invoice pdf\n%%EOF\n", "utf8");

function folder(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "pclaw-google-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Local mock Google OAuth + Gmail + Calendar + Drive + Sheets server for deterministic tests. */
async function fakeGoogle(t: TestContext) {
	const state = {
		token: "",
		refresh: "",
		refreshes: 0,
		challenge: "",
		rejectRefresh: false,
		draftsCreated: [] as { raw: string; decoded: string; threadId?: string }[],
		calendarCreates: [] as { url: string; body: Record<string, unknown> }[],
		sheetsWrites: [] as { range: string; values: unknown[][] }[],
		driveUploads: [] as string[],
	};
	const issue = () => {
		state.token = `goog-access-${Math.random()}`;
		state.refresh = `goog-refresh-${Math.random()}`;
		return {
			access_token: state.token,
			refresh_token: state.refresh,
			expires_in: 3600,
			scope: "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/userinfo.email",
		};
	};

	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const rawBody = Buffer.concat(chunks);
		const bodyText = rawBody.toString("utf8");
		const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
		const path = parsedUrl.pathname;
		const json = (status: number, value: unknown) =>
			response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));

		if (path === "/token") {
			const form = new URLSearchParams(bodyText);
			if (form.get("client_id") !== "cid-1" || form.get("client_secret") !== "csec-1") {
				return json(401, { error: "invalid_client" });
			}
			if (form.get("grant_type") === "refresh_token") {
				if (state.rejectRefresh || form.get("refresh_token") !== state.refresh) {
					return json(400, { error: "invalid_grant" });
				}
				state.refreshes++;
				return json(200, issue());
			}
			const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
			if (form.get("code") === "good-code" && challenge === state.challenge) return json(200, issue());
			return json(400, { error: "invalid_grant" });
		}

		if (request.headers.authorization !== `Bearer ${state.token}`) return json(401, { error: { message: "Invalid Credentials" } });

		if (path === "/userinfo") return json(200, { email: "contact@henrynelsonfirth.com" });

		// Gmail
		if (path === "/gmail/v1/users/me/messages" && request.method === "GET") {
			return json(200, { messages: [{ id: "msg-1", threadId: "thr-1" }], resultSizeEstimate: 1 });
		}
		if (path === "/gmail/v1/users/me/messages/msg-1" && request.method === "GET") {
			return json(200, {
				id: "msg-1",
				threadId: "thr-1",
				labelIds: ["INBOX"],
				snippet: "Vendor invoice attached",
				payload: {
					mimeType: "multipart/mixed",
					headers: [
						{ name: "Date", value: "Mon, 15 Mar 2026 10:00:00 -0500" },
						{ name: "From", value: "billing@vendor.example" },
						{ name: "To", value: "contact@henrynelsonfirth.com" },
						{ name: "Subject", value: "March Hosting Invoice" },
						{ name: "Message-ID", value: "<vendor-1@vendor.example>" },
					],
					parts: [
						{
							mimeType: "text/plain",
							body: { data: Buffer.from("Attached is your $125.00 hosting invoice.", "utf8").toString("base64url") },
						},
						{
							mimeType: "application/pdf",
							filename: "vendor-march.pdf",
							body: { attachmentId: "att-1", size: FAKE_PDF.byteLength },
						},
					],
				},
			});
		}
		if (path === "/gmail/v1/users/me/messages/msg-1/attachments/att-1") {
			return json(200, { size: FAKE_PDF.byteLength, data: FAKE_PDF.toString("base64url") });
		}
		if (path === "/gmail/v1/users/me/drafts" && request.method === "POST") {
			const parsed = JSON.parse(bodyText) as { message: { raw: string; threadId?: string } };
			const decoded = Buffer.from(parsed.message.raw, "base64url").toString("utf8");
			state.draftsCreated.push({ raw: parsed.message.raw, decoded, ...(parsed.message.threadId ? { threadId: parsed.message.threadId } : {}) });
			return json(200, { id: "draft-1", message: { id: "draft-msg-1", threadId: parsed.message.threadId ?? "thr-new" } });
		}

		// Calendar
		if (path === "/calendar/v3/users/me/calendarList") {
			return json(200, {
				items: [{ id: "primary", summary: "Henry Work", primary: true, timeZone: "America/Chicago" }],
			});
		}
		if (path === "/calendar/v3/calendars/primary/events" && request.method === "GET") {
			return json(200, {
				timeZone: "America/Chicago",
				items: [
					{
						id: "ev-1",
						summary: "Client A - Architecture work",
						start: { dateTime: "2026-03-10T09:00:00-05:00" },
						end: { dateTime: "2026-03-10T11:30:00-05:00" },
					},
					{
						id: "ev-2",
						summary: "Offsite",
						start: { date: "2026-03-11" },
						end: { date: "2026-03-12" },
					},
				],
			});
		}
		if (path === "/calendar/v3/calendars/primary/events" && request.method === "POST") {
			const parsed = JSON.parse(bodyText) as Record<string, unknown>;
			state.calendarCreates.push({ url: request.url ?? "", body: parsed });
			return json(200, { id: "ev-created", ...parsed });
		}

		// Drive
		if (path === "/drive/v3/files" && request.method === "GET") {
			return json(200, {
				files: [{ id: "sheet-1", name: "Invoice Template", mimeType: "application/vnd.google-apps.spreadsheet" }],
			});
		}
		if (path === "/drive/v3/files/sheet-1/copy" && request.method === "POST") {
			const parsed = JSON.parse(bodyText) as { name?: string };
			return json(200, { id: "sheet-copy-1", name: parsed.name ?? "Copy", mimeType: "application/vnd.google-apps.spreadsheet" });
		}
		if (path === "/drive/v3/files/sheet-copy-1/export" && parsedUrl.searchParams.get("mimeType") === "application/pdf") {
			return response.writeHead(200, { "Content-Type": "application/pdf" }).end(FAKE_PDF);
		}
		if (path === "/upload/drive/v3/files" && request.method === "POST") {
			state.driveUploads.push(bodyText);
			return json(200, { id: "uploaded-1", name: "2026-03-invoice.pdf", mimeType: "application/pdf" });
		}

		// Sheets
		if (path === "/sheets/v4/spreadsheets" && request.method === "POST") {
			const parsed = JSON.parse(bodyText) as { properties?: { title?: string }; sheets?: { properties?: { title?: string } }[] };
			return json(200, {
				spreadsheetId: "sheet-new-1",
				spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-new-1/edit",
				properties: { title: parsed.properties?.title ?? "Untitled" },
				sheets: (parsed.sheets ?? [{ properties: { title: "Sheet1" } }]).map((s, idx) => ({
					properties: { sheetId: idx, title: s.properties?.title ?? `Sheet${idx + 1}` },
				})),
			});
		}
		if (path === "/sheets/v4/spreadsheets/sheet-copy-1" && request.method === "GET") {
			return json(200, {
				spreadsheetId: "sheet-copy-1",
				properties: { title: "March Invoice" },
				sheets: [{ properties: { sheetId: 0, title: "Invoice", gridProperties: { rowCount: 50, columnCount: 10 } } }],
			});
		}
		if (path.startsWith("/sheets/v4/spreadsheets/sheet-copy-1/values/") && request.method === "PUT") {
			const parsed = JSON.parse(bodyText) as { values: unknown[][] };
			const range = decodeURIComponent(path.split("/values/")[1] ?? "");
			state.sheetsWrites.push({ range, values: parsed.values });
			return json(200, { updatedRange: range, updatedRows: parsed.values.length, updatedCells: 4 });
		}

		return json(404, { error: { message: `Unhandled route ${request.method} ${path}` } });
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

	return {
		state,
		endpoints: {
			authUrl: `${base}/authorize`,
			tokenUrl: `${base}/token`,
			userinfoUrl: `${base}/userinfo`,
			gmailBase: `${base}/gmail/v1`,
			calendarBase: `${base}/calendar/v3`,
			driveBase: `${base}/drive/v3`,
			driveUploadBase: `${base}/upload/drive/v3`,
			sheetsBase: `${base}/sheets/v4`,
		},
		approve(authorizeUrl: string): URL {
			const at = new URL(authorizeUrl);
			state.challenge = at.searchParams.get("code_challenge") ?? "";
			const back = new URL(at.searchParams.get("redirect_uri")!);
			back.searchParams.set("code", "good-code");
			back.searchParams.set("state", at.searchParams.get("state")!);
			return back;
		},
	};
}

function makeClient(fake: Awaited<ReturnType<typeof fakeGoogle>>, file: string, redirectUri = "http://localhost:7421/google/callback") {
	return new GoogleWorkspaceClient({
		clientId: "cid-1",
		clientSecret: "csec-1",
		redirectUri,
		loginHint: "contact@henrynelsonfirth.com",
		file,
		endpoints: fake.endpoints,
	});
}

async function signIn(fake: Awaited<ReturnType<typeof fakeGoogle>>, client: GoogleWorkspaceClient) {
	const authUrl = client.startSignIn();
	const back = fake.approve(authUrl);
	await client.finishSignIn(back.searchParams.get("code")!, back.searchParams.get("state")!);
	return authUrl;
}

test("Google OAuth sign-in, token privacy, refresh, and REST API helpers", async (t) => {
	const fake = await fakeGoogle(t);
	const file = join(folder(t), "google.json");
	const client = makeClient(fake, file);

	await assert.rejects(client.calendarList(), GoogleSignInNeeded);
	await assert.rejects(client.finishSignIn("good-code", "bad-state"), /no longer the current one/);

	const authUrl = await signIn(fake, client);
	const auth = new URL(authUrl);
	assert.equal(auth.searchParams.get("access_type"), "offline");
	assert.equal(auth.searchParams.get("prompt"), "consent");
	assert.equal(auth.searchParams.get("login_hint"), "contact@henrynelsonfirth.com");
	assert.equal(client.connected, true);
	assert.equal(client.email, "contact@henrynelsonfirth.com");
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(JSON.parse(readFileSync(file, "utf8")).pending, undefined);

	// Calendar duration math + sendUpdates=none
	const cal = await client.calendarListEvents({ timeMin: "2026-03-01T00:00:00Z", timeMax: "2026-04-01T00:00:00Z" });
	assert.equal(cal.events.length, 2);
	assert.equal(cal.events[0]!.durationMinutes, 150);
	assert.equal(cal.events[0]!.allDay, false);
	assert.equal(cal.events[1]!.allDay, true);
	assert.equal(cal.events[1]!.durationMinutes, null);

	await client.calendarCreateEvent({ summary: "Review invoice", start: "2026-03-31T14:00:00-05:00", end: "2026-03-31T14:30:00-05:00" });
	assert.match(fake.state.calendarCreates[0]!.url, /sendUpdates=none/);

	// Gmail search, read, attachment download, threaded draft with PDF attachment
	const search = await client.gmailSearch({ query: "has:attachment invoice" });
	assert.equal(search.messages.length, 1);
	assert.equal(search.messages[0]!.attachments[0]!.filename, "vendor-march.pdf");
	const msg = await client.gmailGetMessage("msg-1");
	assert.match(msg.body, /\$125\.00/);
	const att = await client.gmailDownloadAttachment("msg-1", "att-1");
	assert.deepEqual(att.data, FAKE_PDF);

	await client.gmailCreateDraft({
		replyToMessageId: "msg-1",
		body: "March invoice attached.",
		attachments: [{ filename: "2026-03-invoice.pdf", mimeType: "application/pdf", data: FAKE_PDF }],
	});
	assert.equal(fake.state.draftsCreated.length, 1);
	assert.equal(fake.state.draftsCreated[0]!.threadId, "thr-1");
	assert.match(fake.state.draftsCreated[0]!.decoded, /In-Reply-To: <vendor-1@vendor\.example>/);
	assert.match(fake.state.draftsCreated[0]!.decoded, /Subject: Re: March Hosting Invoice/);
	assert.match(fake.state.draftsCreated[0]!.decoded, /filename="2026-03-invoice\.pdf"/);

	// 401 triggers single-flight refresh and retries transparently
	fake.state.token = "expired-token";
	const [a, b] = await Promise.all([client.calendarList(), client.driveSearch({ nameContains: "Invoice" })]);
	assert.equal(a[0]!.primary, true);
	assert.equal(b[0]!.id, "sheet-1");
	assert.equal(fake.state.refreshes, 1);

	// Revoked refresh clears stored tokens and asks for sign-in
	fake.state.token = "expired-again";
	fake.state.rejectRefresh = true;
	await assert.rejects(client.calendarList(), GoogleSignInNeeded);
	assert.equal(client.connected, false);
});

test("buildRawEmail encodes UTF-8 subjects and multipart attachments safely", () => {
	const raw = buildRawEmail({
		to: ["client@example.com"],
		subject: "Invoice — March 2026\r\nBcc: evil@example.com",
		body: "Total: $2,500",
		attachments: [{ filename: "invoice.pdf", mimeType: "application/pdf", data: FAKE_PDF }],
	});
	const decoded = Buffer.from(raw, "base64url").toString("utf8");
	assert.doesNotMatch(decoded, /\r\nBcc:/i);
	assert.match(decoded, /Subject: =\?UTF-8\?B\?/);
	assert.match(decoded, /Content-Type: multipart\/mixed/);
	assert.match(decoded, /Content-Disposition: attachment; filename="invoice\.pdf"/);
});

test("Worker Unix-socket Google MCP bridge handles invoice files safely and connects through agy-reader", async (t) => {
	const fake = await fakeGoogle(t);
	const dir = folder(t);
	const workDir = join(dir, "work");
	const secretOutside = join(dir, "secret.txt");
	writeFileSync(secretOutside, "do not read");

	const client = makeClient(fake, join(dir, "google.json"));
	await signIn(fake, client);

	const bridge = await startGoogleMcpBridge({ google: client, workDir, connectUrl: "http://localhost:7421/connect/google" });
	t.after(() => bridge.close());

	// Never exposes send or permanent delete tools to workers
	const listed = await callGoogleSocket(bridge.socketPath, "tools/list");
	const names = (listed.tools as { name: string }[]).map((tool) => tool.name);
	assert.equal(names.length, GOOGLE_WORKER_TOOLS.length);
	assert.ok(!names.some((name) => /send|delete/i.test(name)));

	// Download vendor invoice PDF directly into workspace
	const dlRes = await callGoogleSocket(bridge.socketPath, "tools/call", {
		name: "google_gmail_download_attachment",
		arguments: { message_id: "msg-1", attachment_id: "att-1", output_path: "receipts/vendor-march.pdf" },
	});
	assert.notEqual(dlRes.isError, true);
	const savedReceipt = join(workDir, "receipts/vendor-march.pdf");
	assert.ok(existsSync(savedReceipt));
	assert.deepEqual(readFileSync(savedReceipt), FAKE_PDF);

	// Create a new spreadsheet directly with custom tabs
	const createSheetRes = await callGoogleSocket(bridge.socketPath, "tools/call", {
		name: "google_sheets_create",
		arguments: { title: "Credit Card Rewards Tracker", sheet_titles: ["Summary", "Log"] },
	});
	assert.notEqual(createSheetRes.isError, true);
	const createdText = (createSheetRes.content as { text: string }[])[0]!.text;
	assert.match(createdText, /sheet-new-1/);
	assert.match(createdText, /Summary/);

	// Copy template Sheet, edit values, export PDF straight to workspace, attach to Gmail draft
	await callGoogleSocket(bridge.socketPath, "tools/call", {
		name: "google_drive_copy",
		arguments: { file_id: "sheet-1", name: "2026-03 Invoice" },
	});
	await callGoogleSocket(bridge.socketPath, "tools/call", {
		name: "google_sheets_write",
		arguments: { spreadsheet_id: "sheet-copy-1", range: "Invoice!A1:B2", values: [["Hours", 2.5], ["Vendor", 125]] },
	});
	assert.equal(fake.state.sheetsWrites[0]!.range, "Invoice!A1:B2");

	const exportRes = await callGoogleSocket(bridge.socketPath, "tools/call", {
		name: "google_drive_download",
		arguments: { file_id: "sheet-copy-1", output_path: "invoices/2026-03-invoice.pdf", export_mime_type: "application/pdf" },
	});
	assert.notEqual(exportRes.isError, true);
	assert.deepEqual(readFileSync(join(workDir, "invoices/2026-03-invoice.pdf")), FAKE_PDF);

	const draftRes = await callGoogleSocket(bridge.socketPath, "tools/call", {
		name: "google_gmail_create_draft",
		arguments: {
			to: ["ap@client.example"],
			subject: "March 2026 Invoice",
			body: "Hi, invoice and vendor receipt attached.",
			attachment_paths: ["invoices/2026-03-invoice.pdf", "receipts/vendor-march.pdf"],
		},
	});
	assert.notEqual(draftRes.isError, true);
	assert.equal(fake.state.draftsCreated.length, 1);
	assert.match(fake.state.draftsCreated[0]!.decoded, /filename="2026-03-invoice\.pdf"/);
	assert.match(fake.state.draftsCreated[0]!.decoded, /filename="vendor-march\.pdf"/);

	// Path traversal blocked for both writes and reads
	const badWrite = await callGoogleSocket(bridge.socketPath, "tools/call", {
		name: "google_gmail_download_attachment",
		arguments: { message_id: "msg-1", attachment_id: "att-1", output_path: "../escaped.pdf" },
	});
	assert.equal(badWrite.isError, true);
	assert.ok(!existsSync(join(dir, "escaped.pdf")));

	const badRead = await callGoogleSocket(bridge.socketPath, "tools/call", {
		name: "google_gmail_create_draft",
		arguments: { body: "steal", attachment_paths: [secretOutside] },
	});
	assert.equal(badRead.isError, true);

	// agy-reader stdio MCP server merges read_page + google_* over PCLAW_GOOGLE_SOCK
	const child = spawn(process.execPath, [AGY_READER], {
		env: { ...process.env, PCLAW_GOOGLE_SOCK: bridge.socketPath },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const replies: Record<string, unknown>[] = [];
	const done = new Promise<void>((resolve) => {
		let buf = "";
		child.stdout.on("data", (chunk: Buffer) => {
			buf += chunk.toString();
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) {
				if (line.trim()) replies.push(JSON.parse(line) as Record<string, unknown>);
				if (replies.length === 2) resolve();
			}
		});
	});
	child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
	child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "google_calendar_list", arguments: {} } }) + "\n");
	await done;
	child.kill();

	const agyTools = ((replies[0]!.result as { tools: { name: string }[] }).tools).map((tool) => tool.name);
	assert.ok(agyTools.includes("read_page"));
	assert.ok(agyTools.includes("google_calendar_list"));
	const agyCallText = ((replies[1]!.result as { content: { text: string }[] }).content[0]!.text);
	assert.match(agyCallText, /Henry Work/);
});

test("Dashboard /connect/google + owner-DM front-model scoping", async (t) => {
	const fake = await fakeGoogle(t);
	const dir = folder(t);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);

	const config: Config = {
		...defaults,
		provider: "faux",
		model: "faux-1",
		thinkingLevel: "off",
		discordOwnerId: "owner-1",
		t3Url: "",
		allowT3: false,
		googleWorkspace: {
			clientId: "cid-1",
			clientSecret: "csec-1",
			loginHint: "contact@henrynelsonfirth.com",
		},
	};
	const googleClient = makeClient(fake, join(dir, "google.json"));
	const workers = workerOptions(config, { work: join(dir, "work"), workerSessions: join(dir, "sessions") });
	const notes = new Notes(join(dir, "notes.md"));
	const agent = await openAgent(
		await openNodeSqliteStorage(join(dir, "a.sqlite")),
		{ config, models, notes, workers, homeDir: dir, google: googleClient },
		context,
	);
	const dashboard = await startDashboard({ agent, config, models, notes, workers, port: 0 }, context);
	t.after(async () => {
		await dashboard.stop();
		await agent.harness.close(context);
	});
	const dashBase = `http://127.0.0.1:${dashboard.port}`;

	// Connect via the dashboard flow (/connect/google -> /start -> /google/callback)
	const connectHtml = await (await fetch(`${dashBase}/connect/google`)).text();
	assert.match(connectHtml, /Connect Google Workspace/);

	const startRes = await fetch(`${dashBase}/connect/google/start`, {
		method: "POST",
		headers: { Origin: dashBase },
		redirect: "manual",
	});
	assert.equal(startRes.status, 303);
	const approved = fake.approve(startRes.headers.get("location")!);

	const cbRes = await fetch(`${dashBase}/google/callback?${approved.searchParams.toString()}`);
	assert.equal(cbRes.status, 200);
	assert.match(await cbRes.text(), /contact@henrynelsonfirth\.com/);
	assert.equal(googleClient.connected, true);

	const requests: ModelContext[] = [];
	const say = async (address: string, content: string, ...replies: ReturnType<typeof fauxAssistantMessage>[]) => {
		faux.setResponses(replies.map((reply) => (request: ModelContext) => (requests.push(JSON.parse(JSON.stringify(request)) as ModelContext), reply)));
		const conversation = await agent.conversationFor(address, context);
		const sent: string[] = [];
		let done = () => {};
		const answered = new Promise<void>((resolve) => (done = resolve));
		const delivery = await deliver(
			agent.harness,
			conversation.id,
			{
				async send(text) {
					sent.push(text);
					done();
				},
				working() {},
			},
			context,
		);
		await conversation.submit({ type: "input", content }, context);
		await answered;
		await delivery.stop();
		return { conversation, sent };
	};

	// Owner DM gets Google Workspace tools + updated front.md capability text
	const dmRes = await say(
		"discord:dm:owner-1",
		"how many hours did I log in March?",
		fauxAssistantMessage([fauxToolCall("tool_search", { query: "google_calendar_events" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("google_calendar_events", { time_min: "2026-03-01T00:00:00Z" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("You logged 2.5 hours for Client A on March 10."),
	);
	assert.equal(dmRes.sent.at(-1), "You logged 2.5 hours for Client A on March 10.");
	assert.match(JSON.stringify(requests[0]!), /contact@henrynelsonfirth\.com/);
	assert.match(JSON.stringify(requests[0]!), /You can read and draft in their Gmail/);
	const dmAgent = await dmRes.conversation.agent(context);
	assert.ok(dmAgent.tools.some((tool) => tool.name === "google_calendar_events"));
	assert.match(JSON.stringify(requests[2]!), /durationMinutes/);
	assert.match(JSON.stringify(requests[2]!), /150/);

	// Server channel does NOT get Google Workspace tools or section
	const chanRes = await say("discord:channel:proj-1", "hello", fauxAssistantMessage("Channel reply without Google."));
	assert.equal(chanRes.sent.at(-1), "Channel reply without Google.");
	assert.doesNotMatch(JSON.stringify(requests.at(-1)!), /contact@henrynelsonfirth\.com/);
	const chanTools = await chanRes.conversation.agent(context);
	assert.ok(![...chanTools.tools, ...chanTools.deferred].some((tool) => tool.name.startsWith("google_")));

	// Disconnect clears tokens cleanly
	const discRes = await fetch(`${dashBase}/connect/google/disconnect`, {
		method: "POST",
		headers: { Origin: dashBase },
		redirect: "manual",
	});
	assert.equal(discRes.status, 303);
	assert.equal(googleClient.connected, false);
});
