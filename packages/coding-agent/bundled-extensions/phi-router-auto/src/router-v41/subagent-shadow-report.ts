/**
 * Sub-agent shadow report (scripts/subagent-shadow-report.ts): joins each delegated brief to its child run's settled usage
 * and aggregates skill-vs-router agreement, the skill's gateway-card $ per tier and the router pick's card $ at the same
 * token volume (an estimate). Two sources: Phi parent session files (offline replay) and live `subagent_shadow` /
 * `subagent_result` decision-log rows. Outputs aggregates only (no brief text, names or ids). Pure.
 */

import { createHash } from "node:crypto";

import { parseSubagentCall, type SubagentBrief, type SubagentMode } from "./subagent-routing.ts";
import { cardCallUsd, type ColdpointCard } from "./coldpoint-shadow.ts";
import type { SubagentPick, SubagentRelation, SubagentShadowDetail, SubagentSkillSource } from "./subagent-shadow-types.ts";

const PENDING = new Set(["running", "queued", "pending", "starting", "launched"]);

/** One child run as Phi reports it (tool result `details.runs[]` or a `subagent-results` message). */
export interface ChildRun {
  readonly runId: string;
  readonly status: string | null;
  readonly final: boolean;
  /** Applied `provider/model` and thinking level as Phi reports them (null = not reported). */
  readonly model: string | null;
  readonly thinkingLevel: string | null;
  readonly usage: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly turns: number | null } | null;
  readonly phiCostUsd: number | null;
}

export function childRunFrom(r: unknown): ChildRun | null {
  if (r === null || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  const runId = typeof o.runId === "string" ? o.runId : typeof o.id === "string" ? o.id : null;
  if (runId === null) return null;
  const status = typeof o.status === "string" ? o.status : null;
  const u = o.usage as Record<string, unknown> | undefined;
  const b = [u?.input, u?.output, u?.cacheRead, u?.cacheWrite];
  const usage = b.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0)
    ? Object.freeze({ input: b[0] as number, output: b[1] as number, cacheRead: b[2] as number, cacheWrite: b[3] as number, turns: typeof u?.turns === "number" ? u.turns : null }) : null;
  return Object.freeze({
    runId, status, final: status !== null && !PENDING.has(status),
    model: typeof o.model === "string" && o.model.includes("/") ? o.model : null,
    thinkingLevel: typeof o.thinkingLevel === "string" ? o.thinkingLevel : null,
    usage, phiCostUsd: typeof u?.cost === "number" && Number.isFinite(u.cost) && u.cost >= 0 ? u.cost : null,
  });
}

/** One delegated brief from a parent session, joined to its child's final run record (null = never settled in the file). */
export interface Dispatch {
  readonly toolCallId: string;
  readonly mode: SubagentMode;
  /** In memory only; never written by the report. */
  readonly brief: SubagentBrief;
  /** The parent's current model when no model/agent was given (`provider/model:level`, null = unknown). */
  readonly parentModel: string | null;
  readonly runSeen: boolean;
  readonly run: ChildRun | null;
}

export interface ExtractCoverage {
  readonly runCalls: number; readonly manageCalls: number; readonly briefs: number; readonly runsLaunched: number; readonly runsFinal: number;
  readonly runsNeverFinal: number; readonly briefsWithoutRun: number; readonly unmatchedRuns: number; readonly lostNotices: number;
}

/**
 * Phi parent session entries (JSONL objects, file order) → dispatches. A run is tied to its brief at the run call's tool
 * result: by a unique brief name first, else by position when the run count equals the brief count. The run's final record is the last
 * settled one seen anywhere in the file (tool result, `subagent-results` message, or a status call's result), by runId.
 */
