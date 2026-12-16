import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkerResult } from "./extensions/workers.ts";
import { type LiveWorkerHandle, reportFromTurns, uuidv7, WorkerRunEndedError } from "./muse-msp.ts";

export type NeonRequest = {
	sessionDir: string;
	sessionId: string;
	message: string;
	signal?: AbortSignal;
	timeoutMs: number;
	onHandle?: (handle: LiveWorkerHandle) => void;
};

export type NeonTurn = {
	message: string;
	/** Stop/timeout cancels everything. A redirect interrupts inference but lets an active tool finish. */
	signal: AbortSignal;
	redirect: AbortSignal;
	log: NeonTranscript;
};

// The existing dashboard, activity monitor and read-page stats all consume pi session records.
// Only log public messages and tool activity. Keep signatures, reasoning and image bytes out.
class NeonTranscript {
	private readonly file: string;
	constructor(req: NeonRequest) {
		this.file = join(req.sessionDir, `neon_${req.sessionId}.jsonl`);
	}
	private append(message: object) {
		appendFileSync(this.file, JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message }) + "\n", { mode: 0o600 });
	}
	input(content: string) {
		this.append({ role: "user", content });
	}
	text(text: string) {
		if (text.trim()) this.append({ role: "assistant", content: [{ type: "text", text }] });
	}
	call(id: string, name: string, args: unknown) {
		this.append({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
	}
	result(id: string, name: string, output: string, isError: boolean) {
		this.append({
			role: "toolResult", toolCallId: id, toolName: name, isError,
			content: [{ type: "text", text: output.slice(0, 16000) }],
		});
	}
}

type Pending = { current: string; corrections: string[]; queue: string[] };

/** One task and one final report, including redirects and explicitly queued follow-ups. */
export async function runNeon(req: NeonRequest, run: (turn: NeonTurn) => Promise<WorkerResult>): Promise<WorkerResult> {
	const log = new NeonTranscript(req);
	const file = join(req.sessionDir, `neon_${req.sessionId}.pending`);
	const saved: Pending | undefined = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
	const pending: Pending = saved ?? { current: req.message, corrections: [], queue: [] };
	if (saved) pending.current += "\n\n" + req.message;
	const save = () => {
		writeFileSync(file + ".tmp", JSON.stringify(pending), { mode: 0o600 });
		renameSync(file + ".tmp", file);
	};
	const stop = new AbortController();
	const timeout = AbortSignal.timeout(req.timeoutMs);
	const signal = AbortSignal.any([stop.signal, timeout, ...(req.signal ? [req.signal] : [])]);
	let redirect = new AbortController();
	let closed = false;
	function accept(messages: string[], message: string) {
		if (closed || signal.aborted) throw new WorkerRunEndedError();
		messages.push(message);
		save();
		return uuidv7();
	}
	req.onHandle?.({
		async steer(message) {
			const turnId = accept(pending.corrections, message);
			redirect.abort();
			return { disposition: "steered", turnId };
		},
		async queue(message) {
			return { disposition: "queued", turnId: accept(pending.queue, message) };
		},
		async interrupt() { stop.abort(); },
	});
	try {
		const reports: string[] = [];
		while (true) {
			signal.throwIfAborted();
			if (pending.corrections.length) pending.current += "\n\n" + pending.corrections.splice(0).join("\n\n");
			redirect = new AbortController();
			save();
			log.input(pending.current);
			const result = await run({ message: pending.current, signal, redirect: redirect.signal, log });
			signal.throwIfAborted();
			// A correction wins even if a final response arrived while the adapter was shutting down.
			if (redirect.signal.aborted) {
				pending.current = pending.corrections.splice(0).join("\n\n");
				continue;
			}
			if (!result.ok) return result;
			reports.push(result.output);
			const next = pending.queue.shift();
			if (next === undefined) return { ok: true, output: reportFromTurns(reports) };
			pending.current = next;
		}
	} catch {
		req.signal?.throwIfAborted();
		return { ok: false, output: timeout.aborted ? "Neon worker timed out." : stop.signal.aborted ? "Neon worker stopped." : "Neon worker failed." };
	} finally {
		closed = true;
		// A harness shutdown resumes the same task. Preserve its brief and any accepted updates.
		if (!req.signal?.aborted || stop.signal.aborted) rmSync(file, { force: true });
	}
}
