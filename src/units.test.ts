import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { splitMessage, statusMessage } from "./channels/discord.ts";
import { dissolvingStatus, readAssistantReply, replyCollector } from "./delivery.ts";
import { HostCircuitBreaker } from "./circuit-breaker.ts";
import { classifyModelError, describeModelError, statusExamples, statusLines, usableStatus } from "./status-lines.ts";
import { serviceNote } from "./dashboard/views.ts";
import { nextOccurrence } from "./extensions/follow-ups.ts";
import { Notes, notesView } from "./extensions/notes.ts";
import { applyCleanup, cleanupInput, parseCleanup } from "./notes-cleanup.ts";
import { quickSearchExtension } from "./extensions/quick-search.ts";
import { isEmoji } from "./extensions/reactions.ts";
import { search } from "./extensions/recall.ts";
import { checkPage } from "./pages.ts";
import { discordChecks } from "./prose-lab/checks.ts";
import { findInPage, pageWindow, readPage, search as webSearch } from "./search.ts";
import { stamp, utcOffset } from "./time.ts";

test("stamp gives weekday, local time, zone, and offset", () => {
	const at = Date.parse("2026-10-02T16:41:00Z");
	assert.equal(stamp(at, "America/Los_Angeles"), "Fri 2026-10-02 09:41 (America/Los_Angeles, UTC-07:00)");
	assert.equal(utcOffset(at, "UTC"), "UTC+00:00");
});

test("daily follow-ups keep their wall-clock time across a DST change", () => {
	// 9:00 on Sat Oct 31 2026 in Los Angeles is PDT; DST ends Nov 1, so the next 9:00 is PST.
	const due = Date.parse("2026-10-31T09:00:00-07:00");
	const next = nextOccurrence(due, "daily", "America/Los_Angeles");
	assert.equal(new Date(next).toISOString(), "2026-11-01T17:00:00.000Z");
	assert.equal(nextOccurrence(due, "weekly", "UTC") - due, 7 * 24 * 60 * 60 * 1000);
});

test("splitMessage keeps chunks under the limit and prefers paragraph breaks", () => {
	const text = `${"a".repeat(1500)}\n\n${"b".repeat(1500)}`;
	const chunks = splitMessage(text);
	assert.deepEqual(chunks, ["a".repeat(1500), "b".repeat(1500)]);
	assert.ok(splitMessage("x".repeat(4500)).every((chunk) => chunk.length <= 2000));
	assert.deepEqual(splitMessage("short"), ["short"]);
});

