/**
 * Router v7 turn engine (docs/spec/router-v7.md §v7.4 D1, §v7.5 D2, §v7.5.1 facets, §v7.5.2 D2c, §v7.6 D3, §v7.7 holds).
 * Pure decisions (`decideTurn`, `decideCompaction`, `inheritedDefaultGuardV7`, `inferCompaction`) from facts, Jev answers
 * (or their absence) and params; `runTurn` / `runCompaction` add the one concurrent Jev wave (tier-choice.ts askWave) in
 * front. The engine proposes; applying, read-back and rows are the extension's (slice S3). A policy error never blocks a
 * turn: it stays on the current action (`policy_error`).
 */

import { parseActionSpec } from "../catalogue/selectable.ts";
import type { JevClient, JevStateValue } from "../layers/jev/client.ts";
import type { CacheStateResult } from "./cache-state.ts";
import { sameServed } from "./effort-collapse.ts";
import { EFFORT_LADDER_REVISION, mainRung, type MainRungFact, type RungCheck } from "./effort-ladder.ts";
import type { PriceVector } from "./ev-switching.ts";
import { CODE_FLOOR_FACET, FACET_YES_ABOVE, hasWriteVerb, priorWorkTwin, resolveFacet, resolveInvolvesCode, riskyTwin, type FacetJev, type FacetValue, type MainFacet } from "./facets.ts";
import type { StartOrigin } from "./live-ab-types.ts";
import { turnCues, turnCuesExplicit } from "./new-question-facts.ts";
import { parseRemainingCallsTable, type CostComparison, type RemainingCallsTable, type SwitchCostRecord } from "./switch-cost.ts";
import type { TargetWindowCheck, TargetWindowGate } from "./target-window.ts";
import { argmaxTier, askWave, averageRotations, facetQuestion, relationQuestions, tierQuestions, type SingleQuestion, type WaveOutcome, type WaveRequest } from "./tier-choice.ts";
import { modelKeyOf, tokenRatioK, type TokenRatioParams } from "./token-ratio.ts";
import type { JevCallLog } from "./types.ts";
import { assertV7TierOrderByTierOfAction, parseTierOfActionTable, type TierOfActionTable } from "./v7.ts";
import { V7_DECLARED_JEV_TIER_FLOOR, V7_TIERS, type V7EffortMainStage, type V7EffortSelector, type V7Params, type V7Tier } from "./v7-types.ts";

export const TURN_ENGINE_REVISION = "turn-engine/v1" as const;

// ---------------------------------------------------------------- inputs

export interface SimpleFact { readonly fired: boolean; readonly why: string }
export interface TurnMessage {
  /** The newest human-authored message (raw; envelopes are stripped before Jev sees it). */
  readonly text: string;
  readonly attachments: number;
  readonly firstOfSession: boolean;
  /**
   * A `/` command, a steer during a running request, or a restore: not a decision point (§v7.4 rule 2). The v7 extension no
   * longer produces "command" (a command Phi consumes never reaches before_agent_start); kept for other callers.
   */
  readonly notDecisionPoint: null | "command" | "steer" | "restore";
  readonly previous: { readonly user: string; readonly assistant: string } | null;
  /** Idle time since the last served call (null = unknown). */
  readonly idleMs: number | null;
  /**
   * A later answer through the user channel in the same Phi step (params.v7.userChannel, §v7.4.1): the step's first answer
   * already decided the relation, so this one is a follow-up of the task in force (no Q-REL) and is reassessed as one.
   */
  readonly laterAnswer?: boolean;
}
export interface V7TaskState {
  readonly tier: V7Tier;
  /** The task tier's resolved action. */
  readonly tierAction: string;
  /** The task's opening message (last params.v7.question.inputChars characters). */
  readonly opening: string;
  /** A one-turn action applied for the current turn (simple question / quick-question cap); null = none. */
  readonly oneTurn: { readonly action: string; readonly reason: "simple_question" | "quick_question_cap" } | null;
  /** involves_code of the task under jevTierFloorScope involves_code: `yes` latches for the task; absent = unknown. */
  readonly involvesCode?: "yes" | "no";
  /** Follow-up user turns since the task's last up move (0 = this turn moved up); absent = none (switches.turnReassess cooldown). */
  readonly turnsSinceUp?: number;
}
export interface TurnHold { readonly kind: "user_pin" | "manual_task"; readonly action: string }
export interface TurnTools {
  /** No-raise comparison `from → to` (switch-cost.ts compareNoRaise with card prices and token ratios). */
  readonly compare: (from: string, to: string) => CostComparison;
  /** switch-cost/v1 check `from → to` with the live context and calls so far (switch-cost.ts switchCostCheck). */
  readonly switchCost: (from: string, to: string) => SwitchCostRecord;
  /** Context-fit gate (target-window.ts); null = not checked. */
  readonly windowGate: TargetWindowGate | null;
  /** Registry context window of an action (null = unknown). */
  readonly windowOf: (action: string) => number | null;
  /** Selectable in the live Phi registry. */
  readonly selectable: (action: string) => boolean;
  readonly tierOfAction: (action: string) => V7Tier | "unknown";
  /**
   * The live registry lists the action's model with its effort in `supportedEfforts` (§v7.5.3): true / false, null = the
   * registry is unreadable. Absent = null: an effort-ladder rung is used only when verified, else the anchor.
   */
  readonly effortSupported?: (action: string) => boolean | null;
}
export interface TurnInput {
  readonly params: V7Params;
  readonly message: TurnMessage;
  /** The action applied now (provider/model@effort), null = unknown. */
  readonly current: string | null;
  readonly task: V7TaskState | null;
  readonly hold: TurnHold | null;
  readonly cache: CacheStateResult;
  /** Simple-question fact of the message (signals v7 simpleQuestionCheck, chit-chat included); null = not computed. */
  readonly simpleQuestion: SimpleFact | null;
  readonly tools: TurnTools;
}

export type UnavailableWhy = "timeout" | "error" | "breaker" | "off" | "redaction" | "invalid_reply";
export type JevPart =
  | { readonly status: "ok"; readonly probabilities: Readonly<Record<string, number>>; readonly valid: number; readonly invalid: readonly string[] }
  | { readonly status: "unavailable"; readonly why: UnavailableWhy; readonly detail: string }
  | { readonly status: "not_asked" };
export interface TurnAnswers {
  readonly relation: JevPart;
  /** Q-TIER on the newest message (new-task input). */
  readonly tier: JevPart;
  /** Q-TIER on the task opening + current message (cold re-pick / compaction input). */
  readonly repickTier: JevPart;
  readonly facets: Partial<Record<MainFacet, FacetJev>>;
  /** involves_code on the newest message (floor scope involves_code); null = not asked. */
  readonly involvesCode: FacetJev | null;
  readonly calls: readonly JevCallLog[];
}
const NOT_ASKED: JevPart = Object.freeze({ status: "not_asked" });
export const NO_ANSWERS: TurnAnswers = Object.freeze({ relation: NOT_ASKED, tier: NOT_ASKED, repickTier: NOT_ASKED, facets: Object.freeze({}), involvesCode: null, calls: Object.freeze([]) });

// ---------------------------------------------------------------- outputs

export type PickReason = "jev_argmax" | "jev_cheap_floored" | "jev_cheap_no_code" | "jev_cheap_code_unfloored" | "default_unavailable";
export type TurnReason = PickReason
  | "simple_question" | "quick_question_cap" | "one_turn_return" | "code_floor_up" | "jev_reassess_up" | "jev_reassess_down" | "reassess_down_held" | "reassess_down_cooldown" | "user_hold" | "stay_warm" | "cold_repick" | "cold_repick_off"
  | "warm_new_task_held" | "unknown_cache_held" | "compaction_repick" | "not_decision_point" | "turn_routing_off" | "policy_error";

