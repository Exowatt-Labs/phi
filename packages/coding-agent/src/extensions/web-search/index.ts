/**
 * Built-in `search_web` tool: web search for everyone, through the company LiteLLM gateway.
 *
 * Primary backend: the gateway's `brave-search` search tool (`POST {gateway}/v1/search/brave-search`), billed to
 * the company Brave key and authenticated with the user's own `exowatt` virtual key. Fallback: Exa's keyless
 * hosted MCP (`https://mcp.exa.ai/mcp`), used when no gateway key is configured or the gateway call fails, times
 * out, or finds nothing. The gateway key is never sent to Exa.
 *
 * Disable with `-builtin:web-search` in the `extensions` setting. See docs/mcp.md ("Web access").
 */

import type { ProviderHeaders } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";

/**
 * Not `web_search`: the gateway hides a client tool by that name from Claude models (it collides with
 * Anthropic's server-side web search tool), so Claude sessions never saw it. `search_web` reaches every model.
 */
export const WEB_SEARCH_TOOL = "search_web";
export const DEFAULT_GATEWAY_ORIGIN = "https://llm.dev.exowatt.com";
export const GATEWAY_SEARCH_TOOL = "brave-search";
export const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
export const GATEWAY_TIMEOUT_MS = 15_000;
export const EXA_TIMEOUT_MS = 20_000;
/** Budget for resolving the gateway key (a command-backed key runs a helper); past it, search goes to Exa. */
export const AUTH_TIMEOUT_MS = 5_000;
export const DEFAULT_COUNT = 8;
export const MAX_COUNT = 20;
const SNIPPET_CHARS = 400;
/** Providers whose stored key is a gateway virtual key, in preference order. */
const GATEWAY_PROVIDERS = ["exowatt", "exowatt-1m"];

const Params = Type.Object({
	query: Type.String({ description: "The search query. Plain keywords work best." }),
	count: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_COUNT,
			description: `Number of results (1-20, default ${DEFAULT_COUNT})`,
		}),
	),
	site: Type.Optional(Type.String({ description: "Only return results from this domain, e.g. `docs.python.org`" })),
});
export type WebSearchParams = Static<typeof Params>;

export const WEB_SEARCH_DESCRIPTION =
	"Search the web. Use it for current information (releases, news, prices, docs that change) and to find the URL " +
	"of a page you need. Returns a numbered list of results with title, URL, date and a short snippet. Snippets are " +
	"brief: to read a page, pass its URL to a fetch tool (e.g. the `fetch` MCP server). Queries leave Exowatt (to " +
	"Brave via the company gateway, or to Exa's public endpoint as a fallback), so never put secrets or sensitive " +
	"internal details in a query.";

export interface SearchResult {
	title: string;
	url: string;
	date?: string;
	snippet: string;
}

export interface GatewayTarget {
	origin: string;
	apiKey?: string;
	/** Headers configured for the gateway provider (models.json / extension). Sent to the gateway only, never to Exa. */
	headers?: ProviderHeaders;
	/** Why no key is available, when it is not simply unconfigured (e.g. the lookup timed out). */
	keyError?: string;
}

export type WebSearchBackend = "gateway" | "exa";

export interface WebSearchDetails {
	backend: WebSearchBackend;
	results: SearchResult[];
	fallbackReason?: string;
}

export interface WebSearchDeps {
	fetch?: typeof fetch;
	gatewayTimeoutMs?: number;
	exaTimeoutMs?: number;
	authTimeoutMs?: number;
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	hellip: "…",
	mdash: "—",
	ndash: "–",
	rsquo: "’",
	lsquo: "‘",
	rdquo: "”",
	ldquo: "“",
};

