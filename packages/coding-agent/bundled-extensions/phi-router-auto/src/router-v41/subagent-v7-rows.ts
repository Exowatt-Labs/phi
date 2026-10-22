/**
 * Router v7 sub-agent hook glue (docs/spec/router-v7.md §v7.8.4, §v7.8.7, §v7.8.8): the dispatch-time guards applied
 * to a tool_call plan, and the rows a wave logs — the v7 `subagent_start` detail (text-free, fail-closed shape) and the
 * `subagent_shadow` detail in the slice-subagent-shadow schema (scripts/subagent-shadow-report.ts reads it unchanged).
 * Pure. The extension wiring (tool_call / onSubagentSpawn / tool_result subscriptions) is slice S6 (subagent-v7-live.ts glue).
 */

import { costRef } from "./no-raise.ts";
import { briefFeatures as shadowFeatures, EFFORT_ORDER, parseSkillModel } from "./subagent-shadow.ts";
import type { JevSummary } from "./subagent-shadow.ts";
import type { SubagentPick, SubagentRelation, SubagentShadowDetail, SubagentSkillSource } from "./subagent-shadow-types.ts";
import { SUBAGENT_SHADOW_REVISION, SUBAGENT_SHADOW_SCHEMA } from "./subagent-shadow-types.ts";
import {
  bumpContext, bumpOnceDecision, deadlineGuard, depthGuard, expectedWaveCost, turnCapGuard, waveCapGuard, writerOverlapGuard, type BumpLedger, type GuardOutcome,
} from "./subagent-guards.ts";
import { phiArg, planNotes, validateRef, type BriefDecision, type BriefReason, type SubagentPlan, type SubagentPolicyContext } from "./subagent-policy.ts";
import type { SubagentMode } from "./subagent-routing.ts";
import { tierOfAction, tierRank } from "./tier-of-action.ts";
import { resolveModelRef } from "./user-pin.ts";
import type { TierOfActionTable } from "./v7.ts";
import { V7_TIERS, type V7Tier } from "./v7-types.ts";
import { EFFORT_LADDER_REVISION } from "./effort-ladder.ts";
import { V7_AUTHORITY_BASES, V7_PIN_DEFAULT_WHYS, V7_SUBAGENT_BRIEF_REASONS, V7_SUBAGENT_START_SCHEMA, V7_SUBAGENT_START_SCHEMA_V6 } from "./subagent-v7-start-shape.ts";
export { V7_AUTHORITY_BASES, V7_SUBAGENT_BRIEF_REASONS, V7_SUBAGENT_START_SCHEMA, v7SubagentStartShapeError } from "./subagent-v7-start-shape.ts";
export { V7_JEV_LATE_CONTROL, V7_SUBAGENT_ACCOUNTING_CONTROLS, V7_SUBAGENT_START_WITHDRAWN_CONTROL, V7_SUBAGENT_WAVE_UNSETTLED_CONTROL, v7SubagentAccountingShapeError } from "./subagent-v7-start-shape.ts";

export type IndexedOutcome = GuardOutcome & { readonly index: number | null };
const PINNED: ReadonlySet<BriefReason> = new Set<BriefReason>(["pinned_by_command", "pinned_by_user", "pinned_by_selection", "pin_unknown", "user_excluded", "pinned_by_user_default"]);

export interface DispatchGuardInputs {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Expected $ of waves already launched in this parent turn, and realised child card $ so far. */
  readonly turnLaunchedUsd: number;
  readonly turnRealizedUsd: number;
  /** `/router cap` remaining for the session; null = no cap. */
  readonly sessionRemainingUsd: number | null;
  /** The parent's current model as Phi's `provider/model:level` (what an unnamed, unrouted brief inherits); null = unknown. */
  readonly parentAction: string | null;
  /** Previous runs by brief digest (bump-once); absent = no history. */
  readonly bump?: BumpLedger;
}

