/**
 * OWNER: live A/B + user feedback + inherited-default guard (router v6, params.v6.liveAB / params.v6.inheritedDefaultGuard).
 * Leaf contract module for the decision-log `control` rows these features write, so parse.ts (packaged with the native τ²
 * cell) validates them fail closed without importing the runtime (live-ab.ts) or the extension. Only node:crypto.
 *
 * A `user_feedback` row keeps the user's note verbatim in the LOCAL decision log only (§v6.10.7); aggregates
 * (scripts/liveab-report.ts) read its sha256 and length, never the text, and no model or Jev call reads it.
 */
import { createHash } from "node:crypto";

export const LIVEAB_REVISION = "live-ab/v1" as const;
/**
 * Router v7 rows (params.v7.switches.liveAB, docs/spec/router-v7.md §v7.14.1): three arms (router / control / random2)
 * drawn on seeded weights. Same control names as v6; the detail's revision selects the v7 shape.
 */
export const LIVEAB_V7_ROW_REVISION = "live-ab-v7/v1" as const;
export const LIVEAB_V7_ARMS = ["router", "control", "random2"] as const;
export type LiveAbV7Arm = (typeof LIVEAB_V7_ARMS)[number];
export const LIVEAB_V7_UNIT_KINDS = ["phi_session", "router_session", "cold_task"] as const;
export type LiveAbV7Weights = Readonly<Record<LiveAbV7Arm, number>>;

/** v7 arm of a draw in [0, 1): cumulative weights in the order router, control, random2. */
export function v7ArmForDraw(draw: number, w: LiveAbV7Weights): LiveAbV7Arm {
  const total = w.router + w.control + w.random2;
  const x = draw * total;
  return x < w.router ? "router" : x < w.router + w.control ? "control" : "random2";
}
/** Assignment probability of an arm (its weight over the total). */
export function v7Propensity(arm: LiveAbV7Arm, w: LiveAbV7Weights): number {
  return w[arm] / (w.router + w.control + w.random2);
}
export const INHERITED_GUARD_REVISION = "inherited-default-guard/v1" as const;

export const LIVEAB_ARMS = ["router", "control"] as const;
export type LiveAbArm = (typeof LIVEAB_ARMS)[number];
/**
 * How the session's arm was settled: `drawn` (seeded draw on this unit), `session_entry` (the assignment persisted in the
 * resumed / forked Phi session), `process_sticky` (a later Phi session in the same process keeps the process's arm),
 * `parent_session` (a child Phi process inherits its parent's arm through PHI_ROUTER_LIVEAB_PARENT), `env_override`
 * (PHI_ROUTER_LIVEAB=off: router, excluded from analysis).
 */
export const LIVEAB_SOURCES = ["drawn", "session_entry", "process_sticky", "parent_session", "env_override"] as const;
export type LiveAbSource = (typeof LIVEAB_SOURCES)[number];
/** phi_session / router_session: the session unit (default); task: a cold-cache new task (liveAB.unit task_cold). */
export const LIVEAB_UNIT_KINDS = ["phi_session", "router_session", "task"] as const;
export const LIVEAB_UNITS = ["session", "task_cold"] as const;

export const LIVEAB_ASSIGNMENT_CONTROL = "liveab_assignment" as const;
export const USER_FEEDBACK_CONTROL = "user_feedback" as const;
export const LIVEAB_OUTCOME_SIGNAL_CONTROL = "liveab_outcome_signal" as const;
export const LIVEAB_SESSION_SUMMARY_CONTROL = "liveab_session_summary" as const;
export const INHERITED_DEFAULT_NOTICE_CONTROL = "inherited_default_notice" as const;
export const INHERITED_DEFAULT_OVERRIDE_CONTROL = "inherited_default_override" as const;
/** The control arm's start at a new task (one row per new task: applied / unchanged / held / refused / rejected). */
export const LIVEAB_CONTROL_START_CONTROL = "liveab_control_start" as const;
export const LIVEAB_CONTROLS = [LIVEAB_ASSIGNMENT_CONTROL, LIVEAB_CONTROL_START_CONTROL, USER_FEEDBACK_CONTROL, LIVEAB_OUTCOME_SIGNAL_CONTROL, LIVEAB_SESSION_SUMMARY_CONTROL,
  INHERITED_DEFAULT_NOTICE_CONTROL, INHERITED_DEFAULT_OVERRIDE_CONTROL] as const;