export interface TierPick {
  readonly pickReason: PickReason;
  readonly probabilities: Readonly<Record<string, number>> | null;
  /** argmax before any floor (null without Jev). */
  readonly rawTier: V7Tier | null;
  readonly runnerUp: V7Tier | null;
  readonly margin: number | null;
  /** The task tier: argmax → Jev floor → risk floor (or the default). */
  readonly taskTier: V7Tier;
  readonly taskAction: string | null;
  /** Tier of the turn's action after the window / registry clamps (null = the simple-question action or none). */
  readonly resolvedTier: V7Tier | null;
  readonly turnAction: string | null;
  readonly oneTurn: V7TaskState["oneTurn"];
  readonly facets: Partial<Record<MainFacet, FacetValue>>;
  /** risk_floor, tier_window_ineligible, compaction_window_ineligible, router_v7_tier_unavailable, window_unknown, simple_question_ineligible. */
  readonly flags: readonly string[];
  readonly windowChecks: readonly TargetWindowCheck[];
  /** The effort-ladder rung of the task action (§v7.5.3; ladder runs only). */
  readonly effort?: MainRungFact;
}
export interface TurnRelationResult {
  readonly value: "new_task" | "follow_up";
  readonly source: "jev" | "cues" | "first_turn" | "later_answer";
  readonly pNewTask: number | null;
  /** Correction reading: an outcome proxy only. */
  readonly correction: boolean;
  readonly why: string;
}
export interface TurnDecision {
  readonly revision: typeof TURN_ENGINE_REVISION;
  readonly kind: "turn_start" | "turn_stay" | "turn_repick" | "compaction_shadow" | "none";
  readonly reason: TurnReason;
  readonly trigger: "cold" | "compaction" | null;
  readonly relation: TurnRelationResult | null;
  readonly cache: CacheStateResult;
  readonly pick: TierPick | null;
  readonly from: string | null;
  readonly proposed: string | null;
  /** Apply `proposed` at the boundary (the extension applies, reads back and logs applied / served). */
  readonly apply: boolean;
  readonly costComparison: CostComparison | null;
  readonly switchCost: SwitchCostRecord | null;
  readonly task: V7TaskState | null;
  /** A task-scoped manual selection ended at this new task (one-time notice). */
  readonly holdEnded: boolean;
  /** Jev was needed for the tier and was unavailable (`turn_default` row). */
  readonly default: { readonly why: UnavailableWhy; readonly tier: V7Tier } | null;
  readonly note: string | null;
  readonly warnings: readonly string[];
  readonly jevCalls: readonly JevCallLog[];
  readonly compaction?: { readonly runInProgress: boolean; readonly willRetry: boolean; readonly reason: string; readonly mode: "repick" | "shadow" };
  /** The floor-scope fact of this decision (null under jevTierFloorScope `all`, or when no decision was made). */
  readonly codeFloor: CodeFloorFact | null;
  /** Per-prompt reassessment of a follow-up (switches.turnReassess, Q-TIER answered); absent when not evaluated. */
  readonly reassess?: ReassessFact;
  /** The effort-ladder fact (§v7.5.3; params.v7.effort log or apply); absent when the section is absent (off). */
  readonly effort?: EffortTurnFact | EffortTurnError;
  readonly error?: string;
}

/** Closed error codes of a ladder run that threw (the decision is the tier-action baseline). */
export const EFFORT_ERRORS = ["ladder_error"] as const;
/** A ladder run threw (log or apply): the row carries this instead of the fact, and the decision is exactly the `off` decision. */
export interface EffortTurnError { readonly revision: typeof EFFORT_LADDER_REVISION; readonly mode: "log" | "apply"; readonly error: (typeof EFFORT_ERRORS)[number] }
/** A ladder run's decision: the internal rung of a decision with no pick (code_floor_up), folded into `effort` by withEffort. */
type LadderDecision = TurnDecision & { readonly rung?: MainRungFact };

/**
 * The effort-ladder fact of a decision point (§v7.5.3 Rows). `stage` / `selector` / `rung` describe what the declared table
 * picks (`follow_up` and `held` keep the action in force: selector `keep`, no rung); `proposed`, `wantApply`, `reason` are the
 * ladder decision (in `log` mode a counterfactual: nothing of it is applied); `baseline` is the same decision point with the
 * tier action only (effort routing off); `differs` = the two disagree on what to propose or apply.
 */
export interface EffortTurnFact {
  readonly revision: typeof EFFORT_LADDER_REVISION;
  readonly mode: "log" | "apply";
  readonly stage: V7EffortMainStage | "follow_up" | "held";
  readonly selector: V7EffortSelector | "keep";
  readonly source: "jev" | "twin" | "table" | "none";
  readonly leanAbove: number | null;
  readonly tier: V7Tier | null;
  readonly ladder: readonly string[] | null;
  readonly anchor: string | null;
  readonly rung: string | null;
  readonly collapsed: boolean;
  readonly check: RungCheck | "none";
  readonly proposed: string | null;
  readonly wantApply: boolean;
  readonly reason: TurnReason;
  readonly baseline: { readonly proposed: string | null; readonly wantApply: boolean; readonly reason: TurnReason };
  readonly differs: boolean;
}

/**
 * involves_code as the floor-scope rule used it (§v7.3, user decision 2026-10-13). `value` is the effective task value:
 * this turn's answer, OR'd with the task's latched `yes` on a follow-up, re-pick or compaction (`source: task` when the
 * latch, not this turn's answer, decided). `noul` / `jev` / `jevWhy` describe this turn's own answer (one request:
 * `rotations` 1 when answered, 0 otherwise). `floorApplied`: the floor raised the tier (a pick) or moved it up (follow-up).
 * `wouldFloor`: the main-thread floor is lifted and the declared floor would have raised this code task's tier (audit).
 */
export interface CodeFloorFact {
  readonly scope: "involves_code";
  readonly value: "yes" | "no";
  readonly source: "jev" | "failsafe" | "task";
  readonly noul: number | null;
  readonly jev: "ok" | "unavailable" | "not_asked";
  readonly jevWhy: string | null;
  readonly rotations: number;
  readonly taskBefore: "yes" | "no" | null;
  readonly floorApplied: boolean;
  readonly wouldFloor: boolean;
}

/**
 * The per-prompt reassessment (§v7.5 amendment 2026-10-13): this turn's Q-TIER picks against the reference tier (`basis`:
 * the action in force, or the task tier while a one-turn action is in force or the action's tier is unknown). `direction` up
 * (applied, never cost-gated), down (context pick only; switch-cost gated; held, in cooldown, or logged only when
 * `downEnabled` is false) or same; `source` = which answer the move or comparison used (newest message alone or task
 * context); `turnsSinceUp` counts follow-up turns since the task's last up move or opening pick (null = none recorded);
 * `cooldown` = a down move withheld by the anti-flap rule.
 */
export interface ReassessFact {
  readonly direction: "up" | "down" | "same";
  readonly basis: "current_action" | "task";
  readonly fromTier: V7Tier;
  readonly toTier: V7Tier;
  readonly source: "newest" | "context";
  readonly rawTier: V7Tier | null;
  readonly probabilities: Readonly<Record<string, number>> | null;
  readonly contextRawTier: V7Tier | null;
  readonly contextProbabilities: Readonly<Record<string, number>> | null;
  readonly downEnabled: boolean;
  readonly turnsSinceUp: number | null;
  readonly cooldown: boolean;
}
/** Anti-flap: no down move within this many user turns after an up move in the task. */
export const REASSESS_DOWN_COOLDOWN = 2;

// ---------------------------------------------------------------- helpers

const RANK: Readonly<Record<V7Tier, number>> = Object.freeze({ cheap: 0, balanced: 1, strong: 2 });
const maxTier = (a: V7Tier, b: V7Tier): V7Tier => (RANK[a] >= RANK[b] ? a : b);
const short = (spec: string): string => spec.slice(spec.indexOf("/") + 1);
const PIN_HINT = "/router use … to pin";

/** Injected context envelopes stripped from a user message before any Jev question (Open SWE `_latest_human_task`). */
const ENVELOPE = /<(system-reminder|system|context|environment_context|user_instructions|attachments?)\b[^>]*>[\s\S]*?<\/\1>/gi;
/** The newest human message, envelopes stripped, last `chars` characters (§v7.5 Inputs). */
export function latestHumanTask(text: string, chars: number): string {
  const t = text.replace(ENVELOPE, "").trim();
  return t.length > chars ? t.slice(t.length - chars) : t;
}
/** Cold re-pick / compaction input: the task's opening message plus the current message, each clipped to half of inputChars. */
export function repickInput(opening: string, current: string, inputChars: number): string {
  const half = Math.floor(inputChars / 2);
  return `[opening]\n${latestHumanTask(opening, half)}\n\n[current]\n${latestHumanTask(current, half)}`;
}

function served(p: V7Params, a: string, b: string): boolean {
  try { return sameServed(p.effortCollapse, parseActionSpec(a), parseActionSpec(b)); } catch { return a === b; }
}