/** The `provider/model` a brief will run on after the plan (set → the new ref; keep → as written or the parent's). */
function runLine(d: BriefDecision, parentAction: string | null, c: SubagentPolicyContext): string | null {
  const ref = d.apply.kind === "set" ? d.apply.model : d.apply.kind === "keep" && d.requested !== "unknown" ? d.requested : parentAction;
  if (ref === null) return null;
  const r = resolveModelRef(ref, c.aliases);
  return r.kind === "line" ? `${r.providerId}/${r.modelId}` : null;
}

/** Dispatch-time guards over a plan: depth first (a block stops everything), then caps, deadline, overlap and bump-once. */
export function guardSubagentPlan(plan: SubagentPlan, c: SubagentPolicyContext, g: DispatchGuardInputs): { readonly plan: SubagentPlan; readonly outcomes: readonly IndexedOutcome[] } {
  if (plan.kind !== "run" || c.params.subagents === null) return { plan, outcomes: [] };
  const sub = c.params.subagents;
  const outcomes: IndexedOutcome[] = [];
  const wave = (o: GuardOutcome) => outcomes.push({ ...o, index: null });
  const depth = depthGuard(g.env, sub.guards.depth, sub.depthLimit);
  wave(depth);
  if (depth.action === "block") return { plan: { ...plan, block: { reason: depth.reason! } }, outcomes };

  let briefs = [...plan.briefs];
  const timeouts = new Map(plan.timeouts), appends = new Map(plan.taskAppends);
  const setTo = (i: number, spec: string, why: string): boolean => {
    const ref = phiArg(spec);
    if (c.registry === null || !validateRef(ref, c.registry, "router").ok) return false;
    const d = briefs[i]!;
    // a user's or operator's pin (and an undecidable one) is never moved by a guard (S6 review nit N2)
    if (PINNED.has(d.reason)) return false;
    briefs[i] = Object.freeze({ ...d, apply: ref === d.requested ? { kind: "keep" as const } : { kind: "set" as const, model: ref }, steps: Object.freeze([...d.steps, why]) });
    return true;
  };
  const writerOf = (d: BriefDecision) => d.facets.writes_code.value === "yes";
  const actionFor = (t: V7Tier, i: number) => c.params.tiers.subagent[t === "cheap" ? (writerOf(briefs[i]!) ? "cheapWriter" : "cheap") : t];

  // bump-once on a re-dispatch of a failed / rejected / timed-out brief
  if (g.bump !== undefined) {
    briefs.forEach((d, i) => {
      const prev = g.bump!.previous(d.digest, d.name);
      const o = bumpOnceDecision(prev, sub.guards.bumpOnce);
      if (o.code === "none" || o.code === "guard_off") return;
      outcomes.push({ ...o, index: d.index });
      if (o.action === "mutate" && o.tier !== null && setTo(i, actionFor(o.tier, i), o.code) && o.code === "bump_once") {
        appends.set(d.index, bumpContext(prev!.status, prev!.lastOutput ?? ""));
      }
    });
  }

  // per-wave $ cap (block mode may step briefs down toward their hint)
  const lineOf = () => briefs.map((d) => runLine(d, g.parentAction, c));
  const tierOfLine = (d: BriefDecision, line: string | null): V7Tier => {
    if (d.apply.kind === "set") { const t = tierOfAction(c.tierOfAction, costRef(d.apply.model)!).tier; if (t !== "unknown") return t; }
    if (line === null) return d.tier;
    const t = tierOfAction(c.tierOfAction, { ...costRef(line)!, effort: null }).tier;
    return t === "unknown" ? d.tier : t;
  };
  const lines = lineOf();
  const wc = waveCapGuard(briefs.map((d, i) => ({ index: i, line: lines[i]!, role: d.role, tier: tierOfLine(d, lines[i]!), hintTier: d.hint.tier })), sub, sub.guards.waveCap, actionFor);
  wave(wc);
  if (wc.action === "block") return { plan: { ...plan, briefs, block: { reason: wc.reason! } }, outcomes };
  for (const m of wc.downgrades) setTo(m.index, m.to, "wave_cap_downgrade");

  // per-turn and session $ cap
  const tc = turnCapGuard({ waveUsd: expectedWaveCost(lineOf(), sub.costTable).usd, turnLaunchedUsd: g.turnLaunchedUsd, turnRealizedUsd: g.turnRealizedUsd, perTurnUsd: sub.caps.perTurnUsd, sessionRemainingUsd: g.sessionRemainingUsd }, sub.guards.turnCap);
  wave(tc);
  if (tc.action === "block") return { plan: { ...plan, briefs, block: { reason: tc.reason! } }, outcomes };

  // dispatcher deadline per brief
  for (const d of briefs) {
    const o = deadlineGuard(d.timeoutSeconds, sub.caps, sub.guards.deadline);
    outcomes.push({ ...o, index: d.index });
    if (o.set !== null) timeouts.set(d.index, o.set);
  }

  // parallel writers on the same paths
  if (plan.mode === "parallel") {
    const ov = writerOverlapGuard(briefs.map((d) => ({ index: d.index, cwd: d.cwd, writeSet: d.writeSet })), sub.guards.writerOverlap);
    wave(ov);
    if (ov.action === "block") return { plan: { ...plan, briefs, block: { reason: ov.reason! } }, outcomes };
  }
  return { plan: { ...plan, briefs: Object.freeze(briefs), notes: planNotes(briefs), timeouts, taskAppends: appends }, outcomes };
}

