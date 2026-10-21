/**
 * Gate Jev re-ask (switch `gateJevReask`, params.gateReask): the E3 L2 cascade (scripts/jev-checker-e3.ts
 * `averagedScore`, eval/jev/checker/questions-l2-v1.json) as a gate option. A Jev check whose first concern lies within
 * `margin` of its threshold is ambiguous; one follow-up request with the frozen variant questions (plain rephrasings,
 * same state) is sent, and each ambiguous check's concern becomes the mean of its first concern and its variants'
 * concerns. Bounded to one re-ask per gate decision; checks without variants keep their first answer. Any unusable
 * follow-up (deadline, failure, model mismatch, malformed) leaves the ambiguous checks unanswered, which fails closed
 * to the gate's timeout flag when nothing else fired.
 */

import type { Digest } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { questionSetDigest, type JevAnswer, type JevQuestion, type JevQuestionSet } from "../layers/jev/client.ts";
import { concernOf } from "./gate-jev.ts";
import { RouterV41ContractError } from "./parse.ts";
import { GATE_CHECKS, JEV_GATE_CHECK_IDS, type GateCheckId, type JevGateCheckId, type RouterV41Params } from "./types.ts";

export interface ReaskVariant {
  readonly id: string;
  readonly concernOn: "true" | "false";
}

/** The frozen follow-up question set and, per check, the variant questions that average into it. */
export interface ReaskSelection {
  readonly questions: JevQuestionSet;
  readonly variants: Readonly<Partial<Record<GateCheckId, readonly ReaskVariant[]>>>;
}

/** sha256 over canonical JSON (keys sorted, `digest` dropped) of eval/jev/checker/questions-l2-v1.json. */
export const GATE_REASK_L2_FILE_DIGEST = "sha256:55310b42c4e7eaa29d1bb515b2e07160308c058fb0cd941582e0966446ddfbcc" as const;

export function questionFileDigest(v: unknown): Digest {
  const strip = (x: unknown): unknown => Array.isArray(x) ? x.map(strip)
    : x !== null && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== "digest").map(([k, y]) => [k, strip(y)])) : x;
  return digestOf(strip(v));
}

/** Ambiguous: |concern − threshold| ≤ margin. */
export function isAmbiguous(concern: number, threshold: number, margin: number): boolean {
  return Math.abs(concern - threshold) <= margin;
}

/** Mean of the first concern and every variant concern; null when any variant answer is unusable. */
export function averagedConcern(first: number, variants: readonly ReaskVariant[], answers: Readonly<Record<string, JevAnswer>>): number | null {
  const vals = [first];
  for (const v of variants) {
    const c = concernOf(v.concernOn, answers[v.id]);
    if (c === null || !Number.isFinite(c)) return null;
    vals.push(c);
  }
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

interface L2FileQuestion { readonly id: string; readonly of: string; readonly appliesTo: readonly string[]; readonly concernOn: string; readonly jev: JevQuestion }

/** τ² follow-up selection for a set of τ² Jev checks from the pinned questions-l2-v1.json (no params digest check). */
export function gateReaskQuestionsFor(checks: readonly JevGateCheckId[], l2File: unknown): ReaskSelection {
  if (questionFileDigest(l2File) !== GATE_REASK_L2_FILE_DIGEST) throw new RouterV41ContractError("l2File", "not the pinned questions-l2-v1.json");
  const all = (l2File as { questions: L2FileQuestion[] }).questions;
  const out: Record<string, JevQuestion> = {};
  const variants: Partial<Record<GateCheckId, ReaskVariant[]>> = {};
  for (const c of JEV_GATE_CHECK_IDS.filter((x) => checks.includes(x))) {
    for (const q of all.filter((x) => x.of === GATE_CHECKS[c].jevQuestionId && x.appliesTo.includes("write_call") && x.jev.type === "noul")) {
      if (q.concernOn !== "true" && q.concernOn !== "false") throw new RouterV41ContractError(`l2File.${q.id}`, "concernOn must be true|false");
      out[q.id] = q.jev;
      (variants[c] ??= []).push({ id: q.id, concernOn: q.concernOn });
    }
  }
  if (Object.keys(out).length === 0) throw new RouterV41ContractError("gateReask", "no enabled τ² Jev check has follow-up variants");
  return Object.freeze({ questions: Object.freeze(out), variants: Object.freeze(variants) });
}

/** questionSetDigest of the follow-up set for the v4.1 gate batch {E1, W1, W2} (= W1_r1, W1_r2, W2_r1, W2_r2); arms pin this. */
export const V41_GATE_REASK_QUESTION_SET_DIGEST = "sha256:4d0f7790af6e4af141b2acd99fdab1b7ef80f58e9c5fa9ba7fb74fa33ded844f" as const;

/**
 * τ² follow-up set: for each enabled τ² Jev check (params.gate.checks), every questions-l2-v1 noul variant whose `of` is
 * the check's question and which applies to write_call (W1, W2 have two each; E1 has none and is never re-asked).
 * Its digest must equal params.gateReask.questionSetDigest.
 */
export function selectGateReaskQuestions(params: RouterV41Params, l2File: unknown): ReaskSelection {
  if (params.gateReask === undefined || params.gateReask.questionSetDigest === null) throw new RouterV41ContractError("gateReask.questionSetDigest", "no τ² re-ask set is pinned");
  const sel = gateReaskQuestionsFor(JEV_GATE_CHECK_IDS.filter((x) => params.gate.checks.includes(x)), l2File);
  const d = questionSetDigest(sel.questions);
  if (d !== params.gateReask.questionSetDigest) throw new RouterV41ContractError("gateReask.questionSetDigest", `params pin ${params.gateReask.questionSetDigest}, selected follow-up digest ${d}`);
  return sel;
}
