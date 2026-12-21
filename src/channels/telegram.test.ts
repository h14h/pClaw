import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context as ModelContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openAgent } from "../agent.ts";
import { type Config, defaults } from "../config.ts";
import type { CardSurface } from "../extensions/change-cards.ts";
import { Notes } from "../extensions/notes.ts";
import {
	isTelegramReactionEmoji,
	markdownToTelegramHtml,
	normalizeTelegramReaction,
	REACTION_FALLBACK_ENTRIES,
	splitPlainText,
	splitTelegramHtml,
	stripTelegramHtml,
	TELEGRAM_MAX_MESSAGE,
	TELEGRAM_REACTION_EMOJIS,
	transcriptQuoteHtml,
} from "./telegram-format.ts";
import {
	authorizeTelegramMessage,
	buildTelegramUserInput,
	createMediaGroupBuffer,
	createTelegramApi,
	extractReplyContext,
	pagePreviewUrl,
	startTelegram,
	type TelegramMessage,
	type TelegramUpdate,
	telegramTypingTargets,
} from "./telegram.ts";

/** Verify every HTML tag in a Telegram HTML chunk is properly nested and closed. */
function assertBalancedTelegramHtml(chunk: string): void {
	const stack: string[] = [];
	const re = /<(\/?)([a-z][a-z0-9-]*)(?:\s+[^>]*)?>/gi;
	for (const match of chunk.matchAll(re)) {
		const isClose = match[1] === "/";
		const name = match[2]!.toLowerCase();
		if (!isClose) {
			stack.push(name);
		} else {
			const top = stack.pop();
			assert.equal(top, name, `Mismatched closing tag </${name}> (expected </${top}>) in: ${chunk}`);
		}
	}
	assert.deepEqual(stack, [], `Unclosed tags ${JSON.stringify(stack)} in: ${chunk}`);
}

test("markdownToTelegramHtml converts inline formatting, escapes HTML, and preserves code/identifiers", () => {
	assert.equal(
		markdownToTelegramHtml("Hello **bold**, *italic*, ***both***, ~~old~~, and ||secret||."),
		"Hello <b>bold</b>, <i>italic</i>, <b><i>both</i></b>, <s>old</s>, and <tg-spoiler>secret</tg-spoiler>.",
	);
	assert.equal(
		markdownToTelegramHtml("a < b && c > d & <script>x</script>"),
		"a &lt; b &amp;&amp; c &gt; d &amp; &lt;script&gt;x&lt;/script&gt;",
	);
	assert.equal(
		markdownToTelegramHtml("Keep my_snake_case_var and foo__bar__baz and 2 * 3 * 4 intact, but _italic_ and __bold__ work."),
		"Keep my_snake_case_var and foo__bar__baz and 2 * 3 * 4 intact, but <i>italic</i> and <b>bold</b> work.",
	);
	assert.equal(
		markdownToTelegramHtml("Nested **bold with *italic* and `a < b`** plus \\*literal\\* and **unclosed"),
		"Nested <b>bold with <i>italic</i> and <code>a &lt; b</code></b> plus *literal* and **unclosed",
	);
	assert.equal(
		markdownToTelegramHtml("Double backtick ``use `tick` here`` works."),
		"Double backtick <code>use `tick` here</code> works.",
	);
});

test("markdownToTelegramHtml handles links, Discord autolinks, and unsafe schemes", () => {
	assert.equal(
		markdownToTelegramHtml("Read [**Wiki**](https://en.wikipedia.org/wiki/C_(programming_language)) and <https://example.com/a&b>."),
		'Read <a href="https://en.wikipedia.org/wiki/C_(programming_language)"><b>Wiki</b></a> and https://example.com/a&amp;b.',
	);
	// Reject javascript: links; leave literal escaped text.
	assert.equal(markdownToTelegramHtml("[click](javascript:alert(1))"), "[click](javascript:alert(1))");
	// Query params with & are properly escaped in href.
	assert.equal(
		markdownToTelegramHtml('[search](https://example.com?a=1&b="2")'),
		'<a href="https://example.com?a=1&amp;b=&quot;2&quot;">search</a>',
	);
});

test("markdownToTelegramHtml handles fenced code blocks, headings, lists, tables, and rules", () => {
	const md = [
		"## Deploy steps",
		"",
		"- First **step**",
		"  - Nested detail",
		"1. Run `pnpm test`",
		"",
		"---",
		"",
		"```ts",
		"const x = a < b && c > d;",
		"```",
		"",
		"```",
		"plain <block>",
		"```",
		"",
		"| Service | Port |",
		"| --- | ---: |",
		"| App | 3000 |",
		"| DB | `5432` |",
	].join("\n");

	const html = markdownToTelegramHtml(md);
	assert.equal(
		html,
		[
			"<b>Deploy steps</b>",
			"",
			"• First <b>step</b>",
			"  ◦ Nested detail",
			"1. Run <code>pnpm test</code>",
			"",
			'<pre><code class="language-ts">const x = a &lt; b &amp;&amp; c &gt; d;</code></pre>',
			"",
			"<pre>plain &lt;block&gt;</pre>",
			"",
			"• <b>Service</b>: App · <b>Port</b>: 3000",
			"• <b>Service</b>: DB · <b>Port</b>: <code>5432</code>",
		].join("\n"),
	);
	assertBalancedTelegramHtml(html);

	// Unclosed fenced code block closes cleanly instead of breaking HTML.
	const unclosed = markdownToTelegramHtml("```bash\necho <hi>");
	assert.equal(unclosed, '<pre><code class="language-bash">echo &lt;hi&gt;</code></pre>');
	assertBalancedTelegramHtml(unclosed);

	// Heading with bold inside never double-nests <b><b>.
	assert.equal(markdownToTelegramHtml("# **Important** title"), "<b>Important title</b>");
});

test("markdownToTelegramHtml handles blockquotes, expandable blockquotes, and flattens nested quotes", () => {
	assert.equal(
		markdownToTelegramHtml("> Short quote with **bold**"),
		"<blockquote>Short quote with <b>bold</b></blockquote>",
	);
	assert.equal(
		markdownToTelegramHtml(">! Collapsible line 1\n>! Collapsible line 2"),
		"<blockquote expandable>Collapsible line 1\nCollapsible line 2</blockquote>",
	);
	assert.equal(
		markdownToTelegramHtml("**>Telegram style line 1\n>line 2||"),
		"<blockquote expandable>Telegram style line 1\nline 2</blockquote>",
	);
	// Long quote auto-collapses to expandable blockquote.
	const longQuote = Array.from({ length: 5 }, (_, idx) => `> Line ${idx + 1}`).join("\n");
	assert.equal(
		markdownToTelegramHtml(longQuote),
		"<blockquote expandable>Line 1\nLine 2\nLine 3\nLine 4\nLine 5</blockquote>",
	);
	// Nested quotes are flattened so Telegram never rejects with Nested blockquote error.
	const nested = markdownToTelegramHtml("> Outer\n>> Inner");
	assert.equal(nested, "<blockquote>Outer\n&gt; Inner</blockquote>");
	assert.equal((nested.match(/<blockquote/g) ?? []).length, 1);
	assertBalancedTelegramHtml(nested);
});

