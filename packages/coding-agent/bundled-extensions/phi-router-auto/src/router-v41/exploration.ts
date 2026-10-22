/**
 * OWNER: logged exploration (exploration-types.ts). Pure, deterministic ε-alternative draw at an eligible decision point:
 * with probability `rate` the taken action is a uniformly random allowed alternative to the policy's choice, else the
 * policy's choice; the propensity of the taken action is logged for inverse-propensity / doubly-robust refits
 * (scripts/router-refit/fit.ts). Draws come from sha256(seed, decision, unitKey), so a rerun of the same cell
 * reproduces them. Call sites pass the decision's allowed closed set and record `explorationRecord(...)` on the row.
 */

import { createHash } from "node:crypto";

import { RouterV41ContractError } from "./parse.ts";
import type { ExplorationDecision, ExplorationParams, ExplorationRecord } from "./exploration-types.ts";

export interface ExplorationInput {
  readonly decision: ExplorationDecision;
  readonly unitKey: string;
  readonly policyChoice: string;
  readonly allowed: readonly string[];
}

export interface ExplorationOutcome {
  readonly decision: ExplorationDecision;
  readonly unitKey: string;
  readonly policyChoice: string;
  readonly allowed: readonly string[];
  readonly taken: string;
  readonly explored: boolean;
  readonly eligible: boolean;
  readonly propensity: number;
}

/** Uniform in [0, 1) from 48 bits of sha256(seed \0 decision \0 unitKey \0 stream). */
export function uniformDraw(seed: string, decision: string, unitKey: string, stream: number): number {
  const h = createHash("sha256").update(`${seed}\u0000${decision}\u0000${unitKey}\u0000${stream}`).digest();
  return h.readUIntBE(0, 6) / 2 ** 48;
}

export function explore(params: ExplorationParams | undefined, input: ExplorationInput): ExplorationOutcome {
  if (new Set(input.allowed).size !== input.allowed.length) throw new RouterV41ContractError("exploration.allowed", "duplicate entries");
  if (!input.allowed.includes(input.policyChoice)) throw new RouterV41ContractError("exploration.policyChoice", `${input.policyChoice} is not an allowed action`);
  const allowed = Object.freeze([...input.allowed].sort());
  const alternatives = allowed.filter((a) => a !== input.policyChoice);
  const base = { decision: input.decision, unitKey: input.unitKey, policyChoice: input.policyChoice, allowed };
  const eligible = params !== undefined && params.rate > 0 && params.eligibleDecisions.includes(input.decision) && alternatives.length > 0;
  if (!eligible) return Object.freeze({ ...base, taken: input.policyChoice, explored: false, eligible: false, propensity: 1 });
  if (uniformDraw(params.seed, input.decision, input.unitKey, 0) < params.rate) {
    const pick = alternatives[Math.floor(uniformDraw(params.seed, input.decision, input.unitKey, 1) * alternatives.length)] as string;
    return Object.freeze({ ...base, taken: pick, explored: true, eligible: true, propensity: params.rate / alternatives.length });
  }
  return Object.freeze({ ...base, taken: input.policyChoice, explored: false, eligible: true, propensity: 1 - params.rate });
}

/** The decision-row field for an outcome (rate/seed 0/"" when exploration is off). */
export function explorationRecord(params: ExplorationParams | undefined, o: ExplorationOutcome): ExplorationRecord {
  return Object.freeze({ ...o, rate: params?.rate ?? 0, seed: params?.seed ?? "none" });
}

/** Expected propensity of `taken` under the record's rate and allowed set (validation and refits use the same rule). */
export function expectedPropensity(r: Pick<ExplorationRecord, "eligible" | "explored" | "rate" | "allowed">): number {
  if (!r.eligible) return 1;
  return r.explored ? r.rate / (r.allowed.length - 1) : 1 - r.rate;
}