/** Strip HTML tags and decode entities, collapsing whitespace. */
export function cleanText(input: string | undefined | null): string {
	if (!input) return "";
	// Strip until stable, so no tag fragment can survive one pass.
	let text = input;
	let previous: string;
	do {
		previous = text;
		text = text.replace(/<[^>]*>/g, "");
	} while (text !== previous);
	return text
		.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
			if (code[0] === "#") {
				const value =
					code[1] === "x" || code[1] === "X" ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
				return Number.isFinite(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : match;
			}
			return ENTITIES[code.toLowerCase()] ?? match;
		})
		.replace(/\s+/g, " ")
		.trim();
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** `https://host/v1/` → `https://host`: the search routes live beside, not under, the chat base path. */
export function normalizeGatewayOrigin(baseUrl: string | undefined): string {
	const raw = baseUrl?.trim();
	if (!raw) return DEFAULT_GATEWAY_ORIGIN;
	try {
		const url = new URL(raw);
		const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
		return `${url.origin}${path}`;
	} catch {
		return DEFAULT_GATEWAY_ORIGIN;
	}
}

/**
 * The gateway key and origin, from the model registry: the `exowatt` provider's resolved auth (stored key,
 * environment, or models.json), and its base URL so a configured override wins over the default gateway.
 */
export async function resolveGatewayTarget(
	ctx: Pick<ExtensionContext, "modelRegistry">,
	signal?: AbortSignal,
): Promise<GatewayTarget> {
	const registry = ctx.modelRegistry;
	// A lookup that throws (e.g. a configured header references an unset variable) is not "unconfigured": keep the
	// first such reason for the fallback note, and still try the next provider.
	let keyError: string | undefined;
	for (const provider of GATEWAY_PROVIDERS) {
		signal?.throwIfAborted();
		let auth: Awaited<ReturnType<typeof registry.getProviderAuth>>;
		try {
			auth = await registry.getProviderAuth(provider, { signal });
		} catch (error) {
			if (signal?.aborted) throw error;
			keyError ??= lookupFailure(provider, error);
			auth = undefined;
		}
		const apiKey = auth?.auth.apiKey?.trim();
		if (!apiKey) continue;
		const baseUrl =
			auth?.auth.baseUrl ??
			registry.getProvider(provider)?.baseUrl ??
			registry.getAll().find((model) => model.provider === provider)?.baseUrl;
		return {
			origin: normalizeGatewayOrigin(baseUrl),
			apiKey,
			...(auth?.auth.headers ? { headers: auth.auth.headers } : {}),
		};
	}
	// No gateway provider registered (e.g. its model bundle is disabled): the key saved with `/login` still works
	// against the default gateway.
	for (const provider of GATEWAY_PROVIDERS) {
		if (registry.getProvider(provider)) continue;
		signal?.throwIfAborted();
		let apiKey: string | undefined;
		try {
			apiKey = await registry.getStoredApiKey(provider, { signal });
		} catch (error) {
			if (signal?.aborted) throw error;
			keyError ??= lookupFailure(provider, error);
			apiKey = undefined;
		}
		if (apiKey) return { origin: DEFAULT_GATEWAY_ORIGIN, apiKey };
	}
	return { origin: DEFAULT_GATEWAY_ORIGIN, ...(keyError ? { keyError } : {}) };
}

/** A short, key-free reason for a failed credential lookup (the message can quote command output). */
function lookupFailure(provider: string, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const reason = truncate(scrub(message.replace(/\s+/g, " ").trim(), []), 120);
	return `gateway key lookup for ${provider} failed${reason ? `: ${reason}` : ""}`;
}

/** Stop waiting when `signal` aborts; a late rejection of the abandoned promise stays handled. */
function raceAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	void operation.catch(() => {});
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		operation.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * `resolveGatewayTarget` within a time budget. A caller abort rejects; a slow lookup yields a keyless target with
 * `keyError` set so the search still runs on Exa. (A command-backed key runs its helper synchronously, so the budget
 * bounds the wait for asynchronous steps only; resolved command values are cached.)
 */