test("splitTelegramHtml never breaks open HTML tags, entities, code blocks, or surrogate pairs", () => {
	// Split a long fenced code block across chunks while preserving <pre><code class="language-ts"> in each chunk.
	const codeLines = Array.from({ length: 40 }, (_, i) => `const line_${i} = "value_${i} & <ok>";`).join("\n");
	const html = markdownToTelegramHtml(`Intro text.\n\n\`\`\`ts\n${codeLines}\n\`\`\`\n\nOutro **bold** text.`);
	const chunks = splitTelegramHtml(html, 220);
	assert.ok(chunks.length > 3, `expected multiple chunks, got ${chunks.length}`);
	for (const chunk of chunks) {
		assert.ok(chunk.length <= 220, `chunk exceeded limit: ${chunk.length}`);
		assertBalancedTelegramHtml(chunk);
		assert.ok(!/&[a-z#0-9]*$/i.test(chunk), `cut inside HTML entity: ${chunk}`);
	}
	assert.ok(chunks.some((c) => c.includes('<pre><code class="language-ts">') && c.includes("</code></pre>")));
	assert.match(stripTelegramHtml(chunks.join("\n")), /Intro text\./);
	assert.match(stripTelegramHtml(chunks.join("\n")), /const line_39 = "value_39 & <ok>";/);
	assert.match(stripTelegramHtml(chunks.join("\n")), /Outro bold text\./);

	// Split a long bold+link span cleanly and reopen both tags.
	const longBold = `<b>${"word ".repeat(60)}</b>`;
	const boldChunks = splitTelegramHtml(longBold, 80);
	assert.ok(boldChunks.length >= 4);
	for (const chunk of boldChunks) {
		assert.ok(chunk.length <= 80);
		assertBalancedTelegramHtml(chunk);
		assert.ok(chunk.startsWith("<b>") && chunk.endsWith("</b>"));
	}

	// Surrogate pairs (emoji) are never split in half.
	const emojiHtml = `<b>${"🔥".repeat(40)}</b>`;
	const emojiChunks = splitTelegramHtml(emojiHtml, 30);
	for (const chunk of emojiChunks) {
		assert.ok(chunk.length <= 30);
		assertBalancedTelegramHtml(chunk);
		assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), "trailing lone high surrogate");
		assert.ok(!/^[\uDC00-\uDFFF]/.test(chunk), "leading lone low surrogate");
	}

	// Plain text fallback splitter respects limit too.
	const plainChunks = splitPlainText("x".repeat(9000), 4096);
	assert.equal(plainChunks.length, 3);
	assert.ok(plainChunks.every((c) => c.length <= 4096));
});

test("normalizeTelegramReaction enforces Telegram's exact ReactionTypeEmoji whitelist", () => {
	const whitelist = new Set<string>(TELEGRAM_REACTION_EMOJIS);
	// Every official emoji maps to itself.
	for (const emoji of TELEGRAM_REACTION_EMOJIS) {
		assert.equal(normalizeTelegramReaction(emoji), emoji);
		assert.ok(isTelegramReactionEmoji(emoji));
	}
	// Variation selectors and skin-tone modifiers normalize to exact canonical strings.
	assert.equal(normalizeTelegramReaction("❤️"), "❤");
	assert.equal(normalizeTelegramReaction("⚡️"), "⚡");
	assert.equal(normalizeTelegramReaction("✍️"), "✍");
	assert.equal(normalizeTelegramReaction("👍🏽"), "👍");
	assert.ok(isTelegramReactionEmoji("❤️"));
	assert.ok(isTelegramReactionEmoji("👍🏽"));

	// pclaw's core emojis not in Telegram's whitelist map cleanly to valid reactions.
	assert.ok(!isTelegramReactionEmoji("⏳"));
	assert.ok(!isTelegramReactionEmoji("✅"));
	assert.ok(!isTelegramReactionEmoji("⚠️"));
	assert.equal(normalizeTelegramReaction("⏳"), "👀");
	assert.equal(normalizeTelegramReaction("✅"), "👍");
	assert.equal(normalizeTelegramReaction("⚠️"), "😢");
	assert.equal(normalizeTelegramReaction("❌"), "😢");
	assert.equal(normalizeTelegramReaction("🖥️"), "👨‍💻");
	assert.equal(normalizeTelegramReaction("🚀"), "🔥");

	// ZWJ-stripped forms normalize back to Telegram's exact native ZWJ emoji instead of falling back to 👀/👌.
	assert.equal(normalizeTelegramReaction("👨💻", "👀"), "👨‍💻");
	assert.equal(normalizeTelegramReaction("👨🏽💻", "👌"), "👨‍💻");
	assert.equal(normalizeTelegramReaction("❤🔥", "👀"), "❤‍🔥");
	assert.equal(normalizeTelegramReaction("❤️🔥", "👀"), "❤‍🔥");
	assert.equal(normalizeTelegramReaction("🤷♂️", "👀"), "🤷‍♂️");
	assert.equal(normalizeTelegramReaction("🤷♀️", "👀"), "🤷‍♀️");
	assert.ok(isTelegramReactionEmoji("👨💻"));
	assert.ok(isTelegramReactionEmoji("❤🔥"));
	assert.ok(isTelegramReactionEmoji("🤷♂️"));

	// Unknown topical emojis fall back to a valid Telegram emoji (never REACTION_INVALID).
	const fallbackResult = normalizeTelegramReaction("🦖");
	assert.ok(fallbackResult !== undefined && whitelist.has(fallbackResult));
	assert.equal(normalizeTelegramReaction("🦖", "👀"), "👀");

	// Empty clears reaction.
	assert.equal(normalizeTelegramReaction(""), undefined);
	assert.equal(normalizeTelegramReaction("   "), undefined);
});

test("every Telegram reaction fallback lands on a native reaction, with topical picks", () => {
	const whitelist = new Set<string>(TELEGRAM_REACTION_EMOJIS);
	for (const [source, target] of REACTION_FALLBACK_ENTRIES) {
		assert.ok(whitelist.has(target), `${source} -> ${target} isn't a Telegram reaction`);
		assert.equal(normalizeTelegramReaction(source, "🦄"), target);
	}
	assert.equal(normalizeTelegramReaction("🍕", "👀"), "🌭");
	assert.equal(normalizeTelegramReaction("🍜", "👀"), "🌭");
	assert.equal(normalizeTelegramReaction("🍺", "👀"), "🍾");
	assert.equal(normalizeTelegramReaction("🍰", "👀"), "🍓");
	assert.equal(normalizeTelegramReaction("🎿", "👀"), "☃");
	assert.equal(normalizeTelegramReaction("⛷️", "👀"), "☃");
	assert.equal(normalizeTelegramReaction("❄️", "👀"), "☃");
	assert.equal(normalizeTelegramReaction("🌤️", "👀"), "⚡");
	assert.equal(normalizeTelegramReaction("📧", "👀"), "✍");
	assert.equal(normalizeTelegramReaction("✉️", "👀"), "✍");
	assert.equal(normalizeTelegramReaction("🪨", "👀"), "🗿");
	assert.equal(normalizeTelegramReaction("🎮", "👀"), "👾");
	assert.equal(normalizeTelegramReaction("🕹️", "👀"), "👾");
	assert.equal(normalizeTelegramReaction("💰", "👀"), "🏆");
	assert.equal(normalizeTelegramReaction("🎶", "👀"), "🎉");
	assert.equal(normalizeTelegramReaction("🏈", "👀"), "🏆");
	assert.equal(normalizeTelegramReaction("⚽️", "👀"), "🏆");
	assert.equal(normalizeTelegramReaction("⛳", "👀"), "🏆");
	assert.equal(normalizeTelegramReaction("🪵", "👀"), "🗿");
	assert.equal(normalizeTelegramReaction("🛋️", "👀"), "🗿");
	assert.equal(normalizeTelegramReaction("🔨", "👀"), "🗿");
	assert.equal(normalizeTelegramReaction("👂", "👀"), "✍");
	assert.equal(normalizeTelegramReaction("🎙️", "👀"), "✍");
	assert.equal(normalizeTelegramReaction("🎧", "👀"), "✍");
});

test("transcriptQuoteHtml quotes, escapes, collapses long memos, and clips under Telegram's limit", () => {
	assert.equal(transcriptQuoteHtml("  pick up <milk> & eggs  "), "<blockquote>pick up &lt;milk&gt; &amp; eggs</blockquote>");
	const long = transcriptQuoteHtml("word ".repeat(100));
	assert.match(long, /^<blockquote expandable>word word/);
	assert.ok(!long.includes("…"));
	const huge = transcriptQuoteHtml("a&b ".repeat(2_000));
	assert.ok(huge.length <= TELEGRAM_MAX_MESSAGE, `${huge.length} chars`);
	assert.match(huge, /a&amp;b…<\/blockquote>$/);
	assertBalancedTelegramHtml(huge);
});

