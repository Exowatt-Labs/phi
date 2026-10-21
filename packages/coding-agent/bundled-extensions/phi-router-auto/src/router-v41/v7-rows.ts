/**
 * Router v7 decision-log row kinds (docs/spec/router-v7.md §v7.9.1): `turn_start`, `turn_stay`, `turn_repick`,
 * `compaction_shadow` (one row per D1/D2/D2c decision) and `turn_default` (the companion row when Jev was needed and
 * unavailable). Contract and fail-closed shape check only (parse.ts calls `v7RowShapeError`); no transcript text is carried
 * (message metadata only: sequence, length, attachment count). Imports types and closed sets only.
 */

import type { ActionTriple, JevCallLog } from "./types.ts";
import { V7_EFFORT_MAIN_STAGES, V7_EFFORT_REVISION, V7_EFFORT_SELECTORS, V7_TIERS, type V7Tier } from "./v7-types.ts";

export const V7_TURN_ROW_SCHEMA = "router_v7_turn/v1" as const;
export const V7_DEFAULT_ROW_SCHEMA = "router_v7_turn_default/v1" as const;
export const V7_TURN_ROW_KINDS = ["turn_start", "turn_stay", "turn_repick", "compaction_shadow"] as const;
export type V7TurnRowKind = (typeof V7_TURN_ROW_KINDS)[number];
/**
 * A decision on a user-channel answer (§v7.4.1): the turn detail of the decision it made (`channel.decisionKind`) plus the
 * `channel` block; written once, at the step's turn_end, after the apply. Carries no answer text, args, details or ids.
 */
export const V7_USER_CHANNEL_ROW_KIND = "user_channel" as const;
export const V7_ROW_KINDS = [...V7_TURN_ROW_KINDS, "turn_default", V7_USER_CHANNEL_ROW_KIND] as const;
export const V7_USER_CHANNEL_PHASES = ["first", "later"] as const;
export interface V7UserChannelDetail {
  readonly revision: "user-channel/v1";
  /** first = the step's first answer (D1 + D2); later = a follow-up reassessment against the step's pending task. */
  readonly phase: (typeof V7_USER_CHANNEL_PHASES)[number];
  readonly decisionKind: V7TurnRowKind;
  /** The configured tool name (params.v7.userChannel.tools; never an unlisted name). */
  readonly tool: string;
  /** The answer's decision was committed at settle (its task written); false = invalidated, operator-overridden or dropped. */
  readonly committed: boolean;
  /** Its staged move was superseded by a later answer in the step (apply `refused`, not a refusal of the move). */
  readonly superseded: boolean;
  /** The step's one transition (settled without an override): its apply outcome is real, even when its task was not committed. */
  readonly effective: boolean;
  /** The settled transition's re-check from the actual incumbent (optional; only on the step's effective answer). */
  readonly finalGate?: V7UserChannelFinalGate;
}
/** §v7.4.1 final transition re-check at turn_end, with its inputs (§v7.5: switch-cost inputs are logged, not only a verdict). */
export interface V7UserChannelFinalGate {
  readonly verdict: "pass" | "held";
  readonly why: string;
  /** target-window.ts TargetWindowCheck of the target on the step's fresh context (null = not checked). */
  readonly window: Readonly<Record<string, unknown>> | null;
  /** switch-cost.ts CostComparison incumbent -> target (null = not reached). */
  readonly costComparison: Readonly<Record<string, unknown>> | null;
  /** switch-cost.ts SwitchCostRecord incumbent -> target (null = not priced: cold line or not cheaper). */
  readonly switchCost: Readonly<Record<string, unknown>> | null;
}
/** Control row (S3 review fix): a v7 arm declares the coding gate, which is not installed on v7 arms yet (wired in S4). */
export const V7_CODING_GATE_NOT_WIRED_CONTROL = "coding_gate_not_wired" as const;

/** turn-engine.ts TurnReason (closed set; v7-live.ts checks the two agree at compile time). */
export const V7_TURN_REASONS = [
  "jev_argmax", "jev_cheap_floored", "jev_cheap_no_code", "default_unavailable", "simple_question", "quick_question_cap", "one_turn_return", "code_floor_up", "user_hold", "stay_warm",
  "cold_repick", "cold_repick_off", "warm_new_task_held", "unknown_cache_held", "compaction_repick", "not_decision_point", "turn_routing_off", "policy_error",
  "jev_cheap_code_unfloored", "jev_reassess_up", "jev_reassess_down", "reassess_down_held", "reassess_down_cooldown",
] as const;
export type V7TurnReason = (typeof V7_TURN_REASONS)[number];
export const V7_UNAVAILABLE_WHYS = ["timeout", "error", "breaker", "off", "redaction", "invalid_reply"] as const;

/** Which reasons each row kind may carry (a turn_stay never picks; a compaction_shadow never applies). */
const KIND_REASONS: Readonly<Record<V7TurnRowKind, readonly V7TurnReason[]>> = Object.freeze({
  turn_start: ["jev_argmax", "jev_cheap_floored", "jev_cheap_no_code", "jev_cheap_code_unfloored", "default_unavailable", "simple_question", "quick_question_cap", "warm_new_task_held", "unknown_cache_held", "policy_error"],
  turn_stay: ["user_hold", "stay_warm", "unknown_cache_held", "one_turn_return", "code_floor_up", "cold_repick_off", "policy_error", "jev_reassess_up", "jev_reassess_down", "reassess_down_held", "reassess_down_cooldown"],
  turn_repick: ["cold_repick", "compaction_repick"],
  compaction_shadow: ["compaction_repick"],
});

