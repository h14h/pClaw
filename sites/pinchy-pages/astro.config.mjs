import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import mdx from "@astrojs/mdx";
import svelte from "@astrojs/svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";

function readPinchyConfig() {
  const configPath = process.env.PINCHY_PAGES_CONFIG || join(homedir(), ".config", "pinchy-pages.json");
  try {
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return {};
  }
}

function normalizeBase(raw) {
  if (!raw || raw === "/") return "/";
  const trimmed = String(raw).trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "/";
}

const cfg = readPinchyConfig();
const rawBase =
  process.env.PINCHY_PAGES_BASE ||
  (process.env.PINCHY_PAGES_CODE ? `/${process.env.PINCHY_PAGES_CODE}` : undefined) ||
  (cfg.userCode || cfg.code ? `/${cfg.userCode || cfg.code}` : "/pages");

const base = normalizeBase(rawBase);
const site = (
  process.env.PINCHY_PAGES_SITE ||
  process.env.PINCHY_PAGES_SITE_URL ||
  cfg.siteUrl ||
  "https://pinchy.h14h.link"
).replace(/\/+$/, "");

export default defineConfig({
  output: "static",
  site,
  base,
  trailingSlash: "always",
  integrations: [mdx(), svelte()],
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
  },
});