export const USER_FEEDBACK_KINDS = ["good", "bad", "outcome"] as const;
export type UserFeedbackKind = (typeof USER_FEEDBACK_KINDS)[number];
export const USER_OUTCOMES = ["merged", "abandoned", "failed"] as const;
export type UserOutcome = (typeof USER_OUTCOMES)[number];
export const USER_FEEDBACK_MAX_NOTE = 2000;
/** Outcome proxies read from the agent's own bash commands (log only, never a routing input). */
export const OUTCOME_SIGNALS = ["pr_create", "git_push", "pr_merge"] as const;
export type OutcomeSignal = (typeof OUTCOME_SIGNALS)[number];
export const OUTCOME_SIGNAL_SOURCES = ["agent", "user_bash"] as const;

/** Where the model in force at session start came from (inherited-default guard). */
export const START_ORIGINS = ["inherited", "explicit", "router_proposed", "unknown"] as const;
export type StartOrigin = (typeof START_ORIGINS)[number];
export const GUARD_MODES = ["notice", "apply"] as const;
export const GUARD_OVERRIDE_OUTCOMES = ["applied", "unchanged", "refused", "rejected"] as const;
export const CONTROL_START_OUTCOMES = ["applied", "unchanged", "held", "refused", "rejected"] as const;
export const LIVEAB_COST_BASIS = "phi_message_cost_plus_jev" as const;

/** User switch: `PHI_ROUTER_LIVEAB=off` forces the router arm for this process's sessions (logged, excluded from analysis). */
export const LIVEAB_ENV = "PHI_ROUTER_LIVEAB" as const;
/** Parent → child Phi process: the parent's assignment (JSON) so a child session keeps its arm. */
export const LIVEAB_PARENT_ENV = "PHI_ROUTER_LIVEAB_PARENT" as const;
/** Phi session custom entry carrying the assignment (resume / fork keep the arm). */
export const LIVEAB_ENTRY_TYPE = "phi-router-liveab-v1" as const;

export interface LiveAbParams {
  readonly revision: typeof LIVEAB_REVISION;
  /** Probability a session is assigned the router arm. */
  readonly pRouter: number;
  /** Control arm's fixed start, `provider/model@effort`. */
  readonly controlAction: string;
  readonly seed: string;
  /**
   * Randomization unit: absent / "session" = one draw per Phi session (default); "task_cold" = a new task is a new unit,
   * redrawn only when the cache is cold (no model call for ≥ coldAfterMs), so an arm change never breaks a warm cache.
   */
  readonly unit?: (typeof LIVEAB_UNITS)[number];
  readonly coldAfterMs?: number;
}
export interface InheritedDefaultGuardParams {
  readonly revision: typeof INHERITED_GUARD_REVISION;
  readonly mode: (typeof GUARD_MODES)[number];
  /** Model ids (any provider, any effort) whose inherited use triggers the guard. */
  readonly expensiveModels: readonly string[];
  /**
   * Optional separate factor (notice mode only): the notice is shown iff a draw on its own seed (sha256(seed NUL Phi
   * session id)) is < pShow, independently of the live A/B arm and in both arms; a withheld notice is logged.
   */
  readonly factor?: { readonly pShow: number; readonly seed: string };
}

type Obj = Record<string, unknown>;
type ShapeError = { readonly where: string; readonly why: string } | null;
const SPEC = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+@(off|minimal|low|medium|high|xhigh|max)$/;
const HEX64 = /^[0-9a-f]{64}$/;