/**
 * What happened to a wanted apply: `applied` (read back), `shadow_suppressed` (shadow mode: the setter was a logged no-op,
 * Phi's model and effort never moved), `unchanged` (already in force), `rejected` (transaction failed), `refused` (boundary
 * not owned), `liveab_held` (a live A/B control / random2 unit keeps its fixed action: the router's pick is logged, not
 * applied; slice S4), `none` (nothing wanted).
 */
export const V7_APPLY_KINDS = ["applied", "shadow_suppressed", "unchanged", "rejected", "refused", "liveab_held", "none"] as const;
/** Control row (slice S4): a `/router pin` in force rewrote a sub-agent call's brief models (§v7.8.3 form 1). */
export const V7_PIN_SUBAGENTS_CONTROL = "pin_subagents" as const;
export type V7ApplyKind = (typeof V7_APPLY_KINDS)[number];

export interface V7JevSummary {
  readonly calls: number;
  readonly ok: number;
  readonly unavailable: number;
  /** Per-call latency over this decision point's wave (null = no call). */
  readonly latencyMs: { readonly p50: number; readonly p95: number; readonly max: number } | null;
  /** Wall time of the whole decision point (wave + policy), ms. */
  readonly decisionMs: number;
}

export interface V7TurnDetail {
  readonly schema: typeof V7_TURN_ROW_SCHEMA;
  readonly engine: string;
  readonly reason: V7TurnReason;
  readonly trigger: "cold" | "compaction" | null;
  readonly task: { readonly index: number; readonly tier: V7Tier; readonly tierAction: string; readonly oneTurn: { readonly action: string; readonly reason: string } | null } | null;
  readonly relation: { readonly value: "new_task" | "follow_up"; readonly source: string; readonly pNewTask: number | null; readonly correction: boolean; readonly why: string } | null;
  readonly cache: Readonly<Record<string, unknown>>;
  readonly pick: Readonly<Record<string, unknown>> | null;
  readonly from: string | null;
  readonly proposed: string | null;
  readonly wantApply: boolean;
  readonly apply: { readonly kind: V7ApplyKind; readonly reason: string | null };
  readonly costComparison: Readonly<Record<string, unknown>> | null;
  readonly switchCost: Readonly<Record<string, unknown>> | null;
  readonly hold: { readonly kind: string; readonly action: string } | null;
  readonly holdEnded: boolean;
  readonly default: { readonly why: string; readonly tier: V7Tier } | null;
  readonly note: string | null;
  readonly warnings: readonly string[];
  readonly compaction: Readonly<Record<string, unknown>> | null;
  readonly jev: V7JevSummary;
  readonly message: { readonly seq: number; readonly chars: number; readonly attachments: number; readonly firstOfSession: boolean; readonly idleMs: number | null; readonly simpleQuestion: { readonly fired: boolean; readonly why: string } | null } | null;
  /** The Jev tier floor's scope fact (jevTierFloorScope involves_code; absent under scope all and on rows before 2026-10-13). */
  readonly codeFloor?: V7CodeFloorDetail;
  /** Per-prompt reassessment of a follow-up (switches.turnReassess; turn-engine.ts ReassessFact); absent when not evaluated. */
  readonly reassess?: { readonly direction: "up" | "down" | "same"; readonly basis: "current_action" | "task"; readonly fromTier: V7Tier; readonly toTier: V7Tier;
    readonly source: "newest" | "context"; readonly rawTier: V7Tier | null; readonly probabilities: Readonly<Record<string, number>> | null;
    readonly contextRawTier: V7Tier | null; readonly contextProbabilities: Readonly<Record<string, number>> | null; readonly downEnabled: boolean;
    readonly turnsSinceUp: number | null; readonly cooldown: boolean };
  /** Log-only fresh-session hint on a non-first new task (v7-live.ts V7FreshSessionHint; params.v7.freshSessionHint log). */
  readonly freshSessionHint?: { readonly contextTokens: number | "unknown"; readonly minContextTokens: number; readonly wouldSuggest: boolean; readonly estSavingPerCallUsd: number | "unknown";
    readonly estSwitchCostAvoidedUsd: number | null; readonly relationSource: string; readonly pNewTask: number | null };
  /** Effort ladders (§v7.5.3; turn-engine.ts EffortTurnFact): present when params.v7.effort is log or apply. */
  readonly effort?: V7TurnEffortDetail | V7TurnEffortError;
  readonly error?: string;
}
/** A ladder run that threw (turn-engine.ts EffortTurnError): the row's decision is the tier-action baseline. */
export const V7_EFFORT_ERRORS = ["ladder_error"] as const;
export interface V7TurnEffortError { readonly revision: string; readonly mode: "log" | "apply"; readonly error: (typeof V7_EFFORT_ERRORS)[number] }