export function extractDispatches(entries: Iterable<unknown>): { readonly dispatches: Dispatch[]; readonly coverage: ExtractCoverage } {
  const calls = new Map<string, { mode: SubagentMode | null; briefs: readonly SubagentBrief[]; parentModel: string | null }>();
  const origin = new Map<string, { toolCallId: string; index: number }>();
  const final = new Map<string, ChildRun>();
  const order: { toolCallId: string; briefs: readonly SubagentBrief[]; mode: SubagentMode; parentModel: string | null; runIds: (string | null)[] }[] = [];
  const slots = new Map<string, (typeof order)[number]>();
  let thinking: string | null = null;
  let manageCalls = 0, unmatchedRuns = 0, lostNotices = 0;
  const settle = (runs: unknown) => {
    if (!Array.isArray(runs)) return;
    for (const r of runs) { const c = childRunFrom(r); if (c !== null && c.final) final.set(c.runId, c); }
  };
  for (const e of entries) {
    if (e === null || typeof e !== "object") continue;
    const x = e as Record<string, unknown>;
    if (x.type === "thinking_level_change" && typeof x.thinkingLevel === "string") thinking = x.thinkingLevel;
    if (x.type === "custom_message" && x.customType === "subagent-results") settle((x.details as { runs?: unknown } | undefined)?.runs);
    if (x.type === "custom_message" && x.customType === "subagent-lost") lostNotices += 1;
    const m = x.message as Record<string, unknown> | undefined;
    if (m === undefined || m === null) continue;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const parentModel = typeof m.provider === "string" && typeof m.model === "string" ? `${m.provider}/${m.model}${thinking === null ? "" : `:${thinking}`}` : null;
      for (const c of m.content as Record<string, unknown>[]) {
        if (c?.type !== "toolCall" || c.name !== "subagent" || typeof c.id !== "string") continue;
        const call = parseSubagentCall(c.arguments);
        if (call.kind === "run") {
          calls.set(c.id, { mode: call.mode, briefs: call.briefs, parentModel });
          const slot = { toolCallId: c.id, briefs: call.briefs, mode: call.mode, parentModel, runIds: call.briefs.map((): string | null => null) };
          order.push(slot);
          slots.set(c.id, slot);
        } else { calls.set(c.id, { mode: null, briefs: [], parentModel }); manageCalls += 1; }
      }
    }
    if (m.role === "toolResult" && m.toolName === "subagent" && typeof m.toolCallId === "string") {
      const runs = (m.details as { runs?: unknown } | undefined)?.runs;
      settle(runs);
      const call = calls.get(m.toolCallId);
      const slot = slots.get(m.toolCallId);
      if (call?.mode == null || slot === undefined || !Array.isArray(runs)) continue;
      const rs = runs.map(childRunFrom);
      rs.forEach((r, i) => {
        if (r === null || origin.has(r.runId)) return;
        // A unique brief name first, then the position when the run count equals the brief count.
        const named = (runs[i] as { name?: unknown }).name;
        const byName = typeof named === "string" ? call.briefs.filter((b) => b.name === named) : [];
        const index = byName.length === 1 ? byName[0]!.index : rs.length === call.briefs.length ? i : -1;
        if (index < 0 || slot.runIds[index] !== null) { unmatchedRuns += 1; return; }
        origin.set(r.runId, { toolCallId: m.toolCallId as string, index });
        slot.runIds[index] = r.runId;
      });
    }
  }
  const dispatches: Dispatch[] = [];
  let runsLaunched = 0, runsFinal = 0, briefsWithoutRun = 0;
  for (const o of order) {
    for (const b of o.briefs) {
      const id = o.runIds[b.index] ?? null;
      if (id === null) briefsWithoutRun += 1; else runsLaunched += 1;
      const run = id === null ? null : final.get(id) ?? null;
      if (run !== null) runsFinal += 1;
      dispatches.push(Object.freeze({ toolCallId: o.toolCallId, mode: o.mode, brief: b, parentModel: b.model === null && b.agent === null ? o.parentModel : null, runSeen: id !== null, run }));
    }
  }
  return {
    dispatches,
    coverage: Object.freeze({ runCalls: order.length, manageCalls, briefs: dispatches.length, runsLaunched, runsFinal, runsNeverFinal: runsLaunched - runsFinal, briefsWithoutRun, unmatchedRuns, lostNotices }),
  };
}

