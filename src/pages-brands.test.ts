import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaults } from "./config.ts";
import { editableFiles } from "./dashboard/files.ts";
import { workerOptions } from "./extensions/workers.ts";
import { PAGE_PATH, PAGE_SKILL, PAGES_SITE, pagesEnv } from "./pages.ts";
import { createPromptResolver } from "./prompts.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const BRANDS = ["grug", "pinchy"];

test("page gets its brand, workspace, the site's address and path, and itself on PATH", () => {
	assert.deepEqual(pagesEnv("/w", "https://pinchy.h14h.link/pages", "pinchy", "/usr/bin"), {
		PAGES_BRAND: "pinchy",
		PAGES_WORK_DIR: "/w",
		PAGES_CODE: "pages",
		PAGES_SITE_URL: "https://pinchy.h14h.link",
		PATH: `${PAGE_PATH}:/usr/bin`,
	});
	// A publisher-only setup (no pagesUrl) still builds under /pages; a nested path is kept whole; Pinchy is the default.
	assert.equal(pagesEnv("/w", undefined).PAGES_CODE, "pages");
	assert.equal(pagesEnv("/w", undefined).PAGES_BRAND, "pinchy");
	assert.equal(pagesEnv("/w", "https://x.example/me/pages/").PAGES_CODE, "me/pages");

	const help = spawnSync("page", ["--help"], { env: { ...process.env, ...pagesEnv("/w", "/pages") }, encoding: "utf8" });
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /page <command>/);
	assert.match(help.stdout, /setup {2,}Install the site's dependencies/);
	assert.match(help.stdout, /voice {2,}Print how this bot's pages sound/);

	const options = workerOptions(
		{ ...defaults, pagesUrl: "https://grug.example/pages", pagesBrand: "grug" },
		{ work: "/w", workerSessions: "/s" },
	);
	assert.equal(options.pagesBrand, "grug");
	assert.deepEqual(options.skills, [PAGE_SKILL]);
});

test("page voice prints the brand's voice; an unknown brand names the ones there are", () => {
	for (const brand of BRANDS) {
		const voice = spawnSync("page", ["voice"], { env: { ...process.env, ...pagesEnv("/w", "/pages", brand), PAGES_CONFIG: "/nonexistent" }, encoding: "utf8" });
		assert.equal(voice.status, 0, voice.stderr);
		assert.equal(voice.stdout, read(`sites/pages/brands/${brand}/VOICE.md`));
	}
	const unknown = spawnSync("page", ["list"], { env: { ...process.env, ...pagesEnv("/w", "/pages", "nope"), PAGES_CONFIG: "/nonexistent" }, encoding: "utf8" });
	assert.equal(unknown.status, 1);
	assert.match(unknown.stderr, /Unknown brand "nope".*one of: grug, pinchy/);
	// setup only installs dependencies, so it needs no brand; everything else does.
	const cli = read("sites/pages/bin/page.mjs");
	assert.match(cli, /await loadConfig\(\{ needsBrand: cmd !== "setup" \}\)/);
});

test("both workers scaffold the same page structures, with the primary comparison visible", (t) => {
	const work = mkdtempSync(join(tmpdir(), "page-starters-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	for (const brand of BRANDS) {
		const root = join(work, brand);
		const env = { ...process.env, ...pagesEnv(root, "/pages", brand), PAGES_CONFIG: "/nonexistent" };
		const init = (layout: string) => {
			const args = ["init", layout, ...(layout === "article" ? [] : ["--layout", layout])];
			const result = spawnSync("page", args, { encoding: "utf8", env });
			assert.equal(result.status, 0, result.stderr);
			return readFileSync(join(root, "pages", layout, "index.mdx"), "utf8");
		};
		const picks = init("collection");
		assert.match(picks, /<Comparison summary="[^"]+">[\s\S]+\[First choice\]\(#first-choice\)[\s\S]+<\/Comparison>[\s\S]+<Entry>\s+### First choice/);
		assert.doesNotMatch(picks, /<StatGrid|## Summary/);
		const buying = init("comparison");
		assert.match(buying, /\| Choice \| Configuration \| Total \| Offer ends \|/);
		assert.doesNotMatch(buying, /<Comparison|<Details/);
		assert.match(init("gallery"), /<Gallery>/);
		assert.match(init("itinerary"), /## Day 1/);
		assert.doesNotMatch(init("article"), /## Summary|<Entry>|<Gallery>/);
	}
});

test("without AVX2, astro loads its WebAssembly compiler: the preload hides only the native binary", () => {
	const hook = `${PAGES_SITE}/lib/astro-compiler-fallback.cjs`;
	const probe = `
		const tryResolve = (id) => { try { require.resolve(id); return "found"; } catch (error) { return error.code; } };
		console.log(JSON.stringify([tryResolve("@astrojs/compiler-binding-linux-x64-gnu"), tryResolve("./astro.linux-x64-gnu.node"), tryResolve("node:path")]));
	`;
	const result = spawnSync(process.execPath, ["--require", hook, "-e", probe], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), ["MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "found"]);
	const cli = read("sites/pages/bin/page.mjs");
	assert.match(cli, /env: astroEnv\(cfg, \{/);
	assert.match(cli, /"--force", `\$\{WASI_COMPILER\}@\$\{version\}`/);
});

test("one site, one skill, one rubric: brand packs hold only look and voice, with the same shape", () => {
	assert.deepEqual(readdirSync(new URL("../sites/pages/brands", import.meta.url)).sort(), BRANDS);
	const files = (brand: string) => readdirSync(new URL(`../sites/pages/brands/${brand}`, import.meta.url)).filter((f) => !f.endsWith(".svg")).sort();
	assert.deepEqual(files("grug"), files("pinchy"));
	assert.deepEqual(files("grug"), ["Mark.astro", "POLISH.md", "VOICE.md", "brand.ts", "mark.ts", "public", "theme.css"]);

	const keys = (brand: string) => [...read(`sites/pages/brands/${brand}/brand.ts`).matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]);
	assert.deepEqual(keys("grug"), keys("pinchy"));
	for (const brand of BRANDS) {
		const mark = read(`sites/pages/brands/${brand}/mark.ts`);
		assert.match(mark, /export function ogMark\(/);
		assert.match(mark, /export function badgeSvg\(/);
		const theme = read(`sites/pages/brands/${brand}/theme.css`);
		for (const hook of ["@utility edge-top", "@utility edge-bottom", "--animate-mark:", "--grain:", "--color-accent:"]) assert.ok(theme.includes(hook), `${brand} theme.css lacks ${hook}`);
	}

	// Shared files never name a brand: what differs lives in the pack.
	for (const shared of ["src/layouts/BaseLayout.astro", "src/layouts/ReportLayout.astro", "src/components/PageIndex.svelte", "src/styles/global.css", "src/lib/og.ts", "skills/page/SKILL.md", "skills/page/EDITORIAL.md"]) {
		assert.doesNotMatch(read(`sites/pages/${shared}`), /grug|pinchy|ultracave|caveman|coral|ochre/i, shared);
	}
	assert.match(read("sites/pages/src/styles/global.css"), /@import "@brand\/theme\.css";/);
	assert.match(read("sites/pages/skills/page/EDITORIAL.md"), /run `page voice` before drafting/);
	assert.match(read("sites/pages/skills/page/SKILL.md"), /^name: page$/m);

	// The voices differ: Grug's pass compresses into ultracave, Pinchy's keeps full sentences.
	assert.match(read("sites/pages/brands/grug/brand.ts"), /name: "ultracave"/);
	assert.match(read("sites/pages/brands/pinchy/brand.ts"), /name: "tighten"/);
	assert.match(read("sites/pages/brands/pinchy/VOICE.md"), /No fragments or telegraphese/);
	assert.doesNotMatch(read("sites/pages/brands/pinchy/POLISH.md"), /ultracave|caveman/i);
});

test("the dashboard lists the page skill with this bot's voice beside it", () => {
	const ids = (brand: string) => editableFiles([PAGE_SKILL], createPromptResolver({ profileDir: "profiles/muse-ember" }), brand).list().map((f) => `${f.id} ${f.path}`);
	const grug = ids("grug").filter((line) => line.startsWith("skills/page/"));
	assert.deepEqual(grug.map((line) => line.split(" ")[0]), ["skills/page/SKILL.md", "skills/page/EDITORIAL.md", "skills/page/UNSLOP.md", "skills/page/VOICE.md", "skills/page/POLISH.md"]);
	assert.ok(grug.some((line) => line.endsWith("sites/pages/brands/grug/VOICE.md")));
	assert.ok(ids("pinchy").some((line) => line.endsWith("sites/pages/brands/pinchy/POLISH.md")));
});
