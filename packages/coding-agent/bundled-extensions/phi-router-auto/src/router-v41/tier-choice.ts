/**
 * Router v7 Jev questions for a decision point (docs/spec/router-v7.md §v7.4 rule 3, §v7.5 Q-TIER, §v7.5.1 rule 2):
 * single-question request sets (Q-TIER rotations, Q-REL rotations, facets), reply validation, rotation averaging, the
 * argmax, and `askWave` — every request of a decision point sent concurrently under ONE deadline, at most `maxInFlight`
 * at a time (the rest queue inside the same deadline). One question per request is enforced before anything is sent.
 */

import type { JevAnswer, JevClient, JevQuestion, JevQuestionSet, JevStateValue, PublicBenchmarkState } from "../layers/jev/client.ts";
import { JevEgressRefused } from "../layers/jev/client.ts";
import { jevCallLog } from "./decision-log.ts";
import { questionFileDigest } from "./trajectory-trigger.ts";
import type { JevCallLog, JevCallPurpose } from "./types.ts";
import { RouterV7ContractError, V7_TIERS, type V7Tier } from "./v7-types.ts";

/** One request's worth: exactly one question (an option rotation or a facet). */
export interface SingleQuestion {
  readonly id: string;
  readonly set: JevQuestionSet;
  /** Choice options in presentation order (null for a noul question). */
  readonly options: readonly string[] | null;
}

interface FileEntry { readonly id: string; readonly group: string; readonly jev: JevQuestion }

function entries(file: unknown, pin: string, where: string): readonly FileEntry[] {
  const d = questionFileDigest(file);
  if (d !== pin) throw new RouterV7ContractError(`${where} digest`, `file ${d} != params pin ${pin}`);
  const qs = (file as { questions?: unknown }).questions;
  if (!Array.isArray(qs)) throw new RouterV7ContractError(where, "no questions array");
  return qs as FileEntry[];
}
const single = (e: FileEntry): SingleQuestion => Object.freeze({
  id: e.id, set: Object.freeze({ [e.id]: e.jev }), options: e.jev.type === "choice" ? Object.freeze(Object.keys(e.jev.criteria)) : null,
});

/** Q-TIER: the option rotations TIER_r<k> of the digest-pinned tier question file (§v7.5). */
export function tierQuestions(file: unknown, pin: string): readonly SingleQuestion[] {
  const qs = entries(file, pin, "tier question file").filter((e) => e.group === "Q-TIER" && e.jev?.type === "choice");
  if (qs.length === 0) throw new RouterV7ContractError("tier question file", "no Q-TIER choice questions");
  for (const q of qs) if ([...Object.keys((q.jev as { criteria: object }).criteria)].sort().join() !== [...V7_TIERS].sort().join()) throw new RouterV7ContractError("tier question file", `${q.id}: options must be ${V7_TIERS.join(", ")}`);
  return Object.freeze(qs.map(single));
}

/** Q-REL: the primary option rotations of turn-relation/v1 Q1 (questions-nq-v1 NQ_turn_relation_r<k>; `_b` wordings excluded). */
export function relationQuestions(file: unknown, pin: string): readonly SingleQuestion[] {
  const qs = entries(file, pin, "turn-relation question file").filter((e) => e.group === "Q1" && !e.id.endsWith("_b") && e.jev?.type === "choice");
  if (qs.length === 0) throw new RouterV7ContractError("turn-relation question file", "no Q1 choice questions");
  return Object.freeze(qs.map(single));
}

/** A facet's single noul question (facet question file, digest-pinned). */
export function facetQuestion(file: unknown, pin: string, facet: string): SingleQuestion {
  const qs = entries(file, pin, `facet ${facet} question file`).filter((e) => e.group === "facet" && e.jev?.type === "noul");
  if (qs.length !== 1) throw new RouterV7ContractError(`facet ${facet} question file`, "must hold exactly one noul question");
  return single(qs[0]!);
}

const PROB_SUM_TOL = 0.02;
export type ChoiceValidation = { readonly ok: true; readonly probabilities: Readonly<Record<string, number>> } | { readonly ok: false; readonly why: string };

/** A Choice reply is valid only if its options are exactly `options`, each in [0,1], summing to 1 ± 0.02, and `choice` is an argmax. */
export function validateChoiceReply(a: JevAnswer | undefined, options: readonly string[]): ChoiceValidation {
  if (a === undefined) return { ok: false, why: "no answer" };
  if (a.type !== "choice") return { ok: false, why: `answer type ${a.type}, not choice` };
  const keys = Object.keys(a.probabilities).sort();
  if (keys.join() !== [...options].sort().join()) return { ok: false, why: `options ${keys.join(",")} != ${[...options].sort().join(",")}` };
  let sum = 0;
  for (const k of keys) { const p = a.probabilities[k]!; if (!(typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1)) return { ok: false, why: `probability ${k} out of [0,1]` }; sum += p; }
  if (Math.abs(sum - 1) > PROB_SUM_TOL) return { ok: false, why: `probabilities sum to ${sum.toFixed(4)}` };
  const max = Math.max(...keys.map((k) => a.probabilities[k]!));
  if (!(a.choice in a.probabilities) || a.probabilities[a.choice]! < max) return { ok: false, why: `choice ${a.choice} is not the argmax of its probabilities` };
  return { ok: true, probabilities: a.probabilities };
}

