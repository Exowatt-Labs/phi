/**
 * Real-use task type → start action (router-v5 `start-policy` for the real-use taxonomy, src/router-v41/task-taxonomy.ts).
 *
 * A DECLARED table (`realUseDeclaredStarts`, e0PrimePassed=false): one exowatt action per task type, chosen from the
 * declared pool ordering eval/catalogue/pool-ranking-v1.json (gateway price card + public benchmarks only; no result of
 * ours) by the rule "cheapest Pareto-frontier rung whose declared quality fits the type's demand". UNMEASURED: no
 * per-type outcome exists yet. The λ hook (`selectByLambda`, params.lambda) replaces a row with
 * argmax(quality − λ·cost) once measured per-type rows exist and params.lambda.status is `measured`.
 *
 * Params are a self-contained section (`RealUseParams`, parseRealUseParams) pinning the taxonomy, the signals revision,
 * the Jev question digests and the table digest; nothing in RouterV41Params changes, so every existing params digest
 * is unchanged. Call site: none yet (extension wiring is a later slice).
 */

import { type Digest, type Evidence, type ExactAction } from "../contracts/core.ts";
import { isDigest } from "../contracts/digest.ts";
import { formatActionSpec } from "../catalogue/selectable.ts";
import { defaultTableDigest, RouterV41ContractError } from "./parse.ts";
import { TASK_SIGNALS_REVISION, TASK_TYPE_L1_DIGEST, TASK_TYPE_L2_DIGEST, type TaskTypeDecision } from "./task-recognition.ts";
import { TASK_TAXONOMY_ID, TASK_TYPES, taskTypeForLabel, type TaskType } from "./task-taxonomy.ts";
import type { DefaultTable, StartResolution } from "./types.ts";

const ex = (modelId: string, effort: ExactAction["effort"]): ExactAction => Object.freeze({ providerId: "exowatt", modelId, effort });

/** Human-declared pool (2026-10-09): exowatt only; OpenAI-family aliases low..xhigh, Anthropic-family low..high. */
export const REAL_USE_POOL: readonly ExactAction[] = Object.freeze([
  ...["astra", "sol", "terra", "luna"].flatMap((m) => (["low", "medium", "high", "xhigh"] as const).map((e) => ex(m, e))),
  ...["opus", "fable", "sonnet"].flatMap((m) => (["low", "medium", "high"] as const).map((e) => ex(m, e))),
]);

const RANKING_REF = "eval/catalogue/pool-ranking-v1.json (declared FrontierCode-equivalent quality / gateway $ per task; Pareto frontier)";

/** Declared start per type: [action, demand tier, rationale]. */
const DECLARED: Readonly<Record<TaskType, readonly [ExactAction, string]>> = Object.freeze({
  trivial_edit: [ex("terra", "high"), "cheap: fully specified local edit; terra@high = cheapest frontier rung with tool use (Q 37.3, ~$0.09/task)"],
  qa_howto: [ex("terra", "high"), "cheap: project-agnostic question, no repository exploration (Q 37.3, ~$0.09)"],
  docs_writing: [ex("sol", "low"), "low-mid: prose over code that must be read correctly; sol@low is the frontier jump (+12 Q over terra@high at ~2x)"],
  ops_shell: [ex("sol", "low"), "low-mid: command composition / config; errors are visible and the ladder can escalate (Q 49.2, ~$0.19)"],
  data_script: [ex("sol", "low"), "low-mid: self-contained scripts and queries (Q 49.2, ~$0.19)"],
  test: [ex("sol", "medium"), "mid: must understand the code under test (Q 52.8, ~$0.46; pool-ranking SWE start)"],
  review_explain: [ex("sol", "medium"), "mid: read-only comprehension and review; correctness of findings matters (Q 52.8)"],
  feature: [ex("sol", "medium"), "mid: multi-file implementation; pool-ranking recommended SWE start (within ~2 Q of opus@medium at ~0.3x)"],
  refactor: [ex("sol", "medium"), "mid: behaviour-preserving multi-file change (Q 52.8)"],
  bug_fix: [ex("opus", "medium"), "strong: diagnosis-heavy; opus@medium is the top declared rung (Q 54.6, ~$1.50) and the best fixed action on our 90-task SWE Verified run (SWE-V5-FULL-V1: 85/90)"],
  plan_research: [ex("opus", "medium"), "strong: design / trade-off reasoning with short output, so the strong rung costs little in absolute terms"],
});