// ---------------------------------------------------------------- subagent_start (v7)

// The schema, the closed reason set and the fail-closed shape check live in the leaf module subagent-v7-start-shape.ts (parse.ts
// imports it without this module's import closure); the two reason sets agree at compile time.
const REASONS: readonly BriefReason[] = V7_SUBAGENT_BRIEF_REASONS;
type _ReasonsExact = BriefReason extends (typeof V7_SUBAGENT_BRIEF_REASONS)[number] ? true : never;
const _reasonsExact: _ReasonsExact = true;
void REASONS; void _reasonsExact;
const ID = /^[^\s]{1,200}$/;
const asRef = (s: string | null): string | null => (s === null ? null : ID.test(s) ? s : "invalid_ref");

export interface V7SubagentStartDetail {
  readonly schema: typeof V7_SUBAGENT_START_SCHEMA | typeof V7_SUBAGENT_START_SCHEMA_V6;
  readonly childKey: string;
  readonly index: number;
  readonly mode: SubagentMode;
  readonly shadowOnly: boolean;
  readonly role: string; readonly tier: V7Tier; readonly tierSource: string; readonly rung: string; readonly steps: readonly string[];
  readonly facets: Readonly<Record<string, { readonly value: string; readonly source: string }>>;
  /** What the call said (`unknown` when it named no model). */
  readonly requested: string;
  readonly hint: { readonly source: string; readonly ref: string | null; readonly tier: string | null };
  readonly proposed: string | null;
  /** What the child is requested to run after the hook (shadow: the call as written). */
  readonly applied: string;
  /** What the router would write (equals applied unless shadowOnly). */
  readonly wouldApply: string;
  readonly reason: BriefReason;
  readonly pin: string;
  readonly comparison: { readonly notCostlier: boolean | null; readonly strictlyCheaper: boolean | null; readonly k: number | null; readonly effortR: string | null; readonly effortH: string | null } | null;
  readonly guards: readonly { readonly guard: string; readonly mode: string; readonly code: string; readonly action: string }[];
  readonly noteShown: boolean;
  readonly jevCallIds: readonly string[];
  /** Served identity is never known at spawn (no hook returns it); the subagent_result row carries what Phi reports. */
  readonly served: { readonly model: "unknown"; readonly effort: "unknown" };
  /** Params authority, the authority in effect after the Q11 gate, and the gate's basis (§v7.8.1, §v7.8.3). */
  readonly authority: { readonly declared: string; readonly effective: string; readonly basis: (typeof V7_AUTHORITY_BASES)[number]; readonly gateWhy: string | null };
  /** The basis the router's authority rests on, as its own key (q11_pass | user_override_2026-10-13 | none). */
  readonly authorityBasis: (typeof V7_AUTHORITY_BASES)[number];
  /** Under a refused gate: what `router` authority would have applied (reason, model arg) — a proposal, never applied. */
  readonly underRouter: { readonly reason: BriefReason; readonly wouldApply: string } | null;
  /** The brief's task length and a digest of its name; the text and the name are never logged. */
  readonly briefChars: number;
  readonly nameDigest: string | null;
  readonly agentNamed: boolean;
  /** Jev on this brief: ok | partial | unavailable | off | egress_refused, with the tier probabilities when answered. */
  readonly jev: { readonly status: string; readonly tierProbabilities: Readonly<Record<string, number>> | null };
  /** Log only (§v7.8.3 amendment 2026-10-13, option ii): the user's messages name a directive model; never applied to an unnamed brief. */
  readonly userNamedModelPresent: boolean;
  /** The single candidate's tier (no text); null = none or several. */
  readonly userNamedTier: V7Tier | "unknown" | null;
  /** v4: which detector the session's pins rest on and how many user messages each source decided (no text). */
  readonly pinDetector: V7PinDetectorSummary;
  /** v5: the parent's action tier when `applied` is `unknown` (the child inherits a model the router did not write); else null. */
  readonly parentTier: V7Tier | "unknown" | null;
  /** v6 (§v7.5.3): the effort-ladder rung, the ladder decision's would-apply (log: never applied) and the tier-action baseline. */
  readonly effort?: V7SubagentEffortDetail | { readonly revision: string; readonly mode: "log" | "apply"; readonly error: "ladder_error" };
}
export interface V7SubagentEffortDetail {
  readonly revision: string; readonly mode: "log" | "apply"; readonly role: string; readonly selector: string; readonly source: string;
  readonly ladder: readonly string[]; readonly anchor: string; readonly rung: string; readonly collapsed: boolean; readonly check: string;
  readonly wouldApply: string; readonly reason: BriefReason; readonly baseline: { readonly wouldApply: string; readonly reason: BriefReason }; readonly differs: boolean;
}
export interface V7PinDetectorSummary {
  readonly revision: "user-pin/v1" | "user-pin-jev/v2";
  readonly jev: number; readonly twin: number; readonly failsafe: number;
  /** Jev detector only: why the sub-agent default does or does not apply (null under the lexical detector). */
  readonly defaultWhy: (typeof V7_PIN_DEFAULT_WHYS)[number] | null;
}
/** The lexical detector alone (pinDetector.jev absent): no per-message sources, never a default. */
export const LEXICAL_PIN_SUMMARY: V7PinDetectorSummary = Object.freeze({ revision: "user-pin/v1", jev: 0, twin: 0, failsafe: 0, defaultWhy: null });

