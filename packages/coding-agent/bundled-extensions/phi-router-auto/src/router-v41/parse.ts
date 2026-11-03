/**
 * Fail-closed parsers for the router v4.1 contracts (types.ts). Each throws `RouterV41ContractError` on any
 * malformed, unknown-key or out-of-set input; nothing is defaulted, clamped or aliased (SPEC §3, §10).
 * Actions are exact `provider/model@effort` strings parsed by `parseActionSpec` (no aliases, no default effort).
 */

import { EFFORT_LEVELS, type Digest, type EffortLevel, type Evidence, type ExactAction } from "../contracts/core.ts";
import { digestOf, isDigest } from "../contracts/digest.ts";
import { formatActionSpec, parseActionSpec } from "../catalogue/selectable.ts";
import { estimateLedgerTokens } from "../continuity/ledger-tokens.ts";
import { OUTCOME_PROXY_VERSION, PROXY_LABELS, PROXY_SIGNAL_KINDS } from "./outcome-proxy-types.ts";
import { HUMAN_FEEDBACK_KEY_SOURCES, HUMAN_FEEDBACK_MAX_TEXT, HUMAN_FEEDBACK_VERSION } from "./human-feedback-types.ts";
import {
  DECISION_LOG_KINDS,
  DEGRADED_CHECKS,
  DECISION_LOG_SCHEMA,
  DEFAULT_TABLE_SCHEMA,
  CODING_GATE_CHECK_IDS,
  CODING_JEV_GATE_CHECK_IDS,
  ERROR_SIGNAL_GATE_CHECK_IDS,
  EFFORT_SWITCH_CACHE,
  ESCALATION_AT_TARGET_POLICIES,
  FAILURE_CLASSES,
  KNOWN_MODEL_FAMILIES,
  MODEL_FAMILIES,
  POOL_EFFORTS,
  GATE_CHECK_IDS,
  GATE_FLAG_SOURCES,
  HANDOFF_NOTE_MAX_TOKENS,
  HANDOFF_NOTE_SCHEMA,
  JEV_CALL_PURPOSES,
  JEV_GATE_CHECK_IDS,
  OBLIGATION_GATE_CHECK_IDS,
  PREFINISH_GATE_CHECK_IDS,
  RECOGNITION_VIAS,
  TRAJECTORY_GATE_CHECK_IDS,
  ROUTER_V41_PARAMS_SCHEMA,
  RULE_GATE_CHECK_IDS,
  TOOL_SEMANTICS_SCHEMA,
  TOOL_SEMANTIC_KINDS,
  type ActionPool,
  type DecisionLogRecord,
  type DefaultTable,
  type EscalationPlan,
  type EscalationTarget,
  type CodingGateParams,
  type CodingJevGateCheckId,
  type GateReaskParams,
  type FailureClass,
  type GateVerdict,
  type JevCircuitBreakerParams,
  type HandoffNoteV41,
  type JevGateCheckId,
  type LoadedRouterV41Params,
  type PoolEntry,
  type RouterV41Params,
  type RouterPerfParams,
  type SweJevParams,
  type SweObligationParams,
  type TableProvenance,
  type ToolSemanticKind,
  type ToolSemanticsTable,
} from "./types.ts";
import { SERVING_HOOKS, SERVING_NO_TARGET_REASONS, SERVING_ONLINE_ORDERS, SERVING_REASON_CODES, type ServingOnlineParams, type ServingParams } from "./serving-types.ts";
import { SERVING_FAILURE_KINDS, SERVING_FAILURE_SCOPES } from "./serving-errors.ts";
import {
  DEESCALATION_DECISION_KINDS,
  DEESCALATION_FLOORS,
  DEESCALATION_REASON_CODES,
  DEESCALATION_TRIGGERS,
  type DeescalationParams,
} from "./deescalation-types.ts";
import {
  FACT_POLICY_PROPOSALS,
  FACT_POLICY_REASONS,
  FACT_SOURCES,
  STEP_PHASES,
  type FaultLocatorParams,
  type StepFactsParams,
} from "./step-facts-types.ts";

import { ROUTER_V6_SECTION_SCHEMA } from "./v6-types.ts";
import { assertV7Base, parseV7Params } from "./v7.ts";
import { V7_ROLLBACK_CONTROL } from "./v7-types.ts";
import { V7_CODING_GATE_NOT_WIRED_CONTROL, V7_KIND_KEYS, V7_PIN_SUBAGENTS_CONTROL, v7RowShapeError } from "./v7-rows.ts";
import {
  TURN_GUARD_BOUNDARY, TURN_GUARD_CUES, TURN_GUARD_STATE_REVISION, TURN_GUARD_STOP_REASONS, TURN_GUARD_USER_HOLDS, turnGuardBlockers,
} from "./turn-guard-state-types.ts";
import { COLDPOINT_SHADOW_CONTROL, COLDPOINT_SHADOW_INVALID_CONTROL, coldpointInvalidShapeError, coldpointShadowShapeError } from "./coldpoint-shadow-types.ts";
import { SUBAGENT_SHADOW_ABANDONED_CONTROL, SUBAGENT_SHADOW_CONTROL, subagentResultShadowFieldsError, subagentShadowAbandonedShapeError, subagentShadowShapeError } from "./subagent-shadow-types.ts";
import { V7_SUBAGENT_ACCOUNTING_CONTROLS, V7_SUBAGENT_START_SCHEMAS, V7_SUBAGENT_START_WITHDRAWN_CONTROL, v7SubagentAccountingShapeError, v7SubagentStartShapeError } from "./subagent-v7-start-shape.ts";
import { V7_USER_PIN_CONTROL, userPinRowShapeError } from "./user-pin-jev-row.ts";

/** A v7 accounting control row that carries Jev calls (S6: wave unsettled, late answers). */
const isV7AccountingWithCalls = (raw: unknown): boolean => {
  const c = (raw as Obj | null)?.control;
  return (V7_SUBAGENT_ACCOUNTING_CONTROLS as readonly unknown[]).includes(c) && c !== V7_SUBAGENT_START_WITHDRAWN_CONTROL;
};
/** A `subagent_start` control row carrying the router v7 detail (v6 rows keep their own free-form detail). */
const isV7SubagentStart = (raw: unknown): boolean => {
  const o = raw as Obj | null;
  return o?.control === "subagent_start" && typeof o.detail === "object" && o.detail !== null && (V7_SUBAGENT_START_SCHEMAS as readonly unknown[]).includes((o.detail as Obj).schema);
};
import { SHADOW_QUEUE_STATS_CONTROL, SHADOW_RECORD_CONTROL, SHADOW_SUPPRESSED_CONTROL, shadowQueueStatsShapeError, shadowRecordShapeError, shadowStampShapeError, shadowSuppressedShapeError } from "./shadow-types.ts";
import { EXPLORATION_DECISIONS, EXPLORATION_MAX_RATE, type ExplorationParams } from "./exploration-types.ts";
import { LIVEAB_CONTROLS, liveAbDetailShapeError } from "./live-ab-types.ts";

export class RouterV41ContractError extends TypeError {
  constructor(where: string, why: string) {
    super(`${where}: ${why}`);
    this.name = "RouterV41ContractError";
  }
}

// ---------------------------------------------------------------- primitives

type Obj = Record<string, unknown>;

function obj(v: unknown, where: string, keys: readonly string[], optional: readonly string[] = []): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new RouterV41ContractError(where, "not an object");
  const o = v as Obj;
  for (const k of Object.keys(o)) if (!keys.includes(k) && !optional.includes(k)) throw new RouterV41ContractError(where, `unknown key ${JSON.stringify(k)}`);
  for (const k of keys) if (!Object.hasOwn(o, k)) throw new RouterV41ContractError(where, `missing key ${JSON.stringify(k)}`);
  return o;
}
function plainRecord(v: unknown, where: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new RouterV41ContractError(where, "not an object");
  return v as Obj;
}
function str(v: unknown, where: string): string {
  if (typeof v !== "string" || v.trim() === "") throw new RouterV41ContractError(where, "not a non-empty string");
  return v;
}
function bool(v: unknown, where: string): boolean {
  if (typeof v !== "boolean") throw new RouterV41ContractError(where, "not a boolean");
  return v;
}
function num(v: unknown, where: string, lo: number, hi: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) throw new RouterV41ContractError(where, `not a number in [${lo}, ${hi}]`);
  return v;
}
function int(v: unknown, where: string, lo: number, hi: number): number {
  const n = num(v, where, lo, hi);
  if (!Number.isInteger(n)) throw new RouterV41ContractError(where, "not an integer");
  return n;
}
function arr(v: unknown, where: string): readonly unknown[] {
  if (!Array.isArray(v)) throw new RouterV41ContractError(where, "not an array");
  return v;
}
function oneOf<T extends string>(v: unknown, set: readonly T[], where: string): T {
  if (typeof v !== "string" || !(set as readonly string[]).includes(v)) throw new RouterV41ContractError(where, `not one of ${set.join("|")}`);
  return v as T;
}
function digest(v: unknown, where: string): Digest {
  if (!isDigest(v)) throw new RouterV41ContractError(where, "not a sha256 digest");
  return v;
}
function action(v: unknown, where: string): ExactAction {
  try {
    return parseActionSpec(str(v, where));
  } catch (e) {
    throw new RouterV41ContractError(where, (e as Error).message);
  }
}
function exactActionObject(v: unknown, where: string): ExactAction {
  const o = obj(v, where, ["providerId", "modelId", "effort"]);
  return Object.freeze({ providerId: str(o.providerId, `${where}.providerId`), modelId: str(o.modelId, `${where}.modelId`), effort: oneOf(o.effort, EFFORT_LEVELS, `${where}.effort`) });
}
function noDupes<T>(xs: readonly T[], where: string): void {
  if (new Set(xs).size !== xs.length) throw new RouterV41ContractError(where, "duplicate entries");
}

/** Evidence<T> with a value validator. Known needs a non-empty source; unknown/not_applicable need a reason. */
export function parseEvidence<T>(v: unknown, where: string, value: (x: unknown, w: string) => T): Evidence<T> {
  const state = oneOf((v as Obj | null)?.state, ["known", "unknown", "not_applicable"] as const, `${where}.state`);
  if (state === "known") {
    const o = obj(v, where, ["state", "value", "source"]);
    return { state, value: value(o.value, `${where}.value`), source: str(o.source, `${where}.source`) };
  }
  const o = obj(v, where, ["state", "reason"]);
  return { state, reason: str(o.reason, `${where}.reason`) };
}

// ---------------------------------------------------------------- escalation plan

function escalationTarget(v: unknown, where: string): EscalationTarget {
  const kind = oneOf((v as Obj | null)?.kind, ["escalate", "stop"] as const, `${where}.kind`);
  if (kind === "stop") {
    obj(v, where, ["kind"]);
    return Object.freeze({ kind });
  }
  const o = obj(v, where, ["kind", "action"]);
  return Object.freeze({ kind, action: action(o.action, `${where}.action`) });
}

export function parseEscalationPlan(v: unknown, where = "escalation"): EscalationPlan {
  const o = obj(v, where, ["defaultTarget", "byClass", "latch", "stopOnRepeat"], ["atTargetPolicy", "bounce"]);
  if (o.latch !== "request") throw new RouterV41ContractError(`${where}.latch`, "must be \"request\"");
  if (o.stopOnRepeat !== true) throw new RouterV41ContractError(`${where}.stopOnRepeat`, "must be true");
  const byClassRaw = obj(o.byClass, `${where}.byClass`, [], FAILURE_CLASSES);
  const byClass: Partial<Record<FailureClass, EscalationTarget>> = {};
  for (const [k, t] of Object.entries(byClassRaw)) byClass[k as FailureClass] = escalationTarget(t, `${where}.byClass.${k}`);
  const atTarget = Object.hasOwn(o, "atTargetPolicy") ? { atTargetPolicy: oneOf(o.atTargetPolicy, ESCALATION_AT_TARGET_POLICIES, `${where}.atTargetPolicy`) } : {};
  if (Object.hasOwn(o, "bounce") && typeof o.bounce !== "boolean") throw new RouterV41ContractError(`${where}.bounce`, "must be a boolean");
  const bounce = o.bounce === true ? { bounce: true as const } : {};
  return Object.freeze({ defaultTarget: escalationTarget(o.defaultTarget, `${where}.defaultTarget`), byClass: Object.freeze(byClass), latch: "request", stopOnRepeat: true, ...atTarget, ...bounce });
}

function serializeTarget(t: EscalationTarget): unknown {
  return t.kind === "stop" ? { kind: "stop" } : { kind: "escalate", action: formatActionSpec(t.action) };
}

// ---------------------------------------------------------------- params

const PARAM_KEYS = ["schema", "armId", "switches", "deadlines", "jev", "gate", "recognition", "escalation", "table", "toolSemantics"] as const;
const SWE_SWITCHES = ["jevStartTier", "jevTrajectory", "jevPrefinish", "jevObligationLedger"] as const;
/** Additive gate switches, each requiring its own params section (present only when declared: earlier digests unchanged). */
const GATE_SECTION_SWITCHES = [["codingGate", "codingGate"], ["gateJevReask", "gateReask"], ["jevDeescalate", "deescalation"], ["returnAfterEscalation", "deescalation"], ["servingFallback", "serving"], ["jevStepFacts", "stepFacts"], ["factPolicy", "stepFacts"], ["faultLocator", "stepFacts"]] as const;

