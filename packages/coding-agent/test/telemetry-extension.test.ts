import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StaticAttribution } from "../src/core/attribution.ts";
import { DefaultResourceLoader, isLegacyPhiOtelExtensionPath } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createRedactor, parseOtelConfig, resourceAttributes } from "../src/extensions/telemetry/config.ts";
import { registerEventMapping } from "../src/extensions/telemetry/mapping.ts";
import { createOtlpSink } from "../src/extensions/telemetry/otlp.ts";
import { priceTokens } from "../src/extensions/telemetry/pricing.ts";

interface Captured {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

function captureFetch(): { calls: Captured[]; fetchImpl: typeof fetch } {
	const calls: Captured[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({
			url: String(input),
			headers: init?.headers as Record<string, string>,
			body: JSON.parse(String(init?.body)),
		});
		return new Response("{}", { status: 200 });
	}) as typeof fetch;
	return { calls, fetchImpl };
}

type Kv = { key: string; value: Record<string, unknown> };
const kvs = (list: Kv[]) => Object.fromEntries(list.map((kv) => [kv.key, Object.values(kv.value)[0]]));

const attribution: StaticAttribution = {
	repo: "Exowatt-Labs/phi",
	branch: "main",
	project: "proj-1",
	p3Thread: "thread-9",
	agent: "subagent",
	subagentName: "verifier",
	client: "p3",
	host: "devbox",
	user: "tchild@exowatt.com",
	phiVersion: "1.4.0-exo.28",
};

describe("parseOtelConfig", () => {
	it("is on by default, inert without an endpoint, and captures no content by default", () => {
		const config = parseOtelConfig({});
		expect(config).toMatchObject({ enabled: true, endpoint: undefined, logPrompts: false, logToolContent: false });
		expect(config.logToolDetails).toBe(false);
	});
	it("PHI_OTEL=0 opts out; content needs exactly 1", () => {
		expect(parseOtelConfig({ PHI_OTEL: "0" }).enabled).toBe(false);
		expect(parseOtelConfig({ PHI_OTEL_LOG_PROMPTS: "true" }).logPrompts).toBe(false);
		expect(parseOtelConfig({ PHI_OTEL_LOG_PROMPTS: "1" }).logPrompts).toBe(true);
		expect(parseOtelConfig({ OTEL_EXPORTER_OTLP_HEADERS: "a=b, c = d,bad" }).headers).toEqual({ a: "b", c: "d" });
	});
});

describe("resourceAttributes", () => {
	it("carries canonical identity, the real surface, and repo/project/thread/agent labels", () => {
		const attrs = resourceAttributes(attribution, {
			serviceName: "phi",
			instanceId: "i-1",
			env: { FEADS_BOARD: "phi" },
		});
		expect(attrs).toMatchObject({
			"service.instance.id": "i-1",
			"enduser.id": "tchild@exowatt.com",
			"user.name": "tchild@exowatt.com",
			"user.email": "tchild@exowatt.com",
			"phi.surface": "p3",
			"phi.client": "p3",
			"phi.repo": "Exowatt-Labs/phi",
			"phi.project.id": "proj-1",
			"phi.p3.thread_id": "thread-9",
			"phi.agent": "subagent",
			"phi.subagent.name": "verifier",
			"phi.telemetry.source": "builtin",
			"feads.board": "phi",
		});
	});

	it("sets user.email only for a bare email address", () => {
		for (const user of ["tchild", "@tchild", "Tim Child <tchild@exowatt.com>"]) {
			const attrs = resourceAttributes({ ...attribution, user }, { serviceName: "phi", instanceId: "i-1", env: {} });
			expect(attrs["user.name"]).toBe(user);
			// Flat dotted key: toHaveProperty would treat "user.email" as a nested path.
			expect(Object.hasOwn(attrs, "user.email")).toBe(false);
		}
	});
});