/** Closed sets of the turn row's effort block (turn-engine.ts EffortTurnFact). */
export const V7_EFFORT_TURN_STAGES = [...V7_EFFORT_MAIN_STAGES, "follow_up", "held"] as const;
export const V7_EFFORT_TURN_SELECTORS = [...V7_EFFORT_SELECTORS, "keep"] as const;
export const V7_EFFORT_TURN_SOURCES = ["jev", "twin", "table", "none"] as const;
export const V7_EFFORT_TURN_CHECKS = ["ok", "rung_unsupported", "registry_unknown", "not_primary", "none"] as const;
export interface V7TurnEffortDetail {
  readonly revision: string; readonly mode: "log" | "apply"; readonly stage: (typeof V7_EFFORT_TURN_STAGES)[number]; readonly selector: (typeof V7_EFFORT_TURN_SELECTORS)[number];
  readonly source: (typeof V7_EFFORT_TURN_SOURCES)[number]; readonly leanAbove: number | null; readonly tier: V7Tier | null; readonly ladder: readonly string[] | null;
  readonly anchor: string | null; readonly rung: string | null; readonly collapsed: boolean; readonly check: (typeof V7_EFFORT_TURN_CHECKS)[number];
  readonly proposed: string | null; readonly wantApply: boolean; readonly reason: V7TurnReason;
  readonly baseline: { readonly proposed: string | null; readonly wantApply: boolean; readonly reason: V7TurnReason }; readonly differs: boolean;
}

/** involves_code as the floor-scope rule used it (turn-engine.ts CodeFloorFact). */
export interface V7CodeFloorDetail {
  readonly scope: "involves_code";
  readonly value: "yes" | "no";
  readonly source: "jev" | "failsafe" | "task";
  readonly noul: number | null;
  readonly jev: "ok" | "unavailable" | "not_asked";
  readonly jevWhy: string | null;
  readonly rotations: number;
  readonly taskBefore: "yes" | "no" | null;
  readonly floorApplied: boolean;
  /** The main-thread floor is lifted and the declared floor would have raised this code task (absent on rows before 2026-10-13). */
  readonly wouldFloor?: boolean;
}

export interface V7DefaultDetail {
  readonly schema: typeof V7_DEFAULT_ROW_SCHEMA;
  /** recordId of the decision row this default belongs to. */
  readonly decisionRecordId: string;
  readonly decisionKind: V7TurnRowKind | typeof V7_USER_CHANNEL_ROW_KIND;
  readonly why: (typeof V7_UNAVAILABLE_WHYS)[number];
  readonly tier: V7Tier;
}

export type V7RowBody =
  | { readonly kind: V7TurnRowKind; readonly v7: V7TurnDetail; readonly jevCalls: readonly JevCallLog[]; readonly actions: ActionTriple }
  | { readonly kind: "turn_default"; readonly v7: V7DefaultDetail; readonly actions: ActionTriple }
  | { readonly kind: typeof V7_USER_CHANNEL_ROW_KIND; readonly v7: V7TurnDetail & { readonly channel: V7UserChannelDetail }; readonly jevCalls: readonly JevCallLog[]; readonly actions: ActionTriple };

/** Header keys besides the common ones, per v7 kind (parse.ts KIND_KEYS). */
export const V7_KIND_KEYS: Readonly<Record<(typeof V7_ROW_KINDS)[number], readonly string[]>> = Object.freeze({
  turn_start: ["v7", "jevCalls", "actions"], turn_stay: ["v7", "jevCalls", "actions"], turn_repick: ["v7", "jevCalls", "actions"],
  compaction_shadow: ["v7", "jevCalls", "actions"], turn_default: ["v7", "actions"], user_channel: ["v7", "jevCalls", "actions"],
});

// ---------------------------------------------------------------- shape check

class Shape extends Error {
  readonly where: string;
  readonly why: string;
  constructor(where: string, why: string) { super(`${where}: ${why}`); this.where = where; this.why = why; }
}
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
function obj(v: unknown, w: string, keys: readonly string[], optional: readonly string[] = []): Obj {
  if (!isObj(v)) throw new Shape(w, "not an object");
  for (const k of Object.keys(v)) if (!keys.includes(k) && !optional.includes(k)) throw new Shape(w, `unknown key ${JSON.stringify(k)}`);
  for (const k of keys) if (!Object.hasOwn(v, k)) throw new Shape(w, `missing key ${JSON.stringify(k)}`);
  return v;
}
function oneOf<T extends string>(v: unknown, set: readonly T[], w: string): T {
  if (typeof v !== "string" || !(set as readonly string[]).includes(v)) throw new Shape(w, `must be one of ${set.join(", ")}`);
  return v as T;
}
const str = (v: unknown, w: string, max = 400): string => { if (typeof v !== "string" || v.length > max) throw new Shape(w, `not a string of ≤ ${max} chars`); return v; };
const strOrNull = (v: unknown, w: string, max = 400): void => { if (v !== null) str(v, w, max); };
const num = (v: unknown, w: string, lo = 0, hi = 1e12): number => { if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) throw new Shape(w, `not a number in [${lo}, ${hi}]`); return v; };
const numOrNull = (v: unknown, w: string, lo = 0, hi = 1e12): void => { if (v !== null) num(v, w, lo, hi); };
const bool = (v: unknown, w: string): boolean => { if (typeof v !== "boolean") throw new Shape(w, "not a boolean"); return v; };
const ACTION = /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._:-]+@[a-z]+$/;
const spec = (v: unknown, w: string): void => { if (typeof v !== "string" || !ACTION.test(v)) throw new Shape(w, "not a provider/model@effort action"); };
const specOrNull = (v: unknown, w: string): void => { if (v !== null) spec(v, w); };
const recOrNull = (v: unknown, w: string): void => { if (v !== null && !isObj(v)) throw new Shape(w, "not an object or null"); };