test("notes add and forget lines", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-notes-"));
	try {
		const notes = new Notes(join(dir, "notes.md"));
		notes.add("Likes oat milk");
		notes.add("Partner is Sam\nmet in 2019");
		assert.equal(notes.read(), "- Likes oat milk\n- Partner is Sam met in 2019\n");
		assert.deepEqual(notes.remove("oat"), ["- Likes oat milk"]);
		assert.equal(notes.read(), "- Partner is Sam met in 2019\n");
		assert.deepEqual(notes.remove(""), []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("one run becomes one message: the answer wins over text said around tool calls", () => {
	const { take: collect, flush } = replyCollector();
	assert.equal(collect({ kind: "interim", text: "I'll check." }), undefined);
	assert.equal(collect({ kind: "final", text: "checking now.", silent: false }), "checking now.");
	// With no answer, the interim text goes out instead of nothing.
	collect({ kind: "interim", text: "saved that." });
	assert.equal(collect({ kind: "final", silent: false }), "saved that.");
	// NO_REPLY suppresses short chatter, including on follow-ups and worker reports.
	collect({ kind: "interim", text: "hm" });
	assert.equal(collect({ kind: "final", silent: true }), undefined);
	assert.equal(collect({ kind: "final", text: "fresh run", silent: false }), "fresh run");
	// A run that ends right after a tool call (delegate) sends what was written with the call.
	collect({ kind: "interim", text: "on it, back in a few" });
	assert.equal(flush(), "on it, back in a few");
	assert.equal(flush(), undefined);
});

test("a substantive answer alongside tools survives a short final or NO_REPLY", () => {
	const answer = "The walnut N4 is $135 for the case alone. It fits six drives, but you still need the motherboard, power supply, and disks. I'd price the whole build before buying it.";
	for (const final of [undefined, "done, notes updated", "NO_REPLY"]) {
		const collector = replyCollector();
		collector.take({ kind: "interim", text: "I'll check." });
		collector.take({ kind: "interim", text: answer });
		collector.take({ kind: "interim", text: "saving that" });
		assert.equal(
			collector.take({ kind: "final", ...(final === undefined || final === "NO_REPLY" ? {} : { text: final }), silent: final === "NO_REPLY" }),
			final === "done, notes updated" ? `${answer}\n\n${final}` : answer,
		);
		assert.equal(collector.flush(), undefined);
		assert.equal(collector.take({ kind: "final", silent: true }), undefined);
	}
	const collector = replyCollector();
	collector.take({ kind: "interim", text: answer });
	assert.equal(collector.take({ kind: "final", text: answer.slice(0, 42), silent: false }), answer);
	collector.take({ kind: "interim", text: answer });
	const final = "The N4 fits six drives. The $135 buys the case only, so budget separately for the board, PSU, and disks.";
	assert.equal(collector.take({ kind: "final", text: final, silent: false }), final);
});

test("a failed model request is held until the run ends, and anything after it replaces it", () => {
	const busy = { kind: "error" as const, text: "(busy)", failure: { kind: "busy" as const, detail: "high demand" } };
	const collector = replyCollector();
	// Retries that fail and then succeed say only the answer.
	assert.equal(collector.take(busy), undefined);
	assert.equal(collector.take(busy), undefined);
	assert.equal(collector.take({ kind: "final", text: "here's the answer", silent: false }), "here's the answer");
	assert.equal(collector.flush(), undefined);
	// Out of retries: one error, once.
	collector.take(busy);
	collector.take(busy);
	assert.equal(collector.heldError(), busy);
	assert.equal(collector.flush(), "(busy)");
	assert.equal(collector.flush(), undefined);
	assert.equal(collector.heldError(), undefined);
	// What was said before a failure still goes out with it.
	collector.take({ kind: "interim", text: "on it" });
	collector.take(busy);
	assert.equal(collector.flush(), "on it\n\n(busy)");
	// A retry that goes on to call tools drops the error.
	collector.take(busy);
	collector.take({ kind: "interim", text: "checking" });
	assert.equal(collector.flush(), "checking");
});

test("model errors read as one plain line, not the provider's JSON", () => {
	const gemini = JSON.stringify({
		error: {
			message: JSON.stringify({ error: { code: 503, message: "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.", status: "UNAVAILABLE" } }, null, 2),
			code: 503,
			status: "Service Unavailable",
		},
	});
	assert.equal(classifyModelError(gemini).kind, "busy");
	assert.equal(describeModelError(gemini), "AI provider's overloaded, so I've stopped retrying. Send that again in a minute.");
	assert.equal(classifyModelError("429 Too Many Requests").kind, "busy");
	const quota = JSON.stringify({ error: { code: 429, message: "You exceeded your current quota, please check your plan and billing details.", status: "RESOURCE_EXHAUSTED" } });
	assert.equal(classifyModelError(quota).kind, "quota");
	assert.equal(
		describeModelError(quota),
		"My AI provider account is out of quota, so I can't answer until that's fixed. (You exceeded your current quota, please check your plan and billing details.)",
	);
	assert.equal(describeModelError('400 {"error":{"message":"Invalid  tool\\nschema"}}'), "Something went wrong on my end. Send that again in a minute. (Invalid tool schema)");
	assert.equal(classifyModelError("socket hang up").detail, "socket hang up");
	assert.equal(classifyModelError(undefined).detail, "unknown error");
	assert.equal(classifyModelError("x".repeat(500)).detail.length, 200);
});

test("a dissolving status puts each line up before taking the last one down, and clears to nothing", async () => {
	const calls: string[] = [];
	let id = 0;
	const status = dissolvingStatus(
		async (text) => {
			calls.push(`post ${++id} ${text}`);
			return id;
		},
		async (gone) => void calls.push(`remove ${gone}`),
	);
	await status("one");
	await status("two");
	await status(undefined);
	await status(undefined);
	assert.deepEqual(calls, ["post 1 one", "post 2 two", "remove 1", "remove 2"]);
	// On Discord a status line never notifies or mentions anyone.
	assert.deepEqual(statusMessage("brain busy <@1> @everyone"), {
		content: "brain busy <@1> @everyone",
		flags: 4096,
		allowedMentions: { parse: [] },
	});
});

test("a status line is used only when it means what the plain one does", () => {
	const busy = { kind: "busy" as const, detail: "" };
	const quota = { kind: "quota" as const, detail: "" };
	for (const line of ["Brain provider overloaded, will try again soon.", "AI provider still swamped. I'll retry in a few seconds.", "overloaded. i'll retry in a sec."]) {
		assert.ok(usableStatus(line, busy, true), line);
	}
	for (const line of [
		"Overloaded. Try again in a sec.", // asks them to retry while it's retrying
		"Provider's back up and I'm here.",
		"Sorry. My brain's jammed. Send it again in a minute.",
		"Overload. Retry shortly. (5 words)",
		"Status: I'll retry.",
		"AI server overloaded. Retrying now. A few seconds. Done?",
		"AI server too busy. Retrying now. A few seconds. |",
		"my apologies — let me rephrase that: i'm still overloaded on my side, so i'll just handle this on my own in a sec.",
		"My AI provider is still overloaded. I'll retry on my own in a few seconds, nothing for you to do. (but I already said that) — no, here's a fresh line:",
	]) {
		assert.ok(!usableStatus(line, busy, true), line);
	}
	assert.ok(usableStatus("Provider's still buried, so I gave up. Send it again in a minute.", busy, false));
	assert.ok(usableStatus("the ai provider's still overloaded, so i've stopped retrying. just send that again in a minute.", busy, false));
	assert.ok(!usableStatus("Overloaded again. Give it a minute. I'll retry when free.", busy, false));
	assert.ok(!usableStatus("Still overloaded. Trying again in a sec.", busy, false));
	assert.ok(!usableStatus("ai's provider's still overloaded, so i've stopped retrying—send it again in a minute.", busy, false));
	assert.ok(usableStatus("My AI provider ran out of quota. Can't answer until fixed.", quota, false));
	assert.ok(!usableStatus("Quota's out. Send it again in a minute.", quota, false));
});

test("status lines come from the local model when they're usable, and the plain line otherwise", async () => {
	/** Each request's candidates, in order; a missing one is empty (unusable). */
	const batches: string[][] = [];
	const requests: unknown[] = [];
	const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { n?: number };
		requests.push(body);
		const batch = batches.shift() ?? [];
		const choices = Array.from({ length: body.n ?? 1 }, (_, index) => ({ message: { content: batch[index] ?? "" } }));
		return new Response(JSON.stringify({ choices }));
	}) as typeof fetch;
	const breaker = new HostCircuitBreaker();
	const lines = statusLines({ url: "http://status.test:8091/v1", voice: () => "You are Grug.", breaker, fetchFn });
	const busy = { kind: "busy" as const, detail: "high demand" };

	// Of the usable candidates, the one furthest from the plain line wins: the near-copy loses to the rewrite.
	batches.push(["AI provider's overloaded. I'll retry on my own in a few seconds.", "Brain provider overloaded, will try again soon.", "Status: overloaded (5 words)"]);
	assert.equal(await lines.write(busy, { retrying: true }), "Brain provider overloaded, will try again soon.");
	const body = requests[0] as { messages: { role: string; content: string }[]; n: number; logit_bias?: unknown; chat_template_kwargs?: unknown };
	assert.equal(body.messages[0]?.content, "You are Grug.");
	assert.match(body.messages[1]?.content ?? "", /I'll retry on my own in a few seconds/);
	// All candidates come from one request; thinking and its tags are the server's to turn off.
	assert.equal(requests.length, 1);
	assert.equal(body.n, 4);
	assert.equal(body.chat_template_kwargs, undefined);
	assert.equal(body.logit_bias, undefined);

	// The next line starts from a different plain line, and one that echoes the last line is a repeat.
	const earlier = ["Brain provider overloaded, will try again soon."];
	batches.push(["Try again in a sec.", "Brain provider still overloaded, will try again soon."]);
	assert.equal(await lines.write(busy, { retrying: true, earlier }), "Still overloaded. I'm trying again shortly.");
	assert.match(JSON.stringify(requests.at(-1)), /Still overloaded\. I'm trying again shortly/);
	assert.match(JSON.stringify(requests.at(-1)), /Your last line was/);
	batches.push(["Still swamped. Giving it another shot."]);
	assert.equal(await lines.write(busy, { retrying: true, earlier: [...earlier, "x"] }), "Still swamped. Giving it another shot.");
	assert.match(JSON.stringify(requests.at(-1)), /The provider is still swamped/);

	// A final line keeps the provider's words for errors that aren't load.
	batches.push(["Something broke on my end. Send that again in a minute."]);
	assert.equal(
		await lines.write({ kind: "other", detail: "Invalid tool schema" }, { retrying: false }),
		"Something broke on my end. Send that again in a minute. (Invalid tool schema)",
	);

	// Down: plain lines, and the host is skipped for a while instead of waited on every time.
	const down = statusLines({ url: "http://status.test:8091/v1", voice: () => undefined, breaker, fetchFn: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
	assert.equal(await down.write(busy, { retrying: false }), "AI provider's overloaded, so I've stopped retrying. Send that again in a minute.");
	assert.ok(breaker.isOpen("http://status.test:8091/v1"));
	// Unconfigured: plain lines, still varied.
	const plain = statusLines({ voice: () => undefined });
	assert.equal(await plain.write(busy, { retrying: true }), "AI provider's overloaded. I'll retry on my own in a few seconds.");
	assert.equal(await plain.write(busy, { retrying: true, earlier: ["a"] }), "Still overloaded. I'm trying again shortly.");
	assert.equal(await plain.write(busy, { retrying: false, earlier: ["a"] }), "AI provider's still overloaded, so I've stopped retrying. Send that again in a minute.");
});

test("a bot's status.md examples go to the small model as rewrites it already made", async () => {
	const file = `# Status line examples

Some prose about the file, which isn't an example.

The deploy failed because the disk is full.
→ Deploy dead. Disk full.

Your package is delayed.
-> Package late.
`;
	assert.deepEqual(statusExamples(file), [
		["The deploy failed because the disk is full.", "Deploy dead. Disk full."],
		["Your package is delayed.", "Package late."],
	]);
	assert.deepEqual(statusExamples(undefined), []);
	let sent: { role: string; content: string }[] = [];
	const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
		sent = (JSON.parse(String(init?.body)) as { messages: typeof sent }).messages;
		return new Response(JSON.stringify({ choices: [{ message: { content: "Brain busy. Retrying soon." } }] }));
	}) as typeof fetch;
	const lines = statusLines({ url: "http://status.test:8091/v1", voice: () => "You are Grug.", examples: () => file, fetchFn });
	assert.equal(await lines.write({ kind: "busy", detail: "" }, { retrying: true }), "Brain busy. Retrying soon.");
	assert.deepEqual(sent.map((message) => message.role), ["system", "user", "assistant", "user", "assistant", "user"]);
	assert.equal(sent[2]?.content, "Deploy dead. Disk full.");
	assert.match(sent[5]?.content ?? "", /AI provider's overloaded/);
});


test("recall ranks messages by matching terms, then recency", () => {
	const messages = [
		{ who: "them" as const, at: 1, text: "I want a quiet case for a home NAS, 4-6 drives" },
		{ who: "pclaw" as const, at: 2, text: "Jonsbo N3 is the quiet NAS case pick, walnut is the N4" },
		{ who: "them" as const, at: 3, text: "my ankle hurts after sitting" },
	];
	const hits = search(messages, "walnut NAS case");
	assert.deepEqual(
		hits.map((hit) => hit.at),
		[2, 1],
	);
	assert.deepEqual(search(messages, "the and of"), []);
});

test("reply text drops consecutive identical parts but keeps distinct parts and later repeats", () => {
	assert.deepEqual(readAssistantReply(fauxAssistantMessage([fauxText("yeah, fair."), fauxText("yeah, fair.")])), {
		kind: "final", text: "yeah, fair.", silent: false,
	});
	assert.deepEqual(readAssistantReply(fauxAssistantMessage([fauxText("one"), fauxText("two"), fauxText("one")])), {
		kind: "final", text: "onetwoone", silent: false,
	});
	assert.deepEqual(readAssistantReply(fauxAssistantMessage([fauxText("answer"), fauxText("answer")], { stopReason: "toolUse" })), {
		kind: "interim", text: "answer",
	});
	assert.deepEqual(readAssistantReply(fauxAssistantMessage("NO_REPLY")), { kind: "final", silent: true });
});

test("isEmoji accepts single emoji, including joined and flagged ones, and nothing else", () => {
	for (const emoji of ["✅", "🖥️", "👍🏽", "❤️", "👨‍👩‍👧", "🇺🇸", "⚠️"]) assert.ok(isEmoji(emoji), emoji);
	for (const text of [":tada:", "done", "✅ done", ""]) assert.ok(!isEmoji(text), text);
});

test("read_page pages through long text and finds passages by keyword", () => {
	const page = Array.from({ length: 400 }, (_, i) => (i === 300 ? "The Node 304 ships with three Silent Series R2 fans." : `Filler paragraph ${i} about cases.`)).join("\n\n");
	const first = pageWindow(page);
	assert.ok(first.length < 8_200);
	assert.match(first, /\[characters 0–8000 of \d+\. Next: offset=8000/);
	assert.match(pageWindow(page, 8_000), /^.*Filler paragraph/s);
	const found = findInPage(page, "Silent Series fans");
	assert.match(found, /^\d+ of \d+ matching passages, best first:/);
	assert.match(found.split("---")[0]!, /three Silent Series R2 fans/);
	assert.match(findInPage(page, "zeppelin"), /Nothing on the page mentions zeppelin/);
	assert.equal(pageWindow("short page"), "short page");
});

test("checkPage refuses pages that load from outside, and allows links out", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-page-"));
	try {
		const head = '<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>T</title><link rel="stylesheet" href="style.css"></head>';
		writeFileSync(join(dir, "style.css"), "");
		const page = (html: string) => writeFileSync(join(dir, "index.html"), head + html);
		page('<p>Fetch your gear. <a href="https://example.com">source</a></p>');
		assert.deepEqual(checkPage(dir), []);
		writeFileSync(join(dir, "index.html"), '<main class="page"><h1>No head</h1></main>');
		assert.match(checkPage(dir).join(), /doctype.*viewport.*title.*style\.css/s);
		page('<script src="https://cdn.example.com/x.js"></script>');
		assert.match(checkPage(dir).join(), /loads from outside the page/);
		page("<script>fetch('/api')</script>");
		assert.match(checkPage(dir).join(), /uses the network/);
		page("<style>@import url(https://fonts.example.com/a.css);</style>");
		assert.match(checkPage(dir).join(), /loads from outside the page/);
		assert.match(checkPage(join(dir, "missing")).join(), /no index.html/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("Parallel: search sends the query as objective and keywords, and page reads use full content", async (t) => {
	process.env.PARALLEL_API_KEY = "k";
	const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
	const replies = [
		{ results: [{ url: "https://a.example", title: "A", publish_date: "2026-09-01", excerpts: ["one", "two"] }] },
		{ results: [{ url: "https://a.example", full_content: "  the page  ", excerpts: [] }], errors: [] },
		{ results: [], errors: [{ url: "https://b.example", error_type: "fetch_failed", http_status_code: 403 }] },
	];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
		return new Response(JSON.stringify(replies.shift()));
	});
	const found = await webSearch("quiet nas case", { service: "parallel", maxResults: 3 });
	assert.deepEqual(found, { results: [{ title: "A (2026-09-01)", url: "https://a.example", content: "one\n\ntwo" }] });
	assert.equal(sent[0]?.url, "https://api.parallel.ai/v1/search");
	assert.equal(sent[0]?.headers["x-api-key"], "k");
	assert.deepEqual([sent[0]?.body.objective, sent[0]?.body.search_queries], ["quiet nas case", ["quiet nas case"]]);
	assert.equal(await readPage("https://a.example", { service: "parallel" }), "the page");
	await assert.rejects(readPage("https://b.example", { service: "parallel" }), /Couldn't read https:\/\/b.example: fetch_failed, HTTP 403/);
});

test("quick_search records which service answered and how long it took, failures included", async (t) => {
	process.env.PARALLEL_API_KEY = "k";
	process.env.PCLAW_SEARCH = "parallel";
	t.after(() => delete process.env.PCLAW_SEARCH);
	const replies = [
		new Response(JSON.stringify({ results: [{ url: "https://a.example", title: "A", excerpts: ["open till 2am"] }] })),
		new Response("over the limit", { status: 432 }),
	];
	t.mock.method(globalThis, "fetch", async () => replies.shift());
	const tool = quickSearchExtension().tools![0]!;
	const run = (query: string) => tool.execute({ query }, {} as never, BACKGROUND_CONTEXT) as Promise<{ isError?: boolean; details?: Record<string, unknown> }>;
	const found = await run("pequod's hours");
	assert.equal(found.isError, undefined);
	assert.equal(found.details?.service, "parallel");
	assert.equal(found.details?.results, 1);
	assert.equal(typeof found.details?.ms, "number");
	const failed = await run("pequod's hours");
	assert.equal(failed.isError, true);
	assert.equal(failed.details?.service, "parallel");
	assert.match(String(failed.details?.error), /432/);
	assert.equal(serviceNote({ service: "parallel", ms: 1412 }), "via parallel · 1.4s");
	assert.equal(serviceNote({ service: "tavily", ms: "250" }), "via tavily · 0.3s");
	assert.equal(serviceNote({ service: "parallel" }), "via parallel");
	assert.equal(serviceNote(undefined), undefined);
});

test("prose lab: Discord checks allow emphasis but catch bold sections, tables, headings, long messages, and unwrapped links", () => {
	const rules = (text: string) => discordChecks(text).map((check) => check.rule);
	assert.deepEqual(rules("walnut case. the $135 is just the case, though."), []);
	assert.deepEqual(rules("| a | b |\n|---|---|\n| 1 | 2 |"), ["table"]);
	assert.deepEqual(rules("### what they say\nstuff\n---\nmore"), ["heading", "rule"]);
	assert.deepEqual(rules("**one** **two** **three**"), []);
	assert.deepEqual(rules("**one** **two** **three** **four** **five** **six**"), []);
	assert.deepEqual(rules("**one** **two** **three** **four** **five** **six** **seven**"), ["bold"]);
	assert.deepEqual(rules("**The options**\nTake the walnut case."), ["bold"]);
	assert.deepEqual(rules("**Price:** $135 for the case."), ["bold"]);
	assert.deepEqual(rules("The **walnut case** is **$135**, before parts."), []);
	assert.deepEqual(rules("The *walnut case* is _quiet_."), []);
	assert.deepEqual(rules("x".repeat(2001)), ["length"]);
	assert.deepEqual(rules("<https://a.example> and <https://b.example>"), []);
	assert.deepEqual(rules("https://a.example and [b](https://b.example)"), ["links"]);
	assert.deepEqual(rules("just one https://a.example"), []);
});

test("the notes view freezes the copy already shown in a session and loads fresh when unset", () => {
	assert.deepEqual(notesView("- a\n- b\n", undefined), { notes: "- a\n- b" });
	assert.deepEqual(notesView("", undefined), { notes: "(nothing yet)" });
	assert.deepEqual(notesView("- a\n- b\n", "<notes>\n- a\n- b\n</notes>"), { notes: "- a\n- b" });
	// Mid-session changes on disk stay frozen in the shown section until reset/compaction clears `shown`.
	assert.deepEqual(notesView("- a\n- c\n", "<notes>\n- a\n- b\n</notes>"), { notes: "- a\n- b" });
	assert.deepEqual(notesView("- a\n", "<notes>\n(nothing yet)\n</notes>"), { notes: "(nothing yet)" });
	const many = Array.from({ length: 25 }, (_, index) => `- n${index}`).join("\n");
	assert.deepEqual(notesView(many, "<notes>\n- a\n</notes>"), { notes: "- a" });
});

test("the nightly cleanup changes notes in place, archives what it takes out, and skips a suspect night", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-cleanup-"));
	try {
		const notes = new Notes(join(dir, "notes.md"));
		const archive = join(dir, "archive.md");
		writeFileSync(notes.file, "- Sister Maya\n- Dune tickets Oct 3\n- Ships Friday\n- Shipping moved to Monday\n- Likes short replies\n");
		const { input, lines } = cleanupInput(notes.read(), { conversation: "them: hi", saved: new Set(["Likes short replies"]) }, "2026-11-10");
		assert.match(input, /\[n5\] \(new\) Likes short replies/);
		assert.match(input, /\[n1\] Sister Maya/);
		const reply = parseCleanup('```json\n{"merge": [{"ids": ["n3", "n4"], "text": "Ships Monday (moved from Friday)"}], "update": [{"id": "n5", "text": "Likes short, plain replies"}, {"id": "n3", "text": "already merged"}], "retire": [{"id": "n2", "why": "show was Oct 3"}, {"id": "n99"}], "tier": []}\n```');
		// The person edited this note after the input was built, so its change is left alone.
		notes.replace("Likes short replies", "Likes short replies, no emoji");
		const result = applyCleanup(notes, lines, reply, "2026-11-10", archive);
		assert.equal(notes.read(), "- Sister Maya\n- Ships Monday (moved from Friday)\n- Likes short replies, no emoji\n");
		assert.equal(result.changes.length, 2);
		const archived = readFileSync(archive, "utf8");
		assert.match(archived, /2026-11-10 merged into "Ships Monday \(moved from Friday\)": Ships Friday/);
		assert.match(archived, /2026-11-10 retired \(show was Oct 3\): Dune tickets Oct 3/);

		// Dropping more than a quarter of the notes (and more than 5) at once looks like a bad reply, not a cleanup.
		writeFileSync(notes.file, Array.from({ length: 12 }, (_, index) => `- note ${index}`).join("\n"));
		const many = cleanupInput(notes.read(), { conversation: "", saved: new Set() }, "2026-11-10");
		const before = notes.read();
		const skipped = applyCleanup(notes, many.lines, { merge: [], update: [], retire: many.lines.map((_, index) => ({ id: `n${index + 1}`, why: "" })) }, "2026-11-10", archive);
		assert.match(skipped.skipped ?? "", /would drop 12 of 12/);
		assert.equal(notes.read(), before);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
