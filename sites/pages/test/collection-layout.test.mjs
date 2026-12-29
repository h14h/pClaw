// Run with npm test in sites/pages after page setup. Build real MDX with both
// brands without syncing, deleting or publishing anything in a bot's workspace.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const template = join(import.meta.dirname, "..");
const intro = `---
title: "Reading list"
subtitle: "Start with North."
date: "2026-12-01"
summary: "Three books about the city."
---

import { Figure, Table, Sources, Callout, StatGrid, Stat } from "@components/mdx";
`;
const sources = `<Sources checked="2026-12-01">
1. [The library](https://library.example/). Books and covers.
</Sources>`;
const books = ["North", "East", "West"];
const image = (name) => `<Figure src="img/cover.gif" alt="Cover of ${name}" credit="Library" href="https://library.example/#${name}" />`;
const table = `<Table compact>

| Book | Total |
| --- | --- |
| [West](#west) | 7 |
| [North](#north) | 9 |
| [East](#east) | 8 |

</Table>`;
const entries = books.map((name) => `### ${name}

City · 1990

${image(name)}

Text for *${name}*.

- **Story (4 / 5):** The [first chapter](https://library.example/chapter) is fast.
- **Depth (3 / 5):** A short history.`).join("\n\n");
const list = `<Callout type="warn">Keep this warning visible.</Callout>

<StatGrid columns={2}><Stat label="Books" value="3" note="Library editions" /></StatGrid>

<Callout type="note" title="How scores work">Two ratings.</Callout>

## All books at a glance

Follow a title to jump to the book.

${table}

## Books

${entries}`;

test("both sites render explicit and existing collections while leaving primary tables and prose alone", (t) => {
  const work = mkdtempSync(join(tmpdir(), "pages-layout-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const site = join(work, "site");
  mkdirSync(site);
  for (const file of ["src", "brands", "lib", "package.json", "tsconfig.json", "astro.config.mjs", "svelte.config.js"]) {
    cpSync(join(template, file), join(site, file), {
      recursive: true, filter: (path) => path !== join(template, "src/content/pages"),
    });
  }
  symlinkSync(join(template, "node_modules"), join(site, "node_modules"), "dir");
  const draft = (slug, body) => {
    const dir = join(work, "pages", slug);
    mkdirSync(join(dir, "img"), { recursive: true });
    writeFileSync(join(dir, "img/cover.gif"), Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"));
    writeFileSync(join(dir, "index.mdx"), [intro, body, sources].join("\n\n"));
  };
  draft("existing", list);
  draft("primary", list.replace("All books at a glance", "Which edition to buy").replace("<Figure ", "<Figure inlineCredit "));
  draft("prices", list.replace("| 7 |", "| $7 |"));
  draft("numbers", list.replace("| Total |", "| Price | Score |").replace("| --- | --- |", "| --- | --- | --- |").replace(/\) \| (\d) \|/g, ") | 100 | $1 |"));
  draft("repeated", list.replace("#north", "#west"));
  draft("partial", list.replace("| [East](#east) | 8 |", ""));
  draft("incomplete-nav", list.replace(table, `<Comparison summary="Compare titles">\n\n${table.replace("#east", "#other")}\n\n</Comparison>`));
  draft("article", `One paragraph.\n\n## A single photo\n\n${image("North")}\n\nText for one illustration.\n\n## Next steps\n\nThe end.`);
  draft("new", `import { Entry, Comparison, Gallery } from "@components/mdx";

<Comparison summary="Compare titles">

${table}

</Comparison>

## Books

${books.map((name) => `<Entry score="9 / 10">\n\n### ${name}\n\n${image(name)}\n\n- A plain list item\n- Another item\n\n</Entry>`).join("\n\n")}

<Gallery>
${image("North")}
${image("East")}
</Gallery>`);

  for (const brand of ["pinchy", "grug"]) {
    const pageCli = (...args) => execFileSync(process.execPath, [join(template, "bin/page.mjs"), ...args], {
      env: { ...process.env, PAGES_CONFIG: join(work, "none"), PAGES_BRAND: brand, PAGES_WORK_DIR: work, PAGES_SITE_DIR: site, PAGES_CODE: "test" },
      stdio: "pipe",
    });
    // Follow a worker from the real starter to the built page. Retaining the
    // insertion comments must not separate a cover from its title.
    const slug = "starter-" + brand;
    pageCli("init", slug, "--layout", "collection");
    const starter = join(work, "pages", slug);
    const file = join(starter, "index.mdx");
    cpSync(join(work, "pages/existing/img"), join(starter, "img"), { recursive: true });
    writeFileSync(file, readFileSync(file, "utf8").replace(/\{\/\* Paste .*?\*\/\}/g, (comment) => comment + "\n\n" + image("Cover")));
    pageCli("build");
    const html = (slug) => readFileSync(join(site, "dist", slug, "index.html"), "utf8");
    assert.equal(html(slug).match(/<\/header><figure /g)?.length, 2);
    assert.match(html(slug), /<summary>Compare the choices<\/summary>/);
    assert.match(html(slug), /<h3 id="first-choice">First choice<\/h3>/);
    const original = html("existing");
    const fresh = html("new");
    for (const page of [original, fresh]) {
      assert.equal(page.match(/class="entry-layout"/g)?.length, 3);
      assert.doesNotMatch(page, /aria-label="Contents"/);
      assert.match(page, /<details class="comparison" data-comparison><summary>/);
      for (const book of books) {
        assert.ok(page.includes(`href="#${book.toLowerCase()}"`));
        assert.ok(page.includes(`<h3 id="${book.toLowerCase()}">${book}</h3>`));
      }
      assert.match(page, /<figcaption hidden/);
      assert.match(page, /href="https:\/\/library.example\/#North"[^>]*data-credit/);
      assert.match(page, /Images from <a href="https:\/\/library.example\/">Library<\/a>/);
    }
    assert.match(original, /Keep this warning visible[\s\S]+<details[^>]*><summary><h2 id="all-books-at-a-glance">/);
    assert.match(original, /<\/table>[\s\S]+How scores work[\s\S]+<\/details>/);
    assert.match(original, /<dd[^>]*><span[^>]*>3<\/span><span[^>]*>Library editions<\/span><\/dd>/);
    assert.match(original, /<dl class="entry-ratings">.*<a href="https:\/\/library.example\/chapter">first chapter<\/a>/);
    assert.deepEqual([...original.matchAll(/class="entry-score[^"]*">([^<]+)/g)].map((m) => m[1]), ["Total 9", "Total 8", "Total 7"]);
    assert.match(fresh, /<summary>Compare titles<\/summary>/);
    assert.match(fresh, /<li>A plain list item<\/li>/);
    assert.match(fresh, /class="gallery @container"/);
    assert.doesNotMatch(html("primary"), /data-comparison|<figcaption hidden/);
    assert.match(html("primary"), /<table>/);
    assert.match(html("incomplete-nav"), /aria-label="Contents"/);
    for (const slug of ["prices", "numbers", "partial", "repeated"]) {
      assert.doesNotMatch(html(slug), /data-comparison|class="entry-score/);
      assert.match(html(slug), /aria-label="Contents"/);
    }
    assert.doesNotMatch(html("article"), /class="entry-layout"/);
    assert.match(html("article"), /aria-label="Contents"/);
  }
});
