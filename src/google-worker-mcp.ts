/**
 * Host-side per-run Unix-socket MCP bridge giving local workers safe, file-aware Google Workspace access
 * without ever exposing OAuth tokens or client secrets inside a worker's sandbox or environment.
 *
 * - File downloads (Gmail attachments, Drive files, Sheets/Docs PDF exports) write directly into `workDir`.
 * - Draft attachments (`attachment_paths`) and Drive uploads (`file_path`) read directly from `workDir` or `inboxDir`.
 * - Sending emails and permanent deletes are intentionally excluded.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { GoogleSignInNeeded, type GoogleWorkspaceClient } from "./google.ts";

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_OUTPUT = 32_000;

export type GoogleMcpBridge = {
	socketPath: string;
	close(): Promise<void>;
};

export const GOOGLE_WORKER_TOOLS = [
	{
		name: "google_calendar_list",
		description: "Google Calendar: list calendars (ids, names, time zones).",
		inputSchema: { type: "object", additionalProperties: false, properties: {} },
	},
	{
		name: "google_calendar_events",
		description:
			"Google Calendar: list or search events in a date window. Returns start, end, allDay, and exact durationMinutes for timed events.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				calendar_id: { type: "string", description: 'Calendar ID (default "primary").' },
				time_min: { type: "string", description: "ISO 8601 start timestamp, e.g. 2026-03-01T00:00:00Z." },
				time_max: { type: "string", description: "ISO 8601 end timestamp, e.g. 2026-04-01T00:00:00Z." },
				query: { type: "string", description: "Optional search text." },
				max_results: { type: "integer", minimum: 1, maximum: 250 },
			},
		},
	},
	{
		name: "google_calendar_create_event",
		description: "Google Calendar: create a personal calendar event (never emails external attendees).",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["summary", "start", "end"],
			properties: {
				calendar_id: { type: "string" },
				summary: { type: "string" },
				start: { type: "string", description: "ISO 8601 datetime or YYYY-MM-DD." },
				end: { type: "string", description: "ISO 8601 datetime or exclusive YYYY-MM-DD." },
				description: { type: "string" },
				location: { type: "string" },
				time_zone: { type: "string" },
			},
		},
	},
	{
		name: "google_calendar_update_event",
		description: "Google Calendar: update fields on an existing event (never sends invite emails).",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["event_id"],
			properties: {
				event_id: { type: "string" },
				calendar_id: { type: "string" },
				summary: { type: "string" },
				start: { type: "string" },
				end: { type: "string" },
				description: { type: "string" },
				location: { type: "string" },
				time_zone: { type: "string" },
			},
		},
	},
	{
		name: "google_gmail_search",
		description: "Gmail: search messages using Gmail query syntax. Returns headers, snippets, and attachment metadata.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				query: { type: "string" },
				max_results: { type: "integer", minimum: 1, maximum: 100 },
				label_ids: { type: "array", items: { type: "string" } },
				include_spam_trash: { type: "boolean" },
			},
		},
	},
	{
		name: "google_gmail_read",
		description: "Gmail: read a single message's decoded text body, headers, and attachment IDs.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["message_id"],
			properties: { message_id: { type: "string" } },
		},
	},
	{
		name: "google_gmail_thread",
		description: "Gmail: read all messages in a thread.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["thread_id"],
			properties: { thread_id: { type: "string" } },
		},
	},
	{
		name: "google_gmail_download_attachment",
		description:
			"Gmail: download a message attachment directly into a file inside your workspace directory (for PDFs, receipts, CSVs, images).",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["message_id", "attachment_id", "output_path"],
			properties: {
				message_id: { type: "string" },
				attachment_id: { type: "string" },
				output_path: { type: "string", description: "Relative path inside your workspace, e.g. receipts/vendor.pdf." },
			},
		},
	},
	{
		name: "google_gmail_list_labels",
		description: "Gmail: list label IDs and names.",
		inputSchema: { type: "object", additionalProperties: false, properties: {} },
	},
	{
		name: "google_gmail_modify_labels",
		description: "Gmail: add or remove labels on a message (e.g. remove INBOX to archive).",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["message_id"],
			properties: {
				message_id: { type: "string" },
				add_label_ids: { type: "array", items: { type: "string" } },
				remove_label_ids: { type: "array", items: { type: "string" } },
			},
		},
	},
	{
		name: "google_gmail_list_drafts",
		description: "Gmail: list existing drafts.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: { max_results: { type: "integer", minimum: 1, maximum: 50 } },
		},
	},
	{
		name: "google_gmail_create_draft",
		description:
			"Gmail: create a draft email (never sends it). Supports attaching local workspace files (such as invoice PDFs) via attachment_paths.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["body"],
			properties: {
				to: { type: "array", items: { type: "string" } },
				cc: { type: "array", items: { type: "string" } },
				bcc: { type: "array", items: { type: "string" } },
				subject: { type: "string" },
				body: { type: "string" },
				html_body: { type: "string" },
				reply_to_message_id: { type: "string" },
				thread_id: { type: "string" },
				attachment_paths: {
					type: "array",
					items: { type: "string" },
					description: "Workspace file paths to attach (e.g. [\"invoices/2026-03-invoice.pdf\"]).",
				},
			},
		},
	},
	{
		name: "google_gmail_update_draft",
		description: "Gmail: replace an existing draft (supports attachment_paths; never sends it).",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["draft_id", "body"],
			properties: {
				draft_id: { type: "string" },
				to: { type: "array", items: { type: "string" } },
				cc: { type: "array", items: { type: "string" } },
				bcc: { type: "array", items: { type: "string" } },
				subject: { type: "string" },
				body: { type: "string" },
				html_body: { type: "string" },
				reply_to_message_id: { type: "string" },
				thread_id: { type: "string" },
				attachment_paths: { type: "array", items: { type: "string" } },
			},
		},
	},
	{
		name: "google_drive_search",
		description: "Google Drive: search files and folders.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				name_contains: { type: "string" },
				query: { type: "string" },
				mime_type: { type: "string" },
				folder_id: { type: "string" },
				max_results: { type: "integer", minimum: 1, maximum: 100 },
			},
		},
	},
	{
		name: "google_drive_copy",
		description: "Google Drive: copy a file (such as an invoice Google Sheet template).",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["file_id"],
			properties: {
				file_id: { type: "string" },
				name: { type: "string" },
				parent_folder_id: { type: "string" },
			},
		},
	},
	{
		name: "google_drive_download",
		description:
			"Google Drive: download a Drive file or export a Google Doc/Sheet/Slide (e.g. export_mime_type=\"application/pdf\") straight into your workspace.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["file_id", "output_path"],
			properties: {
				file_id: { type: "string" },
				output_path: { type: "string", description: "Relative path inside your workspace, e.g. invoices/march.pdf." },
				export_mime_type: {
					type: "string",
					description: 'Required for Google Docs/Sheets/Slides (e.g. "application/pdf", "text/csv"). Omit for binary files.',
				},
			},
		},
	},
	{
		name: "google_drive_upload",
		description: "Google Drive: upload a file from your workspace into Drive.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["file_path"],
			properties: {
				file_path: { type: "string", description: "Path inside your workspace." },
				name: { type: "string", description: "Filename in Drive (defaults to local basename)." },
				mime_type: { type: "string", description: "Optional MIME type (inferred from extension if omitted)." },
				parent_folder_id: { type: "string" },
			},
		},
	},
	{
		name: "google_sheets_create",
		description: "Google Sheets: create a new Google Spreadsheet with an optional list of tab names. Returns spreadsheetId and spreadsheetUrl.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["title"],
			properties: {
				title: { type: "string", description: "Spreadsheet title." },
				sheet_titles: { type: "array", items: { type: "string" }, description: 'Optional initial tab names, e.g. ["Summary", "Log"].' },
			},
		},
	},
	{
		name: "google_sheets_get",
		description: "Google Sheets: get spreadsheet title, URL, and sheet tab names/dimensions.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["spreadsheet_id"],
			properties: { spreadsheet_id: { type: "string" } },
		},
	},
	{
		name: "google_sheets_read",
		description: "Google Sheets: read values from a range in A1 notation (e.g. `Sheet1!A1:H40`).",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["spreadsheet_id", "range"],
			properties: { spreadsheet_id: { type: "string" }, range: { type: "string" } },
		},
	},
	{
		name: "google_sheets_write",
		description: "Google Sheets: write a 2D array of values to a range in A1 notation.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["spreadsheet_id", "range", "values"],
			properties: {
				spreadsheet_id: { type: "string" },
				range: { type: "string" },
				values: { type: "array", items: { type: "array" } },
				value_input_option: { type: "string", enum: ["USER_ENTERED", "RAW"] },
			},
		},
	},
	{
		name: "google_sheets_append",
		description: "Google Sheets: append rows to a sheet range.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["spreadsheet_id", "range", "values"],
			properties: {
				spreadsheet_id: { type: "string" },
				range: { type: "string" },
				values: { type: "array", items: { type: "array" } },
				value_input_option: { type: "string", enum: ["USER_ENTERED", "RAW"] },
			},
		},
	},
	{
		name: "google_sheets_batch_update",
		description: "Google Sheets: run raw spreadsheets.batchUpdate requests (duplicate tabs, formatting, resize columns, etc.).",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["spreadsheet_id", "requests"],
			properties: {
				spreadsheet_id: { type: "string" },
				requests: { type: "array", items: { type: "object" } },
			},
		},
	},
] as const;

const MIME_BY_EXT: Record<string, string> = {
	".pdf": "application/pdf",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".csv": "text/csv",
	".txt": "text/plain",
	".md": "text/markdown",
	".json": "application/json",
	".html": "text/html",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".zip": "application/zip",
};

function inferMime(filePath: string): string {
	return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function isWithinRoot(target: string, root: string): boolean {
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return target === root || target.startsWith(prefix);
}

/** Resolve a write destination strictly inside `workDir`, refusing `..` escapes or symlink escapes. */
function resolveWritePath(rawPath: string, workDir: string): string {
	const clean = rawPath.trim();
	if (!clean || /[\x00-\x1f]/.test(clean)) throw new Error("Invalid output_path.");
	mkdirSync(workDir, { recursive: true, mode: 0o700 });
	const realWork = realpathSync(workDir);
	const candidate = resolve(realWork, clean);
	if (!isWithinRoot(candidate, realWork) || candidate === realWork) {
		throw new Error(`output_path must stay inside the workspace (${realWork}).`);
	}
	const parent = dirname(candidate);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	const realParent = realpathSync(parent);
	if (!isWithinRoot(realParent, realWork)) {
		throw new Error("output_path resolves outside the workspace.");
	}
	return join(realParent, basename(candidate));
}