function paramsBody(raw: unknown): RouterV41Params {
  const o = obj(raw, "params", PARAM_KEYS, ["digest", "justification", "swe", "codingGate", "gateReask", "pool", "deescalation", "serving", "stepFacts", "exploration", "v6", "perf", "v7"]);
  if (o.schema !== ROUTER_V41_PARAMS_SCHEMA) throw new RouterV41ContractError("params.schema", `must be ${ROUTER_V41_PARAMS_SCHEMA}`);
  const sw = obj(o.switches, "params.switches", ["jevGate", "jevRecognition", "table"], ["errorSignals", "errorSignalsContentAware", ...SWE_SWITCHES, ...GATE_SECTION_SWITCHES.map(([k]) => k), "servingOnlineHealth", "servingRefusalFallback", "shadowOnly"]);
  const switches = {
    jevGate: bool(sw.jevGate, "switches.jevGate"), jevRecognition: bool(sw.jevRecognition, "switches.jevRecognition"), table: bool(sw.table, "switches.table"),
    // Additive (router-v5 error-signals wiring): present only when declared, so earlier params digests are unchanged.
    ...(Object.hasOwn(sw, "errorSignals") ? { errorSignals: bool(sw.errorSignals, "switches.errorSignals") } : {}),
    // Additive (Switchyard #906/#949/#951 content-aware failure reading; error-signals.ts CONTENT_AWARE_ERROR_SIGNAL_PARAMS).
    ...(Object.hasOwn(sw, "errorSignalsContentAware") ? { errorSignalsContentAware: bool(sw.errorSignalsContentAware, "switches.errorSignalsContentAware") } : {}),
    ...Object.fromEntries(SWE_SWITCHES.filter((k) => Object.hasOwn(sw, k)).map((k) => [k, bool(sw[k], `switches.${k}`)])),
    ...Object.fromEntries(GATE_SECTION_SWITCHES.filter(([k]) => Object.hasOwn(sw, k)).map(([k]) => [k, bool(sw[k], `switches.${k}`)])),
    // Additive (router-v5 serving online health): present only when declared, so earlier params digests are unchanged.
    ...(Object.hasOwn(sw, "servingOnlineHealth") ? { servingOnlineHealth: bool(sw.servingOnlineHealth, "switches.servingOnlineHealth") } : {}),
    // Additive (router-v5 serving refusal fallback): present only when declared, so earlier params digests are unchanged.
    ...(Object.hasOwn(sw, "servingRefusalFallback") ? { servingRefusalFallback: bool(sw.servingRefusalFallback, "switches.servingRefusalFallback") } : {}),
    // Additive (real-Phi shadow mode, shadow-facade.ts): present only when declared, so earlier params digests are unchanged.
    ...(Object.hasOwn(sw, "shadowOnly") ? { shadowOnly: bool(sw.shadowOnly, "switches.shadowOnly") } : {}),
  };
  const codingGate = o.codingGate === undefined ? undefined : parseCodingGateParams(o.codingGate);
  const gateReask = o.gateReask === undefined ? undefined : parseGateReaskParams(o.gateReask);
  const serving = o.serving === undefined ? undefined : parseServingParams(o.serving);
  const deescalation = o.deescalation === undefined ? undefined : parseDeescalationParams(o.deescalation);
  const stepFacts = o.stepFacts === undefined ? undefined : parseStepFactsParams(o.stepFacts);
  const exploration = o.exploration === undefined ? undefined : parseExplorationParams(o.exploration);
  // Additive (router latency switches): present only when declared, so earlier params digests are unchanged.
  const perf = o.perf === undefined ? undefined : parsePerfParams(o.perf);
  // Additive (router v6, v6-types.ts): structure checked here, semantics by v6.ts parseV6Params at load (no import cycle).
  const v6 = o.v6 === undefined ? undefined : plainRecord(o.v6, "params.v6");
  if (v6 !== undefined && v6.schema !== ROUTER_V6_SECTION_SCHEMA) throw new RouterV41ContractError("params.v6.schema", `must be ${ROUTER_V6_SECTION_SCHEMA}`);
  for (const [k, section] of GATE_SECTION_SWITCHES) {
    if ((switches as Record<string, unknown>)[k] === true && o[section] === undefined) throw new RouterV41ContractError(`switches.${k}`, `requires params.${section}`);
  }
  const swe = o.swe === undefined ? undefined : parseSweJevParams(o.swe);
  for (const k of SWE_SWITCHES) {
    if ((switches as Record<string, unknown>)[k] === true && swe === undefined) throw new RouterV41ContractError(`switches.${k}`, "requires params.swe");
  }
  if ((switches as Record<string, unknown>).jevObligationLedger === true && swe?.obligations === undefined) {
    throw new RouterV41ContractError("switches.jevObligationLedger", "requires params.swe.obligations");
  }
  // Router-v5 down-switching: the Jev trigger rides the per-step trajectory call (params.swe + switches.jevTrajectory).
  // The DE questions ride the per-step trajectory call, or (router v6) the step-facts call when params.stepFacts.mergeDeescalation.
  const deRides = (switches as Record<string, unknown>).jevTrajectory === true || ((switches as Record<string, unknown>).jevStepFacts === true && stepFacts?.mergeDeescalation === true && o.v6 !== undefined);
  if ((switches as Record<string, unknown>).jevDeescalate === true && (deescalation?.jev === undefined || !deRides)) {
    throw new RouterV41ContractError("switches.jevDeescalate", "requires params.deescalation.jev and switches.jevTrajectory (or v6: jevStepFacts with stepFacts.mergeDeescalation)");
  }
  // Router-v5 step facts: the policy and the fault locator read the per-step facts; merged DE questions need params.deescalation.jev.
  const swAny = switches as Record<string, unknown>;
  if ((swAny.factPolicy === true || swAny.faultLocator === true) && swAny.jevStepFacts !== true) throw new RouterV41ContractError("switches.factPolicy/faultLocator", "requires switches.jevStepFacts");
  if (swAny.faultLocator === true && stepFacts?.faultLocator === undefined) throw new RouterV41ContractError("switches.faultLocator", "requires params.stepFacts.faultLocator");
  if (stepFacts?.mergeDeescalation === true && deescalation?.jev === undefined) throw new RouterV41ContractError("params.stepFacts.mergeDeescalation", "requires params.deescalation.jev");
  const dl = obj(o.deadlines, "params.deadlines", ["gateMs", "recognitionMs"]);
  const deadlines = { gateMs: int(dl.gateMs, "deadlines.gateMs", 1, 60_000), recognitionMs: int(dl.recognitionMs, "deadlines.recognitionMs", 1, 60_000) };
  const jv = obj(o.jev, "params.jev", ["pinnedModel", "endpoint"], ["circuitBreaker"]);
  const jev = {
    pinnedModel: str(jv.pinnedModel, "jev.pinnedModel"), endpoint: str(jv.endpoint, "jev.endpoint"),
    // Additive (router-v5 serving): present only when declared, so earlier params digests are unchanged.
    ...(jv.circuitBreaker === undefined ? {} : { circuitBreaker: parseJevCircuitBreakerParams(jv.circuitBreaker) }),
  };
  if (jev.pinnedModel === "jev-latest") throw new RouterV41ContractError("jev.pinnedModel", "must be a versioned id, not jev-latest");

  const g = obj(o.gate, "params.gate", ["checks", "jevThresholds", "questionSetDigest"]);
  const checks = arr(g.checks, "gate.checks").map((c, i) => oneOf(c, [...JEV_GATE_CHECK_IDS, ...RULE_GATE_CHECK_IDS], `gate.checks[${i}]`));
  noDupes(checks, "gate.checks");
  const jevChecks = checks.filter((c): c is JevGateCheckId => (JEV_GATE_CHECK_IDS as readonly string[]).includes(c));
  if (jevChecks.length > 0 && !switches.jevGate) throw new RouterV41ContractError("gate.checks", "Jev checks enabled while switches.jevGate is false");
  const thrRaw = obj(g.jevThresholds, "gate.jevThresholds", [], JEV_GATE_CHECK_IDS);
  const jevThresholds: Partial<Record<JevGateCheckId, number>> = {};
  for (const [k, t] of Object.entries(thrRaw)) {
    if (!(jevChecks as readonly string[]).includes(k)) throw new RouterV41ContractError(`gate.jevThresholds.${k}`, "threshold for a check that is not enabled");
    jevThresholds[k as JevGateCheckId] = num(t, `gate.jevThresholds.${k}`, 0, 1);
  }
  for (const c of jevChecks) if (jevThresholds[c] === undefined) throw new RouterV41ContractError(`gate.jevThresholds.${c}`, "missing threshold for an enabled Jev check");
  const questionSetDigest = g.questionSetDigest === null ? null : digest(g.questionSetDigest, "gate.questionSetDigest");
  if (jevChecks.length > 0 && questionSetDigest === null) throw new RouterV41ContractError("gate.questionSetDigest", "required when Jev checks are enabled");

  const rc = obj(o.recognition, "params.recognition", ["minTopProbability"]);
  const recognition = { minTopProbability: num(rc.minTopProbability, "recognition.minTopProbability", 0, 1) };
  const escalation = parseEscalationPlan(o.escalation);
  let table: RouterV41Params["table"] = null;
  if (o.table !== null) {
    const t = obj(o.table, "params.table", ["path", "digest"]);
    table = { path: str(t.path, "table.path"), digest: digest(t.digest, "table.digest") };
  }
  if (switches.table && table === null) throw new RouterV41ContractError("params.table", "required when switches.table is true");
  const ts = obj(o.toolSemantics, "params.toolSemantics", ["id", "digest"]);
  const pool = o.pool === undefined ? undefined : parseActionPool(o.pool);
  assertPoolMembership(pool, escalation, swe);
  // Router-v5 serving names its fallback from the ranked pool: no pool, no named alternative (fail closed).
  if ((switches as Record<string, unknown>).servingFallback === true && pool === undefined) throw new RouterV41ContractError("switches.servingFallback", "requires params.pool");
  // Online serving health refines the serving fallback: it needs that switch and params.serving.online (fail closed).
  if ((switches as Record<string, unknown>).servingOnlineHealth === true && ((switches as Record<string, unknown>).servingFallback !== true || serving?.online === undefined)) {
    throw new RouterV41ContractError("switches.servingOnlineHealth", "requires switches.servingFallback and params.serving.online");
  }
  // Refusal handling rides the serving fallback (its pool, health and re-issue cap): fail closed without it.
  if ((switches as Record<string, unknown>).servingRefusalFallback === true && (switches as Record<string, unknown>).servingFallback !== true) {
    throw new RouterV41ContractError("switches.servingRefusalFallback", "requires switches.servingFallback");
  }
  // Additive (router v7, v7-types.ts): parsed fail closed here, against the shared sections it rides on (absent → unchanged).
  const v7 = o.v7 === undefined ? undefined : parseV7Params(o.v7);
  if (v7 !== undefined) {
    assertV7Base(v7, {
      switches, sections: new Set(["swe", "codingGate", "gateReask", "pool", "deescalation", "serving", "stepFacts", "exploration", "v6", "perf"].filter((k) => o[k] !== undefined)),
      pool: pool === undefined ? null : pool.map((e) => ({ action: formatActionSpec(e.action), priceIn: e.priceIn, priceOut: e.priceOut })), servingAllowCrossFamily: serving?.allowCrossFamilyFallback ?? null,
      gateChecks: checks, table, escalation,
    });
  }
  return Object.freeze({
    schema: ROUTER_V41_PARAMS_SCHEMA,
    armId: str(o.armId, "params.armId"),
    switches: Object.freeze(switches),
    deadlines: Object.freeze(deadlines),
    jev: Object.freeze(jev),
    gate: Object.freeze({ checks: Object.freeze(checks), jevThresholds: Object.freeze(jevThresholds), questionSetDigest }),
    recognition: Object.freeze(recognition),
    escalation,
    table: table === null ? null : Object.freeze(table),
    toolSemantics: Object.freeze({ id: str(ts.id, "toolSemantics.id"), digest: digest(ts.digest, "toolSemantics.digest") }),
    ...(swe === undefined ? {} : { swe }),
    ...(codingGate === undefined ? {} : { codingGate }),
    ...(gateReask === undefined ? {} : { gateReask }),
    ...(serving === undefined ? {} : { serving }),
    ...(pool === undefined ? {} : { pool }),
    ...(deescalation === undefined ? {} : { deescalation }),
    ...(stepFacts === undefined ? {} : { stepFacts }),
    ...(exploration === undefined ? {} : { exploration }),
    ...(perf === undefined ? {} : { perf }),
    ...(v6 === undefined ? {} : { v6: Object.freeze(JSON.parse(JSON.stringify(v6))) as Readonly<Record<string, unknown>> }),
    ...(v7 === undefined ? {} : { v7: Object.freeze(JSON.parse(JSON.stringify(o.v7))) as Readonly<Record<string, unknown>> }),
  });
}

/** Fail-closed parser of params.perf (router latency switches; types.ts RouterPerfParams). All keys required when present. */
export function parsePerfParams(raw: unknown, where = "params.perf"): RouterPerfParams {
  const o = obj(raw, where, ["cellMemo"]);
  return Object.freeze({ cellMemo: bool(o.cellMemo, `${where}.cellMemo`) });
}

/** Fail-closed parser of params.exploration (batch refit; exploration-types.ts). All keys required when the section is present. */
export function parseExplorationParams(raw: unknown, where = "params.exploration"): ExplorationParams {
  const o = obj(raw, where, ["rate", "seed", "eligibleDecisions"]);
  const decisions = arr(o.eligibleDecisions, `${where}.eligibleDecisions`).map((d, i) => oneOf(d, EXPLORATION_DECISIONS, `${where}.eligibleDecisions[${i}]`));
  if (decisions.length === 0) throw new RouterV41ContractError(`${where}.eligibleDecisions`, "must name at least one decision");
  noDupes(decisions, `${where}.eligibleDecisions`);
  return Object.freeze({ rate: num(o.rate, `${where}.rate`, 0, EXPLORATION_MAX_RATE), seed: str(o.seed, `${where}.seed`), eligibleDecisions: Object.freeze(decisions) });
}

/** Validates a decision row's optional `exploration` field: closed decision, taken ∈ allowed, propensity matches the rule. */
function explorationField(v: unknown, w: string): void {
  const o = obj(v, w, ["decision", "unitKey", "policyChoice", "allowed", "taken", "explored", "eligible", "propensity", "rate", "seed"]);
  oneOf(o.decision, EXPLORATION_DECISIONS, `${w}.decision`);
  str(o.unitKey, `${w}.unitKey`);
  str(o.seed, `${w}.seed`);
  const allowed = arr(o.allowed, `${w}.allowed`).map((a, i) => str(a, `${w}.allowed[${i}]`));
  noDupes(allowed, `${w}.allowed`);
  const policy = str(o.policyChoice, `${w}.policyChoice`);
  const taken = str(o.taken, `${w}.taken`);
  if (!allowed.includes(policy)) throw new RouterV41ContractError(`${w}.policyChoice`, "not in allowed");
  if (!allowed.includes(taken)) throw new RouterV41ContractError(`${w}.taken`, "not in allowed");
  const explored = bool(o.explored, `${w}.explored`);
  const eligible = bool(o.eligible, `${w}.eligible`);
  const rate = num(o.rate, `${w}.rate`, 0, EXPLORATION_MAX_RATE);
  if (explored !== (taken !== policy)) throw new RouterV41ContractError(`${w}.explored`, "explored iff taken differs from policyChoice");
  if (explored && !eligible) throw new RouterV41ContractError(`${w}.explored`, "an ineligible decision is never explored");
  const expected = !eligible ? 1 : explored ? rate / (allowed.length - 1) : 1 - rate;
  const p = num(o.propensity, `${w}.propensity`, Number.MIN_VALUE, 1);
  if (Math.abs(p - expected) > 1e-12) throw new RouterV41ContractError(`${w}.propensity`, `${p} != expected ${expected}`);
}