class Shape extends Error {
  readonly where: string;
  readonly why: string;
  constructor(where: string, why: string) { super(`${where}: ${why}`); this.where = where; this.why = why; }
}
function obj(v: unknown, w: string, keys: readonly string[]): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Shape(w, "must be an object");
  const o = v as Obj;
  for (const k of keys) if (!Object.hasOwn(o, k)) throw new Shape(w, `missing ${k}`);
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Shape(w, `unknown key ${JSON.stringify(k)}`);
  return o;
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], w: string): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) throw new Shape(w, `must be one of ${allowed.join(", ")}`);
  return v as T;
}
function str(v: unknown, w: string, max = 200): string {
  if (typeof v !== "string" || v === "" || v.length > max) throw new Shape(w, `must be a non-empty string of at most ${max} chars`);
  return v;
}
function strOrNull(v: unknown, w: string, max = 200): string | null { return v === null ? null : str(v, w, max); }
function int(v: unknown, w: string): number {
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 1e9) throw new Shape(w, "must be a non-negative integer");
  return v as number;
}
function num(v: unknown, w: string, lo: number, hi: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) throw new Shape(w, `must be a number in [${lo}, ${hi}]`);
  return v;
}
function spec(v: unknown, w: string): string {
  if (typeof v !== "string" || !SPEC.test(v)) throw new Shape(w, "must be an exact provider/model@effort");
  return v;
}
function counts(v: unknown, w: string, keys: readonly string[]): void {
  const o = obj(v, w, keys);
  for (const k of keys) int(o[k], `${w}.${k}`);
}

/** Arm a draw implies: router iff draw < pRouter. */
export function armForDraw(draw: number, pRouter: number): LiveAbArm {
  return draw < pRouter ? "router" : "control";
}
export function noteSha256(note: string): string {
  return createHash("sha256").update(note, "utf8").digest("hex");
}

function assignmentDetail(d: unknown, w: string): void {
  const o = obj(d, w, ["revision", "arm", "source", "unitKey", "unitKind", "phiSessionId", "sessionReason", "seed", "pRouter", "draw", "controlAction",
    "excludedFromAnalysis", "envOverride", "parent"]);
  if (o.revision !== LIVEAB_REVISION) throw new Shape(`${w}.revision`, `must be ${LIVEAB_REVISION}`);
  const arm = oneOf(o.arm, LIVEAB_ARMS, `${w}.arm`);
  const source = oneOf(o.source, LIVEAB_SOURCES, `${w}.source`);
  str(o.unitKey, `${w}.unitKey`);
  oneOf(o.unitKind, LIVEAB_UNIT_KINDS, `${w}.unitKind`);
  strOrNull(o.phiSessionId, `${w}.phiSessionId`);
  strOrNull(o.sessionReason, `${w}.sessionReason`, 32);
  str(o.seed, `${w}.seed`);
  const p = num(o.pRouter, `${w}.pRouter`, 0, 1);
  const draw = o.draw === null ? null : num(o.draw, `${w}.draw`, 0, 0.9999999999999999);
  spec(o.controlAction, `${w}.controlAction`);
  if (typeof o.excludedFromAnalysis !== "boolean") throw new Shape(`${w}.excludedFromAnalysis`, "must be a boolean");
  if (o.envOverride !== null) oneOf(o.envOverride, ["off", "invalid"] as const, `${w}.envOverride`);
  if (o.parent !== null) {
    // unitKey: the parent's randomization unit (a child folds into it in the analysis); null when the parent did not say.
    const pa = obj(o.parent, `${w}.parent`, ["phiSessionId", "arm", "unitKey"]);
    strOrNull(pa.phiSessionId, `${w}.parent.phiSessionId`);
    strOrNull(pa.unitKey, `${w}.parent.unitKey`);
    oneOf(pa.arm, LIVEAB_ARMS, `${w}.parent.arm`);
    if (pa.arm !== arm && source === "parent_session") throw new Shape(`${w}.parent.arm`, "a parent_session assignment carries its parent's arm");
  }
  if (source === "parent_session" && o.parent === null) throw new Shape(`${w}.parent`, "required for a parent_session assignment");
  if (source === "env_override" && (arm !== "router" || o.excludedFromAnalysis !== true || o.envOverride !== "off")) {
    throw new Shape(`${w}.source`, "env_override is the router arm, envOverride off, excluded from analysis");
  }
  if (source !== "env_override" && o.envOverride === "off") throw new Shape(`${w}.envOverride`, "off forces source env_override");
  if (source === "drawn") {
    if (draw === null) throw new Shape(`${w}.draw`, "required for a drawn assignment");
    if (armForDraw(draw, p) !== arm) throw new Shape(`${w}.arm`, `draw ${draw} vs pRouter ${p} implies ${armForDraw(draw, p)}`);
  }
}