/** Resolve a readable file strictly inside `workDir` or `inboxDir`. */
function resolveReadFile(rawPath: string, workDir: string, inboxDir?: string): { path: string; data: Buffer; filename: string } {
	const clean = rawPath.trim();
	if (!clean || /[\x00-\x1f]/.test(clean)) throw new Error(`Invalid file path: ${rawPath}`);
	const candidate = clean.startsWith("/") ? resolve(clean) : resolve(workDir, clean);
	if (!existsSync(candidate)) throw new Error(`File not found: ${rawPath}`);
	const realTarget = realpathSync(candidate);
	const roots = [workDir, ...(inboxDir ? [inboxDir] : [])]
		.filter((root) => existsSync(root))
		.map((root) => realpathSync(root));
	if (!roots.some((root) => isWithinRoot(realTarget, root))) {
		throw new Error(`Access denied: "${rawPath}" is outside the workspace/inbox.`);
	}
	const stat = statSync(realTarget);
	if (!stat.isFile()) throw new Error(`Not a file: ${rawPath}`);
	if (stat.size > MAX_ATTACHMENT_BYTES) {
		throw new Error(`File "${basename(realTarget)}" exceeds the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MiB limit.`);
	}
	return { path: realTarget, data: readFileSync(realTarget), filename: basename(realTarget) };
}

