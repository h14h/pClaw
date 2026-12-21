import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, defineTool, type DocumentReader, type Extension, section } from "@earendil-works/pi-durable";
import { type Config, dashboardUrl } from "../config.ts";
import { McpConnection, McpSignInNeeded, type McpTool } from "../mcp-client.ts";
import { APP_TOOL_PREFIX } from "../private-answers.ts";
import { addressOf } from "../routes.ts";
import type { CardSurface, ChangeAction } from "./change-cards.ts";
import { type MonarchEdits, monarchEdits } from "./monarch.ts";

/**
 * Apps the owner connected (config.mcpServers), such as Monarch: remote MCP servers whose tools the front model finds
 * with tool_search and calls itself.
 *
 * - Only in the owner's own DMs. Other conversations don't get the extension, and a call from one is refused.
 * - The model only gets tools the server marks read-only. Changes go through an app's own `edits`, which describe them
 *   to the owner and apply them on their tap; the model is never given a tool that changes something by itself.
 * - What they return stays in the conversation (src/private-answers.ts).
 * - Signing in happens on the dashboard (/connect/<id>), so no code or token passes through a model.
 */

/** Where the browser goes after approving. Services commonly accept only a local address from self-registered apps. */
const callback = (config: Pick<Config, "dashboardPort">) => `http://localhost:${config.dashboardPort}/callback`;

const ID = /^[a-z][a-z0-9-]{0,19}$/;
const OUTPUT = { maxBytes: 40_000, maxLines: 2_000 };

const WRITE = "mcp:write";

export type McpApp = { connection: McpConnection; about?: string; allowTools: readonly string[]; connectUrl: string; edits?: MonarchEdits };

export type McpApps = {
	/** Installed in the registry, but selected only for conversations `isOwnerDm` accepts. */
	extension(): Extension;
	isOwnerDm(address: string | undefined): boolean;
	get(id: string): McpApp | undefined;
	/** How many of the app's tools are offered, and how many it has. */
	toolCount(app: McpApp): { offered: number; total: number };
	/** Finish whichever sign-in is waiting for `state`, then load that app's tools. */
	finishSignIn(code: string, state: string): Promise<McpApp>;
	/** How this app shows a list with buttons in an owner's DM. */
	registerCards(channel: string, surface: CardSurface): () => void;
	/** The owner pressed a button on a list of changes. */
	press(address: string, list: number, action: ChangeAction): Promise<void>;
	/** Whether the current sign-in lets pclaw suggest changes. */
	canEdit(app: McpApp): boolean;
	/** Once chat apps are up: settle interrupted lists and anything a new sign-in needs. */
	start(): Promise<void>;
	/** Ask connected apps what they offer now. Quiet about failures: the last known tools stay. */
	refresh(): Promise<void>;
};

const isOffered = (app: McpApp, tool: McpTool) =>
	(tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true) || app.allowTools.includes(tool.name);