const TURN_KEYS = ["schema", "engine", "reason", "trigger", "task", "relation", "cache", "pick", "from", "proposed", "wantApply", "apply", "costComparison", "switchCost",
  "hold", "holdEnded", "default", "note", "warnings", "compaction", "jev", "message"] as const;

function turnDetail(kind: V7TurnRowKind, d: unknown, w: string, channel = false): void {
  const o = obj(d, w, TURN_KEYS, ["error", "codeFloor", "reassess", "freshSessionHint", "effort"]);
  if (o.schema !== V7_TURN_ROW_SCHEMA) throw new Shape(`${w}.schema`, `must be ${V7_TURN_ROW_SCHEMA}`);
  str(o.engine, `${w}.engine`, 64);
  const reason = oneOf(o.reason, V7_TURN_REASONS, `${w}.reason`);
  if (!KIND_REASONS[kind].includes(reason)) throw new Shape(`${w}.reason`, `${reason} is not a ${kind} reason`);
  if (o.trigger !== null) oneOf(o.trigger, ["cold", "compaction"] as const, `${w}.trigger`);
  if ((kind === "turn_repick") !== (o.trigger !== null) && kind !== "compaction_shadow") throw new Shape(`${w}.trigger`, "a turn_repick (and only it, or a compaction_shadow) carries a trigger");
  if (kind === "compaction_shadow" && o.trigger !== "compaction") throw new Shape(`${w}.trigger`, "a compaction_shadow is triggered by a compaction");
  if (kind === "turn_repick" && (reason === "compaction_repick") !== (o.trigger === "compaction")) throw new Shape(`${w}.trigger`, "compaction_repick ⇔ trigger compaction");
  if (o.task !== null) {
    const t = obj(o.task, `${w}.task`, ["index", "tier", "tierAction", "oneTurn"]);
    num(t.index, `${w}.task.index`, 0, 1e9);
    oneOf(t.tier, V7_TIERS, `${w}.task.tier`);
    spec(t.tierAction, `${w}.task.tierAction`);
    if (t.oneTurn !== null) { const x = obj(t.oneTurn, `${w}.task.oneTurn`, ["action", "reason"]); spec(x.action, `${w}.task.oneTurn.action`); oneOf(x.reason, ["simple_question", "quick_question_cap"] as const, `${w}.task.oneTurn.reason`); }
  }
  if (o.relation !== null) {
    const r = obj(o.relation, `${w}.relation`, ["value", "source", "pNewTask", "correction", "why"]);
    oneOf(r.value, ["new_task", "follow_up"] as const, `${w}.relation.value`);
    const src = oneOf(r.source, ["jev", "cues", "first_turn", "later_answer"] as const, `${w}.relation.source`);
    if (src === "later_answer" && (r.value !== "follow_up" || !channel)) throw new Shape(`${w}.relation.source`, "later_answer only on a user_channel follow-up");
    numOrNull(r.pNewTask, `${w}.relation.pNewTask`, 0, 1);
    bool(r.correction, `${w}.relation.correction`);
    str(r.why, `${w}.relation.why`);
  }
  if (kind === "turn_start" && reason !== "policy_error" && (o.relation as Obj | null)?.value !== "new_task") throw new Shape(`${w}.relation`, "a turn_start is a new task");
  const c = obj(o.cache, `${w}.cache`, ["revision", "state", "rule", "evidence", "basis"]);
  oneOf(c.state, ["warm", "cold", "unknown"] as const, `${w}.cache.state`);
  str(c.rule, `${w}.cache.rule`, 64);
  if (!isObj(c.evidence)) throw new Shape(`${w}.cache.evidence`, "not an object");
  oneOf(c.basis, ["current_line", "served_line_shadow"] as const, `${w}.cache.basis`);
  recOrNull(o.pick, `${w}.pick`);
  if ((kind === "turn_repick" || kind === "compaction_shadow") && o.pick === null) throw new Shape(`${w}.pick`, `a ${kind} carries its pick`);
  specOrNull(o.from, `${w}.from`);
  specOrNull(o.proposed, `${w}.proposed`);
  const want = bool(o.wantApply, `${w}.wantApply`);
  if (want && o.proposed === null) throw new Shape(`${w}.wantApply`, "an apply needs a proposed action");
  if (kind === "compaction_shadow" && want) throw new Shape(`${w}.wantApply`, "a compaction_shadow is log only (never applies)");
  const a = obj(o.apply, `${w}.apply`, ["kind", "reason"]);
  const ak = oneOf(a.kind, V7_APPLY_KINDS, `${w}.apply.kind`);
  strOrNull(a.reason, `${w}.apply.reason`);
  if (!want && ak !== "none") throw new Shape(`${w}.apply.kind`, "nothing wanted → none");
  if (want && ak === "none") throw new Shape(`${w}.apply.kind`, "a wanted apply has an outcome");
  recOrNull(o.costComparison, `${w}.costComparison`);
  recOrNull(o.switchCost, `${w}.switchCost`);
  if (o.hold !== null) { const h = obj(o.hold, `${w}.hold`, ["kind", "action"]); oneOf(h.kind, ["user_pin", "manual_task"] as const, `${w}.hold.kind`); spec(h.action, `${w}.hold.action`); }
  bool(o.holdEnded, `${w}.holdEnded`);
  if (o.default !== null) { const x = obj(o.default, `${w}.default`, ["why", "tier"]); oneOf(x.why, V7_UNAVAILABLE_WHYS, `${w}.default.why`); oneOf(x.tier, V7_TIERS, `${w}.default.tier`); }
  strOrNull(o.note, `${w}.note`);
  if (!Array.isArray(o.warnings) || o.warnings.length > 16) throw new Shape(`${w}.warnings`, "≤ 16 strings");
  o.warnings.forEach((x, i) => str(x, `${w}.warnings[${i}]`));
  if (o.compaction !== null) {
    const x = obj(o.compaction, `${w}.compaction`, ["runInProgress", "willRetry", "reason", "mode", "tokensBefore"]);
    bool(x.runInProgress, `${w}.compaction.runInProgress`); bool(x.willRetry, `${w}.compaction.willRetry`); str(x.reason, `${w}.compaction.reason`, 32);
    oneOf(x.mode, ["repick", "shadow"] as const, `${w}.compaction.mode`); numOrNull(x.tokensBefore, `${w}.compaction.tokensBefore`);
  }
  if ((kind === "compaction_shadow" || (kind === "turn_repick" && o.trigger === "compaction")) !== (o.compaction !== null)) throw new Shape(`${w}.compaction`, "present exactly on compaction rows");
  const j = obj(o.jev, `${w}.jev`, ["calls", "ok", "unavailable", "latencyMs", "decisionMs"]);
  const calls = num(j.calls, `${w}.jev.calls`, 0, 1e4);
  if (num(j.ok, `${w}.jev.ok`, 0, 1e4) + num(j.unavailable, `${w}.jev.unavailable`, 0, 1e4) !== calls) throw new Shape(`${w}.jev`, "ok + unavailable = calls");
  if (j.latencyMs !== null) { const l = obj(j.latencyMs, `${w}.jev.latencyMs`, ["p50", "p95", "max"]); num(l.p50, `${w}.jev.latencyMs.p50`); num(l.p95, `${w}.jev.latencyMs.p95`); num(l.max, `${w}.jev.latencyMs.max`); }
  else if (calls > 0) throw new Shape(`${w}.jev.latencyMs`, "present when calls were made");
  num(j.decisionMs, `${w}.jev.decisionMs`);
  if (o.message !== null) {
    const m = obj(o.message, `${w}.message`, ["seq", "chars", "attachments", "firstOfSession", "idleMs", "simpleQuestion"]);
    num(m.seq, `${w}.message.seq`, 0, 1e9); num(m.chars, `${w}.message.chars`, 0, 1e9); num(m.attachments, `${w}.message.attachments`, 0, 1e4);
    bool(m.firstOfSession, `${w}.message.firstOfSession`); numOrNull(m.idleMs, `${w}.message.idleMs`);
    if (m.simpleQuestion !== null) { const s = obj(m.simpleQuestion, `${w}.message.simpleQuestion`, ["fired", "why"]); bool(s.fired, `${w}.message.simpleQuestion.fired`); str(s.why, `${w}.message.simpleQuestion.why`); }
  } else if (kind !== "compaction_shadow" && !(kind === "turn_repick" && o.trigger === "compaction")) throw new Shape(`${w}.message`, "a user-message decision carries message metadata");
  if (o.codeFloor !== undefined) {
    const c = obj(o.codeFloor, `${w}.codeFloor`, ["scope", "value", "source", "noul", "jev", "jevWhy", "rotations", "taskBefore", "floorApplied"], ["wouldFloor"]);
    oneOf(c.scope, ["involves_code"] as const, `${w}.codeFloor.scope`);
    oneOf(c.value, ["yes", "no"] as const, `${w}.codeFloor.value`);
    oneOf(c.source, ["jev", "failsafe", "task"] as const, `${w}.codeFloor.source`);
    numOrNull(c.noul, `${w}.codeFloor.noul`, 0, 1);
    const jev = oneOf(c.jev, ["ok", "unavailable", "not_asked"] as const, `${w}.codeFloor.jev`);
    strOrNull(c.jevWhy, `${w}.codeFloor.jevWhy`, 200);
    num(c.rotations, `${w}.codeFloor.rotations`, 0, 8);
    if (c.taskBefore !== null) oneOf(c.taskBefore, ["yes", "no"] as const, `${w}.codeFloor.taskBefore`);
    bool(c.floorApplied, `${w}.codeFloor.floorApplied`);
    if ((jev === "ok") !== (c.noul !== null)) throw new Shape(`${w}.codeFloor.noul`, "present exactly when Jev answered");
    if (c.wouldFloor !== undefined && bool(c.wouldFloor, `${w}.codeFloor.wouldFloor`) && (c.floorApplied === true || c.value !== "yes")) {
      throw new Shape(`${w}.codeFloor.wouldFloor`, "only on a code fact (value yes) the floor did not apply to");
    }
  }
  // Cross-checks (2026-10-13): an unfloored cheap pick is a code fact the floor did not apply to; wouldFloor audits a task tier
  // below the declared balanced floor; a warm up-move carries the pick (its Q-TIER vector).
  const pick = isObj(o.pick) ? o.pick : null;
  const cf = isObj(o.codeFloor) ? o.codeFloor : null;
  if (reason === "jev_cheap_code_unfloored" || pick?.pickReason === "jev_cheap_code_unfloored") {
    if (cf === null || cf.value !== "yes" || cf.floorApplied !== false) throw new Shape(`${w}.codeFloor`, "jev_cheap_code_unfloored needs a code fact (value yes) the floor did not apply to");
  }
  if (cf?.wouldFloor === true) {
    const tier = pick !== null ? pick.taskTier : isObj(o.task) ? o.task.tier : null;
    if (tier !== "cheap") throw new Shape(`${w}.codeFloor.wouldFloor`, "only on a task tier below balanced");
  }
  if (o.reassess !== undefined) {
    const r = obj(o.reassess, `${w}.reassess`, ["direction", "basis", "fromTier", "toTier", "source", "rawTier", "probabilities", "contextRawTier", "contextProbabilities", "downEnabled", "turnsSinceUp", "cooldown"]);
    const dir = oneOf(r.direction, ["up", "down", "same"] as const, `${w}.reassess.direction`);
    oneOf(r.basis, ["current_action", "task"] as const, `${w}.reassess.basis`);
    const from = oneOf(r.fromTier, V7_TIERS, `${w}.reassess.fromTier`);
    const to = oneOf(r.toTier, V7_TIERS, `${w}.reassess.toTier`);
    const src = oneOf(r.source, ["newest", "context"] as const, `${w}.reassess.source`);
    if (r.rawTier !== null) oneOf(r.rawTier, V7_TIERS, `${w}.reassess.rawTier`);
    recOrNull(r.probabilities, `${w}.reassess.probabilities`);
    if (r.contextRawTier !== null) oneOf(r.contextRawTier, V7_TIERS, `${w}.reassess.contextRawTier`);
    recOrNull(r.contextProbabilities, `${w}.reassess.contextProbabilities`);
    const downOn = bool(r.downEnabled, `${w}.reassess.downEnabled`);
    numOrNull(r.turnsSinceUp, `${w}.reassess.turnsSinceUp`, 0, 1e9);
    const cool = bool(r.cooldown, `${w}.reassess.cooldown`);
    if (cool !== (reason === "reassess_down_cooldown")) throw new Shape(`${w}.reassess.cooldown`, "true exactly on a reassess_down_cooldown");
    const want = reason === "jev_reassess_up" ? "up" : reason === "jev_reassess_down" || reason === "reassess_down_held" || reason === "reassess_down_cooldown" ? "down" : null;
    if (want !== null && dir !== want) throw new Shape(`${w}.reassess.direction`, `${reason} is a ${want} move`);
    // A down move rests on the context answer only (review B1), and only with down moves enabled.
    if (dir === "down" && src !== "context") throw new Shape(`${w}.reassess.source`, "a down reassessment uses the context Q-TIER only");
    if (want === "down" && !downOn) throw new Shape(`${w}.reassess.downEnabled`, `${reason} needs switches.turnReassessDown`);
    const RK = { cheap: 0, balanced: 1, strong: 2 } as const;
    if ((dir === "up" && RK[to] <= RK[from]) || (dir === "down" && RK[to] >= RK[from])) throw new Shape(`${w}.reassess.toTier`, `not a ${dir} move from ${from}`);
  }
  if (o.freshSessionHint !== undefined) {
    const h = obj(o.freshSessionHint, `${w}.freshSessionHint`, ["contextTokens", "minContextTokens", "wouldSuggest", "estSavingPerCallUsd", "estSwitchCostAvoidedUsd", "relationSource", "pNewTask"]);
    if (h.contextTokens !== "unknown") num(h.contextTokens, `${w}.freshSessionHint.contextTokens`, 0, 1e9);
    num(h.minContextTokens, `${w}.freshSessionHint.minContextTokens`, 0, 1e9);
    const sug = bool(h.wouldSuggest, `${w}.freshSessionHint.wouldSuggest`);
    if (sug !== (typeof h.contextTokens === "number" && h.contextTokens >= (h.minContextTokens as number))) throw new Shape(`${w}.freshSessionHint.wouldSuggest`, "true exactly when contextTokens is known and ≥ minContextTokens");
    if (h.estSavingPerCallUsd !== "unknown") num(h.estSavingPerCallUsd, `${w}.freshSessionHint.estSavingPerCallUsd`, 0, 1e6);
    numOrNull(h.estSwitchCostAvoidedUsd, `${w}.freshSessionHint.estSwitchCostAvoidedUsd`, -1e6, 1e6);
    oneOf(h.relationSource, ["jev", "cues"] as const, `${w}.freshSessionHint.relationSource`);
    numOrNull(h.pNewTask, `${w}.freshSessionHint.pNewTask`, 0, 1);
    const rel = isObj(o.relation) ? o.relation : null;
    if (rel?.value !== "new_task" || rel.source === "first_turn") throw new Shape(`${w}.freshSessionHint`, "only on a new task that is not the session's first message");
  }
  // A reassessment move (or a withheld down move) carries its pick (the Q-TIER vector) and the reassess block.
  if (reason === "jev_reassess_up" || reason === "jev_reassess_down" || reason === "reassess_down_held" || reason === "reassess_down_cooldown") {
    if (pick === null) throw new Shape(`${w}.pick`, `a ${reason} carries its pick (the Q-TIER vector)`);
    if (o.reassess === undefined) throw new Shape(`${w}.reassess`, `a ${reason} carries the reassess block`);
    if (reason === "reassess_down_held" && o.switchCost === null) throw new Shape(`${w}.switchCost`, "a reassess_down_held carries the switch-cost inputs");
  }
  if (o.effort !== undefined) effortDetail(o.effort, `${w}.effort`, o);
  if (o.error !== undefined) str(o.error, `${w}.error`, 300);
}