type RpcRequest = {
	id?: string | number;
	method: string;
	params?: {
		name?: string;
		arguments?: Record<string, unknown>;
	};
};

const reqStr = (args: Record<string, unknown>, key: string): string => {
	const value = args[key];
	if (typeof value !== "string" || !value.trim()) throw new Error(`Missing required string argument: ${key}`);
	return value;
};
const optStr = (args: Record<string, unknown>, key: string): string | undefined =>
	typeof args[key] === "string" && args[key] !== "" ? args[key] : undefined;
const optNum = (args: Record<string, unknown>, key: string): number | undefined =>
	typeof args[key] === "number" && Number.isFinite(args[key]) ? args[key] : undefined;
const optBool = (args: Record<string, unknown>, key: string): boolean | undefined =>
	typeof args[key] === "boolean" ? args[key] : undefined;
const optStrArr = (args: Record<string, unknown>, key: string): string[] | undefined =>
	Array.isArray(args[key]) ? args[key].filter((item): item is string => typeof item === "string") : undefined;

function ok(value: unknown) {
	const text = JSON.stringify(value, null, 2);
	return {
		content: [{ type: "text", text: text.length > MAX_TEXT_OUTPUT ? `${text.slice(0, MAX_TEXT_OUTPUT)}\n...[truncated]` : text }],
	};
}

