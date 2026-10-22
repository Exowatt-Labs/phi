/**
 * Router v6 tiers (human-approved design 2026-10-09): the start table maps (domain, type) to a TIER; the action inside a
 * tier is chosen by a deterministic selection pipeline, never by Jev (Jev only reads visible facts: type and traits).
 *
 * selectTieredAction — per tier, in order:
 *   1. hard trait filters (input modality, context window, declared capabilities such as toolUse / multilingual / web);
 *      a requirement no member of ANY tier meets is skipped and logged `unsatisfiable`; one that empties the tier moves
 *      the pick to the next tier up (logged `tier_up`);
 *   2. serving health: members known `down` are removed (all down → kept, logged);
 *   3. continuity: when asked (follow-ups, ladder moves) prefer members of the current model (prompt cache);
 *   4. measured preference: move off the row default only when a member's paired gain over it has a lower confidence
 *      bound ≥ minGainLcb quality points with n ≥ minN (KT ModelRouter fit rule, docs/research/2026-10-09-kt-modelrouter-review.md);
 *   5. the row default (or the tier default) when still a candidate; else the cheapest (priceOut, priceIn, effort, spec).
 * Every step is returned for the decision log (candidates, removed-by, chosen, runner-up).
 *
 * tierLadderPool — the ladder for one task as an ActionPool chain (unique ranks, weakest first): the start tier holds
 * every effort of the started model in that tier (effort-first); a tier above holds its selected action then the same
 * model's higher efforts; a tier below holds the same model's lower efforts then its selected action — so an up move
 * goes effort-first within the current model, then to the next tier's selected action (and down symmetrically).
 * Cross-family moves are allowed. Pure.
 */

import { EFFORT_LEVELS, type ExactAction } from "../contracts/core.ts";
import { formatActionSpec } from "../catalogue/selectable.ts";
import type { ActionPool, PoolEntry } from "./types.ts";
import type { TraitMap } from "./wide-recognition.ts";
import type { Tier, TierMember, WideTypesBundle, WideTypesParams } from "./wide-types.ts";

const spec = formatActionSpec;
const sameModel = (a: ExactAction, b: ExactAction) => a.providerId === b.providerId && a.modelId === b.modelId;
const effortIdx = (a: ExactAction) => EFFORT_LEVELS.indexOf(a.effort);

export interface Requirement {
  readonly trait: string;
  readonly label: string;
  readonly test: (m: TierMember) => boolean;
}

export interface TraitRequirements {
  readonly requirements: readonly Requirement[];
  /** Highest min_tier floor among active traits (tier index), or null. */
  readonly minTierIndex: number | null;
  readonly minTierBy: string | null;
  readonly logged: readonly { readonly trait: string; readonly reason: string }[];
}

/** Active traits → hard requirements, tier floor and log-only notes. `estimatedTokens` null → the window filter is skipped. */
export function traitRequirements(bundle: WideTypesBundle, traits: TraitMap, estimatedTokens: number | null): TraitRequirements {
  const reqs: Requirement[] = [];
  const logged: { trait: string; reason: string }[] = [];
  let minTierIndex: number | null = null;
  let minTierBy: string | null = null;
  const margin = bundle.capabilities.safetyMarginTokens;
  for (const t of bundle.traits.traits) {
    if (traits[t.id]?.value !== true) continue;
    const p = t.policy;
    switch (p.kind) {
      case "require_input_modality": reqs.push({ trait: t.id, label: `input ${p.modality}`, test: (m) => m.capabilities.input.includes(p.modality) }); break;
      case "require_context_window":
        if (estimatedTokens === null) logged.push({ trait: t.id, reason: "estimated tokens unknown: window filter skipped" });
        else reqs.push({ trait: t.id, label: `window ≥ ${estimatedTokens} + ${margin}`, test: (m) => m.capabilities.contextWindow >= estimatedTokens + margin });
        break;
      case "require_capability": reqs.push({ trait: t.id, label: `capability ${p.capability}`, test: (m) => m.capabilities.flags[p.capability] === true }); break;
      case "min_tier": {
        const i = bundle.tiers.tiers.findIndex((x) => x.id === p.tier);
        if (minTierIndex === null || i > minTierIndex) { minTierIndex = i; minTierBy = t.id; }
        break;
      }
      case "log_only": logged.push({ trait: t.id, reason: p.reason }); break;
    }
  }
  return Object.freeze({ requirements: Object.freeze(reqs), minTierIndex, minTierBy, logged: Object.freeze(logged) });
}

export type ServingHealth = (a: ExactAction) => "ok" | "down" | "unknown";

/** Paired gain of `action` over the row default for this start key, in quality points (batch refit output). */
export interface MeasuredPreference { readonly action: string; readonly n: number; readonly gainLcb: number }

export interface SelectionStep {
  readonly step: "tier" | "filter" | "unsatisfiable" | "tier_up" | "health" | "continuity" | "measured" | "default" | "cheapest" | "none";
  readonly detail: string;
  readonly removed?: readonly string[];
  readonly candidates?: readonly string[];
}

