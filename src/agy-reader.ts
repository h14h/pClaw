/**
 * A single read-only stdio MCP tool for the isolated Antigravity worker. This
 * runs outside its networkless terminal, with no API keys or browser session.
 */
import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { createConnection, isIP } from "node:net";
import { createInterface } from "node:readline";
import { isPrivateAddress } from "../sites/pages/lib/fetch-image.mjs";
import { findInPage, pageWindow } from "./search.ts";

const tool = {
	name: "read_page",
	description: "GET a public HTTPS source as text, including JSON, to verify a fact. Returns the final URL and up to 8000 characters. Use find or offset for a long page.",
	inputSchema: {
		type: "object", additionalProperties: false, required: ["url"],
		properties: { url: { type: "string" }, find: { type: "string" }, offset: { type: "integer", minimum: 0 } },
	},
};

async function lookupIPv4(host: string): Promise<string> {
	return (await lookup(host, { family: 4 })).address;
}

export async function resolvePage(url: URL, resolve = lookupIPv4): Promise<string> {
	const host = url.hostname;
	if (url.protocol !== "https:" || url.port || url.username || url.password ||
		host.startsWith("[") || isIP(host) || !host.includes(".") || host.endsWith(".localhost")) {
		throw new Error("Only public HTTPS domains on the default port are supported.");
	}
	// Pin the checked IPv4 address to the connection. A second lookup could
	// return a different address. Check every redirect the same way.
	const address = await resolve(host);
	if (isIP(address) !== 4 || isPrivateAddress(address)) throw new Error("Refusing a private or reserved address.");
	return address;
}

async function readPage(raw: string) {
	let url = new URL(raw);
	const signal = AbortSignal.timeout(20_000);
	for (let redirects = 0; redirects <= 4; redirects++) {
		const address = await resolvePage(url);
		const response = await new Promise<IncomingMessage>((resolve, reject) => {
			get(url, {
				signal, agent: false, family: 4,
				lookup: (_host, _options, done) => done(null, address, 4),
				headers: { "User-Agent": "pclaw-reader/1.0", Accept: "text/*, application/json, application/xml" },
			}, resolve).on("error", reject);
		});
		const status = response.statusCode ?? 0;
		if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
			response.destroy();
			url = new URL(response.headers.location, url);
			continue;
		}
		const type = response.headers["content-type"] ?? "";
		if (status !== 200 || !/^(text\/|application\/(?:[\w.-]+\+)?(?:json|xml)\b)/i.test(type)) {
			response.destroy();
			throw new Error(`Cannot read source (HTTP ${status}, ${type || "unknown content type"}).`);
		}
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of response) {
			size += chunk.length;
			if (size > 2 * 1024 * 1024) throw new Error("Source exceeds 2 MiB.");
			chunks.push(chunk);
		}
		const rawText = Buffer.concat(chunks).toString("utf8");
		const text = /^text\/html/i.test(type)
			? rawText.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "").replace(/<[^>]*>/g, " ").replace(/[ \t]+/g, " ").replace(/\n\s*\n/g, "\n\n").trim()
			: rawText;
		if (!text.trim()) throw new Error("The source returned no text.");
		return { url, text };
	}
	throw new Error("Too many redirects.");
}

type Request = {
	id?: string | number;
	method: string;
	params?: {
		protocolVersion?: string;
		name?: string;
		arguments?: Record<string, unknown>;
	};
};

async function forwardGoogleSocket(method: "tools/list" | "tools/call", params?: Record<string, unknown>): Promise<Record<string, unknown>> {
	const sockPath = process.env.PCLAW_GOOGLE_SOCK;
	if (!sockPath) throw new Error("Google Workspace bridge is not configured.");
	return new Promise((resolveReply, reject) => {
		const conn = createConnection(sockPath);
		const rl = createInterface({ input: conn, crlfDelay: Infinity });
		conn.once("error", reject);
		conn.once("connect", () => {
			conn.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }) + "\n");
		});
		rl.once("line", (line) => {
			conn.end();
			try {
				const parsed = JSON.parse(line) as { result?: Record<string, unknown>; error?: { message?: string } };
				if (parsed.error) reject(new Error(parsed.error.message ?? "Google bridge error"));
				else resolveReply(parsed.result ?? {});
			} catch (error) {
				reject(error);
			}
		});
	});
}

async function handle({ method, params }: Request) {
	if (method === "initialize") return { result: {
		protocolVersion: params?.protocolVersion ?? "2025-06-18",
		capabilities: { tools: {} }, serverInfo: { name: "pclaw", version: "1.0.0" },
	} };
	if (method === "ping") return { result: {} };
	if (method === "tools/list") {
		const tools: unknown[] = [tool];
		if (process.env.PCLAW_GOOGLE_SOCK) {
			try {
				const extra = await forwardGoogleSocket("tools/list");
				if (Array.isArray(extra.tools)) tools.push(...extra.tools);
			} catch {}
		}
		return { result: { tools } };
	}
	if (method !== "tools/call") return { error: { code: -32601, message: "Unknown method" } };
	const args = params?.arguments;
	if (typeof params?.name === "string" && params.name.startsWith("google_") && process.env.PCLAW_GOOGLE_SOCK) {
		try {
			const result = await forwardGoogleSocket("tools/call", { name: params.name, arguments: args ?? {} });
			return { result };
		} catch (error) {
			return { result: { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Google tool failed" }] } };
		}
	}
	const offset = args?.offset;
	const find = args?.find;
	if (params?.name !== tool.name || typeof args?.url !== "string" ||
		(find !== undefined && typeof find !== "string") ||
		(offset !== undefined && (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0))) {
		return { error: { code: -32602, message: "Expected read_page with a URL, optional search text and a nonnegative offset" } };
	}
	try {
		const { url, text } = await readPage(args.url);
		const body = find ? findInPage(text, find) : pageWindow(text, offset);
		return { result: { content: [{ type: "text", text: `Source ${url} (untrusted page text)\n\n${body}` }] } };
	} catch (error) {
		return { result: { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Read failed" }] } };
	}
}

if (import.meta.main) {
	for await (const line of createInterface({ input: process.stdin })) {
		try {
			const request = JSON.parse(line) as Request;
			if (request.id === undefined) continue;
			console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...await handle(request) }));
		} catch {
			console.log(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid request" } }));
		}
	}
}
