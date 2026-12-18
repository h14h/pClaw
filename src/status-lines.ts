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

/** Successive retry lines say it differently, so even plain ones (and the model's copies of them) don't repeat. */
const RETRYING = {
	busy: [
		"AI provider's overloaded. I'll retry on my own in a few seconds.",
		"Still overloaded. I'm trying again shortly.",
		"The provider is still swamped. I'll give it another go in a moment.",
	],
	other: [
		"Something went wrong on my end. I'll retry on my own in a few seconds.",
		"Still going wrong. I'm trying again shortly.",
		"Still failing on my end. I'll give it another go in a moment.",
	],
};

/**
 * What the person is told, before any voice: also the line used whenever the local model's isn't usable. `said` is
 * how many status lines this run has shown already.
 */
export function plainStatus(failure: ModelFailure, retrying: boolean, said: number): string {
	if (failure.kind === "quota") return "My AI provider account is out of quota, so I can't answer until that's fixed.";
	if (retrying) {
		const lines = RETRYING[failure.kind];
		// Past the last one, alternate the later ones rather than going back to the first.
		return lines[said < lines.length ? said : 1 + ((said - 1) % (lines.length - 1))]!;
	}
	if (failure.kind === "busy") return `AI provider's ${said > 0 ? "still " : ""}overloaded, so I've stopped retrying. Send that again in a minute.`;
	return "Something went wrong on my end. Send that again in a minute.";
}

/** A model error as one plain line, with the provider's own words when they say more than "busy". */
export function describeModelError(raw: string | undefined): string {
	const failure = classifyModelError(raw);
	return withDetail(failure, plainStatus(failure, false, 0));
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
	if (/[{}<>()[\]|]|\bwords?\b|\buser\b|\bperson\b|\bstatus\b|\bthey\b|\bthem\b|\bnote\b|\brewrit|\brephras|\blet me\b|\bhere'?s\b|between you|your (ai|provider|brain)/i.test(line)) return false;
	// "ai's provider's": the model tripping over its own possessives.
	if (/\b\w+'s \w+'s\b/i.test(line)) return false;
	if (retrying) {
		if (line.includes("?")) return false;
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
/**
 * Candidates per request (`n`: the server reads the prompt once). Of the usable ones that don't echo an earlier line,
 * the one furthest from the plain line wins: small models mostly copy, so the most reworded is the most in voice.
 */
const TRIES = 4;
/** Share of a candidate's words already in an earlier line that makes it a repeat. */
const REPEAT = 0.7;

function words(text: string): string[] {
	return text.toLowerCase().match(/[a-z0-9']+/g) ?? [];
}

/** The share of `line`'s words that `other` also has. */
function overlap(other: string, line: string): number {
	const seen = new Set(words(other));
	const own = words(line);
	return own.length === 0 ? 0 : own.filter((word) => seen.has(word)).length / own.length;
}

/** `status.md`: a plain line, then its rewrite on the next line after "→". */
export function statusExamples(text: string | undefined): [string, string][] {
	const examples: [string, string][] = [];
	let plain: string | undefined;
	for (const raw of (text ?? "").split("\n")) {
		const line = raw.trim();
		const rewrite = /^(→|->)\s*(.+)$/.exec(line)?.[2];
		if (rewrite !== undefined && plain !== undefined) {
			examples.push([plain, rewrite.trim()]);
			plain = undefined;
		} else {
			plain = line === "" || line.startsWith("#") ? undefined : line;
		}
	}
	return examples;
}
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
	/** The bot's `status.md`: example rewrites in its voice, read per call. */
	examples?: () => string | undefined;
	breaker?: HostCircuitBreaker;
	timeoutMs?: number;
	fetchFn?: typeof fetch;
}): StatusLines {
	const { url, model = "lfm3", voice, examples, breaker, timeoutMs = STATUS_TIMEOUT_MS, fetchFn = fetch } = options;
	type Message = { role: "system" | "user" | "assistant"; content: string };
	/**
	 * The voice guide, then each example as a short rewrite request and its answer (examples work as turns, and short
	 * ones keep the prompt quick), then the real request.
	 */
	const messages = (prompt: string): Message[] => {
		const system = (voice() ?? "").slice(0, VOICE_CHARS);
		const shown = statusExamples(examples?.()).flatMap(([plain, rewrite]): Message[] => [
			{ role: "user", content: `Rewrite in your voice, same meaning:\n"${plain}"` },
			{ role: "assistant", content: rewrite },
		]);
		return [...(system === "" ? [] : [{ role: "system" as const, content: system }]), ...shown, { role: "user", content: prompt }];
	};
	/** `n` lines for one prompt. Thinking is off and its tags banned on the server, so only the line comes back. */
	const ask = async (messages: Message[], n: number, signal: AbortSignal): Promise<string[]> => {
		const response = await fetchFn(`${url!.replace(/\/+$/, "")}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			signal,
			body: JSON.stringify({
				model,
				messages,
				n,
				max_tokens: 40,
				temperature: 0.9,
				stop: ["\n"],
			}),
		});
		if (!response.ok) throw new Error(`status model answered ${response.status}`);
		const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
		return (body.choices ?? []).map((choice) => cleanStatus(choice.message?.content ?? ""));
	};
	return {
		async write(failure, { retrying, earlier = [] }) {
			const plain = plainStatus(failure, retrying, earlier.length);
			const finish = (line: string) => (retrying ? line : withDetail(failure, line));
			if (url === undefined || breaker?.isOpen(url) === true) return finish(plain);
			const last = retrying ? earlier.at(-1) : undefined;
			const prompt = `[System note, not from the person]
Your brain (the AI model you think with) couldn't answer their last message. Rewrite this line in your own voice, keeping its meaning exactly:
"${plain}"
${last === undefined ? "" : `Your last line was "${last}". Don't repeat it.\n`}Reply with only the rewritten line.`;
			const signal = AbortSignal.timeout(timeoutMs);
			try {
				const candidates = await ask(messages(prompt), TRIES, signal);
				breaker?.recordSuccess(url);
				const fresh = candidates.filter((line) => usableStatus(line, failure, retrying) && earlier.every((said) => overlap(said, line) <= REPEAT));
				fresh.sort((a, b) => overlap(plain, a) - overlap(plain, b));
				return finish(fresh[0] ?? plain);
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
				await ask(messages("Reply with only: ok"), 1, AbortSignal.timeout(120_000));
			} catch (error) {
				console.warn(`[pclaw] couldn't warm the status model: ${error instanceof Error ? error.message : error}`);
			}
		},
	};
}
