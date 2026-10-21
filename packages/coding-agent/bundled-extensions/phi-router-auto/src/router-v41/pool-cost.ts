/**
 * OWNER: wide action space. Pool-aware adjustment of the de-escalation cost guard inputs (deescalation.ts
 * deescalationCostGuard). The rate-card source (src/continuity/gate-costs.ts) prices output per MODEL at one declared
 * tokens-per-call, so an effort-only switch (same model, lower effort) always showed zero savings. Here:
 * - output over the horizon = horizonCalls × outputTokensPerCall(entry) × priceOut(entry), per exact action (effort
 *   changes cost through token volume); unknown tokens or price → unknown (guard blocks);
 * - same-model switch: the prefix path is the stay path when the entry's effortSwitchCache is `kept` (cold prefill 0);
 *   `lost` keeps the rate card's cold prefill of the new prefix; `unknown`/absent → cold prefill unknown (guard blocks).
 * Cross-model switches keep the rate card's prefix and cold prefill. Call site: extension deescalationCost.
 * Router v6 (review M5 + coordinator decision 2026-10-09): volumes from the SWE dev realized-token table when it covers
 * both actions, else the pool's τ² values (never mixed in one comparison); a same-model effort pair whose volume decreases
 * with effort is `unknown` (guard blocks that pair only). v5 arms keep the pool's raw values.
 * router:v6-full (2026-10-11, params.v6.realizedTokens): per action — the SWE v2 table's selected mean when that action has
 * ≥ minCalls SWE calls, else the pool's τ² value; each side's source is labelled. The monotone pair check still applies.
 */

import { EFFORT_LEVELS, type ExactAction } from "../contracts/core.ts";
import type { BoundaryCostInputs } from "../continuity/boundary-gate.ts";
import type { CostAmount } from "../optimization/continuity/gate.ts";
import { poolEntry } from "./pool.ts";
import type { ActionPool } from "./types.ts";

const UNKNOWN: CostAmount = Object.freeze({ usd: null, ms: null, usdUncertainty: 0, msUncertainty: 0 });

/** True when the model's known realized output tokens per call are non-decreasing in effort (EFFORT_LEVELS order). */
export function effortTokensMonotone(pool: ActionPool, providerId: string, modelId: string): boolean {
  const known = pool.filter((e) => e.action.providerId === providerId && e.action.modelId === modelId && typeof e.outputTokensPerCall === "number")
    .sort((x, y) => EFFORT_LEVELS.indexOf(x.action.effort) - EFFORT_LEVELS.indexOf(y.action.effort));
  return known.every((e, i) => i === 0 || (e.outputTokensPerCall as number) >= (known[i - 1]!.outputTokensPerCall as number));
}

/**
 * Realized tokens per call measured on SWE-rebench DEV runs (eval/catalogue/realized-effort-tokens-swe-v1; dev split only).
 * An action's SWE volume is used only with ≥ minCalls calls.
 */
export interface RealizedTokenTable {
  readonly schema: string;
  readonly generatedAt: string;
  readonly minCalls: number;
  readonly rows: readonly { readonly action: string; readonly calls: number; readonly outputTokens: { readonly median: number | null } }[];
}

/**
 * Realized tokens per call on SWE cells, per action (eval/catalogue/realized-effort-tokens-swe-v2/derive.mjs): `selected`
 * is the first SWE family (SWE-rebench dev, then SWE-bench Verified) with ≥ minCalls calls, else null.
 */
export interface RealizedTokenTableV2 {
  /** v3 (realized-effort-tokens-swe-v3): same row shape; effort-collapsed rungs carry the group's pooled mean. v4: v3 + cheap-start runs, task-mix adjusted values (selected.taskMix). */
  readonly schema: "phi-router.realized-effort-tokens.swe.v2" | "phi-router.realized-effort-tokens.swe.v3" | "phi-router.realized-effort-tokens.swe.v4";
  readonly generatedAt: string;
  readonly minCalls: number;
  readonly rows: readonly { readonly action: string; readonly selected: { readonly family: string; readonly calls: number; readonly outputTokensPerCall: number } | null }[];
}

export interface PoolCostOptions {
  /**
   * v6: for a same-model effort pair, realized tokens must not decrease with effort (params-v6 τ²: opus@high 204 <
   * opus@medium 248, small-n noise). A non-monotone PAIR prices as unknown (the guard blocks that pair only).
   */
  readonly requireMonotoneEffortTokens?: boolean;
  /**
   * v6: SWE dev realized-token table. Both sides of a comparison use ONE source: the SWE table when it has both actions
   * (≥ minCalls), else the pool's τ² outputTokensPerCall when it has both (older source), else unknown. Never mixed.
   */
  readonly realized?: RealizedTokenTable | null;
  /**
   * router:v6-full (params.v6.realizedTokens): per-action rule — each side uses its SWE v2 value when that action has
   * ≥ minCalls SWE calls, else the pool's τ² value; null = table unavailable (pool only). Takes precedence over `realized`.
   */
  readonly realizedPerAction?: RealizedTokenTableV2 | null;
  /**
   * params.v6.realizedTokens.scope "coding_only": whether the per-action SWE table applies to the current task (realizedScopeFor).
   * applies false → both sides use the pool's τ² value (or unknown), labelled with `why`. Absent → the table applies (every type).
   */
  readonly realizedPerActionScope?: { readonly applies: boolean; readonly why: string };
}