export async function resolveGatewayTargetWithin(
	ctx: Pick<ExtensionContext, "modelRegistry">,
	signal: AbortSignal | undefined,
	ms: number = AUTH_TIMEOUT_MS,
): Promise<GatewayTarget> {
	const combined = timeoutSignal(signal, ms);
	try {
		return await raceAbort(resolveGatewayTarget(ctx, combined), combined);
	} catch (error) {
		if (signal?.aborted) throw new Error("search_web: aborted.");
		if (combined.aborted)
			return { origin: DEFAULT_GATEWAY_ORIGIN, keyError: `gateway key lookup timed out after ${ms / 1000}s` };
		throw error;
	}
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
	const timeout = AbortSignal.timeout(ms);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Header names are case-insensitive: `extra` overrides `base` regardless of case, and `null` deletes. */
function mergeRequestHeaders(base: Record<string, string>, extra: ProviderHeaders | undefined): Record<string, string> {
	const merged = new Map<string, [string, string]>();
	for (const [name, value] of Object.entries(base)) merged.set(name.toLowerCase(), [name, value]);
	for (const [name, value] of Object.entries(extra ?? {})) {
		if (value === null) merged.delete(name.toLowerCase());
		else merged.set(name.toLowerCase(), [name, value]);
	}
	return Object.fromEntries(merged.values());
}

/** A failed body read: the timeout or abort when that is what stopped it, otherwise a format problem. */
function bodyReadError(signal: AbortSignal, ms: number, secrets: string[] = []): SearchError {
	return new SearchError(signal.aborted ? scrub(describeError(signal.reason, ms), secrets) : "unreadable response");
}

function describeError(error: unknown, ms: number): string {
	if (error instanceof Error) {
		if (error.name === "TimeoutError") return `timed out after ${ms / 1000}s`;
		if (error.name === "AbortError") return "aborted";
		return error.message;
	}
	return String(error);
}

/**
 * Drop every sent credential value, anything key-shaped (`sk-…`), and any long opaque token (a run of 20+ letters,
 * digits and `_-.=+/` mixing letters and digits) before text reaches the transcript.
 */
function scrub(text: string, secrets: string[]): string {
	let scrubbed = text;
	for (const secret of secrets) {
		if (secret.length >= 4) scrubbed = scrubbed.split(secret).join("[redacted]");
	}
	return scrubbed
		.replace(/\bsk-[A-Za-z0-9._*-]+/g, "[redacted]")
		.replace(/[A-Za-z0-9_\-.=+/]{20,}/g, (token) =>
			/[A-Za-z]/.test(token) && /\d/.test(token) && !/^https?:/.test(token) ? "[redacted]" : token,
		);
}

/** Exa receives no credentials, so its error body is safe to quote (whitespace-collapsed and truncated). */
async function errorBody(response: Response): Promise<string> {
	try {
		const text = scrub((await response.text()).replace(/\s+/g, " ").trim(), []);
		return text ? `: ${truncate(text, 200)}` : "";
	} catch {
		return "";
	}
}

/**
 * Gateway errors: never the raw body, which a proxy can fill with an echoed credential. Only LiteLLM's JSON
 * `error.type` / `error.code` (when token-shaped) and `error.message` (scrubbed of every sent header value), truncated.
 */
async function gatewayErrorDetail(response: Response, secrets: string[]): Promise<string> {
	let payload: unknown;
	try {
		payload = JSON.parse(await response.text());
	} catch {
		return "";
	}
	const error = (payload as { error?: unknown } | null)?.error;
	if (!error || typeof error !== "object") return "";
	const { message, type, code } = error as { message?: unknown; type?: unknown; code?: unknown };
	const parts: string[] = [];
	for (const value of [type, code]) {
		const token = typeof value === "number" ? String(value) : value;
		if (typeof token === "string" && /^[A-Za-z0-9_.-]{1,48}$/.test(token) && !parts.includes(token))
			parts.push(token);
	}
	if (typeof message === "string") {
		const text = scrub(message.replace(/\s+/g, " ").trim(), secrets);
		if (text) parts.push(truncate(text, 160));
	}
	return parts.length > 0 ? `: ${parts.join(": ")}` : "";
}

class SearchError extends Error {}

interface GatewayResponse {
	results?: Array<{ title?: string; url?: string; snippet?: string; date?: string; last_updated?: string }>;
}

export async function searchGateway(
	target: GatewayTarget & { apiKey: string },
	params: { query: string; count: number; site?: string },
	signal: AbortSignal | undefined,
	deps: WebSearchDeps = {},
): Promise<SearchResult[]> {
	const doFetch = deps.fetch ?? fetch;
	const ms = deps.gatewayTimeoutMs ?? GATEWAY_TIMEOUT_MS;
	const body: Record<string, unknown> = { query: params.query, max_results: params.count };
	if (params.site) body.search_domain_filter = [params.site];
	const requestSignal = timeoutSignal(signal, ms);
	const headers = mergeRequestHeaders(
		{ "content-type": "application/json", authorization: `Bearer ${target.apiKey}` },
		target.headers,
	);
	// Every value sent with the request, plus the bare key: none may be echoed into the transcript.
	const secrets = [
		target.apiKey,
		...Object.entries(headers)
			.filter(([name]) => name.toLowerCase() !== "content-type")
			.map(([, value]) => value),
	].sort((a, b) => b.length - a.length);
	let response: Response;
	try {
		response = await doFetch(`${target.origin}/v1/search/${GATEWAY_SEARCH_TOOL}`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			// Following a redirect could carry the configured credential headers to another origin.
			redirect: "manual",
			signal: requestSignal,
		});
	} catch (error) {
		throw new SearchError(scrub(describeError(error, ms), secrets));
	}
	if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
		void response.body?.cancel().catch(() => {});
		throw new SearchError(`redirected (HTTP ${response.status || "3xx"}), not followed`);
	}
	if (!response.ok) throw new SearchError(`HTTP ${response.status}${await gatewayErrorDetail(response, secrets)}`);
	let json: GatewayResponse;
	try {
		json = (await raceAbort(response.json(), requestSignal)) as GatewayResponse;
	} catch {
		throw bodyReadError(requestSignal, ms, secrets);
	}
	return (json.results ?? [])
		.filter((result) => result?.url)
		.map((result) => ({
			title: cleanText(result.title) || String(result.url),
			url: String(result.url),
			...(result.date || result.last_updated ? { date: cleanText(result.date || result.last_updated) } : {}),
			snippet: cleanText(result.snippet),
		}));
}