/**
 * Fail-closed parser of params.pool (wide action space). Each entry needs an exact action (gateway alias) with an effort in POOL_EFFORTS, its real modelName,
 * a rank (finite number or null), a family (KNOWN_MODEL_FAMILIES must agree), and prices (≥ 0 or null). `xhigh` only
 * for family `openai`. No duplicate actions; ranked entries are non-decreasing in list order (the order is the ladder).
 */
export function parseActionPool(raw: unknown, where = "params.pool"): ActionPool {
  const entries = arr(raw, where).map((e, i): PoolEntry => {
    const w = `${where}[${i}]`;
    const o = obj(e, w, ["action", "modelName", "rank", "family", "priceIn", "priceOut"], ["outputTokensPerCall", "effortSwitchCache"]);
    const a = action(o.action, `${w}.action`);
    oneOf(a.effort, POOL_EFFORTS, `${w}.action.effort`);
    const family = oneOf(o.family, MODEL_FAMILIES, `${w}.family`);
    const known = KNOWN_MODEL_FAMILIES[a.modelId];
    if (known !== undefined && known !== family) throw new RouterV41ContractError(`${w}.family`, `${a.modelId} is ${known}, not ${family}`);
    if (a.effort === "xhigh" && family !== "openai") throw new RouterV41ContractError(`${w}.action`, `xhigh is valid only for openai-family models (${formatActionSpec(a)} is ${family})`);
    const price = (v: unknown, ww: string) => (v === null ? null : num(v, ww, 0, 1e4));
    const rank = o.rank === null ? null : num(o.rank, `${w}.rank`, -1e6, 1e6);
    const modelName = str(o.modelName, `${w}.modelName`);
    if (modelName.trim() === "") throw new RouterV41ContractError(`${w}.modelName`, "non-empty real model name");
    const tokens = Object.hasOwn(o, "outputTokensPerCall") ? { outputTokensPerCall: o.outputTokensPerCall === null ? null : num(o.outputTokensPerCall, `${w}.outputTokensPerCall`, 0, 1e7) } : {};
    const cache = Object.hasOwn(o, "effortSwitchCache") ? { effortSwitchCache: oneOf(o.effortSwitchCache, EFFORT_SWITCH_CACHE, `${w}.effortSwitchCache`) } : {};
    return Object.freeze({ action: a, modelName, rank, family, priceIn: price(o.priceIn, `${w}.priceIn`), priceOut: price(o.priceOut, `${w}.priceOut`), ...tokens, ...cache });
  });
  if (entries.length === 0) throw new RouterV41ContractError(where, "at least one entry");
  noDupes(entries.map((e) => formatActionSpec(e.action)), where);
  let last = -Infinity;
  entries.forEach((e, i) => {
    if (e.rank === null) return;
    if (e.rank < last) throw new RouterV41ContractError(`${where}[${i}].rank`, "ranked entries must be non-decreasing (weakest first)");
    last = e.rank;
  });
  return Object.freeze(entries);
}

function poolActions(escalation: EscalationPlan, swe: SweJevParams | undefined): { readonly where: string; readonly action: ExactAction }[] {
  const targets = [["escalation.defaultTarget", escalation.defaultTarget] as const, ...Object.entries(escalation.byClass).map(([k, t]) => [`escalation.byClass.${k}`, t] as const)];
  return [
    ...targets.flatMap(([w, t]) => (t !== undefined && t.kind === "escalate" ? [{ where: w, action: t.action }] : [])),
    ...(swe?.tiers ?? []).map((a, i) => ({ where: `swe.tiers[${i}]`, action: a })),
    ...(swe?.startTier.demandMap ?? []).map((b, i) => ({ where: `swe.startTier.demandMap[${i}].action`, action: b.action })),
  ];
}

/** Pool present → every switch endpoint is a member. xhigh anywhere needs a pool entry of family openai (fail closed). */
function assertPoolMembership(pool: ActionPool | undefined, escalation: EscalationPlan, swe: SweJevParams | undefined): void {
  if (swe?.startTier.demandMap !== undefined && pool === undefined) throw new RouterV41ContractError("swe.startTier.demandMap", "requires params.pool");
  for (const { where, action: a } of poolActions(escalation, swe)) {
    const member = pool?.find((e) => formatActionSpec(e.action) === formatActionSpec(a));
    if (pool !== undefined && member === undefined) throw new RouterV41ContractError(where, `${formatActionSpec(a)} is not in params.pool`);
    if (a.effort === "xhigh" && member?.family !== "openai") throw new RouterV41ContractError(where, `xhigh is valid only for an openai-family params.pool entry (${formatActionSpec(a)})`);
    if (a.effort === "max") throw new RouterV41ContractError(where, `max is not a routable effort (${formatActionSpec(a)})`);
  }
}

function poolJson(pool: ActionPool): unknown[] {
  return pool.map((e) => ({ action: formatActionSpec(e.action), modelName: e.modelName, rank: e.rank, family: e.family, priceIn: e.priceIn, priceOut: e.priceOut,
    ...(e.outputTokensPerCall === undefined ? {} : { outputTokensPerCall: e.outputTokensPerCall }), ...(e.effortSwitchCache === undefined ? {} : { effortSwitchCache: e.effortSwitchCache }) }));
}

/** Fail-closed parser of params.codingGate (router-v5 coding commit gate; every field required). */
export function parseCodingGateParams(raw: unknown, where = "params.codingGate"): CodingGateParams {
  const o = obj(raw, where, ["checks", "jevThresholds", "questionSetDigest", "deadlineMs"]);
  const checks = arr(o.checks, `${where}.checks`).map((c, i) => oneOf(c, CODING_GATE_CHECK_IDS, `${where}.checks[${i}]`));
  noDupes(checks, `${where}.checks`);
  if (checks.length === 0) throw new RouterV41ContractError(`${where}.checks`, "at least one coding check");
  const jevChecks = checks.filter((c): c is CodingJevGateCheckId => (CODING_JEV_GATE_CHECK_IDS as readonly string[]).includes(c));
  const thrRaw = obj(o.jevThresholds, `${where}.jevThresholds`, [], CODING_JEV_GATE_CHECK_IDS);
  const jevThresholds: Partial<Record<CodingJevGateCheckId, number>> = {};
  for (const [k, t] of Object.entries(thrRaw)) {
    if (!(jevChecks as readonly string[]).includes(k)) throw new RouterV41ContractError(`${where}.jevThresholds.${k}`, "threshold for a check that is not enabled");
    jevThresholds[k as CodingJevGateCheckId] = num(t, `${where}.jevThresholds.${k}`, 0, 1);
  }
  for (const c of jevChecks) if (jevThresholds[c] === undefined) throw new RouterV41ContractError(`${where}.jevThresholds.${c}`, "missing threshold for an enabled Jev check");
  const questionSetDigest = o.questionSetDigest === null ? null : digest(o.questionSetDigest, `${where}.questionSetDigest`);
  if ((jevChecks.length > 0) !== (questionSetDigest !== null)) throw new RouterV41ContractError(`${where}.questionSetDigest`, "required exactly when Jev checks are enabled");
  return Object.freeze({ checks: Object.freeze(checks), jevThresholds: Object.freeze(jevThresholds), questionSetDigest, deadlineMs: int(o.deadlineMs, `${where}.deadlineMs`, 1, 60_000) });
}

/** Fail-closed parser of params.gateReask (Jev re-ask of ambiguous gate answers; every field required). */
export function parseGateReaskParams(raw: unknown, where = "params.gateReask"): GateReaskParams {
  const o = obj(raw, where, ["margin", "questionSetDigest", "codingQuestionSetDigest"]);
  const questionSetDigest = o.questionSetDigest === null ? null : digest(o.questionSetDigest, `${where}.questionSetDigest`);
  const codingQuestionSetDigest = o.codingQuestionSetDigest === null ? null : digest(o.codingQuestionSetDigest, `${where}.codingQuestionSetDigest`);
  if (questionSetDigest === null && codingQuestionSetDigest === null) throw new RouterV41ContractError(where, "at least one follow-up question set");
  return Object.freeze({ margin: num(o.margin, `${where}.margin`, 0, 0.5), questionSetDigest, codingQuestionSetDigest });
}

/** Fail-closed parser of params.deescalation (router-v5 down-switching; every field required except the optional jev block). */
export function parseDeescalationParams(raw: unknown, where = "params.deescalation"): DeescalationParams {
  const o = obj(raw, where, ["minSettledSteps", "maxSwitchesPerTask", "floor", "cost"], ["jev"]);
  const c = obj(o.cost, `${where}.cost`, ["horizonCalls", "minSavingsUsd"]);
  let jev: DeescalationParams["jev"];
  if (o.jev !== undefined) {
    const j = obj(o.jev, `${where}.jev`, ["questionSetDigest", "routineThreshold", "onTrackThreshold", "confirmations"]);
    jev = Object.freeze({
      questionSetDigest: digest(j.questionSetDigest, `${where}.jev.questionSetDigest`),
      routineThreshold: num(j.routineThreshold, `${where}.jev.routineThreshold`, 0, 1),
      onTrackThreshold: num(j.onTrackThreshold, `${where}.jev.onTrackThreshold`, 0, 1),
      confirmations: int(j.confirmations, `${where}.jev.confirmations`, 1, 10),
    });
  }
  return Object.freeze({
    minSettledSteps: int(o.minSettledSteps, `${where}.minSettledSteps`, 0, 1000),
    maxSwitchesPerTask: int(o.maxSwitchesPerTask, `${where}.maxSwitchesPerTask`, 1, 20),
    floor: oneOf(o.floor, DEESCALATION_FLOORS, `${where}.floor`),
    cost: Object.freeze({ horizonCalls: int(c.horizonCalls, `${where}.cost.horizonCalls`, 1, 10_000), minSavingsUsd: num(c.minSavingsUsd, `${where}.cost.minSavingsUsd`, 0, 1e6) }),
    ...(jev === undefined ? {} : { jev }),
  });
}

/** Fail-closed parser of params.stepFacts (router-v5 step facts + fact policy + optional fault locator). */
export function parseStepFactsParams(raw: unknown, where = "params.stepFacts"): StepFactsParams {
  const o = obj(raw, where, ["questionSetDigest", "deadlineMs", "mergeDeescalation", "policy"], ["faultLocator"]);
  const pw = `${where}.policy`;
  const p = obj(o.policy, pw, ["failureSource", "repeatSource", "failureCut", "expectedCut", "repeatCut", "failureConfirmations", "repeatConfirmations", "phaseCut", "downPhases", "effort"]);
  const phases = (v: unknown, w: string) => { const a = arr(v, w).map((x, i) => oneOf(x, STEP_PHASES, `${w}[${i}]`)); noDupes(a, w); return Object.freeze(a); };
  const e = obj(p.effort, `${pw}.effort`, ["upPhases", "downPhases", "confirmations", "maxChangesPerTask", "minStepsBetween"]);
  let faultLocator: FaultLocatorParams | undefined;
  if (o.faultLocator !== undefined) {
    const f = obj(o.faultLocator, `${where}.faultLocator`, ["templateDigest", "deadlineMs", "orders", "minProbability"]);
    const orders = int(f.orders, `${where}.faultLocator.orders`, 1, 2);
    faultLocator = Object.freeze({
      templateDigest: digest(f.templateDigest, `${where}.faultLocator.templateDigest`), deadlineMs: int(f.deadlineMs, `${where}.faultLocator.deadlineMs`, 1, 60_000),
      orders: orders as 1 | 2, minProbability: num(f.minProbability, `${where}.faultLocator.minProbability`, 0, 1),
    });
  }
  return Object.freeze({
    questionSetDigest: digest(o.questionSetDigest, `${where}.questionSetDigest`),
    deadlineMs: int(o.deadlineMs, `${where}.deadlineMs`, 1, 60_000),
    mergeDeescalation: bool(o.mergeDeescalation, `${where}.mergeDeescalation`),
    policy: Object.freeze({
      failureSource: oneOf(p.failureSource, FACT_SOURCES, `${pw}.failureSource`), repeatSource: oneOf(p.repeatSource, FACT_SOURCES, `${pw}.repeatSource`),
      failureCut: num(p.failureCut, `${pw}.failureCut`, 0, 1), expectedCut: num(p.expectedCut, `${pw}.expectedCut`, 0, 1), repeatCut: num(p.repeatCut, `${pw}.repeatCut`, 0, 1),
      failureConfirmations: int(p.failureConfirmations, `${pw}.failureConfirmations`, 1, 20), repeatConfirmations: int(p.repeatConfirmations, `${pw}.repeatConfirmations`, 1, 20),
      phaseCut: num(p.phaseCut, `${pw}.phaseCut`, 0, 1), downPhases: phases(p.downPhases, `${pw}.downPhases`),
      effort: Object.freeze({
        upPhases: phases(e.upPhases, `${pw}.effort.upPhases`), downPhases: phases(e.downPhases, `${pw}.effort.downPhases`),
        confirmations: int(e.confirmations, `${pw}.effort.confirmations`, 1, 50), maxChangesPerTask: int(e.maxChangesPerTask, `${pw}.effort.maxChangesPerTask`, 0, 20),
        minStepsBetween: int(e.minStepsBetween, `${pw}.effort.minStepsBetween`, 0, 1000),
      }),
    }),
    ...(faultLocator === undefined ? {} : { faultLocator }),
  });
}

function stepFactsJson(p: StepFactsParams): Obj {
  const q = p.policy;
  return {
    questionSetDigest: p.questionSetDigest, deadlineMs: p.deadlineMs, mergeDeescalation: p.mergeDeescalation,
    policy: {
      failureSource: q.failureSource, repeatSource: q.repeatSource, failureCut: q.failureCut, expectedCut: q.expectedCut, repeatCut: q.repeatCut,
      failureConfirmations: q.failureConfirmations, repeatConfirmations: q.repeatConfirmations, phaseCut: q.phaseCut, downPhases: [...q.downPhases],
      effort: { upPhases: [...q.effort.upPhases], downPhases: [...q.effort.downPhases], confirmations: q.effort.confirmations, maxChangesPerTask: q.effort.maxChangesPerTask, minStepsBetween: q.effort.minStepsBetween },
    },
    ...(p.faultLocator === undefined ? {} : { faultLocator: { ...p.faultLocator } }),
  };
}