/**
 * Coding task types for realizedTokens.scope "coding_only": the software domain of taxonomy v2
 * (eval/router-v41/wide-types/taxonomy-v2.json; equal to task-taxonomy.ts TASK_TYPES) plus the coding labels swebench / coding.
 */
export const REALIZED_SWE_CODING_TYPES: readonly string[] = Object.freeze(["feature", "bug_fix", "refactor", "test", "review_explain", "qa_howto",
  "ops_shell", "data_script", "docs_writing", "plan_research", "trivial_edit", "swebench", "coding"]);
/** Resolved start domain that counts as coding under scope "coding_only" (taxonomy v2; the code-repo default resolves to it with no type). */
export const REALIZED_SWE_CODING_DOMAIN = "software" as const;
/**
 * Whether the SWE table prices the current task under `scope` (absent scope → always). Coding = a coding type, or an UNTYPED request whose resolved
 * start domain is `software` (the code-repo / software-domain default leaves the type null); a typed non-coding request stays non-coding.
 */
export function realizedScopeFor(scope: "coding_only" | undefined, typeUsed: string | null | undefined, domain: string | null | undefined = null): { readonly applies: boolean; readonly why: string } {
  if (scope === undefined) return { applies: true, why: "scope: every task type" };
  if (typeUsed != null && REALIZED_SWE_CODING_TYPES.includes(typeUsed)) return { applies: true, why: `scope coding_only: type ${typeUsed} is coding` };
  if (typeUsed == null && domain === REALIZED_SWE_CODING_DOMAIN) return { applies: true, why: "scope coding_only: untyped, domain software" };
  if (typeUsed == null && domain == null) return { applies: false, why: "scope coding_only: task type and domain unknown" };
  return { applies: false, why: `scope coding_only: type ${typeUsed ?? "unresolved"}, domain ${domain ?? "unresolved"} is not coding` };
}

const specOf = (a: ExactAction): string => `${a.providerId}/${a.modelId}@${a.effort}`;
function sweTokens(t: RealizedTokenTable | null | undefined, a: ExactAction): number | null {
  const r = t?.rows.find((x) => x.action === specOf(a));
  return r !== undefined && r.calls >= t!.minCalls && typeof r.outputTokens.median === "number" ? r.outputTokens.median : null;
}
const poolTokens = (pool: ActionPool, a: ExactAction): number | null => {
  const v = poolEntry(pool, a)?.outputTokensPerCall;
  return typeof v === "number" ? v : null;
};

function sweV2Side(pool: ActionPool, t: RealizedTokenTableV2 | null, a: ExactAction): { readonly v: number | null; readonly src: string } {
  const sel = t?.rows.find((x) => x.action === specOf(a))?.selected ?? null;
  if (t !== null && sel !== null && sel.calls >= t.minCalls && typeof sel.outputTokensPerCall === "number") {
    const pooled = (sel as { pooled?: readonly string[] }).pooled;
    return { v: sel.outputTokensPerCall, src: `${specOf(a)} SWE ${sel.family} mean n=${sel.calls}${pooled === undefined ? "" : ` (pooled over effort-collapsed ${pooled.join(",")})`}` };
  }
  const p = poolTokens(pool, a);
  return { v: p, src: p === null ? `${specOf(a)} unknown (no SWE value, no pool τ² value)` : `${specOf(a)} pool τ² mean (older source)` };
}