/** Parse Exa's plain-text result blocks ("Title: …\nURL: …\nPublished: …\nHighlights: …"). */
export function parseExaText(text: string): SearchResult[] {
	const results: SearchResult[] = [];
	// A result starts only at a full header (a `Title:` line directly followed by a `URL:` line), so a `Title:` line
	// quoted inside a Text or Highlights block stays part of that snippet.
	for (const block of text.split(/\n(?=Title:[^\n]*\nURL:)/)) {
		const lines = block.split("\n");
		let title = "";
		let url = "";
		let date: string | undefined;
		const rest: string[] = [];
		let inBody = false;
		for (const line of lines) {
			const match = /^(Title|URL|Published|Published Date|Author|Highlights|Text|Summary):\s?(.*)$/.exec(line);
			if (match && !inBody) {
				const [, key, value] = match;
				if (key === "Title") title = value.trim();
				else if (key === "URL") url = value.trim();
				else if (key.startsWith("Published")) date = value.trim() || undefined;
				else if (key === "Highlights" || key === "Text" || key === "Summary") {
					inBody = true;
					if (value.trim()) rest.push(value);
				}
				continue;
			}
			if (inBody) rest.push(line);
		}
		if (!url) continue;
		const snippet = cleanText(rest.join(" "));
		results.push({ title: cleanText(title) || url, url, ...(date && date !== "N/A" ? { date } : {}), snippet });
	}
	return results;
}

interface JsonRpcReply {
	id?: unknown;
	result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
	error?: { message?: string };
}

const EXA_REQUEST_ID = 1;