export async function callGoogleWorkerTool(
	name: string,
	args: Record<string, unknown>,
	options: { google: GoogleWorkspaceClient; workDir: string; inboxDir?: string; connectUrl?: string },
) {
	const { google, workDir, inboxDir } = options;
	try {
		switch (name) {
			case "google_calendar_list":
				return ok(await google.calendarList());
			case "google_calendar_events":
				return ok(
					await google.calendarListEvents({
						...(optStr(args, "calendar_id") ? { calendarId: optStr(args, "calendar_id") } : {}),
						...(optStr(args, "time_min") ? { timeMin: optStr(args, "time_min") } : {}),
						...(optStr(args, "time_max") ? { timeMax: optStr(args, "time_max") } : {}),
						...(optStr(args, "query") ? { query: optStr(args, "query") } : {}),
						...(optNum(args, "max_results") === undefined ? {} : { maxResults: optNum(args, "max_results") }),
					}),
				);
			case "google_calendar_create_event":
				return ok(
					await google.calendarCreateEvent({
						...(optStr(args, "calendar_id") ? { calendarId: optStr(args, "calendar_id") } : {}),
						summary: reqStr(args, "summary"),
						start: reqStr(args, "start"),
						end: reqStr(args, "end"),
						...(optStr(args, "description") === undefined ? {} : { description: optStr(args, "description") }),
						...(optStr(args, "location") === undefined ? {} : { location: optStr(args, "location") }),
						...(optStr(args, "time_zone") === undefined ? {} : { timeZone: optStr(args, "time_zone") }),
					}),
				);
			case "google_calendar_update_event":
				return ok(
					await google.calendarUpdateEvent(reqStr(args, "event_id"), {
						...(optStr(args, "calendar_id") ? { calendarId: optStr(args, "calendar_id") } : {}),
						...(optStr(args, "summary") === undefined ? {} : { summary: optStr(args, "summary") }),
						...(optStr(args, "start") === undefined ? {} : { start: optStr(args, "start") }),
						...(optStr(args, "end") === undefined ? {} : { end: optStr(args, "end") }),
						...(optStr(args, "description") === undefined ? {} : { description: optStr(args, "description") }),
						...(optStr(args, "location") === undefined ? {} : { location: optStr(args, "location") }),
						...(optStr(args, "time_zone") === undefined ? {} : { timeZone: optStr(args, "time_zone") }),
					}),
				);
			case "google_gmail_search":
				return ok(
					await google.gmailSearch({
						...(optStr(args, "query") === undefined ? {} : { query: optStr(args, "query") }),
						...(optNum(args, "max_results") === undefined ? {} : { maxResults: optNum(args, "max_results") }),
						...(optStrArr(args, "label_ids") === undefined ? {} : { labelIds: optStrArr(args, "label_ids") }),
						...(optBool(args, "include_spam_trash") === undefined ? {} : { includeSpamTrash: optBool(args, "include_spam_trash") }),
					}),
				);
			case "google_gmail_read":
				return ok(await google.gmailGetMessage(reqStr(args, "message_id")));
			case "google_gmail_thread":
				return ok(await google.gmailGetThread(reqStr(args, "thread_id")));
			case "google_gmail_download_attachment": {
				const dest = resolveWritePath(reqStr(args, "output_path"), workDir);
				const { data, size } = await google.gmailDownloadAttachment(reqStr(args, "message_id"), reqStr(args, "attachment_id"));
				writeFileSync(dest, data, { mode: 0o600 });
				return ok({ savedPath: dest, bytes: size });
			}
			case "google_gmail_list_labels":
				return ok(await google.gmailListLabels());
			case "google_gmail_modify_labels":
				return ok(
					await google.gmailModifyLabels({
						messageId: reqStr(args, "message_id"),
						...(optStrArr(args, "add_label_ids") === undefined ? {} : { addLabelIds: optStrArr(args, "add_label_ids") }),
						...(optStrArr(args, "remove_label_ids") === undefined ? {} : { removeLabelIds: optStrArr(args, "remove_label_ids") }),
					}),
				);
			case "google_gmail_list_drafts":
				return ok(await google.gmailListDrafts(optNum(args, "max_results")));
			case "google_gmail_create_draft":
			case "google_gmail_update_draft": {
				const attachmentPaths = optStrArr(args, "attachment_paths") ?? [];
				const attachments = attachmentPaths.map((filePath) => {
					const loaded = resolveReadFile(filePath, workDir, inboxDir);
					return { filename: loaded.filename, mimeType: inferMime(loaded.path), data: loaded.data };
				});
				const input = {
					...(optStrArr(args, "to") === undefined ? {} : { to: optStrArr(args, "to") }),
					...(optStrArr(args, "cc") === undefined ? {} : { cc: optStrArr(args, "cc") }),
					...(optStrArr(args, "bcc") === undefined ? {} : { bcc: optStrArr(args, "bcc") }),
					...(optStr(args, "subject") === undefined ? {} : { subject: optStr(args, "subject") }),
					body: reqStr(args, "body"),
					...(optStr(args, "html_body") === undefined ? {} : { htmlBody: optStr(args, "html_body") }),
					...(optStr(args, "reply_to_message_id") === undefined ? {} : { replyToMessageId: optStr(args, "reply_to_message_id") }),
					...(optStr(args, "thread_id") === undefined ? {} : { threadId: optStr(args, "thread_id") }),
					...(attachments.length === 0 ? {} : { attachments }),
				};
				const res =
					name === "google_gmail_update_draft"
						? await google.gmailUpdateDraft(reqStr(args, "draft_id"), input)
						: await google.gmailCreateDraft(input);
				return ok({ ...res, attachedFiles: attachments.map((item) => item.filename) });
			}
			case "google_drive_search":
				return ok(
					await google.driveSearch({
						...(optStr(args, "name_contains") === undefined ? {} : { nameContains: optStr(args, "name_contains") }),
						...(optStr(args, "query") === undefined ? {} : { query: optStr(args, "query") }),
						...(optStr(args, "mime_type") === undefined ? {} : { mimeType: optStr(args, "mime_type") }),
						...(optStr(args, "folder_id") === undefined ? {} : { folderId: optStr(args, "folder_id") }),
						...(optNum(args, "max_results") === undefined ? {} : { maxResults: optNum(args, "max_results") }),
					}),
				);
			case "google_drive_copy":
				return ok(
					await google.driveCopyFile({
						fileId: reqStr(args, "file_id"),
						...(optStr(args, "name") === undefined ? {} : { name: optStr(args, "name") }),
						...(optStr(args, "parent_folder_id") === undefined ? {} : { parentFolderId: optStr(args, "parent_folder_id") }),
					}),
				);
			case "google_drive_download": {
				const dest = resolveWritePath(reqStr(args, "output_path"), workDir);
				const { data, mimeType } = await google.driveDownloadFile({
					fileId: reqStr(args, "file_id"),
					...(optStr(args, "export_mime_type") === undefined ? {} : { exportMimeType: optStr(args, "export_mime_type") }),
				});
				writeFileSync(dest, data, { mode: 0o600 });
				return ok({ savedPath: dest, bytes: data.byteLength, mimeType });
			}
			case "google_drive_upload": {
				const loaded = resolveReadFile(reqStr(args, "file_path"), workDir, inboxDir);
				return ok(
					await google.driveUploadFile({
						name: optStr(args, "name") ?? loaded.filename,
						mimeType: optStr(args, "mime_type") ?? inferMime(loaded.path),
						data: loaded.data,
						...(optStr(args, "parent_folder_id") === undefined ? {} : { parentFolderId: optStr(args, "parent_folder_id") }),
					}),
				);
			}
			case "google_sheets_create":
				return ok(
					await google.sheetsCreate({
						title: reqStr(args, "title"),
						...(optStrArr(args, "sheet_titles") === undefined ? {} : { sheetTitles: optStrArr(args, "sheet_titles") }),
					}),
				);
			case "google_sheets_get":
				return ok(await google.sheetsGet(reqStr(args, "spreadsheet_id")));
			case "google_sheets_read":
				return ok(await google.sheetsReadValues(reqStr(args, "spreadsheet_id"), reqStr(args, "range")));
			case "google_sheets_write": {
				const values = args.values;
				if (!Array.isArray(values)) throw new Error("Missing required array argument: values");
				const mode = optStr(args, "value_input_option");
				return ok(
					await google.sheetsWriteValues({
						spreadsheetId: reqStr(args, "spreadsheet_id"),
						range: reqStr(args, "range"),
						values: values as unknown[][],
						...(mode === "RAW" || mode === "USER_ENTERED" ? { valueInputOption: mode } : {}),
					}),
				);
			}
			case "google_sheets_append": {
				const values = args.values;
				if (!Array.isArray(values)) throw new Error("Missing required array argument: values");
				const mode = optStr(args, "value_input_option");
				return ok(
					await google.sheetsAppendValues({
						spreadsheetId: reqStr(args, "spreadsheet_id"),
						range: reqStr(args, "range"),
						values: values as unknown[][],
						...(mode === "RAW" || mode === "USER_ENTERED" ? { valueInputOption: mode } : {}),
					}),
				);
			}
			case "google_sheets_batch_update": {
				const requests = args.requests;
				if (!Array.isArray(requests)) throw new Error("Missing required array argument: requests");
				return ok(await google.sheetsBatchUpdate(reqStr(args, "spreadsheet_id"), requests as Record<string, unknown>[]));
			}
			default:
				return { isError: true, content: [{ type: "text", text: `Unknown Google tool: ${name}` }] };
		}
	} catch (error) {
		if (error instanceof GoogleSignInNeeded) {
			const hint = options.connectUrl ? ` Connect at ${options.connectUrl}` : "";
			return { isError: true, content: [{ type: "text", text: `${error.message}${hint}` }] };
		}
		return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
	}
}