export interface V7StartExtras {
  readonly authority: V7SubagentStartDetail["authority"];
  readonly underRouter: BriefDecision | null;
  readonly briefChars: number;
  readonly nameDigest: string | null;
  readonly agentNamed: boolean;
  readonly jev: V7SubagentStartDetail["jev"];
  /** Absent = the lexical detector alone. */
  readonly pinDetector?: V7PinDetectorSummary;
  /** Absent = params.v7.effort absent or off (a v5 row). */
  readonly effort?: BriefEffortPlanLike;
}
/** subagent-v7-live.ts BriefEffortPlan (structural, to keep this module's imports one-way). */
export type BriefEffortPlanLike = { readonly mode: "log" | "apply"; readonly ladder: BriefDecision; readonly baseline: BriefDecision } | { readonly mode: "log" | "apply"; readonly error: "ladder_error" };
const wouldOf = (d: BriefDecision): string => (d.apply.kind === "set" ? d.apply.model : d.apply.kind === "drop" ? "unknown" : d.hint.source === "brief_model" ? d.hint.ref! : "unknown");

export function v7SubagentStartDetail(i: { readonly decision: BriefDecision; readonly mode: SubagentMode; readonly toolCallId: string; readonly shadowOnly: boolean; readonly outcomes: readonly IndexedOutcome[]; readonly jevCallIds: readonly string[]; readonly extras: V7StartExtras }): V7SubagentStartDetail {
  const d = i.decision;
  const x = i.extras;
  const would = wouldOf(d);
  const asWritten = d.hint.source === "brief_model" ? d.hint.ref! : "unknown";
  const applied = asRef(i.shadowOnly ? asWritten : would)!;
  return Object.freeze({
    schema: V7_SUBAGENT_START_SCHEMA, childKey: `${i.toolCallId}#${d.index}`, index: d.index, mode: i.mode, shadowOnly: i.shadowOnly,
    role: d.role, tier: d.tier, tierSource: d.tierSource, rung: d.rung, steps: d.steps,
    facets: Object.fromEntries(Object.entries(d.facets).map(([k, v]) => [k, { value: v.value, source: v.source }])),
    requested: asRef(asWritten)!, hint: { source: d.hint.source, ref: asRef(d.hint.ref), tier: d.hint.tier }, proposed: d.proposed,
    applied, wouldApply: asRef(would)!, reason: d.reason,
    pin: d.pin.kind === "pin_unknown" ? `pin_unknown:${d.pin.cause}` : d.pin.kind,
    comparison: d.comparison === null ? null : { notCostlier: d.comparison.notCostlier, strictlyCheaper: d.comparison.strictlyCheaper, k: d.comparison.k, effortR: d.comparison.effortR, effortH: d.comparison.effortH },
    guards: i.outcomes.filter((o) => o.index === null || o.index === d.index).map((o) => ({ guard: o.guard, mode: o.mode, code: o.code, action: o.action })),
    // the default's note is one per call (planNotes), not on the brief: it is shown whenever the default was applied (review E5)
    noteShown: (d.note !== null || (d.reason === "pinned_by_user_default" && d.apply.kind === "set")) && !i.shadowOnly, jevCallIds: [...i.jevCallIds], served: { model: "unknown" as const, effort: "unknown" as const },
    authority: { ...x.authority }, authorityBasis: x.authority.basis,
    underRouter: x.underRouter === null ? null : { reason: x.underRouter.reason, wouldApply: asRef(wouldOf(x.underRouter))! },
    briefChars: x.briefChars, nameDigest: x.nameDigest, agentNamed: x.agentNamed, jev: { status: x.jev.status, tierProbabilities: x.jev.tierProbabilities === null ? null : { ...x.jev.tierProbabilities } },
    userNamedModelPresent: d.userNamedModelPresent, userNamedTier: d.userNamedTier, pinDetector: { ...(x.pinDetector ?? LEXICAL_PIN_SUMMARY) },
    parentTier: applied === "unknown" ? d.parentTier : null,
    ...effortDetail(x.effort),
  });
}

