/**
 * Smart rename (feature `smartRename`): a short title for a session, written by an Anthropic model
 * (Sonnet first, low thinking) through the Anthropic subscription signed in on this machine, then
 * set as the session's name: `setName` on a live session, a `session_info` entry appended to a
 * stored session's file. Sessions that already have an explicit name are left alone unless forced.
 *
 * Only the built-in `anthropic` provider at api.anthropic.com with the auth.json OAuth credential is
 * ever called: never an API key, a gateway, Bedrock or another provider.
 */

import { randomUUID } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { isAgentChannelText } from "../../core/agent-channel.ts";
import { CURRENT_SESSION_VERSION } from "../../core/session-manager.ts";
import type {
	SessionOp,
	SessionOpReplyData,
	SessionSummary,
	SmartRenameItemResult,
	TranscriptItem,
} from "../protocol.ts";
import { ANTHROPIC_OAUTH_MISSING, AnthropicOAuth } from "./anthropic-oauth.ts";
import { type IndexedSession, readStoredTranscript } from "./history.ts";

/** Models tried in order: Sonnet, then Haiku when no Sonnet is in the catalog or Anthropic refuses it. */
export const SMART_RENAME_MODELS = [
	"claude-sonnet-5-5",
	"claude-sonnet-4-6",
	"claude-sonnet-4-5",
	"claude-haiku-5-5",
	"claude-haiku-4-5",
] as const;
export const TITLE_MAX = 60;
/** `sessions.smartRename` without `sessionIds`: sessions renamed at most (and the `limit` cap). */
export const SMART_RENAME_DEFAULT_LIMIT = 25;
export const SMART_RENAME_MAX_LIMIT = 100;
/** Titles generated at once by `sessions.smartRename`. */
export const SMART_RENAME_CONCURRENCY = 4;
const RECENT_MS = 24 * 60 * 60 * 1000;
const EXCERPT_MAX_CHARS = 2500;
/** ~6 turns: a user message and the assistant's reply each. */
const EXCERPT_MAX_MESSAGES = 12;
/** Transcript items read for the excerpt (tool calls and thinking are skipped). */
const EXCERPT_ITEMS = 20;

export const SMART_RENAME_SYSTEM_PROMPT = [
	"You name coding-agent sessions for a phone list.",
	"Reply with a short, specific 3-6 word title describing what the coding session is about.",
	'Plain text only: no quotes, no trailing period, no markdown, no prefixes like "Title:" or "Session:".',
	"Keep concrete repo, feature and bug names when present.",
	`At most ${TITLE_MAX} characters.`,
].join(" ");

/** Writes a title for a session excerpt. */
export interface TitleGenerator {
	title(excerpt: string, signal?: AbortSignal): Promise<string>;
}

export type CompleteFn = (
	model: Model<Api>,
	context: Context,
	options: SimpleStreamOptions,
) => Promise<AssistantMessage>;

export interface AnthropicTitleOptions {
	/** Directory with auth.json (default: phi's agent dir). */
	agentDir?: string;
	/** The model call (tests); default: the built-in anthropic provider of a ModelRuntime. */
	complete?: CompleteFn;
}

/** A failed title: `message` is what the app shows. */
export class SmartRenameError extends Error {}

/** The catalog's candidates, in order: built-in `anthropic` models at api.anthropic.com only. */
export function smartRenameModels(catalog: {
	getModel(provider: string, id: string): Model<Api> | undefined;
}): Model<Api>[] {
	const models: Model<Api>[] = [];
	for (const id of SMART_RENAME_MODELS) {
		const model = catalog.getModel("anthropic", id);
		if (
			model &&
			model.provider === "anthropic" &&
			model.api === "anthropic-messages" &&
			isAnthropicApi(model.baseUrl)
		)
			models.push(model);
	}
	return models;
}

function isAnthropicApi(baseUrl: string): boolean {
	try {
		const url = new URL(baseUrl);
		return url.protocol === "https:" && url.hostname === "api.anthropic.com";
	} catch {
		return false;
	}
}

/** Anthropic answered that it does not know (or serve) this model: try the next one. */
const MODEL_UNAVAILABLE = /\b404\b|not_found|not found|model_not_found|does not (exist|support)|not available/i;

/** Titles from Anthropic models through this machine's Anthropic subscription (auth.json OAuth). */
export class AnthropicTitleGenerator implements TitleGenerator {
	private readonly oauth: AnthropicOAuth;
	private readonly complete: CompleteFn | undefined;

	constructor(options: AnthropicTitleOptions = {}) {
		this.oauth = new AnthropicOAuth(options.agentDir);
		this.complete = options.complete;
	}

