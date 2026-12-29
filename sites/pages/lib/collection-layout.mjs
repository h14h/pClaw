// Work on top-level MDX blocks before Astro assigns heading IDs. Keep the
// original nodes (including formatting, links, and Figure attributes) intact.
const is = (node, name) => node?.type === "mdxJsxFlowElement" && node.name === name;
const attribute = (node, name) => node.attributes.find((a) => a.name === name);
const element = (name, children, attrs = {}) => ({
  type: "mdxJsxFlowElement", name, children,
  attributes: Object.entries(attrs).map(([name, value]) => ({ type: "mdxJsxAttribute", name, value })),
});
const text = (node) => node.value ?? node.children?.map(text).join("") ?? "";
const title = (node) => text(node).replaceAll("’", "'").trim();
const heading = (node) => node?.type === "heading" && [2, 3].includes(node.depth);
const literal = (value) => ({ type: "text", value });
const numericScore = /^\d+(?:\.\d+)?(?:\s*\/\s*\d+)?$/;
const scoreColumn = (label, i) => i > 0 && /^(score|total|rating)$/i.test(label);

// A name alone or a set of numeric ratings can be a secondary index.
// A price might just be a number, so check the headers as well.
export function isRanking(headers, rows) {
  if (headers.length === 1) return true;
  return headers.some(scoreColumn)
    && !headers.some((label) => /\b(prices?|costs?|fees?|deals?|offers?|deadline|ends?|dates?|usd|eur|gbp)\b|[$£€]/i.test(label))
    && rows.every((row) => row.length === headers.length && row.slice(1).every((value) => numericScore.test(value)));
}

// A list of consistently labelled ratings becomes a definition list. Preserve
// links and emphasis in the explanations. Anything else stays a normal list.
function ratings(node) {
  if (node.type !== "list" || node.ordered || node.children.length < 2) return node;
  const pairs = [];
  for (const item of node.children) {
    if (item.checked != null || item.children.length !== 1 || item.children[0].type !== "paragraph") return node;
    const [term, ...explanation] = item.children[0].children;
    if (term?.type !== "strong" || term.children.length !== 1 || term.children[0].type !== "text" || !explanation.length) return node;
    const match = /^(.{1,32}) \((\d+(?:\.\d+)?\s*\/\s*\d+)\):$/.exec(term.children[0].value);
    if (!match) return node;
    pairs.push(
      element("dt", [literal(match[1] + " "), element("span", [literal(match[2])])]),
      element("dd", explanation),
    );
  }
  return element("dl", pairs, { class: "entry-ratings" });
}

// Only consolidate identical attribution from a single document already
// listed in Sources. Each full-size viewer still uses its own deep link.
function sharedCredit(nodes, items, ctx) {
  const sources = nodes.find((node) => is(node, "Sources"));
  if (!sources || items.length < 3) return false;
  const images = items.map(({ node }) => node.children.find((child) => is(child, "Figure")));
  if (images.some((photo) => !photo || attribute(photo, "inlineCredit") || attribute(photo, "zoom"))) return false;
  const credits = new Set(images.map((photo) => attribute(photo, "credit")?.value));
  const urls = new Set(images.map((photo) => {
    const href = attribute(photo, "href")?.value;
    return typeof href === "string" ? href.split("#")[0] : undefined;
  }));
  const [credit] = credits;
  const [url] = urls;
  if (credits.size !== 1 || urls.size !== 1 || !url || !credit || typeof credit !== "string") return false;
  const cites = (node) => node.type === "link" ? node.url === url : node.children?.some(cites);
  if (!cites(sources)) return false;
  ctx.setAttribute(sources, "imageCredit", credit);
  ctx.setAttribute(sources, "imageSource", url);
  return true;
}

// A normal heading, optionally a metadata line, a Figure, and the explanation.
// Only infer runs of siblings. A one-off illustration, a carousel, a rich
// interactive section or an opening priority photo keeps its own layout.
function candidate(nodes, start) {
  if (!heading(nodes[start])) return;
  let i = start + 1;
  const hasMetadata = nodes[i]?.type === "paragraph" && text(nodes[i]).includes("·");
  if (hasMetadata) i++;
  else if (nodes[start].depth === 2) return;
  if (!is(nodes[i], "Figure") || attribute(nodes[i], "priority") || attribute(nodes[i], "background")) return;
  i++;
  if (nodes[i]?.type !== "paragraph") return;
  while (["paragraph", "list"].includes(nodes[i]?.type)) i++;
  if (is(nodes[i], "Figure")) return;
  return i;
}