/** Per-call output volume of both actions (see PoolCostOptions.realized / realizedPerAction), with the pair monotone check. */
export function realizedPair(pool: ActionPool, current: ExactAction, proposal: ExactAction, opts: PoolCostOptions = {}): { readonly current: number | null; readonly proposal: number | null; readonly source: string } {
  let cur: number | null, prop: number | null, source: string;
  const sc = sweTokens(opts.realized, current), sp = sweTokens(opts.realized, proposal);
  if (opts.realizedPerAction !== undefined && opts.realizedPerActionScope?.applies === false) {
    cur = poolTokens(pool, current); prop = poolTokens(pool, proposal);
    const lab = (a: ExactAction, v: number | null) => (v === null ? `${specOf(a)} unknown (no pool τ² value)` : `${specOf(a)} pool τ² mean`);
    source = `per-action (SWE table not applied: ${opts.realizedPerActionScope.why}; pool τ² only): from ${lab(current, cur)}; to ${lab(proposal, prop)}`;
  } else if (opts.realizedPerAction !== undefined) {
    const t = opts.realizedPerAction;
    const c = sweV2Side(pool, t, current), p = sweV2Side(pool, t, proposal);
    cur = c.v; prop = p.v;
    source = `per-action (${t === null ? "SWE table unavailable" : `SWE ${t.schema.slice(t.schema.lastIndexOf(".") + 1)} ${t.generatedAt.slice(0, 10)} ≥ ${t.minCalls} calls`}, else pool τ²): from ${c.src}; to ${p.src}`;
  } else if (opts.realized != null && sc !== null && sp !== null) { cur = sc; prop = sp; source = `${opts.realized.schema} (SWE dev, ${opts.realized.generatedAt}) median`; }
  else { cur = poolTokens(pool, current); prop = poolTokens(pool, proposal); source = opts.realized != null ? "pool outputTokensPerCall (τ², older source; SWE table lacks one side)" : "pool outputTokensPerCall"; }
  const sameModel = proposal.providerId === current.providerId && proposal.modelId === current.modelId;
  if (opts.requireMonotoneEffortTokens === true && sameModel && cur !== null && prop !== null) {
    const [lo, hi] = EFFORT_LEVELS.indexOf(current.effort) < EFFORT_LEVELS.indexOf(proposal.effort) ? [cur, prop] : [prop, cur];
    if (lo > hi) return { current: null, proposal: null, source: `${source}: non-monotone effort pair ${specOf(current)}=${cur} vs ${specOf(proposal)}=${prop} → unknown` };
  }
  return { current: cur, proposal: prop, source };
}

function outputAmount(pool: ActionPool, a: ExactAction, horizonCalls: number, tokens: number | null, source: string): { readonly amount: CostAmount; readonly note: string } {
  const e = poolEntry(pool, a);
  const spec = specOf(a);
  if (e === null) return { amount: UNKNOWN, note: `${spec} not in pool` };
  if (tokens === null || e.priceOut === null) return { amount: UNKNOWN, note: `${spec} output tokens/price unknown (${source})` };
  const usd = horizonCalls * tokens * e.priceOut / 1_000_000;
  return { amount: Object.freeze({ usd, ms: null, usdUncertainty: 0, msUncertainty: 0 }), note: `${spec} ${horizonCalls}×${tokens} tok × $${e.priceOut}/M (${source})` };
}

export function poolAwareCostInputs(base: BoundaryCostInputs, pool: ActionPool, proposal: ExactAction, current: ExactAction, horizonCalls: number, opts: PoolCostOptions = {}): BoundaryCostInputs {
  const pair = realizedPair(pool, current, proposal, opts);
  const stayOut = outputAmount(pool, current, horizonCalls, pair.current, pair.source);
  const swOut = outputAmount(pool, proposal, horizonCalls, pair.proposal, pair.source);
  const sameModel = proposal.providerId === current.providerId && proposal.modelId === current.modelId;
  const notes = `pool output: stay ${stayOut.note}; switch ${swOut.note}`;
  if (!sameModel) {
    return {
      stayCost: { ...base.stayCost, output: stayOut.amount },
      switchCostExcludingColdPrefill: { ...base.switchCostExcludingColdPrefill, output: swOut.amount },
      coldPrefill: { ...base.coldPrefill, source: `${base.coldPrefill.source}; ${notes}` },
    };
  }
  const caches = [poolEntry(pool, current)?.effortSwitchCache ?? "unknown", poolEntry(pool, proposal)?.effortSwitchCache ?? "unknown"];
  const cache = caches.includes("unknown") ? "unknown" : caches.includes("lost") ? "lost" : "kept";
  if (cache === "kept") {
    const { uncachedPrefill: _u, ...stayRest } = base.stayCost;
    return {
      stayCost: { ...base.stayCost, output: stayOut.amount },
      switchCostExcludingColdPrefill: { ...stayRest, output: swOut.amount },
      coldPrefill: { kind: "cold", usd: 0, ms: null, usdUncertainty: 0, msUncertainty: 0, source: `same-model effort switch, prompt cache kept (pool effortSwitchCache); ${notes}` },
    };
  }
  if (cache === "lost") {
    return {
      stayCost: { ...base.stayCost, output: stayOut.amount },
      switchCostExcludingColdPrefill: { ...base.switchCostExcludingColdPrefill, output: swOut.amount },
      coldPrefill: { ...base.coldPrefill, source: `same-model effort switch, prompt cache lost (pool effortSwitchCache): rate-card cold prefill; ${base.coldPrefill.source}; ${notes}` },
    };
  }
  return {
    stayCost: { ...base.stayCost, output: stayOut.amount },
    switchCostExcludingColdPrefill: { ...base.switchCostExcludingColdPrefill, output: swOut.amount },
    coldPrefill: { kind: "cold", usd: null, ms: null, usdUncertainty: 0, msUncertainty: 0, source: `same-model effort switch, cache behaviour unknown (pool effortSwitchCache); ${notes}` },
  };
}