export interface Selection {
  readonly tier: string;
  readonly tierIndex: number;
  readonly chosen: ExactAction | null;
  readonly runnerUp: ExactAction | null;
  readonly via: "measured" | "continuity" | "default" | "cheapest" | "none";
  readonly removedBy: Readonly<Record<string, string>>;
  readonly steps: readonly SelectionStep[];
}

export interface SelectInput {
  readonly tierIndex: number;
  /** Row default for this start key (must be in the tier to apply); null → the tier's default. */
  readonly rowDefault: ExactAction | null;
  readonly requirements: readonly Requirement[];
  readonly health?: ServingHealth;
  readonly current?: ExactAction | null;
  readonly preferCurrentModel: boolean;
  readonly measured?: readonly MeasuredPreference[];
  readonly selection: WideTypesParams["selection"];
}

/** Cheapest first: output price, input price, then lower effort (fewer reasoning tokens at the same price), then spec. */
const cheapestFirst = (a: TierMember, b: TierMember) => a.priceOut - b.priceOut || a.priceIn - b.priceIn || effortIdx(a.action) - effortIdx(b.action) || spec(a.action).localeCompare(spec(b.action));

/** Run the pipeline from `tierIndex` upward until a tier keeps a candidate. */
export function selectTieredAction(bundle: WideTypesBundle, input: SelectInput): Selection {
  const tiers = bundle.tiers.tiers;
  const steps: SelectionStep[] = [];
  const removedBy: Record<string, string> = {};
  const allMembers = tiers.flatMap((t) => t.members);
  const active = input.requirements.filter((r) => {
    if (allMembers.some(r.test)) return true;
    steps.push({ step: "unsatisfiable", detail: `${r.trait}: no member of any tier has ${r.label}; filter skipped` });
    return false;
  });
  for (let ti = Math.max(0, input.tierIndex); ti < tiers.length; ti++) {
    const tier: Tier = tiers[ti]!;
    let cands = [...tier.members];
    steps.push({ step: "tier", detail: tier.id, candidates: cands.map((m) => spec(m.action)) });
    for (const r of active) {
      const out = cands.filter((m) => !r.test(m));
      for (const m of out) removedBy[spec(m.action)] = r.trait;
      cands = cands.filter(r.test);
      if (out.length > 0) steps.push({ step: "filter", detail: `${r.trait} (${r.label})`, removed: out.map((m) => spec(m.action)) });
    }
    if (cands.length === 0) {
      steps.push({ step: "tier_up", detail: `${tier.id}: no member meets every requirement` });
      continue;
    }
    if (input.health !== undefined) {
      const down = cands.filter((m) => input.health!(m.action) === "down");
      if (down.length === cands.length) steps.push({ step: "health", detail: "every candidate is down: kept (serving fallback governs)" });
      else if (down.length > 0) {
        for (const m of down) removedBy[spec(m.action)] = "serving_health";
        cands = cands.filter((m) => !down.includes(m));
        steps.push({ step: "health", detail: "down", removed: down.map((m) => spec(m.action)) });
      }
    }
    const def = input.rowDefault !== null && cands.some((m) => spec(m.action) === spec(input.rowDefault!)) ? input.rowDefault
      : cands.some((m) => spec(m.action) === spec(tier.default)) ? tier.default : null;
    const ordered = [...cands].sort(cheapestFirst);
    const done = (chosen: ExactAction, via: Selection["via"]): Selection => {
      const runner = ordered.find((m) => spec(m.action) !== spec(chosen));
      return Object.freeze({ tier: tier.id, tierIndex: ti, chosen, runnerUp: runner?.action ?? null, via, removedBy: Object.freeze(removedBy), steps: Object.freeze(steps) });
    };
    if (input.preferCurrentModel && input.current != null) {
      const cur = input.current;
      const same = cands.filter((m) => sameModel(m.action, cur));
      if (same.length > 0) {
        const exact = same.find((m) => spec(m.action) === spec(cur));
        const pick = exact ?? [...same].sort((a, b) => Math.abs(effortIdx(a.action) - effortIdx(cur)) - Math.abs(effortIdx(b.action) - effortIdx(cur)) || effortIdx(a.action) - effortIdx(b.action))[0]!;
        steps.push({ step: "continuity", detail: `current model ${cur.providerId}/${cur.modelId} kept (prompt cache)` });
        return done(pick.action, "continuity");
      }
    }
    if (def !== null && input.measured !== undefined) {
      const ok = input.measured.filter((p) => p.action !== spec(def) && p.n >= input.selection.minN && p.gainLcb >= input.selection.minGainLcb && cands.some((m) => spec(m.action) === p.action))
        .sort((a, b) => b.gainLcb - a.gainLcb || a.action.localeCompare(b.action));
      if (ok[0] !== undefined) {
        steps.push({ step: "measured", detail: `${ok[0].action}: paired gain LCB ${ok[0].gainLcb} ≥ ${input.selection.minGainLcb} with n ${ok[0].n} ≥ ${input.selection.minN}` });
        return done(cands.find((m) => spec(m.action) === ok[0]!.action)!.action, "measured");
      }
      steps.push({ step: "measured", detail: `no member clears LCB ≥ ${input.selection.minGainLcb} with n ≥ ${input.selection.minN}: keep the default` });
    }
    if (def !== null) {
      steps.push({ step: "default", detail: spec(def) });
      return done(def, "default");
    }
    steps.push({ step: "cheapest", detail: `default removed; cheapest ${spec(ordered[0]!.action)}` });
    return done(ordered[0]!.action, "cheapest");
  }
  steps.push({ step: "none", detail: "no tier at or above the start has an eligible member" });
  return Object.freeze({ tier: tiers[Math.min(Math.max(0, input.tierIndex), tiers.length - 1)]!.id, tierIndex: input.tierIndex, chosen: null, runnerUp: null, via: "none", removedBy: Object.freeze(removedBy), steps: Object.freeze(steps) });
}

