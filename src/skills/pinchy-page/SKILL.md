---
name: pinchy-page
description: Build and publish a Pinchy page (Astro + MDX) under pages/<slug>/ for the person's private Pinchy Pages shelf. Use when the job asks for a page, a site, or something they can open, keep, or share on their own devices: research reports, comparisons, explainers, itineraries, checklists, guides, small calculators.
---

# Building a Pinchy page

Pages live on the person's private Pinchy Pages shelf. Each one is an MDX file the `pinchy-page` command builds into the shared site; `publish_page` puts the built site live and returns the page's address.

## When to make a page

Make a page for substantive things the person will read, revisit, compare, or use:
- comparisons of 3+ options with tradeoffs
- fact-checks of several claims
- explainers, guides, trip itineraries
- small interactive calculators or planners (Svelte 5)

Don't build one for a single fact, a quick price or availability check, a yes/no, or a short answer. Answer those in the report.

## One page per topic

- Run `pinchy-page list` before creating a slug.
- If a page on the same topic exists (or the job names a slug), edit `pages/<slug>/index.mdx` in place, set `updated: "YYYY-MM-DD"`, and rebuild. Never make a duplicate slug.

## How it reads: EDITORIAL.md

How a page reads lives in `EDITORIAL.md`, next to this file. Read it before drafting. It covers the page's anatomy (subtitle is the verdict, lead first, stats with scope notes, one fact in one place), claim precision, captions and credits, tables, callouts, voice, and a self-check. This file covers the commands.

## Files

```text
pages/<slug>/
  index.mdx                 The page: YAML frontmatter + MDX
  components/*.svelte       Optional interactive islands (calculators, planners; never UI the template already has)
  img/*                     Images saved with `pinchy-page image`
```

Frontmatter:

```yaml
---
title: "Quiet NAS cases for the living room"
subtitle: "The Jonsbo N3 is the one to buy: quietest of three under $200."
date: "2026-11-24"
updated: "2026-11-24"
summary: "Three 4-to-6 bay cases compared on noise, size and price, with the catch on each."
tags: ["hardware", "nas"]
---
```

`title`, `date` and `summary` are required. Pages with 3 or more main sections get Contents automatically.

## Components

```mdx
import { Callout, StatGrid, Stat, Details, Sources, Tabs, Figure, Carousel, Table } from "@components/mdx";
```

- `<Callout type="note" | "tip" | "warn" title="...">` for a key takeaway or caveat (2-3 per page at most; `warn` for anything unverified).
- `<StatGrid columns={3}><Stat label="Pick" value="Jonsbo N3" note="$150 at Amazon, 24 Nov" /></StatGrid>` for at-a-glance numbers.
- `<Tabs client:load labels={["A", "B"]}><div>…</div><div>…</div></Tabs>`. Any Svelte island needs `client:load`.
- `<Details summary="Method and gaps">` for secondary detail.
- `<Figure … />` and `<Carousel label="…">` (3-6 Figures) for real images; paste the line `pinchy-page image` prints.
- `<Sources checked="2026-11-24">` around a numbered list, `1. [Title, Publisher](url). What it supports.`, always last.
- Markdown tables work as they are; wrap short summary tables in `<Table compact>` so they fit phones.

## Images

Real images help when they show what words can't: the place, the product, the chart, the map. 1-4 per page, each next to what it illustrates; never stock or decorative.

```bash
pinchy-page image <slug> "<direct-image-url>" --alt "What it shows" --credit "Creator / source" --href "<source page>" [--caption "One useful fact"] [--background paper]
```

It saves the image into the page (pages never load anything from the internet) and prints the `<Figure>` line. Good sources: a source article's `og:image`, Wikimedia Commons (`upload.wikimedia.org`, 1280 or 1920 px thumbs for big originals), official press pages. Open the image and check it shows what you say before using it.

## What's on the page has to be true

- Every fact, price, date, spec and link comes from a source you read during this job.
- Each price and date says when you checked it.
- Anything you couldn't confirm goes in `<Callout type="warn" title="Not verified">`.
- No external scripts, stylesheets, fonts, iframes, remote images, or network calls from islands; the build refuses them.
- Nothing private the person wouldn't want on a screen (account numbers, addresses, health details) unless the job is about exactly that.

## Steps

1. `pinchy-page list`. Edit the existing page, or `pinchy-page init <slug> --title "..."`. Save the request you were given, word for word, as `pages/<slug>/.brief.md` (append follow-ups). Draft `index.mdx` to `EDITORIAL.md`: about 400-900 words (up to ~1,200 for fact-checks), and answer its self-check.
2. `pinchy-page polish <slug>`: two fresh editing passes (unslop, then tighten). It leaves `index.mdx` untouched if anything goes wrong.
3. `pinchy-page review <slug>`: a fresh reviewer checks the page against `.brief.md` and `EDITORIAL.md` and prints MUST FIX / NICE TO FIX. Fix every MUST FIX from your sources (never invent a fact to satisfy one); cut or mark anything you can't support. Then reread the page against the brief: the subtitle, lead, summary, any decision table and the action section should all give the same answer.
4. `pinchy-page lint <slug>`, then `pinchy-page build <slug>`. Fix each `WARN` line or have a reason not to. `build` prints `BUILT <slug>`.
5. Optional, when a browser is available: `pinchy-page preview <slug> --daemon`, check the printed address at phone (390 wide) and laptop sizes, light and dark, then `pinchy-page preview-stop`.
6. `publish_page` with the slug. It refuses a page that isn't built or changed since its build; rebuild and call it again.
7. Report the address it returned and one line on what the page says. The page holds the detail; don't repeat it.

If `pinchy-page` says it needs setup, run `pinchy-page setup` once and carry on.

## Progress updates

Don't mention these steps (pinchy-page, polish, review, lint, build, Astro, MDX, preview) in progress updates. At most one plain note when you move from research to building, like "Building a comparison page for you".