/** Candidate tiers nearest first; on equal distance the higher tier first (quality is never traded for a clamp). */
function tierOrder(t: V7Tier): V7Tier[] {
  const r = RANK[t];
  return [r, r + 1, r - 1, r + 2, r - 2].filter((x) => x >= 0 && x <= 2).map((x) => V7_TIERS[x]!);
}
function oneMAction(p: V7Params): string {
  const model = p.longContext.oneM.slice(p.longContext.oneM.indexOf("/") + 1);
  const g = p.effortCollapse.groups.find((x) => x.modelId === model);
  const strong = parseActionSpec(p.tiers.main.strong);
  return `${p.longContext.oneM}@${g?.canonical ?? (strong.modelId === model ? strong.effort : "medium")}`;
}

interface Resolved { readonly action: string | null; readonly tier: V7Tier | null; readonly flags: readonly string[]; readonly checks: readonly TargetWindowCheck[] }
/**
 * The tier's action after the registry and window checks (§v7.3): primary then alternate; else the nearest eligible tier;
 * else the verified 1M variant. `minWindow` (compaction) makes every candidate with a smaller or unknown window ineligible.
 */
function resolveTier(p: V7Params, tier: V7Tier, tools: TurnTools, minWindow: number | null | undefined): Resolved {
  const flags = new Set<string>(), checks: TargetWindowCheck[] = [];
  const ok = (a: string): boolean => {
    if (!tools.selectable(a)) { flags.add("router_v7_tier_unavailable"); return false; }
    if (minWindow !== undefined) {
      const w = tools.windowOf(a);
      if (minWindow === null || w === null || w < minWindow) { flags.add("compaction_window_ineligible"); return false; }
    }
    if (tools.windowGate !== null) {
      const c = tools.windowGate(parseActionSpec(a));
      checks.push(c);
      if (c.verdict === "exceeds") { flags.add("tier_window_ineligible"); return false; }
      if (c.verdict === "unknown") flags.add("window_unknown");
    }
    return true;
  };
  for (const t of tierOrder(tier)) {
    const m = p.tiers.main;
    for (const a of [m[t], m.alternates[t]].filter((x): x is string => typeof x === "string")) if (ok(a)) return { action: a, tier: t, flags: [...flags], checks };
  }
  const one = oneMAction(p);
  if (ok(one)) return { action: one, tier: "strong", flags: [...flags], checks };
  return { action: null, tier: null, flags: [...flags, "no_eligible_action"], checks };
}

interface PickContext {
  readonly text: string; readonly attachments: number; readonly simple: SimpleFact | null; readonly allowOneTurn: boolean; readonly minWindow?: number | null;
  /** The floor-scope fact (null = scope all: the floor applies to every request). */
  readonly code: CodeFloorFact | null;
  /** Ladder runs only (§v7.5.3): the decision point, so the task action becomes the stage row's rung. */
  readonly stage?: V7EffortMainStage;
}

/**
 * The floor-scope fact (§v7.3; null under scope `all`). `latch` (same task: follow-up, re-pick, compaction): the task's
 * latched `yes` holds whatever this turn says, and with no answer this turn (compaction) the task's value decides.
 */
function codeFactOf(p: V7Params, ic: FacetJev | null, task: V7TaskState | null, latch: boolean): CodeFloorFact | null {
  if (p.jevTierFloorScope.scope !== "involves_code") return null;
  const taskBefore = latch ? task?.involvesCode ?? null : null;
  const own = resolveInvolvesCode(ic);
  let value = own.value, source: CodeFloorFact["source"] = own.source;
  if (taskBefore === "yes" && own.value === "no") { value = "yes"; source = "task"; }
  else if (ic === null && taskBefore !== null) { value = taskBefore; source = "task"; }
  return Object.freeze({ scope: "involves_code" as const, value, source, noul: own.noul, jev: own.jev, jevWhy: own.jevWhy, rotations: own.jev === "ok" ? 1 : 0, taskBefore, floorApplied: false, wouldFloor: false });
}
const withFloor = (c: CodeFloorFact | null, applied: boolean, would = false): CodeFloorFact | null => (c === null ? null : Object.freeze({ ...c, floorApplied: applied, wouldFloor: would }));
/** The main-thread floor is below the declared one (lifted, user decision 2026-10-13). */
const floorLifted = (p: V7Params): boolean => RANK[p.jevTierFloor] < RANK[V7_DECLARED_JEV_TIER_FLOOR];
/** Audit fact of a lifted floor: a code task whose tier the declared floor would have raised. */
const wouldFloorOf = (p: V7Params, c: CodeFloorFact | null, tier: V7Tier): boolean =>
  c !== null && c.value === "yes" && floorLifted(p) && RANK[tier] < RANK[V7_DECLARED_JEV_TIER_FLOOR];
/** The decision's floor-scope fact for a pick (a risk floor that already raised the task tier leaves nothing to audit). */
const pickFloor = (c: CodeFloorFact | null, pick: TierPick): CodeFloorFact | null =>
  withFloor(c, pick.pickReason === "jev_cheap_floored", pick.pickReason === "jev_cheap_code_unfloored" && RANK[pick.taskTier] < RANK[V7_DECLARED_JEV_TIER_FLOOR]);

/** §v7.5 decision rule: argmax (ties cheaper) → Jev tier floor (scoped) → facet rules (quick cap: turn; risk floor: task) → window → registry. */
function pickTier(p: V7Params, part: JevPart, facetsIn: TurnAnswers["facets"], tools: TurnTools, c: PickContext): TierPick {
  let tier: V7Tier, pickReason: PickReason, rawTier: V7Tier | null = null, runnerUp: V7Tier | null = null, margin: number | null = null;
  const probabilities = part.status === "ok" ? part.probabilities : null;
  if (probabilities !== null) {
    const a = argmaxTier(probabilities);
    rawTier = a.tier; runnerUp = a.runnerUp; margin = a.margin;
    tier = a.tier; pickReason = "jev_argmax";
    if (RANK[tier] < RANK[p.jevTierFloor]) {
      // Scope involves_code (user decision 2026-10-13): the floor applies only when the request involves code.
      if (c.code === null || c.code.value === "yes") { tier = p.jevTierFloor; pickReason = "jev_cheap_floored"; }
      else pickReason = "jev_cheap_no_code";
    } else if (c.code !== null && floorLifted(p) && RANK[tier] < RANK[V7_DECLARED_JEV_TIER_FLOOR]) {
      // Main-thread floor lifted (user decision 2026-10-13): the cheap answer is the task tier, code or not.
      pickReason = c.code.value === "yes" ? "jev_cheap_code_unfloored" : "jev_cheap_no_code";
    }
  } else { tier = p.defaultTier; pickReason = "default_unavailable"; }
  const flags: string[] = [];
  const facets: Partial<Record<MainFacet, FacetValue>> = {};
  for (const f of p.facets.main) facets[f] = resolveFacet(f, facetsIn[f] ?? null, f === "risky" ? riskyTwin(c.text) : priorWorkTwin(c.simple));
  let oneTurn: { reason: "simple_question" | "quick_question_cap" } | null = null;
  if (c.allowOneTurn) {
    // Under scope involves_code the lexical simple-question rule is the outage twin only: Jev's tier decides when it answered.
    if (c.simple?.fired === true && (p.jevTierFloorScope.scope === "all" || probabilities === null)) oneTurn = { reason: "simple_question" };
    else if (facets.prior_work_question?.value === "yes" && !hasWriteVerb(c.text) && c.attachments === 0) oneTurn = { reason: "quick_question_cap" };
  }
  if (facets.risky?.value === "yes") { flags.push("risk_floor"); tier = maxTier(tier, "balanced"); oneTurn = null; }
  const task = resolveTier(p, tier, tools, c.minWindow);
  const checks = [...task.checks];
  flags.push(...task.flags);
  // §v7.5.3: in a ladder run the primary tier action becomes the stage row's rung (verified against the live registry).
  const effort = c.stage !== undefined && p.effort !== null && task.action !== null && task.tier !== null
    ? mainRung(p.effort, { stage: c.stage, tier: task.tier, action: task.action, primary: p.tiers.main[task.tier], probabilities, supported: (a) => tools.effortSupported?.(a) ?? null })
    : undefined;
  const taskAction = effort?.rung ?? task.action;
  let turnAction = taskAction, resolvedTier = task.tier, one: V7TaskState["oneTurn"] = null;
  if (oneTurn?.reason === "simple_question") {
    const a = p.simpleQuestionAction;
    const g = tools.windowGate === null ? null : tools.windowGate(parseActionSpec(a));
    if (g !== null) checks.push(g);
    if (tools.selectable(a) && g?.verdict !== "exceeds") { turnAction = a; resolvedTier = null; one = { action: a, reason: "simple_question" }; }
    else flags.push("simple_question_ineligible");
  } else if (oneTurn?.reason === "quick_question_cap") {
    // The cap respects the Jev tier floor (§v7.3: only the simple-question rule goes cheap while the floor is above cheap).
    const capTier = maxTier("cheap", p.jevTierFloor);
    if (capTier !== "cheap") flags.push("quick_question_cap_floored");
    const q = resolveTier(p, capTier, tools, c.minWindow);
    checks.push(...q.checks);
    if (q.action !== null) { turnAction = q.action; resolvedTier = q.tier; one = { action: q.action, reason: "quick_question_cap" }; }
  }
  if (one !== null && taskAction !== null && served(p, one.action, taskAction)) { one = null; turnAction = taskAction; resolvedTier = task.tier; }
  // Audit of the lifted main-thread floor: only a cap that actually applies would have been floored (§v7.5.1 amendment).
  if (one?.reason === "quick_question_cap" && floorLifted(p)) flags.push("quick_question_cap_would_floor");
  return Object.freeze({ pickReason, probabilities, rawTier, runnerUp, margin, taskTier: tier, taskAction, resolvedTier, turnAction, oneTurn: one,
    facets: Object.freeze(facets), flags: Object.freeze([...new Set(flags)]), windowChecks: Object.freeze(checks), ...(effort === undefined ? {} : { effort }) });
}

