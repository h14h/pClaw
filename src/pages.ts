/**
 * Web pages workers build. A page is a folder under <work>/pages/<slug>/.
 *
 * Astro pages (the `page` skill, sites/pages/skills/page): `index.mdx`, built by the `page` CLI into the shared Astro
 * site at sites/pages, wearing this bot's brand pack (sites/pages/brands/<brand>: look and voice). Publishing copies
 * the built site into <work>/.pages-site, which the dashboard serves at /pages/.
 *
 * Older single-file pages (`index.html` + the template's `style.css`): publishing checks the page and marks it with a
 * `.published` file, and the dashboard serves it from its folder. Getting either kind anywhere else (a subdomain, a
 * public host) is a publisher: an external command set in config, called as `<command> <slug> <dir>`, which prints
 * the page's URL.
 */
import { execFile } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The shared Astro site every bot's pages are built with, and its `page` CLI. */
export const PAGES_SITE = fileURLToPath(new URL("../sites/pages", import.meta.url));
/** The `page` skill: one SKILL.md and EDITORIAL.md for every bot. */
export const PAGE_SKILL = join(PAGES_SITE, "skills", "page");
/** A directory holding just a `page` command, put first on workers' PATH. */
export const PAGE_PATH = join(PAGES_SITE, "path");
/** The brand local pages wear unless config says otherwise. */
export const DEFAULT_PAGES_BRAND = "pinchy";
/** Where a workspace's published site lives, next to its pages/. */
export const PUBLISHED_SITE = ".pages-site";

/**
 * What a worker's `page` needs: its brand, where pages are (its workspace), where they'll be served (`pagesUrl` split
 * into origin and path), and the command on PATH.
 */
export function pagesEnv(
	workDir: string,
	pagesUrl: string | undefined,
	brand = DEFAULT_PAGES_BRAND,
	path = process.env.PATH ?? "",
): Record<string, string> {
	const url = new URL(pagesUrl?.trim() || "/pages", "http://localhost");
	const code = url.pathname.replace(/^\/+|\/+$/g, "") || "pages";
	return {
		PAGES_BRAND: brand,
		PAGES_WORK_DIR: workDir,
		PAGES_CODE: code,
		...(url.origin === "http://localhost" ? {} : { PAGES_SITE_URL: url.origin }),
		PATH: path === "" ? PAGE_PATH : `${PAGE_PATH}${delimiter}${path}`,
	};
}

export const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const PUBLISHED = ".published";
const MAX_BYTES = 10 * 1024 * 1024;