test("authorizeTelegramMessage enforces owner pairing, allowlist, and group rules", () => {
	const dmFrom = (id: number, isBot = false): TelegramMessage => ({
		message_id: 1,
		date: 1_700_000_000,
		chat: { id, type: "private" },
		from: { id, is_bot: isBot, first_name: "Alice" },
		text: "hi",
	});
	const groupFrom = (chatId: number, userId: number): TelegramMessage => ({
		message_id: 2,
		date: 1_700_000_000,
		chat: { id: chatId, type: "supergroup", title: "Home Lab" },
		from: { id: userId, first_name: "Alice" },
		text: "hi",
	});

	// Bots are always ignored.
	assert.deepEqual(
		authorizeTelegramMessage(dmFrom(10, true), { allowedUsers: new Set(), allowedGroups: new Set() }),
		{ allowed: false },
	);

	// Unpaired instance pairs first DM user, but never pairs in a group.
	assert.deepEqual(
		authorizeTelegramMessage(dmFrom(101), { allowedUsers: new Set(), allowedGroups: new Set() }),
		{ allowed: true, pairedOwnerId: "101", addr: "telegram:dm:101", label: "Telegram DM", isGroup: false },
	);
	assert.deepEqual(
		authorizeTelegramMessage(groupFrom(-1001, 101), { allowedUsers: new Set(), allowedGroups: new Set(["-1001"]) }),
		{ allowed: false },
	);

	// Owner-only mode rejects strangers.
	const ownerState = { ownerId: "101", allowedUsers: new Set<string>(), allowedGroups: new Set(["-1001"]) };
	assert.equal(authorizeTelegramMessage(dmFrom(101), ownerState).allowed, true);
	assert.equal(authorizeTelegramMessage(dmFrom(202), ownerState).allowed, false);

	// Explicit allowlist enforces listed users and listed groups.
	const allowlistState = { allowedUsers: new Set(["101", "202"]), allowedGroups: new Set(["-1001"]) };
	assert.deepEqual(authorizeTelegramMessage(dmFrom(202), allowlistState), {
		allowed: true,
		addr: "telegram:dm:202",
		label: "Telegram DM",
		isGroup: false,
	});
	assert.equal(authorizeTelegramMessage(dmFrom(303), allowlistState).allowed, false);
	assert.deepEqual(authorizeTelegramMessage(groupFrom(-1001, 202), allowlistState), {
		allowed: true,
		addr: "telegram:group:-1001",
		label: "Home Lab",
		isGroup: true,
	});
	assert.equal(authorizeTelegramMessage(groupFrom(-9999, 202), allowlistState).allowed, false);
	assert.equal(authorizeTelegramMessage(groupFrom(-1001, 303), allowlistState).allowed, false);
});

test("createMediaGroupBuffer batches album updates by media_group_id in arrival order", async () => {
	const batches: TelegramMessage[][] = [];
	const buffer = createMediaGroupBuffer({
		delayMs: 30,
		onFlush: (msgs) => {
			batches.push(msgs);
		},
	});
	const photoMsg = (id: number, group: string, caption?: string): TelegramMessage => ({
		message_id: id,
		date: 1_700_000_000,
		chat: { id: 42, type: "private" },
		from: { id: 42, first_name: "Alice" },
		media_group_id: group,
		...(caption === undefined ? {} : { caption }),
		photo: [{ file_id: `f-${id}`, width: 800, height: 600 }],
	});

	buffer.add(photoMsg(10, "album-1", "Look at these two"));
	buffer.add(photoMsg(11, "album-1"));
	buffer.add(photoMsg(20, "album-2", "Separate album"));

	await new Promise((resolve) => setTimeout(resolve, 90));
	buffer.stop();

	assert.equal(batches.length, 2);
	assert.deepEqual(
		batches[0]!.map((m) => m.message_id),
		[10, 11],
	);
	assert.deepEqual(
		batches[1]!.map((m) => m.message_id),
		[20],
	);
});