const REFERENCE = /\b(it|this|that|these|those|above|previous|again|also|instead|same|continue)\b/i;
/** D1 relation (§v7.4): first message → new task; Q-REL P(new_task) > threshold; without Jev the explicit cues or a long idle gap with no reference. */
function relationOf(i: TurnInput, a: TurnAnswers): TurnRelationResult {
  const p = i.params;
  if (i.message.firstOfSession) return { value: "new_task", source: "first_turn", pNewTask: null, correction: false, why: "first user message of the session" };
  if (i.message.laterAnswer === true) return { value: "follow_up", source: "later_answer", pNewTask: null, correction: false, why: "a later user-channel answer in the same step" };
  if (a.relation.status === "ok") {
    const pr = a.relation.probabilities;
    const pNew = pr.new_task ?? 0, newTask = pNew > p.relation.newTaskThreshold;
    const correction = !newTask && (pr.correction ?? 0) >= (pr.follow_up ?? 0) && (pr.correction ?? 0) >= pNew;
    return { value: newTask ? "new_task" : "follow_up", source: "jev", pNewTask: pNew, correction, why: `P(new_task) ${pNew.toFixed(3)} ${newTask ? ">" : "≤"} ${p.relation.newTaskThreshold}` };
  }
  const prev = i.message.previous ?? { user: "", assistant: "" };
  const cues = turnCuesExplicit(prev.user, prev.assistant, i.message.text);
  const idle = i.message.idleMs !== null && i.message.idleMs > p.relation.idleNewTaskMs;
  const noRef = idle && !cues.resend && turnCues(prev.user, prev.assistant, i.message.text).overlap === 0 && !REFERENCE.test(i.message.text);
  const newTask = cues.newTask || noRef;
  return { value: newTask ? "new_task" : "follow_up", source: "cues", pNewTask: null, correction: cues.correction,
    why: cues.newTask ? "explicit new-task cue" : noRef ? `idle ${i.message.idleMs} ms > ${p.relation.idleNewTaskMs} ms, no reference to the prior turn` : "no explicit new-task cue" };
}

function noteFor(p: V7Params, action: string, pick: TierPick | null, kind: "task" | "return", task: V7TaskState | null): string {
  if (kind === "return" && task !== null) return `router: back to ${short(action)} (${task.tier}) for this task — ${PIN_HINT}`;
  if (pick?.oneTurn != null) return `router: ${short(action)} for this ${pick.oneTurn.reason === "simple_question" ? "question" : "quick question"} — ${PIN_HINT}`;
  return `router: ${short(action)} (${pick?.resolvedTier ?? pick?.taskTier ?? "unknown"}) for this task — ${PIN_HINT}`;
}

type Base = Omit<TurnDecision, "kind" | "reason">;
function baseOf(i: TurnInput, a: TurnAnswers): Base {
  return { revision: TURN_ENGINE_REVISION, trigger: null, relation: null, cache: i.cache, pick: null, from: i.current, proposed: null, apply: false,
    costComparison: null, switchCost: null, task: i.task, holdEnded: false, default: null, note: null, warnings: [], jevCalls: a.calls, codeFloor: null };
}
const done = (d: TurnDecision): TurnDecision => Object.freeze(d);
const defaultOf = (p: V7Params, part: JevPart): TurnDecision["default"] =>
  part.status === "unavailable" ? { why: part.why, tier: p.defaultTier } : part.status === "not_asked" ? { why: "off", tier: p.defaultTier } : null;

/**
 * Apply rule for a pick (§v7.5 "When" and the switch-cost check): a cold cache applies; otherwise a pick that is not
 * cheaper applies (an up move is never cost-gated), a cheaper one only on a switch-cost pass, else hold.
 */
function gatePick(i: TurnInput, b: Base, kind: TurnDecision["kind"], reason: TurnReason, pick: TierPick, task: V7TaskState, costGate: boolean): TurnDecision {
  const target = pick.turnAction, cur = i.current;
  const d = { ...b, kind, reason, pick, proposed: target, task };
  if (target === null) return done({ ...d, apply: false, warnings: [...b.warnings, "no eligible action for the pick: staying"] });
  if (cur === null) return done({ ...d, apply: true, note: noteFor(i.params, target, pick, "task", task) });
  if (served(i.params, cur, target)) return done({ ...d, apply: false });
  // The simple-question one-turn action applies regardless of the cache (§v7.5 worked case, turn 1): it is never cost-gated.
  if (!costGate || pick.oneTurn?.reason === "simple_question") return done({ ...d, apply: true, note: noteFor(i.params, target, pick, "task", task) });
  const cmp = i.tools.compare(cur, target);
  const tc = i.tools.tierOfAction(cur), tt = i.tools.tierOfAction(target);
  const upByTier = tc !== "unknown" && tt !== "unknown" && RANK[tt] > RANK[tc];
  if (cmp.verdict === "not_cheaper" || (cmp.verdict === "unknown" && upByTier)) return done({ ...d, costComparison: cmp, apply: true, note: noteFor(i.params, target, pick, "task", task) });
  const sc = i.tools.switchCost(cur, target);
  if (sc.verdict === "pass") return done({ ...d, costComparison: cmp, switchCost: sc, apply: true, note: noteFor(i.params, target, pick, "task", task) });
  return done({ ...d, costComparison: cmp, switchCost: sc, apply: false, reason: i.cache.state === "warm" ? "warm_new_task_held" : "unknown_cache_held", task: { ...task, oneTurn: null } });
}

// ---------------------------------------------------------------- D1 + D2

export function decideTurn(i: TurnInput, a: TurnAnswers): TurnDecision {
  try { return withEffort(i.params, (ladder) => decideTurnInner(i, a, ladder)); } catch (error) {
    return done({ ...baseOf(i, a), kind: "turn_stay", reason: "policy_error", error: String((error as Error)?.message ?? error).slice(0, 200) });
  }
}

/**
 * §v7.5.3 modes: `off` (section absent) → the tier-action decision exactly as before; `log` → that decision plus the effort
 * fact of the ladder run (nothing of it applied); `apply` → the ladder run's decision plus the fact. Both runs share the
 * same Jev answers and tools, so the fact costs no extra call.
 */
function withEffort(p: V7Params, run: (ladder: boolean) => TurnDecision): TurnDecision {
  const mode = p.effort?.effortRouting ?? "off";
  if (mode === "off") return run(false);
  const base = run(false);
  let ladRun: LadderDecision;
  // A ladder run that throws is isolated in both modes: the decision falls back to the tier-action decision (the baseline)
  // and the row carries a closed error code.
  try { ladRun = run(true); } catch {
    return base.kind === "none" ? base : done({ ...base, effort: Object.freeze({ revision: EFFORT_LADDER_REVISION, mode, error: "ladder_error" as const }) });
  }
  const { rung, ...lad } = ladRun;
  const out = mode === "apply" ? lad : base;
  if (out.kind === "none") return mode === "apply" ? done(lad) : base;
  const r = rung ?? lad.pick?.effort ?? null;
  const effort: EffortTurnFact = Object.freeze({
    revision: EFFORT_LADDER_REVISION, mode, stage: r?.stage ?? (lad.reason === "user_hold" ? "held" as const : "follow_up" as const), selector: r?.selector ?? "keep" as const,
    source: r?.source ?? "none" as const, leanAbove: r?.leanAbove ?? null, tier: r?.tier ?? null, ladder: r?.ladder ?? null, anchor: r?.anchor ?? null, rung: r?.rung ?? null,
    collapsed: r?.collapsed ?? false, check: r?.check ?? "none" as const, proposed: lad.proposed, wantApply: lad.apply, reason: lad.reason,
    baseline: Object.freeze({ proposed: base.proposed, wantApply: base.apply, reason: base.reason }), differs: lad.proposed !== base.proposed || lad.apply !== base.apply,
  });
  return done({ ...out, effort });
}