function asReplyTo(payload: unknown, id: number): JsonRpcReply | undefined {
	if (Array.isArray(payload)) return payload.map((entry) => asReplyTo(entry, id)).find(Boolean);
	if (!payload || typeof payload !== "object") return undefined;
	const reply = payload as JsonRpcReply;
	return reply.id === id && ("result" in reply || "error" in reply) ? reply : undefined;
}

/** One SSE event's data: its `data:` lines joined with newlines, per the event-stream format. */
export function decodeSseFrame(frame: string): unknown {
	const data: string[] = [];
	for (const line of frame.split("\n")) {
		if (line === "data" || line.startsWith("data:")) {
			const value = line.slice(5);
			data.push(value.startsWith(" ") ? value.slice(1) : value);
		}
	}
	if (data.length === 0) return undefined;
	try {
		return JSON.parse(data.join("\n"));
	} catch {
		return undefined;
	}
}

/**
 * Read event-stream frames until the reply to `id` arrives, then stop and cancel the reader: the server may keep
 * the stream open after answering. Notifications and other messages are skipped.
 */
async function readSseReply(
	body: ReadableStream<Uint8Array>,
	id: number,
	signal: AbortSignal,
): Promise<JsonRpcReply | undefined> {
	const reader = body.getReader();
	const onAbort = () => void reader.cancel(signal.reason).catch(() => {});
	signal.addEventListener("abort", onAbort, { once: true });
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			// Normalize after joining, so a CRLF pair split across reads still forms a frame boundary.
			buffer = (buffer + decoder.decode(value, { stream: true })).replaceAll("\r\n", "\n");
			let boundary = buffer.indexOf("\n\n");
			while (boundary !== -1) {
				const reply = asReplyTo(decodeSseFrame(buffer.slice(0, boundary)), id);
				if (reply) return reply;
				buffer = buffer.slice(boundary + 2);
				boundary = buffer.indexOf("\n\n");
			}
		}
		// A stream that ends without a blank-line terminator still has a usable last frame.
		return asReplyTo(decodeSseFrame(buffer + decoder.decode()), id);
	} finally {
		signal.removeEventListener("abort", onAbort);
		await reader.cancel().catch(() => {});
	}
}

async function readRpcReply(response: Response, id: number, signal: AbortSignal): Promise<JsonRpcReply | undefined> {
	const type = response.headers.get("content-type") ?? "";
	if (type.includes("text/event-stream") && response.body) return readSseReply(response.body, id, signal);
	const text = await raceAbort(response.text(), signal);
	return asReplyTo(JSON.parse(text), id);
}

export async function searchExa(
	params: { query: string; count: number; site?: string },
	signal: AbortSignal | undefined,
	deps: WebSearchDeps = {},
): Promise<SearchResult[]> {
	const doFetch = deps.fetch ?? fetch;
	const ms = deps.exaTimeoutMs ?? EXA_TIMEOUT_MS;
	const query = params.site ? `${params.query} site:${params.site}` : params.query;
	const requestSignal = timeoutSignal(signal, ms);
	let response: Response;
	try {
		response = await doFetch(EXA_MCP_URL, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: EXA_REQUEST_ID,
				method: "tools/call",
				params: { name: "web_search_exa", arguments: { query, numResults: params.count } },
			}),
			signal: requestSignal,
		});
	} catch (error) {
		throw new SearchError(describeError(error, ms));
	}
	if (!response.ok) throw new SearchError(`HTTP ${response.status}${await errorBody(response)}`);
	let reply: JsonRpcReply | undefined;
	try {
		reply = await readRpcReply(response, EXA_REQUEST_ID, requestSignal);
	} catch {
		throw bodyReadError(requestSignal, ms);
	}
	if (!reply) throw new SearchError("empty response");
	if (reply.error) throw new SearchError(truncate(reply.error.message ?? "JSON-RPC error", 200));
	const text = (reply.result?.content ?? [])
		.filter((part) => part.type === "text" && part.text)
		.map((part) => part.text)
		.join("\n");
	if (reply.result?.isError) throw new SearchError(truncate(cleanText(text) || "tool error", 200));
	let results = parseExaText(text);
	if (params.site) {
		const site = params.site.toLowerCase().replace(/^www\./, "");
		results = results.filter((result) => {
			try {
				const host = new URL(result.url).hostname.toLowerCase().replace(/^www\./, "");
				return host === site || host.endsWith(`.${site}`);
			} catch {
				return false;
			}
		});
	}
	return results.slice(0, params.count);
}