/** The effort block: closed sets, the rung on its ladder, a collapsed ladder has one rung, and in apply mode the row is the ladder decision. */
function effortDetail(d: unknown, w: string, row: Obj): void {
  if (isObj(d) && Object.hasOwn(d, "error")) {
    const x = obj(d, w, ["revision", "mode", "error"]);
    if (x.revision !== V7_EFFORT_REVISION) throw new Shape(`${w}.revision`, `must be ${V7_EFFORT_REVISION}`);
    oneOf(x.mode, ["log", "apply"] as const, `${w}.mode`);
    oneOf(x.error, V7_EFFORT_ERRORS, `${w}.error`);
    return;
  }
  const e = obj(d, w, ["revision", "mode", "stage", "selector", "source", "leanAbove", "tier", "ladder", "anchor", "rung", "collapsed", "check", "proposed", "wantApply", "reason", "baseline", "differs"]);
  if (e.revision !== V7_EFFORT_REVISION) throw new Shape(`${w}.revision`, `must be ${V7_EFFORT_REVISION}`);
  const mode = oneOf(e.mode, ["log", "apply"] as const, `${w}.mode`);
  const stage = oneOf(e.stage, V7_EFFORT_TURN_STAGES, `${w}.stage`);
  const sel = oneOf(e.selector, V7_EFFORT_TURN_SELECTORS, `${w}.selector`);
  oneOf(e.source, V7_EFFORT_TURN_SOURCES, `${w}.source`);
  numOrNull(e.leanAbove, `${w}.leanAbove`, 0, 1.0001);
  if (e.tier !== null) oneOf(e.tier, V7_TIERS, `${w}.tier`);
  const check = oneOf(e.check, V7_EFFORT_TURN_CHECKS, `${w}.check`);
  const keep = stage === "follow_up" || stage === "held";
  if (keep !== (sel === "keep")) throw new Shape(`${w}.selector`, "keep exactly on follow_up and held");
  if (keep !== (e.source === "none")) throw new Shape(`${w}.source`, "none exactly on follow_up and held");
  if (keep) {
    if (e.ladder !== null || e.anchor !== null || e.rung !== null || e.tier !== null || check !== "none") throw new Shape(w, "a kept stage has no ladder, anchor, rung or tier");
  } else {
    if (e.tier === null) throw new Shape(`${w}.tier`, "a picked stage names its tier");
    if (!Array.isArray(e.ladder) || e.ladder.length === 0 || e.ladder.length > 8) throw new Shape(`${w}.ladder`, "1–8 actions");
    e.ladder.forEach((x, i) => spec(x, `${w}.ladder[${i}]`));
    spec(e.anchor, `${w}.anchor`); spec(e.rung, `${w}.rung`);
    if (!e.ladder.includes(e.anchor) || !e.ladder.includes(e.rung)) throw new Shape(`${w}.rung`, "anchor and rung are on the ladder");
    const lineOf = (a: unknown) => String(a).slice(0, String(a).lastIndexOf("@"));
    if (!e.ladder.every((x) => lineOf(x) === lineOf(e.anchor))) throw new Shape(`${w}.ladder`, "one model line (the anchor's)");
    if (check === "none" || (check !== "ok" && e.rung !== e.anchor)) throw new Shape(`${w}.check`, "a non-ok check keeps the anchor");
  }
  if (bool(e.collapsed, `${w}.collapsed`) && (!Array.isArray(e.ladder) || e.ladder.length !== 1)) throw new Shape(`${w}.collapsed`, "a collapsed ladder serves one rung");
  specOrNull(e.proposed, `${w}.proposed`);
  const want = bool(e.wantApply, `${w}.wantApply`);
  const reason = oneOf(e.reason, V7_TURN_REASONS, `${w}.reason`);
  const b = obj(e.baseline, `${w}.baseline`, ["proposed", "wantApply", "reason"]);
  specOrNull(b.proposed, `${w}.baseline.proposed`);
  const bWant = bool(b.wantApply, `${w}.baseline.wantApply`);
  const bReason = oneOf(b.reason, V7_TURN_REASONS, `${w}.baseline.reason`);
  if (bool(e.differs, `${w}.differs`) !== (e.proposed !== b.proposed || want !== bWant)) throw new Shape(`${w}.differs`, "true exactly when proposed or wantApply differ from the baseline");
  // apply: the row's decision is the ladder decision; log: the row's decision is the baseline (nothing of the ladder applied).
  const [p, wa, r] = mode === "apply" ? [e.proposed, want, reason] : [b.proposed, bWant, bReason];
  if (row.proposed !== p || row.wantApply !== wa || row.reason !== r) throw new Shape(`${w}.mode`, `the ${mode} row's decision must be the ${mode === "apply" ? "ladder" : "baseline"} decision`);
}