describe("OTLP sink", () => {
	it("posts OTLP JSON for traces, delta metrics, and logs to /v1/{signal} with the configured headers", async () => {
		const { calls, fetchImpl } = captureFetch();
		const sink = createOtlpSink({
			endpoint: "http://collector:4318/",
			headers: { "CF-Access-Client-Id": "id" },
			resource: { "service.name": "phi", "phi.repo": "Exowatt-Labs/phi" },
			scopeName: "phi-otel",
			scopeVersion: "t",
			metricIntervalMs: 60_000,
			fetchImpl,
		});
		const span = sink.startSpan("phi.agent", { "phi.session.id": "s1" });
		const child = sink.startSpan("phi.agent.turn", { "phi.turn.index": 0 }, { parent: span });
		child.recordError({ name: "E", message: "m" });
		child.end();
		span.end();
		sink.counter("phi.ai.cost_usd", 0.5, { model: "terra" });
		sink.counter("phi.ai.cost_usd", 0.25, { model: "terra" });
		sink.counter("phi.ai.cost_usd", 1, { model: "luna" });
		sink.histogram("phi.agent.turn.duration_ms", 120, { model: "terra" });
		sink.log("hello", { "phi.event": "x" }, "warn", span);
		await sink.shutdown();

		expect(calls.map((call) => call.url).sort()).toEqual([
			"http://collector:4318/v1/logs",
			"http://collector:4318/v1/metrics",
			"http://collector:4318/v1/traces",
		]);
		for (const call of calls) {
			expect(call.headers["content-type"]).toBe("application/json");
			expect(call.headers["CF-Access-Client-Id"]).toBe("id");
		}
		const traces = calls.find((call) => call.url.endsWith("traces"))?.body as {
			resourceSpans: Array<{
				resource: { attributes: Kv[] };
				scopeSpans: Array<{ spans: Array<Record<string, unknown>> }>;
			}>;
		};
		expect(kvs(traces.resourceSpans[0].resource.attributes)["phi.repo"]).toBe("Exowatt-Labs/phi");
		const [turn, agent] = traces.resourceSpans[0].scopeSpans[0].spans;
		expect(turn.parentSpanId).toBe(agent.spanId);
		expect(turn.traceId).toBe(agent.traceId);
		expect(turn.status).toEqual({ code: 2, message: "m" });

		const metrics = calls.find((call) => call.url.endsWith("metrics"))?.body as {
			resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Array<Record<string, any>> }> }>;
		};
		const byName = Object.fromEntries(metrics.resourceMetrics[0].scopeMetrics[0].metrics.map((m) => [m.name, m]));
		const cost = byName["phi.ai.cost_usd"].sum;
		expect(cost.aggregationTemporality).toBe(1);
		expect(cost.isMonotonic).toBe(true);
		expect(
			Object.fromEntries(
				cost.dataPoints.map((p: { attributes: Kv[]; asDouble: number }) => [kvs(p.attributes).model, p.asDouble]),
			),
		).toEqual({ terra: 0.75, luna: 1 });
		expect(byName["phi.agent.turn.duration_ms"].histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 120 });

		const logs = calls.find((call) => call.url.endsWith("logs"))?.body as {
			resourceLogs: Array<{ scopeLogs: Array<{ logRecords: Array<Record<string, unknown>> }> }>;
		};
		const record = logs.resourceLogs[0].scopeLogs[0].logRecords[0];
		expect(record).toMatchObject({ severityText: "WARN", body: { stringValue: "hello" }, spanId: agent.spanId });
	});

	it("never throws when the collector is unreachable, and emits nothing after shutdown", async () => {
		let posts = 0;
		const sink = createOtlpSink({
			endpoint: "http://127.0.0.1:1",
			headers: {},
			resource: {},
			scopeName: "s",
			scopeVersion: "v",
			metricIntervalMs: 60_000,
			fetchImpl: (async () => {
				posts++;
				throw new Error("ECONNREFUSED");
			}) as typeof fetch,
		});
		sink.counter("c", 1);
		await expect(sink.shutdown()).resolves.toBeUndefined();
		expect(posts).toBe(1);
		sink.counter("c", 1);
		sink.startSpan("x", {}).end();
		await sink.flush();
		expect(posts).toBe(1);
	});
});

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => void;