function deescalationJson(p: DeescalationParams): Obj {
  return {
    minSettledSteps: p.minSettledSteps, maxSwitchesPerTask: p.maxSwitchesPerTask, floor: p.floor, cost: { horizonCalls: p.cost.horizonCalls, minSavingsUsd: p.cost.minSavingsUsd },
    ...(p.jev === undefined ? {} : { jev: { questionSetDigest: p.jev.questionSetDigest, routineThreshold: p.jev.routineThreshold, onTrackThreshold: p.jev.onTrackThreshold, confirmations: p.jev.confirmations } }),
  };
}

/** Fail-closed parser of params.jev.circuitBreaker (every field required). */
export function parseJevCircuitBreakerParams(raw: unknown, where = "params.jev.circuitBreaker"): JevCircuitBreakerParams {
  const o = obj(raw, where, ["failureThreshold", "cooldownMs", "slowCallMs"]);
  return Object.freeze({
    failureThreshold: int(o.failureThreshold, `${where}.failureThreshold`, 1, 100),
    cooldownMs: int(o.cooldownMs, `${where}.cooldownMs`, 0, 3_600_000),
    slowCallMs: o.slowCallMs === null ? null : int(o.slowCallMs, `${where}.slowCallMs`, 1, 600_000),
  });
}

function parseSweObligationParams(raw: unknown, where: string): SweObligationParams {
  const o = obj(raw, where, ["catalogueDigest", "extractThreshold", "unmetThreshold"]);
  return Object.freeze({
    catalogueDigest: digest(o.catalogueDigest, `${where}.catalogueDigest`),
    extractThreshold: num(o.extractThreshold, `${where}.extractThreshold`, 0, 1),
    unmetThreshold: num(o.unmetThreshold, `${where}.unmetThreshold`, 0, 1),
  });
}

/** Fail-closed parser of the router-v5 SWE Jev section (every field required except the additive obligations; nothing defaulted). */
export function parseSweJevParams(raw: unknown, where = "params.swe"): SweJevParams {
  const o = obj(raw, where, ["tiers", "startTier", "trajectory", "prefinish"], ["obligations"]);
  const tiers = arr(o.tiers, `${where}.tiers`).map((t, i) => action(t, `${where}.tiers[${i}]`));
  if (tiers.length !== 3) throw new RouterV41ContractError(`${where}.tiers`, "exactly three tiers [low, medium, high]");
  noDupes(tiers.map((t) => formatActionSpec(t)), `${where}.tiers`);
  const st = obj(o.startTier, `${where}.startTier`, ["questionSetDigest", "cuts", "minConfidence", "fallbackTier"], ["demandMap"]);
  const cuts = arr(st.cuts, `${where}.startTier.cuts`).map((c, i) => num(c, `${where}.startTier.cuts[${i}]`, 0, 3));
  if (cuts.length !== 2 || !(cuts[0]! < cuts[1]!)) throw new RouterV41ContractError(`${where}.startTier.cuts`, "two increasing cut points in [0,3]");
  const fallbackTier = int(st.fallbackTier, `${where}.startTier.fallbackTier`, 0, 2) as 0 | 1 | 2;
  const demandMap = st.demandMap === undefined ? undefined : parseDemandMap(st.demandMap, `${where}.startTier.demandMap`);
  const tr = obj(o.trajectory, `${where}.trajectory`, ["questionSetDigest", "doomedCut", "newEvidenceCut", "confirmations"]);
  const pf = obj(o.prefinish, `${where}.prefinish`, ["questionSetDigest", "threshold", "maxPerTask"]);
  return Object.freeze({
    tiers: Object.freeze(tiers) as unknown as SweJevParams["tiers"],
    startTier: Object.freeze({ questionSetDigest: digest(st.questionSetDigest, `${where}.startTier.questionSetDigest`), cuts: Object.freeze(cuts) as unknown as readonly [number, number],
      minConfidence: num(st.minConfidence, `${where}.startTier.minConfidence`, 0, 1), fallbackTier, ...(demandMap === undefined ? {} : { demandMap }) }),
    trajectory: Object.freeze({ questionSetDigest: digest(tr.questionSetDigest, `${where}.trajectory.questionSetDigest`), doomedCut: num(tr.doomedCut, `${where}.trajectory.doomedCut`, 0, 1),
      newEvidenceCut: num(tr.newEvidenceCut, `${where}.trajectory.newEvidenceCut`, 0, 1), confirmations: int(tr.confirmations, `${where}.trajectory.confirmations`, 1, 10) }),
    prefinish: Object.freeze({ questionSetDigest: digest(pf.questionSetDigest, `${where}.prefinish.questionSetDigest`), threshold: num(pf.threshold, `${where}.prefinish.threshold`, 0, 1),
      maxPerTask: int(pf.maxPerTask, `${where}.prefinish.maxPerTask`, 0, 5) }),
    ...(o.obligations === undefined ? {} : { obligations: parseSweObligationParams(o.obligations, `${where}.obligations`) }),
  });
}

/** Ascending minDemand bands starting at 0 (demand is clamped to [0,3]); actions distinct. */
function parseDemandMap(raw: unknown, where: string): NonNullable<SweJevParams["startTier"]["demandMap"]> {
  const bands = arr(raw, where).map((b, i) => {
    const o = obj(b, `${where}[${i}]`, ["minDemand", "action"]);
    return Object.freeze({ minDemand: num(o.minDemand, `${where}[${i}].minDemand`, 0, 3), action: action(o.action, `${where}[${i}].action`) });
  });
  if (bands.length === 0 || bands[0]!.minDemand !== 0) throw new RouterV41ContractError(where, "non-empty, first band minDemand 0");
  for (let i = 1; i < bands.length; i++) if (!(bands[i]!.minDemand > bands[i - 1]!.minDemand)) throw new RouterV41ContractError(`${where}[${i}].minDemand`, "strictly increasing");
  noDupes(bands.map((b) => formatActionSpec(b.action)), where);
  return Object.freeze(bands);
}

function sweJson(p: SweJevParams): Obj {
  return {
    tiers: p.tiers.map((t) => formatActionSpec(t)),
    startTier: { questionSetDigest: p.startTier.questionSetDigest, cuts: p.startTier.cuts, minConfidence: p.startTier.minConfidence, fallbackTier: p.startTier.fallbackTier,
      ...(p.startTier.demandMap === undefined ? {} : { demandMap: p.startTier.demandMap.map((b) => ({ minDemand: b.minDemand, action: formatActionSpec(b.action) })) }) },
    trajectory: { questionSetDigest: p.trajectory.questionSetDigest, doomedCut: p.trajectory.doomedCut, newEvidenceCut: p.trajectory.newEvidenceCut, confirmations: p.trajectory.confirmations },
    prefinish: { questionSetDigest: p.prefinish.questionSetDigest, threshold: p.prefinish.threshold, maxPerTask: p.prefinish.maxPerTask },
    ...(p.obligations === undefined ? {} : { obligations: { catalogueDigest: p.obligations.catalogueDigest, extractThreshold: p.obligations.extractThreshold, unmetThreshold: p.obligations.unmetThreshold } }),
  };
}

/** Fail-closed parser of params.serving (router-v5 serving health + named fallback; every field required). */
export function parseServingParams(raw: unknown, where = "params.serving"): ServingParams {
  const o = obj(raw, where, ["failureThreshold", "gatewayFailureThreshold", "cooldownMs", "backoffBaseMs", "backoffMaxMs", "callDeadlineMs", "maxReissuesPerRequest", "allowCrossFamilyFallback"], ["online"]);
  const backoffBaseMs = int(o.backoffBaseMs, `${where}.backoffBaseMs`, 0, 600_000);
  const backoffMaxMs = int(o.backoffMaxMs, `${where}.backoffMaxMs`, 0, 600_000);
  if (backoffMaxMs < backoffBaseMs) throw new RouterV41ContractError(`${where}.backoffMaxMs`, "must be >= backoffBaseMs");
  return Object.freeze({
    failureThreshold: int(o.failureThreshold, `${where}.failureThreshold`, 1, 100),
    gatewayFailureThreshold: int(o.gatewayFailureThreshold, `${where}.gatewayFailureThreshold`, 1, 100),
    cooldownMs: int(o.cooldownMs, `${where}.cooldownMs`, 0, 86_400_000),
    backoffBaseMs, backoffMaxMs,
    callDeadlineMs: o.callDeadlineMs === null ? null : int(o.callDeadlineMs, `${where}.callDeadlineMs`, 1000, 3_600_000),
    maxReissuesPerRequest: int(o.maxReissuesPerRequest, `${where}.maxReissuesPerRequest`, 0, 100),
    allowCrossFamilyFallback: bool(o.allowCrossFamilyFallback, `${where}.allowCrossFamilyFallback`),
    // Additive (online serving health): present only when declared, so earlier params digests are unchanged.
    ...(o.online === undefined ? {} : { online: parseServingOnlineParams(o.online, `${where}.online`) }),
  });
}

/** Fail-closed parser of params.serving.online (online serving health; every field required). */
export function parseServingOnlineParams(raw: unknown, where = "params.serving.online"): ServingOnlineParams {
  const o = obj(raw, where, ["minObservations", "failure", "latency", "lateAfterMs", "order", "seed", "rankBand", "deadline", "breakerOpenFailProbability", "persist"]);
  const f = obj(o.failure, `${where}.failure`, ["priorMean", "priorWeight", "halfLifeMs"]);
  const l = obj(o.latency, `${where}.latency`, ["priorTtftMs", "priorTotalMs", "priorLogSd", "priorWeight", "halfLifeMs"]);
  let deadline: ServingOnlineParams["deadline"] = null;
  if (o.deadline !== null) {
    const d = obj(o.deadline, `${where}.deadline`, ["quantile", "factor", "minMs", "maxMs"]);
    const minMs = int(d.minMs, `${where}.deadline.minMs`, 1000, 3_600_000);
    const maxMs = int(d.maxMs, `${where}.deadline.maxMs`, 1000, 3_600_000);
    if (maxMs < minMs) throw new RouterV41ContractError(`${where}.deadline.maxMs`, "must be >= minMs");
    const quantile = num(d.quantile, `${where}.deadline.quantile`, 0.5, 0.9999);
    deadline = Object.freeze({ quantile, factor: num(d.factor, `${where}.deadline.factor`, 1, 100), minMs, maxMs });
  }
  const priorMean = num(f.priorMean, `${where}.failure.priorMean`, 0, 1);
  if (priorMean <= 0 || priorMean >= 1) throw new RouterV41ContractError(`${where}.failure.priorMean`, "must be in (0, 1)");
  const positive = (v: unknown, at: string, hi: number) => {
    const x = num(v, at, 0, hi);
    if (x <= 0) throw new RouterV41ContractError(at, "must be > 0");
    return x;
  };
  return Object.freeze({
    minObservations: int(o.minObservations, `${where}.minObservations`, 1, 100_000),
    failure: Object.freeze({ priorMean, priorWeight: positive(f.priorWeight, `${where}.failure.priorWeight`, 1e6), halfLifeMs: int(f.halfLifeMs, `${where}.failure.halfLifeMs`, 1000, 31_536_000_000) }),
    latency: Object.freeze({
      priorTtftMs: int(l.priorTtftMs, `${where}.latency.priorTtftMs`, 1, 3_600_000),
      priorTotalMs: int(l.priorTotalMs, `${where}.latency.priorTotalMs`, 1, 3_600_000),
      priorLogSd: positive(l.priorLogSd, `${where}.latency.priorLogSd`, 10),
      priorWeight: positive(l.priorWeight, `${where}.latency.priorWeight`, 1e6),
      halfLifeMs: int(l.halfLifeMs, `${where}.latency.halfLifeMs`, 1000, 31_536_000_000),
    }),
    lateAfterMs: int(o.lateAfterMs, `${where}.lateAfterMs`, 1, 3_600_000),
    order: oneOf(o.order, SERVING_ONLINE_ORDERS, `${where}.order`),
    seed: int(o.seed, `${where}.seed`, 0, 2 ** 31 - 1),
    rankBand: num(o.rankBand, `${where}.rankBand`, 0, 1000),
    deadline,
    breakerOpenFailProbability: o.breakerOpenFailProbability === null ? null : num(o.breakerOpenFailProbability, `${where}.breakerOpenFailProbability`, 0.01, 1),
    persist: bool(o.persist, `${where}.persist`),
  });
}

/** JSON form of params (actions as `provider/model@effort`), without the digest. */
function paramsJson(p: RouterV41Params): Obj {
  return {
    schema: p.schema, armId: p.armId, switches: p.switches, deadlines: p.deadlines, jev: p.jev,
    gate: { checks: p.gate.checks, jevThresholds: p.gate.jevThresholds, questionSetDigest: p.gate.questionSetDigest },
    recognition: p.recognition,
    escalation: {
      defaultTarget: serializeTarget(p.escalation.defaultTarget),
      byClass: Object.fromEntries(Object.entries(p.escalation.byClass).map(([k, t]) => [k, serializeTarget(t)])),
      latch: p.escalation.latch, stopOnRepeat: p.escalation.stopOnRepeat,
      ...(p.escalation.atTargetPolicy !== undefined ? { atTargetPolicy: p.escalation.atTargetPolicy } : {}),
      ...(p.escalation.bounce === true ? { bounce: true } : {}),
    },
    table: p.table, toolSemantics: p.toolSemantics,
    ...(p.swe === undefined ? {} : { swe: sweJson(p.swe) }),
    ...(p.codingGate === undefined ? {} : { codingGate: { checks: p.codingGate.checks, jevThresholds: p.codingGate.jevThresholds, questionSetDigest: p.codingGate.questionSetDigest, deadlineMs: p.codingGate.deadlineMs } }),
    ...(p.gateReask === undefined ? {} : { gateReask: { margin: p.gateReask.margin, questionSetDigest: p.gateReask.questionSetDigest, codingQuestionSetDigest: p.gateReask.codingQuestionSetDigest } }),
    ...(p.serving === undefined ? {} : { serving: { ...p.serving } }),
    ...(p.deescalation === undefined ? {} : { deescalation: deescalationJson(p.deescalation) }),
    ...(p.stepFacts === undefined ? {} : { stepFacts: stepFactsJson(p.stepFacts) }),
    ...(p.exploration === undefined ? {} : { exploration: { rate: p.exploration.rate, seed: p.exploration.seed, eligibleDecisions: p.exploration.eligibleDecisions } }),
    ...(p.pool === undefined ? {} : { pool: poolJson(p.pool) }),
    ...(p.v6 === undefined ? {} : { v6: p.v6 }),
    ...(p.perf === undefined ? {} : { perf: { ...p.perf } }),
    ...(p.v7 === undefined ? {} : { v7: p.v7 }),
  };
}

/** Digest over the canonical JSON form (so a params file and its parsed value agree). */
export function routerV41ParamsDigest(p: RouterV41Params): Digest {
  return digestOf(paramsJson(p));
}

