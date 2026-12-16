import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MODEL_CHOICE_KEYS, readModelChoice, saveModelChoice } from "./config.ts";
import { listProfiles } from "./profiles.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("every bot shares one model choice, kept in the repo with a profile that exists", () => {
	const shared = JSON.parse(read("profiles/active.json")) as Record<string, string>;
	assert.deepEqual(Object.keys(shared), MODEL_CHOICE_KEYS.filter((key) => key in shared));
	assert.ok(listProfiles().includes(shared.profile!), `profiles/${shared.profile}/ exists`);
	assert.deepEqual(shared, JSON.parse(read("profiles/gemini-4-hydrogen/trial.json")));
	// config.ts reads it after config.json, so a bot's own config can't pick a different model.
	assert.match(read("src/config.ts"), /\{ \.\.\.defaults, \.\.\.readStored\(\), \.\.\.readModelChoice\(\), \.\.\.defined \}/);
});

test("saving the model choice keeps only its keys, in order, and merges with what's there", () => {
	const dir = mkdtempSync(join(tmpdir(), "pclaw-model-choice-"));
	try {
		const file = join(dir, "active.json");
		assert.deepEqual(readModelChoice(file), {});
		writeFileSync(file, "");
		assert.deepEqual(readModelChoice(file), {});
		saveModelChoice({ workerModel: "muse-wonder-full-1.0", profile: "muse-ember-1.1" }, file);
		saveModelChoice({ workerThinkingLevel: "high" }, file);
		assert.equal(readFileSync(file, "utf8"), '{\n\t"profile": "muse-ember-1.1",\n\t"workerModel": "muse-wonder-full-1.0",\n\t"workerThinkingLevel": "high"\n}\n');
		writeFileSync(file, JSON.stringify({ profile: "muse-ember", discordToken: "never-here" }));
		assert.deepEqual(readModelChoice(file), { profile: "muse-ember" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
