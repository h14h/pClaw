import type { spawn } from "node:child_process";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	type AgentChange,
	type Conversation,
	type ConversationId,
	createRegistry,
	type EntryId,
	type Extension,
	Harness,
	type Storage,
	type ToolRegistration,
	UserEntry,
} from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { HostCircuitBreaker } from "./circuit-breaker.ts";
import { type StatusLines, statusLines } from "./status-lines.ts";
import { type Config, isPagesEnabled, isT3Enabled, paths, resolvePagesDir } from "./config.ts";
import { episodesExtension } from "./extensions/episodes.ts";
import { filesExtension, FileSenders } from "./extensions/files.ts";
import { type AudienceResolver, checkInsExtension } from "./extensions/check-ins.ts";
import { addFollowUp, FOLLOW_UP_REQUEST, followUpsExtension, nextWeekday, type TimeZoneResolver } from "./extensions/follow-ups.ts";
import { googleExtension } from "./extensions/google.ts";
import { protonExtension } from "./extensions/proton.ts";
import { memoryExtension } from "./extensions/memory.ts";
import { pagesExtension } from "./extensions/pages.ts";
import { quickSearchExtension } from "./extensions/quick-search.ts";
import { askOfRequest, reactionsExtension } from "./extensions/reactions.ts";
import { recallExtension } from "./extensions/recall.ts";
import { type Notes, notesExtension, type NotesResolver } from "./extensions/notes.ts";
import { crossClientHint, formattingExtension, soulExtension } from "./extensions/soul.ts";
import { createJobs, type GuideInput, JobStore, type Jobs, t3Backend } from "./extensions/jobs.ts";
import { type McpApps, mcpApps } from "./extensions/mcp.ts";
import { t3Extension } from "./extensions/t3.ts";
import { GoogleWorkspaceClient } from "./google.ts";
import { Outreach, OutreachSettings } from "./outreach.ts";
import { ProtonMail } from "./proton.ts";
import {
	type Decisions,
	decisionClient,
	followUpGuidance,
	followUpQuestions,
	messageGuidance,
	messageQuestions,
} from "./decisions.ts";
import { applyProfile, loadProfile } from "./profiles.ts";
import { createPromptResolver, type PromptResolver } from "./prompts.ts";
import { addressOf, ConversationInfo, isOwnerDm, Routes } from "./routes.ts";
import { SandboxManager } from "./sandbox.ts";
import { SearchIndex } from "./search-index.ts";
import { t3ModelSelection } from "./t3-client.ts";
import { stamp } from "./time.ts";
import type { WorkerItem } from "./dashboard/types.ts";
import { workerItems } from "./dashboard/views.ts";
import { prepareWorkspace, type WorkerOptions, workerOptions, Workers, workersExtension } from "./extensions/workers.ts";
import { isGroupAddress, UserRegistry } from "./users.ts";
import { combineGuidance, readForWorkers } from "./worker-intent.ts";
import { ProgressSurfaces } from "./worker-progress.ts";