/** Parse a params file. `digest` is mandatory and must equal the recomputed digest (like continuity params). */
export function parseRouterV41Params(raw: unknown): LoadedRouterV41Params {
  const params = paramsBody(raw);
  const d = routerV41ParamsDigest(params);
  const stated = digest((raw as Obj).digest, "params.digest");
  if (stated !== d) throw new RouterV41ContractError("params.digest", `stated ${stated} != computed ${d}`);
  return Object.freeze({ params, digest: d });
}

/** Build (validate and digest) params without a stated digest; for authoring files. */
export function buildRouterV41Params(raw: unknown): LoadedRouterV41Params {
  const params = paramsBody(raw);
  return Object.freeze({ params, digest: routerV41ParamsDigest(params) });
}

export function serializeRouterV41Params(loaded: LoadedRouterV41Params): string {
  return `${JSON.stringify({ ...paramsJson(loaded.params), digest: loaded.digest }, null, 2)}\n`;
}

// ---------------------------------------------------------------- tool semantics table

export function toolSemanticsDigest(t: Pick<ToolSemanticsTable, "schema" | "id" | "version" | "entries">): Digest {
  return digestOf({ schema: t.schema, id: t.id, version: t.version, entries: t.entries });
}

export function parseToolSemanticsTable(raw: unknown): ToolSemanticsTable {
  const o = obj(raw, "toolSemantics", ["schema", "id", "version", "entries", "digest"]);
  if (o.schema !== TOOL_SEMANTICS_SCHEMA) throw new RouterV41ContractError("toolSemantics.schema", `must be ${TOOL_SEMANTICS_SCHEMA}`);
  const e = plainRecord(o.entries, "toolSemantics.entries");
  const entries: Record<string, ToolSemanticKind> = {};
  for (const [k, v] of Object.entries(e)) entries[str(k, "toolSemantics.entries key")] = oneOf(v, TOOL_SEMANTIC_KINDS, `toolSemantics.entries.${k}`);
  const body = { schema: TOOL_SEMANTICS_SCHEMA, id: str(o.id, "toolSemantics.id"), version: str(o.version, "toolSemantics.version"), entries: Object.freeze(entries) };
  const d = toolSemanticsDigest(body);
  if (digest(o.digest, "toolSemantics.digest") !== d) throw new RouterV41ContractError("toolSemantics.digest", "does not match content");
  return Object.freeze({ ...body, digest: d });
}

// ---------------------------------------------------------------- default table

function provenance(v: unknown, where: string): TableProvenance {
  const o = obj(v, where, ["method", "evidenceRef"], ["evidenceDigest"]);
  const p: { method: string; evidenceRef: string; evidenceDigest?: Digest } = { method: str(o.method, `${where}.method`), evidenceRef: str(o.evidenceRef, `${where}.evidenceRef`) };
  if (o.evidenceDigest !== undefined) p.evidenceDigest = digest(o.evidenceDigest, `${where}.evidenceDigest`);
  return Object.freeze(p);
}

function tableJson(t: Omit<DefaultTable, "digest">): Obj {
  return {
    schema: t.schema, tableId: t.tableId, e0PrimePassed: t.e0PrimePassed,
    globalDefault: { action: formatActionSpec(t.globalDefault.action), provenance: t.globalDefault.provenance },
    entries: t.entries.map((e) => ({ type: e.type, action: formatActionSpec(e.action), provenance: e.provenance })),
  };
}

export function defaultTableDigest(t: Omit<DefaultTable, "digest">): Digest {
  return digestOf(tableJson(t));
}

export function parseDefaultTable(raw: unknown): DefaultTable {
  const o = obj(raw, "table", ["schema", "tableId", "globalDefault", "e0PrimePassed", "entries", "digest"]);
  if (o.schema !== DEFAULT_TABLE_SCHEMA) throw new RouterV41ContractError("table.schema", `must be ${DEFAULT_TABLE_SCHEMA}`);
  const gd = obj(o.globalDefault, "table.globalDefault", ["action", "provenance"]);
  const entries = arr(o.entries, "table.entries").map((e, i) => {
    const r = obj(e, `table.entries[${i}]`, ["type", "action", "provenance"]);
    return Object.freeze({ type: str(r.type, `table.entries[${i}].type`), action: action(r.action, `table.entries[${i}].action`), provenance: provenance(r.provenance, `table.entries[${i}].provenance`) });
  });
  noDupes(entries.map((e) => e.type), "table.entries[].type");
  const body = {
    schema: DEFAULT_TABLE_SCHEMA,
    tableId: str(o.tableId, "table.tableId"),
    globalDefault: Object.freeze({ action: action(gd.action, "table.globalDefault.action"), provenance: provenance(gd.provenance, "table.globalDefault.provenance") }),
    e0PrimePassed: bool(o.e0PrimePassed, "table.e0PrimePassed"),
    entries: Object.freeze(entries),
  };
  const d = defaultTableDigest(body);
  if (digest(o.digest, "table.digest") !== d) throw new RouterV41ContractError("table.digest", "does not match content");
  return Object.freeze({ ...body, digest: d });
}

// ---------------------------------------------------------------- gate verdict

export function parseGateVerdict(raw: unknown, where = "verdict"): GateVerdict {
  const kind = oneOf((raw as Obj | null)?.kind, ["pass", "flag"] as const, `${where}.kind`);
  if (kind === "pass") {
    obj(raw, where, ["kind"]);
    return Object.freeze({ kind });
  }
  const o = obj(raw, where, ["kind", "failureClass", "source", "evidence"], ["locatedReason"]);
  const source = oneOf(o.source, GATE_FLAG_SOURCES, `${where}.source`);
  const ev = obj(o.evidence, `${where}.evidence`, ["checkId", "checkVersion", "heldToolCallIds", "fields"], ["score", "threshold", "jevFailure"]);
  const checkId = ev.checkId === null ? null : oneOf(ev.checkId, GATE_CHECK_IDS, `${where}.evidence.checkId`);
  if (source === "timeout" ? checkId !== null && !(JEV_GATE_CHECK_IDS as readonly string[]).includes(checkId) : checkId === null) {
    throw new RouterV41ContractError(`${where}.evidence.checkId`, source === "timeout" ? "a timeout flag may only name a Jev check" : "a rule/jev/error_signal flag must name its check");
  }
  if ((source === "error_signal") !== (checkId !== null && (ERROR_SIGNAL_GATE_CHECK_IDS as readonly string[]).includes(checkId))) {
    throw new RouterV41ContractError(`${where}.evidence.checkId`, "the error_signal check and source go together");
  }
  if ((source === "trajectory") !== (checkId !== null && (TRAJECTORY_GATE_CHECK_IDS as readonly string[]).includes(checkId))) {
    throw new RouterV41ContractError(`${where}.evidence.checkId`, "the trajectory_judge check and source go together");
  }
  if ((source === "prefinish") !== (checkId !== null && (PREFINISH_GATE_CHECK_IDS as readonly string[]).includes(checkId))) {
    throw new RouterV41ContractError(`${where}.evidence.checkId`, "the prefinish check and source go together");
  }
  if ((source === "obligation") !== (checkId !== null && (OBLIGATION_GATE_CHECK_IDS as readonly string[]).includes(checkId))) {
    throw new RouterV41ContractError(`${where}.evidence.checkId`, "the obligation_ledger check and obligation source go together");
  }
  const failureClass = oneOf(o.failureClass, FAILURE_CLASSES, `${where}.failureClass`);
  const held = arr(ev.heldToolCallIds, `${where}.evidence.heldToolCallIds`).map((x, i) => str(x, `${where}.evidence.heldToolCallIds[${i}]`));
  // A pre-finish / obligation flag fires on a final text turn: there is no tool call to name.
  if (held.length === 0 && source !== "prefinish" && source !== "obligation") throw new RouterV41ContractError(`${where}.evidence.heldToolCallIds`, "a flag must hold at least one call");
  const fields = plainRecord(ev.fields, `${where}.evidence.fields`);
  const evidence: Record<string, unknown> = { checkId, checkVersion: str(ev.checkVersion, `${where}.evidence.checkVersion`), heldToolCallIds: Object.freeze(held), fields: Object.freeze({ ...fields }) };
  if (ev.score !== undefined) evidence.score = num(ev.score, `${where}.evidence.score`, 0, 1);
  if (ev.threshold !== undefined) evidence.threshold = num(ev.threshold, `${where}.evidence.threshold`, 0, 1);
  if (ev.jevFailure !== undefined) evidence.jevFailure = str(ev.jevFailure, `${where}.evidence.jevFailure`);
  if (source === "timeout" && evidence.jevFailure === undefined) throw new RouterV41ContractError(`${where}.evidence.jevFailure`, "required for a timeout flag");
  const out: Record<string, unknown> = { kind, failureClass, source, evidence: Object.freeze(evidence) };
  if (o.locatedReason !== undefined) {
    const lr = obj(o.locatedReason, `${where}.locatedReason`, ["checkId", "toolCallId", "argPath"], ["allowedAlternative", "nextRequiredAction"]);
    const located: Record<string, unknown> = {
      checkId: oneOf(lr.checkId, RULE_GATE_CHECK_IDS, `${where}.locatedReason.checkId`),
      toolCallId: str(lr.toolCallId, `${where}.locatedReason.toolCallId`),
      argPath: str(lr.argPath, `${where}.locatedReason.argPath`),
    };
    if (lr.allowedAlternative !== undefined) located.allowedAlternative = str(lr.allowedAlternative, `${where}.locatedReason.allowedAlternative`);
    if (lr.nextRequiredAction !== undefined) located.nextRequiredAction = str(lr.nextRequiredAction, `${where}.locatedReason.nextRequiredAction`);
    out.locatedReason = Object.freeze(located);
  }
  return Object.freeze(out) as GateVerdict;
}

// ---------------------------------------------------------------- handoff note

const NOTE_KEYS = ["schema", "held_action", "reason", "confirmed_facts", "claims_unverified", "executed_effects", "open_obligations", "failed_attempts"] as const;

export function parseHandoffNote(raw: unknown): HandoffNoteV41 {
  const o = obj(raw, "note", NOTE_KEYS);
  if (o.schema !== HANDOFF_NOTE_SCHEMA) throw new RouterV41ContractError("note.schema", `must be ${HANDOFF_NOTE_SCHEMA}`);
  const held = arr(o.held_action, "note.held_action").map((h, i) => {
    const w = `note.held_action[${i}]`;
    const r = obj(h, w, ["toolCallId", "toolName", "argumentsJson", "status", "verification", "proposedBy"]);
    if (r.status !== "NOT_EXECUTED") throw new RouterV41ContractError(`${w}.status`, "must be NOT_EXECUTED");
    if (r.verification !== "UNVERIFIED") throw new RouterV41ContractError(`${w}.verification`, "must be UNVERIFIED");
    if (typeof r.argumentsJson !== "string") throw new RouterV41ContractError(`${w}.argumentsJson`, "not a string");
    return Object.freeze({ toolCallId: str(r.toolCallId, `${w}.toolCallId`), toolName: str(r.toolName, `${w}.toolName`), argumentsJson: r.argumentsJson, status: "NOT_EXECUTED" as const, verification: "UNVERIFIED" as const, proposedBy: exactActionObject(r.proposedBy, `${w}.proposedBy`) });
  });
  if (held.length === 0) throw new RouterV41ContractError("note.held_action", "must name at least one held call");
  const rs = obj(o.reason, "note.reason", ["failureClass", "checkId", "source", "summary"]);
  const reason = Object.freeze({
    failureClass: oneOf(rs.failureClass, FAILURE_CLASSES, "note.reason.failureClass"),
    checkId: rs.checkId === null ? null : oneOf(rs.checkId, GATE_CHECK_IDS, "note.reason.checkId"),
    source: oneOf(rs.source, GATE_FLAG_SOURCES, "note.reason.source"),
    summary: str(rs.summary, "note.reason.summary"),
  });
  const strings = (v: unknown, w: string): readonly string[] => Object.freeze(arr(v, w).map((x, i) => str(x, `${w}[${i}]`)));
  const facts = arr(o.confirmed_facts, "note.confirmed_facts").map((f, i) => {
    const w = `note.confirmed_facts[${i}]`;
    const r = obj(f, w, ["fact", "source", "verified"]);
    const s = obj(r.source, `${w}.source`, ["kind", "ref"]);
    return Object.freeze({ fact: str(r.fact, `${w}.fact`), source: Object.freeze({ kind: oneOf(s.kind, ["tool_result", "user_turn", "policy"] as const, `${w}.source.kind`), ref: str(s.ref, `${w}.source.ref`) }), verified: bool(r.verified, `${w}.verified`) });
  });
  const effects = arr(o.executed_effects, "note.executed_effects").map((e, i) => {
    const w = `note.executed_effects[${i}]`;
    const r = obj(e, w, ["toolCallId", "toolName", "summary"]);
    return Object.freeze({ toolCallId: str(r.toolCallId, `${w}.toolCallId`), toolName: str(r.toolName, `${w}.toolName`), summary: str(r.summary, `${w}.summary`) });
  });
  const failed = arr(o.failed_attempts, "note.failed_attempts").map((e, i) => {
    const w = `note.failed_attempts[${i}]`;
    const r = obj(e, w, ["toolName", "checkId", "summary"]);
    return Object.freeze({ toolName: str(r.toolName, `${w}.toolName`), checkId: r.checkId === null ? null : oneOf(r.checkId, GATE_CHECK_IDS, `${w}.checkId`), summary: str(r.summary, `${w}.summary`) });
  });
  return Object.freeze({
    schema: HANDOFF_NOTE_SCHEMA,
    held_action: Object.freeze(held),
    reason,
    confirmed_facts: Object.freeze(facts),
    claims_unverified: strings(o.claims_unverified, "note.claims_unverified"),
    executed_effects: Object.freeze(effects),
    open_obligations: strings(o.open_obligations, "note.open_obligations"),
    failed_attempts: Object.freeze(failed),
  });
}

/** Rendered-note budget and marker check (fail closed: an over-budget or unmarked note is never appended). */
export function assertRenderedHandoffNote(content: string): number {
  const tokens = estimateLedgerTokens(content);
  if (tokens > HANDOFF_NOTE_MAX_TOKENS) throw new RouterV41ContractError("handoff.content", `${tokens} estimated tokens > ${HANDOFF_NOTE_MAX_TOKENS}`);
  if (!content.includes("NOT executed") || !content.includes("UNVERIFIED")) throw new RouterV41ContractError("handoff.content", "must state the held action was NOT executed and is UNVERIFIED");
  return tokens;
}

// ---------------------------------------------------------------- decision log record

