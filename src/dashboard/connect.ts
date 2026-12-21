import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpApp, McpApps } from "../extensions/mcp.ts";
import type { GoogleWorkspaceClient } from "../google.ts";

/**
 * Connecting an app (src/extensions/mcp.ts) from a browser: /connect/<id> starts the sign-in, and it ends either at
 * /callback, when the browser runs on pclaw's machine, or by pasting the address the browser ended on. It's a plain
 * page rather than part of the chat so the sign-in code never reaches a model.
 */

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function page(response: ServerResponse, status: number, title: string, body: string): void {
	response
		.writeHead(status, {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
			// The callback address holds a sign-in code; same-origin keeps it out of links while forms still send Origin.
			"Referrer-Policy": "same-origin",
		})
		.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title>
<style>
:root{color-scheme:light dark}
body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1.25rem}
h1{font-size:1.375rem;margin:0 0 1rem}
ol{padding-left:1.25rem}li{margin:0 0 1.25rem}
form{margin:.5rem 0 0}
input{box-sizing:border-box;width:100%;font:inherit;padding:.5rem .625rem;margin:0 0 .5rem}
button{font:inherit;padding:.5rem 1rem;cursor:pointer}
</style></head><body><h1>${escape(title)}</h1>${body}</body></html>`);
}

function summary(apps: McpApps, app: McpApp, offered: number, total: number): string {
	const reading = `Connected. pclaw can use ${offered} of its ${total} tools${offered < total ? "; the rest aren't marked read-only" : ""}.`;
	if (app.edits === undefined) return reading;
	return `${reading} ${apps.canEdit(app) ? "It can also suggest changes; each one waits for you to tap Approve." : "Editing wasn't allowed, so it can't suggest changes."}`;
}

function connectPage(response: ServerResponse, apps: McpApps, id: string, app: McpApp, problem?: string): void {
	const name = escape(app.connection.server.name);
	const { offered, total } = apps.toolCount(app);
	const suggest = app.edits === undefined ? "It can't change anything." : "It can also suggest changes; each one waits for you to tap Approve.";
	const state = !app.connection.connected
		? `<p>pclaw will be able to read your ${name} data in your own DMs. ${suggest}</p>`
		: app.edits !== undefined && !apps.canEdit(app)
			? `<p>Connected for reading. To let pclaw suggest changes, sign in again below and allow editing. Each change waits for you to tap Approve.</p>`
			: `<p>${summary(apps, app, offered, total)} Connect again below if it stops working.</p>`;
	page(
		response,
		problem === undefined ? 200 : 400,
		`Connect ${app.connection.server.name}`,
		`${problem === undefined ? "" : `<p role="alert"><strong>${escape(problem)}</strong></p>`}${state}
<ol>
<li>Sign in and approve pclaw.
<form method="post" action="/connect/${id}/start" target="_blank"><button>Open ${name}</button></form></li>
<li>Your browser then goes to an address starting with <code>localhost</code>, and that page won't load. That's expected. Copy its whole address and paste it here.
<form method="post" action="/connect/${id}/finish"><input name="address" aria-label="Address" placeholder="http://localhost…" autocomplete="off" required><button>Connect</button></form></li>
</ol>`,
	);
}

async function finish(response: ServerResponse, apps: McpApps, params: URLSearchParams): Promise<void> {
	const code = params.get("code");
	const state = params.get("state");
	if (params.has("error")) throw new Error(`It wasn't approved (${params.get("error_description") ?? params.get("error")}).`);
	if (code === null || state === null) throw new Error("That address has no sign-in code in it. Copy the whole address from the page that didn't load.");
	const app = await apps.finishSignIn(code, state);
	const { offered, total } = apps.toolCount(app);
	page(
		response,
		200,
		`${app.connection.server.name} is connected`,
		`<p>${summary(apps, app, offered, total)} You can close this tab and ask it something.</p>`,
	);
}

/** Only this dashboard's own forms: browsers send Origin with every form post. */
async function form(request: IncomingMessage): Promise<URLSearchParams | undefined> {
	const origin = request.headers.origin;
	if (origin === undefined || !URL.canParse(origin) || new URL(origin).host !== request.headers.host) return undefined;
	let body = "";
	for await (const chunk of request) {
		body += chunk;
		if (body.length > 20_000) return undefined;
	}
	return new URLSearchParams(body);
}

function googleConnectPage(response: ServerResponse, google: GoogleWorkspaceClient, problem?: string): void {
	const account = google.email ? ` as <strong>${escape(google.email)}</strong>` : "";
	const state = google.connected
		? `<p>Connected${account}. Pinchy can use Gmail (read, label, drafts), Calendar, Drive, and Sheets in your own DMs and workers. Sending email and permanent deletes stay off. Reconnect below if it stops working.</p>
<form method="post" action="/connect/google/disconnect"><button>Disconnect</button></form>`
		: `<p>Connect your Google Workspace account so Pinchy (and its workers) can read Calendar, search Gmail and download attachments, read/edit Drive &amp; Sheets, export PDFs, and prepare Gmail drafts. Sending email stays off.</p>`;
	page(
		response,
		problem === undefined ? 200 : 400,
		"Connect Google Workspace",
		`${problem === undefined ? "" : `<p role="alert"><strong>${escape(problem)}</strong></p>`}${state}
<ol>
<li>Sign in and approve Pinchy.
<form method="post" action="/connect/google/start" target="_blank"><button>Open Google</button></form></li>
<li>If your browser redirects to <code>${escape(google.redirectUri)}</code> on another machine and the page won't load, copy its whole address and paste it here.
<form method="post" action="/connect/google/finish"><input name="address" aria-label="Address" placeholder="http://localhost…" autocomplete="off" required><button>Connect</button></form></li>
</ol>
<p style="font-size:.875rem;opacity:.75">Authorized redirect URI for your GCP OAuth client: <code>${escape(google.redirectUri)}</code></p>`,
	);
}