/** Provider limit is 64 characters of letters, digits, _ and -. */
const toolName = (id: string, name: string) => `${APP_TOOL_PREFIX}${id}__${name.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);

/** What the front model needs to know to suggest changes well. */
const EDITING =
	"It sends them a list with an Approve button, and nothing changes until they tap it, so never say a change is made until an <app-change> message says so. " +
	"Go by how they've filed the same merchant before, and use what you know about their life (trips, projects, people). When it's unclear, ask instead of guessing. " +
	"Don't put anything sensitive in tags or notes: others in their household can see them. Anything else there (deleting, accounts, budgets, goals) they do themselves.";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function mcpApps(options: {
	config: Config;
	dir: string;
	/** Publish the extension again after an app's tools changed. */
	onChange: (extension: Extension) => void;
	/** Leave the outcome of a list in its conversation, without running the model. */
	record(conversationId: ConversationId, content: string, data: { app: string; list: number }): Promise<void>;
	/** Schedule a weekly note to the front model in the owner's DM. False when there's no DM yet. */
	scheduleWeekly(note: string): Promise<boolean>;
	/** For tests: how long to wait between checks on an edit. */
	settleMs?: number;
}): McpApps {
	const { config } = options;
	const apps = new Map<string, McpApp>();
	const surfaces = new Map<string, CardSurface>();
	const isOwnerDm = (address: string | undefined) =>
		address !== undefined &&
		((config.discordOwnerId !== undefined && address === `discord:dm:${config.discordOwnerId}`) ||
			(config.telegramOwnerId !== undefined && address === `telegram:dm:${config.telegramOwnerId}`));
	const ownerDm = async (read: DocumentReader, id: ConversationId, context: Context) => {
		const address = await addressOf(read, id, context);
		return isOwnerDm(address) ? address : undefined;
	};
	const allowed = async (read: DocumentReader, id: ConversationId, context: Context) => (await ownerDm(read, id, context)) !== undefined;
	for (const [id, server] of Object.entries(config.mcpServers ?? {})) {
		if (!ID.test(id)) throw new Error(`config.mcpServers: "${id}" isn't a usable id. Use lowercase letters, digits, and dashes.`);
		const connection = new McpConnection({
			server: { id, name: server.name, url: server.url, ...(server.scope === undefined ? {} : { scope: server.scope }) },
			file: join(options.dir, `${id}.json`),
			redirectUri: callback(config),
			clientName: "Pinchy",
		});
		apps.set(id, {
			connection,
			...(server.edit === undefined
				? {}
				: {
						edits: monarchEdits({
							connection,
							file: join(options.dir, `${id}-changes.json`),
							surface: (address) => surfaces.get(address.split(":")[0]!),
							ownerDm,
							record: (list, text) =>
								options.record(list.conversationId, `<app-change app="${server.name}" list="${list.id}" status="${list.status}">${text}</app-change>`, { app: id, list: list.id }),
							scheduleTidyUp: options.scheduleWeekly,
							...(options.settleMs === undefined ? {} : { settleMs: options.settleMs }),
						}),
					}),
			...(server.about === undefined ? {} : { about: server.about }),
			allowTools: server.allowTools ?? [],
			connectUrl: `${dashboardUrl(config)}/connect/${id}`,
		});
	}

	const canEdit = (app: McpApp) => app.edits !== undefined && app.connection.granted(WRITE);

	const toolsOf = (id: string, app: McpApp) => {
		const seen = new Set<string>();
		return app.connection.tools
			.filter((tool) => isOffered(app, tool))
			.flatMap((tool) => {
				const name = toolName(id, tool.name);
				if (seen.has(name)) return [];
				seen.add(name);
				const { name: label } = app.connection.server;
				return [
					defineTool({
						name,
						description: `${label}: ${tool.description ?? tool.name}`,
						parameters: isObject(tool.inputSchema) ? tool.inputSchema : { type: "object", properties: {} },
						deferred: true,
						replay: "safe",
						outputLimits: OUTPUT,
						execute: async (args: unknown, api, context) => {
							const text = (value: string, isError: boolean) => ({ output: [{ type: "text" as const, text: value }], ...(isError ? { isError } : {}) });
							if (!(await allowed(api, api.conversationId, context))) return text(`${label} is only available in their own DMs.`, true);
							try {
								const result = await app.connection.call(tool.name, isObject(args) ? args : {});
								return text(result.text, result.isError);
							} catch (error) {
								if (error instanceof McpSignInNeeded) return text(`${error.message} They can connect it again at ${app.connectUrl}`, true);
								throw error;
							}
						},
					}),
				];
			});
	};

	const extension = () =>
		defineExtension({
			name: "pclaw.apps",
			sections: [
				section("connected-apps", async (input, context) => {
					if (!(await allowed(input.read, input.conversationId, context))) return undefined;
					const lines = [...apps].map(([id, app]) => {
						const { name } = app.connection.server;
						const about = app.about === undefined ? "" : ` (${app.about})`;
						const prefix = `${APP_TOOL_PREFIX}${id}__`;
						return app.connection.connected
							? `- ${name}${about}: connected. Its tools start with ${prefix}; load them with tool_search.${canEdit(app) ? ` You can also help keep it organized with ${prefix}suggest_changes. ${EDITING}` : ""}`
							: `- ${name}${about}: not connected. If they ask for something it would answer, or to connect it, give them this link: ${app.connectUrl}`;
					});
					return [
						"You can read these apps of theirs yourself. You can't change anything in them, except where it says how.",
						...lines,
						"Look there before answering; never give a figure from memory. What you read is private: don't save it with `remember`, and don't put it in a brief for an agent, unless they ask you to.",
					].join("\n");
				}),
			],
			tools: [...apps].flatMap(([id, app]) => [...toolsOf(id, app), ...(canEdit(app) ? app.edits!.tools(`${APP_TOOL_PREFIX}${id}__`) : [])]),
		});

	const [editable] = [...apps.values()].filter((app) => app.edits !== undefined);
	const load = async (app: McpApp) => {
		const before = JSON.stringify(app.connection.tools);
		await app.connection.refreshTools();
		if (JSON.stringify(app.connection.tools) !== before) options.onChange(extension());
	};

	return {
		extension,
		isOwnerDm,
		get: (id) => apps.get(id),
		canEdit,
		registerCards(channel, surface) {
			surfaces.set(channel, surface);
			return () => {
				if (surfaces.get(channel) === surface) surfaces.delete(channel);
			};
		},
		async press(address, list, action) {
			if (isOwnerDm(address) && editable !== undefined) await editable.edits!.press(address, list, action);
		},
		async start() {
			if (editable === undefined || !canEdit(editable)) return;
			await editable.edits!.recover();
			await editable.edits!.connected();
		},
		toolCount: (app) => ({ offered: app.connection.tools.filter((tool) => isOffered(app, tool)).length, total: app.connection.tools.length }),
		async finishSignIn(code, state) {
			const app = [...apps.values()].find((each) => each.connection.awaits(state));
			if (app === undefined) throw new Error("That sign-in isn't the current one, or it took longer than 15 minutes. Start it again.");
			await app.connection.finishSignIn(code, state);
			await load(app);
			if (canEdit(app)) await app.edits!.connected().catch((error: unknown) => console.error("[pclaw] couldn't schedule the tidy-up", error));
			return app;
		},
		async refresh() {
			for (const app of apps.values()) {
				if (!app.connection.connected) continue;
				await load(app).catch((error: unknown) => console.error(`[pclaw] ${app.connection.server.name}: ${error instanceof Error ? error.message : String(error)}`));
			}
		},
	};
}
