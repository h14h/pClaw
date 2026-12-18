import { type HostCircuitBreaker, hostOf } from "./circuit-breaker.ts";

/**
 * One-line status updates in the bot's voice for when the front model fails to answer: written by a small local model
 * (an OpenAI-compatible server, `statusUrl`), checked, and replaced by a plain line whenever it's off, slow or down.
 */

/** Why a model request failed, as the person needs to hear it. */
export type ModelFailure = {
	/** busy: the provider turned the request away for load, which passes. quota: an account limit, which doesn't. */
	kind: "busy" | "quota" | "other";
	/** The provider's own message, unwrapped and cut to one line, for errors that aren't load. */
	detail: string;
};

/** A provider turning requests away for load, which passes. Quota and billing limits don't, so they read as errors. */
const BUSY = /overloaded|high demand|at capacity|server_busy|currently busy|rate.?limit|too many requests|service.?(?:is.?)?(?:temporarily.?)?unavailable|(?<![a-z0-9])(?:429|503|529)(?![a-z0-9])/i;
const LIMIT = /quota|billing|usage limit|out of budget|resource.?exhausted/i;

export function classifyModelError(raw: string | undefined): ModelFailure {
	const detail = innermost(raw);
	if (raw !== undefined && LIMIT.test(raw)) return { kind: "quota", detail };
	if (raw !== undefined && BUSY.test(raw)) return { kind: "busy", detail };
	return { kind: "other", detail };
}

/** Providers wrap JSON in JSON; the innermost message is the readable part. */
function innermost(raw: string | undefined): string {
	let message = raw?.trim() ?? "";
	for (let depth = 0; depth < 4; depth++) {
		const inner = innerMessage(message);
		if (inner === undefined) break;
		message = inner.trim();
	}
	message = message.replace(/\s+/g, " ");
	if (message.length > 200) message = `${message.slice(0, 199)}…`;
	return message === "" ? "unknown error" : message;
}

function innerMessage(text: string): string | undefined {
	const start = text.indexOf("{");
	if (start === -1) return undefined;
	try {
		const parsed: unknown = JSON.parse(text.slice(start));
		const error = typeof parsed === "object" && parsed !== null && "error" in parsed ? parsed.error : parsed;
		if (typeof error === "string") return error;
		if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") return error.message;
	} catch {}
	return undefined;
}

/** What the person is told, before any voice: also the line used whenever the local model's isn't usable. */
export function plainStatus(failure: ModelFailure, retrying: boolean, again: boolean): string {
	if (failure.kind === "busy") {
		const still = again ? "still " : "";
		return retrying
			? `AI provider's ${still}overloaded. I'll retry on my own in a few seconds.`
			: `AI provider's ${still}overloaded, so I've stopped retrying. Send that again in a minute.`;
	}
	if (failure.kind === "quota") return "My AI provider account is out of quota, so I can't answer until that's fixed.";
	return retrying ? "Something went wrong on my end. I'll retry on my own in a few seconds." : "Something went wrong on my end. Send that again in a minute.";
}

/** A model error as one plain line, with the provider's own words when they say more than "busy". */
export function describeModelError(raw: string | undefined): string {
	const failure = classifyModelError(raw);
	return withDetail(failure, plainStatus(failure, false, false));
}

function withDetail(failure: ModelFailure, line: string): string {
	return failure.kind === "busy" ? line : `${line} (${failure.detail})`;
}

/**
 * Whether a written line says what the plain one does: one short line, nothing that reads as the prompt, and the right
 * promise. A retrying line has the bot retrying and asks nothing of the person; a final one asks them to resend (or,
 * for quota, says it's stuck) and promises no retry.
 */
