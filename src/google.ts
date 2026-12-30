import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writePrivate } from "./config.ts";
import { codeChallenge } from "./t3-client.ts";

/**
 * Owner's Google Workspace client (Gmail, Calendar, Drive, Sheets) using standard OAuth 2.0 + PKCE and direct REST
 * calls over Node's built-in `fetch`.
 *
 * Tokens live in one mode-0600 file (`~/.pclaw/google.json`) and never enter a model's context or a worker's sandbox.
 * Outward send / permanent delete operations are intentionally omitted here so reading, drafting, labeling, editing
 * Sheets/Drive, exporting PDFs, and managing calendar events stay safe by construction.
 */

export const DEFAULT_GOOGLE_SCOPES = [
	"https://www.googleapis.com/auth/gmail.modify",
	"https://www.googleapis.com/auth/calendar",
	"https://www.googleapis.com/auth/drive",
	"https://www.googleapis.com/auth/spreadsheets",
	"https://www.googleapis.com/auth/userinfo.email",
] as const;

export type GoogleEndpoints = {
	authUrl: string;
	tokenUrl: string;
	userinfoUrl: string;
	gmailBase: string;
	calendarBase: string;
	driveBase: string;
	driveUploadBase: string;
	sheetsBase: string;
};

const DEFAULT_ENDPOINTS: GoogleEndpoints = {
	authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
	tokenUrl: "https://oauth2.googleapis.com/token",
	userinfoUrl: "https://www.googleapis.com/oauth2/v2/userinfo",
	gmailBase: "https://gmail.googleapis.com/gmail/v1",
	calendarBase: "https://www.googleapis.com/calendar/v3",
	driveBase: "https://www.googleapis.com/drive/v3",
	driveUploadBase: "https://www.googleapis.com/upload/drive/v3",
	sheetsBase: "https://sheets.googleapis.com/v4",
};

type PendingSignIn = { state: string; verifier: string; createdAt: number };

export type GoogleStore = {
	clientId?: string;
	accessToken?: string;
	refreshToken?: string;
	expiresAt?: number;
	email?: string;
	scopes?: string[];
	pending?: PendingSignIn;
};

/** The owner needs to sign in (again) on the dashboard: there's no usable token and retrying won't help. */
export class GoogleSignInNeeded extends Error {}

const SIGN_IN_MS = 15 * 60_000;
const TIMEOUT_MS = 60_000;

const random = (bytes: number) => randomBytes(bytes).toString("base64url");

type TokenReply = {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	scope?: string;
	error?: string;
	error_description?: string;
};

export type GmailAttachmentInfo = {
	attachmentId: string;
	filename: string;
	mimeType: string;
	size: number;
};

export type GmailMessageSummary = {
	id: string;
	threadId: string;
	date: string;
	from: string;
	to: string;
	cc: string;
	subject: string;
	snippet: string;
	labelIds: string[];
	attachments: GmailAttachmentInfo[];
};

export type GmailMessageDetail = GmailMessageSummary & {
	messageIdHeader?: string;
	referencesHeader?: string;
	body: string;
	truncated: boolean;
};

export type GmailDraftAttachment = {
	filename: string;
	mimeType: string;
	data: Buffer;
};

export type GmailDraftInput = {
	to?: string[];
	cc?: string[];
	bcc?: string[];
	subject?: string;
	body: string;
	htmlBody?: string;
	replyToMessageId?: string;
	threadId?: string;
	attachments?: GmailDraftAttachment[];
};

export type CalendarEventSummary = {
	id: string;
	summary: string;
	description?: string;
	location?: string;
	start: string;
	end: string;
	allDay: boolean;
	durationMinutes: number | null;
	status?: string;
	htmlLink?: string;
	attendees?: { email: string; displayName?: string; responseStatus?: string; self?: boolean }[];
};

export type CalendarEventInput = {
	calendarId?: string;
	summary: string;
	description?: string;
	location?: string;
	/** ISO 8601 datetime (e.g. `2026-03-15T09:00:00-05:00`) or `YYYY-MM-DD` for an all-day event. */
	start: string;
	/** ISO 8601 datetime or exclusive `YYYY-MM-DD` for an all-day event. */
	end: string;
	timeZone?: string;
};

type GmailHeader = { name?: string; value?: string };
type GmailPart = {
	partId?: string;
	mimeType?: string;
	filename?: string;
	headers?: GmailHeader[];
	body?: { attachmentId?: string; size?: number; data?: string };
	parts?: GmailPart[];
};
type RawGmailMessage = {
	id?: string;
	threadId?: string;
	labelIds?: string[];
	snippet?: string;
	payload?: GmailPart;
};

function headerOf(headers: readonly GmailHeader[] | undefined, name: string): string {
	const target = name.toLowerCase();
	return headers?.find((header) => header.name?.toLowerCase() === target)?.value ?? "";
}

function decodeBase64Url(encoded: string): Buffer {
	const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
	const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
	return Buffer.from(normalized + pad, "base64");
}

const ENTITIES: Record<string, string> = {
	nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
	ndash: "–", mdash: "—", hellip: "…", bull: "•", middot: "·", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", zwnj: "", shy: "",
};

/** One pass, so text that was escaped twice is only unescaped once. */
function decodeEntities(text: string): string {
	return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
		if (name !== undefined) return ENTITIES[name.toLowerCase()] ?? whole;
		const code = decimal === undefined ? Number.parseInt(hex!, 16) : Number(decimal);
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}