	async title(excerpt: string, signal?: AbortSignal): Promise<string> {
		let state: Awaited<ReturnType<AnthropicOAuth["resolve"]>>;
		try {
			state = await this.oauth.resolve();
		} catch (error) {
			throw new SmartRenameError(
				`Anthropic OAuth sign-in failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (state.status === "not_configured") throw new SmartRenameError(ANTHROPIC_OAUTH_MISSING);
		if (state.status === "not_oauth") {
			throw new SmartRenameError(`${ANTHROPIC_OAUTH_MISSING} (the anthropic credential is an API key)`);
		}
		const { runtime, accessToken } = state;
		const complete: CompleteFn =
			this.complete ?? ((model, context, options) => runtime.completeSimple(model, context, options));
		const models = smartRenameModels(runtime);
		if (models.length === 0) throw new SmartRenameError("no Anthropic Sonnet or Haiku model in phi's catalog");
		const context: Context = {
			systemPrompt: SMART_RENAME_SYSTEM_PROMPT,
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: `<session>\n${excerpt}\n</session>\n\nWrite the title.` }],
					timestamp: Date.now(),
				},
			],
		};
		let lastError = "";
		for (const model of models) {
			// Adaptive thinking spends its tokens inside max_tokens: leave it room before the title.
			const adaptive =
				(model.compat as { forceAdaptiveThinking?: boolean } | undefined)?.forceAdaptiveThinking === true;
			const options: SimpleStreamOptions = {
				apiKey: accessToken,
				...(model.reasoning ? { reasoning: "low" as const } : {}),
				maxTokens: model.reasoning && adaptive ? 1024 : 64,
				cacheRetention: "none",
				...(signal ? { signal } : {}),
			};
			let message: AssistantMessage;
			try {
				message = await complete(model, context, options);
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error);
				if (MODEL_UNAVAILABLE.test(lastError)) continue;
				throw new SmartRenameError(lastError);
			}
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				lastError = message.errorMessage ?? "the model call failed";
				if (message.stopReason === "error" && MODEL_UNAVAILABLE.test(lastError)) continue;
				throw new SmartRenameError(lastError);
			}
			const title = sanitizeTitle(
				message.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n"),
			);
			if (!title) throw new SmartRenameError(`${model.id} returned an empty title`);
			return title;
		}
		throw new SmartRenameError(lastError || "no Anthropic model accepted the request");
	}
}

/**
 * One line of plain text, ≤ TITLE_MAX characters (cut at a word boundary): surrounding quotes,
 * backticks and markdown, a leading "Title:" / "Session:" and a trailing period removed. "" when
 * nothing is left.
 */
export function sanitizeTitle(raw: string): string {
	const line =
		raw
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find((l) => l.length > 0) ?? "";
	let title = line.replace(/\s+/g, " ");
	for (let pass = 0; pass < 3; pass++) {
		const before = title;
		title = title
			.replace(/^(#{1,6}\s+|[-*>]\s+)/, "")
			.replace(/^(\*\*|__)(.*)\1$/, "$2")
			.replace(/^(session\s+title|title|session|name)\s*[:\-–—]\s*/i, "")
			.replace(/^["'`\u201c\u2018*_]+|["'`\u201d\u2019*_]+$/g, "")
			.replace(/[.\u3002]+$/, "")
			.trim();
		if (title === before) break;
	}
	if (title.length <= TITLE_MAX) return title;
	const cut = title.slice(0, TITLE_MAX + 1);
	const space = cut.lastIndexOf(" ");
	return (space > 20 ? cut.slice(0, space) : cut.slice(0, TITLE_MAX)).replace(/[\s,;:\-–—.]+$/, "");
}

export interface ExcerptMessage {
	role: "user" | "assistant";
	text: string;
}

/**
 * What the model reads: the folder name, then the session's first messages (≤ 6 turns), code blocks
 * replaced by `[code]`, ≤ 2500 characters. "" when there is no message text.
 */
export function buildExcerpt(folder: string, messages: readonly ExcerptMessage[]): string {
	const lines: string[] = [];
	let total = 0;
	for (const message of messages.slice(0, EXCERPT_MAX_MESSAGES)) {
		const text = cleanText(message.text, message.role === "user" ? 600 : 300);
		if (!text) continue;
		const line = `${message.role === "user" ? "User" : "Assistant"}: ${text}`;
		if (total + line.length > EXCERPT_MAX_CHARS) {
			const room = EXCERPT_MAX_CHARS - total;
			if (room > 80) lines.push(`${line.slice(0, room - 1)}…`);
			break;
		}
		lines.push(line);
		total += line.length + 1;
	}
	if (lines.length === 0) return "";
	return [`Folder: ${folder || "(unknown)"}`, ...lines].join("\n");
}

function cleanText(text: string, max: number): string {
	const cleaned = text
		.replace(/```[\s\S]*?(```|$)/g, " [code] ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/** User / assistant texts of live transcript items, oldest first; agent traffic (`isAgentChannelText`) skipped. */
export function itemMessages(items: readonly TranscriptItem[]): ExcerptMessage[] {
	const messages: ExcerptMessage[] = [];
	for (const item of items) {
		if (item.kind === "user" && isAgentChannelText(item.text)) continue;
		if ((item.kind === "user" || item.kind === "assistant") && item.text.trim()) {
			messages.push({ role: item.kind, text: item.text });
		}
	}
	return messages;
}

/**
 * Name a stored session as `SessionManager.appendSessionInfo` does: a `session_info` entry whose
 * parent is the file's last entry (the leaf a resume continues from). Returns the entry id.
 */
export async function appendSessionName(path: string, name: string): Promise<string> {
	const text = await readFile(path, "utf8");
	const ids = new Set<string>();
	let header: { version?: unknown } | undefined;
	let lastId: string | null = null;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let entry: { type?: unknown; id?: unknown; version?: unknown };
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // malformed lines are skipped, as the session manager does
		}
		if (!header) {
			if (entry.type !== "session") throw new Error("not a phi session file");
			header = entry;
			continue;
		}
		if (typeof entry.id === "string") {
			ids.add(entry.id);
			lastId = entry.id;
		}
	}
	if (!header) throw new Error("not a phi session file");
	const version = typeof header.version === "number" ? header.version : 1;
	if (version < CURRENT_SESSION_VERSION) throw new Error("session file is too old to rename; open it in phi once");
	let id = randomUUID().slice(0, 8);
	while (ids.has(id)) id = randomUUID().slice(0, 8);
	const entry = {
		type: "session_info",
		id,
		parentId: lastId,
		timestamp: new Date().toISOString(),
		name: name.replace(/[\r\n]+/g, " ").trim(),
	};
	await appendFile(path, `${text.length > 0 && !text.endsWith("\n") ? "\n" : ""}${JSON.stringify(entry)}\n`);
	return id;
}

/** What the renamer needs from the hub. */
export interface SmartRenameHost {
	/** A session registered with the hub right now (any kind). */
	liveSummary(sessionId: string): SessionSummary | undefined;
	liveSummaries(): SessionSummary[];
	history: {
		lookup(sessionId: string): Promise<IndexedSession | undefined>;
		peek(sessionId: string): IndexedSession | undefined;
		list(): IndexedSession[];
		refresh(): Promise<void>;
	};
	/** Send an op to a live session; rejects with a `RemoteError` (`{ code, message }`). */
	request(sessionId: string, op: SessionOp): Promise<SessionOpReplyData | undefined>;
	/** The latest transcript page of a session (`session.transcript`), live or stored. */
	transcript(sessionId: string, limit: number): Promise<TranscriptItem[]>;
	/** Show a live session under a new explicit name until its next summary (named in its file). */
	renamedLive(sessionId: string, name: string): void;
}

export interface SmartRenameManyRequest {
	sessionIds?: string[];
	scope?: "live" | "recent" | "all";
	limit?: number;
}

export interface SmartRenameManyResult {
	results: SmartRenameItemResult[];
	renamed: number;
	skipped: number;
	failed: number;
}

export class SmartRenamer {
	private readonly host: SmartRenameHost;
	private readonly titles: TitleGenerator;
	private readonly now: () => number;