/** The arms a row's revision allows: v6 rows (live-ab/v1) router / control; v7 rows also random2. */
function armsOf(o: Obj, w: string): readonly string[] {
  if (o.revision === LIVEAB_REVISION) return LIVEAB_ARMS;
  if (o.revision === LIVEAB_V7_ROW_REVISION) return LIVEAB_V7_ARMS;
  throw new Shape(`${w}.revision`, `must be ${LIVEAB_REVISION} or ${LIVEAB_V7_ROW_REVISION}`);
}

function feedbackDetail(d: unknown, w: string): void {
  const o = obj(d, w, ["revision", "kind", "outcome", "note", "noteSha256", "noteChars", "arm", "phiSessionId", "requestKey", "taskKey"]);
  const arms = armsOf(o, w);
  const kind = oneOf(o.kind, USER_FEEDBACK_KINDS, `${w}.kind`);
  if (kind === "outcome") oneOf(o.outcome, USER_OUTCOMES, `${w}.outcome`);
  else if (o.outcome !== null) throw new Shape(`${w}.outcome`, "null unless kind is outcome");
  if (o.note === null) {
    if (o.noteSha256 !== null || o.noteChars !== 0) throw new Shape(`${w}.noteSha256`, "null hash and 0 chars without a note");
  } else {
    const note = str(o.note, `${w}.note`, USER_FEEDBACK_MAX_NOTE);
    if (typeof o.noteSha256 !== "string" || !HEX64.test(o.noteSha256) || o.noteSha256 !== noteSha256(note)) throw new Shape(`${w}.noteSha256`, "must be the sha256 of note");
    if (o.noteChars !== note.length) throw new Shape(`${w}.noteChars`, "must equal the note's length");
  }
  if (o.arm !== null) oneOf(o.arm, arms, `${w}.arm`);
  strOrNull(o.phiSessionId, `${w}.phiSessionId`);
  strOrNull(o.requestKey, `${w}.requestKey`);
  strOrNull(o.taskKey, `${w}.taskKey`);
}

function signalDetail(d: unknown, w: string): void {
  const o = obj(d, w, ["revision", "arm", "signal", "source", "ok", "toolCallId"]);
  if (o.arm !== null) oneOf(o.arm, armsOf(o, w), `${w}.arm`);
  oneOf(o.signal, OUTCOME_SIGNALS, `${w}.signal`);
  // agent: the agent's bash tool call, ok from its result; user_bash: the user's own `!` command (Phi reports no exit code → ok null).
  const source = oneOf(o.source, OUTCOME_SIGNAL_SOURCES, `${w}.source`);
  if (source === "user_bash" && o.ok !== null) throw new Shape(`${w}.ok`, "a user_bash command's result is not observed (null)");
  if (o.ok !== null && typeof o.ok !== "boolean") throw new Shape(`${w}.ok`, "must be a boolean or null");
  str(o.toolCallId, `${w}.toolCallId`);
}

