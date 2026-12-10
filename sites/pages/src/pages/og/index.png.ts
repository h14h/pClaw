import type { APIRoute } from "astro";
import { getCollection } from "astro:content";
import { renderOgCardPng } from "@lib/og";
import { BRAND } from "@brand/brand";

export const GET: APIRoute = async ({ site }) => {
  const entries = await getCollection("pages");
  const count = entries.length;
  const pill = count === 0 ? "Research shelf" : `${count} ${count === 1 ? BRAND.noun.one : BRAND.noun.many}`;
  const png = await renderOgCardPng({
    title: BRAND.name,
    summary: BRAND.description,
    pill,
    tags: ["notes", "comparisons", "guides"],
    host: site?.hostname || BRAND.host,
  });
  return new Response(new Uint8Array(png), {
    headers: { "Content-Type": "image/png" },
  });
};