/** One brief ready for aggregation: the skill's requested pick, the router's pick, and the joined child run. */
export interface ShadowUnit {
  readonly skill: SubagentPick & { readonly source: SubagentSkillSource };
  readonly router: { readonly spec: string; readonly providerId: string; readonly modelId: string; readonly effort: string; readonly tier: string | null; readonly startKey: string; readonly recognition: string };
  readonly agreement: SubagentShadowDetail["agreement"];
  readonly chars: number;
  readonly run: ChildRun | null;
}

const inc = (m: Record<string, number>, k: string, by = 1) => { m[k] = (m[k] ?? 0) + by; };
const round = (x: number, d = 4) => Math.round(x * 10 ** d) / 10 ** d;
const rate = (k: number, n: number) => (n === 0 ? null : round(k / n, 4));
function quantiles(xs: number[]): { n: number; p25: number | null; p50: number | null; p75: number | null; p90: number | null } {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => (s.length === 0 ? null : s[Math.min(s.length - 1, Math.floor(p * s.length))]!);
  return { n: s.length, p25: q(0.25), p50: q(0.5), p75: q(0.75), p90: q(0.9) };
}

export interface CardPriced { readonly skillUsd: number; readonly routerUsd: number | null; readonly approxTier: boolean }

/**
 * Card $ of the child's settled usage on the model Phi applied, and the same buckets priced on the router's model (same
 * token volume: effort-driven token change, tokenizer differences and cache behaviour are not modelled). One-turn children
 * use the request-wide long tier; multi-turn ones the short tier (buckets sum several calls; approximate).
 */
export function priceRun(card: ColdpointCard | null, run: ChildRun, routerModelKey: string): CardPriced | null {
  if (run.usage === null || run.model === null) return null;
  const tier = run.usage.turns === 1 ? "request_wide" as const : "short" as const;
  const skillUsd = cardCallUsd(card, run.model, run.usage, tier);
  if (skillUsd === null) return null;
  return { skillUsd, routerUsd: cardCallUsd(card, routerModelKey, run.usage, tier), approxTier: tier === "short" };
}