function summaryDetail(d: unknown, w: string): void {
  const o = obj(d, w, ["revision", "arm", "phiSessionId", "segment", "reason", "userMessages", "tasks", "routerSwitches", "sessionUsd", "cardUsd", "cardUnknownCalls", "unknownCostCalls", "costBasis",
    "controlStart", "feedback", "signals"]);
  oneOf(o.arm, armsOf(o, w), `${w}.arm`);
  strOrNull(o.phiSessionId, `${w}.phiSessionId`);
  str(o.reason, `${w}.reason`, 32);
  for (const k of ["userMessages", "tasks", "routerSwitches", "unknownCostCalls", "cardUnknownCalls"] as const) int(o[k], `${w}.${k}`);
  // segment: 1 + the summaries already written for this Phi session in this process (a /reload writes one and starts the next).
  if (int(o.segment, `${w}.segment`) < 1) throw new Shape(`${w}.segment`, "must be ≥ 1");
  num(o.sessionUsd, `${w}.sessionUsd`, 0, 1e7);
  // Gateway-card $ of the parent's own calls in this segment (gateway-price-card-v2; calls it cannot price are counted, not imputed).
  num(o.cardUsd, `${w}.cardUsd`, 0, 1e7);
  if (o.costBasis !== LIVEAB_COST_BASIS) throw new Shape(`${w}.costBasis`, `must be ${LIVEAB_COST_BASIS}`);
  // The control arm's first-message start (applied / unchanged / held / refused / rejected); null in the router arm or before a message.
  if (o.controlStart !== null) oneOf(o.controlStart, ["applied", "unchanged", "held", "refused", "rejected"] as const, `${w}.controlStart`);
  if (o.arm === "router" && o.controlStart !== null) throw new Shape(`${w}.controlStart`, "null in the router arm");
  counts(o.feedback, `${w}.feedback`, ["good", "bad", ...USER_OUTCOMES]);
  counts(o.signals, `${w}.signals`, OUTCOME_SIGNALS);
}

function guardDetail(control: string, d: unknown, w: string): void {
  const o = obj(d, w, ["revision", "mode", "origin", "originEvidence", "current", "target", "arm", "outcome", "applyReason", "factor"]);
  if (o.revision !== INHERITED_GUARD_REVISION) throw new Shape(`${w}.revision`, `must be ${INHERITED_GUARD_REVISION}`);
  const mode = oneOf(o.mode, GUARD_MODES, `${w}.mode`);
  const origin = oneOf(o.origin, START_ORIGINS, `${w}.origin`);
  if (!Array.isArray(o.originEvidence) || o.originEvidence.length === 0 || o.originEvidence.length > 8) throw new Shape(`${w}.originEvidence`, "1–8 strings");
  o.originEvidence.forEach((e, i) => str(e, `${w}.originEvidence[${i}]`, 120));
  spec(o.current, `${w}.current`);
  spec(o.target, `${w}.target`);
  if (o.arm !== null) oneOf(o.arm, LIVEAB_ARMS, `${w}.arm`);
  strOrNull(o.applyReason, `${w}.applyReason`);
  if (origin === "explicit" || origin === "router_proposed") throw new Shape(`${w}.origin`, `${origin} start: the guard never acts`);
  if (control === INHERITED_DEFAULT_OVERRIDE_CONTROL) {
    if (mode !== "apply" || origin !== "inherited") throw new Shape(`${w}.mode`, "an override is mode apply on an inherited start only");
    oneOf(o.outcome, GUARD_OVERRIDE_OUTCOMES, `${w}.outcome`);
    if (o.factor !== null) throw new Shape(`${w}.factor`, "the notice factor is notice mode only");
  } else {
    if (o.factor !== null) {
      const f = obj(o.factor, `${w}.factor`, ["seed", "pShow", "draw", "shown"]);
      str(f.seed, `${w}.factor.seed`);
      const p = num(f.pShow, `${w}.factor.pShow`, 0, 1);
      const draw = num(f.draw, `${w}.factor.draw`, 0, 0.9999999999999999);
      if (f.shown !== (draw < p)) throw new Shape(`${w}.factor.shown`, "shown iff draw < pShow");
      if (o.outcome !== (f.shown ? "shown" : "withheld")) throw new Shape(`${w}.outcome`, "shown / withheld must follow the factor draw");
    } else if (o.outcome !== "shown") throw new Shape(`${w}.outcome`, "a notice row's outcome is shown (withheld only under the notice factor)");
    if (mode === "apply" && origin !== "unknown") throw new Shape(`${w}.origin`, "mode apply notices only an unknown origin (downgraded)");
    if (o.applyReason !== null) throw new Shape(`${w}.applyReason`, "null on a notice");
  }
}