function entries(nodes) {
  const found = [];
  for (let i = 0; i < nodes.length;) {
    if (is(nodes[i], "Entry")) {
      // A draft may still have a JSX comment at the image insertion point.
      const { attributes } = nodes[i];
      const children = nodes[i].children.filter((child) =>
        child.type !== "mdxFlowExpression" || child.value.replace(/\/\*[\s\S]*?\*\//g, "").trim());
      found.push({ start: i, end: i + 1, node: { ...element("Entry", children), attributes } });
      i++;
      continue;
    }
    const run = [];
    const { depth } = nodes[i];
    while (nodes[i]?.depth === depth) {
      const end = candidate(nodes, i);
      if (!end) break;
      run.push({ start: i, end, node: element("Entry", nodes.slice(i, end)) });
      i = end;
    }
    if (run.length >= 2) found.push(...run);
    if (!run.length) i++;
  }
  return found;
}

// Only fold a complete jump index, never a buying table just because it's long.
// An index has one local link per entry and the same distinct names. A heading
// and short explanation belonging to that table travel with it.
function jumpIndex(nodes, items) {
  if (items.length < 3) return;
  const names = new Set(items.map(({ node }) => title(node.children[0])));
  if (names.size !== items.length) return;
  const first = items[0].start;
  for (let i = 0; i < first; i++) {
    const block = nodes[i];
    const table = is(block, "Table") && block.children.length === 1 ? block.children[0] : block;
    if (table.type !== "table" || table.children.length !== items.length + 1) continue;
    const [columns, ...rows] = table.children;
    const labels = columns.children.map(title);
    if (!isRanking(labels, rows.map((row) => row.children.map(text)))) continue;
    const score = labels.findIndex(scoreColumn);
    const matches = new Map();
    const targets = new Set();
    for (const row of rows) {
      const [name] = row.children;
      const link = name?.children[0];
      if (link?.type !== "link" || name.children.length !== 1 || !/^#.+/.test(link.url) || !names.has(title(link))) break;
      targets.add(link.url);
      matches.set(title(link), score < 0 ? "" : text(row.children[score]));
    }
    if (matches.size !== items.length || targets.size !== items.length) continue;
    let start = nodes[i - 1]?.type === "paragraph" ? i - 2 : i - 1;
    if (!heading(nodes[start]) || !/\b(at a glance|index|jump to)\b/i.test(title(nodes[start]))) continue;
    const summary = element("summary", [nodes[start]]);
    const intro = nodes.slice(start + 1, i);
    const notes = [];
    // A scoring key and optional opening statistics can otherwise take up
    // a whole screen above the index. Warnings and recommendations stay out.
    const previous = nodes[start - 1];
    if (is(previous, "Callout") && attribute(previous, "type")?.value === "note"
      && /scor|rating|method|ranking/i.test(attribute(previous, "title")?.value ?? "")) {
      notes.unshift(previous);
      start--;
    }
    if (is(nodes[start - 1], "StatGrid")) notes.unshift(nodes[--start]);
    return {
      start, end: i + 1, matches,
      node: element("Comparison", [summary, ...intro, block, ...notes]),
      label: score < 0 ? "" : title(columns.children[score]),
    };
  }
}

export const collectionLayout = {
  name: "collection-layout",
  before(root, ctx) {
    const nodes = root.children;
    const items = entries(nodes);
    if (!items.length) return;
    if (items.some(({ node }) => !heading(node.children[0]))) {
      throw new Error("<Entry> needs a Markdown ## or ### heading first.");
    }
    const index = jumpIndex(nodes, items);
    const grouped = sharedCredit(nodes, items, ctx);
    for (const { node } of items) {
      const [name, ...rest] = node.children;
      const score = index?.matches.get(title(name));
      if (score && !attribute(node, "score")) {
        node.attributes = [...node.attributes, { type: "mdxJsxAttribute", name: "score", value: index.label + " " + score }];
      }
      const head = [name];
      if (rest[0]?.type === "paragraph" && is(rest[1], "Figure")) head.push(rest.shift());
      const photo = is(rest[0], "Figure") ? rest.shift() : undefined;
      const parts = [element("header", head)];
      if (photo) {
        const figure = element("Figure", photo.children, grouped ? { inEntry: null, groupedCredit: null } : { inEntry: null });
        figure.attributes.unshift(...photo.attributes);
        parts.push(figure);
      }
      node.children = [...parts, element("div", rest.map(ratings))];
    }
    for (const { start, end, node } of index ? [index, ...items] : items) {
      ctx.replaceNode(nodes[start], node);
      for (let i = start + 1; i < end; i++) ctx.removeNode(nodes[i]);
    }
  },
};