/** Aggregates only: counts, rates, $ sums; no text, names, ids or per-brief rows. */
export function aggregateShadow(units: readonly ShadowUnit[], card: ColdpointCard | null, appliedTier: (run: ChildRun) => string | null = () => null) {
  const bySource: Record<string, number> = {};
  const tierMatrix: Record<string, Record<string, number>> = {};
  const effortRel: Record<string, number> = {}, tierRel: Record<string, number> = {};
  const routerStart: Record<string, number> = {}, routerSpec: Record<string, number> = {}, skillSpec: Record<string, number> = {}, recognition: Record<string, number> = {};
  let exactKnown = 0, exact = 0, modelKnown = 0, sameModel = 0;
  const charsByRouterTier: Record<string, number[]> = {};
  const spend = { runsJoined: 0, runsPriced: 0, runsUnpriced: 0, runsNoRun: 0, approxTierRuns: 0, skillCardUsd: 0, phiCostUsd: 0, phiCostRuns: 0,
    routerCardUsd: 0, routerPricedRuns: 0, skillCardUsdOnRouterPriced: 0 };
  const perSkillTier: Record<string, { briefs: number; runsPriced: number; skillCardUsd: number; routerCardUsdSameVolume: number; routerPricedRuns: number; skillCardUsdOnRouterPriced: number; phiCostUsd: number }> = {};
  const perTierRelation: Record<string, { runsPriced: number; skillCardUsd: number; routerCardUsdSameVolume: number }> = {};
  const perSkillSpec: Record<string, { briefs: number; skillCardUsd: number; runsPriced: number }> = {};
  /** By the tier of what Phi actually ran (run model + thinking level), not what was requested. */
  const perAppliedTier: Record<string, { runsPriced: number; skillCardUsd: number; routerCardUsdSameVolume: number; routerPricedRuns: number; skillCardUsdOnRouterPriced: number }> = {};
  for (const u of units) {
    inc(bySource, u.skill.source);
    const st = u.skill.tier ?? "off_tier_or_unknown";
    const rt = u.router.tier ?? "unknown";
    (tierMatrix[st] ??= {})[rt] = (tierMatrix[st]![rt] ?? 0) + 1;
    inc(effortRel, u.agreement.effort); inc(tierRel, u.agreement.tier);
    inc(routerStart, u.router.startKey); inc(routerSpec, u.router.spec); inc(skillSpec, u.skill.spec ?? "unknown"); inc(recognition, u.router.recognition);
    if (u.agreement.exact !== null) { exactKnown += 1; if (u.agreement.exact) exact += 1; }
    if (u.agreement.sameModel !== null) { modelKnown += 1; if (u.agreement.sameModel) sameModel += 1; }
    (charsByRouterTier[rt] ??= []).push(u.chars);
    const ps = perSkillTier[st] ??= { briefs: 0, runsPriced: 0, skillCardUsd: 0, routerCardUsdSameVolume: 0, routerPricedRuns: 0, skillCardUsdOnRouterPriced: 0, phiCostUsd: 0 };
    ps.briefs += 1;
    const sk = perSkillSpec[u.skill.spec ?? "unknown"] ??= { briefs: 0, skillCardUsd: 0, runsPriced: 0 };
    sk.briefs += 1;
    if (u.run === null) { spend.runsNoRun += 1; continue; }
    spend.runsJoined += 1;
    if (u.run.phiCostUsd !== null) { spend.phiCostUsd += u.run.phiCostUsd; spend.phiCostRuns += 1; ps.phiCostUsd += u.run.phiCostUsd; }
    const p = priceRun(card, u.run, `${u.router.providerId}/${u.router.modelId}`);
    if (p === null) { spend.runsUnpriced += 1; continue; }
    spend.runsPriced += 1; spend.skillCardUsd += p.skillUsd; if (p.approxTier) spend.approxTierRuns += 1;
    ps.runsPriced += 1; ps.skillCardUsd += p.skillUsd;
    sk.runsPriced += 1; sk.skillCardUsd += p.skillUsd;
    const tr = perTierRelation[u.agreement.tier] ??= { runsPriced: 0, skillCardUsd: 0, routerCardUsdSameVolume: 0 };
    const at = perAppliedTier[appliedTier(u.run) ?? "off_tier_or_unknown"] ??= { runsPriced: 0, skillCardUsd: 0, routerCardUsdSameVolume: 0, routerPricedRuns: 0, skillCardUsdOnRouterPriced: 0 };
    at.runsPriced += 1; at.skillCardUsd += p.skillUsd;
    if (p.routerUsd !== null) { at.routerCardUsdSameVolume += p.routerUsd; at.routerPricedRuns += 1; at.skillCardUsdOnRouterPriced += p.skillUsd; }
    if (p.routerUsd !== null) {
      spend.routerCardUsd += p.routerUsd; spend.routerPricedRuns += 1; spend.skillCardUsdOnRouterPriced += p.skillUsd;
      ps.routerCardUsdSameVolume += p.routerUsd; ps.routerPricedRuns += 1; ps.skillCardUsdOnRouterPriced += p.skillUsd;
      tr.runsPriced += 1; tr.skillCardUsd += p.skillUsd; tr.routerCardUsdSameVolume += p.routerUsd;
    }
  }
  const r4 = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? round(v) : v])) as T;
  const top = (m: Record<string, number>, n = 15) => Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n));
  return {
    briefs: units.length,
    skillSource: bySource,
    agreement: {
      exact: { rate: rate(exact, exactKnown), of: exactKnown, unknown: units.length - exactKnown },
      sameModel: { rate: rate(sameModel, modelKnown), of: modelKnown, unknown: units.length - modelKnown },
      effortRelation: effortRel, tierRelation: tierRel,
      tierMatrix: { rows: "skill tier", cols: "router tier", cells: tierMatrix },
    },
    router: { recognition, startKeys: top(routerStart, 30), picks: top(routerSpec) },
    skill: { picks: top(skillSpec) },
    briefChars: Object.fromEntries(Object.entries(charsByRouterTier).map(([k, v]) => [k, quantiles(v)])),
    spend: {
      ...r4(spend),
      routerVsSkillRatio: spend.skillCardUsdOnRouterPriced === 0 ? null : round(spend.routerCardUsd / spend.skillCardUsdOnRouterPriced),
      routerMinusSkillUsd: round(spend.routerCardUsd - spend.skillCardUsdOnRouterPriced),
      estimate: "router $ = the child's own usage buckets priced on the router model's card (same token volume); effort, tokenizer and cache differences not modelled; multi-turn children priced at the short tier (approximate)",
      perSkillTier: Object.fromEntries(Object.entries(perSkillTier).map(([k, v]) => [k, r4(v)])),
      perTierRelation: Object.fromEntries(Object.entries(perTierRelation).map(([k, v]) => [k, r4(v)])),
      perAppliedTier: Object.fromEntries(Object.entries(perAppliedTier).map(([k, v]) => [k, r4(v)])),
      perSkillSpec: Object.fromEntries(Object.entries(perSkillSpec).sort((a, b) => b[1].skillCardUsd - a[1].skillCardUsd).slice(0, 15).map(([k, v]) => [k, r4(v)])),
    },
  };
}

