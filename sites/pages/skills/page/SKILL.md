---
name: page
description: Build, polish, compile, and visually inspect a static Astro + Svelte 5 + MDX page under pages/<slug>/ for publishing to the user's shelf. Use for research reports, comparisons, explainers, itineraries, checklists, guides, or interactive calculators/tools instead of writing raw markdown files.
---

# Building a page

## When to make a page

Make a page only for substantive deliverables the user will read, revisit, compare, or interact with:
- 3+ option comparisons with tradeoffs
- Multi-claim fact-checks
- Deep explainers, guides, or trip itineraries
- Interactive calculators, planners, or small Svelte 5 tools

Do **not** build a page for single-fact lookups, quick price/availability checks, yes/no checks, short 1–3 item answers, or quick follow-up math — answer those directly in chat. Prefer building a page over writing or sending a `.md` file unless the user specifically asks for raw markdown, plain text, CSV, SQL, or another file format.

## At most one page per topic (in-place edits)

- Before creating a new slug, always run `page list`.
- If a page on the same topic or target already exists (or the prompt names an existing `<slug>`), **edit that existing `pages/<slug>/index.mdx` in place** (set `updated: "YYYY-MM-DD"` in frontmatter), re-run `page polish <slug>`, rebuild, and re-verify.
- **Never** create a duplicate slug for the same topic.

## Editorial rules: read EDITORIAL.md and `page voice` first

How the page reads lives in one place: `EDITORIAL.md`, next to this file. Read it before drafting. Choose the layout there, then run `page voice` for this bot's writing style. All bots share these components and layout rules.

## Start with the right layout

Use `page init <slug> --title "..." --layout collection` for a list of recommendations. Other starter names are `comparison`, `gallery`, `itinerary` and `article` (the fallback). This sets up the draft only. The components work in any combination, including on older pages. Remove all example text and placeholder comments.

For each recommendation, write this shape. Keep blank lines around Markdown. The score, metadata line and image are optional. With no image, put any metadata in the description. Use a `##` title for a standalone entry or `###` under a group heading. Paste the actual Figure from `page image`.

```mdx
## History and nonfiction

<Entry score="9.5 / 10">

### Boss

Mike Royko · 1971 · Political biography

<Figure src="img/…" alt="Cover of Boss by Mike Royko" credit="…" href="…" />

Read this for a reporter's account of how Richard J. Daley ran Chicago.

</Entry>
```

An optional `<Comparison summary="Compare all 16 books by score">` wraps a short scoring key and a Markdown table with links like `[Boss](#boss)`. Close it with `</Comparison>`. The template supplies the disclosure and avoids duplicate Contents. For a primary buying comparison, write the table directly. For visual examples use `<Gallery>` around multiple `<Figure />` lines.

For requested ratings, end each Entry with an unordered list in the form `- **Pacing (4 / 5):** The short chapters keep the story moving.` Two or more ratings in this format align automatically. Use your own criteria and only scores you can justify.

## Directory layout

Pages live in `pages/<slug>/` in your workspace (slug: lowercase letters, digits, hyphens; reuse the existing slug when updating a page):

```text
pages/<slug>/
  index.mdx                 Required page content + YAML frontmatter
  components/*.svelte       Optional per-page Svelte 5 interactive islands (calculators, planners; never UI the template owns)
  assets/*                  Optional local images (.png, .jpg, .webp, .svg)
```

Import local islands or images directly from `index.mdx`:
```mdx
import CostCalculator from "./components/CostCalculator.svelte";
import chartImg from "./assets/chart.png";
```

## Frontmatter

Every `index.mdx` starts with YAML frontmatter:

```yaml
---
title: "Quiet NAS cases for the living room"
subtitle: "Three 4-to-6 bay cases tested under 32 dBA, with verified prices."
date: "2026-11-24"
updated: "2026-11-24"
summary: "Side-by-side comparison of three quiet NAS enclosures, noise measurements, and buying caveats."
tags: ["hardware", "nas"]
---
```