function decideTurnInner(i: TurnInput, a: TurnAnswers, ladder: boolean): TurnDecision {
  const p = i.params, b = baseOf(i, a);
  if (i.message.notDecisionPoint !== null) return done({ ...b, kind: "none", reason: "not_decision_point" });
  if (!p.switches.turnRouting) return done({ ...b, kind: "none", reason: "turn_routing_off" });
  if (i.hold?.kind === "user_pin") return done({ ...b, kind: "turn_stay", reason: "user_hold" });
  const relation = relationOf(i, a);
  const rb = { ...b, relation };
  if (i.hold?.kind === "manual_task" && relation.value === "follow_up") return done({ ...rb, kind: "turn_stay", reason: "user_hold" });
  const holdEnded = i.hold?.kind === "manual_task";
  const text = i.message.text;
  const t = i.task;
  // A new task starts its own involves_code; a follow-up keeps the task's latched yes (§v7.3 floor scope).
  const code = codeFactOf(p, a.involvesCode, t, relation.value === "follow_up");
  const ctx = { text, attachments: i.message.attachments, simple: i.simpleQuestion, allowOneTurn: true, code };
  const st = (stage: V7EffortMainStage): { stage?: V7EffortMainStage } => (ladder ? { stage } : {});
  const taskCode = code === null ? {} : { involvesCode: code.value };
  // Under switches.turnReassess the opening pick (new task, cold re-pick, compaction) counts as an up move for the cooldown.
  const opened = p.switches.turnReassess ? { turnsSinceUp: 0 } : {};
  if (relation.value === "new_task") {
    const pick = pickTier(p, a.tier, a.facets, i.tools, { ...ctx, ...st("new_task") });
    const task: V7TaskState = { tier: pick.taskTier, tierAction: pick.taskAction ?? p.tiers.main[pick.taskTier], opening: latestHumanTask(text, p.question.inputChars), oneTurn: pick.oneTurn, ...taskCode, ...opened };
    const reason: TurnReason = pick.oneTurn?.reason ?? pick.pickReason;
    return gatePick(i, { ...rb, holdEnded, default: pick.pickReason === "default_unavailable" ? defaultOf(p, a.tier) : null, codeFloor: pickFloor(code, pick) },
      "turn_start", reason, pick, task, i.cache.state !== "cold");
  }
  // Follow-up.
  if (i.cache.state === "cold") {
    if (!(p.coldRepick.enabled && p.switches.coldRepick)) {
      return done({ ...rb, kind: "turn_stay", reason: "cold_repick_off", codeFloor: t === null ? code : withFloor(code, false, wouldFloorOf(p, code, t.tier)), task: t === null || code === null ? t : { ...t, ...taskCode } });
    }
    const part = a.repickTier.status === "not_asked" ? a.tier : a.repickTier;
    const pick = pickTier(p, part, a.facets, i.tools, { ...ctx, ...st("cold_repick") });
    const task: V7TaskState = { tier: pick.taskTier, tierAction: pick.taskAction ?? p.tiers.main[pick.taskTier], opening: t?.opening ?? latestHumanTask(text, p.question.inputChars), oneTurn: pick.oneTurn, ...taskCode, ...opened };
    return gatePick(i, { ...rb, trigger: "cold", default: pick.pickReason === "default_unavailable" ? defaultOf(p, part) : null, codeFloor: pickFloor(code, pick) },
      "turn_repick", "cold_repick", pick, task, false);
  }
  // Warm or unknown, a task below the floor that now involves code (scope involves_code): up to the floored tier — an up
  // move, applied at this boundary and never cost-gated (user decision 2026-10-13). A current action already at or above the
  // floor's tier needs no move: the task tier is raised and the session stays. With the main-thread floor lifted nothing is
  // below it, so a later code turn never forces an up move; the row logs wouldFloor.
  // Per-prompt reassessment (§v7.5 amendment 2026-10-13, user decision; switches.turnReassess). Two Q-TIER answers ride the wave:
  // the newest message alone (a.tier) and the task context (a.repickTier: opening + current message, as a cold re-pick). The
  // reference is the tier of the action in force (the task tier while a one-turn action is in force, or when it is unknown, so
  // one_turn_return keeps its path). UP to the higher pick whose argmax is above the reference (never cost-gated); DOWN only on
  // the context-aware pick (a terse "ok do it" read alone is not evidence: review B1), only with switches.turnReassessDown, only
  // on a switch-cost pass, and never within REASSESS_DOWN_COOLDOWN user turns of the task's last up move or opening pick. Jev
  // only (no lexical twin); one move per turn (an up move replaces the code floor's move: its tier is at or above the floor).
  const sinceUp = t?.turnsSinceUp === undefined ? null : t.turnsSinceUp + 1;
  const on = p.switches.turnReassess && t !== null;
  const pickOf = (part: JevPart): TierPick | null => (on && part.status === "ok" ? pickTier(p, part, a.facets, i.tools, { ...ctx, allowOneTurn: false, ...st("reassess") }) : null);
  const pNew = pickOf(a.tier), pCtx = pickOf(a.repickTier);
  const tierOfPick = (x: TierPick): V7Tier => x.resolvedTier ?? x.taskTier;
  const curTier = i.current === null ? "unknown" : i.tools.tierOfAction(i.current);
  const oneTurnInForce = t !== null && t.oneTurn !== null && i.current !== null && served(p, i.current, t.oneTurn.action);
  const basis: ReassessFact["basis"] = !oneTurnInForce && curTier !== "unknown" ? "current_action" : "task";
  const ref: V7Tier | null = t === null ? null : basis === "current_action" ? (curTier as V7Tier) : t.tier;
  const upOf = (x: TierPick | null): TierPick | null => (x !== null && ref !== null && x.taskAction !== null && x.rawTier !== null && RANK[x.rawTier] > RANK[ref] && RANK[tierOfPick(x)] > RANK[ref] ? x : null);
  const upNew = upOf(pNew), upCtx = upOf(pCtx);
  const up = upNew !== null && (upCtx === null || RANK[tierOfPick(upNew)] > RANK[tierOfPick(upCtx)]) ? upNew : upCtx;
  // A down move needs every context rotation valid (a partial answer is not evidence enough to give up a tier).
  const ctxComplete = a.repickTier.status === "ok" && a.repickTier.valid === p.question.rotations;
  const down = up === null && pCtx !== null && ctxComplete && ref !== null && pCtx.taskAction !== null && RANK[tierOfPick(pCtx)] < RANK[ref] ? pCtx : null;
  const chosen = up ?? down ?? pCtx ?? pNew;
  const dir: ReassessFact["direction"] | null = !on || (pNew === null && pCtx === null) ? null : up !== null ? "up" : down !== null ? "down" : "same";
  const reassess = (cooldown: boolean): ReassessFact | undefined => (dir === null || t === null || ref === null || chosen === null ? undefined : Object.freeze({
    direction: dir, basis, fromTier: ref, toTier: tierOfPick(chosen), source: chosen === pCtx ? "context" as const : "newest" as const,
    rawTier: pNew?.rawTier ?? null, probabilities: pNew?.probabilities ?? null, contextRawTier: pCtx?.rawTier ?? null, contextProbabilities: pCtx?.probabilities ?? null,
    downEnabled: p.switches.turnReassessDown, turnsSinceUp: sinceUp, cooldown }));
  const counted = (x: V7TaskState): V7TaskState => (sinceUp === null ? x : { ...x, turnsSinceUp: sinceUp });
  if (up !== null && t !== null) {
    const upTier = tierOfPick(up), target = up.taskAction!;
    const task: V7TaskState = { ...t, tier: upTier, tierAction: target, oneTurn: null, ...taskCode, turnsSinceUp: 0 };
    const base = { ...rb, kind: "turn_stay" as const, reason: "jev_reassess_up" as const, pick: up, proposed: target, task, codeFloor: pickFloor(code, up), reassess: reassess(false)! };
    if (i.current !== null && served(p, i.current, target)) return done({ ...base, apply: false });
    return done({ ...base, apply: true, note: `router: ${short(target)} (${upTier}) for this task — ${PIN_HINT}` });
  }
  if (down !== null && t !== null && p.switches.turnReassessDown) {
    const downTier = tierOfPick(down), target = down.taskAction!;
    const kept = counted({ ...t, oneTurn: null, ...taskCode });
    const keptFloor = withFloor(code, false, wouldFloorOf(p, code, t.tier));
    // A refused down move (cooldown or held) leaves the task tier in force, so a pending one-turn action still returns to it.
    const returnOf = (extra: Partial<TurnDecision>): TurnDecision | null => (oneTurnInForce && !served(p, i.current!, t.tierAction)
      ? done({ ...rb, ...extra, kind: "turn_stay", reason: "one_turn_return", proposed: t.tierAction, apply: true, task: kept, codeFloor: keptFloor, note: noteFor(p, t.tierAction, null, "return", kept) })
      : null);
    if (sinceUp === null || sinceUp <= REASSESS_DOWN_COOLDOWN) {
      // reassess.cooldown is true only on the cooldown row (v7-rows); turnsSinceUp still shows why the down move was refused.
      const ret = returnOf({ reassess: reassess(false)! });
      if (ret !== null) return ret;
      return done({ ...rb, kind: "turn_stay", reason: "reassess_down_cooldown", pick: down, proposed: target, apply: false, task: kept, codeFloor: keptFloor, reassess: reassess(true)! });
    }
    const lowered: V7TaskState = counted({ ...t, tier: downTier, tierAction: target, oneTurn: null, ...taskCode });
    const base = { ...rb, kind: "turn_stay" as const, pick: down, proposed: target, codeFloor: withFloor(code, false, wouldFloorOf(p, code, downTier)), reassess: reassess(false)! };
    if (i.current === null || served(p, i.current, target)) return done({ ...base, reason: "jev_reassess_down", apply: i.current === null, task: lowered,
      note: i.current === null ? `router: ${short(target)} (${downTier}) for this task — ${PIN_HINT}` : null });
    const cmp = i.tools.compare(i.current, target);
    const sc = i.tools.switchCost(i.current, target);
    if (sc.verdict === "pass") return done({ ...base, reason: "jev_reassess_down", apply: true, task: lowered, costComparison: cmp, switchCost: sc, note: `router: ${short(target)} (${downTier}) for this task — ${PIN_HINT}` });
    const ret = returnOf({ reassess: reassess(false)! });
    if (ret !== null) return ret;
    return done({ ...base, reason: "reassess_down_held", apply: false, task: kept, costComparison: cmp, switchCost: sc, codeFloor: keptFloor });
  }
  const rf = reassess(false);
  const rx = rf === undefined ? {} : { reassess: rf };
  if (code !== null && t !== null && code.value === "yes" && RANK[t.tier] < RANK[p.jevTierFloor]) {
    const up = resolveTier(p, p.jevTierFloor, i.tools, undefined);
    if (up.action !== null && up.tier !== null) {
      const rung = ladder && p.effort !== null
        ? mainRung(p.effort, { stage: "code_floor_up", tier: up.tier, action: up.action, primary: p.tiers.main[up.tier], probabilities: null, supported: (x) => i.tools.effortSupported?.(x) ?? null })
        : undefined;
      const target = rung?.rung ?? up.action;
      const rr = rung === undefined ? {} : { rung };
      const task: V7TaskState = { ...t, tier: up.tier, tierAction: target, oneTurn: null, involvesCode: "yes" };
      const curTier = i.current === null ? "unknown" : i.tools.tierOfAction(i.current);
      const atFloor = curTier !== "unknown" && RANK[curTier] >= RANK[p.jevTierFloor];
      if (i.current !== null && (served(p, i.current, target) || atFloor)) {
        return done({ ...rb, ...rx, kind: "turn_stay", reason: i.cache.state === "warm" ? "stay_warm" : "unknown_cache_held", task: counted(task), codeFloor: withFloor(code, true) });
      }
      return done({ ...rb, ...rx, ...rr, kind: "turn_stay" as const, reason: "code_floor_up" as const, proposed: target, apply: true, task: p.switches.turnReassess ? { ...task, turnsSinceUp: 0 } : task, codeFloor: withFloor(code, true),
        note: `router: ${short(target)} (${up.tier}) for this task — ${PIN_HINT}` });
    }
    return done({ ...rb, ...rx, kind: "turn_stay", reason: i.cache.state === "warm" ? "stay_warm" : "unknown_cache_held", task: counted({ ...t, involvesCode: "yes" }), codeFloor: code,
      warnings: [...rb.warnings, "no eligible action for the code floor: staying"] });
  }
  const stayFloor = t === null ? code : withFloor(code, false, wouldFloorOf(p, code, t.tier));
  // Warm or unknown: stay on the task tier; a one-turn action returns to it (an up move, never cost-gated; §v7.5.1).
  if (t !== null && t.oneTurn !== null && i.current !== null && served(p, i.current, t.oneTurn.action) && !served(p, i.current, t.tierAction)) {
    const task = counted({ ...t, oneTurn: null, ...taskCode });
    return done({ ...rb, ...rx, kind: "turn_stay", reason: "one_turn_return", proposed: t.tierAction, apply: true, task, codeFloor: stayFloor, note: noteFor(p, t.tierAction, null, "return", task) });
  }
  const task = t === null ? null : counted({ ...t, oneTurn: null, ...taskCode });
  return done({ ...rb, ...rx, kind: "turn_stay", reason: i.cache.state === "warm" ? "stay_warm" : "unknown_cache_held", task, codeFloor: stayFloor });
}