const HEADER_KEYS = ["schema", "recordId", "at", "armId", "paramsDigest", "cellId", "requestKey", "stepIndex", "kind"] as const;
const KIND_KEYS: Readonly<Record<(typeof DECISION_LOG_KINDS)[number], readonly string[]>> = Object.freeze({
  request_start: ["resolution", "recognition", "jevCalls", "actions", "cost"],
  gate: ["signals", "verdict", "ruleFires", "jevCalls", "actions", "cost"],
  ladder: ["failureClass", "decision", "handoffNoteDigest", "actions"],
  outcome: ["reward", "pass", "allRoleUsd", "ruleOutcomes"],
  serving: ["hook", "reason", "failure", "intended", "from", "to", "crossFamily", "attempt", "backoffMs", "health", "noteDigest", "actions"],
  deescalation: ["trigger", "decision", "guards", "handoffNoteDigest", "actions"],
  step_facts: ["stage", "facts", "policy", "jevCalls", "actions"],
  control: ["control", "detail", "actions"],
  eligibility: ["reason", "from", "to", "contextTokens", "contextWindow", "actions"],
  finish_step: ["flag", "proposal", "switchApplied", "continuationSent", "heldBy", "actions"],
  outcome_proxy: ["version", "scope", "taskKey", "requestKeys", "label", "score", "confidence", "signals", "textDerived", "cueVersion"],
  human_feedback: ["version", "targetScope", "sessionId", "taskKey", "requestKeys", "decisionIds", "context", "text", "textPresent"],
  ...V7_KIND_KEYS,
});

/**
 * Additive header field (router v6 real sessions): the per-user-message key `${session}:m<n>` the outcome-proxy tracker
 * and `/feedback` rows use as their requestKey. Only on routing rows (label rows key by it already); when the header
 * requestKey is the session latch key `${session}:request`, the messageKey must share its session prefix.
 */
function messageKeyField(v: unknown, requestKey: string, kind: string): void {
  if (kind === "outcome_proxy" || kind === "human_feedback" || kind === "outcome") throw new RouterV41ContractError("record.messageKey", `not allowed on ${kind} rows`);
  if (typeof v !== "string" || !/^.+:m[1-9][0-9]{0,8}$/.test(v)) throw new RouterV41ContractError("record.messageKey", "must be `<session>:m<n>` (n ≥ 1)");
  if (requestKey.endsWith(":request") && !v.startsWith(`${requestKey.slice(0, -":request".length)}:m`)) throw new RouterV41ContractError("record.messageKey", "must share the requestKey's session prefix");
}

/** Additive header field (router v6): runner-up + margin of a Jev-backed decision. */
function decisionMarginField(v: unknown, w: string): void {
  const o = obj(v, w, ["question", "choice", "probability", "runnerUp", "runnerUpProbability", "margin"]);
  str(o.question, `${w}.question`);
  str(o.choice, `${w}.choice`);
  num(o.probability, `${w}.probability`, 0, 1);
  if (o.runnerUp !== null) str(o.runnerUp, `${w}.runnerUp`);
  if (o.runnerUpProbability !== null) num(o.runnerUpProbability, `${w}.runnerUpProbability`, 0, 1);
  if (o.margin !== null) num(o.margin, `${w}.margin`, -1, 1);
  if ((o.runnerUp === null) !== (o.margin === null)) throw new RouterV41ContractError(`${w}.margin`, "margin present iff a runner-up exists");
}

/**
 * Additive v6 field on request_start rows (turn-guard-state.ts): strict keys and closed codes; the blocker lists,
 * transient list, permitted, frozen and frozenBy must equal what turnGuardBlockers derives from the row's own flags
 * (so flag ↔ blocker inconsistencies, duplicates and reordering are refused).
 */
function turnGuardStateField(v: unknown, w: string): void {
  const o = obj(v, w, ["revision", "taskId", "turnIndexInTask", "childSession", "taskBoundary", "ladder", "deescalation", "thrashPinned", "finishContinuationOpen",
    "userHold", "up", "down", "frozen", "frozenBy"]);
  if (o.revision !== TURN_GUARD_STATE_REVISION) throw new RouterV41ContractError(`${w}.revision`, `must be ${TURN_GUARD_STATE_REVISION}`);
  str(o.taskId, `${w}.taskId`);
  int(o.turnIndexInTask, `${w}.turnIndexInTask`, 1, 1e6);
  bool(o.childSession, `${w}.childSession`);
  const b = obj(o.taskBoundary, `${w}.taskBoundary`, ["decision", "classified", "cue"]);
  oneOf(b.decision, TURN_GUARD_BOUNDARY, `${w}.taskBoundary.decision`);
  oneOf(b.classified, TURN_GUARD_BOUNDARY, `${w}.taskBoundary.classified`);
  oneOf(b.cue, TURN_GUARD_CUES, `${w}.taskBoundary.cue`);
  const l = obj(o.ladder, `${w}.ladder`, ["stopped", "stopReason", "escalations", "maxSwitches"]);
  const stopped = bool(l.stopped, `${w}.ladder.stopped`);
  if (stopped) oneOf(l.stopReason, TURN_GUARD_STOP_REASONS, `${w}.ladder.stopReason`);
  else if (l.stopReason !== null) throw new RouterV41ContractError(`${w}.ladder.stopReason`, "null unless the ladder is stopped");
  const escalations = int(l.escalations, `${w}.ladder.escalations`, 0, 1e6);
  const maxSwitches = int(l.maxSwitches, `${w}.ladder.maxSwitches`, 0, 1e6);
  const thrashPinned = bool(o.thrashPinned, `${w}.thrashPinned`);
  let de: { thrashPinned: boolean; capReached: boolean; belowMinSteps: boolean } | null = null;
  if (o.deescalation !== null) {
    const d = obj(o.deescalation, `${w}.deescalation`, ["ups", "downs", "maxSwitchesPerTask", "settledOnTier", "minSettledSteps"]);
    const n = Object.fromEntries(["ups", "downs", "maxSwitchesPerTask", "settledOnTier", "minSettledSteps"].map((k) => [k, int(d[k], `${w}.deescalation.${k}`, 0, 1e6)]));
    de = { thrashPinned, capReached: n.ups! + n.downs! >= n.maxSwitchesPerTask!, belowMinSteps: n.settledOnTier! < n.minSettledSteps! };
  } else if (thrashPinned) throw new RouterV41ContractError(`${w}.thrashPinned`, "the thrash pin needs a de-escalation runtime");
  const finishOpen = bool(o.finishContinuationOpen, `${w}.finishContinuationOpen`);
  const h = obj(o.userHold, `${w}.userHold`, ["up", "down"]);
  const holdUp = h.up === null ? null : oneOf(h.up, TURN_GUARD_USER_HOLDS, `${w}.userHold.up`);
  const holdDown = h.down === null ? null : oneOf(h.down, ["router_off", "user_pin"] as const, `${w}.userHold.down`);
  // controlHold pairs: router off / user pin hold both directions alike; the cost cap holds up only.
  if ((holdUp === "cost_cap" ? null : holdUp) !== holdDown) throw new RouterV41ContractError(`${w}.userHold`, `impossible hold pair up ${holdUp} / down ${holdDown}`);
  const want = turnGuardBlockers({ ladderStopped: stopped, ladderBudgetSpent: escalations >= maxSwitches, deescalation: de, finishContinuationOpen: finishOpen, userHold: { up: holdUp, down: holdDown } });
  const same = (x: unknown, expect: readonly string[], ww: string): void => {
    const got = arr(x, ww);
    if (got.length !== expect.length || got.some((c, i) => c !== expect[i])) throw new RouterV41ContractError(ww, `must be [${expect.join(", ")}] for the row's flags (canonical order, no duplicates)`);
  };
  const up = obj(o.up, `${w}.up`, ["permitted", "blockedBy"]);
  same(up.blockedBy, want.up, `${w}.up.blockedBy`);
  if (bool(up.permitted, `${w}.up.permitted`) !== (want.up.length === 0)) throw new RouterV41ContractError(`${w}.up.permitted`, "permitted iff nothing blocks");
  const down = obj(o.down, `${w}.down`, ["permitted", "blockedBy", "transient"]);
  same(down.blockedBy, want.down, `${w}.down.blockedBy`);
  if (bool(down.permitted, `${w}.down.permitted`) !== (want.down.length === 0)) throw new RouterV41ContractError(`${w}.down.permitted`, "permitted iff nothing blocks");
  same(down.transient, want.transient, `${w}.down.transient`);
  if (bool(o.frozen, `${w}.frozen`) !== want.frozen) throw new RouterV41ContractError(`${w}.frozen`, "frozen iff both directions are blocked");
  same(o.frozenBy, want.frozenBy, `${w}.frozenBy`);
}

const anyStr = (x: unknown, w: string): string => str(x, w);
const anyNum = (x: unknown, w: string): number => num(x, w, -Number.MAX_VALUE, Number.MAX_VALUE);

/**
 * Additive serving field: the failed / refused call of a message_end or deadline row. No call has served on the row's
 * applied action at that hook, so no served field may be known (a failed call's identity is never `served`).
 */
function servingFailedAttemptField(v: unknown, hook: string, actions: Obj): void {
  const w = "record.failedAttempt";
  if (hook !== "message_end" && hook !== "deadline") throw new RouterV41ContractError(w, `only on message_end / deadline rows, not ${hook}`);
  const o = obj(v, w, ["action", "servedBy"]);
  exactActionObject(o.action, `${w}.action`);
  parseEvidence(o.servedBy, `${w}.servedBy`, anyStr);
  const served = actions.served as Obj;
  for (const k of ["providerId", "modelId", "effort"] as const) {
    if ((served[k] as Obj).state === "known") throw new RouterV41ContractError(`record.actions.served.${k}`, "must not be known on a row with a failedAttempt");
  }
}

function actionTriple(v: unknown, w: string): void {
  const o = obj(v, w, ["proposed", "applied", "served"]);
  parseEvidence(o.proposed, `${w}.proposed`, exactActionObject);
  parseEvidence(o.applied, `${w}.applied`, exactActionObject);
  const s = obj(o.served, `${w}.served`, ["providerId", "modelId", "effort"]);
  parseEvidence(s.providerId, `${w}.served.providerId`, anyStr);
  parseEvidence(s.modelId, `${w}.served.modelId`, anyStr);
  parseEvidence(s.effort, `${w}.served.effort`, (x, ww): EffortLevel => oneOf(x, EFFORT_LEVELS, ww));
}

function jevCalls(v: unknown, w: string): void {
  arr(v, w).forEach((c, i) => {
    const ww = `${w}[${i}]`;
    const o = obj(c, ww, ["purpose", "pinnedModel", "requestedModel", "returnedModel", "endpoint", "questionSetDigest", "inputDigest", "itemId", "outcome", "answers", "usage", "latencyMs", "attempts", "costUsd"], ["presentation", "requestBodySha256", "refusalReason", "provider", "answerSemantics", "adapterRevision", "classifierConfigDigest", "outputSchemaDigest"]);
    if (o.provider !== undefined) {
      oneOf(o.provider, ["openai"] as const, `${ww}.provider`);
      if (o.endpoint !== "https://api.openai.com/v1/responses") throw new RouterV41ContractError(`${ww}.endpoint`, "OpenAI calls require the fixed Responses endpoint");
      for (const key of ["requestedModel", "pinnedModel"] as const) if (typeof o[key] !== "string" || o[key].length > 128 || !/^[a-z0-9][a-z0-9.-]*-\d{4}-\d{2}-\d{2}$/.test(o[key])) throw new RouterV41ContractError(`${ww}.${key}`, "must be a bounded exact dated snapshot");
      if (o.returnedModel !== null && (typeof o.returnedModel !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(o.returnedModel))) throw new RouterV41ContractError(`${ww}.returnedModel`, "must be a bounded observed identity or null");
      if (o.itemId !== null && (typeof o.itemId !== "string" || o.itemId.length > 256 || /[\u0000-\u001f]/.test(o.itemId))) throw new RouterV41ContractError(`${ww}.itemId`, "must be a bounded item ID or null");
      int(o.attempts, `${ww}.attempts`, 0, 1);
      oneOf(o.outcome, ["ok", "unauthorized", "invalid_request", "rate_limited", "network", "timeout", "http_error", "malformed_response", "refusal", "incomplete", "model_mismatch", "deadline", "egress_refused"] as const, `${ww}.outcome`);
      oneOf(o.answerSemantics, ["decision_indicator"] as const, `${ww}.answerSemantics`);
      oneOf(o.adapterRevision, ["openai-responses/v1", "openai-responses/v2"] as const, `${ww}.adapterRevision`);
      digest(o.classifierConfigDigest, `${ww}.classifierConfigDigest`);
      digest(o.outputSchemaDigest, `${ww}.outputSchemaDigest`);
      if (o.usage !== null) {
        const u = obj(o.usage, `${ww}.usage`, ["inputTokens", "outputTokens"], ["cachedInputTokens"]);
        const input = int(u.inputTokens, `${ww}.usage.inputTokens`, 0, Number.MAX_SAFE_INTEGER);
        int(u.outputTokens, `${ww}.usage.outputTokens`, 0, Number.MAX_SAFE_INTEGER);
        if (u.cachedInputTokens !== undefined) int(u.cachedInputTokens, `${ww}.usage.cachedInputTokens`, 0, input);
      }
      if ((o.costUsd as Obj)?.state === "known") throw new RouterV41ContractError(`${ww}.costUsd`, "OpenAI price source is not pinned; cost must stay unknown");
    } else if ([o.answerSemantics, o.adapterRevision, o.classifierConfigDigest, o.outputSchemaDigest].some((v) => v !== undefined)) throw new RouterV41ContractError(`${ww}.answerSemantics`, "OpenAI metadata requires provider identity");
    if (o.refusalReason !== undefined && (o.outcome !== "egress_refused" || typeof o.refusalReason !== "string" || !/^[a-z_]+(?::[A-Z0-9_,]{1,100})?$/.test(o.refusalReason))) {
      throw new RouterV41ContractError(`${ww}.refusalReason`, "only on egress_refused calls: a closed code (e.g. off_switch, unredactable:EMAIL)");
    }
    oneOf(o.purpose, JEV_CALL_PURPOSES, `${ww}.purpose`);
    if (o.presentation !== undefined) oneOf(o.presentation, ["sorted-keys", "build-order"] as const, `${ww}.presentation`);
    if (o.requestBodySha256 !== undefined && o.requestBodySha256 !== null && !/^[0-9a-f]{64}$/.test(String(o.requestBodySha256))) throw new RouterV41ContractError(`${ww}.requestBodySha256`, "must be 64 hex chars or null");
    str(o.pinnedModel, `${ww}.pinnedModel`);
    if (o.returnedModel !== null) str(o.returnedModel, `${ww}.returnedModel`);
    digest(o.questionSetDigest, `${ww}.questionSetDigest`);
    digest(o.inputDigest, `${ww}.inputDigest`);
    str(o.outcome, `${ww}.outcome`);
    if (o.outcome === "ok" && o.answers === null) throw new RouterV41ContractError(`${ww}.answers`, "an ok call must carry its full answers");
    if (o.outcome === "ok" && o.returnedModel !== o.pinnedModel) throw new RouterV41ContractError(`${ww}.outcome`, "ok requires returnedModel == pinnedModel");
    if (o.answers !== null) {
      const answers = plainRecord(o.answers, `${ww}.answers`);
      if (o.provider === "openai") for (const [id, raw] of Object.entries(answers)) {
        const aw = `${ww}.answers.${id}`;
        const a = obj(raw, aw, ["type", "semantics"], ["choice", "score", "probabilities", "noul"]);
        oneOf(a.semantics, ["decision_indicator"] as const, `${aw}.semantics`);
        if (a.type === "noul") {
          if (a.noul !== 0 && a.noul !== 1) throw new RouterV41ContractError(`${aw}.noul`, "must be a Boolean decision indicator (0 or 1)");
          if (Object.keys(a).sort().join(",") !== "noul,semantics,type") throw new RouterV41ContractError(aw, "Boolean indicator has extra fields");
        } else {
          const type = oneOf(a.type, ["choice", "score"] as const, `${aw}.type`);
          const selected = type === "choice" ? str(a.choice, `${aw}.choice`) : String(int(a.score, `${aw}.score`, 0, 10000));
          if (Object.keys(a).sort().join(",") !== (type === "choice" ? "choice,probabilities,semantics,type" : "probabilities,score,semantics,type")) throw new RouterV41ContractError(aw, "indicator has extra fields");
          const ps = plainRecord(a.probabilities, `${aw}.probabilities`);
          for (const [key, value] of Object.entries(ps)) if (value !== (key === selected ? 1 : 0)) throw new RouterV41ContractError(`${aw}.probabilities`, "decision indicators must be one-hot, not confidence/distributions");
          if (ps[selected] !== 1) throw new RouterV41ContractError(aw, "selected indicator missing");
        }
      }
    }
    if (o.provider === "openai" && o.outcome === "ok" && o.returnedModel !== o.requestedModel) throw new RouterV41ContractError(ww, "successful OpenAI row must match requested exact pin");
    parseEvidence(o.costUsd, `${ww}.costUsd`, (x, www) => num(x, www, 0, 1e6));
    if (o.usage === null && (o.costUsd as Obj).state === "known") throw new RouterV41ContractError(`${ww}.costUsd`, "cost cannot be known without usage");
    num(o.latencyMs, `${ww}.latencyMs`, 0, 1e9);
  });
}

