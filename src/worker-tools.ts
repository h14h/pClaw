/**
 * Tools pclaw gives its pi workers, loaded with `pi -e`. Replaces the search extensions in the owner's own pi setup,
 * which run every search through a Grok request and send one question to several search tools at once.
 */
import { num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { callGoogleSocket } from "./google-worker-mcp.ts";
import { publishPage } from "./pages.ts";
import { chosenService, findInPage, formatSearch, pageWindow, readPage, search } from "./search.ts";

/** `details` stays in the session file, not the model's context: which search service answered, for comparing them. */
type Text = { content: { type: "text"; text: string }[]; details: Record<string, string> };
const text = (value: string, details: Record<string, string> = {}): Text => ({ content: [{ type: "text", text: value }], details });

type ToolApi = {
	registerTool(tool: {
		name: string;
		label: string;
		description: string;
		parameters: unknown;
		execute(id: string, params: never, signal?: AbortSignal): Promise<Text>;
	}): void;
};

export default function (pi: ToolApi) {
	pi.registerTool({
		name: "search",
		label: "Search",
		description:
			"Search the web. Fast (a second or two). Returns sources with excerpts. Search one question at a time and read " +
			"the results before searching again; run several searches together only when they're about different things.",
		parameters: obj({
			query: str({ description: "What to find, as a specific query." }),
			max_results: opt(num({ description: "Sources to return, 1-10. Default 5." })),
		}, { open: true }),
		async execute(_id, params: { query: string; max_results?: number }, signal) {
			const maxResults = Math.min(Math.max(Math.round(params.max_results ?? 5), 1), 10);
			const service = chosenService("search");
			const started = performance.now();
			const found = await search(params.query, { maxResults, service, ...(signal ? { signal } : {}) });
			return text(formatSearch(params.query, found), { service, ms: String(Math.round(performance.now() - started)) });
		},
	});
	// Pages read in this job, so paging through one or searching it again doesn't refetch it.
	const pages = new Map<string, Promise<string>>();
	const service = chosenService("pages");
	pi.registerTool({
		name: "read_page",
		label: "Read page",
		description:
			"Read a web page as text, 8,000 characters at a time. Use it to confirm a fact, price, or date at its source. " +
			"For a long page, pass `find` with a few words to get just the passages that mention them, or `offset` to read " +
			"further on. Pages are cached for this job, so both are cheap. For pages that need a login or a lot of " +
			"JavaScript, try bash with curl.",
		parameters: obj({
			url: str(),
			find: opt(str({ description: "A few words to look for; returns the matching passages." })),
			offset: opt(num({ description: "Character to start from, for reading further on." })),
		}, { open: true }),
		async execute(_id, params: { url: string; find?: string; offset?: number }, signal) {
			let page = pages.get(params.url);
			if (page === undefined) {
				page = readPage(params.url, { service, ...(signal ? { signal } : {}) });
				pages.set(params.url, page);
				page.catch(() => pages.delete(params.url));
			}
			const started = performance.now();
			const content = await page;
			return text(params.find ? findInPage(content, params.find) : pageWindow(content, params.offset), { service, ms: String(Math.round(performance.now() - started)) });
		},
	});
	if (process.env.PCLAW_DISABLE_PAGES !== "1" && (process.env.PCLAW_PAGES_URL || process.env.PCLAW_PAGE_PUBLISHER)) {
		pi.registerTool({
			name: "publish_page",
			label: "Publish page",
			description:
				"Publish a web page you built under pages/<slug>/ (see the page skill). Checks it, and returns its address " +
				"on the person's private network. Call it again after changing a page.",
			parameters: obj({ slug: str({ description: "The page's folder name under pages/." }) }, { open: true }),
			async execute(_id, params: { slug: string }) {
				const url = await publishPage(process.cwd(), params.slug, {
					...(process.env.PCLAW_PAGES_URL ? { pagesUrl: process.env.PCLAW_PAGES_URL } : {}),
					...(process.env.PCLAW_PAGE_PUBLISHER ? { publisher: process.env.PCLAW_PAGE_PUBLISHER } : {}),
				});
				return text(`Published: ${url}`);
			},
		});
	}
	if (process.env.PCLAW_GOOGLE_SOCK) {
		const sockPath = process.env.PCLAW_GOOGLE_SOCK;
		pi.registerTool({
			name: "google_workspace",
			label: "Google Workspace",
			description:
				"Call Google Workspace tools (Gmail, Calendar, Drive, Sheets) over pclaw's host bridge. Pass tool=\"list\" to inspect available tool names and schemas, or pass a tool name (e.g. google_calendar_events, google_gmail_search, google_gmail_download_attachment, google_drive_download, google_sheets_read, google_gmail_create_draft) with an arguments object.",
			parameters: obj(
				{
					tool: str({ description: '"list" to list all tools and schemas, or a google_* tool name.' }),
					arguments: opt(unknown({ description: "JSON object of arguments for the tool." })),
				},
				{ open: true },
			),
			async execute(_id, params: { tool: string; arguments?: unknown }) {
				if (params.tool === "list") {
					const res = await callGoogleSocket(sockPath, "tools/list");
					return text(JSON.stringify(res.tools ?? [], null, 2));
				}
				const args =
					typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
						? (params.arguments as Record<string, unknown>)
						: {};
				const res = await callGoogleSocket(sockPath, "tools/call", { name: params.tool, arguments: args });
				const content = Array.isArray(res.content) ? (res.content as { text?: string }[]) : [];
				const out = content.map((part) => part.text ?? "").join("\n") || "(empty)";
				if (res.isError === true) throw new Error(out);
				return text(out);
			},
		});
	}
}
