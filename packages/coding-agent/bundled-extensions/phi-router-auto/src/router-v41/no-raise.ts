/**
 * Router v7 no-raise comparison (docs/spec/router-v7.md §v7.8.2 step 6; also the "cheaper" test of the switch-cost
 * check, §v7.5): the single implementation — switch-cost.ts compareNoRaise delegates here (cheaper := strictlyCheaper).
 * when R's and H's tierOfAction differ, tier order decides; within one tier (or an unknown tier) every gateway-card
 * price of R, times the token ratio k(H → R), is ≤ H's on both price tiers, and — only on the same model line — R's
 * effort rank is ≤ H's (an effort-collapsed model counts as its canonical rung). Unknown prices, k or a needed effort →
 * null (callers keep the hint). Pure except the two pinned-file loaders.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { EFFORT_LEVELS, type EffortLevel } from "../contracts/core.ts";
import { verifiedGatewayCardV2Path } from "../eval/tau2/rate-card.ts";
import type { EffortCollapseParams } from "./effort-collapse.ts";
import { parseTokenRatioParams, tokenRatioK, type TokenRatioParams } from "./token-ratio.ts";
import { V7_SHARED_TABLES, V7_TIERS, type V7Tier } from "./v7-types.ts";

const BUCKETS = ["input", "output", "cacheRead", "cacheWrite"] as const;
export interface PriceTier { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number }
/** Short and long (above the card's tier threshold) prices per `<provider>/<model>`; long null = unknown. */
export interface LinePrices { readonly short: PriceTier; readonly long: PriceTier | null }
export type CardPrices = ReadonlyMap<string, LinePrices>;

/** Gateway price card v2 JSON → per-line prices (flat or unreachable long tiers equal the short tier). */
export function cardPricesFromGatewayCard(raw: unknown): CardPrices {
  const o = raw as { schema?: unknown; providers?: Record<string, { models?: unknown[] }> };
  if (o?.schema !== "phi-router.gateway-price-card.v2") throw new TypeError("not a phi-router.gateway-price-card.v2 card");
  const tier = (c: Record<string, unknown> | undefined): PriceTier | null => {
    if (c === undefined) return null;
    const v = BUCKETS.map((b) => c[b]);
    return v.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0) ? { input: v[0] as number, output: v[1] as number, cacheRead: v[2] as number, cacheWrite: v[3] as number } : null;
  };
  const out = new Map<string, LinePrices>();
  for (const [provider, p] of Object.entries(o.providers ?? {})) {
    for (const m of p.models ?? []) {
      const r = m as { id?: unknown; longTier?: { basis?: unknown }; cost?: Record<string, unknown> & { tiers?: Record<string, unknown>[] } };
      if (typeof r.id !== "string") continue;
      const short = tier(r.cost);
      if (short === null) continue;
      const basis = r.longTier?.basis;
      const long = r.cost?.tiers?.[0] !== undefined ? tier(r.cost.tiers[0]) : basis === "provider-flat" || basis === "unreachable" ? short : null;
      out.set(`${provider}/${r.id}`, Object.freeze({ short: Object.freeze(short), long: long === null ? null : Object.freeze(long) }));
    }
  }
  return out;
}

/** The pinned gateway card v2 (bytes checked by verifiedGatewayCardV2Path). */
export const loadCardPrices = (): CardPrices => cardPricesFromGatewayCard(JSON.parse(readFileSync(verifiedGatewayCardV2Path(), "utf8")));

/** The pinned token-ratio-v1 table (params.v7.switchCost.tokenRatio); bytes checked against V7_SHARED_TABLES. */
export function loadTokenRatioV1(repoRoot: URL = new URL("../../", import.meta.url)): TokenRatioParams {
  const pin = V7_SHARED_TABLES["token-ratio-v1"];
  const bytes = readFileSync(new URL(pin.path, repoRoot));
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== pin.sha256) throw new TypeError(`${pin.path}: sha256 ${sha} is not the pinned ${pin.sha256}`);
  const f = JSON.parse(bytes.toString("utf8")) as { params: { groups: unknown; ratios: unknown } };
  return parseTokenRatioParams({ revision: "token-ratio/v1", groups: f.params.groups, ratios: f.params.ratios, evidenceRef: pin.path }, pin.path);
}

export interface CostRef { readonly providerId: string; readonly modelId: string; readonly effort: EffortLevel | null }
/** `provider/model`, `provider/model:level` or `provider/model@level` → CostRef; null when not of that form. */
export function costRef(spec: string): CostRef | null {
  const m = /^([a-z0-9._-]+)\/([a-z0-9._-]+)(?:[:@]([a-z]+))?$/.exec(spec.trim().toLowerCase());
  if (m === null) return null;
  if (m[3] !== undefined && !(EFFORT_LEVELS as readonly string[]).includes(m[3])) return null;
  return { providerId: m[1]!, modelId: m[2]!, effort: (m[3] as EffortLevel | undefined) ?? null };
}

