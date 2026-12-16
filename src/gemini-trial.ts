import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openAgent } from "./agent.ts";
import { chatInTerminal } from "./channels/terminal.ts";
import { ensureHome, home, loadConfig, modelChoiceFile, paths } from "./config.ts";
import { decisionClient } from "./decisions.ts";
import { Notes } from "./extensions/notes.ts";
import { workerOptions } from "./extensions/workers.ts";
import { loadProfile, registerProfiles } from "./profiles.ts";
import trial from "../profiles/gemini-4-hydrogen/trial.json" with { type: "json" };

// The trial deliberately has no start/Discord mode and no access to shared Pi credentials.
if (home !== join(homedir(), ".local/state/pclaw-gemini-trial") ||
	modelChoiceFile !== fileURLToPath(new URL("../profiles/gemini-4-hydrogen/trial.json", import.meta.url))) {
	throw new Error("Run pnpm trial:gemini with its isolated directories.");
}
process.umask(0o077);
ensureHome();
const key = readFileSync(join(home, "gemini.key"), "utf8").trim();
if (!key) throw new Error("Missing trial Gemini key.");
const config = { ...loadConfig(), allowT3: false, discordQuiet: true, workerTimeoutMinutes: 4 };
const models = createModels({ authContext: {
	env: async (name) => name === "GEMINI_API_KEY" ? key : undefined,
	fileExists: async () => false,
} });
await registerProfiles(models, [loadProfile(config.profile)]);
const workers = workerOptions(config, paths);
workers.agyCommand = fileURLToPath(new URL("../scripts/trial-agy.sh", import.meta.url));
const decisions = decisionClient({
	gemini: { model: trial.decisionModel, apiKey: key },
	logFile: paths.decisions,
	holdout: 0,
	fallback: { models, provider: config.provider, model: config.model },
});
const agent = await openAgent(await openNodeSqliteStorage(paths.chatDb), {
	config, models, notes: new Notes(paths.notes), workers, decisions,
}, context);
try {
	console.log(`Isolated terminal trial • ${config.model} • ${workers.model} • ${trial.decisionModel}`);
	await chatInTerminal(agent, config, context, true);
} finally {
	await agent.harness.close(context);
	agent.searchIndex.close();
}
