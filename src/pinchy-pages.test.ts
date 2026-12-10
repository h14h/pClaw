import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { defaults } from "./config.ts";
import { workerOptions } from "./extensions/workers.ts";
import { PINCHY_PAGE_PATH, PINCHY_SITE, pinchyPagesEnv } from "./pages.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("pinchy-page gets its workspace, the site's address and path, and itself on PATH", () => {
	assert.deepEqual(pinchyPagesEnv("/w", "https://pinchy.h14h.link/pages", "/usr/bin"), {
		PINCHY_PAGES_WORK_DIR: "/w",
		PINCHY_PAGES_CODE: "pages",
		PINCHY_PAGES_SITE_URL: "https://pinchy.h14h.link",
		PATH: `${PINCHY_PAGE_PATH}:/usr/bin`,
	});
	// A publisher-only setup (no pagesUrl) still builds under /pages; a nested path is kept whole.
	assert.equal(pinchyPagesEnv("/w", undefined).PINCHY_PAGES_CODE, "pages");
	assert.equal(pinchyPagesEnv("/w", "https://x.example/me/pages/").PINCHY_PAGES_CODE, "me/pages");

	const help = spawnSync("pinchy-page", ["--help"], { env: { ...process.env, ...pinchyPagesEnv("/w", "/pages") }, encoding: "utf8" });
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /pinchy-page <command>/);
	assert.match(help.stdout, /setup {2,}Install the site's dependencies/);

	const options = workerOptions({ ...defaults, pagesUrl: "https://pinchy.h14h.link/pages" }, { work: "/w", workerSessions: "/s" });
	assert.equal(options.pagesUrl, "https://pinchy.h14h.link/pages");
	assert.ok(options.skills.some((dir) => dir.endsWith("/pinchy-page")));
});

test("without AVX2, astro loads its WebAssembly compiler: the preload hides only the native binary", () => {
	const hook = `${PINCHY_SITE}/lib/astro-compiler-fallback.cjs`;
	const probe = `
		const tryResolve = (id) => { try { require.resolve(id); return "found"; } catch (error) { return error.code; } };
		console.log(JSON.stringify([tryResolve("@astrojs/compiler-binding-linux-x64-gnu"), tryResolve("./astro.linux-x64-gnu.node"), tryResolve("node:path")]));
	`;
	const result = spawnSync(process.execPath, ["--require", hook, "-e", probe], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), ["MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "found"]);
	const cli = read("sites/pinchy-pages/bin/pinchy-page.mjs");
	assert.match(cli, /env: astroEnv\(cfg, \{/);
	assert.match(cli, /"--force", `\$\{WASI_COMPILER\}@\$\{version\}`/);
});

test("Grug Artifacts and Pinchy Pages each carry their own brand", () => {
	const grugBrand = read("sites/grug-pages/src/lib/brand.ts");
	assert.match(grugBrand, /name: "Grug Artifacts"/);
	assert.match(grugBrand, /noun: \{ one: "artifact", many: "artifacts", title: "Artifacts" \}/);
	const grugCss = read("sites/grug-pages/src/styles/global.css");
	assert.match(grugCss, /--color-accent: #9a4a24;/);
	assert.match(grugCss, /@utility hewn-top/);
	assert.doesNotMatch(read("sites/grug-pages/src/layouts/BaseLayout.astro"), /grug pages/i);

	const pinchyBrand = read("sites/pinchy-pages/src/lib/brand.ts");
	assert.match(pinchyBrand, /name: "Pinchy Pages"/);
	assert.match(pinchyBrand, /host: "pinchy\.h14h\.link"/);
	const pinchyCss = read("sites/pinchy-pages/src/styles/global.css");
	assert.match(pinchyCss, /--color-coral: #d9532f;/);
	assert.match(pinchyCss, /@utility tide-top/);
	assert.doesNotMatch(pinchyCss, /hewn|ochre/i);
	assert.match(read("sites/pinchy-pages/src/layouts/BaseLayout.astro"), /<header class="tide-bottom print-hide">/);
	assert.match(read("sites/pinchy-pages/src/components/PinchyMark.astro"), /PINCHY_MARK_FILL/);
	assert.match(read("sites/pinchy-pages/public/favicon.svg"), /prefers-color-scheme: dark/);

	// Pinchy doesn't talk like Grug: no caveman pass, its own editorial voice.
	const cli = read("sites/pinchy-pages/bin/pinchy-page.mjs");
	assert.doesNotMatch(cli, /ultracave/);
	assert.match(cli, /stageName: "tighten"/);
	assert.doesNotMatch(read("src/skills/pinchy-page/EDITORIAL.md"), /grug|ultracave|caveman/i);
	assert.match(read("src/skills/pinchy-page/SKILL.md"), /`publish_page` with the slug/);
});