Required fields: `title`, `date` (`YYYY-MM-DD`), `summary`. Optional: `subtitle`, `updated` (`YYYY-MM-DD`), `tags` (string array). Pages with 3 or more main sections (`##` headings plus `<Sources>`) or 6 or more `##`/`###` headings automatically get Contents, unless an entry comparison already provides navigation.

## Built-in MDX components

Import from `@components/mdx`:

```mdx
import { Entry, Comparison, Gallery, Table, Callout, StatGrid, Stat, Details, Sources, Tabs, Figure, Carousel } from "@components/mdx";
```

- `<Callout type="note" | "tip" | "warn" title="Optional heading">...</Callout>` — key takeaway or caveat (max 2-3 per page; use `warn` for unverified facts or risks).
- `<StatGrid columns={3}><Stat label="Pick" value="Jonsbo N3" note="$150 at Amazon" />...</StatGrid>` — compact at-a-glance metrics (`columns`: `2`, `3`, or `4`).
- `<Tabs client:load labels={["Option A", "Option B"]}><div>...</div><div>...</div></Tabs>` — interactive tabbed views (also accepts `tabs={[{ label, content }]}`). Always include `client:load` on Svelte islands (`Tabs` and any custom `components/*.svelte`).
- `<Details summary="Methodology and assumptions" open={false}>...</Details>` — collapsible secondary detail.
- `<Figure src="img/3f9a1c2b7d4e.jpg" alt="..." caption="..." credit="..." href="..." [background="paper"] [zoom={false}] [priority] />` — a real image saved with `page image` (see Images below). Never hand-write `src`; paste the line the command prints. Readers tap any Figure to open full screen: zoom, pan, panoramas big. `zoom={false}` only for logos and small marks. `priority` only for an opening photo on the first screen.
- `<Carousel label="Leg 2 photos: Myrdal to Flåm">` wrapping 3–6 `<Figure />` lines — swipeable photo strip (see Carousels below). No `client:load`.
- `<Sources checked="2026-11-24">` wrapping a numbered Markdown list, one line per source: `1. [Title, Publisher](url). What it supports.` Always at the bottom.
- Standard Markdown tables work out of the box (wrapped for mobile horizontal scroll, `tabular-nums`, row headers).
- `<Table compact>` around a Markdown table (blank lines around the table inside) for short summary tables that must fit phones. Add `Table` to the import. Use up to four columns and keep wider tables scrollable.
- What goes in each of these, and what never does: `EDITORIAL.md`.

## Images

Real images make pages much better when they show something words can't: the place, the product, the chart, the map, the logo. Use them; just never as filler.

- **When:** a photo of the actual place/product/thing, a source's chart or map, an official logo for options being compared. For collections and galleries, use one useful image per item, even beyond four items. For articles use 1–4 (a carousel counts as one), each next to the section it illustrates. Skip stock photos, mood images, AI art, and anything decorative.
- **Find a direct image URL** (the file itself, ending in or serving `.jpg`/`.png`/`.webp`/`.gif`/`.avif`, not the page around it):
  - the `og:image` of a source article you read (`agent-browser open <url>` then `agent-browser eval "document.querySelector('meta[property=\"og:image\"]')?.content"`);
  - Wikimedia Commons: open the file page and use the "Original file" link (`upload.wikimedia.org/...`). Originals over 5 MB get refused; use a standard-size copy instead (1280 or 1920 wide): `https://upload.wikimedia.org/wikipedia/commons/thumb/<a>/<ab>/<File>/1920px-<File>`;
  - official press kits / media pages of the venue, company, or agency.
