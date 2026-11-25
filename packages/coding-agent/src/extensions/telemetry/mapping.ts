import type { Api, Model } from "@earendil-works/pi-ai";
import { getAttributionContext, isExowattGatewayUrl } from "../../core/attribution.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { buildGatewayAttributes, buildModelAttributes, buildUsageAttributes } from "./attributes.ts";
import { countsFromUsageAttrs, createPricingTable, type PricingTable, priceTokens } from "./pricing.ts";
import { type SkillRef, SkillRunTracker, skillFromReadPath, skillsFromUserMessage } from "./skills.ts";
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
 * Cost precedence: phi's own `Usage.cost` first. It is computed from the model catalogue with
 * long-context tiers, one-hour cache writes, service tiers and fast mode, and the canonical
 * catalogue now prices every gateway model. The gateway's `/model/info` base rates are only the
 * fallback for a model the catalogue prices at 0 (they carry no long-context tiers).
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

	const localCost = typeof u["phi.ai.cost_usd"] === "number" ? u["phi.ai.cost_usd"] : undefined;
	if (localCost !== undefined && localCost > 0) {
		sink.counter("phi.ai.cost_usd", localCost, { ...attrs, "phi.cost.source": "phi_catalogue" });
		return;
	}
	if (!modelId || !pricing) return;
	const table = pricing;
	const priceWithGateway = (): void => {
		const gatewayCost = priceTokens(table.get(modelId), countsFromUsageAttrs(u));
		if (gatewayCost !== undefined && gatewayCost > 0) {
			sink.counter("phi.ai.cost_usd", gatewayCost, { ...attrs, "phi.cost.source": "gateway_rates" });
		}
	};
	// Rates load asynchronously; usage that arrives first is priced once the table is ready, so
	// a short first response is not left unpriced. The sink keeps accepting until shutdown.
	if (table.ready) priceWithGateway();
	else void table.whenReady().then(priceWithGateway, () => undefined);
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
	// never sent to a `/model/info` endpoint. Not cached as "absent" for a direct model, so a later
	// switch to a gateway model in the same session still gets the table.
	let pricing: PricingTable | undefined;
	const ensurePricing = (ctx: ExtensionContext, model: Model<Api> | undefined): PricingTable | undefined => {
		if (pricing) return pricing;
		if (!model || !isExowattGatewayUrl(model.baseUrl)) return undefined;
		pricing = createPricingTable({
			baseUrl: model.baseUrl,
			getApiKey: async () => await ctx.modelRegistry.getApiKeyForProvider(model.provider),
		});
		return pricing;
	};
	/**
	 * The model that actually answered. For a virtual selection `ctx.model` stays the virtual model,
	 * while the assistant message names the physical provider and model (core/virtual-models.ts).
	 */
	const servedModel = (ctx: ExtensionContext, message: unknown): Model<Api> | undefined => {
		const provider = pick(message, "provider");
		const id = pick(message, "model");
		if (typeof provider === "string" && typeof id === "string") {
			try {
				const found = ctx.modelRegistry.find(provider, id);
				if (found) return found;
			} catch {
				// fall through to the selection
			}
			if (ctx.model?.provider === provider && ctx.model.id === id) return ctx.model;
			return { provider, id } as Model<Api>;
		}
		return ctx.model;
	};

	const sessionAttrs = (ctx: ExtensionContext | undefined): Attributes => {
		let sessionId: string | undefined;
		try {
			sessionId = ctx?.sessionManager.getSessionId();
		} catch {
			sessionId = undefined;
		}
		const attribution = getAttributionContext(sessionId, ctx?.cwd);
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
	const skills = new SkillRunTracker();
	/** Loaded skills' file paths → canonical names, refreshed from each run's system prompt options. */
	let skillCatalogue = new Map<string, string>();
	/** Skill reads in flight, activated only when the read succeeds. */
	const pendingSkillReads = new Map<string, SkillRef>();
	const invokeSkill = (skill: SkillRef, trigger: "model" | "user", ctx: ExtensionContext): Attributes | undefined => {
		const attrs = skills.invoke(skill, trigger);
		if (attrs) sink.counter("phi.skill.invocations", 1, { ...attrs, ...sessionAttrs(ctx), ...modelAttrs(ctx) });
		return attrs;
	};

	const guard = (fn: () => void): void => {
		try {
			fn();
		} catch {
			/* telemetry must never surface into the agent */
		}
	};
	const modelAttrs = (ctx: ExtensionContext, model: Model<Api> | undefined = ctx.model): Attributes => ({
		...buildModelAttributes(model),
		...(ctx.model && model && (model.provider !== ctx.model.provider || model.id !== ctx.model.id)
			? { "phi.selected_model": `${ctx.model.provider}/${ctx.model.id}` }
			: {}),
		...(ctx.thinkingLevel ? { "phi.thinking_level": ctx.thinkingLevel } : {}),
	});

	pi.on("session_start", (_e, ctx) => guard(() => sink.counter("phi.sessions", 1, sessionAttrs(ctx))));

	pi.on("before_agent_start", (e) =>
		guard(() => {
			const loaded = e.systemPromptOptions?.skills;
			if (Array.isArray(loaded)) skillCatalogue = new Map(loaded.map((skill) => [skill.filePath, skill.name]));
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
			for (const run of skills.drain()) {
				if (run.cost > 0) sink.counter("phi.skill.cost_usd", run.cost, { ...run.attrs, ...attrs });
				if (run.toolErrors > 0) sink.counter("phi.skill.tool_errors", run.toolErrors, { ...run.attrs, ...attrs });
			}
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
			const attrs = { ...sessionAttrs(ctx), ...modelAttrs(ctx, servedModel(ctx, e.message)) };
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
		guard(() => {
			// A `/skill:<name>` block counts when its user message is delivered (queued steers included).
			for (const skill of skillsFromUserMessage(e.message)) invokeSkill(skill, "user", ctx);
			const model = servedModel(ctx, e.message);
			const usageCost = buildUsageAttributes((e.message as { usage?: unknown })?.usage)["phi.ai.cost_usd"];
			if (typeof usageCost === "number") skills.addCost(usageCost);
			recordUsage(
				sink,
				(e.message as { usage?: unknown })?.usage,
				{ ...sessionAttrs(ctx), ...modelAttrs(ctx, model) },
				ensurePricing(ctx, model),
				model?.id,
			);
		}),
	);

	pi.on("after_provider_response", (e, ctx) =>
		guard(() => {
			ensurePricing(ctx, ctx.model);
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
			const skill =
				e.toolName === "read" ? skillFromReadPath(pick(e.args, "path"), ctx.cwd, skillCatalogue) : undefined;
			if (skill) pendingSkillReads.set(e.toolCallId, skill);
			const span = sink.startSpan("phi.agent.tool_call", attrs, { parent: currentTurnSpan ?? agentSpan });
			toolSpans.set(e.toolCallId, { span, start: Date.now() });
		}),
	);

	pi.on("tool_execution_end", (e, ctx) =>
		guard(() => {
			const attrs: Attributes = { "tool.name": e.toolName, ...sessionAttrs(ctx) };
			sink.counter("phi.agent.tool_calls", 1, { ...attrs, "phi.tool.is_error": e.isError });
			if (e.isError) {
				sink.counter("phi.agent.tool_errors", 1, attrs);
				skills.addToolError();
			}
			const skill = pendingSkillReads.get(e.toolCallId);
			pendingSkillReads.delete(e.toolCallId);
			const skillAttrs = skill && !e.isError ? invokeSkill(skill, "model", ctx) : undefined;
			const rec = toolSpans.get(e.toolCallId);
			if (rec && skillAttrs) rec.span.setAttributes(skillAttrs);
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