export function formatResults(details: WebSearchDetails): string {
	const backend =
		details.backend === "gateway"
			? "Search backend: Exowatt gateway (Brave)."
			: `Search backend: Exa fallback${details.fallbackReason ? ` (${details.fallbackReason})` : ""}.`;
	if (details.results.length === 0) return `No results.\n${backend}`;
	const lines = details.results.map((result, index) => {
		const head = `${index + 1}. ${result.title}\n   ${result.url}${result.date ? `\n   ${result.date}` : ""}`;
		return result.snippet ? `${head}\n   ${truncate(result.snippet, SNIPPET_CHARS)}` : head;
	});
	return `${lines.join("\n")}\n\n${backend}`;
}

function normalizeSite(site: string | undefined): string | undefined {
	const raw = site?.trim();
	if (!raw) return undefined;
	try {
		return new URL(raw.includes("://") ? raw : `https://${raw}`).hostname || undefined;
	} catch {
		return raw;
	}
}

/** The structured results carry the same snippet excerpt the text shows. */
function capSnippets(results: SearchResult[]): SearchResult[] {
	return results.map((result) => ({ ...result, snippet: truncate(result.snippet, SNIPPET_CHARS) }));
}

/** Run one search: the gateway first when a key is available, then Exa. Throws when both fail. */
export async function runWebSearch(
	params: WebSearchParams,
	target: GatewayTarget,
	signal: AbortSignal | undefined,
	deps: WebSearchDeps = {},
): Promise<WebSearchDetails> {
	const query = params.query?.trim();
	if (!query) throw new Error("search_web: `query` is empty.");
	const count = Math.min(MAX_COUNT, Math.max(1, Math.floor(params.count ?? DEFAULT_COUNT)));
	const site = normalizeSite(params.site);
	const request = { query, count, ...(site ? { site } : {}) };

	let gatewayCause: string;
	let fallbackReason: string;
	if (target.apiKey) {
		try {
			const results = await searchGateway(
				{ origin: target.origin, apiKey: target.apiKey, ...(target.headers ? { headers: target.headers } : {}) },
				request,
				signal,
				deps,
			);
			if (results.length > 0) return { backend: "gateway", results: capSnippets(results.slice(0, count)) };
			gatewayCause = "no results";
			fallbackReason = "gateway returned no results";
		} catch (error) {
			gatewayCause = error instanceof Error ? error.message : String(error);
			fallbackReason = `gateway failed: ${gatewayCause}`;
		}
	} else {
		gatewayCause = target.keyError ?? "no Exowatt gateway key configured";
		fallbackReason = gatewayCause;
	}
	if (signal?.aborted) throw new Error("search_web: aborted.");

	try {
		const results = await searchExa(request, signal, deps);
		return { backend: "exa", results: capSnippets(results), fallbackReason };
	} catch (error) {
		const exaReason = error instanceof Error ? error.message : String(error);
		throw new Error(`search_web failed. Gateway: ${gatewayCause}. Exa: ${exaReason}.`);
	}
}

export default function webSearchExtension(pi: ExtensionAPI): void {
	pi.registerTool({
		name: WEB_SEARCH_TOOL,
		label: "Web search",
		description: WEB_SEARCH_DESCRIPTION,
		promptSnippet: "Search the web for current information or to find URLs; read pages with a fetch tool",
		parameters: Params,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) throw new Error("search_web: aborted.");
			const target = await resolveGatewayTargetWithin(ctx, signal);
			const details = await runWebSearch(params, target, signal);
			return { content: [{ type: "text", text: formatResults(details) }], details };
		},
	});
}