- **Save it into the page** (downloads to `pages/<slug>/img/`, served from this site so the CSP stays strict and readers aren't tracked):
  ```bash
  page image <slug> "<direct-image-url>" --alt "What the image shows" --credit "Creator / source" --href "<original source page>" [--caption "One short useful fact"] [--background paper]
  ```
  It refuses non-images, SVG, files over 5 MB, and private addresses, downsizes huge files, and prints the `<Figure ... />` line to paste. Add `Figure` to the page's `@components/mdx` import.
- **Check the image itself before using it.** Open actual image. Confirm place, season, product version, or data period. Use only if it helps reader decide. Alt says what reader needs to see. Chart or map: put takeaway in nearby text if labels too small on phone. Caption adds one short useful fact; omit if surrounding text already does that job. Credit creator and link original source page, with license where required.
- Transparent image with dark labels or lines (maps, logos, diagrams)? Add `--background paper` so it sits on a light surface in dark mode too.
- Panorama (2:1 or wider)? Readers open it full screen to pan, so save a big copy: Wikimedia `/thumb/` at 3840px, or the original. `page image` warns when its short edge is under 700px.
- If the command fails, try another source or leave the image out; never link remote images.

### Carousels

- Use up to three carousels per report. Keep them where several views explain something a single photo cannot. For other sections, choose one representative photo or omit it.
- 3–6 genuinely different views of one place or thing. Never filler. Same view twice: cut one.
- Every slide: verified, relevant photo saved with `page image`, real alt, credit with link. Same checks as single images.
- Captions and credits follow `EDITORIAL.md` (Images): standalone, one sentence under 100 characters, creator + license + link on the image, never in Sources.
- Only `<Figure />` lines inside. `label` says what slides show, for screen readers.
  ```mdx
  <Carousel label="Nærøyfjord from the boat">
  <Figure src="img/…" alt="…" caption="…" credit="…" href="…" />
  <Figure src="img/…" alt="…" caption="…" credit="…" href="…" />
  <Figure src="img/…" alt="…" caption="…" credit="…" href="…" />
  </Carousel>
  ```
- Similar shapes: slides share one frame. Panorama or tall shot among landscapes shows small; build warns. Give it own `<Figure>` if full view matters.
- Use template `<Carousel>`, `<Tabs>`, `<Figure>`. Never write page-local components for UI the template owns (carousels, galleries, tabs, accordions). `page lint <slug>` (and `build`) warns on carousels over 8 slides, over 3 per page, photos filling under 70% of the frame, or a page-local carousel.

## Sourcing and content rules

- Every fact, price, spec, date, and URL must come from a source you actually read during this job.
- State check dates for prices, availability, and anything that changes.
- Mark anything unconfirmed explicitly with `<Callout type="warn" title="Not verified">`.
- Quote each claim at the scope its source states (`EDITORIAL.md`, Claim precision).
- Never load external scripts, stylesheets, fonts, iframes, or remote image URLs (`page build` rejects them and production CSP blocks them). Save images with `page image` instead.
- Never make network calls from Svelte islands (`connect-src 'none'` in production CSP).
- Never put secrets, tokens, or unrelated private details on a page.

## Required workflow

1. **Check existing pages and write/edit factual draft**: Run `page list` first. If a page on the topic already exists (or the prompt specifies an existing slug), edit `pages/<slug>/index.mdx` in place (updating `updated: "YYYY-MM-DD"`). Otherwise scaffold with `page init <slug> --title "..." --layout <name>`. Save the request you were given, word for word, as `pages/<slug>/.brief.md` (a dotfile, never built) and append follow-ups. Follow the chosen layout in `EDITORIAL.md`. Keep articles around 400–900 words (up to ~1,200 words for multi-claim fact-checks), collections as short as the requested coverage permits. Use `<Details>` for raw IDs/methodology, `<Sources>`, and any custom Svelte 5 island in `components/`. Answer the editorial self-check before moving on.
2. **Run two-stage editorial polish**:
   ```bash
   page polish <slug>
   ```
   This runs two fresh subagent passes (`unslop`, then this bot's voice pass) on a staged `.polish-stage.mdx` copy while preserving `.draft.mdx` and `.unslop.mdx` backups and verifying frontmatter/imports/MDX integrity (leaving `index.mdx` untouched on any error or timeout).
3. **Run the editorial review** (after polish, so it also catches anything polish broke):
   ```bash
   page review <slug>
   ```
   A fresh reviewer reads `.brief.md` and the polished page, verifies the two decisions the reader will act on (current lineup and full prices, itinerary routes, thresholds), spot-checks the riskiest claims against their cited URLs, reviews the copy against `EDITORIAL.md`, and prints `DECISIONS`, numbered `MUST FIX` and `NICE TO FIX` findings, and `SPOT CHECKS`. It never edits the page.
4. **Fix every MUST FIX yourself** in `index.mdx`, and NICE TO FIX where cheap. Fix from your sources only: never invent a fact, number, date or URL to satisfy a finding. If a claim can't be supported, cut it or mark it `<Callout type="warn" title="Not verified">`. A missing current model or a broken route means research it, not paper over it. Don't re-run polish.
   Then reread the final page against `.brief.md`. For each requested decision, write down the one action the reader should take and its source, and confirm the subtitle, lead, share summary (`summary`), decision table, and action section all give that same answer. For time-sensitive actions (sales, bookings, cutoffs), open the purchase or booking link and confirm the exact date with time zone, the configuration, and the cutoff.
5. **Lint, build and validate**:
   ```bash
   page lint <slug>
   page build <slug>
   ```
   `lint` prints `WARN` lines for the mechanical rules in `EDITORIAL.md` (lead first, captions, credits, stat notes, summary length, table headings, Sources links and dates) and carousel fit. Fix each one or have a reason not to. `build` repeats them, syncs `pages/` into the site, runs `astro build` with the user's base path, checks for external asset leaks and size limits, and prints `BUILT <slug> -> ...`.
6. **Visually inspect with exact-parity local preview** (when `agent-browser` is available; otherwise skip to 7):
   ```bash
   page preview <slug> --daemon
   ```
   Open the printed `PREVIEW_URL` in `agent-browser`:
   - Check desktop (`1280x800`), tablet (`768x1024`) and mobile (`390x844`) for overflow, broken tables, or awkward layout. For a collection, the first title and image should be visible on the laptop. Check the longest title, score and metadata, and make sure the phone description uses the full width.
   - Expand the comparison, follow a title, and open a cover. Confirm the correct entry, full-size image and attribution. Check touch targets, keyboard focus and readable contrast in both themes.
   - At `320` wide, check the first screen and the widest table. If an optional opening stat pushes the lead image or the first useful decision off screen, keep it only when it changes what the reader does.
   - Toggle dark mode (`#theme-toggle`) and verify contrast and custom islands look right in both light and dark themes.
   - Interact with any `<Tabs>`, `<Carousel>`, or custom Svelte island and check `agent-browser console` / `agent-browser errors` for **zero** console or CSP errors.
   - Fix anything broken and re-run `page build <slug>` if needed.
   - Always clean up before finishing (if you opened a named `--session "$S"`, close that exact session):
     ```bash
     agent-browser close
     # or, when using a named session:
     # agent-browser --session "$S" close
     page preview-stop
     ```
7. **Report back**: If you have `publish_page` (a tool or a command), call it with the slug first; it refuses a page that isn't built or changed since its build, so rebuild and call it again. Your final response is only `Built slug: <slug>`, `TL;DR: <headline verdict or number, under 20 words>`, and `Decision needed: <under 20 words>` if the user must act, plus `Address: <url>` when you published it. No breakdown, lists, or sources: the page holds them, and the front agent shares just the link and TL;DR.

## Progress updates (keep internal steps invisible)

Never mention internal page-building or verification steps (`page`, `polish`, `review`, `lint`, `unslop`, the voice pass, Astro, MDX, `preview`, `agent-browser`, or checking desktop/mobile/light/dark/console/CSP) in `report_progress` or any user-facing status updates. At most send one plain user-facing progress note when switching from research to building the page (e.g. `"Building a comparison page for you"`), then stay quiet through polish, review, fixes, build, and visual checks until returning the final slug.
