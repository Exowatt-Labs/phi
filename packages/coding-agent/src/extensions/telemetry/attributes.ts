/** Attribute builders for the built-in telemetry extension (ported from phi-otel). */
import type { Attributes } from "./types.ts";

/** Drop keys whose value is undefined, so the sink never emits empty attrs. */
function compact(attrs: Attributes): Attributes {
	const out: Attributes = {};
	for (const [k, v] of Object.entries(attrs)) {
		if (v !== undefined) out[k] = v;
	}
	return out;
}

function pick(obj: unknown, key: string): unknown {
	return obj && typeof obj === "object" ? (obj as Record<string, unknown>)[key] : undefined;
}

function num(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** gen_ai.* attributes describing the model behind a turn. */
export function buildModelAttributes(model: unknown): Attributes {
	const provider = pick(model, "provider");
	const id = pick(model, "id");
	return compact({
		"gen_ai.system": typeof provider === "string" ? provider : undefined,
		"gen_ai.request.model": typeof id === "string" ? id : undefined,
	});
}

/**
 * Token counts and cost from a Usage-like object. Tolerant of the several
 * shapes phi/pi events carry (inputTokens vs input_tokens, etc.).
 */
export function buildUsageAttributes(usage: unknown): Attributes {
	if (!usage || typeof usage !== "object") return {};
	// phi/pi Usage: { input, output, cacheRead, cacheWrite, cacheWrite1h?,
	// reasoning?, totalTokens, cost: { input, output, cacheRead, cacheWrite, total } }.
	// Fallbacks cover the token-suffixed shapes other providers emit.
	const input = num(pick(usage, "input")) ?? num(pick(usage, "inputTokens")) ?? num(pick(usage, "input_tokens"));
	const output = num(pick(usage, "output")) ?? num(pick(usage, "outputTokens")) ?? num(pick(usage, "output_tokens"));
	// Cache tokens are the bulk of a long agent session's input and drive the
	// cache-hit-rate panel the Claude Code dashboards lead with, so they are
	// first-class here rather than folded into `input`.
	const cacheRead =
		num(pick(usage, "cacheRead")) ?? num(pick(usage, "cache_read")) ?? num(pick(usage, "cache_read_input_tokens"));
	const cacheWrite =
		num(pick(usage, "cacheWrite")) ??
		num(pick(usage, "cache_write")) ??
		num(pick(usage, "cache_creation_input_tokens"));
	const total =
		num(pick(usage, "totalTokens")) ??
		num(pick(usage, "total_tokens")) ??
		(input !== undefined && output !== undefined ? input + output : undefined);
	const cacheWrite1h = num(pick(usage, "cacheWrite1h"));
	const reasoning = num(pick(usage, "reasoning"));
	const cost = num(pick(pick(usage, "cost"), "total")) ?? num(pick(usage, "cost")) ?? num(pick(usage, "cost_usd"));
	return compact({
		"gen_ai.usage.reasoning_tokens": reasoning,
		"gen_ai.usage.input_tokens": input,
		"gen_ai.usage.output_tokens": output,
		"gen_ai.usage.cache_read_tokens": cacheRead,
		"gen_ai.usage.cache_write_tokens": cacheWrite,
		// Subset of cache_write_tokens written with one-hour retention (Anthropic).
		"gen_ai.usage.cache_write_1h_tokens": cacheWrite1h,
		"gen_ai.usage.total_tokens": total,
		// May be 0 for gateway-routed models (their catalogue pricing is zeroed);
		// mapping.ts prefers the gateway's own x-litellm-response-cost header.
		"phi.ai.cost_usd": cost,
	});
}

/**
 * Cost and routing signal from a LiteLLM gateway response.
 *
 * This is the authoritative cost source for anything routed through
 * llm.dev.exowatt.com: the gateway prices every call itself, whereas phi's own
 * `Usage.cost` is computed from the local model catalogue — which carries ZERO
 * pricing for gateway models, so phi's cost is structurally 0 for them.
 *
 * `x-litellm-call-id` is kept as a span attribute so a phi trace can be joined
 * to the LiteLLM Spend Postgres datasource that backs the gateway dashboard.
 */
export function buildGatewayAttributes(headers: Record<string, string>): Attributes {
	const get = (name: string): string | undefined => {
		const direct = headers[name];
		if (typeof direct === "string") return direct;
		for (const [k, v] of Object.entries(headers)) {
			if (k.toLowerCase() === name && typeof v === "string") return v;
		}
		return undefined;
	};
	const parse = (raw: string | undefined): number | undefined => {
		if (raw === undefined) return undefined;
		const n = Number.parseFloat(raw);
		return Number.isFinite(n) ? n : undefined;
	};
	// LiteLLM exposes several cost variants (original / discounted / with margin).
	// `-original` is the upstream provider price, which is what we want for
	// "what did this actually cost"; the plain header is the fallback.
	const cost = parse(get("x-litellm-response-cost-original")) ?? parse(get("x-litellm-response-cost"));
	return compact({
		"phi.gateway.cost_usd": cost,
		"phi.gateway.call_id": get("x-litellm-call-id"),
		"phi.gateway.model_id": get("x-litellm-model-id"),
		"phi.gateway.version": get("x-litellm-version"),
		"phi.gateway.key_spend_usd": parse(get("x-litellm-key-spend")),
	});
}
