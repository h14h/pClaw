import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

function expandPath(value: string): string {
	return resolve(REPO_ROOT, value.replace(/^~(?=$|\/)/, homedir()));
}

function here(name: string): string {
	return fileURLToPath(new URL(`./prompts/${name}`, import.meta.url));
}

export type PromptFeatureFlags = {
	allowT3?: boolean;
	allowPages?: boolean;
	allowGoogle?: boolean;
	/** Active channel ("telegram", "discord", etc.), for stripping channel-specific instructions. */
	channel?: string;
};

export type PromptResolverOptions = {
	profileDir?: string;
	personaDir?: string;
	voiceFile?: string;
};

export type PromptSpec = {
	readonly file: string;
	readonly name: string;
	readonly description: string;
};

const PROMPT_METADATA = {
	voice: {
		filename: "voice.md",
		name: "Voice",
		description: "How the model you talk to sounds. Each model profile or bot persona can supply its own.",
	},
	front: {
		filename: "front.md",
		name: "How pclaw works",
		description: "How the model you talk to works: delegation, jobs, memory, and message formats. It follows the voice guide.",
	},
	worker: {
		filename: "worker.md",
		name: "Worker prompt",
		description: "For every worker job: added to the end of pi's coding-agent prompt, or put in front of a Muse Code job's first message.",
	},
	memory: {
		filename: "memory.md",
		name: "Notes pass",
		description: "How the background pass decides what from a conversation goes into the notes.",
	},
	cleanup: {
		filename: "cleanup.md",
		name: "Nightly notes cleanup",
		description: "How the notes are tidied each night: checking new notes against the day's conversation, merging, and retiring what's out of date.",
	},
	compaction: {
		filename: "compaction.md",
		name: "Summarizing",
		description: "How older messages are summarized when a conversation gets long.",
	},
	episode: {
		filename: "episode.md",
		name: "Episode summary",
		description: "How ended sessions are distilled into short episodes for recent-episodes continuity and recall.",
	},
	guidance: {
		filename: "guidance.md",
		name: "Guidance templates",
		description: "The advice the decision model picks between, shown to the front model as a hint it can ignore.",
	},
	"worker-progress": {
		filename: "worker-progress.md",
		name: "Worker progress updates",
		description: "How live background progress updates are phrased while a worker is running.",
	},
	status: {
		filename: "status.md",
		name: "Status line examples",
		description: "A few rewrites in the bot's voice, for the small local model that writes the line shown when the main model fails. Each bot persona or model profile can supply its own.",
	},
} as const;

export type PromptName = keyof typeof PROMPT_METADATA;

export type PromptResolver = {
	readonly profileDir: string | undefined;
	readonly personaDir: string | undefined;
	readonly voiceFile: string | undefined;
	file(name: PromptName): string;
	read(name: PromptName): string;
	frontPrompt(flags?: PromptFeatureFlags): string;
	formattingFile(name: string): string;
	readFormatting(channel: string, flags?: PromptFeatureFlags): string | undefined;
	entries(): Record<PromptName, PromptSpec>;
};

/**
 * Strip T3 / machine-control and/or page-publishing instructions from the rendered `front.md`
 * when those capabilities are disabled, keeping `front.md` readable and editable as plain markdown.
 */