	constructor(host: SmartRenameHost, titles: TitleGenerator, options: { now?: () => number } = {}) {
		this.host = host;
		this.titles = titles;
		this.now = options.now ?? Date.now;
	}

	/** Rename one session; never throws (a failure is a `failed` result). */
	async renameOne(sessionId: string, options: { force?: boolean } = {}): Promise<SmartRenameItemResult> {
		try {
			return await this.rename(sessionId, options.force === true);
		} catch (error) {
			return { sessionId, status: "failed", error: errorText(error) };
		}
	}

	/**
	 * `sessionIds`: those sessions (explicitly named ones skipped). Otherwise the unnamed top-level
	 * live sessions, plus (`recent`, the default) unnamed stored sessions active in the last 24 hours
	 * or (`all`) every unnamed stored session, newest first, at most `limit` (default 25).
	 */
	async renameMany(request: SmartRenameManyRequest = {}): Promise<SmartRenameManyResult> {
		const limit = Math.min(SMART_RENAME_MAX_LIMIT, Math.max(1, request.limit ?? SMART_RENAME_DEFAULT_LIMIT));
		const ids = request.sessionIds
			? [...new Set(request.sessionIds)].slice(0, limit)
			: await this.unnamed(request.scope ?? "recent", limit);
		const results = await mapLimit(ids, SMART_RENAME_CONCURRENCY, (sid) => this.renameOne(sid));
		const count = (status: SmartRenameItemResult["status"]) => results.filter((r) => r.status === status).length;
		return { results, renamed: count("renamed"), skipped: count("skipped"), failed: count("failed") };
	}

