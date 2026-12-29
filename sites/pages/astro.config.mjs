import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { satteri } from "@astrojs/markdown-satteri";
import mdx from "@astrojs/mdx";
import svelte from "@astrojs/svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";
import { collectionLayout } from "./lib/collection-layout.mjs";

// `page build` passes everything below as PAGES_* variables; the config file covers running astro by hand.
function readConfigFile() {
  const candidates = process.env.PAGES_CONFIG
    ? [process.env.PAGES_CONFIG]
    : [join(homedir(), ".config", "pages.json"), join(homedir(), ".config", "grug-pages.json")];
  for (const path of candidates) {
    try {
      const cfg = JSON.parse(readFileSync(path, "utf8"));
      // The old Grug-only config predates brands.
      return path.endsWith("grug-pages.json") ? { brand: "grug", ...cfg } : cfg;
    } catch {}
  }
  return {};
}

function normalizeBase(raw) {
  if (!raw || raw === "/") return "/";
  const trimmed = String(raw).trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "/";
}

const cfg = readConfigFile();

// The brand pack (brands/<name>/) is the only thing that differs between bots: look, copy and mark.
const brand = process.env.PAGES_BRAND || cfg.brand;
const brandDir = brand ? fileURLToPath(new URL(`./brands/${brand}/`, import.meta.url)) : undefined;
if (!brandDir || !/^[a-z0-9-]+$/.test(brand) || !existsSync(join(brandDir, "brand.ts"))) {
  throw new Error(`Unknown page brand "${brand ?? ""}". Set PAGES_BRAND (or "brand" in ~/.config/pages.json) to a folder in brands/.`);
}

const rawBase =
  process.env.PAGES_BASE ||
  (process.env.PAGES_CODE ? `/${process.env.PAGES_CODE}` : undefined) ||
  (cfg.userCode || cfg.code ? `/${cfg.userCode || cfg.code}` : "/");

const base = normalizeBase(rawBase);
const { BRAND } = await import(join(brandDir, "brand.ts"));
const site = (process.env.PAGES_SITE || process.env.PAGES_SITE_URL || cfg.siteUrl || `https://${BRAND.host}`).replace(
  /\/+$/,
  "",
);

export default defineConfig({
  output: "static",
  site,
  base,
  trailingSlash: "always",
  publicDir: join(brandDir, "public"),
  integrations: [mdx({ processor: satteri({ mdastPlugins: [collectionLayout] }) }), svelte()],
  markdown: {
    shikiConfig: {
      themes: {
        light: "github-light",
        dark: "github-dark-dimmed",
      },
      wrap: false,
    },
  },
  vite: {
    plugins: [tailwindcss()],
    resolve: { alias: { "@brand": brandDir.replace(/\/$/, "") } },
  },
});
