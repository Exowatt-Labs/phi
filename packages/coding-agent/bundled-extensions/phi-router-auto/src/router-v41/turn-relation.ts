/**
 * Router v6 turn relation at a later user message (spec §v6.5.1 decision point "new user message" (b), §v6.10.2; Jev Q1
 * and Q2 from docs/research/2026-10-09-jev-new-questions-screen.md). Q1 (new_task / follow_up / correction, 3 option
 * rotations averaged, asked ALONE in its own request) decides whether the start decision re-runs: P(new_task) > the
 * fitted threshold (0.57; WildChat fire 0.19) → new task, else stay. Q2 (user_correction noul, own request) > 0.17 or
 * a Q1 `correction` reading is an outcome proxy only (logged; §v6.9 #4) and never moves the action.
 *
 * Jev egress for real sessions stays locked (SPEC §5; §v6.10.7): the caller's state builder refuses, and the
 * deterministic `turnCuesExplicit` fallback decides (explicit new-task / dissatisfaction cues only; the lexical
 * `turnCues` rule misread "Do not run tests" as a correction and a short identifier follow-up as a new task in
 * V6-FULL-SMOKE-V1). Pure apart from the injected Jev client and clock.
 */
import type { JevAnswer, JevClient, JevQuestionSet } from "../layers/jev/client.ts";
import type { PublicBenchmarkState } from "../layers/jev/public-state.ts";
import { jevCallLog } from "./decision-log.ts";
import { askWithDeadline } from "./gate-jev.ts";
import { newQuestionSet, nqNoul, turnCuesExplicit, turnRelationOf, type TurnCues, type TurnRelation } from "./new-question-facts.ts";
import { RouterV41ContractError } from "./parse.ts";
import type { JevCallLog } from "./types.ts";

export const TURN_RELATION_REVISION = "turn-relation/v1" as const;
export const TURN_RELATION_KEYS = ["revision", "questionFile", "questionFileDigest", "newTaskThreshold", "correctionThreshold", "deadlineMs"] as const;

export interface TurnRelationParams {
  readonly revision: typeof TURN_RELATION_REVISION;
  /** Repo-relative path of the frozen question file (eval/jev/new-questions/questions-nq-v1.json). */
  readonly questionFile: string;
  readonly questionFileDigest: string;
  /** Q1: P(new_task) strictly above this → new task (fitted on WildChat dev: 0.57, fire 0.19). */
  readonly newTaskThreshold: number;
  /** Q2: P(user_correction) strictly above this → correction proxy (fitted: 0.17, fire 0.18). */
  readonly correctionThreshold: number;
  readonly deadlineMs: number;
}

const fail = (w: string, m: string): never => { throw new RouterV41ContractError(w, m); };

export function parseTurnRelationParams(raw: unknown, where = "params.v6.turnRelation"): TurnRelationParams {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) fail(where, "must be an object");
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(TURN_RELATION_KEYS as readonly string[]).includes(k)) fail(`${where}.${k}`, "unknown key");
  for (const k of TURN_RELATION_KEYS) if (!Object.hasOwn(o, k)) fail(`${where}.${k}`, "missing");
  if (o.revision !== TURN_RELATION_REVISION) fail(`${where}.revision`, `must be ${TURN_RELATION_REVISION}`);
  const str = (k: string): string => (typeof o[k] === "string" && o[k] !== "" ? o[k] as string : fail(`${where}.${k}`, "must be a non-empty string"));
  const prob = (k: string): number => (typeof o[k] === "number" && (o[k] as number) >= 0 && (o[k] as number) <= 1 ? o[k] as number : fail(`${where}.${k}`, "must be a number in [0, 1]"));
  const digest = str("questionFileDigest");
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) fail(`${where}.questionFileDigest`, "must be sha256:<64 hex>");
  const deadlineMs = typeof o.deadlineMs === "number" && Number.isInteger(o.deadlineMs) && o.deadlineMs >= 100 && o.deadlineMs <= 60_000 ? o.deadlineMs : fail(`${where}.deadlineMs`, "must be an integer in [100, 60000]");
  return Object.freeze({ revision: TURN_RELATION_REVISION, questionFile: str("questionFile"), questionFileDigest: digest, newTaskThreshold: prob("newTaskThreshold"),
    correctionThreshold: prob("correctionThreshold"), deadlineMs });
}

export const turnRelationParamsJson = (p: TurnRelationParams): Record<string, unknown> => ({ ...p });

export interface TurnRelationInput {
  readonly params: TurnRelationParams;
  /** Parsed question file (digest checked against params.questionFileDigest; mismatch → Jev not asked). */
  readonly questionFile: unknown;
  readonly q1: boolean;
  readonly q2: boolean;
  readonly jev: JevClient | null;
  readonly pinnedModel: string;
  readonly now: () => number;
  readonly previous: { readonly user: string; readonly assistant: string };
  readonly message: string;
  /** Egress-guarded state builder; a real session's builder refuses (SPEC §5) → deterministic cues. */
  readonly state: () => PublicBenchmarkState;
}

export interface TurnRelationDecision {
  readonly revision: typeof TURN_RELATION_REVISION;
  /** Final relation used by the router. */
  readonly relation: TurnRelation;
  /** Re-run the start decision (new task). */
  readonly newTask: boolean;
  /** Correction proxy fired (Q1 `correction` reading or Q2 above threshold; cues when Jev unavailable). Log only. */
  readonly correction: boolean;
  /** Which reader decided the relation. */
  readonly via: "jev_q1" | "turn_cues";
  readonly q1: { readonly status: "asked" | "off" | "unavailable" | "refused"; readonly probabilities: Readonly<Record<TurnRelation, number>> | null; readonly reason: string | null };
  readonly q2: { readonly status: "asked" | "off" | "unavailable" | "refused"; readonly userCorrection: number | null; readonly reason: string | null };
  readonly cues: TurnCues;
  readonly thresholds: { readonly newTask: number; readonly correction: number };
  readonly jevCalls: readonly JevCallLog[];
}