export interface NoRaiseContext {
  /** Per `<provider>/<model>` prices (a CardPrices map, or any lookup with the same `get`). */
  readonly prices: { get(line: string): LinePrices | undefined };
  /** null = no token-ratio table (cross-line comparisons are unknown). */
  readonly tokenRatio: TokenRatioParams | null;
  readonly collapse: EffortCollapseParams | null;
  /** The effort a ref without a suffix runs at (Phi inherits the parent's thinking level); null = unknown. */
  readonly parentEffort: EffortLevel | null;
  /** tierOfAction (tier-of-action.ts) of a ref at its effective effort. */
  readonly tierOf: (a: CostRef) => V7Tier | "unknown";
}
export interface NoRaiseComparison {
  /** True: R is not costlier than H; false: R is costlier; null: unknown (price, k or effort). */
  readonly notCostlier: boolean | null;
  /** Not costlier and cheaper on at least one price or the effort rank. */
  readonly strictlyCheaper: boolean | null;
  readonly k: number | null;
  readonly effortR: EffortLevel | null;
  readonly effortH: EffortLevel | null;
  readonly why: string;
}

/** Effort an action runs at for the comparison: canonical rung on a collapsed model, the parent's level without a suffix. */
export function effectiveEffort(a: CostRef, c: Pick<NoRaiseContext, "collapse" | "parentEffort">): EffortLevel | null {
  const g = c.collapse?.groups.find((x) => x.providerId === a.providerId.replace(/-1m$/, "") && x.modelId === a.modelId);
  if (g !== undefined) return g.canonical;
  return a.effort ?? c.parentEffort;
}

export function compareNoRaise(r: string | CostRef, h: string | CostRef, c: NoRaiseContext): NoRaiseComparison {
  const R = typeof r === "string" ? costRef(r) : r, H = typeof h === "string" ? costRef(h) : h;
  const unknown = (why: string, k: number | null = null, effortR: EffortLevel | null = null, effortH: EffortLevel | null = null): NoRaiseComparison =>
    ({ notCostlier: null, strictlyCheaper: null, k, effortR, effortH, why });
  if (R === null || H === null) return unknown("ref not provider/model[:level]");
  const effortR = effectiveEffort(R, c), effortH = effectiveEffort(H, c);
  const rl = `${R.providerId}/${R.modelId}`, hl = `${H.providerId}/${H.modelId}`;
  const sameLine = rl === hl;
  if (sameLine && effortR !== null && effortR === effortH) return { notCostlier: true, strictlyCheaper: false, k: 1, effortR, effortH, why: "same served action" };
  const tr = c.tierOf({ ...R, effort: effortR ?? R.effort }), th = c.tierOf({ ...H, effort: effortH ?? H.effort });
  if (tr !== "unknown" && th !== "unknown" && tr !== th) {
    const cheaper = V7_TIERS.indexOf(tr) < V7_TIERS.indexOf(th);
    return { notCostlier: cheaper, strictlyCheaper: cheaper, k: null, effortR, effortH, why: `tier order: ${th} → ${tr} (tierOfAction)` };
  }
  const pr = c.prices.get(rl), ph = c.prices.get(hl);
  if (pr === undefined || ph === undefined) return unknown(`no card price for ${pr === undefined ? rl : hl}`, null, effortR, effortH);
  const { k, why: kWhy } = c.tokenRatio === null ? { k: sameLine ? 1 : null, why: sameLine ? "same model line" : "no token-ratio table" } : tokenRatioK(c.tokenRatio, hl, rl);
  if (k === null) return unknown(`token ratio unknown: ${kWhy}`, null, effortR, effortH);
  if (sameLine && (effortR === null || effortH === null)) return unknown("effort unknown on the same model line (no suffix and the parent's level is unknown)", k, effortR, effortH);
  if (pr.long === null || ph.long === null) return unknown("long-tier price unknown", k, effortR, effortH);
  const eps = 1e-9;
  let costlier = false, strict = false;
  for (const tier of ["short", "long"] as const) {
    for (const b of BUCKETS) {
      const x = pr[tier]![b] * k, y = ph[tier]![b];
      if (x > y + eps) costlier = true;
      else if (x < y - eps) strict = true;
    }
  }
  if (sameLine) {
    const er = EFFORT_LEVELS.indexOf(effortR!), eh = EFFORT_LEVELS.indexOf(effortH!);
    if (er > eh) costlier = true;
    else if (er < eh) strict = true;
  }
  const tierNote = tr === "unknown" || th === "unknown" ? "tierOfAction unknown; " : `same tier ${tr}; `;
  return { notCostlier: !costlier, strictlyCheaper: !costlier && strict, k, effortR, effortH, why: `${tierNote}card prices × k ${k} (${kWhy})${sameLine ? `; effort ${effortR} vs ${effortH} (same line)` : ""}` };
}