test("extractReplyContext and buildTelegramUserInput normalize replies, quotes, albums, voice, and documents", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-tg-input-"));
	try {
		const downloaded: string[] = [];
		const fakeApi = {
			async getFile(fileId: string) {
				return { file_id: fileId, file_path: `files/${fileId}` };
			},
			async downloadFile(filePath: string) {
				downloaded.push(filePath);
				return new Uint8Array(Buffer.from(`bytes:${filePath}`));
			},
			async sendChatAction() {
				return true;
			},
		};

		// Partial quote takes precedence over full reply text.
		const quotedMsg: TelegramMessage = {
			message_id: 50,
			date: 1_700_000_100,
			chat: { id: 101, type: "private" },
			from: { id: 101, first_name: "Alice" },
			text: "Yes, this part!",
			reply_to_message: {
				message_id: 49,
				date: 1_700_000_000,
				chat: { id: 101, type: "private" },
				from: { id: 999, is_bot: true, username: "pclawbot" },
				text: "Full earlier bot reply with lots of extra details",
			},
			quote: { text: "extra details" },
		};
		const quoteCtx = extractReplyContext(quotedMsg, 999, "UTC");
		assert.equal(quoteCtx.length, 1);
		assert.match(quoteCtx[0]!, /^\[quoting your message from .*: "extra details"\]$/);

		// Album of 2 photos (picks largest PhotoSize photo[-1]), plus a PDF document saved to inbox, plus voice transcribed.
		const album: TelegramMessage[] = [
			{
				message_id: 60,
				date: 1_700_000_200,
				chat: { id: 101, type: "private" },
				from: { id: 101, first_name: "Alice" },
				caption: "Check these receipts",
				media_group_id: "g1",
				photo: [
					{ file_id: "small.jpg", width: 90, height: 90, file_size: 1000 },
					{ file_id: "large1.jpg", width: 1200, height: 900, file_size: 120_000 },
				],
			},
			{
				message_id: 61,
				date: 1_700_000_200,
				chat: { id: 101, type: "private" },
				from: { id: 101, first_name: "Alice" },
				media_group_id: "g1",
				photo: [{ file_id: "large2.png", width: 1000, height: 800, file_size: 80_000 }],
				document: { file_id: "invoice.pdf", file_name: "../invoice (2026).pdf", mime_type: "application/pdf", file_size: 2048 },
				voice: { file_id: "memo.ogg", duration: 12, mime_type: "audio/ogg", file_size: 5000 },
			},
		];

		const built = await buildTelegramUserInput(album, {
			api: fakeApi,
			timeZone: "UTC",
			botId: 999,
			inboxDir: join(dir, "inbox"),
			voiceDir: join(dir, "voice"),
			speechUrl: "http://speech.test",
			transcribeFn: async () => ({ text: "please log the total", seconds: 12, ms: 90 }),
		});

		assert.equal(built.hasVoice, true);
		assert.ok(Array.isArray(built.content));
		const textPart = built.content[0]!;
		assert.equal(textPart.type, "text");
		assert.match(textPart.text, /Check these receipts/);
		assert.match(textPart.text, /\[voice memo, 12s/);
		assert.match(textPart.text, /please log the total/);
		assert.match(textPart.text, /\[attached file "\.\.\/invoice \(2026\)\.pdf" \(application\/pdf, \d+ bytes\), saved at /);

		// Verify sanitized file was written inside inboxDir (no path traversal).
		const savedPath = join(dir, "inbox", "tg-101-61-invoice (2026).pdf");
		assert.ok(existsSync(savedPath));
		assert.equal(readFileSync(savedPath, "utf8"), "bytes:files/invoice.pdf");

		// Verify largest photos (not small.jpg) were attached as ImageContent.
		const images = built.content.filter((p) => p.type === "image");
		assert.equal(images.length, 2);
		assert.equal(images[0]!.mimeType, "image/jpeg");
		assert.equal(images[1]!.mimeType, "image/png");
		assert.ok(!downloaded.includes("files/small.jpg"));
		assert.ok(downloaded.includes("files/large1.jpg"));
		assert.ok(downloaded.includes("files/large2.png"));

		// Oversized document (> 20 MB) is not downloaded and explains the Telegram limit cleanly.
		const hugeDoc: TelegramMessage = {
			message_id: 62,
			date: 1_700_000_300,
			chat: { id: 101, type: "private" },
			from: { id: 101, first_name: "Alice" },
			document: { file_id: "huge.zip", file_name: "huge.zip", mime_type: "application/zip", file_size: 25 * 1024 * 1024 },
		};
		const hugeBuilt = await buildTelegramUserInput([hugeDoc], { api: fakeApi, timeZone: "UTC", inboxDir: join(dir, "inbox") });
		assert.equal(typeof hugeBuilt.content, "string");
		assert.match(String(hugeBuilt.content), /20 MB limit/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("buildTelegramUserInput marks a voice memo ✍, quotes its transcript silently, and clears ✍ when it can't hear it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-tg-voice-"));
	try {
		const calls: { method: string; args: unknown[] }[] = [];
		const fakeApi = {
			async getFile(fileId: string) {
				return { file_id: fileId, file_path: `voice/${fileId}` };
			},
			async downloadFile(filePath: string) {
				calls.push({ method: "downloadFile", args: [filePath] });
				return new Uint8Array(Buffer.from(`bytes:${filePath}`));
			},
			async sendChatAction(...args: unknown[]) {
				calls.push({ method: "sendChatAction", args });
				return true;
			},
			async setMessageReaction(...args: unknown[]) {
				calls.push({ method: "setMessageReaction", args });
				// A reaction failure never blocks the transcript.
				throw new Error("REACTION_INVALID");
			},
			async sendMessage(params: Parameters<ReturnType<typeof createTelegramApi>["sendMessage"]>[0]) {
				calls.push({ method: "sendMessage", args: [params] });
				return { message_id: 900, date: 1_700_000_501, chat: { id: 101, type: "private" as const } };
			},
		};
		const memo = (id: number): TelegramMessage => ({
			message_id: id,
			date: 1_700_000_500,
			chat: { id: 101, type: "private" },
			from: { id: 101, first_name: "Alice" },
			voice: { file_id: `memo-${id}.ogg`, duration: 4, mime_type: "audio/ogg", file_size: 500 },
		});
		const options = { api: fakeApi, timeZone: "UTC", voiceDir: join(dir, "voice"), speechUrl: "http://speech.test" };

		const heard = await buildTelegramUserInput([memo(70)], {
			...options,
			transcribeFn: async () => {
				// ✍ and typing are already showing while it transcribes.
				assert.deepEqual(calls[0], { method: "setMessageReaction", args: [101, 70, "✍"] });
				assert.deepEqual(calls[1], { method: "sendChatAction", args: [101, "typing"] });
				return { text: "fix the <gate> & oil the hinge", seconds: 4, ms: 50 };
			},
		});
		assert.deepEqual(heard.heardVoiceRefs, ["telegram:70"]);
		assert.match(String(heard.content), /fix the <gate> & oil the hinge/);
		const bubble = calls.find((call) => call.method === "sendMessage")?.args[0];
		assert.deepEqual(bubble, {
			chat_id: 101,
			text: "<blockquote>fix the &lt;gate&gt; &amp; oil the hinge</blockquote>",
			parse_mode: "HTML",
			reply_parameters: { message_id: 70, allow_sending_without_reply: true },
			disable_notification: true,
			link_preview_options: { is_disabled: true },
		});
		// Heard: ✍ stays on until pclaw reacts or answers.
		assert.equal(calls.filter((call) => call.method === "setMessageReaction").length, 1);

		calls.length = 0;
		const failed = await buildTelegramUserInput([memo(71)], {
			...options,
			transcribeFn: async () => {
				throw new Error("parakeet is down");
			},
		});
		assert.deepEqual(failed.heardVoiceRefs, []);
		assert.match(String(failed.content), /couldn't transcribe it/);
		assert.deepEqual(
			calls.filter((call) => call.method === "setMessageReaction").map((call) => call.args),
			[
				[101, 71, "✍"],
				[101, 71, undefined],
			],
		);
		assert.ok(!calls.some((call) => call.method === "sendMessage"));

		// Nothing heard (silence) also takes ✍ back off and posts no empty quote.
		calls.length = 0;
		const silent = await buildTelegramUserInput([memo(72)], { ...options, transcribeFn: async () => ({ text: "  ", seconds: 2, ms: 10 }) });
		assert.deepEqual(silent.heardVoiceRefs, []);
		assert.deepEqual(calls.filter((call) => call.method === "setMessageReaction").at(-1)?.args, [101, 72, undefined]);
		assert.ok(!calls.some((call) => call.method === "sendMessage"));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("buildTelegramUserInput saves and stages compressed photos while keeping them inline", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-tg-photo-"));
	try {
		const inboxDir = join(dir, "inbox");
		const fakeApi = {
			async getFile(fileId: string) {
				return { file_id: fileId, file_path: `photos/${fileId}` };
			},
			async downloadFile(filePath: string) {
				return new Uint8Array(Buffer.from(`bytes:${filePath}`));
			},
			async sendChatAction() {
				return true;
			},
		};
		const photoMsg = (id: number, fileId: string, extra: Partial<TelegramMessage> = {}): TelegramMessage => ({
			message_id: id,
			date: 1_700_000_400,
			chat: { id: 101, type: "private" },
			from: { id: 101, first_name: "Alice" },
			photo: [
				{ file_id: "thumb", width: 90, height: 90, file_size: 100 },
				{ file_id: fileId, width: 1280, height: 960, file_size: 50_000 },
			],
			...extra,
		});

		// Single photo: inline ImageContent for the front model, plus a saved file staged to the VM inbox.
		const staged: { localPath: string; filename: string }[] = [];
		const stageFile = async (localPath: string, filename: string) => {
			staged.push({ localPath, filename });
			return `~/inbox/${filename}`;
		};
		const single = await buildTelegramUserInput([photoMsg(70, "big.jpg", { caption: "what's this plant?" })], {
			api: fakeApi,
			timeZone: "UTC",
			inboxDir,
			stageFile,
		});
		assert.ok(Array.isArray(single.content));
		const singleImages = single.content.filter((p) => p.type === "image");
		assert.equal(singleImages.length, 1);
		assert.equal(singleImages[0]!.mimeType, "image/jpeg");
		assert.equal(Buffer.from(singleImages[0]!.data, "base64").toString("utf8"), "bytes:photos/big.jpg");
		const singleLocal = join(inboxDir, "tg-101-70-photo-70.jpg");
		assert.equal(readFileSync(singleLocal, "utf8"), "bytes:photos/big.jpg");
		assert.deepEqual(staged, [{ localPath: singleLocal, filename: "tg-101-70-photo-70.jpg" }]);
		const singleText = single.content[0]!;
		assert.equal(singleText.type, "text");
		assert.match(singleText.text, /what's this plant\?/);
		assert.match(singleText.text, /\[attached photo "photo-70\.jpg" \(image\/jpeg, \d+ bytes\), saved at ~\/inbox\/tg-101-70-photo-70\.jpg\]/);

		// Album: each photo gets its own file (message id + MIME-derived extension), none overwritten.
		staged.length = 0;
		const album = await buildTelegramUserInput(
			[
				photoMsg(80, "a.jpg", { media_group_id: "g2", caption: "receipts" }),
				photoMsg(81, "b.jpg", { media_group_id: "g2" }),
				photoMsg(82, "c.png", { media_group_id: "g2" }),
			],
			{ api: fakeApi, timeZone: "UTC", inboxDir, stageFile },
		);
		assert.ok(Array.isArray(album.content));
		assert.equal(album.content.filter((p) => p.type === "image").length, 3);
		assert.deepEqual(
			staged.map((s) => s.filename),
			["tg-101-80-photo-80.jpg", "tg-101-81-photo-81.jpg", "tg-101-82-photo-82.png"],
		);
		assert.equal(readFileSync(join(inboxDir, "tg-101-80-photo-80.jpg"), "utf8"), "bytes:photos/a.jpg");
		assert.equal(readFileSync(join(inboxDir, "tg-101-81-photo-81.jpg"), "utf8"), "bytes:photos/b.jpg");
		assert.equal(readFileSync(join(inboxDir, "tg-101-82-photo-82.png"), "utf8"), "bytes:photos/c.png");
		for (const name of ["tg-101-80-photo-80.jpg", "tg-101-81-photo-81.jpg", "tg-101-82-photo-82.png"]) {
			assert.ok(album.plainText.includes(`saved at ~/inbox/${name}]`), `missing staged path for ${name}`);
		}

		// Staging failure: warn, keep the inline image, and point at the local copy.
		const originalWarn = console.warn;
		const warnings: unknown[][] = [];
		console.warn = (...args: unknown[]) => {
			warnings.push(args);
		};
		let failed: Awaited<ReturnType<typeof buildTelegramUserInput>>;
		try {
			failed = await buildTelegramUserInput([photoMsg(90, "d.jpg")], {
				api: fakeApi,
				timeZone: "UTC",
				inboxDir,
				stageFile: async () => {
					throw new Error("Connection refused");
				},
			});
		} finally {
			console.warn = originalWarn;
		}
		assert.equal(warnings.length, 1);
		assert.ok(Array.isArray(failed.content));
		const failedImages = failed.content.filter((p) => p.type === "image");
		assert.equal(failedImages.length, 1);
		assert.equal(Buffer.from(failedImages[0]!.data, "base64").toString("utf8"), "bytes:photos/d.jpg");
		assert.match(
			failed.plainText,
			/\[attached photo "photo-90\.jpg" \(image\/jpeg, \d+ bytes\), saved locally at .*tg-101-90-photo-90\.jpg, but staging to workspace failed: Connection refused\]/,
		);

		// No staging hook: the local inbox path is given instead.
		const local = await buildTelegramUserInput([photoMsg(91, "e.jpg")], { api: fakeApi, timeZone: "UTC", inboxDir });
		assert.ok(local.plainText.includes(`saved at ${join(inboxDir, "tg-101-91-photo-91.jpg")}]`));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("createTelegramApi falls back to plain text on 400 parse errors, maps reactions, and uploads documents", async () => {
	const calls: { method: string; body: unknown }[] = [];
	let failHtmlOnce = true;

	const mockFetch: typeof fetch = async (input, init) => {
		const url = String(input);
		const method = url.split("/").pop()!;
		if (init?.body instanceof FormData) {
			calls.push({
				method,
				body: {
					chat_id: init.body.get("chat_id"),
					caption: init.body.get("caption"),
					parse_mode: init.body.get("parse_mode"),
					hasDocument: init.body.get("document") !== null,
				},
			});
			return new Response(JSON.stringify({ ok: true, result: { message_id: 99, date: 1_700_000_000, chat: { id: 7, type: "private" } } }));
		}
		const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		calls.push({ method, body });
		if (method === "sendMessage" && body.parse_mode === "HTML" && failHtmlOnce) {
			failHtmlOnce = false;
			return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag" }), {
				status: 400,
			});
		}
		if (method === "sendMessage") {
			return new Response(JSON.stringify({ ok: true, result: { message_id: 55, date: 1_700_000_000, chat: { id: 7, type: "private" }, text: body.text } }));
		}
		return new Response(JSON.stringify({ ok: true, result: true }));
	};

	const api = createTelegramApi({ token: "test-token", apiBase: "https://tg.test", fetchFn: mockFetch });
	const sent = await api.sendFormattedMessage(7, "Hello **world** https://example.com");
	assert.equal(sent.length, 1);
	// First attempt used HTML + disabled link preview; second retried plain text without parse_mode.
	assert.deepEqual(calls[0], {
		method: "sendMessage",
		body: {
			chat_id: 7,
			text: "Hello <b>world</b> https://example.com",
			parse_mode: "HTML",
			link_preview_options: { is_disabled: true },
		},
	});
	assert.deepEqual(calls[1], {
		method: "sendMessage",
		body: {
			chat_id: 7,
			text: "Hello world https://example.com",
			link_preview_options: { is_disabled: true },
		},
	});

	// Reaction normalization maps ⏳ -> 👀 and undefined -> [].
	await api.setMessageReaction(7, 12, "⏳");
	await api.setMessageReaction(7, 12, undefined);
	assert.deepEqual(calls[2], {
		method: "setMessageReaction",
		body: { chat_id: 7, message_id: 12, reaction: [{ type: "emoji", emoji: "👀" }] },
	});
	assert.deepEqual(calls[3], {
		method: "setMessageReaction",
		body: { chat_id: 7, message_id: 12, reaction: [] },
	});

	// Outbound document upload formats caption as HTML.
	await api.sendDocument(7, { data: new Uint8Array([1, 2, 3]), filename: "report.pdf" }, { caption: "See **summary**" });
	assert.deepEqual(calls[4], {
		method: "sendDocument",
		body: { chat_id: "7", caption: "See <b>summary</b>", parse_mode: "HTML", hasDocument: true },
	});
});

test("startTelegram end-to-end: pairs owner, loads telegram.md formatting, delivers HTML, syncs reactions, and handles NO_REPLY + inbound reaction", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-tg-e2e-"));
	try {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const requests: ModelContext[] = [];
		faux.setResponses([
			(request) => {
				requests.push(request);
				return fauxAssistantMessage(fauxToolCall("react", { emoji: "✅" }), { stopReason: "toolUse" });
			},
			(request) => {
				requests.push(request);
				return fauxAssistantMessage("All **done** — see [docs](https://example.com).");
			},
			(request) => {
				requests.push(request);
				return fauxAssistantMessage("NO_REPLY");
			},
		]);

		const config: Config = {
			...defaults,
			provider: "faux",
			model: "faux-1",
			thinkingLevel: "off",
			timeZone: "UTC",
			telegramToken: "fake-token",
			telegramAllowedUsers: [],
			telegramAllowedGroups: [],
		};
		const agent = await openAgent(
			await openNodeSqliteStorage(join(dir, "pclaw.sqlite")),
			{ config, models, notes: new Notes(join(dir, "notes.md")) },
			BACKGROUND_CONTEXT,
		);

		const updateQueue: TelegramUpdate[][] = [
			[
				{
					update_id: 1,
					message: {
						message_id: 100,
						date: 1_700_000_000,
						chat: { id: 501, type: "private" },
						from: { id: 501, first_name: "Henry" },
						text: "status check?",
					},
				},
			],
		];
		let wakePoll: (() => void) | undefined;
		const sentMessages: Record<string, unknown>[] = [];
		const reactions: Record<string, unknown>[] = [];
		const actions: Record<string, unknown>[] = [];
		const pollParams: Record<string, unknown>[] = [];
		let pairedOwner: string | undefined;

		const waitFor = (predicate: () => boolean, ms = 5_000) =>
			new Promise<void>((resolve, reject) => {
				const deadline = Date.now() + ms;
				const tick = () => {
					if (predicate()) resolve();
					else if (Date.now() > deadline) reject(new Error("timed out waiting for Telegram condition"));
					else setTimeout(tick, 15);
				};
				tick();
			});

		const mockFetch: typeof fetch = async (input, init) => {
			const method = String(input).split("/").pop()!;
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			if (method === "getMe") {
				return new Response(JSON.stringify({ ok: true, result: { id: 999, is_bot: true, username: "pclaw_test_bot" } }));
			}
			if (method === "getUpdates") {
				pollParams.push(body);
				if (updateQueue.length > 0) {
					return new Response(JSON.stringify({ ok: true, result: updateQueue.shift()! }));
				}
				return new Promise<Response>((resolve, reject) => {
					const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
					init?.signal?.addEventListener("abort", onAbort, { once: true });
					wakePoll = () => {
						init?.signal?.removeEventListener("abort", onAbort);
						resolve(new Response(JSON.stringify({ ok: true, result: updateQueue.shift() ?? [] })));
					};
				});
			}
			if (method === "sendMessage") {
				sentMessages.push(body);
				return new Response(
					JSON.stringify({ ok: true, result: { message_id: 200 + sentMessages.length, date: 1_700_000_010, chat: { id: 501, type: "private" } } }),
				);
			}
			if (method === "setMessageReaction") {
				reactions.push(body);
				return new Response(JSON.stringify({ ok: true, result: true }));
			}
			if (method === "sendChatAction") {
				actions.push(body);
				return new Response(JSON.stringify({ ok: true, result: true }));
			}
			return new Response(JSON.stringify({ ok: true, result: true }));
		};

		const tg = await startTelegram(agent, config, BACKGROUND_CONTEXT, {
			apiBase: "https://tg.test",
			fetchFn: mockFetch,
			mediaGroupDelayMs: 25,
			pollTimeoutSeconds: 1,
			inboxDir: join(dir, "inbox"),
			voiceDir: join(dir, "voice"),
			onOwnerPaired: (id) => {
				pairedOwner = id;
			},
		});

		try {
			await waitFor(() => sentMessages.length >= 1 && reactions.length >= 1);
			assert.equal(pairedOwner, "501");
			assert.deepEqual(pollParams[0]?.allowed_updates, ["message", "edited_message", "message_reaction", "callback_query"]);
			assert.equal(sentMessages[0]?.parse_mode, "HTML");
			assert.deepEqual(sentMessages[0]?.link_preview_options, { is_disabled: true });
			assert.equal(sentMessages[0]?.text, 'All <b>done</b> — see <a href="https://example.com">docs</a>.');
			// `✅` from react tool was automatically normalized to Telegram-valid `👍`.
			assert.deepEqual(reactions[0], {
				chat_id: "501",
				message_id: 100,
				reaction: [{ type: "emoji", emoji: "👍" }],
			});
			// System prompt automatically included src/prompts/formatting/telegram.md via channelOf -> "telegram".
			assert.match(JSON.stringify(requests[0]), /Formatting for Telegram/);
			assert.ok(actions.some((a) => a.action === "typing"));

			// Send an inbound user reaction on the bot's message #201; model responds NO_REPLY so nothing extra is sent.
			updateQueue.push([
				{
					update_id: 2,
					message_reaction: {
						chat: { id: 501, type: "private" },
						message_id: 201,
						user: { id: 501, first_name: "Henry" },
						date: 1_700_000_020,
						old_reaction: [],
						new_reaction: [{ type: "emoji", emoji: "🔥" }],
					},
				},
			]);
			wakePoll?.();
			await waitFor(() => requests.length >= 3);
			assert.match(JSON.stringify(requests[2]?.messages.at(-1)), /reacted 🔥 to your message/);
			assert.equal(sentMessages.length, 1);
		} finally {
			await tg.stop();
			await agent.harness.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("telegramTypingTargets picks active workers and jobs on telegram routes only", () => {
	assert.deepEqual(
		telegramTypingTargets(
			[
				{ address: "telegram:dm:1", workers: [{ status: "working" }] },
				{ address: "discord:dm:2", workers: [{ status: "working" }] },
			],
			[
				{ origin: "telegram:group:-100", state: "working", background: true },
				{ origin: "telegram:dm:3", state: "done" },
				{ origin: "discord:dm:4", state: "working" },
			],
		),
		["telegram:dm:1", "telegram:group:-100"],
	);
});

test("startTelegram voice memos: ✍ while heard, a silent quote, ✍ cleared after a plain answer, and a model reaction kept", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-tg-voice-e2e-"));
	try {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			() => fauxAssistantMessage("Noted, groceries at 5."),
			() => fauxAssistantMessage(fauxToolCall("react", { emoji: "🏈" }), { stopReason: "toolUse" }),
			() => fauxAssistantMessage("Go team."),
		]);
		const config: Config = {
			...defaults,
			provider: "faux",
			model: "faux-1",
			thinkingLevel: "off",
			timeZone: "UTC",
			telegramToken: "fake-token",
			telegramOwnerId: "501",
			telegramAllowedUsers: [],
			telegramAllowedGroups: [],
			speechUrl: "http://speech.test",
		};
		const agent = await openAgent(
			await openNodeSqliteStorage(join(dir, "pclaw.sqlite")),
			{ config, models, notes: new Notes(join(dir, "notes.md")) },
			BACKGROUND_CONTEXT,
		);
		const voiceUpdate = (updateId: number, messageId: number): TelegramUpdate => ({
			update_id: updateId,
			message: {
				message_id: messageId,
				date: 1_700_000_000 + updateId,
				chat: { id: 501, type: "private" },
				from: { id: 501, first_name: "Henry" },
				voice: { file_id: `memo-${messageId}`, duration: 3, mime_type: "audio/ogg", file_size: 400 },
			},
		});
		const updateQueue: TelegramUpdate[][] = [[voiceUpdate(1, 100)]];
		let wakePoll: (() => void) | undefined;
		const sentMessages: Record<string, unknown>[] = [];
		const reactions: Record<string, unknown>[] = [];
		const waitFor = (predicate: () => boolean, ms = 5_000) =>
			new Promise<void>((resolve, reject) => {
				const deadline = Date.now() + ms;
				const tick = () => {
					if (predicate()) resolve();
					else if (Date.now() > deadline) reject(new Error("timed out waiting for Telegram condition"));
					else setTimeout(tick, 15);
				};
				tick();
			});
		const mockFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url.includes("/file/bot")) return new Response(new Uint8Array([1, 2, 3]));
			const method = url.split("/").pop()!;
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			if (method === "getMe") return new Response(JSON.stringify({ ok: true, result: { id: 999, is_bot: true, username: "pclaw_test_bot" } }));
			if (method === "getUpdates") {
				if (updateQueue.length > 0) return new Response(JSON.stringify({ ok: true, result: updateQueue.shift()! }));
				return new Promise<Response>((resolve, reject) => {
					const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
					init?.signal?.addEventListener("abort", onAbort, { once: true });
					wakePoll = () => {
						init?.signal?.removeEventListener("abort", onAbort);
						resolve(new Response(JSON.stringify({ ok: true, result: updateQueue.shift() ?? [] })));
					};
				});
			}
			if (method === "getFile") return new Response(JSON.stringify({ ok: true, result: { file_id: body.file_id, file_path: `voice/${String(body.file_id)}.oga` } }));
			if (method === "sendMessage") {
				sentMessages.push(body);
				return new Response(
					JSON.stringify({ ok: true, result: { message_id: 200 + sentMessages.length, date: 1_700_000_010, chat: { id: 501, type: "private" } } }),
				);
			}
			if (method === "setMessageReaction") reactions.push(body);
			return new Response(JSON.stringify({ ok: true, result: true }));
		};
		const transcripts = ["grab groceries at five", "did the niners win"];
		const tg = await startTelegram(agent, config, BACKGROUND_CONTEXT, {
			apiBase: "https://tg.test",
			fetchFn: mockFetch,
			pollTimeoutSeconds: 1,
			captionlessDebounceMs: 10,
			inboxDir: join(dir, "inbox"),
			voiceDir: join(dir, "voice"),
			transcribeFn: async () => ({ text: transcripts.shift() ?? "", seconds: 3, ms: 20 }),
		});
		const reactionsOn = (messageId: number) =>
			reactions.filter((r) => r.message_id === messageId).map((r) => (r.reaction as { emoji: string }[])[0]?.emoji ?? "");

		try {
			// A quick answer with no reaction: ✍ comes off once the answer lands.
			await waitFor(() => sentMessages.length >= 2 && reactionsOn(100).length >= 2);
			assert.deepEqual(sentMessages[0], {
				chat_id: 501,
				text: "<blockquote>grab groceries at five</blockquote>",
				parse_mode: "HTML",
				reply_parameters: { message_id: 100, allow_sending_without_reply: true },
				disable_notification: true,
				link_preview_options: { is_disabled: true },
			});
			// The transcript quote doesn't move the chat on: the answer right under it stays plain.
			assert.equal(sentMessages[1]?.text, "Noted, groceries at 5.");
			assert.equal(sentMessages[1]?.reply_parameters, undefined);
			assert.deepEqual(reactionsOn(100), ["✍", ""]);

			// The model reacts 🏈 (shown as 🏆): it replaces ✍ and the answer never clears it.
			updateQueue.push([voiceUpdate(2, 101)]);
			wakePoll?.();
			await waitFor(() => sentMessages.length >= 4 && reactionsOn(101).length >= 2);
			assert.equal(sentMessages[2]?.text, "<blockquote>did the niners win</blockquote>");
			assert.equal(sentMessages[3]?.text, "Go team.");
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.deepEqual(reactionsOn(101), ["✍", "🏆"]);
			assert.deepEqual(reactionsOn(100), ["✍", ""]);
		} finally {
			await tg.stop();
			await agent.harness.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("pagePreviewUrl picks the published page a message links to, never a source link", () => {
	const base = "https://grug.h14h.com";
	const page = "https://grug.h14h.com/hen12345/glenwood-springs-winter/";
	assert.equal(pagePreviewUrl(`Soak + caves carry trip.\n${page}`, base), page);
	assert.equal(pagePreviewUrl("Soak + caves.\nhttps://grug.h14h.com/hen12345/glenwood-springs-winter", `${base}/`), page);
	assert.equal(pagePreviewUrl(`[Guide](${page}) via https://www.hotspringspool.com/`, base), page);
	assert.equal(pagePreviewUrl(`Sources https://example.com/a and ${page}`, base), page);
	// The shelf counts when it's the only page link; a page beats the shelf
	assert.equal(pagePreviewUrl("All pages: https://grug.h14h.com/hen12345/", base), "https://grug.h14h.com/hen12345/");
	assert.equal(pagePreviewUrl(`Shelf https://grug.h14h.com/hen12345/ and ${page}`, base), page);
	assert.equal(pagePreviewUrl("Pool opens 9am: https://hotspringspool.com/", base), undefined);
	assert.equal(pagePreviewUrl("https://grug.h14h.com.evil.test/hen12345/x/", base), undefined);
	assert.equal(pagePreviewUrl(page, undefined), undefined);
});

test("pagePreviewUrl previews private /p/ share links with the large card", async () => {
	const base = "https://grug.h14h.com";
	const share = "https://grug.h14h.com/p/q7Smp29RH6rL/";
	assert.equal(pagePreviewUrl(`Soak + caves carry trip.\n${share}`, base), share);
	assert.equal(pagePreviewUrl("Soak.\nhttps://grug.h14h.com/p/q7Smp29RH6rL", base), share);
	assert.equal(pagePreviewUrl(`[Guide](${share}) via https://www.hotspringspool.com/`, base), share);
	assert.equal(pagePreviewUrl(`Shelf https://grug.h14h.com/hen12345/ and ${share}`, base), share);
	// Not a token: too short, too long, or not under the pages host
	assert.equal(pagePreviewUrl("https://grug.h14h.com/p/short/", base), undefined);
	assert.equal(pagePreviewUrl("https://grug.h14h.com/p/q7Smp29RH6rLx/", base), undefined);
	assert.equal(pagePreviewUrl("https://grug.h14h.com.evil.test/p/q7Smp29RH6rL/", base), undefined);

	const sent: Record<string, unknown>[] = [];
	const api = createTelegramApi({
		token: "test-token",
		apiBase: "https://tg.test",
		fetchFn: async (_url, init) => {
			sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length, date: 1, chat: { id: 1, type: "private" } } }));
		},
	});
	const text = `Sox lot worth ~$40M/yr.\n${share}`;
	await api.sendFormattedMessage(501, text, { previewUrl: pagePreviewUrl(text, base)! });
	assert.deepEqual(sent[0]?.link_preview_options, { url: share, prefer_large_media: true });
});

test("sendFormattedMessage previews only the named page, on the chunk that carries it", async () => {
	const sent: Record<string, unknown>[] = [];
	const api = createTelegramApi({
		token: "test-token",
		apiBase: "https://tg.test",
		fetchFn: async (_url, init) => {
			sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length, date: 1, chat: { id: 1, type: "private" } } }));
		},
	});
	const page = "https://grug.h14h.com/hen12345/glenwood-springs-winter/";
	await api.sendFormattedMessage(501, `Soak + caves carry trip.\n${page}`, { previewUrl: page });
	assert.deepEqual(sent[0]?.link_preview_options, { url: page, prefer_large_media: true });

	await api.sendFormattedMessage(501, "No page here: https://hotspringspool.com/");
	assert.deepEqual(sent[1]?.link_preview_options, { is_disabled: true });

	// A long message splits; only the chunk with the page link previews it
	sent.length = 0;
	const long = `${"Soak in the pools all day. ".repeat(300)}\n\n${"Caves on Friday. ".repeat(200)}\n\n${page}`;
	await api.sendFormattedMessage(501, long, { previewUrl: page });
	assert.ok(sent.length >= 2);
	assert.deepEqual(sent.at(-1)?.link_preview_options, { url: page, prefer_large_media: true });
	for (const body of sent.slice(0, -1)) assert.deepEqual(body.link_preview_options, { is_disabled: true });
});

test("splitTelegramHtml keeps every word of one long plain-text run", () => {
	for (const text of ["Soak in the pools all day. ".repeat(300).trim(), "word ".repeat(2000).trim(), `${"a b ".repeat(1500)}\n\n${"c ".repeat(3000)}`.trim()]) {
		const chunks = splitTelegramHtml(text);
		assert.ok(chunks.length >= 2);
		for (const chunk of chunks) assert.ok(chunk.length <= TELEGRAM_MAX_MESSAGE);
		assert.equal(chunks.join(" ").split(/\s+/).filter(Boolean).length, text.split(/\s+/).filter(Boolean).length);
	}
});

test("Grug quick_search sets a fallback badge and Telegram retries only the current reaction", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-tg-quick-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const config: Config = {
		...defaults, provider: "faux", model: "faux-1", thinkingLevel: "off", allowT3: false,
		telegramToken: "fake-token", users: { owner: { name: "Test", telegram: "501" } },
	};
	const agent = await openAgent(await openNodeSqliteStorage(join(dir, "bot.sqlite")), {
		config, models, notes: new Notes(join(dir, "notes.md")), homeDir: dir,
	}, BACKGROUND_CONTEXT);
	const conversation = await agent.conversationFor("telegram:dm:501", BACKGROUND_CONTEXT);
	const updates: { id: number; emoji?: string }[] = [];
	const firstAttempt = Promise.withResolvers<void>();
	const sent: string[] = [];
	const tg = await startTelegram(agent, config, BACKGROUND_CONTEXT, {
		fetchFn: async (input, init) => {
			const method = String(input).split("/").pop();
			const body = JSON.parse(String(init?.body ?? "{}"));
			if (method === "getMe") return Response.json({ ok: true, result: { id: 999, username: "test_bot" } });
			if (method === "getUpdates") return new Promise<Response>((_, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
			});
			if (method === "setMessageReaction") {
				assert.equal(body.chat_id, "501");
				updates.push({ id: body.message_id, emoji: body.reaction[0]?.emoji });
				if (body.message_id === 103 && body.reaction[0]?.emoji === "⚡") {
					firstAttempt.resolve();
					return Response.json({ ok: false, error_code: 503 }, { status: 503 });
				}
				if (body.message_id === 102 && updates.filter((u) => u.id === 102).length === 1) {
					throw new TypeError("fetch failed", { cause: { code: "ETIMEDOUT" } });
				}
			}
			if (method === "sendMessage") {
				sent.push(body.text);
				return Response.json({ ok: true, result: { message_id: 200 + sent.length, date: 1_700_000_010, chat: { id: 501, type: "private" } } });
			}
			return Response.json({ ok: true, result: true });
		},
	});
	const env = { PCLAW_SEARCH: process.env.PCLAW_SEARCH, PARALLEL_API_KEY: process.env.PARALLEL_API_KEY };
	process.env.PCLAW_SEARCH = "parallel";
	process.env.PARALLEL_API_KEY = "test";
	t.mock.method(globalThis, "fetch", async () => Response.json({ results: [{ url: "https://example.org", title: "Cafe", excerpts: ["open till 2am"] }] }));
	const search = () => fauxAssistantMessage(fauxToolCall("quick_search", { query: "cafe hours" }), { stopReason: "toolUse" });
	const react = () => fauxAssistantMessage(fauxToolCall("react", { emoji: "🔥" }), { stopReason: "toolUse" });
	const answer = () => fauxAssistantMessage("Open until 2am.");
	const submit = async (id: number) => {
		await (await conversation.submit({ type: "input", content: "Cafe hours?", requestId: "telegram:" + id }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		const deadline = Date.now() + 3000;
		while ((!updates.some((u) => u.id === id) || sent.length < id - 99) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		assert.equal(sent.length, id - 99);
	};
	try {
		faux.setResponses([search(), answer(), react(), search(), answer(), react(), answer()]);
		await submit(100);
		assert.deepEqual(updates, [{ id: 100, emoji: "⚡" }]);
		await submit(101);
		assert.deepEqual(updates.filter((u) => u.id === 101), [{ id: 101, emoji: "🔥" }]);
		await submit(102);
		const deadline = Date.now() + 2000;
		while (updates.length < 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(updates.filter((u) => u.id === 102), [{ id: 102, emoji: "🔥" }, { id: 102, emoji: "🔥" }]);
		// Change the reaction before the temporary failure retries. The old badge must stay gone.
		faux.setResponses([search(), async () => { await firstAttempt.promise; return react(); }, answer()]);
		await submit(103);
		const until = Date.now() + 2000;
		while (updates.length < 6 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(updates.filter((u) => u.id === 103), [{ id: 103, emoji: "⚡" }, { id: 103, emoji: "🔥" }]);
	} finally {
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await tg.stop();
		await agent.harness.close(BACKGROUND_CONTEXT);
		agent.searchIndex.close();
	}
});

test("startTelegram: a retried model failure shows a silent status that each retry dissolves, and the answer takes it down", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-tg-status-"));
	try {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const busy = JSON.stringify({ error: { message: "This model is currently experiencing high demand.", code: 503 } });
		faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: busy }),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: busy }),
			fauxAssistantMessage("cli tools, mostly"),
		]);
		const config: Config = {
			...defaults,
			provider: "faux",
			model: "faux-1",
			thinkingLevel: "off",
			timeZone: "UTC",
			telegramToken: "fake-token",
			telegramAllowedUsers: [],
			telegramAllowedGroups: [],
		};
		const statusLines = {
			async write(_failure: unknown, { retrying, earlier = [] }: { retrying: boolean; earlier?: readonly string[] }) {
				return retrying ? `brain busy, try #${earlier.length + 2} soon` : "gave up";
			},
			async warm() {},
		};
		const agent = await openAgent(
			await openNodeSqliteStorage(join(dir, "pclaw.sqlite")),
			{ config, models, notes: new Notes(join(dir, "notes.md")), retryDelayMs: 150, statusLines },
			BACKGROUND_CONTEXT,
		);
		const updateQueue: TelegramUpdate[][] = [
			[{ update_id: 1, message: { message_id: 100, date: 1_700_000_000, chat: { id: 501, type: "private" }, from: { id: 501, first_name: "Henry" }, text: "what are they building with it?" } }],
		];
		/** Sends and deletes in order: "send <id> <text> [silent]" and "delete <id>". */
		const calls: string[] = [];
		let nextId = 200;
		const mockFetch: typeof fetch = async (input, init) => {
			const method = String(input).split("/").pop()!;
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			if (method === "getMe") return new Response(JSON.stringify({ ok: true, result: { id: 999, is_bot: true, username: "pclaw_test_bot" } }));
			if (method === "getUpdates") {
				if (updateQueue.length > 0) return new Response(JSON.stringify({ ok: true, result: updateQueue.shift()! }));
				return new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
				});
			}
			if (method === "sendMessage") {
				const id = ++nextId;
				calls.push(`send ${id} ${String(body.text)}${body.disable_notification === true ? " [silent]" : ""}`);
				return new Response(JSON.stringify({ ok: true, result: { message_id: id, date: 1_700_000_010, chat: { id: 501, type: "private" } } }));
			}
			if (method === "deleteMessage") calls.push(`delete ${String(body.message_id)}`);
			return new Response(JSON.stringify({ ok: true, result: true }));
		};
		const tg = await startTelegram(agent, config, BACKGROUND_CONTEXT, {
			apiBase: "https://tg.test",
			fetchFn: mockFetch,
			pollTimeoutSeconds: 1,
			inboxDir: join(dir, "inbox"),
			voiceDir: join(dir, "voice"),
		});
		try {
			const deadline = Date.now() + 10_000;
			while (calls.length < 5 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
			assert.deepEqual(calls, [
				"send 201 brain busy, try #2 soon [silent]",
				"send 202 brain busy, try #3 soon [silent]",
				"delete 201",
				"send 203 cli tools, mostly",
				"delete 202",
			]);
		} finally {
			await tg.stop();
			await agent.harness.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("startTelegram shows a list of changes with buttons, and only the owner's tap in their own chat counts", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pclaw-tg-cards-"));
	const models = createModels();
	models.setProvider(fauxProvider().provider);
	const config: Config = { ...defaults, provider: "faux", model: "faux-1", telegramToken: "fake-token", telegramOwnerId: "501" };
	const agent = await openAgent(await openNodeSqliteStorage(join(dir, "pclaw.sqlite")), { config, models, notes: new Notes(join(dir, "notes.md")) }, BACKGROUND_CONTEXT);
	const calls: { method: string; body: Record<string, unknown> }[] = [];
	const tap = (update_id: number, from: number, type: "private" | "group", data: string): TelegramUpdate => ({
		update_id,
		callback_query: { id: `q${update_id}`, from: { id: from, first_name: "A" }, message: { message_id: 7, chat: { id: type === "private" ? from : -5, type } }, data },
	});
	const updates: TelegramUpdate[] = [tap(1, 502, "private", "app-change:3:approve"), tap(2, 501, "group", "app-change:3:approve"), tap(3, 501, "private", "something-else"), tap(4, 501, "private", "app-change:3:approve")];
	const presses: unknown[][] = [];
	let surface: CardSurface | undefined;
	const apps = {
		registerCards: (_channel: string, given: CardSurface) => ((surface = given), () => (surface = undefined)),
		press: async (...args: unknown[]) => void presses.push(args),
	} as unknown as NonNullable<typeof agent.apps>;
	const tg = await startTelegram({ ...agent, apps }, config, BACKGROUND_CONTEXT, {
		apiBase: "https://tg.test",
		inboxDir: join(dir, "inbox"),
		voiceDir: join(dir, "voice"),
		fetchFn: async (input, init) => {
			const method = String(input).split("/").pop()!;
			const reply = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));
			if (method === "getUpdates") {
				if (updates.length > 0) return reply(updates.splice(0));
				return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
			}
			calls.push({ method, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
			return reply(method === "getMe" ? { id: 999, is_bot: true } : { message_id: 77 });
		},
	});
	try {
		for (let tries = 0; tries < 200 && calls.filter((call) => call.method === "answerCallbackQuery").length < 4; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(presses, [["telegram:dm:501", 3, "approve"]]);

		const text = "Monarch changes #3\n• <b>*Shop*</b>: → Groceries";
		assert.equal(await surface!.send("telegram:dm:501", { list: 3, text, buttons: [{ action: "approve", label: "Approve" }] }), "77");
		const sent = calls.find((call) => call.method === "sendMessage")!.body;
		assert.equal(sent.text, text);
		assert.equal(sent.parse_mode, undefined);
		assert.deepEqual(sent.reply_markup, { inline_keyboard: [[{ text: "Approve", callback_data: "app-change:3:approve" }]] });
		await surface!.edit("telegram:dm:501", "77", { list: 3, text: "Dismissed", buttons: [] });
		assert.deepEqual(calls.find((call) => call.method === "editMessageText")!.body.reply_markup, { inline_keyboard: [] });

		const chat = { id: 501, type: "private" as const };
		const quoted: TelegramMessage = { message_id: 9, date: 1, chat, reply_to_message: { message_id: 77, date: 1, chat, from: { id: 999, first_name: "P" }, text }, quote: { text: "Shop", position: 0 } };
		assert.match(extractReplyContext(quoted, 999, "UTC").join("\n"), /"\(Monarch change list #3\)"/);
		assert.doesNotMatch(extractReplyContext(quoted, 999, "UTC").join("\n"), /Shop/);
	} finally {
		await tg.stop();
		await agent.harness.close(BACKGROUND_CONTEXT);
		await rm(dir, { recursive: true, force: true });
	}
	assert.equal(surface, undefined);
});