function controlStartDetail(d: unknown, w: string): void {
  const o = obj(d, w, ["revision", "first", "cue", "task", "outcome", "reason"]);
  if (o.revision !== LIVEAB_REVISION) throw new Shape(`${w}.revision`, `must be ${LIVEAB_REVISION}`);
  if (typeof o.first !== "boolean") throw new Shape(`${w}.first`, "must be a boolean");
  str(o.cue, `${w}.cue`, 64);
  int(o.task, `${w}.task`);
  const outcome = oneOf(o.outcome, CONTROL_START_OUTCOMES, `${w}.outcome`);
  strOrNull(o.reason, `${w}.reason`);
  if (o.first !== true && outcome !== "held") throw new Shape(`${w}.outcome`, "after the unit's first task the control start is held (no routing)");
}

// ---------------------------------------------------------------- router v7 (LIVEAB_V7_ROW_REVISION)

const isV7 = (d: unknown): boolean => typeof d === "object" && d !== null && (d as Obj).revision === LIVEAB_V7_ROW_REVISION;

function v7Weights(v: unknown, w: string): LiveAbV7Weights {
  const o = obj(v, w, LIVEAB_V7_ARMS);
  for (const k of LIVEAB_V7_ARMS) if (int(o[k], `${w}.${k}`) > 1000) throw new Shape(`${w}.${k}`, "must be ≤ 1000");
  if (o.router === 0 || o.control === 0) throw new Shape(w, "router and control need a positive weight");
  return o as unknown as LiveAbV7Weights;
}

function v7AssignmentDetail(d: unknown, w: string): void {
  const o = obj(d, w, ["revision", "arm", "source", "unitKey", "unitKind", "task", "phiSessionId", "sessionReason", "seed", "weights", "draw", "propensity", "armAction", "random2Draw",
    "controlAction", "random2", "plannedUnits", "excludedFromAnalysis", "envOverride", "parent"]);
  const arm = oneOf(o.arm, LIVEAB_V7_ARMS, `${w}.arm`);
  const source = oneOf(o.source, LIVEAB_SOURCES, `${w}.source`);
  str(o.unitKey, `${w}.unitKey`);
  const kind = oneOf(o.unitKind, LIVEAB_V7_UNIT_KINDS, `${w}.unitKind`);
  if (kind === "cold_task") { if (int(o.task, `${w}.task`) < 1) throw new Shape(`${w}.task`, "a cold_task unit names its task (≥ 1)"); }
  else if (o.task !== null) throw new Shape(`${w}.task`, "null unless the unit is a cold_task");
  strOrNull(o.phiSessionId, `${w}.phiSessionId`);
  strOrNull(o.sessionReason, `${w}.sessionReason`, 32);
  str(o.seed, `${w}.seed`);
  const weights = v7Weights(o.weights, `${w}.weights`);
  const draw = o.draw === null ? null : num(o.draw, `${w}.draw`, 0, 0.9999999999999999);
  if (typeof o.propensity !== "number" || Math.abs(o.propensity - v7Propensity(arm, weights)) > 1e-12) throw new Shape(`${w}.propensity`, "must be the arm's weight over the total");
  const control = spec(o.controlAction, `${w}.controlAction`);
  if (!Array.isArray(o.random2) || o.random2.length !== 2) throw new Shape(`${w}.random2`, "two actions");
  const pair = o.random2.map((x, i) => spec(x, `${w}.random2[${i}]`));
  const r2 = o.random2Draw === null ? null : num(o.random2Draw, `${w}.random2Draw`, 0, 0.9999999999999999);
  if (arm === "router" && o.armAction !== null) throw new Shape(`${w}.armAction`, "null in the router arm");
  if (arm === "control" && o.armAction !== control) throw new Shape(`${w}.armAction`, "the control arm runs controlAction");
  if (arm === "random2") {
    if (r2 === null) throw new Shape(`${w}.random2Draw`, "required in the random2 arm");
    if (o.armAction !== (r2 < 0.5 ? pair[0] : pair[1])) throw new Shape(`${w}.armAction`, "the random2 coin decides the action");
  } else if (r2 !== null) throw new Shape(`${w}.random2Draw`, "only in the random2 arm");
  if (int(o.plannedUnits, `${w}.plannedUnits`) < 1) throw new Shape(`${w}.plannedUnits`, "a live A/B runs only with a fixed unit count");
  if (typeof o.excludedFromAnalysis !== "boolean") throw new Shape(`${w}.excludedFromAnalysis`, "must be a boolean");
  if (o.envOverride !== null) oneOf(o.envOverride, ["off", "invalid"] as const, `${w}.envOverride`);
  if (o.parent !== null) {
    const pa = obj(o.parent, `${w}.parent`, ["phiSessionId", "arm", "unitKey"]);
    strOrNull(pa.phiSessionId, `${w}.parent.phiSessionId`);
    strOrNull(pa.unitKey, `${w}.parent.unitKey`);
    oneOf(pa.arm, LIVEAB_V7_ARMS, `${w}.parent.arm`);
    if (pa.arm !== arm && source === "parent_session") throw new Shape(`${w}.parent.arm`, "a parent_session assignment carries its parent's arm");
  }
  if (source === "parent_session" && o.parent === null) throw new Shape(`${w}.parent`, "required for a parent_session assignment");
  if (source === "env_override" && (arm !== "router" || o.excludedFromAnalysis !== true || o.envOverride !== "off")) throw new Shape(`${w}.source`, "env_override is the router arm, envOverride off, excluded from analysis");
  if (source !== "env_override" && o.envOverride === "off") throw new Shape(`${w}.envOverride`, "off forces source env_override");
  if (source === "drawn") {
    if (draw === null) throw new Shape(`${w}.draw`, "required for a drawn assignment");
    if (v7ArmForDraw(draw, weights) !== arm) throw new Shape(`${w}.arm`, `draw ${draw} on weights ${weights.router}/${weights.control}/${weights.random2} implies ${v7ArmForDraw(draw, weights)}`);
  }
}