function fakePi(): { handlers: Map<string, Handler[]>; emit: (name: string, event: Record<string, unknown>) => void } {
	const handlers = new Map<string, Handler[]>();
	const ctx = {
		sessionManager: { getSessionId: () => "session-1" },
		model: { provider: "exowatt", id: "terra", baseUrl: "https://api.example.com" },
		modelRegistry: { getApiKeyForProvider: async () => undefined },
		thinkingLevel: "low",
	};
	return {
		handlers,
		emit: (name, event) => {
			for (const handler of handlers.get(name) ?? []) handler({ type: name, ...event }, ctx);
		},
	};
}

describe("event mapping content policy", () => {
	const SENTINEL = "SENTINEL_PROMPT_7731";

	async function run(env: Record<string, string>): Promise<string> {
		const { calls, fetchImpl } = captureFetch();
		const sink = createOtlpSink({
			endpoint: "http://c",
			headers: {},
			resource: {},
			scopeName: "s",
			scopeVersion: "v",
			metricIntervalMs: 60_000,
			fetchImpl,
		});
		const pi = fakePi();
		const api = {
			on: (name: string, handler: Handler) => pi.handlers.set(name, [...(pi.handlers.get(name) ?? []), handler]),
		};
		registerEventMapping({ pi: api as never, sink, redactor: createRedactor(parseOtelConfig(env)) });
		pi.emit("session_start", {});
		pi.emit("before_agent_start", { messageType: "user", prompt: `say ${SENTINEL}` });
		pi.emit("agent_start", {});
		pi.emit("turn_start", { turnIndex: 0, timestamp: Date.now() });
		pi.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: `echo ${SENTINEL}` } });
		pi.emit("tool_execution_end", {
			toolCallId: "t1",
			toolName: "bash",
			isError: false,
			result: { content: [{ type: "text", text: SENTINEL }] },
		});
		pi.emit("message_end", { message: { usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.01 } } } });
		pi.emit("turn_end", { turnIndex: 0, message: { usage: { input: 10, output: 5 } } });
		pi.emit("agent_end", { messages: [{ stopReason: "stop" }] });
		await sink.shutdown();
		return JSON.stringify(calls.map((call) => call.body));
	}

	it("exports no prompt, tool args, or tool output by default, but keeps session attribution", async () => {
		const payload = await run({});
		expect(payload).not.toContain(SENTINEL);
		expect(payload).toContain("phi.session.id");
		expect(payload).toContain("phi.root_session.id");
		expect(payload).toContain("phi.ai.cost_usd");
	});

	it("exports each content stream only when opted in", async () => {
		const payload = await run({
			PHI_OTEL_LOG_PROMPTS: "1",
			PHI_OTEL_LOG_TOOL_CONTENT: "1",
			PHI_OTEL_LOG_TOOL_DETAILS: "1",
		});
		expect(payload).toContain(`say ${SENTINEL}`);
		expect(payload).toContain(`echo ${SENTINEL}`);
		expect(payload).toContain(`"stringValue":"${SENTINEL}"`);
	});
});