/** The v6 schema and `effort` block when the brief has an effort plan whose ladder decision carries its rung; else nothing (v5). */
function effortDetail(e: BriefEffortPlanLike | undefined): { schema?: typeof V7_SUBAGENT_START_SCHEMA_V6; effort?: NonNullable<V7SubagentStartDetail["effort"]> } {
  if (e !== undefined && "error" in e) return { schema: V7_SUBAGENT_START_SCHEMA_V6, effort: Object.freeze({ revision: EFFORT_LADDER_REVISION, mode: e.mode, error: e.error }) };
  const r = e?.ladder.effort;
  if (e === undefined || r === undefined) return {};
  const would = asRef(wouldOf(e.ladder))!, base = asRef(wouldOf(e.baseline))!;
  return {
    schema: V7_SUBAGENT_START_SCHEMA_V6,
    effort: Object.freeze({ revision: EFFORT_LADDER_REVISION, mode: e.mode, role: r.role, selector: r.selector, source: r.source, ladder: [...r.ladder], anchor: r.anchor, rung: r.rung,
      collapsed: r.collapsed, check: r.check, wouldApply: would, reason: e.ladder.reason, baseline: Object.freeze({ wouldApply: base, reason: e.baseline.reason }), differs: would !== base }),
  };
}

// ---------------------------------------------------------------- subagent_shadow (slice-subagent-shadow schema)

