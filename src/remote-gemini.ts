import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { Message, Tool, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { WorkerResult } from "./extensions/workers.ts";
import type { SandboxRunRequest, WorkerSandbox } from "./sandbox.ts";
import { formatSearch, pageWindow, readPage, search } from "./search.ts";

type RemoteTools = {
	shell(command: string, signal: AbortSignal): Promise<string>;
	getFile: WorkerSandbox["getFile"];
	pageSkill?: string;
};

function tool(name: string, description: string, key: string): Tool {
	return { name, description, parameters: {
		type: "object", properties: { [key]: { type: "string" } }, required: [key],
	} };
}

const tools = [
	tool("bash", "Run a shell command in this person's VM workspace. Use for files, scripts, page and agent-browser.", "command"),
	tool("view_image", "Inspect a PNG, JPEG, or WebP in the workspace or inbox.", "path"),
	tool("search", "Search the public web for sources.", "query"),
	tool("read_page", "Read a public source URL.", "url"),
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
			case "bash": text = await remote.shell(arg("command"), signal); break;
			case "search": text = formatSearch(arg("query"), await search(arg("query"), { signal })); break;
			case "read_page": text = pageWindow(await readPage(arg("url"), { signal })); break;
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
	const timeout = AbortSignal.timeout(req.timeoutMs);
	const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
	const session = join(req.sessionDir, `google_${req.sessionId}.json`);
	const messages: Message[] = existsSync(session) ? JSON.parse(readFileSync(session, "utf8")) : [];
	const systemPrompt = [
		readFileSync(req.workerOptions.promptFile, "utf8"),
		"Use bash in the person's own VM. Use agent-browser for interactive web pages. Shell commands start in the workspace.",
		remote.pageSkill ? `For pages, read ${remote.pageSkill} with cat first. Use the page CLI in the VM.` : "Page publishing is disabled.",
	].join("\n");
	messages.push({ role: "user", content: req.message, timestamp: Date.now() });
	try {
		for (let turn = 0; turn < 32; turn++) {
			signal.throwIfAborted();
			const reply = await models.completeSimple(model, { systemPrompt, messages, tools }, {
				reasoning: req.thinking === "high" ? "high" : "medium", signal,
			});
			if (reply.stopReason === "error" || reply.stopReason === "aborted") break;
			messages.push(reply);
			const calls = reply.content.filter((part) => part.type === "toolCall");
			if (!calls.length) {
				const output = reply.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n").trim();
				if (!output) break;
				writeFileSync(session + ".tmp", JSON.stringify(messages), { mode: 0o600 });
				renameSync(session + ".tmp", session);
				return { ok: true, output };
			}
			for (const call of calls) {
				signal.throwIfAborted();
				messages.push(await execute(call, remote, signal));
			}
		}
	} catch {
		// Avoid exposing request metadata, credentials or host paths in the report.
	}
	req.signal?.throwIfAborted();
	return { ok: false, output: timeout.aborted ? "Google worker timed out." : "Google worker could not finish the request." };
}
