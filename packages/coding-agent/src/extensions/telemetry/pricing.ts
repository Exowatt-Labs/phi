/**
 * Authoritative per-token pricing for gateway-routed models.
 *
 * Since the built-in port this is the FALLBACK: phi prices from its own catalogue first (see
 * recordUsage in mapping.ts), and the canonical catalogue now prices gateway models. These base
 * rates carry no long-context tiers.
 *
 * WHY THIS EXISTS (2026-08). Cost was the single most broken part of phi's telemetry:
 * `phi_ai_cost_usd_total` read exactly 0 for every model. Two independent
 * reasons, both verified against the live gateway (2026-08-04):
 *
 *  1. phi computes `Usage.cost` from its LOCAL model catalogue, and every
 *     Exowatt-gateway model in `~/.pi/agent/models.json` has all-zero rates
 *     (input/output/cacheRead/cacheWrite = 0). So phi's own cost is
 *     structurally 0 for anything routed through the gateway.
 *  2. The obvious fix — read LiteLLM's `x-litellm-response-cost-original`
 *     response header — works only for NON-streaming calls. phi streams every
 *     agent request, and on a streamed response LiteLLM flushes headers before
 *     it has counted output tokens, so the header arrives as `0.0`. Verified
 *     directly: identical request, `stream:false` -> 2.8e-05, `stream:true` ->
 *     0.0.
 *
 * So the header cannot be the cost source for real agent traffic. What IS
 * reliable is the gateway's own price list at `GET /model/info`, which returns
 * per-token rates (`input_cost_per_token`, `output_cost_per_token`,
 * `cache_read_input_token_cost`, `cache_creation_input_token_cost`) for every
 * model group it serves. We fetch that once per process, cache it, and price
 * each turn from phi's token counts — which are accurate and streaming-safe.
 *
 * The result is the same number the gateway bills, derived from the same rate
 * table, so it reconciles with the "LLM Gateway — Spend & Usage" dashboard
 * instead of being an independent guess from a stale local catalogue.
 */

import type { Attributes } from "./types.ts";

/** Per-token (not per-million) rates, as `/model/info` reports them. */
export interface TokenRates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface TokenCounts {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	/** Subset of `cacheWrite` written with one-hour retention. */
	cacheWrite1h?: number;
}

export interface PricingTable {
	/** Rates by gateway model name; undefined when unknown. */
	get(model: string): TokenRates | undefined;
	/** True once a fetch has completed (successfully or not). */
	readonly ready: boolean;
	/** Settles (never rejects) once the fetch has completed, successfully or not. */
	whenReady(): Promise<void>;
}

function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Fetch the gateway price list. Best-effort by design: on any failure the
 * table stays empty and cost simply falls back to phi's own (possibly 0)
 * number — telemetry must never block or break the agent.
 */
export function createPricingTable(opts: {
	baseUrl: string | undefined;
	getApiKey: () => Promise<string | undefined>;
	timeoutMs?: number;
}): PricingTable {
	const rates = new Map<string, TokenRates>();
	let ready = false;
	let started = false;

	const load = async (): Promise<void> => {
		if (started) return;
		started = true;
		try {
			if (!opts.baseUrl) return;
			const key = await opts.getApiKey();
			if (!key) return;
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5000);
			try {
				const res = await fetch(`${opts.baseUrl.replace(/\/+$/, "")}/model/info`, {
					headers: { Authorization: `Bearer ${key}` },
					signal: controller.signal,
				});
				if (!res.ok) return;
				const body = (await res.json()) as { data?: unknown };
				const rows = Array.isArray(body?.data) ? body.data : [];
				for (const row of rows) {
					const name = (row as { model_name?: unknown }).model_name;
					const info = (row as { model_info?: Record<string, unknown> }).model_info;
					if (typeof name !== "string" || !info) continue;
					const r: TokenRates = {
						input: num(info.input_cost_per_token),
						output: num(info.output_cost_per_token),
						cacheRead: num(info.cache_read_input_token_cost),
						cacheWrite: num(info.cache_creation_input_token_cost),
					};
					if (r.input || r.output) rates.set(name, r);
				}
			} finally {
				clearTimeout(timer);
			}
		} catch {
			/* offline / unauthorized / malformed — cost falls back, nothing breaks */
		} finally {
			ready = true;
		}
	};
	// Fire and forget: the first turn of a session may be priced from phi's own
	// number, every subsequent one from the gateway table.
	const loaded = load();

	return {
		get(model) {
			return rates.get(model);
		},
		get ready() {
			return ready;
		},
		whenReady() {
			return loaded;
		},
	};
}

/**
 * Price a turn from token counts. Returns undefined when rates are unknown, so
 * the caller can distinguish "genuinely free" from "not priced".
 *
 * Cache reads and cache writes are priced separately: they are the majority of
 * a long agent session's input tokens and are billed at very different rates
 * (a cache read is ~10x cheaper than fresh input), so folding them into
 * `input` would materially overstate spend.
 */
export function priceTokens(rates: TokenRates | undefined, counts: TokenCounts): number | undefined {
	if (!rates) return undefined;
	// phi's `input` already excludes cache tokens (they are reported separately),
	// so these terms do not double-count.
	const cost =
		(counts.input ?? 0) * rates.input +
		(counts.output ?? 0) * rates.output +
		(counts.cacheRead ?? 0) * rates.cacheRead +
		// One-hour writes cost 2x base input (the rule `calculateCost` in packages/ai uses).
		Math.max(0, (counts.cacheWrite ?? 0) - (counts.cacheWrite1h ?? 0)) * rates.cacheWrite +
		(counts.cacheWrite1h ?? 0) * rates.input * 2;
	return Number.isFinite(cost) ? cost : undefined;
}

/** Extract the token counts `priceTokens` needs from a usage-attribute bag. */
export function countsFromUsageAttrs(attrs: Attributes): TokenCounts {
	const n = (k: string): number | undefined => {
		const v = attrs[k];
		return typeof v === "number" ? v : undefined;
	};
	return {
		input: n("gen_ai.usage.input_tokens"),
		output: n("gen_ai.usage.output_tokens"),
		cacheRead: n("gen_ai.usage.cache_read_tokens"),
		cacheWrite: n("gen_ai.usage.cache_write_tokens"),
		cacheWrite1h: n("gen_ai.usage.cache_write_1h_tokens"),
	};
}