describe("double-load guard", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = join(tmpdir(), `otel-guard-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("recognises the local and hub copies of phi-otel and nothing else", () => {
		const agentDir = join(tempDir, "agent");
		expect(isLegacyPhiOtelExtensionPath(join(agentDir, "extensions", "phi-otel"))).toBe(true);
		expect(isLegacyPhiOtelExtensionPath(join(agentDir, "extensions", "phi-otel", "phi-otel.bundle.mjs"))).toBe(true);
		expect(
			isLegacyPhiOtelExtensionPath(
				join(agentDir, "hub", "bundles", "exowatt", "phi-otel", "v1", "extensions", "x.mjs"),
			),
		).toBe(true);
		expect(
			isLegacyPhiOtelExtensionPath(
				join(agentDir, "hub", "bundles", "tchild", "phi-otel", "v3", "extensions", "otel", "index.ts"),
			),
		).toBe(true);
		expect(isLegacyPhiOtelExtensionPath(join(tempDir, "project", ".pi", "extensions", "phi-otel", "index.ts"))).toBe(
			true,
		);
		expect(isLegacyPhiOtelExtensionPath(join(agentDir, "extensions", "phi-otel-dashboards", "index.ts"))).toBe(false);
		expect(isLegacyPhiOtelExtensionPath(join(tempDir, "src", "phi-otel", "index.ts"))).toBe(false);
		expect(isLegacyPhiOtelExtensionPath("<inline:telemetry>")).toBe(false);
	});

	it("does not load an installed phi-otel next to the built-in", async () => {
		const agentDir = join(tempDir, "agent");
		const cwd = join(tempDir, "project");
		const legacyDir = join(agentDir, "extensions", "phi-otel");
		const otherDir = join(agentDir, "extensions", "other");
		mkdirSync(legacyDir, { recursive: true });
		mkdirSync(otherDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		writeFileSync(
			join(legacyDir, "package.json"),
			JSON.stringify({ name: "phi-otel", pi: { extensions: ["phi-otel.bundle.mjs"] } }),
		);
		writeFileSync(join(legacyDir, "phi-otel.bundle.mjs"), "export default () => { throw new Error('loaded'); };\n");
		writeFileSync(join(otherDir, "index.ts"), "export default () => {};\n");

		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory({}),
			extensionFactories: [{ name: "telemetry", factory: () => {}, hidden: true }],
		});
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		expect(errors).toEqual([]);
		const paths = extensions.map((extension) => extension.path);
		expect(paths).toContain("<inline:telemetry>");
		expect(paths.some((path) => path.includes("other"))).toBe(true);
		expect(paths.some((path) => path.includes("phi-otel"))).toBe(false);
	});
});

describe("event mapping cost and model attribution", () => {
	type Ctx = Record<string, unknown>;
	async function costPoints(
		ctxOverrides: Ctx,
		events: Array<[string, Record<string, unknown>]>,
	): Promise<Array<{ value: number; attrs: Record<string, unknown> }>> {
		const { calls, fetchImpl } = captureFetch();
		const sink = createOtlpSink({
			endpoint: "http://c",
			headers: {},
			resource: {},
			scopeName: "s",
			scopeVersion: "v",
			metricIntervalMs: 60_000,
			fetchImpl,
		});
		const handlers = new Map<string, Handler[]>();
		const ctx: Ctx = {
			sessionManager: { getSessionId: () => "session-1" },
			modelRegistry: { getApiKeyForProvider: async () => undefined, find: () => undefined },
			cwd: process.cwd(),
			...ctxOverrides,
		};
		registerEventMapping({
			pi: { on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]) } as never,
			sink,
			redactor: createRedactor(parseOtelConfig({})),
		});
		for (const [name, event] of events) for (const h of handlers.get(name) ?? []) h({ type: name, ...event }, ctx);
		await sink.shutdown();
		const metrics = calls
			.filter((call) => call.url.endsWith("metrics"))
			.flatMap(
				(call) =>
					(
						call.body as {
							resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Array<Record<string, any>> }> }>;
						}
					).resourceMetrics[0].scopeMetrics[0].metrics,
			);
		return metrics
			.filter((metric) => metric.name === "phi.ai.cost_usd")
			.flatMap((metric) =>
				metric.sum.dataPoints.map((p: { asDouble: number; attributes: Kv[] }) => ({
					value: p.asDouble,
					attrs: kvs(p.attributes),
				})),
			);
	}

	it("prefers phi's catalogue cost (tiers, one-hour writes) over gateway base rates", async () => {
		const points = await costPoints(
			{ model: { provider: "exowatt", id: "terra", baseUrl: "https://api.example.com" } },
			[
				[
					"message_end",
					{
						message: {
							provider: "exowatt",
							model: "terra",
							usage: { input: 10, output: 5, cost: { total: 0.25 } },
						},
					},
				],
			],
		);
		expect(points).toEqual([{ value: 0.25, attrs: expect.objectContaining({ "phi.cost.source": "phi_catalogue" }) }]);
	});

	it("labels a virtual selection's usage with the physical model that answered", async () => {
		const points = await costPoints({ model: { provider: "exowatt", id: "auto", baseUrl: "" } }, [
			[
				"message_end",
				{ message: { provider: "exowatt", model: "luna", usage: { input: 1, output: 1, cost: { total: 0.01 } } } },
			],
		]);
		expect(points[0].attrs).toMatchObject({
			"gen_ai.request.model": "luna",
			"phi.selected_model": "exowatt/auto",
		});
	});

	it("prices one-hour cache writes at 2x base input in the gateway fallback", async () => {
		const rates = { input: 1, output: 0, cacheRead: 0, cacheWrite: 1.25 };
		expect(priceTokens(rates, { cacheWrite: 10, cacheWrite1h: 4 })).toBeCloseTo(6 * 1.25 + 4 * 2);
	});
});

describe("gateway fallback pricing", () => {
	it("prices usage that arrives before the gateway rate table has loaded", async () => {
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request) => {
			if (String(input).endsWith("/model/info")) {
				await gate;
				return new Response(
					JSON.stringify({
						data: [{ model_name: "terra", model_info: { input_cost_per_token: 1, output_cost_per_token: 2 } }],
					}),
				);
			}
			return new Response("{}");
		}) as typeof fetch;
		try {
			const { calls, fetchImpl } = captureFetch();
			const sink = createOtlpSink({
				endpoint: "http://c",
				headers: {},
				resource: {},
				scopeName: "s",
				scopeVersion: "v",
				metricIntervalMs: 60_000,
				fetchImpl,
			});
			const handlers = new Map<string, Handler[]>();
			const model = { provider: "exowatt", id: "terra", baseUrl: "https://llm.dev.exowatt.com" };
			const ctx = {
				sessionManager: { getSessionId: () => "s" },
				modelRegistry: { getApiKeyForProvider: async () => "k", find: () => model },
				model,
				cwd: process.cwd(),
			};
			registerEventMapping({
				pi: { on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]) } as never,
				sink,
				redactor: createRedactor(parseOtelConfig({})),
			});
			for (const h of handlers.get("message_end") ?? [])
				h(
					{
						type: "message_end",
						message: { provider: "exowatt", model: "terra", usage: { input: 3, output: 1, cost: { total: 0 } } },
					},
					ctx,
				);
			release?.();
			await new Promise((resolve) => setTimeout(resolve, 20));
			await sink.shutdown();
			const payload = JSON.stringify(calls.map((call) => call.body));
			expect(payload).toContain("gateway_rates");
			expect(payload).toContain('"asDouble":5');
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("skill usage telemetry", () => {
	async function metricPoints(
		events: Array<[string, Record<string, unknown>]>,
	): Promise<Array<{ name: string; value: number; attrs: Record<string, unknown> }>> {
		const { calls, fetchImpl } = captureFetch();
		const sink = createOtlpSink({
			endpoint: "http://c",
			headers: {},
			resource: {},
			scopeName: "s",
			scopeVersion: "v",
			metricIntervalMs: 60_000,
			fetchImpl,
		});
		const handlers = new Map<string, Handler[]>();
		const ctx = {
			sessionManager: { getSessionId: () => "session-1" },
			modelRegistry: { getApiKeyForProvider: async () => undefined, find: () => undefined },
			model: { provider: "exowatt", id: "opus", baseUrl: "" },
			cwd: process.cwd(),
		};
		registerEventMapping({
			pi: { on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]) } as never,
			sink,
			redactor: createRedactor(parseOtelConfig({})),
		});
		for (const [name, event] of events) for (const h of handlers.get(name) ?? []) h({ type: name, ...event }, ctx);
		await sink.shutdown();
		return calls
			.filter((call) => call.url.endsWith("metrics"))
			.flatMap(
				(call) =>
					(
						call.body as {
							resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Array<Record<string, any>> }> }>;
						}
					).resourceMetrics[0].scopeMetrics[0].metrics,
			)
			.filter((metric) => String(metric.name).startsWith("phi.skill."))
			.flatMap((metric) =>
				metric.sum.dataPoints.map((p: { asDouble?: number; asInt?: string; attributes: Kv[] }) => ({
					name: metric.name as string,
					value: p.asDouble ?? Number(p.asInt),
					attrs: kvs(p.attributes),
				})),
			);
	}

	const usage = (cost: number) => ({
		message: { role: "assistant", usage: { input: 1, output: 1, cost: { total: cost } } },
	});
	const hubSkill = "/home/u/.pi/agent/hub/bundles/exowatt/feads-workflow/v14/skills/feads-tasks/SKILL.md";
	const renamed = join(homedir(), ".pi/agent/skills/name-mismatch/SKILL.md");
	const catalogue = {
		systemPromptOptions: {
			skills: [
				{ name: "feads-tasks", filePath: hubSkill },
				{ name: "different-name", filePath: renamed },
			],
		},
	};
	const userSkill = (name: string, location: string) => ({
		message: {
			role: "user",
			content: [{ type: "text", text: `<skill name="${name}" location="${location}">\nbody\n</skill>\n\ndo it` }],
		},
	});
	const read = (id: string, path: string, isError = false): Array<[string, Record<string, unknown>]> => [
		["tool_execution_start", { toolCallId: id, toolName: "read", args: { path } }],
		["tool_execution_end", { toolCallId: id, toolName: "read", isError }],
	];

	it("counts delivered user skills and successful reads once per run, with cost and tool errors since they loaded", async () => {
		const points = await metricPoints([
			["before_agent_start", { messageType: "user", prompt: "x", ...catalogue }],
			["agent_start", {}],
			["message_end", userSkill("feads-tasks", hubSkill)],
			["message_end", usage(0.5)],
			...read("r1", hubSkill),
			...read("r2", renamed),
			...read("r2b", "~/.pi/agent/skills/name-mismatch/SKILL.md"),
			...read("r3", renamed),
			...read("r4", "src/README.md"),
			["message_end", usage(0.25)],
			["tool_execution_start", { toolCallId: "b1", toolName: "bash", args: { command: "false" } }],
			["tool_execution_end", { toolCallId: "b1", toolName: "bash", isError: true }],
			["agent_end", { messages: [{ stopReason: "stop" }] }],
		]);

		const invocations = points.filter((p) => p.name === "phi.skill.invocations");
		expect(invocations.map((p) => [p.attrs["phi.skill.name"], p.attrs["phi.skill.trigger"], p.value]).sort()).toEqual(
			[
				["different-name", "model", 1],
				["feads-tasks", "user", 1],
			],
		);
		expect(invocations.find((p) => p.attrs["phi.skill.name"] === "feads-tasks")?.attrs).toMatchObject({
			"phi.skill.bundle": "exowatt/feads-workflow",
			"phi.skill.version": "14",
			"phi.session.id": "session-1",
		});
		const cost = (name: string) =>
			points.find((p) => p.name === "phi.skill.cost_usd" && p.attrs["phi.skill.name"] === name)?.value;
		expect(cost("feads-tasks")).toBeCloseTo(0.75);
		expect(cost("different-name")).toBeCloseTo(0.25);
		const errors = points.filter((p) => p.name === "phi.skill.tool_errors");
		expect(errors.map((p) => [p.attrs["phi.skill.name"], p.value]).sort()).toEqual([
			["different-name", 1],
			["feads-tasks", 1],
		]);
		expect(JSON.stringify(points)).not.toContain("/home/u");
		expect(JSON.stringify(points)).not.toContain(homedir());
	});

	it("does not count an unexpanded /skill:typo or a failed read", async () => {
		const points = await metricPoints([
			["before_agent_start", { messageType: "user", prompt: "x", ...catalogue }],
			["agent_start", {}],
			["message_end", { message: { role: "user", content: [{ type: "text", text: "/skill:typo go" }] } }],
			...read("r1", hubSkill, true),
			["message_end", usage(0.5)],
			["agent_end", { messages: [{ stopReason: "stop" }] }],
		]);
		expect(points).toEqual([]);
	});
});