export interface LadderPlan {
  /** The chain as an ActionPool (rank = position), entries copied from params.pool. */
  readonly pool: ActionPool;
  readonly chain: readonly string[];
  /** Selected action per tier (null when no member was eligible). */
  readonly perTier: Readonly<Record<string, string | null>>;
}

/**
 * Ladder chain for a task started at `start` (selected in tier `startTier`). Other tiers are selected by the same
 * pipeline (requirements, health; tier defaults; no continuity). Members missing from params.pool are skipped.
 */
export function tierLadderPool(bundle: WideTypesBundle, startTier: number, start: ExactAction, base: Omit<SelectInput, "tierIndex" | "rowDefault" | "current" | "preferCurrentModel">, pool: ActionPool): LadderPlan {
  const tiers = bundle.tiers.tiers;
  const byKey = new Map(pool.map((e) => [spec(e.action), e]));
  const chain: ExactAction[] = [];
  const perTier: Record<string, string | null> = {};
  const ok = (m: TierMember) => base.requirements.every((r) => !tiers.flatMap((t) => t.members).some(r.test) || r.test(m));
  tiers.forEach((tier, ti) => {
    let sel: ExactAction | null;
    if (ti === startTier) sel = start;
    else {
      // Selection restricted to this tier: a tier with no eligible member contributes nothing (no tier_up inside the ladder).
      const s = selectTieredAction(bundle, { ...base, tierIndex: ti, rowDefault: null, current: null, preferCurrentModel: false });
      sel = s.chosen !== null && s.tierIndex === ti ? s.chosen : null;
    }
    perTier[tier.id] = sel === null ? null : spec(sel);
    if (sel === null) return;
    const s = sel;
    const sameEff = tier.members.filter((m) => sameModel(m.action, s) && ok(m)).map((m) => m.action).sort((a, b) => effortIdx(a) - effortIdx(b));
    const seg = ti === startTier ? sameEff
      : ti > startTier ? [s, ...sameEff.filter((a) => effortIdx(a) > effortIdx(s))]
        : [...sameEff.filter((a) => effortIdx(a) < effortIdx(s)), s];
    for (const a of seg) if (!chain.some((c) => spec(c) === spec(a))) chain.push(a);
  });
  const entries: PoolEntry[] = [];
  for (const a of chain) {
    const e = byKey.get(spec(a));
    if (e !== undefined) entries.push(Object.freeze({ ...e, rank: entries.length + 1 }));
  }
  return Object.freeze({ pool: Object.freeze(entries), chain: Object.freeze(entries.map((e) => spec(e.action))), perTier: Object.freeze(perTier) });
}

/**
 * The live Phi registry cannot select some members (e.g. installed exo.65 without a models overlay rejects
 * terra/luna/sol@xhigh): drop them from every tier (integration 2026-10-09, router v6 only). A tier whose default is
 * dropped keeps its declared default id, which then never matches a candidate, so the selection pipeline falls back to
 * the row default or the cheapest remaining member. `emptyTiers` non-empty → the caller fails closed. Pure.
 */
export function withoutUnavailableMembers(bundle: WideTypesBundle, unavailable: ReadonlySet<string>): {
  readonly bundle: WideTypesBundle; readonly dropped: readonly string[]; readonly emptyTiers: readonly string[]; readonly defaultsUnavailable: readonly string[];
} {
  if (unavailable.size === 0) return { bundle, dropped: [], emptyTiers: [], defaultsUnavailable: [] };
  const dropped: string[] = [];
  const emptyTiers: string[] = [];
  const defaultsUnavailable: string[] = [];
  const tiers = bundle.tiers.tiers.map((t): Tier => {
    const members = t.members.filter((m) => {
      const out = unavailable.has(spec(m.action));
      if (out) dropped.push(spec(m.action));
      return !out;
    });
    if (members.length === 0) emptyTiers.push(t.id);
    if (unavailable.has(spec(t.default))) defaultsUnavailable.push(`${t.id}: ${spec(t.default)}`);
    return Object.freeze({ ...t, members: Object.freeze(members) });
  });
  return { bundle: Object.freeze({ ...bundle, tiers: Object.freeze({ ...bundle.tiers, tiers: Object.freeze(tiers) }) }), dropped: Object.freeze(dropped), emptyTiers: Object.freeze(emptyTiers), defaultsUnavailable: Object.freeze(defaultsUnavailable) };
}