function cost(v: unknown, w: string): void {
  const o = obj(v, w, ["jevUsd", "gateWallMs"]);
  parseEvidence(o.jevUsd, `${w}.jevUsd`, (x, ww) => num(x, ww, 0, 1e6));
  parseEvidence(o.gateWallMs, `${w}.gateWallMs`, (x, ww) => num(x, ww, 0, 1e9));
}

/** Validate one decision-log row before persistence. Returns the input typed; throws on any violation. */
export function parseDecisionLogRecord(raw: unknown): DecisionLogRecord {
  const kind = oneOf((raw as Obj | null)?.kind, DECISION_LOG_KINDS, "record.kind");
  const o = obj(raw, "record", [...HEADER_KEYS, ...KIND_KEYS[kind]], ["exploration", "decisionMargin", "v6", "messageKey", "degraded", "failedAttempt", "shadow",
    ...(kind === "control" && ((raw as Obj).control === SUBAGENT_SHADOW_CONTROL || isV7SubagentStart(raw) || isV7AccountingWithCalls(raw) || (raw as Obj).control === V7_USER_PIN_CONTROL) ? ["jevCalls"] : [])]);
  if (o.failedAttempt !== undefined && kind !== "serving") throw new RouterV41ContractError("record.failedAttempt", "only on serving rows");
  if (o.shadow !== undefined) {
    const e = shadowStampShapeError(o.shadow);
    if (e !== null) throw new RouterV41ContractError(e.where, e.why);
    if (kind !== "serving" && ["issuingVirtual", "basis", "counterfactual", "unchanged"].some((k) => Object.hasOwn(o.shadow as object, k))) {
      throw new RouterV41ContractError("record.shadow", "serving labels (issuingVirtual, basis, counterfactual, unchanged) only on serving rows");
    }
  }
  if (o.exploration !== undefined) explorationField(o.exploration, "record.exploration");
  if (o.decisionMargin !== undefined) decisionMarginField(o.decisionMargin, "record.decisionMargin");
  if (o.v6 !== undefined) plainRecord(o.v6, "record.v6");
  if (o.v6 !== undefined && (o.v6 as Obj).turnGuardState !== undefined) {
    if (kind !== "request_start") throw new RouterV41ContractError("record.v6.turnGuardState", "only on request_start rows");
    turnGuardStateField((o.v6 as Obj).turnGuardState, "record.v6.turnGuardState");
  }
  if (o.degraded !== undefined) {
    const d = arr(o.degraded, "record.degraded");
    if (d.length === 0) throw new RouterV41ContractError("record.degraded", "omit when empty");
    d.forEach((x, i) => {
      const n = obj(x, `record.degraded[${i}]`, ["check", "reason"]);
      oneOf(n.check, DEGRADED_CHECKS, `record.degraded[${i}].check`);
      str(n.reason, `record.degraded[${i}].reason`);
    });
  }
  if (o.schema !== DECISION_LOG_SCHEMA) throw new RouterV41ContractError("record.schema", `must be ${DECISION_LOG_SCHEMA}`);
  str(o.recordId, "record.recordId");
  if (typeof o.at !== "string" || Number.isNaN(Date.parse(o.at))) throw new RouterV41ContractError("record.at", "not an ISO time");
  str(o.armId, "record.armId");
  digest(o.paramsDigest, "record.paramsDigest");
  parseEvidence(o.cellId, "record.cellId", anyStr);
  str(o.requestKey, "record.requestKey");
  if (o.messageKey !== undefined) messageKeyField(o.messageKey, o.requestKey as string, kind);
  int(o.stepIndex, "record.stepIndex", 0, 1e6);
  switch (kind) {
    case "request_start": {
      const r = obj(o.resolution, "record.resolution", [], ["kind", "action", "via", "reason", "typeUsed", "typeSource"]);
      const resolutionKind = oneOf(r.kind, ["keep_current", "new_request"] as const, "record.resolution.kind");
      exactActionObject(r.action, "record.resolution.action");
      if (resolutionKind === "new_request") oneOf(r.via, ["table", "global_default", "declared_start", "start_tier", "domain_default"] as const, "record.resolution.via");
      const rec = obj(o.recognition, "record.recognition", ["givenLabel", "recognized", "agrees"], ["via", "environment"]);
      if (rec.via !== undefined) oneOf(rec.via, RECOGNITION_VIAS, "record.recognition.via");
      if (rec.environment !== undefined) {
        const env = obj(rec.environment, "record.recognition.environment", ["type", "evidence"]);
        str(env.type, "record.recognition.environment.type");
        str(env.evidence, "record.recognition.environment.evidence");
      }
      parseEvidence(rec.givenLabel, "record.recognition.givenLabel", anyStr);
      parseEvidence(rec.recognized, "record.recognition.recognized", (x, w) => obj(x, w, ["type", "probabilities"]));
      parseEvidence(rec.agrees, "record.recognition.agrees", bool);
      jevCalls(o.jevCalls, "record.jevCalls");
      actionTriple(o.actions, "record.actions");
      cost(o.cost, "record.cost");
      break;
    }
    case "gate": {
      const s = obj(o.signals, "record.signals", ["stepClass", "toolName", "toolSemantic"]);
      str(s.stepClass, "record.signals.stepClass");
      if (s.toolSemantic !== null) oneOf(s.toolSemantic, TOOL_SEMANTIC_KINDS, "record.signals.toolSemantic");
      parseGateVerdict(o.verdict, "record.verdict");
      arr(o.ruleFires, "record.ruleFires").forEach((f, i) => {
        const r = obj(f, `record.ruleFires[${i}]`, ["checkId", "source", "fired", "checkVersion"], ["score", "threshold", "l1Score", "reasked"]);
        oneOf(r.checkId, GATE_CHECK_IDS, `record.ruleFires[${i}].checkId`);
        if (r.fired !== true && r.fired !== false && r.fired !== "unknown") throw new RouterV41ContractError(`record.ruleFires[${i}].fired`, "must be true|false|\"unknown\"");
      });
      jevCalls(o.jevCalls, "record.jevCalls");
      actionTriple(o.actions, "record.actions");
      cost(o.cost, "record.cost");
      break;
    }
    case "ladder": {
      oneOf(o.failureClass, FAILURE_CLASSES, "record.failureClass");
      const d = o.decision as Obj | null;
      const dk = oneOf(d?.kind, ["continue", "escalate", "already_at_target", "bounce", "stop", "hold"] as const, "record.decision.kind");
      // A coding-gate safety hold never stops the ladder: it is kind `hold` (closed shape, its own reason), never a stop.
      if (dk === "hold") {
        const h = obj(d, "record.decision", ["kind", "failureClass", "reason"]);
        if (h.reason !== "safety_hold") throw new RouterV41ContractError("record.decision.reason", "a hold is a safety_hold");
        if (h.failureClass !== o.failureClass) throw new RouterV41ContractError("record.decision.failureClass", "must equal record.failureClass");
        if (o.handoffNoteDigest !== null) throw new RouterV41ContractError("record.handoffNoteDigest", "a hold appends no note");
      } else if (d?.reason === "safety_hold") throw new RouterV41ContractError("record.decision.reason", "safety_hold is decision kind hold, not stop");
      if (o.handoffNoteDigest !== null) digest(o.handoffNoteDigest, "record.handoffNoteDigest");
      actionTriple(o.actions, "record.actions");
      break;
    }
    case "deescalation": {
      oneOf(o.trigger, DEESCALATION_TRIGGERS, "record.trigger");
      const d = obj(o.decision, "record.decision", ["kind", "reason", "from", "to"]);
      const dk = oneOf(d.kind, DEESCALATION_DECISION_KINDS, "record.decision.kind");
      const reason = oneOf(d.reason, DEESCALATION_REASON_CODES, "record.decision.reason");
      exactActionObject(d.from, "record.decision.from");
      if (d.to !== null) exactActionObject(d.to, "record.decision.to");
      // Fail closed on inconsistent rows: an applied/proposed row names its target and the matching code; blocked never says applied.
      const ok = dk === "applied" ? reason === "applied" : dk === "proposed" ? reason === "proposed" : dk === "rejected" ? reason === "apply_rejected" || reason === "superseded"
        : !["proposed", "applied", "apply_rejected"].includes(reason);
      if (!ok) throw new RouterV41ContractError("record.decision.reason", `${reason} is not a ${dk} reason`);
      if ((dk === "applied" || dk === "proposed") && d.to === null) throw new RouterV41ContractError("record.decision.to", `required for ${dk}`);
      plainRecord(o.guards, "record.guards");
      if (o.handoffNoteDigest !== null) digest(o.handoffNoteDigest, "record.handoffNoteDigest");
      if (dk !== "applied" && o.handoffNoteDigest !== null) throw new RouterV41ContractError("record.handoffNoteDigest", "only an applied down-switch appends a note");
      actionTriple(o.actions, "record.actions");
      break;
    }
    case "step_facts": {
      const stage = oneOf(o.stage, ["facts", "fault_locator"] as const, "record.stage");
      if (o.facts !== null) plainRecord(o.facts, "record.facts");
      if (o.policy !== null) {
        if (stage !== "facts") throw new RouterV41ContractError("record.policy", "only a facts row carries a policy proposal");
        const pol = obj(o.policy, "record.policy", ["proposal", "reason", "fields"]);
        oneOf(pol.proposal, FACT_POLICY_PROPOSALS, "record.policy.proposal");
        oneOf(pol.reason, FACT_POLICY_REASONS, "record.policy.reason");
        plainRecord(pol.fields, "record.policy.fields");
      }
      jevCalls(o.jevCalls, "record.jevCalls");
      for (const [i, c] of (o.jevCalls as Obj[]).entries()) {
        if (c.purpose !== (stage === "facts" ? "step_facts" : "fault_locate")) throw new RouterV41ContractError(`record.jevCalls[${i}].purpose`, `must match stage ${stage}`);
      }
      actionTriple(o.actions, "record.actions");
      break;
    }
    case "serving": {
      oneOf(o.hook, SERVING_HOOKS, "record.hook");
      const reason = oneOf(o.reason, SERVING_REASON_CODES, "record.reason");
      if (o.failure !== null) {
        const f = obj(o.failure, "record.failure", ["kind", "scope", "detail"]);
        oneOf(f.kind, SERVING_FAILURE_KINDS, "record.failure.kind");
        oneOf(f.scope, SERVING_FAILURE_SCOPES, "record.failure.scope");
        if (typeof f.detail !== "string" || f.detail.length > 201) throw new RouterV41ContractError("record.failure.detail", "string of at most 200 chars");
      }
      if (o.intended !== null) exactActionObject(o.intended, "record.intended");
      if (o.from !== null) exactActionObject(o.from, "record.from");
      if (o.to !== null) exactActionObject(o.to, "record.to");
      const noTarget = SERVING_NO_TARGET_REASONS.includes(reason);
      if (noTarget ? o.to !== null : o.to === null) throw new RouterV41ContractError("record.to", noTarget ? `${reason} names no target` : `required for ${reason}`);
      if (reason === "retry_same" && o.failure === null) throw new RouterV41ContractError("record.failure", "retry_same needs the failure");
      bool(o.crossFamily, "record.crossFamily");
      if (o.attempt !== null) int(o.attempt, "record.attempt", 1, 1000);
      if (o.backoffMs !== null) int(o.backoffMs, "record.backoffMs", 0, 3_600_000);
      plainRecord(o.health, "record.health");
      if (o.noteDigest !== null) digest(o.noteDigest, "record.noteDigest");
      actionTriple(o.actions, "record.actions");
      if (o.failedAttempt !== undefined) servingFailedAttemptField(o.failedAttempt, o.hook as string, o.actions as Obj);
      break;
    }
    case "outcome": {
      parseEvidence(o.reward, "record.reward", anyNum);
      parseEvidence(o.pass, "record.pass", bool);
      parseEvidence(o.allRoleUsd, "record.allRoleUsd", (x, w) => num(x, w, 0, 1e6));
      arr(o.ruleOutcomes, "record.ruleOutcomes").forEach((r, i) => {
        const ro = obj(r, `record.ruleOutcomes[${i}]`, ["checkId", "fires", "rescued", "falseFire"]);
        oneOf(ro.checkId, GATE_CHECK_IDS, `record.ruleOutcomes[${i}].checkId`);
        int(ro.fires, `record.ruleOutcomes[${i}].fires`, 0, 1e6);
        parseEvidence(ro.rescued, `record.ruleOutcomes[${i}].rescued`, bool);
        parseEvidence(ro.falseFire, `record.ruleOutcomes[${i}].falseFire`, bool);
      });
      break;
    }
    case "control": {
      oneOf(o.control, ["pin", "unpin", "off", "on", "cap", "cap_reached", "user_select", "user_select_released", "held", "value", "subagent_start", "subagent_result", "gate_jev_dispatched", "gate_jev_abandoned", V7_ROLLBACK_CONTROL, V7_CODING_GATE_NOT_WIRED_CONTROL, V7_PIN_SUBAGENTS_CONTROL, SUBAGENT_SHADOW_CONTROL, SUBAGENT_SHADOW_ABANDONED_CONTROL, COLDPOINT_SHADOW_CONTROL, COLDPOINT_SHADOW_INVALID_CONTROL, SHADOW_SUPPRESSED_CONTROL, SHADOW_RECORD_CONTROL, SHADOW_QUEUE_STATS_CONTROL, ...LIVEAB_CONTROLS, ...V7_SUBAGENT_ACCOUNTING_CONTROLS, V7_USER_PIN_CONTROL] as const, "record.control");
      plainRecord(o.detail, "record.detail");
      if (o.control === SHADOW_SUPPRESSED_CONTROL || o.control === SHADOW_RECORD_CONTROL || o.control === SHADOW_QUEUE_STATS_CONTROL) {
        const e = o.control === SHADOW_SUPPRESSED_CONTROL ? shadowSuppressedShapeError(o.detail) : o.control === SHADOW_RECORD_CONTROL ? shadowRecordShapeError(o.detail) : shadowQueueStatsShapeError(o.detail);
        if (e !== null) throw new RouterV41ContractError(e.where, e.why);
      }
      if (o.control === SUBAGENT_SHADOW_CONTROL) {
        const e = subagentShadowShapeError(o.detail);
        if (e !== null) throw new RouterV41ContractError(e.where, e.why);
        if (o.jevCalls !== undefined) {
          jevCalls(o.jevCalls, "record.jevCalls");
          if ((o.jevCalls as unknown[]).length !== ((o.detail as Obj).jev as Obj).calls) throw new RouterV41ContractError("record.jevCalls", "must match detail.jev.calls");
        }
      }
      // Router v7 S6: a v7 subagent_start detail is checked fail closed; its brief's Jev calls ride the row.
      if (isV7SubagentStart(o)) {
        const e = v7SubagentStartShapeError(o.detail);
        if (e !== null) throw new RouterV41ContractError("record.detail", e);
        if (o.jevCalls !== undefined) {
          jevCalls(o.jevCalls, "record.jevCalls");
          if ((o.jevCalls as unknown[]).length > ((o.detail as Obj).jevCallIds as unknown[]).length) throw new RouterV41ContractError("record.jevCalls", "at most one call per jevCallIds entry");
        }
      }
      if ((V7_SUBAGENT_ACCOUNTING_CONTROLS as readonly unknown[]).includes(o.control)) {
        const e = v7SubagentAccountingShapeError(o.control as string, o.detail);
        if (e !== null) throw new RouterV41ContractError("record.detail", e);
        if (o.jevCalls !== undefined) {
          jevCalls(o.jevCalls, "record.jevCalls");
          if ((o.jevCalls as unknown[]).length !== (o.detail as Obj).calls) throw new RouterV41ContractError("record.jevCalls", "must match detail.calls");
        }
      }
      // Router v7 Jev user-pin detector: one text-free row per user message; its Jev calls ride the row.
      if (o.control === V7_USER_PIN_CONTROL) {
        const e = userPinRowShapeError(o.detail);
        if (e !== null) throw new RouterV41ContractError("record.detail", e);
        if (o.jevCalls !== undefined) {
          jevCalls(o.jevCalls, "record.jevCalls");
          if ((o.jevCalls as unknown[]).length !== (o.detail as Obj).calls) throw new RouterV41ContractError("record.jevCalls", "must match detail.calls");
        }
      }
      if (o.control === SUBAGENT_SHADOW_ABANDONED_CONTROL) {
        const e = subagentShadowAbandonedShapeError(o.detail);
        if (e !== null) throw new RouterV41ContractError(e.where, e.why);
      }
      if (o.control === "subagent_result") {
        const e = subagentResultShadowFieldsError(o.detail);
        if (e !== null) throw new RouterV41ContractError(e.where, e.why);
      }
      if ((LIVEAB_CONTROLS as readonly unknown[]).includes(o.control)) {
        const e = liveAbDetailShapeError(o.control as string, o.detail);
        if (e !== null) throw new RouterV41ContractError(e.where, e.why);
      }
      if (o.control === COLDPOINT_SHADOW_CONTROL || o.control === COLDPOINT_SHADOW_INVALID_CONTROL) {
        const e = o.control === COLDPOINT_SHADOW_CONTROL ? coldpointShadowShapeError(o.detail) : coldpointInvalidShapeError(o.detail);
        if (e !== null) throw new RouterV41ContractError(e.where, e.why);
      }
      actionTriple(o.actions, "record.actions");
      break;
    }
    case "turn_start":
    case "turn_stay":
    case "turn_repick":
    case "compaction_shadow":
    case "user_channel":
    case "turn_default": {
      // Additive (router v7 S3): the turn engine's rows (v7-rows.ts), checked fail closed.
      const e = v7RowShapeError(kind, o.v7);
      if (e !== null) throw new RouterV41ContractError(e.where, e.why);
      if (kind !== "turn_default") jevCalls(o.jevCalls, "record.jevCalls");
      actionTriple(o.actions, "record.actions");
      break;
    }
    case "outcome_proxy":
      outcomeProxyFields(o);
      break;
    case "human_feedback":
      humanFeedbackFields(o);
      break;
    case "eligibility": {
      str(o.reason, "record.reason");
      exactActionObject(o.from, "record.from");
      if (o.to !== null) exactActionObject(o.to, "record.to");
      if (o.contextTokens !== null) int(o.contextTokens, "record.contextTokens", 0, 1e9);
      if (o.contextWindow !== null) int(o.contextWindow, "record.contextWindow", 0, 1e9);
      actionTriple(o.actions, "record.actions");
      break;
    }
    case "finish_step": {
      // `pass` (params.v6.switches.v6FinishNudgeOff): a read-off that did not flag, logged as the outcome-proxy denominator; never acts.
      // test_outcome_unknown: params.v6.testSignals general only (a test ran after the last edit without a readable pass).
      const flag = oneOf(o.flag, ["no_test_after_edit", "test_failed_after_edit", "test_outcome_unknown", "pass"] as const, "record.flag");
      if (flag === "pass" && (o.proposal !== null || o.switchApplied !== false || o.continuationSent !== false || o.heldBy !== "finish_nudge_off")) {
        throw new RouterV41ContractError("record.flag", "a pass read-off proposes, applies and sends nothing (heldBy finish_nudge_off)");
      }
      if (o.proposal !== null) exactActionObject(o.proposal, "record.proposal");
      bool(o.switchApplied, "record.switchApplied");
      bool(o.continuationSent, "record.continuationSent");
      if (o.heldBy !== null) str(o.heldBy, "record.heldBy");
      actionTriple(o.actions, "record.actions");
      break;
    }
  }
  return raw as DecisionLogRecord;
}

