import { getAttributionContext, isExowattGatewayUrl } from "../../core/attribution.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { buildGatewayAttributes, buildModelAttributes, buildUsageAttributes } from "./attributes.ts";
import { countsFromUsageAttrs, createPricingTable, type PricingTable, priceTokens } from "./pricing.ts";
import type { Attributes, Redactor, SpanHandle, TelemetrySink } from "./types.ts";

const MAX_ARG_CHARS = 8192;
/** Log bodies are the one unbounded payload; cap them so a huge file read cannot produce a multi-megabyte OTLP request. */
const MAX_LOG_CHARS = 32768;

/** Best-effort text from a tool result's content array. */
function extractText(result: unknown): string | undefined {
	const content = result && typeof result === "object" ? (result as { content?: unknown }).content : undefined;
	if (!Array.isArray(content)) return typeof result === "string" ? result : undefined;
	const parts: string[] = [];
	for (const item of content) {
		if (item && typeof item === "object" && (item as { type?: string }).type === "text") {
			const text = (item as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.length ? parts.join("\n") : undefined;
}

function truncate(s: string, max: number): string {
	return s.length > max ? `${s.slice(0, max)}…[truncated]` : s;
}

function safeJson(value: unknown): string | undefined {
	try {
		const s = typeof value === "string" ? value : JSON.stringify(value);
		return s === undefined ? undefined : truncate(s, MAX_ARG_CHARS);
	} catch {
		return undefined;
	}
}

function pick(obj: unknown, key: string): unknown {
	return obj && typeof obj === "object" ? (obj as Record<string, unknown>)[key] : undefined;
}

/**
 * Per-message token and cost metrics.
 *
 * Cost precedence: the price from the gateway's own rate table (pricing.ts) over phi's
 * `Usage.cost`, because a streamed gateway response carries no cost and catalogue prices can lag
 * the gateway. phi's own cost remains the fallback for providers it prices (direct Anthropic).
 * `phi.cost.source` records which path produced the number.
 */
function recordUsage(
	sink: TelemetrySink,
	usage: unknown,
	attrs: Attributes,
	pricing: PricingTable | undefined,
	modelId: string | undefined,
): void {
	const u = buildUsageAttributes(usage);
	const emit = (metric: string, key: string) => {
		const v = u[key];
		if (typeof v === "number" && v > 0) sink.counter(metric, v, attrs);
	};
	emit("phi.ai.tokens.input", "gen_ai.usage.input_tokens");
	emit("phi.ai.tokens.output", "gen_ai.usage.output_tokens");
	emit("phi.ai.tokens.total", "gen_ai.usage.total_tokens");
	emit("phi.ai.tokens.cache_read", "gen_ai.usage.cache_read_tokens");
	emit("phi.ai.tokens.cache_write", "gen_ai.usage.cache_write_tokens");
	emit("phi.ai.tokens.reasoning", "gen_ai.usage.reasoning_tokens");

	const gatewayCost = modelId && pricing ? priceTokens(pricing.get(modelId), countsFromUsageAttrs(u)) : undefined;
	const localCost = typeof u["phi.ai.cost_usd"] === "number" ? u["phi.ai.cost_usd"] : undefined;
	const useGateway = gatewayCost !== undefined && gatewayCost > 0;
	const cost = useGateway ? gatewayCost : localCost;
	if (typeof cost === "number" && cost > 0) {
		sink.counter("phi.ai.cost_usd", cost, {
			...attrs,
			"phi.cost.source": useGateway ? "gateway_rates" : "phi_catalogue",
		});
	}
}

export interface EventMappingDeps {
	pi: ExtensionAPI;
	sink: TelemetrySink;
	redactor: Redactor;
}

/**
 * Translate phi's extension event stream into a span tree (agent -> turn -> tool_call),
 * counters/histograms, and log records. Every handler is guarded so a telemetry fault never
 * propagates into the agent.
 *
 * Every signal carries `phi.session.id` and `phi.root_session.id` as datapoint attributes. They
 * are not resource attributes because `/new` and `/resume` change the session inside one process;
 * the per-process `service.instance.id` already bounds their series count.
 */
export function registerEventMapping(deps: EventMappingDeps): void {
	const { pi, sink, redactor } = deps;
	// Gateway rates are fetched once, and only from the Exowatt gateway: a direct-provider key is
	// never sent to a `/model/info` endpoint.
	let pricing: PricingTable | undefined;
	let pricingChecked = false;
	const ensurePricing = (ctx: ExtensionContext): PricingTable | undefined => {
		if (pricingChecked) return pricing;
		const model = ctx.model;
		if (!model) return undefined;
		pricingChecked = true;
		if (!isExowattGatewayUrl(model.baseUrl)) return undefined;
		pricing = createPricingTable({
			baseUrl: model.baseUrl,
			getApiKey: async () => await ctx.modelRegistry.getApiKeyForProvider(model.provider),
		});
		return pricing;
	};

	const sessionAttrs = (ctx: ExtensionContext | undefined): Attributes => {
		let sessionId: string | undefined;
		try {
			sessionId = ctx?.sessionManager.getSessionId();
		} catch {
			sessionId = undefined;
		}
		const attribution = getAttributionContext(sessionId);
		return {
			"user.name": attribution.user,
			"phi.surface": attribution.client,
			"phi.session.id": attribution.session,
			"phi.root_session.id": attribution.rootSession,
		};
	};

	let agentSpan: SpanHandle | undefined;
	let currentTurnSpan: SpanHandle | undefined;
	let agentStart = 0;
	// before_agent_start fires before agent_start, so the root span does not exist yet when the
	// prompt arrives. Buffer it and attach on agent_start.
	let pendingPrompt: string | undefined;
	const turnSpans = new Map<number, { span: SpanHandle; start: number; model: Attributes }>();
	const toolSpans = new Map<string, { span: SpanHandle; start: number }>();

	const guard = (fn: () => void): void => {
		try {
			fn();
		} catch {
			/* telemetry must never surface into the agent */
		}
	};
	const modelAttrs = (ctx: ExtensionContext): Attributes => ({
		...buildModelAttributes(ctx.model),
		...(ctx.thinkingLevel ? { "phi.thinking_level": ctx.thinkingLevel } : {}),
	});

	pi.on("session_start", (_e, ctx) => guard(() => sink.counter("phi.sessions", 1, sessionAttrs(ctx))));

	pi.on("before_agent_start", (e) =>
		guard(() => {
			pendingPrompt = e.messageType === "user" ? redactor.maybePrompt(e.prompt) : undefined;
		}),
	);

	pi.on("agent_start", (_e, ctx) =>
		guard(() => {
			agentStart = Date.now();
			const session = sessionAttrs(ctx);
			agentSpan = sink.startSpan("phi.agent", { ...session, ...modelAttrs(ctx) });
			if (pendingPrompt !== undefined) {
				agentSpan.setAttributes({ "phi.prompt": truncate(pendingPrompt, MAX_ARG_CHARS) });
				sink.log(
					truncate(pendingPrompt, MAX_LOG_CHARS),
					{ "phi.event": "prompt", ...session, ...modelAttrs(ctx) },
					"info",
					agentSpan,
				);
				pendingPrompt = undefined;
			}
		}),
	);

	pi.on("agent_end", (e, ctx) =>
		guard(() => {
			const attrs = { ...sessionAttrs(ctx), ...modelAttrs(ctx) };
			sink.counter("phi.agent.runs", 1, attrs);
			if (agentStart) sink.histogram("phi.agent.run.duration_ms", Date.now() - agentStart, attrs);
			const last = Array.isArray(e.messages) ? e.messages[e.messages.length - 1] : undefined;
			const stopReason = pick(last, "stopReason");
			if (typeof stopReason === "string") {
				agentSpan?.setAttributes({ "phi.stop_reason": stopReason });
				if (stopReason === "error" || stopReason === "aborted") {
					sink.counter("phi.agent.errors", 1, { ...attrs, "phi.stop_reason": stopReason });
				}
			}
			agentSpan?.end();
			agentSpan = undefined;
			agentStart = 0;
		}),
	);

	pi.on("turn_start", (e, ctx) =>
		guard(() => {
			const model = modelAttrs(ctx);
			const span = sink.startSpan(
				"phi.agent.turn",
				{ "phi.turn.index": e.turnIndex, ...sessionAttrs(ctx), ...model },
				{ parent: agentSpan },
			);
			turnSpans.set(e.turnIndex, { span, start: e.timestamp || Date.now(), model });
			currentTurnSpan = span;
		}),
	);

	pi.on("turn_end", (e, ctx) =>
		guard(() => {
			const rec = turnSpans.get(e.turnIndex);
			const attrs = { ...sessionAttrs(ctx), ...(rec?.model ?? modelAttrs(ctx)) };
			sink.counter("phi.agent.turns", 1, attrs);
			if (rec) {
				rec.span.setAttributes(buildUsageAttributes((e.message as { usage?: unknown })?.usage));
				const duration = Date.now() - rec.start;
				if (duration >= 0) sink.histogram("phi.agent.turn.duration_ms", duration, attrs);
				rec.span.end();
				turnSpans.delete(e.turnIndex);
			}
			currentTurnSpan = undefined;
		}),
	);

	pi.on("message_end", (e, ctx) =>
		guard(() =>
			recordUsage(
				sink,
				(e.message as { usage?: unknown })?.usage,
				{ ...sessionAttrs(ctx), ...modelAttrs(ctx) },
				ensurePricing(ctx),
				ctx.model?.id,
			),
		),
	);

	pi.on("after_provider_response", (e, ctx) =>
		guard(() => {
			ensurePricing(ctx);
			const attrs = { ...sessionAttrs(ctx), ...modelAttrs(ctx) };
			const gateway = buildGatewayAttributes(e.headers ?? {});
			// On a streamed response LiteLLM sends this header as 0.0 (headers flush before output is
			// counted); recorded when non-zero, but dashboards use phi.ai.cost_usd.
			const cost = gateway["phi.gateway.cost_usd"];
			if (typeof cost === "number" && cost > 0) sink.counter("phi.gateway.cost_usd", cost, attrs);
			const target = currentTurnSpan ?? agentSpan;
			if (target && Object.keys(gateway).length) target.setAttributes(gateway);
			if (typeof e.status === "number") {
				sink.counter("phi.provider.responses", 1, { ...attrs, "http.response.status_code": e.status });
				if (e.status >= 400) {
					sink.counter("phi.provider.errors", 1, { ...attrs, "http.response.status_code": e.status });
					target?.recordError({ name: "ProviderError", message: `provider returned ${e.status}` });
				}
			}
		}),
	);

	pi.on("tool_execution_start", (e, ctx) =>
		guard(() => {
			const attrs: Attributes = { "tool.name": e.toolName, ...sessionAttrs(ctx), ...modelAttrs(ctx) };
			const args = redactor.maybeToolArgs(e.args);
			if (args !== undefined) attrs["phi.tool.args"] = safeJson(args);
			const span = sink.startSpan("phi.agent.tool_call", attrs, { parent: currentTurnSpan ?? agentSpan });
			toolSpans.set(e.toolCallId, { span, start: Date.now() });
		}),
	);

	pi.on("tool_execution_end", (e, ctx) =>
		guard(() => {
			const attrs: Attributes = { "tool.name": e.toolName, ...sessionAttrs(ctx) };
			sink.counter("phi.agent.tool_calls", 1, { ...attrs, "phi.tool.is_error": e.isError });
			if (e.isError) sink.counter("phi.agent.tool_errors", 1, attrs);
			const rec = toolSpans.get(e.toolCallId);
			if (rec) {
				rec.span.setAttributes({ "phi.tool.is_error": e.isError });
				if (e.isError) rec.span.recordError({ name: "ToolError", message: `tool ${e.toolName} failed` });
				sink.histogram("phi.agent.tool_call.duration_ms", Date.now() - rec.start, attrs);
				rec.span.end();
				toolSpans.delete(e.toolCallId);
			}
			const content = redactor.maybeToolContent(extractText(e.result));
			if (content !== undefined) {
				sink.log(
					truncate(content, MAX_LOG_CHARS),
					{ "phi.event": "tool_result", ...attrs },
					e.isError ? "error" : "info",
					rec?.span ?? currentTurnSpan ?? agentSpan,
				);
			}
		}),
	);

	pi.on("model_select", (e, ctx) =>
		guard(() => sink.counter("phi.model.selects", 1, { ...sessionAttrs(ctx), ...buildModelAttributes(e.model) })),
	);

	pi.on("session_compact", (e, ctx) =>
		guard(() => sink.counter("phi.session.compactions", 1, { ...sessionAttrs(ctx), "phi.compact.reason": e.reason })),
	);
}