/** Declared real-use starts v1 (unmeasured). Global default = sol@medium (pool-ranking recommended start). */
export function realUseDeclaredStarts(): DefaultTable {
  const body = {
    schema: "phi-router.v41.default-table.v1" as const,
    tableId: "real-use-declared-starts-v1",
    globalDefault: Object.freeze({
      action: ex("sol", "medium"),
      provenance: Object.freeze({ method: "global-default-fallback", evidenceRef: `${RANKING_REF}: recommendedSweLadder.start sol@medium; used when no task type is resolved` }),
    }),
    e0PrimePassed: false,
    entries: Object.freeze(TASK_TYPES.map((type) => Object.freeze({
      type, action: DECLARED[type][0],
      provenance: Object.freeze({ method: "declared-start-unmeasured", evidenceRef: `${RANKING_REF}; ${DECLARED[type][1]}` }),
    }))),
  };
  return Object.freeze({ ...body, digest: defaultTableDigest(body) });
}

// ---------------------------------------------------------------- params section

export const REAL_USE_PARAMS_SCHEMA = "phi-router.v41.real-use-start.v1" as const;

export interface RealUseParams {
  readonly schema: typeof REAL_USE_PARAMS_SCHEMA;
  readonly taxonomyId: typeof TASK_TAXONOMY_ID;
  readonly table: { readonly path: string; readonly digest: Digest };
  readonly recognition: {
    readonly signalsRevision: typeof TASK_SIGNALS_REVISION;
    readonly l1QuestionSetDigest: Digest;
    readonly l2QuestionSetDigest: Digest;
    readonly minTopProbability: number;
    readonly l2MinProbability: number;
    /** Jev on ambiguous turns. Real sessions: the egress builder refuses regardless (SPEC §5), so this only matters for public content. */
    readonly jevEnabled: boolean;
  };
  /** λ hook. `unmeasured` → value null and the declared rows are used. `measured` → value ≥ 0 and a measurements ref. */
  readonly lambda: { readonly value: number | null; readonly status: "unmeasured" | "measured"; readonly measurementsRef: string | null };
}

const fail = (where: string, why: string): never => { throw new RouterV41ContractError(where, why); };
function obj(v: unknown, where: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(where, "must be an object");
  const o = v as Record<string, unknown>;
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(where, `missing ${k}`);
  for (const k of Object.keys(o)) if (!keys.includes(k)) fail(where, `unknown key ${JSON.stringify(k)}`);
  return o;
}
const unit = (v: unknown, where: string): number => (typeof v === "number" && v >= 0 && v <= 1 ? v : fail(where, "must be a number in [0,1]"));
const dig = (v: unknown, where: string): Digest => (isDigest(v) ? v : fail(where, "must be a sha256 digest"));

/** Fail closed: pins must match this build's taxonomy, signals revision, question sets and declared table. */
export function parseRealUseParams(raw: unknown, table: DefaultTable = realUseDeclaredStarts()): RealUseParams {
  const o = obj(raw, "realUse", ["schema", "taxonomyId", "table", "recognition", "lambda"]);
  if (o.schema !== REAL_USE_PARAMS_SCHEMA) fail("realUse.schema", `must be ${REAL_USE_PARAMS_SCHEMA}`);
  if (o.taxonomyId !== TASK_TAXONOMY_ID) fail("realUse.taxonomyId", `must be ${TASK_TAXONOMY_ID}`);
  const t = obj(o.table, "realUse.table", ["path", "digest"]);
  if (typeof t.path !== "string" || t.path === "") fail("realUse.table.path", "must be a path");
  if (dig(t.digest, "realUse.table.digest") !== table.digest) fail("realUse.table.digest", `!= installed table digest ${table.digest}`);
  const r = obj(o.recognition, "realUse.recognition", ["signalsRevision", "l1QuestionSetDigest", "l2QuestionSetDigest", "minTopProbability", "l2MinProbability", "jevEnabled"]);
  if (r.signalsRevision !== TASK_SIGNALS_REVISION) fail("realUse.recognition.signalsRevision", `must be ${TASK_SIGNALS_REVISION}`);
  if (dig(r.l1QuestionSetDigest, "realUse.recognition.l1QuestionSetDigest") !== TASK_TYPE_L1_DIGEST) fail("realUse.recognition.l1QuestionSetDigest", "!= pinned L1 question set");
  if (dig(r.l2QuestionSetDigest, "realUse.recognition.l2QuestionSetDigest") !== TASK_TYPE_L2_DIGEST) fail("realUse.recognition.l2QuestionSetDigest", "!= pinned L2 template");
  if (typeof r.jevEnabled !== "boolean") fail("realUse.recognition.jevEnabled", "must be a boolean");
  const l = obj(o.lambda, "realUse.lambda", ["value", "status", "measurementsRef"]);
  if (l.status === "unmeasured") {
    if (l.value !== null || l.measurementsRef !== null) fail("realUse.lambda", "unmeasured → value and measurementsRef must be null");
  } else if (l.status === "measured") {
    if (typeof l.value !== "number" || !(l.value >= 0) || !Number.isFinite(l.value)) fail("realUse.lambda.value", "measured → a finite number ≥ 0");
    if (typeof l.measurementsRef !== "string" || l.measurementsRef === "") fail("realUse.lambda.measurementsRef", "measured → required");
  } else fail("realUse.lambda.status", "must be unmeasured or measured");
  return Object.freeze({
    schema: REAL_USE_PARAMS_SCHEMA, taxonomyId: TASK_TAXONOMY_ID,
    table: Object.freeze({ path: t.path as string, digest: t.digest as Digest }),
    recognition: Object.freeze({
      signalsRevision: TASK_SIGNALS_REVISION, l1QuestionSetDigest: TASK_TYPE_L1_DIGEST, l2QuestionSetDigest: TASK_TYPE_L2_DIGEST,
      minTopProbability: unit(r.minTopProbability, "realUse.recognition.minTopProbability"),
      l2MinProbability: unit(r.l2MinProbability, "realUse.recognition.l2MinProbability"), jevEnabled: r.jevEnabled as boolean,
    }),
    lambda: Object.freeze({ value: l.value as number | null, status: l.status as "unmeasured" | "measured", measurementsRef: l.measurementsRef as string | null }),
  });
}

