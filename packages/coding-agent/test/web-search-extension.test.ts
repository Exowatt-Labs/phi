import { afterEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import webSearchExtension, {
	cleanText,
	DEFAULT_GATEWAY_ORIGIN,
	decodeSseFrame,
	EXA_MCP_URL,
	formatResults,
	normalizeGatewayOrigin,
	parseExaText,
	resolveGatewayTarget,
	resolveGatewayTargetWithin,
	runWebSearch,
	WEB_SEARCH_TOOL,
} from "../src/extensions/web-search/index.ts";

const KEY = "sk-test-virtual-key-1234";
const GATEWAY = { origin: DEFAULT_GATEWAY_ORIGIN, apiKey: KEY };

type Call = { url: string; init: RequestInit; body: Record<string, unknown> };

function jsonResponse(status: number, body: unknown): Response {
	return new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

const EXA_TEXT = [
	"Title: Exa Result One",
	"URL: https://example.com/one",
	"Published: 2026-11-30",
	"Author: N/A",
	"Highlights:",
	"First &amp; foremost highlight.",
	"",
	"Title: Exa Result Two",
	"URL: https://docs.python.org/3/two",
	"Published: N/A",
	"Highlights: Second highlight",
].join("\n");

function exaResponse(text = EXA_TEXT): Response {
	const payload = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } };
	return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

/** An event stream that sends `chunks` and then stays open until the request signal aborts. */
function openSseResponse(chunks: string[], signal?: AbortSignal | null): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			signal?.addEventListener("abort", () => controller.error(signal.reason));
		},
	});
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function registryWith(overrides: Record<string, unknown> = {}) {
	return {
		getProviderAuth: vi.fn(async (_provider: string, _options?: { signal?: AbortSignal }) => undefined as unknown),
		getProvider: vi.fn((_provider: string) => undefined as unknown),
		getAll: vi.fn(() => []),
		getStoredApiKey: vi.fn(async (_provider: string, _options?: { signal?: AbortSignal }) => undefined as unknown),
		...overrides,
	};
}

function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
	const calls: Call[] = [];
	const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const request = init ?? {};
		calls.push({ url, init: request, body: JSON.parse(String(request.body ?? "{}")) as Record<string, unknown> });
		return handler(url, request);
	});
	return { fetch: fn as unknown as typeof fetch, calls };
}