/** Markup and CSS that would load something from outside the page. Plain links out (<a href>) are fine. */
const EXTERNAL_MARKUP = [
	/<(script|link|img|iframe|source|video|audio|embed|object|track)\b[^>]*\b(src|href|srcset|data)\s*=\s*["']?\s*(https?:)?\/\//gi,
	/url\(\s*["']?\s*(https?:)?\/\//gi,
	/@import\s+(url\()?\s*["']?\s*(https?:)?\/\//gi,
];
/** Script that would talk to the network. Checked only in scripts, so prose like "fetch your gear" is fine. */
const NETWORK_SCRIPT = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(?/g;

const scriptsIn = (html: string) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1] ?? "").join("\n");

function files(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
	);
}

/** Problems that keep a page from being published; empty when it's fine. */
/** What every page keeps from the template's <head>, so it's styled and readable on a phone. */
const REQUIRED_HEAD: [RegExp, string][] = [
	[/^\s*<!doctype html>/i, "it doesn't start with <!doctype html>"],
	[/<meta[^>]+name=["']viewport["']/i, "it's missing the viewport <meta> (the page won't fit a phone)"],
	[/<title>[^<]+<\/title>/i, "it has no <title>"],
	[/<link[^>]+rel=["']stylesheet["'][^>]*href=["']style\.css["']|<link[^>]+href=["']style\.css["'][^>]*rel=["']stylesheet["']/i, 'it doesn\'t link style.css (<link rel="stylesheet" href="style.css">)'],
];

export function checkPage(dir: string): string[] {
	if (!existsSync(join(dir, "index.html"))) return [`${dir} has no index.html.`];
	const problems: string[] = [];
	const index = readFileSync(join(dir, "index.html"), "utf8");
	for (const [pattern, problem] of REQUIRED_HEAD) {
		if (!pattern.test(index)) problems.push(`index.html: ${problem}. Keep the template's <head> and change only the <title>.`);
	}
	if (!existsSync(join(dir, "style.css"))) problems.push("style.css is missing; copy the whole template folder.");
	let bytes = 0;
	for (const file of files(dir)) {
		bytes += statSync(file).size;
		if (![".html", ".css", ".js", ".svg"].includes(extname(file))) continue;
		const text = readFileSync(file, "utf8");
		const name = file.slice(dir.length + 1);
		for (const pattern of EXTERNAL_MARKUP) {
			const match = text.match(pattern);
			if (match) problems.push(`${name} loads from outside the page: ${match[0].slice(0, 80)}`);
		}
		const script = extname(file) === ".js" ? text : extname(file) === ".html" ? scriptsIn(text) : "";
		const network = script.match(NETWORK_SCRIPT);
		if (network) problems.push(`${name} has script that uses the network: ${network[0]}`);
	}
	if (bytes > MAX_BYTES) problems.push(`The page is ${Math.round(bytes / 1024 / 1024)} MB; keep it under 10 MB.`);
	return problems;
}

/** Whether a page is a Pinchy Pages (Astro) page rather than a single HTML file. */
export function isSitePage(dir: string): boolean {
	return existsSync(join(dir, "index.mdx")) || existsSync(join(dir, "index.md"));
}

/**
 * Problems with a Pinchy page's build; empty when it's fine. The build has to contain the page, and be newer than its
 * source, so an edit that wasn't rebuilt can't go live looking published.
 */
export function checkSitePage(dir: string, slug: string, distDir: string): string[] {
	const built = join(distDir, slug, "index.html");
	if (!existsSync(join(distDir, "index.html")) || !existsSync(built)) return [`It isn't built. Run \`page build ${slug}\` first.`];
	const source = ["index.mdx", "index.md"].map((name) => join(dir, name)).find((file) => existsSync(file))!;
	if (statSync(source).mtimeMs > statSync(built).mtimeMs) return [`index.mdx changed after the last build. Run \`page build ${slug}\` again.`];
	return [];
}

/** Swap a fresh copy of the built site into <work>/.pages-site, so readers never see a half-copied site. */
function publishSite(workDir: string, distDir: string): void {
	const live = join(workDir, PUBLISHED_SITE);
	const next = `${live}.next`;
	const old = `${live}.old`;
	rmSync(next, { recursive: true, force: true });
	rmSync(old, { recursive: true, force: true });
	cpSync(distDir, next, { recursive: true, filter: (source) => !source.endsWith(".build-meta.json") });
	if (existsSync(live)) renameSync(live, old);
	renameSync(next, live);
	rmSync(old, { recursive: true, force: true });
}

/** Check a page, publish it, and return its address. */
export async function publishPage(
	workDir: string,
	slug: string,
	options: { pagesUrl?: string; publisher?: string; siteDir?: string },
): Promise<string> {
	if (!SLUG.test(slug)) throw new Error(`"${slug}" isn't a valid slug: lowercase letters, digits, and hyphens.`);
	const dir = join(workDir, "pages", slug);
	if (isSitePage(dir)) {
		const distDir = join(options.siteDir ?? process.env.PAGES_SITE_DIR ?? PAGES_SITE, "dist");
		const problems = checkSitePage(dir, slug, distDir);
		if (problems.length > 0) throw new Error(`Not published:\n- ${problems.join("\n- ")}`);
		publishSite(workDir, distDir);
		if (options.publisher) return runPublisher(options.publisher, slug, join(workDir, PUBLISHED_SITE, slug));
		return `${(options.pagesUrl ?? "/pages").replace(/\/$/, "")}/${slug}/`;
	}
	const problems = checkPage(dir);
	if (problems.length > 0) throw new Error(`Not published:\n- ${problems.join("\n- ")}`);
	writeFileSync(join(dir, PUBLISHED), `${new Date().toISOString()}\n`);
	if (options.publisher) return runPublisher(options.publisher, slug, dir);
	return `${(options.pagesUrl ?? "/pages").replace(/\/$/, "")}/${slug}/`;
}

async function runPublisher(publisher: string, slug: string, dir: string): Promise<string> {
	const stdout = await new Promise<string>((resolve, reject) =>
		execFile(publisher, [slug, dir], { timeout: 5 * 60_000 }, (error, out, err) =>
			error ? reject(new Error(`Publisher failed: ${err.trim() || error.message}`)) : resolve(out),
		),
	);
	const url = stdout.trim().split("\n").at(-1)?.trim();
	if (!url?.startsWith("http")) throw new Error(`Publisher didn't print a URL (got "${stdout.trim().slice(0, 120)}").`);
	return url;
}