// ---------------------------------------------------------------- D2c compaction

export interface CompactionEvent { readonly runInProgress: boolean; readonly willRetry: boolean; readonly reason: string }

/**
 * §v7.5.2: a turn-start compaction (no run in progress, willRetry false) re-picks on the opening + last user message — the
 * cache is cold for every model, so no cost gate — and never moves to a smaller (or unknown) context window; a mid-task
 * compaction is log-only (`compaction_shadow`), as is a turn-start one under compaction.turnStart "shadow".
 */
export function decideCompaction(i: TurnInput, ev: CompactionEvent, a: TurnAnswers): TurnDecision {
  try { return withEffort(i.params, (ladder) => decideCompactionInner(i, ev, a, ladder)); } catch (error) {
    return done({ ...baseOf(i, a), kind: "turn_stay", reason: "policy_error", error: String((error as Error)?.message ?? error).slice(0, 200) });
  }
}
function decideCompactionInner(i: TurnInput, ev: CompactionEvent, a: TurnAnswers, ladder: boolean): TurnDecision {
  const p = i.params;
  const turnStart = !ev.runInProgress && !ev.willRetry;
  const mode = turnStart ? p.compaction.turnStart : p.compaction.midTask;
  const b = { ...baseOf(i, a), trigger: "compaction" as const, compaction: { runInProgress: ev.runInProgress, willRetry: ev.willRetry, reason: ev.reason, mode } };
  if (!p.switches.turnRouting) return done({ ...b, kind: "none", reason: "turn_routing_off" });
  if (i.hold !== null) return done({ ...b, kind: "turn_stay", reason: "user_hold" });
  const minWindow = i.current === null ? null : i.tools.windowOf(i.current);
  const part = a.repickTier.status === "not_asked" ? a.tier : a.repickTier;
  // No involves_code question at a compaction: the task's latched value decides (unknown → the fail-safe yes).
  const code = codeFactOf(p, a.involvesCode, i.task, true);
  const pick = pickTier(p, part, a.facets, i.tools, { text: i.message.text, attachments: 0, simple: null, allowOneTurn: false, minWindow, code, ...(ladder ? { stage: "compaction_repick" as const } : {}) });
  const task: V7TaskState = { tier: pick.taskTier, tierAction: pick.taskAction ?? p.tiers.main[pick.taskTier], opening: i.task?.opening ?? latestHumanTask(i.message.text, p.question.inputChars), oneTurn: null,
    ...(code === null ? {} : { involvesCode: code.value }), ...(p.switches.turnReassess ? { turnsSinceUp: 0 } : {}) };
  const codeFloor = pickFloor(code, pick);
  const dflt = pick.pickReason === "default_unavailable" ? defaultOf(p, part) : null;
  const target = pick.turnAction;
  if (mode === "shadow") {
    const cmp = target === null || i.current === null || served(p, i.current, target) ? null : i.tools.compare(i.current, target);
    const sc = cmp === null || cmp.verdict === "not_cheaper" ? null : i.tools.switchCost(i.current!, target!);
    return done({ ...b, kind: "compaction_shadow", reason: "compaction_repick", pick, proposed: target, apply: false, costComparison: cmp, switchCost: sc, default: dflt, codeFloor });
  }
  const apply = target !== null && (i.current === null || !served(p, i.current, target));
  return done({ ...b, kind: "turn_repick", reason: "compaction_repick", pick, proposed: target, apply, task, default: dflt, codeFloor, note: apply ? noteFor(p, target!, pick, "task", task) : null,
    warnings: target === null ? ["no eligible action for the compaction re-pick: staying"] : [] });
}