/** Default section (declared thresholds, not fitted: L1 0.5, L2 0.6; λ unmeasured). */
export function realUseParamsJson(table: DefaultTable = realUseDeclaredStarts()) {
  return {
    schema: REAL_USE_PARAMS_SCHEMA, taxonomyId: TASK_TAXONOMY_ID,
    table: { path: "eval/router-v41/real-use-starts-v1.json", digest: table.digest },
    recognition: { signalsRevision: TASK_SIGNALS_REVISION, l1QuestionSetDigest: TASK_TYPE_L1_DIGEST, l2QuestionSetDigest: TASK_TYPE_L2_DIGEST, minTopProbability: 0.5, l2MinProbability: 0.6, jevEnabled: false },
    lambda: { value: null as number | null, status: "unmeasured" as "unmeasured" | "measured", measurementsRef: null as string | null },
  };
}

// ---------------------------------------------------------------- λ hook + resolution

export interface MeasuredActionRow {
  readonly action: ExactAction;
  /** Per-type task success rate (or other declared quality scale) for this action. */
  readonly quality: Evidence<number>;
  /** All-role USD per task at gateway prices. */
  readonly costUsd: Evidence<number>;
}

/** argmax(quality − λ·cost); ties → cheaper, then action spec. Null when empty or any value is unknown (no imputation). */
export function selectByLambda(rows: readonly MeasuredActionRow[], lambda: number): MeasuredActionRow | null {
  if (rows.length === 0 || rows.some((r) => r.quality.state !== "known" || r.costUsd.state !== "known")) return null;
  const v = (r: MeasuredActionRow) => (r.quality as { value: number }).value - lambda * (r.costUsd as { value: number }).value;
  const c = (r: MeasuredActionRow) => (r.costUsd as { value: number }).value;
  return [...rows].sort((a, b) => v(b) - v(a) || c(a) - c(b) || formatActionSpec(a.action).localeCompare(formatActionSpec(b.action)))[0]!;
}

/**
 * Pure. Type: an explicit runner label that maps into the taxonomy (benchmarks) wins, else the recognized type, else
 * none. Then: λ measured and fully known rows for the type → `table` (argmax); else the declared row; else the
 * global default.
 */
export function resolveTaskStart(
  input: { readonly decision: TaskTypeDecision; readonly givenLabel: Evidence<string>; readonly measured?: Readonly<Partial<Record<TaskType, readonly MeasuredActionRow[]>>> },
  table: DefaultTable,
  params: RealUseParams,
): Extract<StartResolution, { kind: "new_request" }> {
  if (table.digest !== params.table.digest) throw new RouterV41ContractError("realUse.table.digest", "table does not match params");
  const aliased = input.givenLabel.state === "known" ? taskTypeForLabel(input.givenLabel.value) : null;
  const type: TaskType | null = aliased ?? input.decision.type;
  const typeSource = aliased !== null ? "given_label" as const : type !== null ? "recognition" as const : "none" as const;
  if (type === null) {
    const reason = input.decision.via === "global_default" && input.decision.l1.state === "known" ? "recognition_below_threshold" as const : "type_unknown" as const;
    return Object.freeze({ kind: "new_request", action: table.globalDefault.action, via: "global_default", reason, typeUsed: null, typeSource });
  }
  if (params.lambda.status === "measured" && params.lambda.value !== null) {
    const pick = selectByLambda(input.measured?.[type] ?? [], params.lambda.value);
    if (pick !== null) return Object.freeze({ kind: "new_request", action: pick.action, via: "table", reason: null, typeUsed: type, typeSource });
  }
  const row = table.entries.find((e) => e.type === type);
  if (row === undefined) return Object.freeze({ kind: "new_request", action: table.globalDefault.action, via: "global_default", reason: "type_not_in_table", typeUsed: null, typeSource });
  return Object.freeze({ kind: "new_request", action: row.action, via: "declared_start", reason: "e0prime_not_passed", typeUsed: type, typeSource });
}