const GATEWAY_OK = {
	object: "search",
	results: [
		{
			title: "Node.js <strong>22</strong> release",
			url: "https://nodejs.org/en/blog/release/v22.0.0",
			snippet:
				"Node.js <strong>22</strong> is out &amp; ready &mdash; it&#39;s &quot;fast&quot; &#x2014; yes&hellip;",
			date: "2026-04-24",
			last_updated: null,
		},
		{ title: "Second", url: "https://example.org/second", snippet: "plain", date: null, last_updated: "2026-05-01" },
	],
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("search_web", () => {
	it("returns gateway results and posts the documented request", async () => {
		const mock = mockFetch(() => jsonResponse(200, GATEWAY_OK));
		const details = await runWebSearch({ query: " node 22 ", count: 3 }, GATEWAY, undefined, { fetch: mock.fetch });

		expect(details.backend).toBe("gateway");
		expect(mock.calls).toHaveLength(1);
		expect(mock.calls[0].url).toBe(`${DEFAULT_GATEWAY_ORIGIN}/v1/search/brave-search`);
		expect((mock.calls[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
		expect(mock.calls[0].body).toEqual({ query: "node 22", max_results: 3 });
		expect(details.results[1].date).toBe("2026-05-01");
		const text = formatResults(details);
		expect(text).toContain("1. Node.js 22 release\n   https://nodejs.org/en/blog/release/v22.0.0\n   2026-04-24");
		expect(text).toContain("Search backend: Exowatt gateway (Brave).");
	});

	it("strips tags and decodes entities in snippets", async () => {
		const mock = mockFetch(() => jsonResponse(200, GATEWAY_OK));
		const details = await runWebSearch({ query: "node" }, GATEWAY, undefined, { fetch: mock.fetch });
		expect(details.results[0].title).toBe("Node.js 22 release");
		expect(details.results[0].snippet).toBe('Node.js 22 is out & ready — it\'s "fast" — yes…');
		expect(cleanText("a <b>b</b>&nbsp;&lt;c&gt; &bogus;")).toBe("a b <c> &bogus;");
		expect(cleanText("x<<b>script>alert(1)</script>y")).toBe("xscript>alert(1)y");
	});

	it("passes the site filter to the gateway as search_domain_filter", async () => {
		const mock = mockFetch(() => jsonResponse(200, GATEWAY_OK));
		await runWebSearch({ query: "asyncio", site: "https://docs.python.org/3/" }, GATEWAY, undefined, {
			fetch: mock.fetch,
		});
		expect(mock.calls[0].body).toEqual({
			query: "asyncio",
			max_results: 8,
			search_domain_filter: ["docs.python.org"],
		});
	});

	it("falls back to Exa when the gateway returns 500, and never sends the key to Exa", async () => {
		const mock = mockFetch((url) =>
			url === EXA_MCP_URL
				? exaResponse()
				: jsonResponse(500, { error: { message: "Search tool 'brave-search' not found; key sk-abc123 rejected" } }),
		);
		const details = await runWebSearch({ query: "q", count: 5 }, GATEWAY, undefined, { fetch: mock.fetch });

		expect(details.backend).toBe("exa");
		expect(details.fallbackReason).toMatch(/^gateway failed: HTTP 500/);
		expect(details.fallbackReason).not.toContain("sk-abc123");
		expect(details.results.map((result) => result.url)).toEqual([
			"https://example.com/one",
			"https://docs.python.org/3/two",
		]);
		expect(details.results[0]).toMatchObject({ date: "2026-11-30", snippet: "First & foremost highlight." });
		expect(details.results[1].date).toBeUndefined();

		const exaCall = mock.calls[1];
		expect(exaCall.url).toBe(EXA_MCP_URL);
		expect(JSON.stringify(exaCall.init.headers)).not.toContain(KEY);
		expect(exaCall.body).toMatchObject({
			method: "tools/call",
			params: { name: "web_search_exa", arguments: { query: "q", numResults: 5 } },
		});
		expect(formatResults(details)).toContain("Search backend: Exa fallback (gateway failed: HTTP 500");
	});

	it("falls back to Exa when the gateway returns no results", async () => {
		const mock = mockFetch((url) => (url === EXA_MCP_URL ? exaResponse() : jsonResponse(200, { results: [] })));
		const details = await runWebSearch({ query: "q" }, GATEWAY, undefined, { fetch: mock.fetch });
		expect(details).toMatchObject({ backend: "exa", fallbackReason: "gateway returned no results" });
	});

	it("goes straight to Exa without a gateway key and applies the site filter there", async () => {
		const mock = mockFetch(() => exaResponse());
		const details = await runWebSearch(
			{ query: "asyncio", site: "docs.python.org" },
			{ origin: DEFAULT_GATEWAY_ORIGIN },
			undefined,
			{ fetch: mock.fetch },
		);
		expect(mock.calls.map((call) => call.url)).toEqual([EXA_MCP_URL]);
		expect(details).toMatchObject({ backend: "exa", fallbackReason: "no Exowatt gateway key configured" });
		expect((mock.calls[0].body.params as { arguments: { query: string } }).arguments.query).toBe(
			"asyncio site:docs.python.org",
		);
		expect(details.results.map((result) => result.url)).toEqual(["https://docs.python.org/3/two"]);
	});

	it("sends configured provider headers to the gateway only, honouring override and deletion", async () => {
		const mock = mockFetch((url) => (url === EXA_MCP_URL ? exaResponse() : jsonResponse(500, "down")));
		await runWebSearch(
			{ query: "q" },
			{ ...GATEWAY, headers: { "X-Access": "secret-header", "Content-Type": null, "x-team": "sw" } },
			undefined,
			{ fetch: mock.fetch },
		);
		const gatewayHeaders = mock.calls[0].init.headers as Record<string, string>;
		expect(gatewayHeaders).toEqual({ authorization: `Bearer ${KEY}`, "X-Access": "secret-header", "x-team": "sw" });
		const exaHeaders = JSON.stringify(mock.calls[1].init.headers);
		expect(exaHeaders).not.toContain("secret-header");
		expect(exaHeaders).not.toContain("x-team");
		expect(exaHeaders).not.toContain(KEY);
	});

	it("reads the Exa reply from a stream that stays open, skipping notifications", async () => {
		const reply = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: EXA_TEXT }] } };
		const json = JSON.stringify(reply);
		// Split between JSON tokens: data lines rejoin with a newline, which is whitespace there.
		const half = json.indexOf('"result"');
		let streamSignal: AbortSignal | null | undefined;
		const mock = mockFetch((_url, init) => {
			streamSignal = init.signal;
			return openSseResponse(
				[
					'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n',
					'data: {"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"Title: Wrong\\nURL: https://wrong.example"}]}}\r\n\r\n',
					`event: message\ndata: ${json.slice(0, half)}`,
					`\ndata: ${json.slice(half)}\n\n`,
				],
				init.signal,
			);
		});
		const started = Date.now();
		const details = await runWebSearch({ query: "q" }, { origin: DEFAULT_GATEWAY_ORIGIN }, undefined, {
			fetch: mock.fetch,
			exaTimeoutMs: 5_000,
		});
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(details.results.map((result) => result.url)).toEqual([
			"https://example.com/one",
			"https://docs.python.org/3/two",
		]);
		expect(streamSignal?.aborted).toBe(false);
	});

	it("finds a CRLF frame terminator split across reads", async () => {
		const reply = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: EXA_TEXT }] } };
		const mock = mockFetch((_url, init) =>
			openSseResponse([`event: message\r\ndata: ${JSON.stringify(reply)}\r\n\r`, "\n"], init.signal),
		);
		const details = await runWebSearch({ query: "q" }, { origin: DEFAULT_GATEWAY_ORIGIN }, undefined, {
			fetch: mock.fetch,
			exaTimeoutMs: 1_000,
		});
		expect(details.results).toHaveLength(2);
	});

	it("does not follow a gateway redirect, and falls back to Exa", async () => {
		const mock = mockFetch((url) =>
			url === EXA_MCP_URL
				? exaResponse()
				: new Response(null, { status: 302, headers: { location: "https://sign-in.example.com/" } }),
		);
		const details = await runWebSearch(
			{ query: "q" },
			{ ...GATEWAY, headers: { "X-Access": "proxy-secret" } },
			undefined,
			{ fetch: mock.fetch },
		);
		expect(mock.calls[0].init.redirect).toBe("manual");
		expect(mock.calls.map((call) => call.url)).toEqual([
			`${DEFAULT_GATEWAY_ORIGIN}/v1/search/brave-search`,
			EXA_MCP_URL,
		]);
		expect(details).toMatchObject({
			backend: "exa",
			fallbackReason: "gateway failed: redirected (HTTP 302), not followed",
		});
	});

	it("reports gateway errors as status plus scrubbed LiteLLM diagnostics, never the raw body", async () => {
		const headers = { "X-Access": "proxy-token-value", authorization: "Bearer other-bearer-credential" };
		const echo = jsonResponse(401, {
			error: {
				message: "Rejected proxy-token-value / Bearer other-bearer-credential",
				type: "auth_error",
				code: "401",
			},
		});
		let mock = mockFetch((url) => (url === EXA_MCP_URL ? exaResponse() : echo));
		let details = await runWebSearch({ query: "q" }, { ...GATEWAY, headers }, undefined, { fetch: mock.fetch });
		expect(details.fallbackReason).toBe(
			"gateway failed: HTTP 401: auth_error: 401: Rejected [redacted] / [redacted]",
		);

		mock = mockFetch((url) =>
			url === EXA_MCP_URL ? exaResponse() : new Response("<html>token proxy-token-value</html>", { status: 502 }),
		);
		details = await runWebSearch({ query: "q" }, { ...GATEWAY, headers }, undefined, { fetch: mock.fetch });
		expect(details.fallbackReason).toBe("gateway failed: HTTP 502");
	});

	it("splits Exa text only at a full Title + URL header", () => {
		const results = parseExaText(
			[
				"Title: Real",
				"URL: https://example.com/real",
				"Text: Example metadata:",
				"Title: quoted inside the page",
				"Author: someone",
				"",
				"Title: Next",
				"URL: https://example.com/next",
				"Highlights: Second",
			].join("\n"),
		);
		expect(results.map((result) => result.url)).toEqual(["https://example.com/real", "https://example.com/next"]);
		expect(results[0].snippet).toBe("Example metadata: Title: quoted inside the page Author: someone");
	});

	it("joins multiline data fields", () => {
		expect(decodeSseFrame('event: message\ndata: {"a":\ndata: 1}')).toEqual({ a: 1 });
		expect(decodeSseFrame("event: ping")).toBeUndefined();
	});

	it("reports a body stall as a timeout, not an unreadable response", async () => {
		const mock = mockFetch((url, init) =>
			url === EXA_MCP_URL
				? openSseResponse([], init.signal)
				: new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(new TextEncoder().encode('{"results":'));
							},
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
		);
		const error = await runWebSearch({ query: "q" }, GATEWAY, undefined, {
			fetch: mock.fetch,
			gatewayTimeoutMs: 20,
			exaTimeoutMs: 20,
		}).catch((caught: Error) => caught);
		expect((error as Error).message).toBe(
			"search_web failed. Gateway: timed out after 0.02s. Exa: timed out after 0.02s.",
		);
	});

	it("caps snippets in details the same as the displayed text", async () => {
		const long = "word ".repeat(300);
		const mock = mockFetch(() =>
			jsonResponse(200, { results: [{ title: "Long", url: "https://example.com/long", snippet: long }] }),
		);
		const details = await runWebSearch({ query: "q" }, GATEWAY, undefined, { fetch: mock.fetch });
		expect(details.results[0].snippet.length).toBeLessThanOrEqual(400);
		expect(details.results[0].snippet.endsWith("…")).toBe(true);
		expect(formatResults(details)).toContain(details.results[0].snippet);
	});

	it("names both causes when the gateway and Exa both fail", async () => {
		const mock = mockFetch((url) =>
			url === EXA_MCP_URL ? new Response("busy", { status: 503 }) : jsonResponse(401, `bad key ${KEY}`),
		);
		const error = await runWebSearch({ query: "q" }, GATEWAY, undefined, { fetch: mock.fetch }).catch(
			(caught: Error) => caught,
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toMatch(/Gateway: HTTP 401/);
		expect(message).toMatch(/Exa: HTTP 503: busy/);
		expect(message).not.toContain(KEY);
	});

	it("reports a gateway timeout and still falls back", async () => {
		const mock = mockFetch((url, init) =>
			url === EXA_MCP_URL
				? exaResponse()
				: new Promise<Response>((_resolve, reject) => {
						init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
					}),
		);
		const details = await runWebSearch({ query: "q" }, GATEWAY, undefined, {
			fetch: mock.fetch,
			gatewayTimeoutMs: 20,
		});
		expect(details).toMatchObject({ backend: "exa", fallbackReason: "gateway failed: timed out after 0.02s" });
	});

	it("stops without trying Exa when the caller aborts", async () => {
		const controller = new AbortController();
		const mock = mockFetch((_url, init) => {
			controller.abort();
			return Promise.reject(init.signal?.reason);
		});
		await expect(runWebSearch({ query: "q" }, GATEWAY, controller.signal, { fetch: mock.fetch })).rejects.toThrow(
			"aborted",
		);
		expect(mock.calls).toHaveLength(1);
	});

	it("normalizes gateway base URLs", () => {
		expect(normalizeGatewayOrigin(undefined)).toBe(DEFAULT_GATEWAY_ORIGIN);
		expect(normalizeGatewayOrigin("https://llm.dev.exowatt.com/v1/")).toBe("https://llm.dev.exowatt.com");
		expect(normalizeGatewayOrigin("https://proxy.example.com/litellm")).toBe("https://proxy.example.com/litellm");
		expect(normalizeGatewayOrigin("not a url")).toBe(DEFAULT_GATEWAY_ORIGIN);
	});

	it("resolves the exowatt key, headers and base URL override from the model registry", async () => {
		const registry = registryWith({
			getProviderAuth: vi.fn(async (provider: string) =>
				provider === "exowatt-1m" ? { auth: { apiKey: KEY, headers: { "X-Access": "a" } } } : undefined,
			),
			getProvider: vi.fn((provider: string) =>
				provider === "exowatt-1m" ? { baseUrl: "https://proxy.example.com/v1" } : undefined,
			),
		});
		const target = await resolveGatewayTarget({ modelRegistry: registry as never });
		expect(target).toEqual({ origin: "https://proxy.example.com", apiKey: KEY, headers: { "X-Access": "a" } });

		registry.getProviderAuth.mockResolvedValue(undefined);
		expect(await resolveGatewayTarget({ modelRegistry: registry as never })).toEqual({
			origin: DEFAULT_GATEWAY_ORIGIN,
		});
		// exowatt-1m is registered, so its stored key was already considered by getProviderAuth.
		expect(registry.getStoredApiKey.mock.calls.map((call) => call[0])).toEqual(["exowatt"]);
	});

	it("falls back to the saved key when no gateway provider is registered", async () => {
		const registry = registryWith({
			getStoredApiKey: vi.fn(async (provider: string) => (provider === "exowatt" ? KEY : undefined)),
		});
		expect(await resolveGatewayTarget({ modelRegistry: registry as never })).toEqual({
			origin: DEFAULT_GATEWAY_ORIGIN,
			apiKey: KEY,
		});
	});

	it("does not resolve credentials once the caller has aborted", async () => {
		const registry = registryWith();
		const controller = new AbortController();
		controller.abort();
		await expect(resolveGatewayTargetWithin({ modelRegistry: registry as never }, controller.signal)).rejects.toThrow(
			"aborted",
		);
		expect(registry.getProviderAuth).not.toHaveBeenCalled();
	});

	it("bounds a slow key lookup: cancel wins, and a timeout falls back to Exa", async () => {
		const hang = () => new Promise<never>(() => {});
		const registry = registryWith({ getProviderAuth: vi.fn(hang) });
		const controller = new AbortController();
		const pending = resolveGatewayTargetWithin({ modelRegistry: registry as never }, controller.signal, 5_000);
		setTimeout(() => controller.abort(), 10);
		await expect(pending).rejects.toThrow("aborted");
		expect(registry.getProviderAuth.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);

		const target = await resolveGatewayTargetWithin({ modelRegistry: registry as never }, undefined, 20);
		expect(target).toEqual({ origin: DEFAULT_GATEWAY_ORIGIN, keyError: "gateway key lookup timed out after 0.02s" });
		const mock = mockFetch(() => exaResponse());
		const details = await runWebSearch({ query: "q" }, target, undefined, { fetch: mock.fetch });
		expect(details.fallbackReason).toBe("gateway key lookup timed out after 0.02s");
	});

	it("keeps a sanitized lookup failure as the fallback reason, still trying the next provider", async () => {
		const registry = registryWith({
			getProviderAuth: vi.fn(async (provider: string) => {
				if (provider === "exowatt") throw new Error("header X-Access references $PROXY_TOKEN, which is not set");
				return undefined;
			}),
		});
		const target = await resolveGatewayTarget({ modelRegistry: registry as never });
		expect(registry.getProviderAuth.mock.calls.map((call) => call[0])).toEqual(["exowatt", "exowatt-1m"]);
		expect(target).toEqual({
			origin: DEFAULT_GATEWAY_ORIGIN,
			keyError: "gateway key lookup for exowatt failed: header X-Access references $PROXY_TOKEN, which is not set",
		});
		const mock = mockFetch(() => exaResponse());
		const details = await runWebSearch({ query: "q" }, target, undefined, { fetch: mock.fetch });
		expect(details.fallbackReason).toBe(target.keyError);

		registry.getProviderAuth.mockRejectedValue(new Error(`command printed ${KEY} and tok3nABCDEFGHIJKLMNOPQRS`));
		const leaky = await resolveGatewayTarget({ modelRegistry: registry as never });
		expect(leaky.keyError).toBe("gateway key lookup for exowatt failed: command printed [redacted] and [redacted]");
	});

	it("registers the search_web tool", async () => {
		const extension = await loadExtensionFromFactory(
			webSearchExtension,
			process.cwd(),
			createEventBus(),
			createExtensionRuntime(),
			"builtin:web-search",
		);
		const tool = extension.tools.get(WEB_SEARCH_TOOL)?.definition;
		expect(tool?.name).toBe("search_web");
		expect(tool?.description).toContain("fetch tool");
	});
});
