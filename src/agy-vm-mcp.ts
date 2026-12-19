/**
 * Per-run MCP bridge for running Antigravity CLI on the bot host while executing
 * workspace commands and file reads inside a user's isolated SSH VM.
 *
 * Host side (`startVmMcpBridge`): listens on a private mode-0600 Unix domain socket
 * scoped to one user's VM (`bash`, `read_page`, `search`, `view_image`).
 *
 * Container side (executed as main inside bwrap via `scripts/trial-vm-mcp.json`):
 * speaks stdio MCP JSON-RPC 2.0 to `agy` and forwards `tools/list` + `tools/call`
 * over the bound Unix socket — zero SSH keys, API keys, or local imports needed.
 */
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { createInterface } from "node:readline";
import type { WorkerSandbox } from "./sandbox.ts";

export type VmBridgeTools = {
	shell(command: string, signal: AbortSignal): Promise<string>;
	getFile: WorkerSandbox["getFile"];
	signal?: AbortSignal;
};

export type VmMcpBridge = {
	socketPath: string;
	close(): Promise<void>;
};

const TOOLS = [
	{
		name: "bash",
		description: "Run a shell command in this person's VM workspace (~/work). Use for files, scripts, `page`, and `agent-browser`.",
		inputSchema: {
			type: "object", additionalProperties: false, required: ["command"],
			properties: { command: { type: "string" } },
		},
	},
	{
		name: "view_image",
		description: "Inspect a PNG, JPEG, or WebP in the user's VM workspace or inbox.",
		inputSchema: {
			type: "object", additionalProperties: false, required: ["path"],
			properties: { path: { type: "string" } },
		},
	},
	{
		name: "search",
		description: "Search the public web for sources.",
		inputSchema: {
			type: "object", additionalProperties: false, required: ["query"],
			properties: {
				query: { type: "string" },
				max_results: { type: "integer", minimum: 1, maximum: 10 },
			},
		},
	},
	{
		name: "read_page",
		description: "Read a public URL. Use find to locate passages or offset to page through a long source.",
		inputSchema: {
			type: "object", additionalProperties: false, required: ["url"],
			properties: {
				url: { type: "string" },
				find: { type: "string" },
				offset: { type: "integer", minimum: 0 },
			},
		},
	},
];

const IMAGE_MIME = new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".webp", "image/webp"],
]);

type RpcRequest = {
	id?: string | number;
	method: string;
	params?: {
		protocolVersion?: string;
		name?: string;
		arguments?: Record<string, unknown>;
	};
};

async function callTool(name: string, args: Record<string, unknown>, remote: VmBridgeTools, signal: AbortSignal) {
	const reqStr = (key: string): string => {
		const value = args[key];
		if (typeof value !== "string" || !value.trim()) throw new Error(`Missing argument: ${key}`);
		return value;
	};
	try {
		switch (name) {
			case "bash": {
				const text = await remote.shell(reqStr("command"), signal);
				const isError = /^Exit (?!0\n)/.test(text);
				return { isError, content: [{ type: "text", text: text.slice(0, 16000) || "(no output)" }] };
			}
			case "search": {
				const { formatSearch, search } = await import("./search.ts");
				const requested = args.max_results;
				const maxResults = typeof requested === "number" ? Math.min(10, Math.max(1, Math.round(requested))) : 5;
				const text = formatSearch(reqStr("query"), await search(reqStr("query"), { signal, maxResults }));
				return { content: [{ type: "text", text: text.slice(0, 16000) || "(no output)" }] };
			}
			case "read_page": {
				const { findInPage, pageWindow, readPage } = await import("./search.ts");
				const page = await readPage(reqStr("url"), { signal });
				const find = args.find;
				const offset = args.offset;
				const text = typeof find === "string" && find ? findInPage(page, find) : pageWindow(page, typeof offset === "number" ? offset : 0);
				return { content: [{ type: "text", text: text.slice(0, 16000) || "(no output)" }] };
			}
			case "view_image": {
				const file = await remote.getFile(reqStr("path"), 5 * 1024 * 1024, signal);
				const mimeType = IMAGE_MIME.get(extname(file.filename).toLowerCase());
				if (!mimeType) throw new Error("Unsupported image format (use PNG, JPEG, or WebP).");
				return { content: [{ type: "image", data: Buffer.from(file.data).toString("base64"), mimeType }] };
			}
			default:
				return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
		}
	} catch (error) {
		if (signal.aborted) {
			return { isError: true, content: [{ type: "text", text: "Cancelled." }] };
		}
		return {
			isError: true,
			content: [{ type: "text", text: error instanceof Error ? error.message : "Tool failed." }],
		};
	}
}

