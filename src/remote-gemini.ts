import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { Message, Tool, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { runNeon } from "./neon.ts";
import type { WorkerResult } from "./extensions/workers.ts";
import type { SandboxRunRequest, WorkerSandbox } from "./sandbox.ts";
import { findInPage, formatSearch, pageWindow, readPage, search } from "./search.ts";

type RemoteTools = {
	shell(command: string, signal: AbortSignal): Promise<string>;
	getFile: WorkerSandbox["getFile"];
	pageSkill?: string;
};

function tool(name: string, description: string, key: string, optional: Record<string, object> = {}): Tool {
	return { name, description, parameters: {
		type: "object", properties: { [key]: { type: "string" }, ...optional }, required: [key],
	} };
}

const tools = [
	tool("bash", "Run a shell command in this person's VM workspace. Use for files, scripts, page and agent-browser.", "command"),
	tool("view_image", "Inspect a PNG, JPEG, or WebP in the workspace or inbox.", "path"),
	tool("search", "Search the public web for sources.", "query", { max_results: { type: "integer", minimum: 1, maximum: 10 } }),
	tool("read_page", "Read a public URL. Use find to locate passages or offset to page through a long source.", "url", {
		find: { type: "string" }, offset: { type: "integer", minimum: 0 },
	}),
];

async function execute(call: ToolCall, remote: RemoteTools, signal: AbortSignal): Promise<ToolResultMessage> {
	const result: ToolResultMessage = {
		role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], isError: false, timestamp: Date.now(),
	};
	function arg(name: string): string {
		const value = call.arguments[name];
		if (typeof value !== "string" || !value.trim()) throw new Error("Missing argument");
		return value;
	}
	try {
		let text: string;
		switch (call.name) {
			case "bash":
				text = await remote.shell(arg("command"), signal);
				result.isError = /^Exit (?!0\n)/.test(text);
				break;
			case "search": {
				const requested = call.arguments.max_results;
				const maxResults = typeof requested === "number" ? Math.min(10, Math.max(1, Math.round(requested))) : 5;
				text = formatSearch(arg("query"), await search(arg("query"), { signal, maxResults }));
				break;
			}
			case "read_page": {
				const { find, offset } = call.arguments;
				const page = await readPage(arg("url"), { signal });
				text = typeof find === "string" && find ? findInPage(page, find) : pageWindow(page, typeof offset === "number" ? offset : 0);
				break;
			}
			case "view_image": {
				const file = await remote.getFile(arg("path"), 5 * 1024 * 1024, signal);
				const mimeType = new Map([[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"]]).get(extname(file.filename).toLowerCase());
				if (!mimeType) throw new Error("Unsupported image");
				result.content.push({ type: "image", mimeType, data: Buffer.from(file.data).toString("base64") });
				return result;
			}
			default: throw new Error("Unknown tool");
		}
		result.content.push({ type: "text", text: text.slice(0, 16000) || "(no output)" });
	} catch {
		signal.throwIfAborted();
		result.isError = true;
		result.content.push({ type: "text", text: "Tool failed. Check the arguments or try another source." });
	}
	return result;
}

// Keep Google credentials and session history on the host. The only shell is on the user's VM.
export async function runRemoteGemini(req: SandboxRunRequest, remote: RemoteTools): Promise<WorkerResult> {
	const models = req.workerOptions.models;
	const model = models?.getModel("google", req.job.model);
	if (!models || !model) return { ok: false, output: "Missing Google worker model." };
	const session = join(req.sessionDir, `google_${req.sessionId}.json`);
	const messages: Message[] = existsSync(session) ? JSON.parse(readFileSync(session, "utf8")) : [];
	const systemPrompt = [
		readFileSync(req.workerOptions.promptFile, "utf8"),
		"Use bash in the person's own VM. Use agent-browser for interactive web pages. Shell commands start in the workspace.",
		remote.pageSkill ? `For pages, read ${remote.pageSkill} with cat first. Use the page CLI in the VM.` : "Page publishing is disabled.",
	].join("\n");
	const checkpoint = () => {
		writeFileSync(session + ".tmp", JSON.stringify(messages), { mode: 0o600 });
		renameSync(session + ".tmp", session);
	};

	return runNeon(req, async ({ message, signal, redirect, log }) => {
		messages.push({ role: "user", content: message, timestamp: Date.now() });
		checkpoint();
		const inference = AbortSignal.any([signal, redirect]);
		const redirected = { ok: false, output: "Redirected." };
		for (let turn = 0; turn < 32; turn++) {
			signal.throwIfAborted();
			if (redirect.aborted) return redirected;
			const reply = await models.completeSimple(model, { systemPrompt, messages, tools }, {
				reasoning: req.thinking === "high" ? "high" : "medium", signal: inference,
			}).catch((error: unknown) => {
				if (redirect.aborted) return undefined;
				throw error;
			});
			if (!reply || redirect.aborted) return redirected;
			signal.throwIfAborted();
			if (reply.stopReason === "error" || reply.stopReason === "aborted") break;
			messages.push(reply);
			const output = reply.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n").trim();
			log.text(output);
			const calls = reply.content.filter((part) => part.type === "toolCall");
			if (!calls.length) {
				if (!output) break;
				checkpoint();
				return { ok: true, output };
			}
			// Pair every request with a response, even when redirected halfway through a batch.
			// A persisted turn must never leave an unmatched function call on resume.
			for (const call of calls) {
				const cancelled: ToolResultMessage = {
					role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: Date.now(), isError: true,
					content: [{ type: "text", text: "Interrupted. Check prior work before retrying." }],
				};
				messages.push(cancelled);
			}
			checkpoint();
			for (const [i, call] of calls.entries()) {
				signal.throwIfAborted();
				if (redirect.aborted) return redirected;
				log.call(call.id, call.name, call.arguments);
				const result = await execute(call, remote, signal);
				messages[messages.length - calls.length + i] = result;
				checkpoint();
				const text = result.content.map((part) => part.type === "text" ? part.text : "[image]").join("\n");
				log.result(call.id, call.name, text, result.isError);
			}
		}
		return { ok: false, output: "Google worker could not finish the request." };
	});
}