function v7ControlStartDetail(d: unknown, w: string): void {
  const o = obj(d, w, ["revision", "arm", "action", "first", "task", "outcome", "reason"]);
  oneOf(o.arm, ["control", "random2"] as const, `${w}.arm`);
  spec(o.action, `${w}.action`);
  if (typeof o.first !== "boolean") throw new Shape(`${w}.first`, "must be a boolean");
  int(o.task, `${w}.task`);
  const outcome = oneOf(o.outcome, CONTROL_START_OUTCOMES, `${w}.outcome`);
  strOrNull(o.reason, `${w}.reason`);
  if (o.first !== true && outcome !== "held") throw new Shape(`${w}.outcome`, "after the unit's first task the arm's start is held (no routing)");
}

/** Shape error of one of LIVEAB_CONTROLS' detail objects (null when valid). */
export function liveAbDetailShapeError(control: string, detail: unknown): ShapeError {
  const w = "record.detail";
  try {
    if (control === LIVEAB_ASSIGNMENT_CONTROL && isV7(detail)) v7AssignmentDetail(detail, w);
    else if (control === LIVEAB_CONTROL_START_CONTROL && isV7(detail)) v7ControlStartDetail(detail, w);
    else if (control === LIVEAB_ASSIGNMENT_CONTROL) assignmentDetail(detail, w);
    else if (control === LIVEAB_CONTROL_START_CONTROL) controlStartDetail(detail, w);
    else if (control === USER_FEEDBACK_CONTROL) feedbackDetail(detail, w);
    else if (control === LIVEAB_OUTCOME_SIGNAL_CONTROL) signalDetail(detail, w);
    else if (control === LIVEAB_SESSION_SUMMARY_CONTROL) summaryDetail(detail, w);
    else if (control === INHERITED_DEFAULT_NOTICE_CONTROL || control === INHERITED_DEFAULT_OVERRIDE_CONTROL) guardDetail(control, detail, w);
    else return { where: "record.control", why: `${control} is not a live A/B control` };
    return null;
  } catch (error) {
    if (error instanceof Shape) return { where: error.where, why: error.why };
    throw error;
  }
}