/**
 * Fallback compaction detection, only when the installed Phi has no compaction hooks (§v7.5.2): a ≥ 30% prompt-token drop
 * against the previous call on the SAME model, or a message-count drop, with no model change, no gateway-fallback service and
 * no /tree, branch navigation or restore since that call.
 */
export interface InferCompactionCall { readonly model: string; readonly promptTokens: number | null; readonly messageCount: number | null; readonly gatewayFallback: boolean | "unknown" | null }
export function inferCompaction(i: { readonly hooksPresent: boolean; readonly prev: InferCompactionCall | null; readonly cur: InferCompactionCall; readonly branchEventsSince: readonly ("tree" | "branch_navigation" | "restore")[] }): { readonly inferred: boolean; readonly why: string } {
  if (i.hooksPresent) return { inferred: false, why: "compaction hooks present: session_compact is authoritative" };
  if (i.prev === null) return { inferred: false, why: "no previous call" };
  if (i.branchEventsSince.length > 0) return { inferred: false, why: `${i.branchEventsSince.join(",")} since the previous call (logged separately)` };
  if (i.prev.model !== i.cur.model) return { inferred: false, why: "model changed (tokenizer differs)" };
  if (i.prev.gatewayFallback === true || i.cur.gatewayFallback === true) return { inferred: false, why: "gateway-fallback service (tokenizer may differ)" };
  if (i.prev.promptTokens !== null && i.cur.promptTokens !== null && i.prev.promptTokens > 0 && i.cur.promptTokens <= 0.7 * i.prev.promptTokens) {
    return { inferred: true, why: `prompt tokens ${i.prev.promptTokens} → ${i.cur.promptTokens} (≥ 30% drop, same model)` };
  }
  if (i.prev.messageCount !== null && i.cur.messageCount !== null && i.cur.messageCount < i.prev.messageCount) {
    return { inferred: true, why: `message count ${i.prev.messageCount} → ${i.cur.messageCount} (discontinuity, same model)` };
  }
  return { inferred: false, why: "no drop" };
}

// ---------------------------------------------------------------- the Jev wave

export interface TurnJevDeps {
  /** null = Jev off, no key or not wired: the deterministic path (`off`). */
  readonly client: JevClient | null;
  readonly relationFile: unknown;
  readonly tierFile: unknown;
  readonly facetFiles: Partial<Record<MainFacet, unknown>>;
  /** The involves_code question file (params.v7.jevTierFloorScope.file); absent under scope all. */
  readonly codeFloorFile?: unknown;
  readonly now: () => number;
  /** In-flight cap for the wave (params.v7.subagents.jevConcurrency, declared 8). */
  readonly maxInFlight: number;
  readonly pinnedModel: string;
  /** Override of params.v7.deadlineMs (tests). */
  readonly deadlineMs?: number;
}

const WHY_ORDER: readonly [WaveOutcome["failure"], UnavailableWhy][] = [["egress_refused", "redaction"], ["circuit_open", "breaker"], ["model_mismatch", "error"], ["error", "error"], ["threw", "error"], ["deadline", "timeout"], ["not_started", "timeout"]];
function choicePart(outs: readonly WaveOutcome[], qs: readonly SingleQuestion[]): JevPart {
  if (outs.length === 0) return NOT_ASKED;
  const ok = outs.filter((o) => o.status === "ok");
  if (ok.length === 0) {
    const fails = new Set(outs.map((o) => o.failure));
    const why = WHY_ORDER.find(([f]) => fails.has(f))?.[1] ?? "error";
    return { status: "unavailable", why, detail: [...fails].join(",") };
  }
  const options = qs[0]!.options!;
  const avg = averageRotations(ok.map((o) => o.answers?.[o.key.slice(o.key.indexOf(":") + 1)]), options);
  if (avg.probabilities === null) return { status: "unavailable", why: "invalid_reply", detail: avg.invalid.join("; ").slice(0, 300) };
  return { status: "ok", probabilities: avg.probabilities, valid: avg.valid, invalid: avg.invalid };
}
const offPart = (detail: string): JevPart => ({ status: "unavailable", why: "off", detail });

/**
 * Build and send the decision point's wave: Q-REL (not on a first message), Q-TIER, involves_code (floor scope involves_code;
 * right after Q-TIER so it is in the first in-flight batch), the re-pick Q-TIER when the cache is cold, listed facets.
 */
async function askTurnWave(i: TurnInput, deps: TurnJevDeps, w: { readonly relation: boolean; readonly tier: boolean; readonly code: boolean; readonly repick: boolean; readonly repickText: string; readonly facets: boolean }): Promise<TurnAnswers> {
  const p = i.params;
  if (deps.client === null) {
    return { relation: w.relation ? offPart("no Jev client") : NOT_ASKED, tier: w.tier ? offPart("no Jev client") : NOT_ASKED, repickTier: w.repick ? offPart("no Jev client") : NOT_ASKED,
      facets: Object.fromEntries((w.facets ? p.facets.main : []).map((f) => [f, { status: "unavailable", why: "off" }])), involvesCode: w.code ? { status: "unavailable", why: "off" } : null, calls: [] };
  }
  const text = latestHumanTask(i.message.text, p.question.inputChars);
  const half = Math.floor(p.question.inputChars / 2);
  const reqs: WaveRequest[] = [];
  const failed: Partial<Record<"relation" | "tier" | "repick" | "code" | MainFacet, string>> = {};
  const add = (group: "relation" | "tier" | "repick" | "code" | MainFacet, load: () => readonly SingleQuestion[], state: JevStateValue, purpose: WaveRequest["purpose"]) => {
    try { for (const q of load()) reqs.push({ key: `${group}:${q.id}`, purpose, question: q, state }); } catch (e) { failed[group] = String((e as Error).message).slice(0, 200); }
  };
  let relQs: readonly SingleQuestion[] = [], tierQs: readonly SingleQuestion[] = [];
  if (w.relation) {
    const prev = i.message.previous ?? { user: "", assistant: "" };
    add("relation", () => (relQs = relationQuestions(deps.relationFile, p.relation.questionFileDigest)),
      { previous_turn: { user: latestHumanTask(prev.user, half), assistant: latestHumanTask(prev.assistant, half) }, new_message: text }, "turn_relation");
  }
  if (w.tier) add("tier", () => (tierQs = tierQuestions(deps.tierFile, p.question.digest)), { message: text }, "turn_tier");
  if (w.code) add("code", () => [facetQuestion(deps.codeFloorFile, p.jevTierFloorScope.digest!, CODE_FLOOR_FACET)], { message: text }, "turn_facet");
  if (w.repick) add("repick", () => (tierQs = tierQuestions(deps.tierFile, p.question.digest)), { message: w.repickText }, "turn_tier");
  if (w.facets) for (const f of p.facets.main) add(f, () => [facetQuestion(deps.facetFiles[f], p.facets.digests[f]!, f)], { message: text }, "turn_facet");
  const outs = await askWave(deps.client, reqs, { deadlineMs: deps.deadlineMs ?? p.deadlineMs, now: deps.now, maxInFlight: deps.maxInFlight, pinnedModel: deps.pinnedModel });
  const of = (g: string) => outs.filter((o) => o.key.startsWith(`${g}:`));
  const part = (g: "relation" | "tier" | "repick", on: boolean, qs: readonly SingleQuestion[]): JevPart =>
    !on ? NOT_ASKED : failed[g] !== undefined ? { status: "unavailable", why: "error", detail: failed[g]! } : choicePart(of(g), qs);
  const facets: Partial<Record<MainFacet, FacetJev>> = {};
  if (w.facets) {
    for (const f of p.facets.main) {
      const o = of(f)[0];
      const a = o?.answers?.[`FACET_${f}`];
      facets[f] = failed[f] !== undefined ? { status: "unavailable", why: "error" }
        : o?.status === "ok" && a?.type === "noul" ? { status: "ok", noul: a.noul } : { status: "unavailable", why: o?.failure ?? (o?.status === "ok" ? "invalid_reply" : "error") };
    }
  }
  let involvesCode: FacetJev | null = null;
  if (w.code) {
    const o = of("code")[0];
    const a = o?.answers?.[`FACET_${CODE_FLOOR_FACET}`];
    involvesCode = failed.code !== undefined ? { status: "unavailable", why: "error" }
      : o?.status === "ok" && a?.type === "noul" ? { status: "ok", noul: a.noul } : { status: "unavailable", why: o?.failure ?? (o?.status === "ok" ? "invalid_reply" : "error") };
  }
  return { relation: part("relation", w.relation, relQs), tier: part("tier", w.tier, tierQs), repickTier: part("repick", w.repick, tierQs), facets, involvesCode,
    calls: outs.map((o) => o.call).filter((c): c is JevCallLog => c !== null) };
}