export type Agent = {
	harness: Harness;
	/** Real work in T3 threads, and the hints that guide it. */
	jobs: Jobs;
	/** Apps the owner connects (config.mcpServers). Absent without any, and in multi-user mode. */
	apps?: McpApps;
	/** Owner's Google Workspace client (config.googleWorkspace). Absent when unconfigured or in multi-user mode. */
	google?: GoogleWorkspaceClient;
	/** Owner's Proton mailbox (config.protonMail). Absent when unconfigured or in multi-user mode. */
	proton?: ProtonMail;
	/** Whether T3 / Jobs are enabled for this agent. */
	t3Enabled: boolean;
	/** Canonical multi-user registry (`users.enabled === false` in single-owner mode). */
	users: UserRegistry;
	/** Per-user worker sandbox & session-dir resolver. */
	sandboxes: SandboxManager;
	/** Per-channel outbound file sender hooks (`send_file`). */
	fileSenders: FileSenders;
	/** Per-channel live worker progress surfaces (e.g. Telegram ephemeral DM bubbles). */
	progressSurfaces: ProgressSurfaces;
	/** Read live transcript items for a worker session across all sandbox session dirs. */
	workerItems(sessionId: string): WorkerItem[];
	/** Per-agent prompt resolver (supports `voiceFile` / `personaDir` without global mutation). */
	prompts: PromptResolver;
	/** Shared host circuit breaker across primary LAN/tailnet services (d1 decisions and Parakeet speech). */
	breaker: HostCircuitBreaker;
	/** Status lines in the bot's voice for model failures (`statusUrl`), for delivery. */
	statusLines: StatusLines;
	/** Unified SQLite episode store + FTS5 recall index (`pclaw-index.sqlite`). */
	searchIndex: SearchIndex;
	/** Flush unreviewed conversation entries into `notes.md` immediately (used before `pi.reset`). */
	flushMemory(conversationId: ConversationId, context: Context): Promise<{ added: string[]; removed: string[] }>;
	/** Static 1-line `<cross-client>` tail hint for inbound user messages on a channel switch, or undefined. */
	crossClientHint(conversationId: ConversationId, context: Context): Promise<string | undefined>;
	/** Static per-channel `AgentChange` (tool/extension scoping) applied at conversation creation / load. */
	channelAgentChange(address: string): AgentChange;
	/** The conversation for `address`, created on first use. */
	conversationFor(address: string, context: Context): Promise<Conversation>;
	/** Addresses that have a conversation, for reattaching delivery after a restart. */
	addresses(context: Context): Promise<Record<string, ConversationId>>;
	/**
	 * A new conversation for `address` that starts as a copy of `parent` up to `at` and continues on its own: a Discord
	 * thread off a channel, for instance. Returns the existing one if `address` already has a conversation.
	 */
	forkFor(address: string, parent: Conversation, at: EntryId, info: { label: string }, context: Context): Promise<Conversation>;
	/** Record how a conversation is labelled in the dashboard. */
	describe(id: ConversationId, info: { label: string; parent?: ConversationId }, context: Context): Promise<void>;
	/** Switch every conversation to another front model, from the next request on. */
	setModel(choice: { provider: string; model: string; thinkingLevel: ModelThinkingLevel }, context: Context): Promise<void>;
	/**
	 * The person's message a user entry stands for ("telegram:<id>", "discord:<id>"): their own message, or, for a
	 * worker's report, the message that asked for the job. Read from durable submission records, so it doesn't depend
	 * on the run still being live. Undefined for follow-ups, job updates, reactions, and the like.
	 */
	askOf(conversationId: ConversationId, userEntry: EntryId, context: Context): Promise<string | undefined>;
	/** Log how a follow-up ended (`deliver`'s `onFollowUp`). */
	followUpEnded(conversationId: ConversationId, userEntry: EntryId, text: string | undefined, context: Context): Promise<void>;
	/** The asks of the conversation's workers that are working now, "" for one with no ask on record. */
	activeWorkerAsks(conversationId: ConversationId, context: Context): Promise<string[]>;
};

function disabledJobs(
	decisions: Decisions,
	store: JobStore,
	harness: { current?: Harness },
	context: Context,
	prompts?: PromptResolver,
): Jobs {
	const emptyExtension = { name: "pclaw.jobs.disabled" } as Jobs["extension"];
	const noopBackend = {} as Jobs["backend"];
	async function activeWorkerNames(): Promise<string[]> {
		const h = harness.current;
		if (h === undefined) return [];
		const routes = (await h.snapshot(Routes, context))?.conversations ?? {};
		const names: string[] = [];
		for (const id of Object.values(routes)) {
			const doc = await h.snapshot(Workers, id, context);
			for (const [name, worker] of Object.entries(doc?.workers ?? {})) {
				if (worker.status === "working") names.push(name);
			}
		}
		return names;
	}
	async function guideMessage(input: GuideInput): Promise<string | undefined> {
		if (input.text.trim() === "") return undefined;
		const [message, worker] = await Promise.all([
			guideOwnerMessage(input),
			readForWorkers({
				harness: harness.current,
				decisions,
				conversationId: input.conversationId,
				id: input.id,
				text: input.text,
				...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
				...(prompts === undefined ? {} : { prompts }),
				context,
			}).catch((error: unknown) => {
				console.error("[pclaw] in-worker read failed", error);
				return undefined;
			}),
		]);
		return combineGuidance(message, worker);
	}
	async function guideOwnerMessage(input: GuideInput): Promise<string | undefined> {
		if (input.text.trim() === "") return undefined;
		decisions.record({
			type: "message",
			id: `message:${input.id}`,
			modality: input.voice === true ? "voice" : "text",
			words: input.text.trim().split(/\s+/).length,
			channel: input.discordThreadId ?? input.channel,
		});
		if (!decisions.configured) return undefined;
		const active = await activeWorkerNames();
		const decided = await decisions.ask({
			id: `message:${input.id}`,
			site: "message",
			timeoutMs: 1_500,
			state: {
				channel: input.channel,
				message: input.text.slice(-4_000),
				active_jobs: active.slice(0, 10),
			},
			questions: messageQuestions(false),
		});
		if (decided === undefined) return undefined;
		const guidance = messageGuidance(
			decided.answers,
			{
				allowT3: false,
				liveJobs: active.length > 0,
				...(input.voice === true ? { voice: true } : {}),
			},
			prompts,
		);
		const shown = decided.arm === "guided" ? guidance : undefined;
		if (guidance !== undefined) {
			decisions.record({
				type: "guidance",
				id: decided.id,
				site: "message",
				arm: decided.arm,
				guidance,
				shown: shown !== undefined,
			});
		}
		return shown;
	}
	return {
		extension: emptyExtension,
		store,
		surface: {},
		decisions,
		guideMessage,
		delivery: () => undefined,
		stop: async () => undefined,
		startKeeper: () => ({ stop() {}, tick: async () => undefined }),
		openSession: async () => undefined,
		workerReporting: async () => undefined,
		activeJobsFor: async () => [],
		backend: noopBackend,
	};
}