async function finishGoogle(response: ServerResponse, google: GoogleWorkspaceClient, params: URLSearchParams): Promise<void> {
	const code = params.get("code");
	const state = params.get("state");
	if (params.has("error")) throw new Error(`Google didn't approve the sign-in (${params.get("error_description") ?? params.get("error")}).`);
	if (code === null || state === null) throw new Error("That address has no sign-in code in it. Copy the whole address from the callback page.");
	const { email } = await google.finishSignIn(code, state);
	const who = email ? ` (${escape(email)})` : "";
	page(
		response,
		200,
		"Google Workspace is connected",
		`<p>Pinchy is connected to Google Workspace${who}. You can close this tab and try asking it to check your calendar or inbox.</p>`,
	);
}

/** Answer `request` if it's about connecting Google Workspace. */
export async function serveGoogleConnect(
	google: GoogleWorkspaceClient | undefined,
	dashboardPort: number,
	request: IncomingMessage,
	response: ServerResponse,
): Promise<boolean> {
	const url = new URL(request.url ?? "/", "http://x");
	if (url.pathname === "/google/callback" && request.method === "GET") {
		if (google === undefined) {
			page(response, 404, "Google Workspace not configured", "<p>Add <code>googleWorkspace</code> to <code>~/.pclaw/config.json</code> and restart pclaw.</p>");
			return true;
		}
		await finishGoogle(response, google, url.searchParams).catch((error: unknown) =>
			page(response, 400, "That didn't finish", `<p>${escape(messageOf(error))}</p>`),
		);
		return true;
	}
	const match = /^\/connect\/google(?:\/(start|finish|disconnect))?$/.exec(url.pathname);
	if (match === null) return false;
	if (google === undefined) {
		const redirect = `http://localhost:${dashboardPort}/google/callback`;
		page(
			response,
			404,
			"Google Workspace not configured",
			`<p>Add a <code>googleWorkspace</code> block with your GCP OAuth client ID and secret to <code>~/.pclaw/config.json</code> and restart pclaw:</p>
<pre style="overflow:auto;padding:.75rem;border:1px solid #8884;border-radius:6px">{
  "googleWorkspace": {
    "clientId": "…apps.googleusercontent.com",
    "clientSecret": "…",
    "loginHint": "you@yourdomain.com"
  }
}</pre>
<p>Authorized redirect URI in GCP: <code>${escape(redirect)}</code></p>`,
		);
		return true;
	}
	const action = match[1];
	if (action === undefined) {
		if (request.method === "GET") googleConnectPage(response, google);
		else response.writeHead(405).end();
		return true;
	}
	if (request.method !== "POST") {
		response.writeHead(303, { Location: "/connect/google" }).end();
		return true;
	}
	try {
		const fields = await form(request);
		if (fields === undefined) {
			response.writeHead(403, { "Content-Type": "text/plain" }).end("Cross-origin request refused.");
			return true;
		}
		if (action === "start") {
			response.writeHead(303, { Location: google.startSignIn(), "Cache-Control": "no-store" }).end();
			return true;
		}
		if (action === "disconnect") {
			google.disconnect();
			response.writeHead(303, { Location: "/connect/google", "Cache-Control": "no-store" }).end();
			return true;
		}
		const address = (fields.get("address") ?? "").trim();
		if (!URL.canParse(address)) throw new Error("That isn't a web address. Copy the whole address from the callback page.");
		await finishGoogle(response, google, new URL(address).searchParams);
	} catch (error) {
		googleConnectPage(response, google, messageOf(error));
	}
	return true;
}

/** Answer `request` if it's about connecting an app. */
export async function serveConnect(apps: McpApps | undefined, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
	const url = new URL(request.url ?? "/", "http://x");
	if (apps === undefined) return false;
	if (url.pathname === "/callback" && request.method === "GET") {
		await finish(response, apps, url.searchParams).catch((error: unknown) => page(response, 400, "That didn't finish", `<p>${escape(messageOf(error))}</p>`));
		return true;
	}
	const match = /^\/connect\/([^/]+)(?:\/(start|finish))?$/.exec(url.pathname);
	if (match === null) return false;
	const [, id = "", action] = match;
	const app = apps.get(id);
	if (app === undefined) {
		page(response, 404, "No such app", "<p>pclaw has no app by that name.</p>");
		return true;
	}
	if (action === undefined) {
		if (request.method === "GET") connectPage(response, apps, id, app);
		else response.writeHead(405).end();
		return true;
	}
	if (request.method !== "POST") {
		response.writeHead(303, { Location: `/connect/${id}` }).end();
		return true;
	}
	try {
		const fields = await form(request);
		if (fields === undefined) {
			response.writeHead(403, { "Content-Type": "text/plain" }).end("Cross-origin request refused.");
			return true;
		}
		if (action === "start") {
			response.writeHead(303, { Location: await app.connection.startSignIn(), "Cache-Control": "no-store" }).end();
			return true;
		}
		const address = (fields.get("address") ?? "").trim();
		if (!URL.canParse(address)) throw new Error("That isn't a web address. Copy the whole address from the page that didn't load.");
		await finish(response, apps, new URL(address).searchParams);
	} catch (error) {
		connectPage(response, apps, id, app, messageOf(error));
	}
	return true;
}