export function stripHtml(html: string): string {
	const text = html
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<(script|style|title)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
		.replace(/<[^>]*>/g, " ");
	return decodeEntities(text)
		.replace(/[ \t\u00a0]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function extractParts(root: GmailPart | undefined): { plain: string[]; html: string[]; attachments: GmailAttachmentInfo[] } {
	const plain: string[] = [];
	const html: string[] = [];
	const attachments: GmailAttachmentInfo[] = [];

	const walk = (part: GmailPart | undefined) => {
		if (part === undefined) return;
		const mime = (part.mimeType ?? "").toLowerCase();
		const filename = part.filename?.trim() ?? "";
		const attachmentId = part.body?.attachmentId;
		if (attachmentId !== undefined && attachmentId !== "") {
			attachments.push({
				attachmentId,
				filename: filename || `attachment-${attachments.length + 1}`,
				mimeType: part.mimeType || "application/octet-stream",
				size: part.body?.size ?? 0,
			});
		} else if (part.body?.data && filename === "") {
			const decoded = decodeBase64Url(part.body.data).toString("utf8");
			if (mime === "text/plain") plain.push(decoded);
			else if (mime === "text/html") html.push(decoded);
		}
		for (const child of part.parts ?? []) walk(child);
	};

	walk(root);
	return { plain, html, attachments };
}

function summarizeMessage(raw: RawGmailMessage): GmailMessageSummary {
	const headers = raw.payload?.headers;
	const { attachments } = extractParts(raw.payload);
	return {
		id: raw.id ?? "",
		threadId: raw.threadId ?? "",
		date: headerOf(headers, "Date"),
		from: headerOf(headers, "From"),
		to: headerOf(headers, "To"),
		cc: headerOf(headers, "Cc"),
		subject: headerOf(headers, "Subject"),
		snippet: raw.snippet ?? "",
		labelIds: raw.labelIds ?? [],
		attachments,
	};
}

function detailMessage(raw: RawGmailMessage, maxBodyChars: number): GmailMessageDetail {
	const summary = summarizeMessage(raw);
	const headers = raw.payload?.headers;
	const { plain, html } = extractParts(raw.payload);
	const fullBody = (plain.length > 0 ? plain.join("\n\n") : html.map(stripHtml).join("\n\n")).trim();
	const truncated = fullBody.length > maxBodyChars;
	const messageIdHeader = headerOf(headers, "Message-ID") || undefined;
	const referencesHeader = headerOf(headers, "References") || undefined;
	return {
		...summary,
		...(messageIdHeader === undefined ? {} : { messageIdHeader }),
		...(referencesHeader === undefined ? {} : { referencesHeader }),
		body: truncated ? `${fullBody.slice(0, maxBodyChars)}\n...[truncated]` : fullBody,
		truncated,
	};
}

function sanitizeHeader(value: string): string {
	return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeHeaderWord(value: string): string {
	const clean = sanitizeHeader(value);
	return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function wrapBase64(data: Buffer | string): string {
	const b64 = (typeof data === "string" ? Buffer.from(data, "utf8") : data).toString("base64");
	return b64.match(/.{1,76}/g)?.join("\r\n") ?? "";
}

/** Build a base64url-encoded RFC 2822 / MIME email suitable for Gmail's `message.raw` field. */
export function buildRawEmail(input: {
	to?: string[];
	cc?: string[];
	bcc?: string[];
	subject?: string;
	body: string;
	htmlBody?: string;
	inReplyTo?: string;
	references?: string;
	attachments?: GmailDraftAttachment[];
}): string {
	const headers: string[] = ["MIME-Version: 1.0"];
	if (input.to && input.to.length > 0) headers.push(`To: ${input.to.map(sanitizeHeader).join(", ")}`);
	if (input.cc && input.cc.length > 0) headers.push(`Cc: ${input.cc.map(sanitizeHeader).join(", ")}`);
	if (input.bcc && input.bcc.length > 0) headers.push(`Bcc: ${input.bcc.map(sanitizeHeader).join(", ")}`);
	if (input.subject !== undefined && input.subject !== "") headers.push(`Subject: ${encodeHeaderWord(input.subject)}`);
	if (input.inReplyTo) headers.push(`In-Reply-To: ${sanitizeHeader(input.inReplyTo)}`);
	if (input.references) headers.push(`References: ${sanitizeHeader(input.references)}`);

	const attachments = input.attachments ?? [];
	const hasHtml = input.htmlBody !== undefined && input.htmlBody !== "";

	const textPart = [
		'Content-Type: text/plain; charset="UTF-8"',
		"Content-Transfer-Encoding: base64",
		"",
		wrapBase64(input.body),
	].join("\r\n");

	const bodySection = hasHtml
		? (() => {
				const altBoundary = `alt_${random(12)}`;
				return [
					`Content-Type: multipart/alternative; boundary="${altBoundary}"`,
					"",
					`--${altBoundary}`,
					textPart,
					`--${altBoundary}`,
					'Content-Type: text/html; charset="UTF-8"',
					"Content-Transfer-Encoding: base64",
					"",
					wrapBase64(input.htmlBody!),
					`--${altBoundary}--`,
				].join("\r\n");
			})()
		: textPart;

	let rawMessage: string;
	if (attachments.length === 0) {
		rawMessage = `${headers.join("\r\n")}\r\n${bodySection}`;
	} else {
		const mixedBoundary = `mix_${random(12)}`;
		headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
		const parts: string[] = [`--${mixedBoundary}\r\n${bodySection}`];
		for (const attachment of attachments) {
			const safeName = sanitizeHeader(attachment.filename).replace(/"/g, "'");
			const safeMime = sanitizeHeader(attachment.mimeType || "application/octet-stream");
			parts.push(
				[
					`--${mixedBoundary}`,
					`Content-Type: ${safeMime}; name="${safeName}"`,
					`Content-Disposition: attachment; filename="${safeName}"`,
					"Content-Transfer-Encoding: base64",
					"",
					wrapBase64(attachment.data),
				].join("\r\n"),
			);
		}
		parts.push(`--${mixedBoundary}--`);
		rawMessage = `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}`;
	}
	return Buffer.from(rawMessage, "utf8").toString("base64url");
}

function isDateOnly(value: string): boolean {
	return /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

function summarizeCalendarEvent(raw: Record<string, unknown>): CalendarEventSummary {
	const startObj = (raw.start ?? {}) as { dateTime?: string; date?: string };
	const endObj = (raw.end ?? {}) as { dateTime?: string; date?: string };
	const allDay = startObj.dateTime === undefined && startObj.date !== undefined;
	const start = startObj.dateTime ?? startObj.date ?? "";
	const end = endObj.dateTime ?? endObj.date ?? "";
	let durationMinutes: number | null = null;
	if (!allDay && start && end) {
		const startMs = Date.parse(start);
		const endMs = Date.parse(end);
		if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
			durationMinutes = Math.round(((endMs - startMs) / 60_000) * 100) / 100;
		}
	}
	const attendees = Array.isArray(raw.attendees)
		? (raw.attendees as Record<string, unknown>[]).map((attendee) => ({
				email: typeof attendee.email === "string" ? attendee.email : "",
				...(typeof attendee.displayName === "string" ? { displayName: attendee.displayName } : {}),
				...(typeof attendee.responseStatus === "string" ? { responseStatus: attendee.responseStatus } : {}),
				...(attendee.self === true ? { self: true } : {}),
			}))
		: undefined;
	return {
		id: typeof raw.id === "string" ? raw.id : "",
		summary: typeof raw.summary === "string" ? raw.summary : "(no title)",
		...(typeof raw.description === "string" && raw.description !== "" ? { description: raw.description } : {}),
		...(typeof raw.location === "string" && raw.location !== "" ? { location: raw.location } : {}),
		start,
		end,
		allDay,
		durationMinutes,
		...(typeof raw.status === "string" ? { status: raw.status } : {}),
		...(typeof raw.htmlLink === "string" ? { htmlLink: raw.htmlLink } : {}),
		...(attendees && attendees.length > 0 ? { attendees } : {}),
	};
}

export class GoogleWorkspaceClient {
	readonly clientId: string;
	readonly #clientSecret: string;
	readonly redirectUri: string;
	readonly loginHint?: string;
	readonly scopes: readonly string[];
	readonly #file: string;
	readonly #endpoints: GoogleEndpoints;
	#refreshing: Promise<string> | undefined;

	constructor(options: {
		clientId: string;
		clientSecret: string;
		redirectUri: string;
		file: string;
		loginHint?: string;
		scopes?: readonly string[];
		endpoints?: Partial<GoogleEndpoints>;
	}) {
		this.clientId = options.clientId;
		this.#clientSecret = options.clientSecret;
		this.redirectUri = options.redirectUri;
		this.loginHint = options.loginHint;
		this.scopes = options.scopes && options.scopes.length > 0 ? options.scopes : DEFAULT_GOOGLE_SCOPES;
		this.#file = options.file;
		this.#endpoints = { ...DEFAULT_ENDPOINTS, ...options.endpoints };
	}

	#load(): GoogleStore {
		if (!existsSync(this.#file)) return {};
		try {
			const store = JSON.parse(readFileSync(this.#file, "utf8")) as GoogleStore;
			if (store.clientId !== undefined && store.clientId !== this.clientId) return {};
			return store;
		} catch {
			return {};
		}
	}

	#save(store: GoogleStore): void {
		writePrivate(this.#file, `${JSON.stringify({ ...store, clientId: this.clientId }, null, "\t")}\n`);
	}

	get connected(): boolean {
		const store = this.#load();
		return store.accessToken !== undefined || store.refreshToken !== undefined;
	}

	get email(): string | undefined {
		return this.#load().email;
	}

	get grantedScopes(): readonly string[] {
		return this.#load().scopes ?? [];
	}

	disconnect(): void {
		this.#save({});
	}

	/** Start an OAuth 2.0 + PKCE sign-in and return the Google consent URL. */
	startSignIn(): string {
		const pending: PendingSignIn = {
			state: random(24),
			verifier: random(48),
			createdAt: Date.now(),
		};
		this.#save({ ...this.#load(), pending });
		const url = new URL(this.#endpoints.authUrl);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: this.clientId,
			redirect_uri: this.redirectUri,
			scope: this.scopes.join(" "),
			state: pending.state,
			code_challenge: codeChallenge(pending.verifier),
			code_challenge_method: "S256",
			access_type: "offline",
			prompt: "consent",
			include_granted_scopes: "true",
			...(this.loginHint ? { login_hint: this.loginHint } : {}),
		}).toString();
		return url.toString();
	}

	/** Whether a returning browser's `state` matches a sign-in started within the last 15 minutes. */
	awaits(state: string): boolean {
		const pending = this.#load().pending;
		return pending !== undefined && pending.state === state && Date.now() - pending.createdAt < SIGN_IN_MS;
	}

	async finishSignIn(code: string, state: string): Promise<{ email?: string; scopes: string[] }> {
		const current = this.#load();
		const pending = current.pending;
		if (pending === undefined || !this.awaits(state)) {
			throw new Error("That Google sign-in is no longer the current one, or it took longer than 15 minutes. Start it again.");
		}
		const reply = await this.#token({
			grant_type: "authorization_code",
			code,
			redirect_uri: this.redirectUri,
			code_verifier: pending.verifier,
		});
		if (!reply.access_token) throw new Error("Google returned no access token.");
		const scopes = (reply.scope ?? "").split(/\s+/).filter(Boolean);
		let email: string | undefined = current.email;
		try {
			const infoRes = await this.#fetch(this.#endpoints.userinfoUrl, {
				headers: { Authorization: `Bearer ${reply.access_token}` },
			});
			if (infoRes.ok) {
				const info = (await infoRes.json()) as { email?: string };
				if (typeof info.email === "string" && info.email !== "") email = info.email;
			}
		} catch {
			// Best-effort email lookup; token is still valid without it.
		}
		const next: GoogleStore = {
			clientId: this.clientId,
			accessToken: reply.access_token,
			...(reply.refresh_token ? { refreshToken: reply.refresh_token } : current.refreshToken ? { refreshToken: current.refreshToken } : {}),
			...(reply.expires_in === undefined ? {} : { expiresAt: Date.now() + reply.expires_in * 1000 }),
			...(email === undefined ? {} : { email }),
			scopes: scopes.length > 0 ? scopes : [...this.scopes],
		};
		this.#save(next);
		return { ...(email === undefined ? {} : { email }), scopes: next.scopes ?? [] };
	}

	async #fetch(url: string, init: RequestInit = {}): Promise<Response> {
		try {
			return await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS) });
		} catch (error) {
			const code = (error as { cause?: { code?: string } }).cause?.code ?? (error instanceof Error ? error.name : "unknown error");
			throw new Error(`Google API didn't answer (${code}).`, { cause: error });
		}
	}

	async #token(fields: Record<string, string>): Promise<TokenReply> {
		const response = await this.#fetch(this.#endpoints.tokenUrl, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				...fields,
				client_id: this.clientId,
				client_secret: this.#clientSecret,
			}),
		});
		const body = (await response.json().catch(() => ({}))) as TokenReply;
		if (response.ok) return body;
		if (response.status === 400 || response.status === 401) {
			throw new GoogleSignInNeeded(`Google rejected the sign-in (${body.error_description ?? body.error ?? `HTTP ${response.status}`}).`);
		}
		throw new Error(`Google sign-in server failed (HTTP ${response.status}).`);
	}

	async #accessToken(rejected?: string): Promise<string> {
		const store = this.#load();
		if (store.accessToken === undefined && store.refreshToken === undefined) {
			throw new GoogleSignInNeeded("Google Workspace isn't connected yet.");
		}
		const stale =
			store.accessToken === undefined ||
			store.accessToken === rejected ||
			(store.expiresAt !== undefined && store.expiresAt < Date.now() + 60_000);
		if (!stale && store.accessToken !== undefined) return store.accessToken;
		this.#refreshing ??= this.#refresh().finally(() => {
			this.#refreshing = undefined;
		});
		return this.#refreshing;
	}

	async #refresh(): Promise<string> {
		const { accessToken, refreshToken } = this.#load();
		try {
			if (refreshToken === undefined) throw new GoogleSignInNeeded("The Google Workspace sign-in has expired.");
			const reply = await this.#token({ grant_type: "refresh_token", refresh_token: refreshToken });
			if (!reply.access_token) throw new GoogleSignInNeeded("Google returned no access token on refresh.");
			const now = this.#load();
			if (now.accessToken !== undefined && now.accessToken !== accessToken) return now.accessToken;
			const next: GoogleStore = {
				...now,
				accessToken: reply.access_token,
				...(reply.refresh_token ? { refreshToken: reply.refresh_token } : {}),
				...(reply.expires_in === undefined ? {} : { expiresAt: Date.now() + reply.expires_in * 1000 }),
			};
			this.#save(next);
			return reply.access_token;
		} catch (error) {
			if (!(error instanceof GoogleSignInNeeded)) throw error;
			const now = this.#load();
			if (now.accessToken !== undefined && now.accessToken !== accessToken) return now.accessToken;
			const { accessToken: _a, refreshToken: _r, expiresAt: _e, ...rest } = now;
			this.#save(rest);
			throw new GoogleSignInNeeded("The Google Workspace sign-in has expired.", { cause: error });
		}
	}

	async #api(url: string, init: RequestInit = {}): Promise<Response> {
		const token = await this.#accessToken();
		const send = (bearer: string) => {
			const headers = new Headers(init.headers);
			headers.set("Authorization", `Bearer ${bearer}`);
			return this.#fetch(url, { ...init, headers });
		};
		let response = await send(token);
		if (response.status === 401) response = await send(await this.#accessToken(token));
		if (response.status === 401) throw new GoogleSignInNeeded("Google Workspace rejected the sign-in.");
		if (!response.ok) {
			const text = await response.text().catch(() => "");
			let detail = text.slice(0, 300);
			try {
				const parsed = JSON.parse(text) as { error?: { message?: string } };
				if (parsed.error?.message) detail = parsed.error.message;
			} catch {}
			throw new Error(`Google API error (HTTP ${response.status}${detail ? `: ${detail}` : ""}).`);
		}
		return response;
	}

	async #apiJson<T>(url: string, init: RequestInit = {}): Promise<T> {
		const response = await this.#api(url, init);
		return (await response.json()) as T;
	}

	// -------------------------------------------------------------------------
	// Gmail
	// -------------------------------------------------------------------------

	async gmailSearch(options: {
		query?: string;
		maxResults?: number;
		labelIds?: string[];
		includeSpamTrash?: boolean;
	} = {}): Promise<{ messages: GmailMessageSummary[]; resultSizeEstimate: number }> {
		const maxResults = Math.min(Math.max(Math.round(options.maxResults ?? 20), 1), 100);
		const url = new URL(`${this.#endpoints.gmailBase}/users/me/messages`);
		url.searchParams.set("maxResults", String(maxResults));
		if (options.query) url.searchParams.set("q", options.query);
		if (options.includeSpamTrash) url.searchParams.set("includeSpamTrash", "true");
		for (const label of options.labelIds ?? []) url.searchParams.append("labelIds", label);

		const list = await this.#apiJson<{ messages?: { id: string; threadId: string }[]; resultSizeEstimate?: number }>(url.toString());
		const ids = (list.messages ?? []).slice(0, maxResults);
		const summaries = await Promise.all(
			ids.map(async ({ id }) => {
				const msgUrl = `${this.#endpoints.gmailBase}/users/me/messages/${encodeURIComponent(id)}?format=full`;
				const raw = await this.#apiJson<RawGmailMessage>(msgUrl);
				return summarizeMessage(raw);
			}),
		);
		return { messages: summaries, resultSizeEstimate: list.resultSizeEstimate ?? summaries.length };
	}

	async gmailGetMessage(id: string, maxBodyChars = 20_000): Promise<GmailMessageDetail> {
		const raw = await this.#apiJson<RawGmailMessage>(`${this.#endpoints.gmailBase}/users/me/messages/${encodeURIComponent(id)}?format=full`);
		return detailMessage(raw, maxBodyChars);
	}

	async gmailGetThread(id: string, maxBodyChars = 15_000): Promise<{ id: string; messages: GmailMessageDetail[] }> {
		const raw = await this.#apiJson<{ id?: string; messages?: RawGmailMessage[] }>(
			`${this.#endpoints.gmailBase}/users/me/threads/${encodeURIComponent(id)}?format=full`,
		);
		return {
			id: raw.id ?? id,
			messages: (raw.messages ?? []).map((message) => detailMessage(message, maxBodyChars)),
		};
	}

	async gmailDownloadAttachment(messageId: string, attachmentId: string): Promise<{ data: Buffer; size: number }> {
		const res = await this.#apiJson<{ data?: string; size?: number }>(
			`${this.#endpoints.gmailBase}/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
		);
		if (!res.data) throw new Error("Gmail returned an empty attachment payload.");
		const data = decodeBase64Url(res.data);
		return { data, size: data.byteLength };
	}

	async gmailListLabels(): Promise<{ id: string; name: string; type?: string }[]> {
		const res = await this.#apiJson<{ labels?: { id?: string; name?: string; type?: string }[] }>(`${this.#endpoints.gmailBase}/users/me/labels`);
		return (res.labels ?? []).map((label) => ({
			id: label.id ?? "",
			name: label.name ?? "",
			...(label.type === undefined ? {} : { type: label.type }),
		}));
	}

	async gmailModifyLabels(options: { messageId: string; addLabelIds?: string[]; removeLabelIds?: string[] }): Promise<{ id: string; labelIds: string[] }> {
		const res = await this.#apiJson<{ id?: string; labelIds?: string[] }>(
			`${this.#endpoints.gmailBase}/users/me/messages/${encodeURIComponent(options.messageId)}/modify`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					addLabelIds: options.addLabelIds ?? [],
					removeLabelIds: options.removeLabelIds ?? [],
				}),
			},
		);
		return { id: res.id ?? options.messageId, labelIds: res.labelIds ?? [] };
	}

	async gmailListDrafts(maxResults = 20): Promise<{ id: string; message: GmailMessageSummary }[]> {
		const capped = Math.min(Math.max(Math.round(maxResults), 1), 50);
		const list = await this.#apiJson<{ drafts?: { id: string }[] }>(`${this.#endpoints.gmailBase}/users/me/drafts?maxResults=${capped}`);
		return Promise.all(
			(list.drafts ?? []).slice(0, capped).map(async ({ id }) => {
				const detail = await this.#apiJson<{ id?: string; message?: RawGmailMessage }>(
					`${this.#endpoints.gmailBase}/users/me/drafts/${encodeURIComponent(id)}?format=full`,
				);
				return { id: detail.id ?? id, message: summarizeMessage(detail.message ?? {}) };
			}),
		);
	}

	async #prepareDraftPayload(input: GmailDraftInput): Promise<{ message: { raw: string; threadId?: string } }> {
		let threadId = input.threadId;
		let subject = input.subject;
		let inReplyTo: string | undefined;
		let references: string | undefined;
		let to = input.to;

		if (input.replyToMessageId) {
			const original = await this.gmailGetMessage(input.replyToMessageId, 0);
			threadId ??= original.threadId || undefined;
			if (!subject && original.subject) {
				subject = /^re:/i.test(original.subject) ? original.subject : `Re: ${original.subject}`;
			}
			if ((!to || to.length === 0) && original.from) to = [original.from];
			if (original.messageIdHeader) {
				inReplyTo = original.messageIdHeader;
				references = original.referencesHeader ? `${original.referencesHeader} ${original.messageIdHeader}` : original.messageIdHeader;
			}
		}

		const raw = buildRawEmail({
			...(to ? { to } : {}),
			...(input.cc ? { cc: input.cc } : {}),
			...(input.bcc ? { bcc: input.bcc } : {}),
			...(subject === undefined ? {} : { subject }),
			body: input.body,
			...(input.htmlBody === undefined ? {} : { htmlBody: input.htmlBody }),
			...(inReplyTo === undefined ? {} : { inReplyTo }),
			...(references === undefined ? {} : { references }),
			...(input.attachments === undefined ? {} : { attachments: input.attachments }),
		});
		return { message: { raw, ...(threadId ? { threadId } : {}) } };
	}

	async gmailCreateDraft(input: GmailDraftInput): Promise<{ id: string; messageId: string; threadId?: string }> {
		const payload = await this.#prepareDraftPayload(input);
		const res = await this.#apiJson<{ id?: string; message?: { id?: string; threadId?: string } }>(
			`${this.#endpoints.gmailBase}/users/me/drafts`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			},
		);
		return {
			id: res.id ?? "",
			messageId: res.message?.id ?? "",
			...(res.message?.threadId ? { threadId: res.message.threadId } : {}),
		};
	}

	async gmailUpdateDraft(draftId: string, input: GmailDraftInput): Promise<{ id: string; messageId: string; threadId?: string }> {
		const payload = await this.#prepareDraftPayload(input);
		const res = await this.#apiJson<{ id?: string; message?: { id?: string; threadId?: string } }>(
			`${this.#endpoints.gmailBase}/users/me/drafts/${encodeURIComponent(draftId)}`,
			{
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			},
		);
		return {
			id: res.id ?? draftId,
			messageId: res.message?.id ?? "",
			...(res.message?.threadId ? { threadId: res.message.threadId } : {}),
		};
	}

	// -------------------------------------------------------------------------
	// Google Calendar
	// -------------------------------------------------------------------------

	async calendarList(): Promise<{ id: string; summary: string; primary: boolean; timeZone?: string; accessRole?: string }[]> {
		const res = await this.#apiJson<{ items?: Record<string, unknown>[] }>(`${this.#endpoints.calendarBase}/users/me/calendarList`);
		return (res.items ?? []).map((item) => ({
			id: typeof item.id === "string" ? item.id : "",
			summary: typeof item.summary === "string" ? item.summary : "",
			primary: item.primary === true,
			...(typeof item.timeZone === "string" ? { timeZone: item.timeZone } : {}),
			...(typeof item.accessRole === "string" ? { accessRole: item.accessRole } : {}),
		}));
	}

	async calendarListEvents(options: {
		calendarId?: string;
		timeMin?: string;
		timeMax?: string;
		query?: string;
		maxResults?: number;
		singleEvents?: boolean;
	} = {}): Promise<{ calendarId: string; timeZone?: string; events: CalendarEventSummary[] }> {
		const calendarId = options.calendarId || "primary";
		const maxResults = Math.min(Math.max(Math.round(options.maxResults ?? 100), 1), 250);
		const singleEvents = options.singleEvents ?? true;
		const url = new URL(`${this.#endpoints.calendarBase}/calendars/${encodeURIComponent(calendarId)}/events`);
		url.searchParams.set("maxResults", String(maxResults));
		if (singleEvents) {
			url.searchParams.set("singleEvents", "true");
			url.searchParams.set("orderBy", "startTime");
		}
		if (options.timeMin) url.searchParams.set("timeMin", options.timeMin);
		if (options.timeMax) url.searchParams.set("timeMax", options.timeMax);
		if (options.query) url.searchParams.set("q", options.query);

		const res = await this.#apiJson<{ timeZone?: string; items?: Record<string, unknown>[] }>(url.toString());
		return {
			calendarId,
			...(res.timeZone === undefined ? {} : { timeZone: res.timeZone }),
			events: (res.items ?? []).map(summarizeCalendarEvent),
		};
	}

	async calendarCreateEvent(input: CalendarEventInput): Promise<CalendarEventSummary> {
		const calendarId = input.calendarId || "primary";
		const start = isDateOnly(input.start)
			? { date: input.start.trim() }
			: { dateTime: input.start.trim(), ...(input.timeZone ? { timeZone: input.timeZone } : {}) };
		const end = isDateOnly(input.end)
			? { date: input.end.trim() }
			: { dateTime: input.end.trim(), ...(input.timeZone ? { timeZone: input.timeZone } : {}) };
		const body = {
			summary: input.summary,
			...(input.description === undefined ? {} : { description: input.description }),
			...(input.location === undefined ? {} : { location: input.location }),
			start,
			end,
		};
		// Always `sendUpdates=none` so creating a calendar entry never emails external people silently.
		const res = await this.#apiJson<Record<string, unknown>>(
			`${this.#endpoints.calendarBase}/calendars/${encodeURIComponent(calendarId)}/events?sendUpdates=none`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			},
		);
		return summarizeCalendarEvent(res);
	}

	async calendarUpdateEvent(
		eventId: string,
		patch: Partial<CalendarEventInput> & { calendarId?: string },
	): Promise<CalendarEventSummary> {
		const calendarId = patch.calendarId || "primary";
		const body: Record<string, unknown> = {};
		if (patch.summary !== undefined) body.summary = patch.summary;
		if (patch.description !== undefined) body.description = patch.description;
		if (patch.location !== undefined) body.location = patch.location;
		if (patch.start !== undefined) {
			body.start = isDateOnly(patch.start)
				? { date: patch.start.trim() }
				: { dateTime: patch.start.trim(), ...(patch.timeZone ? { timeZone: patch.timeZone } : {}) };
		}
		if (patch.end !== undefined) {
			body.end = isDateOnly(patch.end)
				? { date: patch.end.trim() }
				: { dateTime: patch.end.trim(), ...(patch.timeZone ? { timeZone: patch.timeZone } : {}) };
		}
		const res = await this.#apiJson<Record<string, unknown>>(
			`${this.#endpoints.calendarBase}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?sendUpdates=none`,
			{
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			},
		);
		return summarizeCalendarEvent(res);
	}

	// -------------------------------------------------------------------------
	// Google Drive
	// -------------------------------------------------------------------------

	async driveSearch(options: {
		query?: string;
		nameContains?: string;
		mimeType?: string;
		folderId?: string;
		maxResults?: number;
	} = {}): Promise<{ id: string; name: string; mimeType: string; modifiedTime?: string; size?: string; webViewLink?: string; parents?: string[] }[]> {
		const clauses = ["trashed = false"];
		if (options.query) clauses.push(`(${options.query})`);
		if (options.nameContains) clauses.push(`name contains '${options.nameContains.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`);
		if (options.mimeType) clauses.push(`mimeType = '${options.mimeType.replace(/'/g, "\\'")}'`);
		if (options.folderId) clauses.push(`'${options.folderId.replace(/'/g, "\\'")}' in parents`);

		const url = new URL(`${this.#endpoints.driveBase}/files`);
		url.searchParams.set("q", clauses.join(" and "));
		url.searchParams.set("pageSize", String(Math.min(Math.max(Math.round(options.maxResults ?? 25), 1), 100)));
		url.searchParams.set("fields", "files(id,name,mimeType,modifiedTime,size,webViewLink,parents)");
		url.searchParams.set("orderBy", "modifiedTime desc");
		url.searchParams.set("supportsAllDrives", "true");
		url.searchParams.set("includeItemsFromAllDrives", "true");

		const res = await this.#apiJson<{ files?: Record<string, unknown>[] }>(url.toString());
		return (res.files ?? []).map((file) => ({
			id: typeof file.id === "string" ? file.id : "",
			name: typeof file.name === "string" ? file.name : "",
			mimeType: typeof file.mimeType === "string" ? file.mimeType : "",
			...(typeof file.modifiedTime === "string" ? { modifiedTime: file.modifiedTime } : {}),
			...(typeof file.size === "string" ? { size: file.size } : {}),
			...(typeof file.webViewLink === "string" ? { webViewLink: file.webViewLink } : {}),
			...(Array.isArray(file.parents) ? { parents: file.parents.filter((p): p is string => typeof p === "string") } : {}),
		}));
	}

	async driveCopyFile(options: { fileId: string; name?: string; parentFolderId?: string }): Promise<{ id: string; name: string; mimeType: string; webViewLink?: string }> {
		const body: Record<string, unknown> = {};
		if (options.name) body.name = options.name;
		if (options.parentFolderId) body.parents = [options.parentFolderId];
		const res = await this.#apiJson<Record<string, unknown>>(
			`${this.#endpoints.driveBase}/files/${encodeURIComponent(options.fileId)}/copy?fields=id,name,mimeType,webViewLink&supportsAllDrives=true`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			},
		);
		return {
			id: typeof res.id === "string" ? res.id : "",
			name: typeof res.name === "string" ? res.name : "",
			mimeType: typeof res.mimeType === "string" ? res.mimeType : "",
			...(typeof res.webViewLink === "string" ? { webViewLink: res.webViewLink } : {}),
		};
	}

	async driveDownloadFile(options: { fileId: string; exportMimeType?: string }): Promise<{ data: Buffer; mimeType: string }> {
		const url = options.exportMimeType
			? `${this.#endpoints.driveBase}/files/${encodeURIComponent(options.fileId)}/export?mimeType=${encodeURIComponent(options.exportMimeType)}`
			: `${this.#endpoints.driveBase}/files/${encodeURIComponent(options.fileId)}?alt=media&supportsAllDrives=true`;
		const response = await this.#api(url);
		const data = Buffer.from(await response.arrayBuffer());
		return {
			data,
			mimeType: response.headers.get("content-type") ?? options.exportMimeType ?? "application/octet-stream",
		};
	}

	async driveUploadFile(options: {
		name: string;
		mimeType: string;
		data: Buffer;
		parentFolderId?: string;
	}): Promise<{ id: string; name: string; mimeType: string; webViewLink?: string }> {
		const boundary = `pclaw_${random(12)}`;
		const metadata = JSON.stringify({
			name: options.name,
			...(options.parentFolderId ? { parents: [options.parentFolderId] } : {}),
		});
		const head = Buffer.from(
			`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
				`--${boundary}\r\nContent-Type: ${sanitizeHeader(options.mimeType)}\r\n\r\n`,
			"utf8",
		);
		const tail = Buffer.from(`\r\n--${boundary}--`, "utf8");
		const res = await this.#apiJson<Record<string, unknown>>(
			`${this.#endpoints.driveUploadBase}/files?uploadType=multipart&fields=id,name,mimeType,webViewLink&supportsAllDrives=true`,
			{
				method: "POST",
				headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
				body: Buffer.concat([head, options.data, tail]),
			},
		);
		return {
			id: typeof res.id === "string" ? res.id : "",
			name: typeof res.name === "string" ? res.name : options.name,
			mimeType: typeof res.mimeType === "string" ? res.mimeType : options.mimeType,
			...(typeof res.webViewLink === "string" ? { webViewLink: res.webViewLink } : {}),
		};
	}

	// -------------------------------------------------------------------------
	// Google Sheets
	// -------------------------------------------------------------------------

	async sheetsCreate(options: {
		title: string;
		sheetTitles?: string[];
	}): Promise<{
		spreadsheetId: string;
		title: string;
		spreadsheetUrl?: string;
		sheets: { sheetId: number; title: string }[];
	}> {
		const body: Record<string, unknown> = {
			properties: { title: options.title },
			...(options.sheetTitles && options.sheetTitles.length > 0
				? { sheets: options.sheetTitles.map((title) => ({ properties: { title } })) }
				: {}),
		};
		const res = await this.#apiJson<{
			spreadsheetId?: string;
			spreadsheetUrl?: string;
			properties?: { title?: string };
			sheets?: { properties?: { sheetId?: number; title?: string } }[];
		}>(`${this.#endpoints.sheetsBase}/spreadsheets`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		return {
			spreadsheetId: res.spreadsheetId ?? "",
			title: res.properties?.title ?? options.title,
			...(res.spreadsheetUrl === undefined ? {} : { spreadsheetUrl: res.spreadsheetUrl }),
			sheets: (res.sheets ?? []).map((sheet) => ({
				sheetId: sheet.properties?.sheetId ?? 0,
				title: sheet.properties?.title ?? "",
			})),
		};
	}

	async sheetsGet(spreadsheetId: string): Promise<{
		spreadsheetId: string;
		title: string;
		spreadsheetUrl?: string;
		sheets: { sheetId: number; title: string; rowCount?: number; columnCount?: number }[];
	}> {
		const url = `${this.#endpoints.sheetsBase}/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=spreadsheetId,spreadsheetUrl,properties.title,sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))`;
		const res = await this.#apiJson<{
			spreadsheetId?: string;
			spreadsheetUrl?: string;
			properties?: { title?: string };
			sheets?: { properties?: { sheetId?: number; title?: string; gridProperties?: { rowCount?: number; columnCount?: number } } }[];
		}>(url);
		return {
			spreadsheetId: res.spreadsheetId ?? spreadsheetId,
			title: res.properties?.title ?? "",
			...(res.spreadsheetUrl === undefined ? {} : { spreadsheetUrl: res.spreadsheetUrl }),
			sheets: (res.sheets ?? []).map((sheet) => ({
				sheetId: sheet.properties?.sheetId ?? 0,
				title: sheet.properties?.title ?? "",
				...(sheet.properties?.gridProperties?.rowCount === undefined ? {} : { rowCount: sheet.properties.gridProperties.rowCount }),
				...(sheet.properties?.gridProperties?.columnCount === undefined ? {} : { columnCount: sheet.properties.gridProperties.columnCount }),
			})),
		};
	}

	async sheetsReadValues(spreadsheetId: string, range: string): Promise<{ range: string; values: unknown[][] }> {
		const url = `${this.#endpoints.sheetsBase}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`;
		const res = await this.#apiJson<{ range?: string; values?: unknown[][] }>(url);
		return { range: res.range ?? range, values: res.values ?? [] };
	}

	async sheetsWriteValues(options: {
		spreadsheetId: string;
		range: string;
		values: unknown[][];
		valueInputOption?: "RAW" | "USER_ENTERED";
	}): Promise<{ updatedRange: string; updatedRows: number; updatedCells: number }> {
		const mode = options.valueInputOption ?? "USER_ENTERED";
		const url = `${this.#endpoints.sheetsBase}/spreadsheets/${encodeURIComponent(options.spreadsheetId)}/values/${encodeURIComponent(options.range)}?valueInputOption=${mode}`;
		const res = await this.#apiJson<{ updatedRange?: string; updatedRows?: number; updatedCells?: number }>(url, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ values: options.values }),
		});
		return {
			updatedRange: res.updatedRange ?? options.range,
			updatedRows: res.updatedRows ?? 0,
			updatedCells: res.updatedCells ?? 0,
		};
	}

	async sheetsAppendValues(options: {
		spreadsheetId: string;
		range: string;
		values: unknown[][];
		valueInputOption?: "RAW" | "USER_ENTERED";
	}): Promise<{ updatedRange: string; updatedRows: number; updatedCells: number }> {
		const mode = options.valueInputOption ?? "USER_ENTERED";
		const url = `${this.#endpoints.sheetsBase}/spreadsheets/${encodeURIComponent(options.spreadsheetId)}/values/${encodeURIComponent(options.range)}:append?valueInputOption=${mode}&insertDataOption=INSERT_ROWS`;
		const res = await this.#apiJson<{ updates?: { updatedRange?: string; updatedRows?: number; updatedCells?: number } }>(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ values: options.values }),
		});
		return {
			updatedRange: res.updates?.updatedRange ?? options.range,
			updatedRows: res.updates?.updatedRows ?? 0,
			updatedCells: res.updates?.updatedCells ?? 0,
		};
	}

	async sheetsBatchUpdate(spreadsheetId: string, requests: Record<string, unknown>[]): Promise<{ spreadsheetId: string; replies: unknown[] }> {
		const url = `${this.#endpoints.sheetsBase}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`;
		const res = await this.#apiJson<{ spreadsheetId?: string; replies?: unknown[] }>(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ requests }),
		});
		return { spreadsheetId: res.spreadsheetId ?? spreadsheetId, replies: res.replies ?? [] };
	}
}