const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
function userChannelDetail(d: unknown, w: string): void {
  if (!isObj(d)) throw new Shape(w, "not an object");
  const { channel, ...rest } = d;
  const c = obj(channel, `${w}.channel`, ["revision", "phase", "decisionKind", "tool", "committed", "superseded", "effective"], ["finalGate"]);
  if (c.finalGate !== undefined) {
    const g = obj(c.finalGate, `${w}.channel.finalGate`, ["verdict", "why", "window", "costComparison", "switchCost"]);
    oneOf(g.verdict, ["pass", "held"] as const, `${w}.channel.finalGate.verdict`);
    str(g.why, `${w}.channel.finalGate.why`);
    recOrNull(g.window, `${w}.channel.finalGate.window`);
    recOrNull(g.costComparison, `${w}.channel.finalGate.costComparison`);
    recOrNull(g.switchCost, `${w}.channel.finalGate.switchCost`);
  }
  if (c.revision !== "user-channel/v1") throw new Shape(`${w}.channel.revision`, "must be user-channel/v1");
  const phase = oneOf(c.phase, V7_USER_CHANNEL_PHASES, `${w}.channel.phase`);
  const kind = oneOf(c.decisionKind, V7_TURN_ROW_KINDS, `${w}.channel.decisionKind`);
  if (kind === "compaction_shadow") throw new Shape(`${w}.channel.decisionKind`, "an answer is not a compaction");
  if (typeof c.tool !== "string" || !TOOL_NAME.test(c.tool)) throw new Shape(`${w}.channel.tool`, "not an exact tool name");
  turnDetail(kind, rest, w, true);
  const committed = bool(c.committed, `${w}.channel.committed`);
  const superseded = bool(c.superseded, `${w}.channel.superseded`);
  const apply = isObj(rest.apply) ? rest.apply.kind : undefined;
  const effective = bool(c.effective, `${w}.channel.effective`);
  if (superseded && (apply !== "refused" || rest.wantApply !== true)) throw new Shape(`${w}.channel.superseded`, "only a wanted move refused at settle is superseded");
  if (superseded && !committed) throw new Shape(`${w}.channel.superseded`, "a superseded answer was committed (only the effective move can be dropped)");
  if (effective && (superseded || rest.wantApply !== true)) throw new Shape(`${w}.channel.effective`, "the effective answer is the step's one wanted, unsuperseded move");
  if (!committed && (apply === "applied" || apply === "shadow_suppressed")) throw new Shape(`${w}.channel.committed`, "an applied answer is committed");
  const rel = isObj(rest.relation) ? rest.relation : null;
  // A later answer never starts a task: it is a follow-up of the step's task (no Q-REL).
  if (phase === "later" && (kind === "turn_start" || (rel !== null && rel.source !== "later_answer"))) throw new Shape(`${w}.channel.phase`, "a later answer is a later_answer follow-up");
  if (phase === "first" && rel?.source === "later_answer") throw new Shape(`${w}.channel.phase`, "the first answer runs D1");
  if (isObj(rest.message) && rest.message.firstOfSession !== false) throw new Shape(`${w}.message.firstOfSession`, "an answer is never the session's first message");
}