export function filterFrontPrompt(text: string, flags: PromptFeatureFlags = {}): string {
	let out = text;
	if (flags.allowT3 === false || flags.channel === "telegram") {
		out = out.replace(
			/ In a channel a thread opens under their message, and that thread is the session: updates, the result, and follow-ups all stay in it\. Each thread is its own conversation, and they may have several going\./g,
			"",
		);
	}
	if (flags.allowT3 === false) {
		out = out
			.replace(
				/, run commands on their machines \([^)]+\), and work in their code and repositories, GitHub included\./g,
				", analyze documents, and run code or scripts in their workspace.",
			)
			.replace(/ Would they want to open this later\? If not, it isn't a job\./g, "")
			.replace(/^- `start_job`[^\n]*\n?/gm, "")
			.replace(/`delegate` or `start_job`/g, "`delegate`")
			.replace(/^Other T3 tools are there when you need them:[^\n]*\n*/gm, "")
			.replace(
				/`<worker-report>` is a worker finishing, and `<job-update>` is a job's agent finishing a turn\. Both are for you, not them\./g,
				"`<worker-report>` is a worker finishing. It's for you, not them.",
			)
			.replace(/^A job's card already shows its status,[^\n]*\n*/gm, "")
			.replace(/ or `message_job`/g, "")
			.replace(/ Never guess how something is going: `list_jobs` has the real state\./g, " Never guess how something is going: `list_workers` has the real state.")
			.replace(/ If T3 is down, `start_job` still works: the job waits and starts itself\./g, "")
			.replace(/^`<job-result>` records how a job ended[^\n]*\n*/gm, "");
	}
	if (flags.allowPages === false) {
		out = out
			.replace(/ and private web pages/g, "")
			.replace(/, files, or pages\./g, ", or files.")
			.replace(/ For a web page, say so in the brief\./g, "")
			.replace(/, build interactive web pages/g, "")
			.replace(/, publish built pages with `publish_page`/g, "")
			.replace(/\n## Pages\n[\s\S]*?(?=\n## |$)/g, "")
			.replace(/ For reports, comparisons, guides, explainers, itineraries, checklists, or interactive tools, tell worker build page \(not `\.md` file unless user asks raw markdown\)\./g, "")
			.replace(/ Worker finishes and reports built page `slug`\? Call `publish_page` with `slug`, then share live clickable link\. Never invent or guess URL before `publish_page` succeeds\./g, "");
	}
	if (flags.allowGoogle === true) {
		out = out.replace(
			/You can't send email or texts, touch their calendar, post anywhere outside this chat, log in to websites, or buy or book anything\./g,
			"You can read and draft in their Gmail, work in their Calendar, Drive, and Sheets, but you can't send email or texts, post anywhere outside this chat, log in to websites, or buy or book anything.",
		);
	}
	return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** Strip T3 / page-publishing references from a per-app formatting guide when disabled. */
export function filterFormattingPrompt(text: string, flags: PromptFeatureFlags = {}): string {
	let out = text;
	if (flags.allowT3 === false) {
		out = out.replace(/ \/ `start_job`/g, "");
	}
	if (flags.allowPages === false) {
		out = out
			.replace(/ and offer the full writeup as a page\./g, " and offer to send the full writeup as a file.")
			.replace(/ Worker built page and gave `slug`\? Call `publish_page`, never guess URL first; send ONLY TL;DR of 1–2 short lines \+ live link alone on last line, never recap page\. Follow-up updates same topic\? Edit existing `slug` in place and re-run `publish_page`\./g, "")
			.replace(/ Worker built page and gave `slug`\? Call `publish_page`, share live clickable link in Telegram, never guess URL first\./g, "");
	}
	return out.trim();
}

const REMOTE_BROWSER_GUIDANCE = [
	'- You have the `agent-browser` skill installed for live headless Chromium browsing: run `read_skill` for `agent-browser`, then e.g. `agent-browser open "<url>" && agent-browser snapshot -i` whenever `web_fetch` misses JS-rendered store prices/pages, when a public government/county/assessor lookup portal needs interaction, or when capturing a visual/product screenshot to save and report back.',
	"- Always run `agent-browser close` before finishing (or `agent-browser --session \"$S\" close` if a named session was used).",
	"- Never attempt to solve CAPTCHAs or anti-bot challenges; stop and report if blocked.",
].join("\n");

/** Every bot's workers get the same page guidance, local or on a VM; the `page` skill has the detail. */
export const PAGES_GUIDANCE = [
	"## Publishing pages (`page`)",
	"- Prefer an Astro page (the `page` skill) for multi-option comparisons (3+ options with tradeoffs), multi-claim fact-checks, deep explainers, guides/itineraries, or interactive calculators/tools instead of writing/sending a `.md` file. Do NOT build a page for quick single-fact lookups, price/availability checks, yes/no checks, or short answers. Only write a `.md` file if the user explicitly asks for raw markdown or plain text.",
	'- One page per topic: run `page list` before creating a new slug. On follow-ups or when a page on the same topic already exists, edit the existing `pages/<slug>/index.mdx` in place (updating `updated: "YYYY-MM-DD"`) instead of creating a duplicate slug.',
	"- Choose the layout by what the reader needs. For lists of books, places, products or other recommendations use `page init <slug> --layout collection` and one `<Entry>` per pick. Start with the first pick. Put an optional ranking or jump table in `<Comparison>`. Keep a buying or decision table visible. Other layouts are comparison, gallery, itinerary and article. Use the same patterns on edits.",
	"- Follow the full `page` workflow: save the request you were given, word for word, as `pages/<slug>/.brief.md`, then write a concise `pages/<slug>/index.mdx` draft to the skill's `EDITORIAL.md` rules in this bot's voice (`page voice`) -> `page polish <slug>` -> `page review <slug>`, then fix every MUST FIX yourself (never inventing facts) and reread the final page against `.brief.md`: for each requested decision, the subtitle, lead, share summary, decision table, and action section give the same one action, and any sale, booking, or cutoff date is confirmed at its link with time zone and configuration -> `page build <slug>` (fix its WARN lines) -> when `agent-browser` is available, `page preview <slug> --daemon` + `agent-browser` visual check (desktop & mobile, light & dark, zero console/CSP errors; at 320px the first screen and widest table), then close the browser (`agent-browser close`, or `agent-browser --session \"$S\" close` if a named session was used) and run `page preview-stop`.",
	"- Use `page image <slug> <direct-image-url> --alt ... --credit ... --href ...` for real, useful images. Collections can use one per entry, galleries one per subject. Use 1–4 for an article. See the `page` skill for image sourcing.",
	"- Page built? Your final response is only: `Built slug: <slug>`, then `TL;DR: <headline verdict or number, under 20 words>`, then `Decision needed: <under 20 words>` only if the user must act, plus `Address: <url>` if you published it with `publish_page`. No breakdown, lists, or sources: the page holds them, and the link and TL;DR are all that gets shared.",
].join("\n");

/**
 * Adapt `worker.md` for an isolated remote SSH VM sandbox (no pclaw systemd service rules,
 * rely on Muse's native `web_search` and `web_fetch` instead of host CLI tools, add `agent-browser`
 * guidance). When `allowPages` is true, local or remote, add the shared `page` guidance.
 */
export function filterWorkerPrompt(text: string, options: { remote?: boolean; allowPages?: boolean } = {}): string {
	let out = text;
	if (options.remote === true) {
		out = out
			.replace(/^- You run inside pclaw's service,[^\n]*\n?/gm, "")
			.replace(/Use `search` for the web:/g, "Use `web_search` for the web:")
			.replace(/Open a page with `read_page`/g, "Open a page with `web_fetch`");
		if (/^- Open a page with `web_fetch`[^\n]*$/m.test(out)) {
			out = out.replace(/^(- Open a page with `web_fetch`[^\n]*)$/m, `$1\n${REMOTE_BROWSER_GUIDANCE}`);
		} else {
			out = `${out.trimEnd()}\n\n${REMOTE_BROWSER_GUIDANCE}`;
		}
	}
	if (options.allowPages === true) {
		out = `${out.trimEnd()}\n\n${PAGES_GUIDANCE}`;
	}
	return out.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Per-bot prompt resolver without mutating shared module state.
 * Resolution order:
 *   1. `voiceFile` (for `voice` only)
 *   2. `personaDir/<filename>` if present
 *   3. `profileDir/<filename>` if present
 *   4. shared `src/prompts/<filename>`
 */
export function createPromptResolver(options: PromptResolverOptions = {}): PromptResolver {
	const profileDir = options.profileDir;
	const personaDir = options.personaDir === undefined ? undefined : expandPath(options.personaDir);
	const voiceFile = options.voiceFile === undefined ? undefined : expandPath(options.voiceFile);

	function resolveFilename(filename: string): string {
		if (filename === "voice.md" && voiceFile !== undefined) return voiceFile;
		if (personaDir !== undefined) {
			const fromPersona = join(personaDir, filename);
			if (existsSync(fromPersona)) return fromPersona;
		}
		if (profileDir !== undefined) {
			const fromProfile = join(profileDir, filename);
			if (existsSync(fromProfile)) return fromProfile;
		}
		return here(filename);
	}

	const file = (name: PromptName) => resolveFilename(PROMPT_METADATA[name].filename);
	const read = (name: PromptName) => readFileSync(file(name), "utf8");
	const formattingFileFor = (name: string) => resolveFilename(`formatting/${name}`);

	return {
		profileDir,
		personaDir,
		voiceFile,
		file,
		read,
		frontPrompt(flags?: PromptFeatureFlags) {
			const voice = read("voice").trim();
			const front = filterFrontPrompt(read("front"), flags);
			return `${voice}\n\n${front}`;
		},
		formattingFile: formattingFileFor,
		readFormatting(channel: string, flags?: PromptFeatureFlags) {
			if (!/^[a-z0-9-]+$/.test(channel)) return undefined;
			const target = formattingFileFor(`${channel}.md`);
			if (!existsSync(target)) return undefined;
			return filterFormattingPrompt(readFileSync(target, "utf8"), flags);
		},
		entries() {
			const record = {} as Record<PromptName, PromptSpec>;
			for (const name of Object.keys(PROMPT_METADATA) as PromptName[]) {
				const meta = PROMPT_METADATA[name];
				record[name] = {
					get file() {
						return file(name);
					},
					name: meta.name,
					description: meta.description,
				};
			}
			return record;
		},
	};
}

/** The active model profile's folder for legacy module-level helpers. */
let profileDir: string | undefined;

export function useProfile(dir: string): void {
	profileDir = dir;
}

function defaultResolver(): PromptResolver {
	return createPromptResolver(profileDir === undefined ? {} : { profileDir });
}

/**
 * The prompts, kept in the repo so changes are versioned. Read on every use, so an edit (from the dashboard or a text
 * editor) applies to the next model request.
 */
export const prompts: Record<PromptName, PromptSpec> = {
	voice: {
		get file() {
			return defaultResolver().file("voice");
		},
		name: PROMPT_METADATA.voice.name,
		description: PROMPT_METADATA.voice.description,
	},
	front: {
		get file() {
			return defaultResolver().file("front");
		},
		name: PROMPT_METADATA.front.name,
		description: PROMPT_METADATA.front.description,
	},
	worker: {
		get file() {
			return defaultResolver().file("worker");
		},
		name: PROMPT_METADATA.worker.name,
		description: PROMPT_METADATA.worker.description,
	},
	memory: {
		get file() {
			return defaultResolver().file("memory");
		},
		name: PROMPT_METADATA.memory.name,
		description: PROMPT_METADATA.memory.description,
	},
	cleanup: {
		get file() {
			return defaultResolver().file("cleanup");
		},
		name: PROMPT_METADATA.cleanup.name,
		description: PROMPT_METADATA.cleanup.description,
	},
	compaction: {
		get file() {
			return defaultResolver().file("compaction");
		},
		name: PROMPT_METADATA.compaction.name,
		description: PROMPT_METADATA.compaction.description,
	},
	episode: {
		get file() {
			return defaultResolver().file("episode");
		},
		name: PROMPT_METADATA.episode.name,
		description: PROMPT_METADATA.episode.description,
	},
	guidance: {
		get file() {
			return defaultResolver().file("guidance");
		},
		name: PROMPT_METADATA.guidance.name,
		description: PROMPT_METADATA.guidance.description,
	},
	"worker-progress": {
		get file() {
			return defaultResolver().file("worker-progress");
		},
		name: PROMPT_METADATA["worker-progress"].name,
		description: PROMPT_METADATA["worker-progress"].description,
	},
	status: {
		get file() {
			return defaultResolver().file("status");
		},
		name: PROMPT_METADATA.status.name,
		description: PROMPT_METADATA.status.description,
	},
};

export function readPrompt(name: PromptName): string {
	return defaultResolver().read(name);
}

/** The whole system prompt's first part: the voice, then how pclaw works. */
export function frontPrompt(flags?: PromptFeatureFlags): string {
	return defaultResolver().frontPrompt(flags);
}

/** Where the per-app formatting files live: <dir>/<channel>.md. */
export const formattingDir = here("formatting");

/**
 * How to format messages for one app: src/prompts/formatting/<channel>.md. Picked by where the conversation lives, so
 * Telegram or WhatsApp get their own file when they're added.
 */
export function readFormatting(channel: string, flags?: PromptFeatureFlags): string | undefined {
	return defaultResolver().readFormatting(channel, flags);
}

/** The active profile's formatting file, else the shared one. */
export function formattingFile(name: string): string {
	return defaultResolver().formattingFile(name);
}