type Ask = { readonly answers: Readonly<Record<string, JevAnswer>> | null; readonly status: "asked" | "unavailable" | "refused"; readonly reason: string | null };

async function askOne(input: TurnRelationInput, state: PublicBenchmarkState, qs: JevQuestionSet, calls: JevCallLog[]): Promise<Ask> {
  const r = await askWithDeadline(input.jev!, state, qs, input.params.deadlineMs, input.now);
  if (r.kind === "egress_refused") { calls.push(jevCallLog("turn_relation", input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: r.latencyMs })); return { answers: null, status: "refused", reason: "egress refused" }; }
  if (r.kind === "deadline") { calls.push(jevCallLog("turn_relation", input.pinnedModel, { ok: false, failure: "deadline", latencyMs: r.latencyMs })); return { answers: null, status: "unavailable", reason: "deadline" }; }
  if (r.kind === "threw") return { answers: null, status: "unavailable", reason: `client threw ${r.name}` };
  const log = jevCallLog("turn_relation", input.pinnedModel, r.result);
  calls.push(log);
  if (!r.result.ok || log.outcome !== "ok") return { answers: null, status: "unavailable", reason: `jev ${log.outcome}` };
  return { answers: r.result.answers as Readonly<Record<string, JevAnswer>>, status: "asked", reason: null };
}

/** Q1 alone, then Q2 alone (each its own request; merged-vs-alone flips at the fitted thresholds were not cleared). */
export async function decideTurnRelation(input: TurnRelationInput): Promise<TurnRelationDecision> {
  const cues = turnCuesExplicit(input.previous.user, input.previous.assistant, input.message);
  const calls: JevCallLog[] = [];
  let q1: TurnRelationDecision["q1"] = { status: input.q1 ? "unavailable" : "off", probabilities: null, reason: input.q1 ? null : "jevTurnRelation off" };
  let q2: TurnRelationDecision["q2"] = { status: input.q2 ? "unavailable" : "off", userCorrection: null, reason: input.q2 ? null : "jevUserCorrection off" };
  if ((input.q1 || input.q2) && input.jev !== null) {
    let state: PublicBenchmarkState | null = null;
    let sets: { q1: JevQuestionSet | null; q2: JevQuestionSet | null } = { q1: null, q2: null };
    try {
      sets = { q1: input.q1 ? newQuestionSet(input.questionFile, input.params.questionFileDigest, ["Q1"]) : null,
        q2: input.q2 ? newQuestionSet(input.questionFile, input.params.questionFileDigest, ["Q2"], {}) : null };
    } catch (error) {
      const why = `question file: ${(error as Error).message}`.slice(0, 200);
      if (input.q1) q1 = { ...q1, reason: why };
      if (input.q2) q2 = { ...q2, reason: why };
    }
    if (sets.q1 !== null || sets.q2 !== null) {
      try { state = input.state(); } catch (error) {
        calls.push(jevCallLog("turn_relation", input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: 0 }));
        const why = `egress refused: ${(error as Error).message}`.slice(0, 200);
        if (input.q1) q1 = { status: "refused", probabilities: null, reason: why };
        if (input.q2) q2 = { status: "refused", userCorrection: null, reason: why };
      }
    }
    if (state !== null && sets.q1 !== null) {
      const a = await askOne(input, state, sets.q1, calls);
      const rel = a.answers === null ? null : turnRelationOf(a.answers);
      q1 = rel === null ? { status: a.status === "asked" ? "unavailable" : a.status, probabilities: null, reason: a.reason ?? "answers unusable" } : { status: "asked", probabilities: rel.probabilities, reason: null };
    }
    if (state !== null && sets.q2 !== null) {
      // The `_b` wording is not in the primary set; nqNoul averages it only when present.
      const a = await askOne(input, state, sets.q2, calls);
      const p = a.answers === null ? null : nqNoul(a.answers, "NQ_user_correction");
      q2 = p === null ? { status: a.status === "asked" ? "unavailable" : a.status, userCorrection: null, reason: a.reason ?? "answers unusable" } : { status: "asked", userCorrection: p, reason: null };
    }
  } else if (input.q1 || input.q2) {
    if (input.q1) q1 = { ...q1, reason: "no Jev client" };
    if (input.q2) q2 = { ...q2, reason: "no Jev client" };
  }
  const t = { newTask: input.params.newTaskThreshold, correction: input.params.correctionThreshold };
  const p = q1.probabilities;
  const newTask = p !== null ? p.new_task > t.newTask : cues.newTask;
  const q1Correction = p !== null && !newTask && p.correction >= p.follow_up && p.correction >= p.new_task;
  const correction = !newTask && (q1Correction || (q2.userCorrection !== null && q2.userCorrection > t.correction) || (p === null && q2.userCorrection === null && cues.correction));
  const relation: TurnRelation = newTask ? "new_task" : correction ? "correction" : "follow_up";
  return Object.freeze({ revision: TURN_RELATION_REVISION, relation, newTask, correction, via: p !== null ? "jev_q1" as const : "turn_cues" as const, q1, q2, cues, thresholds: t,
    jevCalls: Object.freeze(calls) });
}