/** Live decision-log rows → units: `subagent_shadow` details joined to `subagent_result` rows by childKey (else unjoined). */
export function unitsFromLogRows(rows: Iterable<unknown>): { readonly units: ShadowUnit[]; readonly coverage: { shadowRows: number; resultRows: number; joined: number; resultsWithoutChildKey: number; resultsUnmatched: number } } {
  const shadows = new Map<string, SubagentShadowDetail>();
  const results = new Map<string, ChildRun>();
  let resultRows = 0, noKey = 0;
  for (const r of rows) {
    const o = r as { kind?: unknown; control?: unknown; detail?: Record<string, unknown> };
    if (o?.kind !== "control" || o.detail === undefined) continue;
    if (o.control === "subagent_shadow") shadows.set(String((o.detail as { child?: { childKey?: unknown } }).child?.childKey), o.detail as unknown as SubagentShadowDetail);
    if (o.control === "subagent_result") {
      resultRows += 1;
      const d = o.detail;
      if (typeof d.childKey !== "string") { noKey += 1; continue; }
      const [model, level] = typeof d.applied === "string" ? splitApplied(d.applied) : [null, null];
      const u = d.usage as ChildRun["usage"] | undefined;
      results.set(d.childKey, Object.freeze({ runId: String(d.runId ?? d.childKey), status: typeof d.status === "string" ? d.status : null, final: true, model, thinkingLevel: level,
        usage: u ?? null, phiCostUsd: typeof d.costUsd === "number" ? d.costUsd : null }));
    }
  }
  const units: ShadowUnit[] = [];
  let joined = 0;
  for (const [key, d] of shadows) {
    const run = results.get(key) ?? null;
    if (run !== null) joined += 1;
    units.push({ skill: d.skill, router: { spec: d.router.spec!, providerId: d.router.providerId!, modelId: d.router.modelId!, effort: d.router.effort!, tier: d.router.tier, startKey: d.router.startKey, recognition: d.router.recognition },
      agreement: d.agreement, chars: d.features.chars, run });
  }
  return { units, coverage: { shadowRows: shadows.size, resultRows, joined, resultsWithoutChildKey: noKey, resultsUnmatched: [...results.keys()].filter((k) => !shadows.has(k)).length } };
}

/** `provider/model:level` (Phi applied spec; `unknown` parts kept) → [model key, level]. */
function splitApplied(s: string): [string | null, string | null] {
  const i = s.lastIndexOf(":");
  const model = i > 0 ? s.slice(0, i) : s;
  const level = i > 0 ? s.slice(i + 1) : null;
  return [model.includes("/") && !model.startsWith("unknown") ? model : null, level === "unknown" ? null : level];
}

/** Session-file label for coverage tables: digest only. */
export const fileDigest = (path: string): string => createHash("sha256").update(path).digest("hex").slice(0, 12);