const rel = (a: number, b: number): SubagentRelation => (a < 0 || b < 0 ? "unknown" : a === b ? "same" : b > a ? "router_higher" : "router_lower");

/** A v7 decision as a `subagent_shadow` detail: the requested pick next to the router's pick; applied is always false. */
export function v7SubagentShadowDetail(i: {
  readonly decision: BriefDecision; readonly task: string; readonly model: string | null; readonly agent: string | null; readonly mode: SubagentMode; readonly toolCallId: string;
  readonly parent: SubagentShadowDetail["parent"]; readonly parentModel: string | null; readonly tierOfAction: TierOfActionTable; readonly jev: JevSummary; readonly control: string | null; readonly computeMs: number;
}): SubagentShadowDetail {
  const d = i.decision;
  const source: SubagentSkillSource = i.model !== null ? "explicit_model" : i.agent !== null ? (d.hint.source === "agent_model" ? "agent_model" : "agent_model_unknown") : "inherit_parent";
  const spec = source === "explicit_model" ? i.model : source === "agent_model" ? d.hint.ref : source === "inherit_parent" ? i.parentModel : null;
  const parsed = spec === null ? { spec: null, providerId: null, modelId: null, effort: null } : parseSkillModel(spec);
  const skillTier = parsed.providerId === null || parsed.modelId === null ? null
    : tierOfAction(i.tierOfAction, { providerId: parsed.providerId, modelId: parsed.modelId, effort: parsed.effort as never }).tier;
  const skill: SubagentPick = { ...parsed, tier: skillTier === null || skillTier === "unknown" ? null : skillTier };
  const pick = costRef(d.proposed ?? d.pick)!;
  const routerTier = tierOfAction(i.tierOfAction, pick).tier;
  const sameModel = skill.providerId === null || skill.modelId === null ? null : `${skill.providerId}/${skill.modelId}` === `${pick.providerId}/${pick.modelId}`;
  const applyCode = d.apply.kind === "set" ? `set:${d.apply.model}` : d.apply.kind;
  return Object.freeze({
    schema: SUBAGENT_SHADOW_SCHEMA, revision: SUBAGENT_SHADOW_REVISION, applied: false as const,
    parent: Object.freeze({ ...i.parent }),
    child: Object.freeze({ toolCallId: i.toolCallId, index: d.index, mode: i.mode, childKey: `${i.toolCallId}#${d.index}`, agentNamed: i.agent !== null }),
    skill: Object.freeze({ ...skill, source }),
    router: Object.freeze({
      spec: `${pick.providerId}/${pick.modelId}@${pick.effort}`, providerId: pick.providerId, modelId: pick.modelId, effort: pick.effort!, tier: routerTier === "unknown" ? null : routerTier,
      startKey: `v7:${d.role}:${d.tier}`, via: d.reason, type: d.role, domain: null, recognition: d.tierSource === "jev" ? "jev" as const : "signals" as const, signalsVia: "v7-deterministic",
      reason: `${d.reason} apply=${applyCode} steps=${d.steps.join(",") || "none"}`.slice(0, 300),
    }),
    agreement: Object.freeze({
      sameModel, exact: sameModel === null ? null : !sameModel ? false : skill.effort === null ? null : skill.effort === pick.effort,
      effort: skill.effort === null ? "unknown" : rel(EFFORT_ORDER.indexOf(skill.effort as never), EFFORT_ORDER.indexOf(pick.effort as never)),
      tier: skill.tier === null || routerTier === "unknown" ? "unknown" : rel(tierRank(skill.tier as V7Tier), tierRank(routerTier)),
    }),
    features: shadowFeatures(i.task, Object.fromEntries(Object.entries(d.facets).map(([k, v]) => [k, { value: v.value === "yes", source: v.source }])) as never),
    jev: Object.freeze({ ...i.jev, outcomes: [...i.jev.outcomes] }),
    control: i.control,
    computeMs: i.computeMs,
  });
}

