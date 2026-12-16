import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels, type Models } from "@earendil-works/pi-ai/models";
import type { Agent } from "../agent.ts";
import { type Config, saveConfig, saveModelChoice } from "../config.ts";
import type { WorkerOptions } from "../extensions/workers.ts";
import { MUSE, MUSE_THINKING_LEVELS, museModels } from "../muse.ts";
import { profileFor, writeProfile } from "../profiles.ts";
import { useProfile } from "../prompts.ts";
import { chooseService, isServiceId, serviceReady, services } from "../search.ts";
import { editableFiles } from "./files.ts";
import type { ModelInfo, ModelOption, ModelsUpdate, SearchUpdate, Settings } from "./types.ts";

export class SettingsError extends Error {}

/**
 * What the settings page reads and writes. Model changes go to the shared model choice (profiles/active.json), which
 * every bot reads; search changes go to this bot's config.json. Both take effect on the next
 * request: the front model by reconfiguring every conversation, the worker model by updating the options each pi run
 * reads, search through the environment the next search and the next worker read.
 */
export function settingsApi(options: { agent: Agent; config: Config; models: Models; workers: WorkerOptions }) {
	const { agent, config, models, workers } = options;
	const files = editableFiles(workers.skills, agent.prompts, workers.pagesBrand);

	function modelOptions(): ModelOption[] {
		// Muse is offered for workers even while they run in pi, so they can be switched to it.
		const providers = new Set([config.provider, workers.provider, MUSE]);
		return [...providers].flatMap((provider): ModelOption[] => {
			if (provider === "antigravity") {
				return [{ provider, id: workers.model, name: workers.model, thinkingLevels: ["medium", "high"] }];
			}
			if (provider === MUSE) {
				return museModels(workers.provider === MUSE ? workers.model : "muse-wonder-full-1.0")
					.map(({ id, name }) => ({ provider, id, name, thinkingLevels: MUSE_THINKING_LEVELS }));
			}
			return models.getModels(provider).map((model) => ({
				provider, id: model.id, name: model.name, thinkingLevels: getSupportedThinkingLevels(model),
			}));
		});
	}

	function get(): Settings {
		return {
			front: { provider: config.provider, model: config.model, thinkingLevel: config.thinkingLevel },
			worker: { provider: workers.provider, model: workers.model, thinkingLevel: workers.thinkingLevel },
			models: modelOptions(),
			search: {
				search: config.searchService,
				pages: config.pageService,
				services: Object.entries(services).map(([id, service]) => ({ id, name: service.name, ready: serviceReady(id as keyof typeof services) })),
			},
			files: files.list(),
		};
	}

	function validate(choice: ModelInfo): ModelThinkingLevel {
		const option = modelOptions().find((each) => each.provider === choice.provider && each.id === choice.model);
		if (option === undefined) throw new SettingsError(`Unknown model ${choice.provider}/${choice.model}.`);
		if (!option.thinkingLevels.includes(choice.thinkingLevel)) {
			throw new SettingsError(`${option.name} doesn't support reasoning level "${choice.thinkingLevel}".`);
		}
		return choice.thinkingLevel as ModelThinkingLevel;
	}

	async function updateModels(update: ModelsUpdate, context: Context): Promise<Settings> {
		// Validate both before applying either.
		if (update.front?.provider === "antigravity") throw new SettingsError("Antigravity runs workers only.");
		if (update.front?.provider === MUSE) throw new SettingsError("Muse Code runs workers only. Pick a pi model for the model you talk to.");
		const front = update.front === undefined ? undefined : { ...update.front, thinkingLevel: validate(update.front) };
		const worker = update.worker === undefined ? undefined : { ...update.worker, thinkingLevel: validate(update.worker) };
		const profile = front === undefined ? undefined : profileFor(front.provider, front.model);
		if (front !== undefined && profile === undefined) throw new SettingsError(`${front.model} has no profile yet. Add one with \`pnpm profiles new\`.`);
		if (front !== undefined && profile !== undefined) {
			// Prompts and the model switch now; a change to which tools are offered needs a restart.
			const { name, dir, ...stored } = profile;
			writeProfile(dir, { ...stored, thinkingLevel: front.thinkingLevel });
			useProfile(dir);
			await agent.setModel(front, context);
			Object.assign(config, { profile: name, provider: front.provider, model: front.model, thinkingLevel: front.thinkingLevel });
			workers.piFallback = { provider: front.provider, model: front.model };
			saveModelChoice({ profile: name });
		}
		if (worker !== undefined) {
			Object.assign(workers, { provider: worker.provider, model: worker.model, thinkingLevel: worker.thinkingLevel });
			Object.assign(config, { workerProvider: worker.provider, workerModel: worker.model, workerThinkingLevel: worker.thinkingLevel });
			saveModelChoice({ workerProvider: worker.provider, workerModel: worker.model, workerThinkingLevel: worker.thinkingLevel });
		}
		return get();
	}

	function updateSearch(update: SearchUpdate): Settings {
		// Validate both before applying either.
		for (const id of [update.search, update.pages]) {
			if (id === undefined) continue;
			if (!isServiceId(id)) throw new SettingsError(`No search service named ${id}.`);
			if (!serviceReady(id)) throw new SettingsError(`${services[id].name} has no API key. Add it with \`pnpm setup\`.`);
		}
		if (isServiceId(update.search)) {
			chooseService("search", update.search);
			config.searchService = update.search;
			saveConfig({ searchService: update.search });
		}
		if (isServiceId(update.pages)) {
			chooseService("pages", update.pages);
			config.pageService = update.pages;
			saveConfig({ pageService: update.pages });
		}
		return get();
	}

	return { get, updateModels, updateSearch, files };
}