export async function openAgent(
	storage: Storage,
	options: {
		config: Config;
		models: Models;
		notes: Notes;
		workers?: WorkerOptions;
		/** Stand-ins for tests. */
		jobBackend?: Jobs["backend"];
		decisions?: Decisions;
		jobStore?: JobStore;
		workerItems?: (sessionId: string) => WorkerItem[];
		/** Override home directory for per-user storage in tests. */
		homeDir?: string;
		/** Stand-in Google Workspace client for tests. */
		google?: GoogleWorkspaceClient;
		/** Stand-in Proton mailbox for tests. */
		proton?: ProtonMail;
		users?: UserRegistry;
		sandboxes?: SandboxManager;
		sshCommand?: string;
		spawnFn?: typeof spawn;
		/** How long a conversation stays quiet before the memory pass reads it. */
		memoryQuietMs?: number;
		/** Override SQLite index path or pass a pre-opened SearchIndex (for tests). */
		searchIndex?: SearchIndex;
		indexDbPath?: string;
		/** Optional opt-in per-channel extensions loaded statically per route channel (e.g. `{ matrix: [matrixExt] }`). */
		channelExtensions?: Record<string, Extension[]>;
		/** Shared per-host circuit breaker for primary LAN/tailnet services. */
		breaker?: HostCircuitBreaker;
		now?: () => number;
		/** First backoff before retrying a failed model request (default the harness's 2s); tests shorten it. */
		retryDelayMs?: number;
		/** How long to wait between checks on an app edit; tests shorten it. */
		appSettleMs?: number;
		/** Writes status lines for failed model requests; tests pass one with a fake server. */
		statusLines?: StatusLines;
	},
	context: Context,
): Promise<Agent> {
	const { config, models, notes } = options;
	const breaker = options.breaker ?? new HostCircuitBreaker(options.now === undefined ? undefined : { now: options.now });
	const profile = loadProfile(config.profile);
	const promptResolver = createPromptResolver({
		profileDir: profile.dir,
		...(config.personaDir === undefined ? {} : { personaDir: config.personaDir }),
		...(config.voiceFile === undefined ? {} : { voiceFile: config.voiceFile }),
	});
	const statusWriter = options.statusLines ?? statusLines({
		...(config.provider === "faux" || config.statusUrl === undefined ? {} : { url: config.statusUrl }),
		...(config.statusModel === undefined ? {} : { model: config.statusModel }),
		voice: () => promptResolver.read("voice"),
		examples: () => promptResolver.read("status"),
		breaker,
	});
	const t3Enabled = isT3Enabled(config);
	const users = options.users ?? new UserRegistry(config.users, options.homeDir);
	const indexDbPath =
		options.indexDbPath ??
		(options.homeDir !== undefined
			? join(options.homeDir, "pclaw-index.sqlite")
			: config.provider === "faux"
				? ":memory:"
				: paths.indexDb);
	const searchIndex = options.searchIndex ?? new SearchIndex(indexDbPath);
	const hasRemotePagesUsers =
		users.enabled &&
		isPagesEnabled(config, "ssh") &&
		users.all().some((user) => (user.sandbox?.type ?? "local") === "ssh" && Boolean(user.pagesCode?.trim()));
	const allowPages =
		(isPagesEnabled(config, "local") &&
			(!users.enabled || users.all().some((user) => (user.sandbox?.type ?? "local") !== "ssh"))) ||
		hasRemotePagesUsers;

	const google =
		users.enabled
			? undefined
			: (options.google ??
				(config.googleWorkspace === undefined
					? undefined
					: new GoogleWorkspaceClient({
							clientId: config.googleWorkspace.clientId,
							clientSecret: config.googleWorkspace.clientSecret,
							redirectUri: config.googleWorkspace.redirectUri ?? `http://localhost:${config.dashboardPort}/google/callback`,
							file: options.homeDir === undefined ? paths.googleAuth : join(options.homeDir, "google.json"),
							...(config.googleWorkspace.loginHint === undefined ? {} : { loginHint: config.googleWorkspace.loginHint }),
							...(config.googleWorkspace.scopes === undefined ? {} : { scopes: config.googleWorkspace.scopes }),
						})));
	const googleExt = google === undefined ? undefined : googleExtension({ config, client: google });

	const inboxDir = options.homeDir === undefined ? paths.inbox : join(options.homeDir, "inbox");
	const proton =
		users.enabled
			? undefined
			: (options.proton ??
				(config.protonMail === undefined
					? undefined
					: new ProtonMail({ ...config.protonMail, file: options.homeDir === undefined ? paths.protonAuth : join(options.homeDir, "proton.json") })));
	const protonExt = proton === undefined ? undefined : protonExtension({ config, mail: proton, inboxDir });

	const workers = options.workers ?? workerOptions(config, paths, promptResolver);
	if (users.enabled) workers.models = models;
	if (google !== undefined) {
		workers.google = google;
		workers.googleConnectUrl = googleExt?.connectUrl;
	}
	prepareWorkspace(workers);
	const sandboxes =
		options.sandboxes ??
		new SandboxManager({
			config,
			users,
			defaultWorkDir: workers.cwd,
			defaultInboxDir: inboxDir,
			defaultSessionDir: workers.sessionDir,
			...(options.sshCommand === undefined ? {} : { sshCommand: options.sshCommand }),
			...(options.spawnFn === undefined ? {} : { spawnFn: options.spawnFn }),
		});
	const fileSenders = new FileSenders();
	const progressSurfaces = new ProgressSurfaces();
	const findWorkerItems =
		options.workerItems ??
		((sessionId: string) => {
			for (const dir of sandboxes.allSessionDirs()) {
				const items = workerItems(dir, sessionId);
				if (items.length > 0) return items;
			}
			return [];
		});

	const notesResolver: NotesResolver = users.enabled
		? async (read, conversationId, ctx) => {
				const addr = await addressOf(read, conversationId, ctx);
				const user = users.resolveAddress(addr);
				return user === undefined ? undefined : users.notesFor(user.id);
			}
		: async () => notes;

	const timeZoneResolver: TimeZoneResolver = users.enabled
		? async (read, conversationId, ctx) => {
				const addr = await addressOf(read, conversationId, ctx);
				return users.resolveAddress(addr)?.timeZone ?? config.timeZone;
			}
		: async () => config.timeZone;

	const registry = createRegistry();
	const defaultExtensions: Extension[] = [];
	const toolsByName = new Map<string, ToolRegistration>();
	let hasDeferredTools = false;
	const registerDefault = (extension: Extension) => {
		registry.install(extension);
		defaultExtensions.push(extension);
		for (const tool of extension.tools ?? []) toolsByName.set(tool.name, tool);
	};
	const install = (extension: Parameters<typeof applyProfile>[0]) => {
		const applied = applyProfile(extension, profile);
		if (applied.tools?.some((tool) => tool.deferred === true)) hasDeferredTools = true;
		registerDefault(applied);
	};

	const current: { current?: Harness } = {};
	const sessions: { current?: Jobs } = {};

	const promptFlags = { allowT3: t3Enabled, allowPages };
	const resolvePromptFlags = async (
		read: Parameters<typeof addressOf>[0],
		conversationId: ConversationId,
		ctx: Context,
	) => {
		const addr = await addressOf(read, conversationId, ctx);
		const resolved = sandboxes.forAddress(addr);
		const allowGoogle = google !== undefined && google.connected && googleExt?.isOwnerDm(addr) === true;
		return { allowT3: t3Enabled, allowPages: resolved.allowPages, ...(allowGoogle ? { allowGoogle: true } : {}) };
	};
	registerDefault(
		soulExtension({
			timeZone: config.timeZone,
			prompts: promptResolver,
			flags: promptFlags,
			resolveFlags: resolvePromptFlags,
			users,
			harness: current,
			...(options.now === undefined ? {} : { now: options.now }),
		}),
	);
	// Place static per-channel formatting right after front/voice and BEFORE per-user notes & per-session
	// episodes so all users on the same channel share a single large immutable prefix for Gemini implicit caching.
	registerDefault(
		formattingExtension({ prompts: promptResolver, flags: promptFlags, resolveFlags: resolvePromptFlags }),
	);
	install(notesExtension(notesResolver));
	if (config.sessionReset?.enabled === true) {
		registerDefault(
			episodesExtension({
				index: searchIndex,
				config,
				users,
				...(options.now === undefined ? {} : { now: options.now }),
			}),
		);
	}
	// faux is the test provider: its scripted replies belong to the conversation, so it never stands in for d1.
	const fallback =
		config.decisionFallback === false || config.provider === "faux"
			? undefined
			: { models, provider: config.provider, model: config.decisionFallbackModel ?? config.model };
	const decisionModel = config.provider === "faux" || options.decisions ? undefined : config.decisionModel;
	const apiKey = decisionModel ? (await models.getAuth("google"))?.auth.apiKey : undefined;
	if (decisionModel && !apiKey) throw new Error("Gemini Decisions needs Google API credentials.");
	const decisions =
		options.decisions ??
		decisionClient({
			...(decisionModel && apiKey ? { gemini: { model: decisionModel, apiKey } } : { url: config.decisionUrl }),
			logFile: paths.decisions,
			holdout: config.decisionHoldout,
			prompts: promptResolver,
			breaker,
			...(fallback === undefined ? {} : { fallback }),
		});
	const outreach = new Outreach({
		file: options.homeDir === undefined ? paths.outreach : join(options.homeDir, "outreach.jsonl"),
		config: config.outreach,
		now: options.now,
		// Friends who only ever asked for things shouldn't start getting messages they didn't.
		defaultLevel: users.enabled ? "offers" : "check-ins",
	});
	const ownerOutreach = new OutreachSettings(options.homeDir === undefined ? paths.outreachSettings : join(options.homeDir, "outreach.json"));
	const audienceOf: AudienceResolver = async (read, conversationId, ctx) => {
		const addr = await addressOf(read, conversationId, ctx);
		if (!users.enabled) {
			// A server channel is the owner's own space, since pclaw only answers them there. A Telegram group has other people.
			return addr?.startsWith("telegram:group:") === true ? { group: true } : { settings: ownerOutreach, group: false };
		}
		const user = users.resolveAddress(addr);
		return user === undefined || (addr !== undefined && isGroupAddress(addr)) ? { group: true } : { settings: new OutreachSettings(users.pathsFor(user.id).outreachSettings), group: false };
	};
	install(checkInsExtension(outreach, audienceOf));
	const followUps = followUpsExtension(timeZoneResolver, options.now, async (id, note, tz) => {
		const decided = await decisions.ask({
			id,
			site: "follow-up",
			state: { follow_up: note.slice(0, 2_000), local_time: stamp(Date.now(), tz ?? config.timeZone) },
			questions: followUpQuestions,
		});
		if (decided === undefined) return undefined;
		const guidance = followUpGuidance(decided.answers, promptResolver);
		if (guidance !== undefined) decisions.record({ type: "guidance", id, site: "follow-up", arm: decided.arm, guidance, shown: decided.arm === "guided" });
		return decided.arm === "guided" ? guidance : undefined;
	}, {
		refusal: async (read, conversationId, ctx) => {
			const { settings, group } = await audienceOf(read, conversationId, ctx);
			const level = outreach.levelFor(settings?.read(), group);
			if (level === "check-ins") return undefined;
			return `Not scheduled: they don't get check-ins you come up with yourself. ${level === "offers" ? "You can offer it in your reply, and schedule it if they say yes." : "Let it go, and don't offer it."} If they did ask for this, call it again with asked: true.`;
		},
		due: async (item, read, conversationId, ctx) => {
			const { settings, group } = await audienceOf(read, conversationId, ctx);
			const personal = settings?.read() ?? {};
			const verdict = outreach.due({ ...item, conversation: String(conversationId), personal, group });
			return { ...(verdict === "drop" ? { drop: true } : verdict === undefined ? {} : { until: verdict }), ...(personal.muted === undefined ? {} : { avoid: personal.muted }) };
		},
	});
	install(followUps.extension);
	install(
		workersExtension(workers, current, {
			log: decisions.record,
			workerItems: findWorkerItems,
			...(t3Enabled
				? {
						session: async (worker, ctx) => sessions.current?.openSession(worker, ctx),
						activeJobs: async (conversationId, ctx) => (await sessions.current?.activeJobsFor(conversationId, ctx)) ?? [],
					}
				: {}),
			reporting: async (worker, ctx) => {
				if (t3Enabled) await sessions.current?.workerReporting(worker, ctx);
				if (current.current !== undefined) {
					const addr = await addressOf(current.current, worker.conversationId, ctx);
					const channel = addr?.split(":")[0];
					const surface = channel === undefined ? undefined : progressSurfaces.get(channel);
					if (addr !== undefined && surface?.finish !== undefined) {
						await surface.finish({
							address: addr,
							workerName: worker.name,
							sessionId: worker.sessionId,
							ok: worker.ok,
						});
					}
				}
			},
			resolveSandbox: async (read, conversationId, ctx) => {
				const addr = await addressOf(read, conversationId, ctx);
				const resolved = sandboxes.forAddress(addr);
				const allowGoogle = google !== undefined && googleExt?.isOwnerDm(addr) === true;
				return { sandbox: resolved.sandbox, sessionDir: resolved.sessionDir, ...(allowGoogle ? { allowGoogle: true } : {}) };
			},
		}),
	);
	install(
		filesExtension({
			fileSenders,
			harness: current,
			resolveSandbox: async (read, conversationId, ctx) => {
				const addr = await addressOf(read, conversationId, ctx);
				const resolved = sandboxes.forAddress(addr);
				return { address: addr, sandbox: resolved.sandbox };
			},
		}),
	);
	if (hasRemotePagesUsers) {
		const pagesDir = resolvePagesDir(config, options.homeDir);
		install(
			pagesExtension({
				config,
				pagesDir,
				resolveSandbox: async (read, conversationId, ctx) => {
					const addr = await addressOf(read, conversationId, ctx);
					const resolved = sandboxes.forAddress(addr);
					return {
						address: addr,
						user: resolved.user,
						sandbox: resolved.sandbox,
						allowPages: resolved.allowPages,
					};
				},
			}),
		);
	}
	const memory = memoryExtension({
		notes: notesResolver,
		models,
		config,
		quietMs: options.memoryQuietMs ?? config.memoryQuietMinutes * 60_000,
		prompts: promptResolver,
		...(options.now === undefined ? {} : { now: options.now }),
	});
	registerDefault(memory.extension);
	install(
		recallExtension(current, config.timeZone, {
			users,
			index: searchIndex,
			...(options.now === undefined ? {} : { now: options.now }),
		}),
	);
	install(reactionsExtension(current));
	install(quickSearchExtension(current));

	let jobs: Jobs;
	if (t3Enabled) {
		jobs = createJobs({
			store: options.jobStore ?? new JobStore(paths.jobs),
			backend: options.jobBackend ?? t3Backend(config.t3Url, paths.t3Auth),
			decisions,
			models,
			config,
			harness: current,
			prompts: promptResolver,
			workerItems: findWorkerItems,
		});
		sessions.current = jobs;
		install(jobs.extension);
		install(
			t3Extension({
				t3Url: config.t3Url,
				storeFile: paths.t3Auth,
				redirectUri: config.t3RedirectUri ?? `http://127.0.0.1:${config.dashboardPort}/t3/callback`,
				allowSend: config.t3AllowSend,
				pollMs: Math.max(15, config.t3PollSeconds) * 1000,
				timeZone: config.timeZone,
				defaultModelSelection: t3ModelSelection(config.jobModel),
			}),
		);
	} else {
		jobs = disabledJobs(
			decisions,
			options.jobStore ?? new JobStore(options.homeDir === undefined ? paths.jobs : join(options.homeDir, "jobs.json")),
			current,
			context,
			promptResolver,
		);
	}

	/** A weekly note to the front model, Sundays at 5pm, in whichever of the owner's DMs they used last. */
	async function scheduleWeekly(note: string): Promise<boolean> {
		const h = current.current;
		if (h === undefined) return false;
		let latest: { conversation: Conversation; at: number } | undefined;
		for (const [address, id] of Object.entries((await h.snapshot(Routes, context))?.conversations ?? {})) {
			if (apps?.isOwnerDm(address) !== true) continue;
			const conversation = await h.conversation(id, context);
			if (conversation === undefined) continue;
			const { items } = await conversation.entries({}, 50, undefined, context);
			const message = items.find((entry) => UserEntry.is(entry))?.model?.[0];
			const at = message !== undefined && "timestamp" in message ? Number(message.timestamp) : 0;
			if (latest === undefined || at > latest.at) latest = { conversation, at };
		}
		if (latest === undefined) return false;
		const { conversation } = latest;
		const dueAt = nextWeekday(options.now?.() ?? Date.now(), 0, 17, config.timeZone);
		await conversation.commit((tx) => addFollowUp(tx, followUps.task, conversation.id, { note, dueAt, repeat: "weekly", asked: true }), context);
		return true;
	}

	// Registered but not a default: channelAgentChange selects it for the owner's DMs only.
	const apps =
		users.enabled || Object.keys(config.mcpServers ?? {}).length === 0
			? undefined
			: mcpApps({
					config,
					dir: options.homeDir === undefined ? paths.mcp : join(options.homeDir, "mcp"),
					onChange: (extension) => registry.install(extension),
					record: async (conversationId, content, data) => {
						const conversation = await current.current?.conversation(conversationId, context);
						await conversation?.submit({ type: "write", entry: { kind: "pclaw.app-change", data, model: [{ role: "user", content, timestamp: Date.now() }] } }, context);
					},
					scheduleWeekly,
					...(options.appSettleMs === undefined ? {} : { settleMs: options.appSettleMs }),
				});
	const appsExtension = apps?.extension();
	if (appsExtension !== undefined) registry.install(appsExtension);
	if (googleExt !== undefined) registry.install(googleExt.extension);
	if (protonExt !== undefined) registry.install(protonExt);

	if (hasDeferredTools || apps !== undefined || googleExt !== undefined || protonExt !== undefined) registerDefault(createToolSearchExtension());

	// Opt-in per-channel extensions (e.g. future `matrix` client tools) live in the registry but are only attached
	// to matching channel conversations via `channelAgentChange(address)`.
	const channelExtMap = new Map<string, Extension[]>();
	if (options.channelExtensions !== undefined) {
		for (const [channel, exts] of Object.entries(options.channelExtensions)) {
			const installed: Extension[] = [];
			for (const ext of exts) {
				const applied = applyProfile(ext, profile);
				registry.install(applied);
				installed.push(applied);
			}
			if (installed.length > 0) channelExtMap.set(channel, installed);
		}
	}

	// Opt-in per-channel extensions stay registered above; formatting is registered right after soulExtension
	// so static channel rules precede per-user notes and episodes for cross-user prompt caching.

	/** Discord-only tools excluded statically from non-Discord conversations (e.g. Telegram DMs). */
	const DISCORD_ONLY_TOOLS = ["ping_owner"];

	function channelAgentChange(address: string): AgentChange {
		const channel = address.split(":")[0];
		const removedTools: ToolRegistration[] = [];
		if (channel !== "discord") {
			for (const name of DISCORD_ONLY_TOOLS) {
				const tool = toolsByName.get(name);
				if (tool !== undefined) removedTools.push(tool);
			}
		}
		const pageTools = ["publish_page", "page_links"].flatMap((name) => toolsByName.get(name) ?? []);
		if (pageTools.length > 0) {
			const resolved = sandboxes.forAddress(address);
			const canPublishRemotePage = Boolean(
				resolved.allowPages && resolved.user?.pagesCode?.trim() && resolved.sandbox.syncPages !== undefined,
			);
			if (!canPublishRemotePage) removedTools.push(...pageTools);
		}
		const addedExtensions = [
			...((channel === undefined ? undefined : channelExtMap.get(channel)) ?? []),
			...(appsExtension !== undefined && apps?.isOwnerDm(address) === true ? [appsExtension] : []),
			...(googleExt !== undefined && googleExt.isOwnerDm(address) === true ? [googleExt.extension] : []),
			...(protonExt !== undefined && isOwnerDm(config, address) ? [protonExt] : []),
		];
		return {
			...(removedTools.length > 0 ? { tools: { remove: removedTools } } : {}),
			...(addedExtensions.length > 0 ? { extensions: { add: addedExtensions } } : {}),
		};
	}

	let agent = { model: { provider: config.provider, modelId: config.model }, thinkingLevel: config.thinkingLevel };
	const harness = await Harness.open(
		storage,
		{
			models,
			registry,
			settings: {
				...(channelExtMap.size > 0 || apps !== undefined || googleExt !== undefined || protonExt !== undefined ? { extensions: defaultExtensions } : {}),
				retry: { maxRetries: 3, ...(options.retryDelayMs === undefined ? {} : { baseDelayMs: options.retryDelayMs }) },
				toolExecution: "parallel",
				compaction: { keepRecentTokens: config.keepRecentTokens },
			},
			onReport: (error) => console.error("[pclaw]", error),
			...(options.now === undefined ? {} : { now: options.now }),
		},
		context,
	);

	const configured = new Set<ConversationId>();

	current.current = harness;

	async function conversationFor(address: string, context: Context): Promise<Conversation> {
		const known = (await harness.snapshot(Routes, context))?.conversations[address];
		const existing = known === undefined ? undefined : await harness.conversation(known, context);
		const channelChange = channelAgentChange(address);
		if (existing !== undefined) {
			// Pick up model and static channel-scoping changes from config once per process.
			if (!configured.has(existing.id)) {
				await existing.configure({ ...agent, ...channelChange }, context);
				await memory.ensureKeeper(harness, existing.id, context);
				configured.add(existing.id);
			}
			return existing;
		}
		const created = await harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: { ...agent, ...channelChange } },
			context,
		);
		await created.commit(async (tx) => {
			(await tx.doc(Routes)).conversations[address] = created.id;
		}, context);
		await memory.ensureKeeper(harness, created.id, context);
		configured.add(created.id);
		return created;
	}

	async function addresses(context: Context) {
		return (await harness.snapshot(Routes, context))?.conversations ?? {};
	}

	async function forkFor(address: string, parent: Conversation, at: EntryId, info: { label: string }, context: Context) {
		const known = (await harness.snapshot(Routes, context))?.conversations[address];
		const existing = known === undefined ? undefined : await harness.conversation(known, context);
		if (existing !== undefined) return existing;
		const channelChange = channelAgentChange(address);
		const fork = await parent.fork(
			at,
			{ ownership: { kind: "ownerless" }, agent: { ...agent, ...channelChange } },
			context,
		);
		await fork.commit(async (tx) => {
			(await tx.doc(Routes)).conversations[address] = fork.id;
			(await tx.doc(ConversationInfo)).conversations[String(fork.id)] = { label: info.label, parent: parent.id, forkedAt: at };
		}, context);
		await memory.ensureKeeper(harness, fork.id, context);
		configured.add(fork.id);
		return fork;
	}

	async function describe(id: ConversationId, info: { label: string; parent?: ConversationId }, context: Context) {
		const currentInfo = (await harness.snapshot(ConversationInfo, context))?.conversations[String(id)];
		if (currentInfo?.label === info.label && currentInfo.parent === info.parent) return;
		const conversation = await harness.conversation(id, context);
		await conversation?.commit(async (tx) => {
			const doc = await tx.doc(ConversationInfo);
			// Keep the fork point; only the label and parent come from the channel.
			const forkedAt = doc.conversations[String(id)]?.forkedAt;
			doc.conversations[String(id)] = {
				label: info.label,
				...(info.parent === undefined ? {} : { parent: info.parent }),
				...(forkedAt === undefined ? {} : { forkedAt }),
			};
		}, context);
	}

	async function setModel(choice: { provider: string; model: string; thinkingLevel: ModelThinkingLevel }, context: Context) {
		agent = { model: { provider: choice.provider, modelId: choice.model }, thinkingLevel: choice.thinkingLevel };
		for (const id of Object.values(await addresses(context))) {
			await (await harness.conversation(id, context))?.configure(agent, context);
			configured.add(id);
		}
	}

	/** User entry -> the request that put it there, by conversation. A placed submission never changes its entry, so results are kept. */
	const requests = new Map<string, string | null>();
	const ASK_SCAN_LIMIT = 500;
	async function requestOf(conversationId: ConversationId, userEntry: EntryId, context: Context): Promise<string | undefined> {
		const key = `${conversationId}:${userEntry}`;
		const known = requests.get(key);
		if (known !== undefined) return known ?? undefined;
		let requestId: string | undefined;
		let found = false;
		let scanned = 0;
		let cursor: Parameters<Storage["scanSubmissions"]>[2];
		do {
			const page = await storage.scanSubmissions({ conversationId, order: "descending" }, 100, cursor, context);
			const match = page.items.find((record) => record.entry === userEntry);
			if (match !== undefined) {
				found = true;
				requestId = match.requestId;
			}
			scanned += page.items.length;
			cursor = page.next;
		} while (!found && cursor !== undefined && scanned < ASK_SCAN_LIMIT);
		// Not found yet could mean an entry from another conversation (a fork's parent): don't remember a miss.
		if (!found) return undefined;
		if (requests.size >= 2_000) requests.delete(requests.keys().next().value!);
		requests.set(key, requestId ?? null);
		return requestId;
	}

	const asks = new Map<string, string | null>();
	async function askOf(conversationId: ConversationId, userEntry: EntryId, context: Context): Promise<string | undefined> {
		const key = `${conversationId}:${userEntry}`;
		const known = asks.get(key);
		if (known !== undefined) return known ?? undefined;
		const requestId = await requestOf(conversationId, userEntry, context);
		// Unknown isn't the same as not asked, so it isn't kept.
		if (requestId === undefined && !requests.has(key)) return undefined;
		const ask = requestId === undefined ? undefined : await askOfRequest(harness, conversationId, requestId, context);
		if (asks.size >= 2_000) asks.delete(asks.keys().next().value!);
		asks.set(key, ask ?? null);
		return ask;
	}

	/** A follow-up's reply went out, or it ended in silence. */
	async function followUpEnded(conversationId: ConversationId, userEntry: EntryId, text: string | undefined, context: Context): Promise<void> {
		const id = await requestOf(conversationId, userEntry, context);
		if (id?.startsWith(FOLLOW_UP_REQUEST) === true) outreach.outcome({ id, conversation: String(conversationId) }, text);
	}

	async function activeWorkerAsks(conversationId: ConversationId, context: Context): Promise<string[]> {
		const doc = await harness.snapshot(Workers, conversationId, context);
		return Object.values(doc?.workers ?? {}).flatMap((worker) => (worker.status === "working" ? [worker.ask ?? ""] : []));
	}

	harness.resume();
	void apps?.refresh();
	return {
		harness,
		jobs,
		...(apps === undefined ? {} : { apps }),
		...(google === undefined ? {} : { google }),
		...(proton === undefined ? {} : { proton }),
		t3Enabled,
		users,
		sandboxes,
		fileSenders,
		progressSurfaces,
		workerItems: findWorkerItems,
		prompts: promptResolver,
		breaker,
		statusLines: statusWriter,
		searchIndex,
		flushMemory: (conversationId, ctx) => memory.flushMemory(harness, conversationId, ctx),
		crossClientHint: (conversationId, ctx) =>
			crossClientHint(
				{ harness, users, ...(options.now === undefined ? {} : { now: options.now }) },
				conversationId,
				ctx,
			),
		channelAgentChange,
		conversationFor,
		addresses,
		forkFor,
		describe,
		setModel,
		askOf,
		followUpEnded,
		activeWorkerAsks,
	};
}