/**
 * `outcome_proxy` rows (outcome-proxy.ts). Redacted by construction: signal details are scalars (strings ≤ 120 chars,
 * no "/" so no paths), labels/kinds are closed sets, `label` is `unknown` iff `score` is null, the text flag matches the
 * signals and a text-derived row names its cue version; a request-scope row covers exactly its header requestKey.
 */
function outcomeProxyFields(o: Obj): void {
  if (o.version !== OUTCOME_PROXY_VERSION) throw new RouterV41ContractError("record.version", `must be ${OUTCOME_PROXY_VERSION}`);
  const scope = oneOf(o.scope, ["request", "task"] as const, "record.scope");
  str(o.taskKey, "record.taskKey");
  const keys = arr(o.requestKeys, "record.requestKeys");
  if (keys.length === 0) throw new RouterV41ContractError("record.requestKeys", "empty");
  keys.forEach((k, i) => str(k, `record.requestKeys[${i}]`));
  if (scope === "request" && (keys.length !== 1 || keys[0] !== o.requestKey)) throw new RouterV41ContractError("record.requestKeys", "a request-scope row covers exactly its requestKey");
  const label = oneOf(o.label, PROXY_LABELS, "record.label");
  if (o.score !== null) num(o.score, "record.score", 0, 1);
  if ((label === "unknown") !== (o.score === null)) throw new RouterV41ContractError("record.score", "null iff label is unknown");
  num(o.confidence, "record.confidence", 0, 1);
  let text = false;
  arr(o.signals, "record.signals").forEach((x, i) => {
    const w = `record.signals[${i}]`;
    const s = obj(x, w, ["kind", "polarity", "weight", "confidence", "textDerived", "detail"]);
    oneOf(s.kind, PROXY_SIGNAL_KINDS, `${w}.kind`);
    if (s.polarity !== -1 && s.polarity !== 0 && s.polarity !== 1) throw new RouterV41ContractError(`${w}.polarity`, "must be -1|0|1");
    num(s.weight, `${w}.weight`, 0, 100);
    num(s.confidence, `${w}.confidence`, 0, 1);
    text ||= bool(s.textDerived, `${w}.textDerived`);
    for (const [k, v] of Object.entries(plainRecord(s.detail, `${w}.detail`))) {
      if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) continue;
      if (typeof v !== "string" || v.length > 120 || v.includes("/")) throw new RouterV41ContractError(`${w}.detail.${k}`, "scalar only; strings ≤ 120 chars without '/'");
    }
  });
  if (bool(o.textDerived, "record.textDerived") !== text) throw new RouterV41ContractError("record.textDerived", "must equal any(signals.textDerived)");
  if (text ? typeof o.cueVersion !== "string" || o.cueVersion === "" : o.cueVersion !== null) throw new RouterV41ContractError("record.cueVersion", "required iff text-derived");
}

const nullableStr = (v: unknown, w: string, max = 200): string | null => {
  if (v === null) return null;
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw new RouterV41ContractError(w, `null or a string of 1..${max} chars`);
  return v;
};

/**
 * `human_feedback` rows (feedback-command.ts). Closed shape; the text is the only free field (≤ HUMAN_FEEDBACK_MAX_TEXT,
 * textPresent consistent); the row covers exactly its header requestKey; context fields are short scalars / action specs.
 */
function humanFeedbackFields(o: Obj): void {
  if (o.version !== HUMAN_FEEDBACK_VERSION) throw new RouterV41ContractError("record.version", `must be ${HUMAN_FEEDBACK_VERSION}`);
  oneOf(o.targetScope, ["request"] as const, "record.targetScope");
  str(o.sessionId, "record.sessionId");
  str(o.taskKey, "record.taskKey");
  const keys = arr(o.requestKeys, "record.requestKeys");
  if (keys.length !== 1 || keys[0] !== o.requestKey) throw new RouterV41ContractError("record.requestKeys", "a request-scope row covers exactly its requestKey");
  const ids = arr(o.decisionIds, "record.decisionIds");
  if (ids.length > 1000) throw new RouterV41ContractError("record.decisionIds", "at most 1000");
  ids.forEach((x, i) => str(x, `record.decisionIds[${i}]`));
  noDupes(ids, "record.decisionIds");
  const c = obj(o.context, "record.context", ["requestIndex", "taskType", "domain", "startKey", "tier", "startKind", "startAction", "finalAction", "path", "switches", "costUsd", "costSource", "models", "proxyLabel", "keysSource"]);
  int(c.requestIndex, "record.context.requestIndex", 1, 1e6);
  for (const k of ["taskType", "domain", "startKey", "tier", "startKind", "startAction", "finalAction", "proxyLabel"] as const) nullableStr(c[k], `record.context.${k}`);
  const path = arr(c.path, "record.context.path");
  if (path.length > 100) throw new RouterV41ContractError("record.context.path", "at most 100");
  path.forEach((x, i) => str(nullableStr(x, `record.context.path[${i}]`), `record.context.path[${i}]`));
  const sw = arr(c.switches, "record.context.switches");
  if (sw.length > 100) throw new RouterV41ContractError("record.context.switches", "at most 100");
  sw.forEach((x, i) => {
    const w = `record.context.switches[${i}]`;
    const s = obj(x, w, ["kind", "from", "to", "applied", "reason", "recordId"]);
    oneOf(s.kind, ["up", "bounce", "down", "finish", "serving", "eligibility", "user"] as const, `${w}.kind`);
    nullableStr(s.from, `${w}.from`);
    nullableStr(s.to, `${w}.to`);
    bool(s.applied, `${w}.applied`);
    str(nullableStr(s.reason, `${w}.reason`), `${w}.reason`);
    str(s.recordId, `${w}.recordId`);
  });
  if (c.costUsd !== null) num(c.costUsd, "record.context.costUsd", 0, 1e6);
  str(nullableStr(c.costSource, "record.context.costSource"), "record.context.costSource");
  const models = arr(c.models, "record.context.models");
  if (models.length > 50) throw new RouterV41ContractError("record.context.models", "at most 50");
  models.forEach((x, i) => str(nullableStr(x, `record.context.models[${i}]`), `record.context.models[${i}]`));
  oneOf(c.keysSource, HUMAN_FEEDBACK_KEY_SOURCES, "record.context.keysSource");
  const present = bool(o.textPresent, "record.textPresent");
  if (o.text === null ? present : typeof o.text !== "string" || o.text.trim() === "" || o.text.length > HUMAN_FEEDBACK_MAX_TEXT || !present) {
    throw new RouterV41ContractError("record.text", `a non-empty string of at most ${HUMAN_FEEDBACK_MAX_TEXT} chars iff textPresent`);
  }
}

/** Exhaustiveness helper for builders switching over closed sets. */
export function assertNever(x: never, where: string): never {
  throw new RouterV41ContractError(where, `unhandled variant ${JSON.stringify(x)}`);
}

