/**
 * Jev request-start route proposer, v1: a frozen question set + a declared demand → tier → exact-action table.
 *
 * Question wording is adapted from pi-jev-model-router (MIT, Copyright (c) 2026 Shah Rukh,
 * https://github.com/da-vinci-noob/pi-jev-model-router @ b5be75fe45c4620d29051255ca45ca2d5ece2850,
 * extensions/pi-jev-model-router/jev.ts `buildQuestions` and config.ts `TASK_KINDS`; router.ts `decide` demand
 * formula). Changes: references to `conversation_excerpt`/`environment` removed because our request-start state
 * carries only `request` (and `setting` for tau2). No runtime from that project is imported.
 *
 * This is a proposal mechanism only. Jev scores are not task-success probabilities (SPEC §15); the mapping's
 * parameters are tuned on the dev split only and frozen (digest) before any held-out scoring.
 */
import { digestOf } from "../../contracts/digest.ts";
import type { Digest } from "../../contracts/core.ts";
import type { JevAnswer, JevQuestionSet } from "./client.ts";
import { questionSetDigest } from "./client.ts";

export const JEV_ROUTE_QUESTIONS_V1 = {
  task_kind: {
    type: "choice",
    instructions:
      "Which single kind of work does `request` ask for? Judge the work the user wants done, not the topic they mention. Pick the closest kind even when the request is ambiguous.",
    criteria: {
      plan: "Deciding what to build, sequencing work, or designing an approach before editing",
      implement: "Writing or changing code, scripts, or configuration to produce a concrete result",
      write: "Producing prose, documentation, comments, or other non-code content from scratch",
      debug: "Diagnosing a failure, error, or unexpected behavior and finding its root cause",
      refactor: "Restructuring existing code without changing intended behavior",
      review: "Auditing code, a diff, a document, or a plan for problems and risks",
      research: "Searching, reading, and synthesizing external information or unfamiliar APIs",
      explain: "Answering a question or explaining how something works",
      operate: "Running commands, tooling, git, deploys, or environment setup",
      chat: "Small talk, acknowledgements, or a request with no real work attached",
    },
  },
  complexity: {
    type: "score",
    instructions: "How hard is `request` to do well, judged only on the work itself? Ignore how much any model costs.",
    criteria: [
      "Trivial: one obvious step, no design decisions, answer is known or mechanical",
      "Moderate: a few dependent steps using familiar patterns, little ambiguity",
      "Complex: multiple files or interacting constraints, real tradeoffs to weigh",
      "Architectural: cross-cutting design, high stakes, long horizon, easy to get subtly wrong",
    ],
  },
  capability_deserved: {
    type: "score",
    instructions:
      "Setting price aside entirely, how much model capability does `request` deserve to get a good outcome? Judge by stakes, difficulty, and how much a stronger model would measurably improve the result.",
    criteria: [
      "Minimal: any fast small model answers this just as well",
      "Standard: a competent mid-tier model is enough",
      "High: a strong frontier model materially improves the outcome",
      "Maximum: correctness matters more than cost; use the best available",
    ],
  },
  needs_deep_reasoning: {
    type: "noul",
    instructions:
      "Does answering `request` well require extended multi-step reasoning (algorithm design, subtle debugging, proof, careful long-horizon planning) rather than recall, lookup, or a short direct edit?",
    criteria: {
      true: "The work hinges on reasoning through non-obvious steps or edge cases",
      false: "The work is recall, lookup, formatting, or a short direct change",
    },
  },
} as const satisfies JevQuestionSet;

export const JEV_FRONTIER_ACTION = "exowatt/fable@high";

/**
 * Declared tier → candidate actions. The first candidate available in the evaluated catalogue wins; when no
 * candidate of a tier is available the proposal steps UP a tier (never down). Tier 3 is the frontier.
 */
export const JEV_TIER_LADDER_V1: readonly (readonly string[])[] = [
  ["exowatt/terra@low", "exowatt/sonnet@low", "exowatt/sonnet@off", "exowatt/sonnet@minimal"],
  ["exowatt/sonnet@high", "exowatt/sonnet@medium", "exowatt/sonnet@low"],
  ["exowatt/opus@high", "exowatt/opus@medium", "exowatt/opus@off", "exowatt/opus@low", "exowatt/opus@minimal"],
  [JEV_FRONTIER_ACTION],
];