/** D1 + D2 for a new user message: one concurrent Jev wave (none when not needed), then decideTurn. */
export async function runTurn(i: TurnInput, deps: TurnJevDeps): Promise<TurnDecision> {
  const p = i.params;
  if (i.message.notDecisionPoint !== null || !p.switches.turnRouting || i.hold?.kind === "user_pin") return decideTurn(i, NO_ANSWERS);
  // The context Q-TIER (opening + current message) rides a follow-up wave with a task in force when it can be used: on a cold
  // turn for the re-pick (only with cold re-pick on), and under switches.turnReassess on a warm or unknown one as the only
  // answer a down move may use (review B1). Whether the message is a new task is not known when the wave is sent.
  const repick = !i.message.firstOfSession && i.task !== null
    && (i.cache.state === "cold" ? p.coldRepick.enabled && p.switches.coldRepick : p.switches.turnReassess);
  let a: TurnAnswers;
  try {
    // involves_code is asked whenever Q-TIER is (every decision-point turn), under floor scope involves_code.
    a = await askTurnWave(i, deps, { relation: !i.message.firstOfSession && i.message.laterAnswer !== true, tier: true, code: p.jevTierFloorScope.scope === "involves_code", repick,
      repickText: repick ? repickInput(i.task!.opening, i.message.text, p.question.inputChars) : "", facets: p.facets.main.length > 0 });
  } catch (error) {
    const e: JevPart = { status: "unavailable", why: "error", detail: String((error as Error)?.message ?? error).slice(0, 200) };
    a = { relation: e, tier: e, repickTier: repick ? e : NOT_ASKED, facets: {}, involvesCode: p.jevTierFloorScope.scope === "involves_code" ? { status: "unavailable", why: "error" } : null, calls: [] };
  }
  return decideTurn(i, a);
}

/** D2c for a compaction: Q-TIER on the opening + last user message (no Q-REL), then decideCompaction. */
export async function runCompaction(i: TurnInput, ev: CompactionEvent, deps: TurnJevDeps): Promise<TurnDecision> {
  const p = i.params;
  if (!p.switches.turnRouting || i.hold !== null) return decideCompaction(i, ev, NO_ANSWERS);
  let a: TurnAnswers;
  try {
    a = await askTurnWave(i, deps, { relation: false, tier: false, code: false, repick: true, repickText: repickInput(i.task?.opening ?? i.message.text, i.message.text, p.question.inputChars), facets: p.facets.main.includes("risky") });
  } catch (error) {
    a = { ...NO_ANSWERS, repickTier: { status: "unavailable", why: "error", detail: String((error as Error)?.message ?? error).slice(0, 200) } };
  }
  return decideCompaction(i, ev, a);
}

// ---------------------------------------------------------------- D3 inherited-default guard (retargeted to the D2 pick)

/** pool-ranking-v1 declared quality score of an action (`exowatt-1m/<model>` maps as its base model); null = unranked. */
export function poolRankingScores(raw: unknown): (action: string) => number | null {
  const m = new Map<string, number>();
  for (const e of (raw as { entries?: { id: string; quality?: { score?: unknown } }[] }).entries ?? []) if (typeof e.quality?.score === "number") m.set(e.id, e.quality.score);
  return (action) => {
    try { const a = parseActionSpec(action); return m.get(`${a.modelId}@${a.effort}`) ?? null; } catch { return null; }
  };
}

export type D3Decision =
  | { readonly kind: "none"; readonly reason: string }
  | { readonly kind: "log" | "notice" | "apply"; readonly current: string; readonly target: string; readonly text: string; readonly evidence: string };

/**
 * §v7.6: only the first user message, only an `inherited` start, only an in-force action that is not a tier action and is
 * dominated: it ranks no higher than the strong tier action in pool-ranking-v1 and costs more than it on at least one card
 * price (strong × k), on both price tiers; unknown score, price or k → no fire (`guard_unknown`). Mode off → log; notice (default) → keep + one line;
 * apply → the D2 pick.
 */
export function inheritedDefaultGuardV7(i: {
  readonly params: V7Params; readonly origin: StartOrigin; readonly firstUserMessage: boolean; readonly current: string; readonly pick: string | null;
  readonly score: (action: string) => number | null; readonly prices: (action: string) => PriceVector | null; readonly tokenRatio: TokenRatioParams | null;
}): D3Decision {
  const p = i.params;
  if (!p.switches.inheritedDefaultGuard) return { kind: "none", reason: "switch off" };
  if (!i.firstUserMessage) return { kind: "none", reason: "not the first user message" };
  if (i.origin !== "inherited") return { kind: "none", reason: `${i.origin} start` };
  if (i.pick === null) return { kind: "none", reason: "no D2 pick" };
  const m = p.tiers.main;
  const tierActions = [m.cheap, m.balanced, m.strong, ...Object.values(m.alternates)].filter((x): x is string => typeof x === "string");
  if (tierActions.some((t) => served(p, t, i.current))) return { kind: "none", reason: "a tier action" };
  const strong = m.strong;
  const sCur = i.score(i.current), sStrong = i.score(strong), pCur = i.prices(i.current), pStrong = i.prices(strong);
  let k: number | null = null;
  try { k = i.tokenRatio === null ? null : tokenRatioK(i.tokenRatio, modelKeyOf(parseActionSpec(i.current)), modelKeyOf(parseActionSpec(strong))).k; } catch { k = null; }
  if (sCur === null || sStrong === null || pCur === null || pStrong === null || k === null) return { kind: "none", reason: "guard_unknown" };
  if (sCur > sStrong) return { kind: "none", reason: `ranks above ${strong} (${sCur} > ${sStrong})` };
  const BKTS = ["input", "output", "cacheRead", "cacheWrite"] as const;
  const dearer = BKTS.filter((bkt) => (["short", "long"] as const).every((tier) => pCur[tier][bkt] > pStrong[tier][bkt] * k! + 1e-12));
  if (dearer.length === 0) return { kind: "none", reason: `not dominated: costs no more than ${strong} × k ${k} on any card price (both tiers)` };
  if (served(p, i.current, i.pick)) return { kind: "none", reason: "already the pick" };
  const evidence = `score ${sCur} ≤ ${strong} ${sStrong}; costs more than ${strong} × k ${k} on ${dearer.join(", ")} (both price tiers)`;
  const mode = p.inheritedDefaultGuard.mode;
  if (mode === "off") return { kind: "log", current: i.current, target: i.pick, text: "", evidence };
  if (mode === "apply") return { kind: "apply", current: i.current, target: i.pick, text: `router: this session inherited ${i.current}; using ${short(i.pick)} for this task (/model to switch back)`, evidence };
  return { kind: "notice", current: i.current, target: i.pick, text: `router: this session inherited ${i.current}; the router would use ${short(i.pick)} for this task (/router on to let it, ${PIN_HINT})`, evidence };
}

// ---------------------------------------------------------------- load-time tables

/**
 * The v7 data tables at load (fail closed: any throw → the caller runs plain Phi): tierOfAction parsed against its pin with
 * the tier order checked by tierOfAction (S1 open item), and remaining-calls-v1 against its pin (null pin → no table: the
 * horizon is the fallback median).
 */
export function loadV7Tables(p: V7Params, read: (repoPath: string) => unknown, poolActions: readonly string[]): { readonly tierOfAction: TierOfActionTable; readonly remainingCalls: RemainingCallsTable | null } {
  const tierOfAction = parseTierOfActionTable(read(p.tiers.tierOfAction.file), p.tiers.tierOfAction.digest, p.effortCollapse, poolActions);
  assertV7TierOrderByTierOfAction(p, tierOfAction);
  const rc = p.switchCost.remainingCalls;
  return { tierOfAction, remainingCalls: rc.digest === null ? null : parseRemainingCallsTable(read(rc.file), rc.digest) };
}

/** Facet noul threshold, re-exported for row writers. */
export { FACET_YES_ABOVE };