export function usableStatus(line: string, failure: ModelFailure, retrying: boolean): boolean {
	if (line.length < 4 || line.length > 120) return false;
	if (/[{}<>()[\]]|\bwords?\b|\buser\b|\bperson\b|\bstatus\b|\bthey\b|\bthem\b|\bnote\b|\brewrit|between you|your (ai|provider|brain)/i.test(line)) return false;
	if (retrying) {
		if (/\b(you|your|send|resend|ask|message|later|minute|gave up|give up|given up|stopped|back up|fixed|wait)\b/i.test(line)) return false;
		// "Try again in a sec." asks them to; the bot is the one retrying.
		if (/(^|[.!?;:,—-]\s*)(try|retry|ping)\b/i.test(line)) return false;
		return /\b(i'?ll|i will|i'm|i am|retrying|will (re)?try|trying again|another (go|shot|try|crack))\b/i.test(line);
	}
	if (/\b(i'?ll|i will)\b|\b(sec|second|moment)s?\b|\bshortly\b/i.test(line)) return false;
	if (failure.kind === "quota") return /quota/i.test(line) && !/\b(send|resend|retry|retrying)\b/i.test(line);
	return /\b(send|resend)\b/i.test(line);
}

/** The reply ends at its first newline (`stop`); what's left is a label or quotes the model sometimes adds. */
function cleanStatus(text: string): string {
	return text
		.replace(/^\s*(status|note)\s*:\s*/i, "")
		.replace(/^["'“”]+|["'“”]+$/g, "")
		.trim();
}

/** Enough of the voice guide for tone; a long one costs the small model seconds to read. */
const VOICE_CHARS = 4_000;
/** Candidates asked for at once; the first usable one that isn't a repeat wins. */
const TRIES = 2;
export const STATUS_TIMEOUT_MS = 4_000;

export type StatusLines = {
	/**
	 * The line for a failed request. `retrying` when the harness will try again; `earlier` is what this run already
	 * said, newest last, so a new line doesn't repeat it. Never throws: falls back to the plain line.
	 */
	write(failure: ModelFailure, options: { retrying: boolean; earlier?: readonly string[] }): Promise<string>;
	/** Have the server read the voice guide now, so the first real line doesn't wait on it. Never throws. */
	warm(): Promise<void>;
};

export function statusLines(options: {
	/** An OpenAI-compatible base URL (`…/v1`); unset, every line is the plain one. */
	url?: string;
	model?: string;
	/** The bot's voice guide, read per call so dashboard edits apply. */
	voice: () => string | undefined;
	breaker?: HostCircuitBreaker;
	timeoutMs?: number;
	fetchFn?: typeof fetch;
}): StatusLines {
	const { url, model = "lfm3", voice, breaker, timeoutMs = STATUS_TIMEOUT_MS, fetchFn = fetch } = options;
	const ask = async (system: string, prompt: string, signal: AbortSignal): Promise<string> => {
		const response = await fetchFn(`${url!.replace(/\/+$/, "")}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			signal,
			body: JSON.stringify({
				model,
				messages: [...(system === "" ? [] : [{ role: "system", content: system }]), { role: "user", content: prompt }],
				max_tokens: 40,
				temperature: 0.9,
				stop: ["\n"],
				// The server starts every answer with an empty think block (`--reasoning off`), but LFM3 still opens a new
				// one about one time in six; banning the tags is what stops it.
				logit_bias: [["<think>", false], ["</think>", false]],
			}),
		});
		if (!response.ok) throw new Error(`status model answered ${response.status}`);
		const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
		return cleanStatus(body.choices?.[0]?.message?.content ?? "");
	};
	return {
		async write(failure, { retrying, earlier = [] }) {
			const again = earlier.length > 0;
			const plain = plainStatus(failure, retrying, again);
			const finish = (line: string) => (retrying ? line : withDetail(failure, line));
			if (url === undefined || breaker?.isOpen(url) === true) return finish(plain);
			const last = retrying ? earlier.at(-1) : undefined;
			const prompt = `[System note, not from the person]
Your brain (the AI model you think with) couldn't answer their last message. Rewrite this line in your own voice, keeping its meaning exactly:
"${plain}"
${last === undefined ? "" : `Your last line was "${last}". Don't repeat it.\n`}Reply with only the rewritten line.`;
			const signal = AbortSignal.timeout(timeoutMs);
			try {
				const system = (voice() ?? "").slice(0, VOICE_CHARS);
				const candidates = await Promise.all(Array.from({ length: TRIES }, () => ask(system, prompt, signal)));
				breaker?.recordSuccess(url);
				const usable = candidates.filter((line) => usableStatus(line, failure, retrying) && !earlier.includes(line));
				return finish(usable.find((line) => line !== plain) ?? usable[0] ?? plain);
			} catch (error) {
				// Slow isn't down: a cold prompt cache or a busy GPU costs one plain line, not the next minute's.
				if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return finish(plain);
				const reason = error instanceof Error ? error.message : String(error);
				if (breaker?.recordFailure(url, reason)) {
					console.warn(`[pclaw] status model at ${hostOf(url)} unreachable (${reason}); plain lines for ${Math.round(breaker.cooldownMs / 1000)}s`);
				}
				return finish(plain);
			}
		},
		async warm() {
			if (url === undefined) return;
			try {
				await ask((voice() ?? "").slice(0, VOICE_CHARS), "Reply with only: ok", AbortSignal.timeout(120_000));
			} catch (error) {
				console.warn(`[pclaw] couldn't warm the status model: ${error instanceof Error ? error.message : error}`);
			}
		},
	};
}