function defaultDetail(d: unknown, w: string): void {
  const o = obj(d, w, ["schema", "decisionRecordId", "decisionKind", "why", "tier"]);
  if (o.schema !== V7_DEFAULT_ROW_SCHEMA) throw new Shape(`${w}.schema`, `must be ${V7_DEFAULT_ROW_SCHEMA}`);
  str(o.decisionRecordId, `${w}.decisionRecordId`);
  oneOf(o.decisionKind, [...V7_TURN_ROW_KINDS, V7_USER_CHANNEL_ROW_KIND], `${w}.decisionKind`);
  oneOf(o.why, V7_UNAVAILABLE_WHYS, `${w}.why`);
  oneOf(o.tier, V7_TIERS, `${w}.tier`);
}

/** Shape error of a v7 row's `v7` body (null when valid). */
export function v7RowShapeError(kind: string, v7: unknown): { readonly where: string; readonly why: string } | null {
  try {
    if (kind === "turn_default") defaultDetail(v7, "record.v7");
    else if ((V7_TURN_ROW_KINDS as readonly string[]).includes(kind)) turnDetail(kind as V7TurnRowKind, v7, "record.v7");
    else if (kind === V7_USER_CHANNEL_ROW_KIND) userChannelDetail(v7, "record.v7");
    else return { where: "record.kind", why: `${kind} is not a v7 row kind` };
    return null;
  } catch (error) {
    if (error instanceof Shape) return { where: error.where, why: error.why };
    throw error;
  }
}
