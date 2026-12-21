import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writePrivate } from "./config.ts";
import { authorizeUrl, codeChallenge } from "./t3-client.ts";

/**
 * Remote MCP servers (Streamable HTTP, OAuth 2.1 + PKCE) that the owner connects as apps. T3 has its own client
 * (src/t3-client.ts) because pclaw leans on T3's restarts and tool names; this one knows nothing about any server.
 *
 * Tokens and the sign-in in progress live in one 0600 file per app and never reach a model.
 */

export type McpServer = {
	/** Its key in config.mcpServers. */
	id: string;
	name: string;
	url: string;
	/** OAuth scopes to ask for. Ask for the least that works. */
	scope?: string;
};

export type McpTool = {
	name: string;
	description?: string;
	inputSchema?: unknown;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

type Client = { clientId: string; clientSecret?: string };
/** A sign-in the owner has started. It has its own registration, so the current one keeps working until this finishes. */
type Pending = Client & { state: string; verifier: string; createdAt: number };

export type McpStore = {
	/** The server these credentials belong to. A store for another URL is ignored. */
	url: string;
	client?: Client;
	/** What the owner granted. */
	scope?: string;
	accessToken?: string;
	refreshToken?: string;
	expiresAt?: number;
	pending?: Pending;
	/** What the server offered last time, so tools are there right after a restart. */
	tools?: McpTool[];
};

/** The owner has to sign in (again): there's no usable token and retrying won't help. */
export class McpSignInNeeded extends Error {}

const SIGN_IN_MS = 15 * 60_000;
const TIMEOUT_MS = 60_000;

type Discovered = { authorizationEndpoint: string; tokenEndpoint: string; registrationEndpoint?: string; resource: string };
type TokenReply = { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };

const random = (bytes: number) => randomBytes(bytes).toString("base64url");
const wellKnown = (kind: string, url: string) => {
	const { origin, pathname } = new URL(url);
	return `${origin}/.well-known/${kind}${pathname === "/" ? "" : pathname.replace(/\/$/, "")}`;
};

export class McpConnection {
	readonly server: McpServer;
	readonly #file: string;
	readonly #redirectUri: string;
	readonly #clientName: string;
	#sessionId: string | undefined;
	#protocol: string | undefined;
	#ready: Promise<void> | undefined;
	#refreshing: Promise<string> | undefined;

	constructor(options: { server: McpServer; file: string; redirectUri: string; clientName: string }) {
		this.server = options.server;
		this.#file = options.file;
		this.#redirectUri = options.redirectUri;
		this.#clientName = options.clientName;
	}

	#load(): McpStore {
		const empty = { url: this.server.url };
		if (!existsSync(this.#file)) return empty;
		try {
			const store = JSON.parse(readFileSync(this.#file, "utf8")) as McpStore;
			return store.url === this.server.url ? store : empty;
		} catch {
			return empty;
		}
	}

	#save(store: McpStore): void {
		writePrivate(this.#file, `${JSON.stringify(store, null, "\t")}\n`);
	}

	get connected(): boolean {
		return this.#load().accessToken !== undefined;
	}

	/** Whether the owner granted `scope` in the sign-in that's in use. */
	granted(scope: string): boolean {
		const store = this.#load();
		return store.accessToken !== undefined && (store.scope ?? "").split(/\s+/).includes(scope);
	}

	get tools(): McpTool[] {
		return this.#load().tools ?? [];
	}

	/** One request, with failures that name the app instead of "fetch failed". Credentials never go in the message. */
	async #fetch(url: string, init: RequestInit = {}): Promise<Response> {
		try {
			return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
		} catch (error) {
			const code = (error as { cause?: { code?: string } }).cause?.code ?? (error instanceof Error ? error.name : "unknown error");
			throw new Error(`${this.server.name} didn't answer (${code}).`, { cause: error });
		}
	}

	async #json(url: string, what: string): Promise<Record<string, unknown>> {
		const response = await this.#fetch(url);
		if (!response.ok) throw new Error(`${this.server.name}'s ${what} wasn't available (HTTP ${response.status}).`);
		return (await response.json()) as Record<string, unknown>;
	}

	/** Protected-resource and authorization-server metadata (RFC 9728, RFC 8414). */
	async #discover(): Promise<Discovered> {
		const resource = await this.#json(wellKnown("oauth-protected-resource", this.server.url), "sign-in details");
		const issuer = Array.isArray(resource.authorization_servers) ? resource.authorization_servers[0] : undefined;
		const meta = await this.#json(wellKnown("oauth-authorization-server", typeof issuer === "string" ? issuer : new URL(this.server.url).origin), "sign-in server");
		if (typeof meta.authorization_endpoint !== "string" || typeof meta.token_endpoint !== "string") throw new Error(`${this.server.name}'s sign-in details are incomplete.`);
		return {
			authorizationEndpoint: meta.authorization_endpoint,
			tokenEndpoint: meta.token_endpoint,
			...(typeof meta.registration_endpoint === "string" ? { registrationEndpoint: meta.registration_endpoint } : {}),
			resource: typeof resource.resource === "string" ? resource.resource : this.server.url,
		};
	}

	/** Register pclaw and return the page where the owner approves it. Servers forget old registrations, so each sign-in makes one. */
	async startSignIn(): Promise<string> {
		const found = await this.#discover();
		if (found.registrationEndpoint === undefined) throw new Error(`${this.server.name} doesn't let apps register themselves.`);
		const response = await this.#fetch(found.registrationEndpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: this.#clientName,
				redirect_uris: [this.#redirectUri],
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
				...(this.server.scope === undefined ? {} : { scope: this.server.scope }),
			}),
		});
		const body = (await response.json().catch(() => ({}))) as { client_id?: string; client_secret?: string; error_description?: string };
		if (!response.ok || body.client_id === undefined) {
			throw new Error(`${this.server.name} refused to register pclaw (HTTP ${response.status}${body.error_description === undefined ? "" : `: ${body.error_description}`}).`);
		}
		const pending: Pending = {
			clientId: body.client_id,
			...(body.client_secret === undefined ? {} : { clientSecret: body.client_secret }),
			state: random(24),
			verifier: random(48),
			createdAt: Date.now(),
		};
		this.#save({ ...this.#load(), pending });
		const url = new URL(
			authorizeUrl({
				authorizationEndpoint: found.authorizationEndpoint,
				clientId: pending.clientId,
				redirectUri: this.#redirectUri,
				state: pending.state,
				challenge: codeChallenge(pending.verifier),
				scope: this.server.scope ?? "",
				resource: found.resource,
			}),
		);
		if (this.server.scope === undefined) url.searchParams.delete("scope");
		return url.toString();
	}

	/** Whether a returning browser's `state` belongs to the sign-in in progress here. */
	awaits(state: string): boolean {
		const pending = this.#load().pending;
		return pending !== undefined && pending.state === state && Date.now() - pending.createdAt < SIGN_IN_MS;
	}

	async finishSignIn(code: string, state: string): Promise<void> {
		const pending = this.#load().pending;
		if (pending === undefined || !this.awaits(state)) throw new Error("That sign-in is no longer the current one. Start it again.");
		const { state: _state, verifier, createdAt: _createdAt, ...client } = pending;
		const reply = await this.#token(client, { grant_type: "authorization_code", code, redirect_uri: this.#redirectUri, code_verifier: verifier });
		// More access than was asked for is never what the owner agreed to here.
		const asked = new Set((this.server.scope ?? "").split(/\s+/).filter(Boolean));
		const extra = (reply.scope ?? "").split(/\s+/).filter((scope) => scope !== "" && !asked.has(scope));
		if (asked.size > 0 && extra.length > 0) throw new Error(`${this.server.name} granted more than was asked for (${extra.join(", ")}), so it wasn't connected.`);
		// A server that granted what was asked for may leave the scope out.
		const scope = reply.scope ?? this.server.scope;
		this.#keep({ url: this.server.url, client, ...(scope === undefined ? {} : { scope }) }, reply);
		this.#ready = undefined;
		this.#sessionId = undefined;
	}

	#keep(store: McpStore, reply: TokenReply): string {
		if (reply.access_token === undefined) throw new Error(`${this.server.name} sent no access token.`);
		store.accessToken = reply.access_token;
		if (reply.refresh_token !== undefined) store.refreshToken = reply.refresh_token;
		if (reply.expires_in === undefined) delete store.expiresAt;
		else store.expiresAt = Date.now() + reply.expires_in * 1000;
		this.#save(store);
		return reply.access_token;
	}

	async #token(client: Client, fields: Record<string, string>): Promise<TokenReply> {
		const found = await this.#discover();
		const response = await this.#fetch(found.tokenEndpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ ...fields, client_id: client.clientId, ...(client.clientSecret === undefined ? {} : { client_secret: client.clientSecret }), resource: found.resource }),
		});
		const body = (await response.json().catch(() => ({}))) as TokenReply & { error?: string };
		if (response.ok) return body;
		if (response.status === 400 || response.status === 401) throw new McpSignInNeeded(`${this.server.name} didn't accept the sign-in (${body.error ?? `HTTP ${response.status}`}).`);
		throw new Error(`${this.server.name}'s sign-in server failed (HTTP ${response.status}).`);
	}

	/** A token that works now. Calls run in parallel and refresh tokens are often single-use, so only one refresh runs at a time. */
	async #accessToken(rejected?: string): Promise<string> {
		const store = this.#load();
		if (store.accessToken === undefined) throw new McpSignInNeeded(`${this.server.name} isn't connected.`);
		const stale = store.accessToken === rejected || (store.expiresAt !== undefined && store.expiresAt < Date.now() + 60_000);
		if (!stale) return store.accessToken;
		this.#refreshing ??= this.#refresh().finally(() => (this.#refreshing = undefined));
		return this.#refreshing;
	}

	async #refresh(): Promise<string> {
		const { client, accessToken, refreshToken } = this.#load();
		try {
			if (client === undefined || refreshToken === undefined) throw new McpSignInNeeded(`The ${this.server.name} sign-in has expired.`);
			const reply = await this.#token(client, { grant_type: "refresh_token", refresh_token: refreshToken });
			const now = this.#load();
			// The owner signed in again while this was out; that one wins.
			if (now.accessToken !== undefined && now.accessToken !== accessToken) return now.accessToken;
			return this.#keep(now, reply);
		} catch (error) {
			if (!(error instanceof McpSignInNeeded)) throw error;
			const now = this.#load();
			if (now.accessToken !== undefined && now.accessToken !== accessToken) return now.accessToken;
			const { client: _client, accessToken: _access, refreshToken: _refresh, expiresAt: _expires, ...rest } = now;
			this.#save(rest);
			throw new McpSignInNeeded(`The ${this.server.name} sign-in has expired.`, { cause: error });
		}
	}

	async #rpc(method: string, params: Record<string, unknown>, options: { notification?: boolean; retried?: boolean } = {}): Promise<Record<string, unknown>> {
		const token = await this.#accessToken();
		const id = options.notification === true ? undefined : random(8);
		const session = this.#sessionId;
		const send = (bearer: string) =>
			this.#fetch(this.server.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					Authorization: `Bearer ${bearer}`,
					...(session === undefined ? {} : { "Mcp-Session-Id": session }),
					...(this.#protocol === undefined || method === "initialize" ? {} : { "MCP-Protocol-Version": this.#protocol }),
				},
				body: JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params }),
			});
		let response = await send(token);
		if (response.status === 401) response = await send(await this.#accessToken(token));
		if (response.status === 401) throw new McpSignInNeeded(`${this.server.name} rejected the sign-in.`);
		// The server forgot the session. Nothing ran, so start a new one and ask again, once.
		if (response.status === 404 && session !== undefined && options.retried !== true) {
			if (this.#sessionId === session) {
				this.#sessionId = undefined;
				this.#ready = undefined;
			}
			await this.#open();
			return this.#rpc(method, params, { ...options, retried: true });
		}
		const text = await response.text();
		if (!response.ok) throw new Error(`${this.server.name} failed (HTTP ${response.status}${text === "" ? "" : `: ${text.slice(0, 300)}`}).`);
		if (method === "initialize") this.#sessionId = response.headers.get("mcp-session-id") ?? undefined;
		if (id === undefined) return {};
		const reply = messages(text, response.headers.get("content-type") ?? "").find((message) => message.id === id);
		if (reply === undefined) throw new Error(`${this.server.name} sent no answer to ${method}.`);
		if (reply.error !== undefined) throw new Error(`${this.server.name}: ${reply.error.message ?? "unknown error"}`);
		return reply.result ?? {};
	}

	async #open(): Promise<void> {
		this.#ready ??= (async () => {
			const hello = await this.#rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pclaw", version: "0.1.0" } });
			if (typeof hello.protocolVersion === "string") this.#protocol = hello.protocolVersion;
			await this.#rpc("notifications/initialized", {}, { notification: true });
		})().catch((error: unknown) => {
			this.#ready = undefined;
			throw error;
		});
		return this.#ready;
	}

	/** Ask the server what it offers and remember it. */
	async refreshTools(): Promise<McpTool[]> {
		await this.#open();
		const tools: McpTool[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.#rpc("tools/list", cursor === undefined ? {} : { cursor });
			if (Array.isArray(page.tools)) tools.push(...(page.tools as McpTool[]).filter((tool) => typeof tool?.name === "string"));
			cursor = typeof page.nextCursor === "string" && page.nextCursor !== "" ? page.nextCursor : undefined;
		} while (cursor !== undefined);
		this.#save({ ...this.#load(), tools });
		return tools;
	}

	/** Run a tool and return what it says as text. */
	async call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
		await this.#open();
		const result = await this.#rpc("tools/call", { name, arguments: args });
		const content = Array.isArray(result.content) ? (result.content as { type?: string; text?: string }[]) : [];
		const text = content.map((part) => (part.type === "text" ? (part.text ?? "") : `[${part.type ?? "unknown"} left out]`)).join("\n");
		return { text: text !== "" ? text : result.structuredContent === undefined ? "(empty)" : JSON.stringify(result.structuredContent), isError: result.isError === true };
	}
}

type RpcMessage = { id?: string; result?: Record<string, unknown>; error?: { message?: string } };

/** The JSON-RPC messages in a reply: one JSON body, or an event stream whose events may span several data lines. */
function messages(text: string, contentType: string): RpcMessage[] {
	if (!contentType.includes("text/event-stream")) return [JSON.parse(text) as RpcMessage];
	return text.split(/\r?\n\r?\n/).flatMap((event) => {
		const data = event
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).replace(/^ /, ""))
			.join("\n");
		return data.trim() === "" ? [] : [JSON.parse(data) as RpcMessage];
	});
}
