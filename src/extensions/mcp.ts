import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, defineTool, type DocumentReader, type Extension, section } from "@earendil-works/pi-durable";
import { type Config, dashboardUrl } from "../config.ts";
import { McpConnection, McpSignInNeeded, type McpTool } from "../mcp-client.ts";
import { APP_TOOL_PREFIX } from "../private-answers.ts";
import { addressOf } from "../routes.ts";

/**
 * Apps the owner connected (config.mcpServers), such as Monarch: remote MCP servers whose tools the front model finds
 * with tool_search and calls itself.
 *
 * - Only in the owner's own DMs. Other conversations don't get the extension, and a call from one is refused.
 * - Only tools the server marks read-only. pclaw has no enforced approval step, so nothing here may change anything.
 * - What they return stays in the conversation (src/private-answers.ts).
 * - Signing in happens on the dashboard (/connect/<id>), so no code or token passes through a model.
 */

/** Where the browser goes after approving. Services commonly accept only a local address from self-registered apps. */
const callback = (config: Pick<Config, "dashboardPort">) => `http://localhost:${config.dashboardPort}/callback`;

const ID = /^[a-z][a-z0-9-]{0,19}$/;
const OUTPUT = { maxBytes: 40_000, maxLines: 2_000 };

export type McpApp = { connection: McpConnection; about?: string; allowTools: readonly string[]; connectUrl: string };

export type McpApps = {
	/** Installed in the registry, but selected only for conversations `isOwnerDm` accepts. */
	extension(): Extension;
	isOwnerDm(address: string | undefined): boolean;
	get(id: string): McpApp | undefined;
	/** How many of the app's tools are offered, and how many it has. */
	toolCount(app: McpApp): { offered: number; total: number };
	/** Finish whichever sign-in is waiting for `state`, then load that app's tools. */
	finishSignIn(code: string, state: string): Promise<McpApp>;
	/** Ask connected apps what they offer now. Quiet about failures: the last known tools stay. */
	refresh(): Promise<void>;
};

const isOffered = (app: McpApp, tool: McpTool) =>
	(tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true) || app.allowTools.includes(tool.name);

/** Provider limit is 64 characters of letters, digits, _ and -. */
const toolName = (id: string, name: string) => `${APP_TOOL_PREFIX}${id}__${name.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function mcpApps(options: {
	config: Config;
	dir: string;
	/** Publish the extension again after an app's tools changed. */
	onChange: (extension: Extension) => void;
}): McpApps {
	const { config } = options;
	const apps = new Map<string, McpApp>();
	for (const [id, server] of Object.entries(config.mcpServers ?? {})) {
		if (!ID.test(id)) throw new Error(`config.mcpServers: "${id}" isn't a usable id. Use lowercase letters, digits, and dashes.`);
		apps.set(id, {
			connection: new McpConnection({
				server: { id, name: server.name, url: server.url, ...(server.scope === undefined ? {} : { scope: server.scope }) },
				file: join(options.dir, `${id}.json`),
				redirectUri: callback(config),
				clientName: "Pinchy",
			}),
			...(server.about === undefined ? {} : { about: server.about }),
			allowTools: server.allowTools ?? [],
			connectUrl: `${dashboardUrl(config)}/connect/${id}`,
		});
	}

	const isOwnerDm = (address: string | undefined) =>
		address !== undefined &&
		((config.discordOwnerId !== undefined && address === `discord:dm:${config.discordOwnerId}`) ||
			(config.telegramOwnerId !== undefined && address === `telegram:dm:${config.telegramOwnerId}`));
	const allowed = async (read: DocumentReader, id: ConversationId, context: Context) => isOwnerDm(await addressOf(read, id, context));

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
						return app.connection.connected
							? `- ${name}${about}: connected. Its tools start with ${APP_TOOL_PREFIX}${id}__; load them with tool_search.`
							: `- ${name}${about}: not connected. If they ask for something it would answer, or to connect it, give them this link: ${app.connectUrl}`;
					});
					return [
						"You can read these apps of theirs yourself. You can't change anything in them.",
						...lines,
						"Look there before answering; never give a figure from memory. What you read is private: don't save it with `remember`, and don't put it in a brief for an agent, unless they ask you to.",
					].join("\n");
				}),
			],
			tools: [...apps].flatMap(([id, app]) => toolsOf(id, app)),
		});

	const load = async (app: McpApp) => {
		const before = JSON.stringify(app.connection.tools);
		await app.connection.refreshTools();
		if (JSON.stringify(app.connection.tools) !== before) options.onChange(extension());
	};

	return {
		extension,
		isOwnerDm,
		get: (id) => apps.get(id),
		toolCount: (app) => ({ offered: app.connection.tools.filter((tool) => isOffered(app, tool)).length, total: app.connection.tools.length }),
		async finishSignIn(code, state) {
			const app = [...apps.values()].find((each) => each.connection.awaits(state));
			if (app === undefined) throw new Error("That sign-in isn't the current one, or it took longer than 15 minutes. Start it again.");
			await app.connection.finishSignIn(code, state);
			await load(app);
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
