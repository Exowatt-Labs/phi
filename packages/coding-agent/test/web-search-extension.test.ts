import { afterEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import webSearchExtension, {
	cleanText,
	DEFAULT_GATEWAY_ORIGIN,
	EXA_MCP_URL,
	formatResults,
	normalizeGatewayOrigin,
	resolveGatewayTarget,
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

	it("resolves the exowatt key and base URL override from the model registry", async () => {
		const registry = {
			getProviderAuth: vi.fn(async (provider: string) =>
				provider === "exowatt-1m" ? { auth: { apiKey: KEY } } : undefined,
			),
			getProvider: vi.fn((provider: string) =>
				provider === "exowatt-1m" ? { baseUrl: "https://proxy.example.com/v1" } : undefined,
			),
			getAll: vi.fn(() => []),
		};
		const target = await resolveGatewayTarget({ modelRegistry: registry as never });
		expect(target).toEqual({ origin: "https://proxy.example.com", apiKey: KEY });

		registry.getProviderAuth.mockResolvedValue(undefined);
		expect(await resolveGatewayTarget({ modelRegistry: registry as never })).toEqual({
			origin: DEFAULT_GATEWAY_ORIGIN,
		});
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
		expect(tool?.description).toContain("fetch tool");
	});
});