/** Average valid rotations. Categorical indicators average to vote shares, NOT probabilities/confidence. */
export function averageRotations(answers: readonly (JevAnswer | undefined)[], options: readonly string[]): { readonly probabilities: Readonly<Record<string, number>> | null; readonly valid: number; readonly invalid: readonly string[]; readonly semantics: "vote_share" | "provider_distribution" | "mixed" | "none" } {
  const kinds = new Set<"vote_share" | "provider_distribution">();
  const ok: Readonly<Record<string, number>>[] = [];
  const invalid: string[] = [];
  answers.forEach((a, i) => {
    const v = validateChoiceReply(a, options);
    if (v.ok) {
      ok.push(v.probabilities);
      kinds.add(a !== undefined && "semantics" in a && a.semantics === "decision_indicator" ? "vote_share" : "provider_distribution");
    } else invalid.push(`rotation ${i}: ${v.why}`);
  });
  const semantics = kinds.size === 0 ? "none" : kinds.size > 1 ? "mixed" : kinds.has("vote_share") ? "vote_share" : "provider_distribution";
  if (ok.length === 0) return { probabilities: null, valid: 0, invalid, semantics };
  const probabilities = Object.freeze(Object.fromEntries(options.map((o) => [o, ok.reduce((s, p) => s + p[o]!, 0) / ok.length])));
  return { probabilities, valid: ok.length, invalid, semantics };
}

/** argmax over the tiers; ties → the cheaper tier. No threshold (§v7.5 decision rule). */
export function argmaxTier(p: Readonly<Record<string, number>>): { readonly tier: V7Tier; readonly runnerUp: V7Tier; readonly margin: number } {
  const order = [...V7_TIERS].sort((a, b) => (p[b] ?? 0) - (p[a] ?? 0) || V7_TIERS.indexOf(a) - V7_TIERS.indexOf(b));
  return { tier: order[0]!, runnerUp: order[1]!, margin: (p[order[0]!] ?? 0) - (p[order[1]!] ?? 0) };
}

// ---------------------------------------------------------------- the wave

export interface WaveRequest {
  readonly key: string;
  readonly purpose: JevCallPurpose;
  readonly question: SingleQuestion;
  readonly state: JevStateValue | PublicBenchmarkState;
}
export type WaveFailure = "deadline" | "not_started" | "error" | "circuit_open" | "egress_refused" | "model_mismatch" | "threw";
export interface WaveOutcome {
  readonly key: string;
  readonly status: "ok" | "unavailable";
  readonly failure: WaveFailure | null;
  readonly answers: Readonly<Record<string, JevAnswer>> | null;
  readonly call: JevCallLog | null;
  /** ms after the wave started that the request was sent (null = never sent). */
  readonly sentAtMs: number | null;
}
export interface WaveOptions { readonly deadlineMs: number; readonly now: () => number; readonly maxInFlight: number; readonly pinnedModel: string }

/**
 * Send every request concurrently (up to maxInFlight at once) under one deadline. Resolves when all have settled or at
 * the deadline: in flight → `deadline`, never sent → `not_started`. Throws only on a request with ≠ 1 question.
 */
export async function askWave(jev: JevClient, requests: readonly WaveRequest[], o: WaveOptions): Promise<readonly WaveOutcome[]> {
  for (const r of requests) if (Object.keys(r.question.set).length !== 1) throw new RouterV7ContractError(`jev wave ${r.key}`, "one question per request (§v7.5.1 rule 2)");
  const t0 = o.now();
  const out: (WaveOutcome | null)[] = requests.map(() => null);
  const sentAt: (number | null)[] = requests.map(() => null);
  let next = 0, settled = 0, expired = false;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const timer = setTimeout(() => { expired = true; finish(); }, o.deadlineMs);
  const settle = (i: number, w: Omit<WaveOutcome, "key" | "sentAtMs">) => {
    if (expired || out[i] !== null) return;
    out[i] = Object.freeze({ key: requests[i]!.key, sentAtMs: sentAt[i]!, ...w });
    settled += 1;
    if (settled === requests.length) finish(); else launch();
  };
  const launch = (): void => {
    while (!expired && next < requests.length && next - settled < Math.max(1, o.maxInFlight)) {
      const i = next++;
      const r = requests[i]!;
      sentAt[i] = o.now() - t0;
      const started = o.now();
      jev.ask(r.state, r.question.set).then((res) => {
        const call = jevCallLog(r.purpose, o.pinnedModel, res);
        if (res.ok && call.outcome === "ok") settle(i, { status: "ok", failure: null, answers: res.answers, call });
        else settle(i, { status: "unavailable", failure: call.outcome === "model_mismatch" ? "model_mismatch" : call.outcome === "circuit_open" ? "circuit_open" : "error", answers: null, call });
      }, (error: unknown) => {
        const refused = error instanceof JevEgressRefused;
        const call = refused ? jevCallLog(r.purpose, o.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: o.now() - started }) : null;
        settle(i, { status: "unavailable", failure: refused ? "egress_refused" : "threw", answers: null, call });
      });
    }
  };
  if (requests.length === 0) finish(); else launch();
  await done;
  clearTimeout(timer);
  expired = true;
  return Object.freeze(requests.map((r, i) => out[i] ?? Object.freeze({
    key: r.key, status: "unavailable" as const, failure: sentAt[i] === null ? "not_started" as const : "deadline" as const, answers: null,
    call: sentAt[i] === null ? null : jevCallLog(r.purpose, o.pinnedModel, { ok: false, failure: "deadline", latencyMs: o.now() - t0 }), sentAtMs: sentAt[i]!,
  })));
}