/** Start a private mode-0600 Unix-socket JSON-RPC bridge for one worker run. */
export async function startGoogleMcpBridge(options: {
	google: GoogleWorkspaceClient;
	workDir: string;
	inboxDir?: string;
	connectUrl?: string;
}): Promise<GoogleMcpBridge> {
	const dir = mkdtempSync(join(tmpdir(), "pclaw-google-mcp-"));
	chmodSync(dir, 0o700);
	const socketPath = join(dir, "google.sock");

	const server: Server = createServer((socket) => {
		const rl = createInterface({ input: socket, crlfDelay: Infinity });
		rl.on("line", (line) => {
			if (!line.trim()) return;
			void (async () => {
				let req: RpcRequest;
				try {
					req = JSON.parse(line) as RpcRequest;
				} catch {
					if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid request" } }) + "\n");
					return;
				}
				if (req.id === undefined) return;
				let payload: object;
				if (req.method === "tools/list") {
					payload = { result: { tools: GOOGLE_WORKER_TOOLS } };
				} else if (req.method === "tools/call") {
					const name = req.params?.name ?? "";
					const args = req.params?.arguments ?? {};
					payload = { result: await callGoogleWorkerTool(name, args, options) };
				} else {
					payload = { error: { code: -32601, message: "Unknown method" } };
				}
				if (!socket.destroyed) {
					socket.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...payload }) + "\n");
				}
			})();
		});
	});

	await new Promise<void>((resolveReady, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => {
			try {
				chmodSync(socketPath, 0o600);
			} catch {}
			resolveReady();
		});
	});

	return {
		socketPath,
		close: async () => {
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** One-shot client helper over the Unix socket (used by `worker-cli.ts` and tests). */
export async function callGoogleSocket(
	socketPath: string,
	method: "tools/list" | "tools/call",
	params?: { name: string; arguments: Record<string, unknown> },
): Promise<Record<string, unknown>> {
	return new Promise((resolveReply, reject) => {
		const conn = createConnection(socketPath);
		const rl = createInterface({ input: conn, crlfDelay: Infinity });
		conn.once("error", reject);
		conn.once("connect", () => {
			conn.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }) + "\n");
		});
		rl.once("line", (line) => {
			conn.end();
			try {
				const parsed = JSON.parse(line) as { result?: Record<string, unknown>; error?: { message?: string } };
				if (parsed.error) reject(new Error(parsed.error.message ?? "Google bridge error"));
				else resolveReply(parsed.result ?? {});
			} catch (error) {
				reject(error);
			}
		});
	});
}