export interface JevRouteParams {
  /** Added to the default tier cut points [0.5, 1.5, 2.5]; positive = cheaper routes. */
  readonly cutShift: number;
  /** Abstain (frontier fallback) when min(complexity, capability) confidence < this. */
  readonly minConfidence: number;
}

export const JEV_DEFAULT_PARAMS: JevRouteParams = { cutShift: 0, minConfidence: 0 };

/** Dev-only tuning grid and selection rule, frozen with the question set. */
export const JEV_TUNING_V1 = {
  grid: {
    cutShift: [-1, -0.5, 0, 0.5, 1],
    minConfidence: [0, 0.25, 0.5],
  },
  rule: "per workload, on the dev split only: maximize (policy quality - best fixed-action hull quality at the policy's cost); ties -> smaller |cutShift|, then smaller minConfidence",
} as const;

export const JEV_ROUTE_POLICY_ID = "jev-route-v1";

export function jevRouteFreeze(): { policyId: string; questionSetDigest: Digest; mappingDigest: Digest; freezeDigest: Digest } {
  const qs = questionSetDigest(JEV_ROUTE_QUESTIONS_V1);
  const mapping = digestOf({
    demand: "0.55*complexity + 0.45*capability_deserved; +0.75 if needs_deep_reasoning>=0.65; -0.25 if <=0.2; clamp [0,3]",
    cuts: [0.5, 1.5, 2.5],
    ladder: JEV_TIER_LADDER_V1,
    frontier: JEV_FRONTIER_ACTION,
    confidence: "min(complexity.confidence, capability_deserved.confidence)",
    defaults: JEV_DEFAULT_PARAMS,
    tuning: JEV_TUNING_V1,
  });
  return { policyId: JEV_ROUTE_POLICY_ID, questionSetDigest: qs, mappingDigest: mapping, freezeDigest: digestOf({ qs, mapping }) };
}

export interface JevRouteSignals {
  readonly kind: string;
  readonly complexity: number;
  readonly capability: number;
  readonly deepReasoning: number;
  readonly confidence: number;
  readonly demand: number;
}

/** Extract signals from validated answers (client already failed closed on malformed ones). */
export function routeSignals(answers: Readonly<Record<string, JevAnswer>>): JevRouteSignals {
  const k = answers.task_kind;
  const c = answers.complexity;
  const b = answers.capability_deserved;
  const d = answers.needs_deep_reasoning;
  if (k?.type !== "choice" || c?.type !== "score" || b?.type !== "score" || d?.type !== "noul") throw new TypeError("answers do not match jev-route-v1");
  let demand = 0.55 * c.score + 0.45 * b.score;
  if (d.noul >= 0.65) demand += 0.75;
  else if (d.noul <= 0.2) demand -= 0.25;
  demand = Math.max(0, Math.min(3, demand));
  return { kind: k.choice, complexity: c.score, capability: b.score, deepReasoning: d.noul, confidence: Math.min(c.confidence, b.confidence), demand };
}

export type JevRouteProposal =
  | { readonly kind: "action"; readonly action: string; readonly tier: number; readonly demand: number }
  | { readonly kind: "abstain"; readonly reason: "low_confidence" | "no_ladder_action"; readonly fallback: string; readonly demand: number };

/** Map signals to an exact action among `available` (the evaluated catalogue). */
export function proposeRoute(signals: JevRouteSignals, available: ReadonlySet<string>, params: JevRouteParams = JEV_DEFAULT_PARAMS): JevRouteProposal {
  if (signals.confidence < params.minConfidence) return { kind: "abstain", reason: "low_confidence", fallback: JEV_FRONTIER_ACTION, demand: signals.demand };
  const cuts = [0.5, 1.5, 2.5].map((x) => x + params.cutShift);
  let tier = cuts.filter((cut) => signals.demand >= cut).length;
  for (; tier < JEV_TIER_LADDER_V1.length; tier++) {
    const hit = JEV_TIER_LADDER_V1[tier]!.find((a) => available.has(a));
    if (hit) return { kind: "action", action: hit, tier, demand: signals.demand };
  }
  return { kind: "abstain", reason: "no_ladder_action", fallback: JEV_FRONTIER_ACTION, demand: signals.demand };
}