	private async unnamed(scope: "live" | "recent" | "all", limit: number): Promise<string[]> {
		const history = this.host.history;
		const live = this.host
			.liveSummaries()
			.filter((s) => s.kind !== "subagent" && s.named !== true && history.peek(s.sessionId)?.named !== true)
			.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
			.map((s) => s.sessionId);
		const ids = [...live];
		if (scope !== "live") {
			await history.refresh();
			const since = this.now() - RECENT_MS;
			for (const session of history.list()) {
				if (ids.length >= limit) break;
				if (scope === "recent" && session.modifiedAt < since) break; // newest first
				if (session.named || session.subagent || this.host.liveSummary(session.sessionId)) continue;
				ids.push(session.sessionId);
			}
		}
		return ids.slice(0, limit);
	}

	private async rename(sessionId: string, force: boolean): Promise<SmartRenameItemResult> {
		const live = this.host.liveSummary(sessionId);
		if (live?.kind === "subagent") return { sessionId, status: "skipped", reason: "subagent" };
		const indexed = await this.host.history.lookup(sessionId);
		if (!live) {
			if (!indexed) return { sessionId, status: "skipped", reason: "not_found" };
			if (indexed.subagent) return { sessionId, status: "skipped", reason: "subagent" };
		}
		// An older session does not send `named`; its file knows.
		const named = live ? live.named === true || indexed?.named === true : indexed?.named === true;
		if (named && !force) {
			return { sessionId, status: "skipped", reason: "already_named", name: live?.name ?? indexed?.title };
		}
		const cwd = live?.cwd ?? indexed?.cwd ?? "";
		let items: TranscriptItem[] = [];
		if (indexed)
			items =
				(await readStoredTranscript(indexed.path, { limit: EXCERPT_ITEMS }).catch(() => undefined))?.items ?? [];
		if (items.length === 0 && live) items = await this.host.transcript(sessionId, EXCERPT_ITEMS).catch(() => []);
		const excerpt = buildExcerpt(basename(cwd), itemMessages(items));
		if (!excerpt) return { sessionId, status: "skipped", reason: "empty" };
		const name = sanitizeTitle(await this.titles.title(excerpt));
		if (!name) return { sessionId, status: "failed", error: "the model returned an empty title" };
		// It may have registered (or gone) while the title was written.
		const liveNow = this.host.liveSummary(sessionId);
		if (liveNow) await this.setLiveName(liveNow, indexed, name);
		else if (indexed) {
			await appendSessionName(indexed.path, name);
			await this.host.history.refresh();
		} else return { sessionId, status: "failed", error: "the session ended before it could be renamed" };
		return { sessionId, status: "renamed", name };
	}

	/**
	 * The `setName` op. A session from before it: `/name` when idle; while it works, a `session_info`
	 * entry in its file (what `/name` writes), shown by the hub until the session's next summary.
	 */
	private async setLiveName(live: SessionSummary, indexed: IndexedSession | undefined, name: string): Promise<void> {
		try {
			await this.host.request(live.sessionId, { op: "setName", args: { name } });
			return;
		} catch (error) {
			const unknownOp = isRemoteError(error) && error.code === "bad_request" && /unknown op/i.test(error.message);
			if (!unknownOp) throw error;
		}
		if (live.status === "idle") {
			await this.host.request(live.sessionId, { op: "prompt", args: { text: `/name ${name}`, mode: "auto" } });
			return;
		}
		if (!indexed) throw new Error("this session is working and has no session file yet; try again when it is idle");
		await appendSessionName(indexed.path, name);
		this.host.renamedLive(live.sessionId, name);
		await this.host.history.refresh();
	}
}

/** Run `fn` over `items` with at most `limit` at once; results in input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

function isRemoteError(error: unknown): error is { code: string; message: string } {
	return (
		typeof error === "object" &&
		error !== null &&
		typeof (error as { code?: unknown }).code === "string" &&
		typeof (error as { message?: unknown }).message === "string"
	);
}

function errorText(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (isRemoteError(error)) return error.message;
	return String(error);
}
