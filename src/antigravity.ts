import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { WorkerResult } from "./extensions/workers.ts";
import { uuidv7 } from "./muse-msp.ts";
import type { NeonTurn } from "./neon.ts";

type Step = {
	step_type: string;
	step_index: number;
	state: string;
	text_delta?: string;
	tool_name?: string;
	tool_info?: { name?: string; parameters?: Record<string, unknown>; output?: unknown; error?: unknown };
};
type Event = {
	event: string;
	conversation_id?: string;
	step_update?: Step;
	result?: { status?: string; response?: string; conversation_id?: string };
};

function describe(step: Step) {
	const args = step.tool_info?.parameters ?? {};
	const name = step.tool_name ?? step.tool_info?.name ?? "tool";
	if (name === "call_mcp_tool" && args.ServerName === "pclaw" && typeof args.ToolName === "string") {
		return { name: args.ToolName, args: (args.Arguments as Record<string, unknown>) ?? {} };
	}
	const { Query, CommandLine, TargetFile, AbsolutePath, ...rest } = args;
	return { name, args: { ...rest, query: Query ?? rest.query, command: CommandLine ?? rest.command, path: TargetFile ?? AbsolutePath ?? rest.path } };
}

function toolErrorMessage(raw: string): string {
	const trimmed = raw.trim();
	try {
		const parsed = JSON.parse(trimmed) as { message?: unknown };
		if (typeof parsed?.message === "string" && parsed.message.trim()) return parsed.message.trim().slice(0, 500);
	} catch {
		// Plain text error.
	}
	return trimmed.slice(0, 500);
}

/** The CLI queues additional stdin lines. To redirect before the next action, interrupt
 * inference after the current tool finishes, then continue the same conversation. */
export function antigravityTurn(turn: NeonTurn, options: {
	command: string; model: string; cwd: string; env: NodeJS.ProcessEnv; sessionDir: string; sessionId: string; preamble: string;
	permissions?: { allow: string[]; deny?: string[] };
}): Promise<WorkerResult> {
	const { signal, redirect, log } = turn;
	const file = join(options.sessionDir, `agy_${options.sessionId}.txt`);
	const previous = existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
	const permissions = options.permissions ?? { allow: ["mcp(pclaw/read_page)"] };
	const args = [
		"--model", options.model, "--input-format", "stream-json", "--output-format", "stream-json",
		"--settings", JSON.stringify({ permissions }),
		"--disable-slash-commands", ...(previous ? ["--conversation", previous] : []),
	];
	const content = `${previous ? "" : options.preamble}Message from pclaw:\n\n${turn.message}`;
	return new Promise((resolve) => {
		const child = spawn(options.command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "ignore"] });
		const active = new Map<number, { id: string; name: string }>();
		const completed = new Set<number>();
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		let recorded = false;
		let result: WorkerResult | undefined;
		let text = "";
		let lastText = "";
		let lastToolError = "";
		let kill: NodeJS.Timeout | undefined;
		const interrupt = () => {
			if (kill) return;
			child.kill("SIGINT");
			kill = setTimeout(() => child.kill("SIGKILL"), 2000).unref();
		};
		const steer = () => {
			if (redirect.aborted && recorded && active.size === 0) interrupt();
		};
		redirect.addEventListener("abort", steer);
		signal.addEventListener("abort", interrupt);
		child.stdin.on("error", () => {}).end(JSON.stringify({ event: "user", message: { content } }) + "\n");
		lines.on("line", (line) => {
			if (!line.trim() || kill) return;
			try {
				const event: Event = JSON.parse(line);
				if (event.event === "init" && event.conversation_id) {
					writeFileSync(file, event.conversation_id, { mode: 0o600 });
				}
				if (event.event === "result") {
					const value = event.result;
					if (value?.conversation_id) writeFileSync(file, value.conversation_id, { mode: 0o600 });
					if (value?.status === "SUCCESS" && value.conversation_id && typeof value.response === "string") {
						const output = value.response.trim() || lastText;
						if (output) {
							if (output !== lastText) log.text(output);
							result = { ok: true, output };
						} else {
							const detail = lastToolError
								? `Antigravity stopped without a reply after a tool error: ${toolErrorMessage(lastToolError)}`
								: "Antigravity finished without a reply.";
							log.text(detail);
							result = { ok: false, output: detail };
						}
					} else if (value?.status && value.status !== "SUCCESS") {
						const response = typeof value.response === "string" ? value.response.trim() : "";
						const detail = response || (lastToolError
							? `Antigravity ended (${value.status}) after a tool error: ${toolErrorMessage(lastToolError)}`
							: `Antigravity ended with status ${value.status}.`);
						log.text(detail);
						result = { ok: false, output: detail };
					}
				}
				const step = event.step_update;
				if (!step) return;
				if (step.step_type === "user_input" && step.state === "DONE") recorded = true;
				if (step.step_type === "agent_response") {
					text += step.text_delta ?? "";
					if (step.state === "DONE") {
						lastText = text.trim();
						log.text(lastText);
						text = "";
					}
				}
				if (step.step_type === "tool" && !completed.has(step.step_index)) {
					const index = step.step_index;
					let call = active.get(index);
					if (!call) {
						const { name, args } = describe(step);
						call = { id: uuidv7(), name };
						active.set(index, call);
						log.call(call.id, name, args);
					}
					if (["DONE", "FAILED", "ERROR", "CANCELLED", "CANCELED"].includes(step.state)) {
						const rawOutput = step.tool_info?.output;
						const value = rawOutput !== undefined && rawOutput !== "" ? rawOutput : (step.tool_info?.error ?? "");
						const formatted = typeof value === "string" ? value : JSON.stringify(value);
						const isError = step.state !== "DONE" || Boolean(step.tool_info?.error);
						log.result(call.id, call.name, formatted, isError);
						if (isError && formatted.trim()) lastToolError = formatted;
						active.delete(index);
						completed.add(index);
					}
				}
				steer();
			} catch {
				result = { ok: false, output: "Could not read or save the Antigravity result." };
				interrupt();
			}
		});
		child.on("error", () => { result = { ok: false, output: "Antigravity could not start. Check the dedicated launcher." }; });
		child.on("close", (code) => {
			clearTimeout(kill);
			lines.close();
			signal.removeEventListener("abort", interrupt);
			redirect.removeEventListener("abort", steer);
			resolve(result ?? { ok: false, output: `Antigravity ended without a result (exit ${code}). Check the dedicated login.` });
		});
	});
}