/** Start a per-run Unix-socket MCP bridge on the host for one user's SSH VM. */
export async function startVmMcpBridge(remote: VmBridgeTools): Promise<VmMcpBridge> {
	const dir = mkdtempSync(join(tmpdir(), "pclaw-vm-mcp-"));
	chmodSync(dir, 0o700);
	const socketPath = join(dir, "vm.sock");
	const server: Server = createServer((socket) => {
		const connAbort = new AbortController();
		const signal = remote.signal ? AbortSignal.any([remote.signal, connAbort.signal]) : connAbort.signal;
		socket.on("close", () => connAbort.abort());
		socket.on("error", () => connAbort.abort());
		const rl = createInterface({ input: socket, crlfDelay: Infinity });
		rl.on("line", (line) => {
			if (!line.trim()) return;
			void (async () => {
				let req: RpcRequest;
				try {
					req = JSON.parse(line) as RpcRequest;
				} catch {
					if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid request" } }) + "\n");
					return;
				}
				if (req.id === undefined) return;
				let payload: object;
				if (req.method === "tools/list") {
					payload = { result: { tools: TOOLS } };
				} else if (req.method === "tools/call") {
					const name = req.params?.name ?? "";
					const args = req.params?.arguments ?? {};
					payload = { result: await callTool(name, args, remote, signal) };
				} else {
					payload = { error: { code: -32601, message: "Unknown method" } };
				}
				if (!socket.destroyed) {
					socket.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...payload }) + "\n");
				}
			})();
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => {
			try {
				chmodSync(socketPath, 0o600);
			} catch {}
			resolve();
		});
	});

	return {
		socketPath,
		close: async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Container-side stdio MCP shim that forwards tool requests over the Unix socket. */
async function runStdioClient() {
	const sockPath = process.env.PCLAW_VM_SOCK || "/run/pclaw-vm.sock";
	const conn = createConnection(sockPath);
	const pending = new Map<string | number, (response: string) => void>();
	let connected = false;
	const ready = new Promise<void>((resolve, reject) => {
		conn.once("connect", () => { connected = true; resolve(); });
		conn.once("error", reject);
	});
	conn.on("close", () => {
		for (const [id, finish] of pending) {
			finish(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "VM bridge closed" } }));
		}
		pending.clear();
	});
	const connLines = createInterface({ input: conn, crlfDelay: Infinity });
	connLines.on("line", (line) => {
		if (!line.trim()) return;
		try {
			const parsed = JSON.parse(line) as { id?: string | number };
			if (parsed.id !== undefined && pending.has(parsed.id)) {
				const finish = pending.get(parsed.id)!;
				pending.delete(parsed.id);
				finish(line);
			}
		} catch {}
	});

	const forward = async (req: RpcRequest): Promise<string> => {
		if (!connected) await ready;
		return new Promise((resolve) => {
			pending.set(req.id!, resolve);
			conn.write(JSON.stringify(req) + "\n");
		});
	};

	for await (const line of createInterface({ input: process.stdin })) {
		if (!line.trim()) continue;
		let req: RpcRequest;
		try {
			req = JSON.parse(line) as RpcRequest;
		} catch {
			console.log(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid request" } }));
			continue;
		}
		if (req.id === undefined) continue;
		if (req.method === "initialize") {
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				id: req.id,
				result: {
					protocolVersion: req.params?.protocolVersion ?? "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "pclaw", version: "1.0.0" },
				},
			}));
			continue;
		}
		if (req.method === "ping") {
			console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }));
			continue;
		}
		if (req.method === "tools/list" || req.method === "tools/call") {
			try {
				console.log(await forward(req));
			} catch (error) {
				console.log(JSON.stringify({
					jsonrpc: "2.0",
					id: req.id,
					error: { code: -32000, message: error instanceof Error ? error.message : "Bridge unavailable" },
				}));
			}
			continue;
		}
		console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Unknown method" } }));
	}
	conn.end();
}

if (import.meta.main) {
	void runStdioClient();
}
