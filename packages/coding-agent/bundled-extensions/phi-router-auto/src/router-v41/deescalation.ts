/**
 * Router-v5 downward switching (pure). Contract: deescalation-types.ts (params.deescalation, reason codes, row body).
 * Two triggers, each its own switch (default off):
 *   - returnAfterEscalation (`escalation_resolved`): once the purpose of the latest applied escalation is satisfied, return
 *     to its pre-escalation action. Purpose by flag source: held gate batch (rule/jev/timeout) → a later batch passes the
 *     gate and settles without error; trajectory / pre-finish / obligation / coding error signal → a test-like command
 *     passes; non-coding error signal → a settled step without error.
 *   - jevDeescalate (`jev_routine`): the Jev step judge reads the remaining work as routine and the run on track
 *     (eval/jev/latch/questions-de-v1.json, digest-pinned; asked in the same per-settled-step request as the Switchyard
 *     trajectory judge), K consecutive counting readings on the current tier → one rank down (never below the floor).
 * Guards, in order: ladder stopped / gate hold / pending upward escalation / finish-check continuation; thrash pin (an
 * upward escalation on a check a previous down-switch unwound pins the task: no more down-switches); total switch cap;
 * N settled steps on the tier; a ranked target strictly below the current action and not below the floor; cost guard
 * (forecast savings must exceed the new model's cold prefill, src/continuity/gate-costs.ts; unknown → blocked).
 * A proposal is applied at the next quiescent boundary with a handoff note (extension), re-checking the guards there.
 *
 * Ranks come from a `RankLookup`: params.pool via `poolRankLookup` when declared, else params.swe.tiers (`tierRankLookup`).
 * Call site: extensions/experimental-continuation-gate.ts (router-v41 coding/τ² path).
 */

import { EFFORT_LEVELS, type ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { sameAction } from "../continuity/switch-policy.ts";
import type { BoundaryCostInputs } from "../continuity/boundary-gate.ts";
import { totalTrajectoryCost } from "../optimization/continuity/gate.ts";
import { SWEBENCH_TEST_COMMAND } from "../layers/jev/public-state.ts";
import type { JevAnswer, JevQuestion, JevQuestionSet } from "../layers/jev/client.ts";
import { RouterV41ContractError } from "./parse.ts";
import { poolNeighbor, poolRank } from "./pool.ts";
import { questionFileDigest } from "./trajectory-trigger.ts";
import type { ActionPool, GateFlagSource, LadderState } from "./types.ts";
import type {
  DeescalationJevParams, DeescalationJsonValue, DeescalationParams, DeescalationReasonCode, DeescalationTrigger,
} from "./deescalation-types.ts";

export const DEESCALATION_REVISION = "deescalation/v1" as const;
export const DEESCALATION_QUESTION_IDS = ["DE_on_track", "DE_routine"] as const;
export const DEESCALATION_NOTE_CUSTOM_TYPE = "phi-router.v5.deescalation-note.v1" as const;

type CheckKey = LadderState["escalatedOnChecks"][number];

// ---------------------------------------------------------------- questions

/** The DE question set (id → jev) of the frozen file, refused unless its file digest equals the params pin. */
export function deescalationQuestions(file: unknown, de: DeescalationJevParams): JevQuestionSet {
  const d = questionFileDigest(file);
  if (d !== de.questionSetDigest) throw new RouterV41ContractError("params.deescalation.jev.questionSetDigest", `pin ${de.questionSetDigest} != file ${d}`);
  const qs = (file as { questions?: { id: string; jev: JevQuestion }[] }).questions ?? [];
  const ids = qs.map((q) => q.id).sort();
  if (ids.join(",") !== DEESCALATION_QUESTION_IDS.join(",")) throw new RouterV41ContractError("deescalation questions", `unexpected ids ${ids.join(",")}`);
  return Object.freeze(Object.fromEntries(qs.map((q) => [q.id, q.jev])));
}

/** One request per settled step: the trajectory judge's questions plus the DE questions (disjoint ids). */
export function mergeQuestionSets(a: JevQuestionSet, b: JevQuestionSet): JevQuestionSet {
  for (const k of Object.keys(b)) if (Object.hasOwn(a, k)) throw new RouterV41ContractError("merged question set", `duplicate id ${k}`);
  return Object.freeze({ ...a, ...b });
}

export interface DeescalationReading {
  readonly routine: number;
  readonly onTrack: number;
}

/** Raw answers → reading; null = judge unavailable (missing or mistyped answer). */
export function deescalationReadingOf(answers: Readonly<Record<string, JevAnswer>> | null | undefined): DeescalationReading | null {
  const r = answers?.DE_routine;
  const t = answers?.DE_on_track;
  if (r?.type !== "noul" || !Number.isFinite(r.noul) || t?.type !== "noul" || !Number.isFinite(t.noul)) return null;
  return Object.freeze({ routine: r.noul, onTrack: t.noul });
}

// ---------------------------------------------------------------- ranks

/** Minimal rank interface (the params-driven pool will supply its own). null = unranked (never a down target). */
export interface RankLookup {
  rank(a: ExactAction): number | null;
  /** Next ranked action strictly below `a`; null at the bottom or when `a` is unranked. */
  oneBelow(a: ExactAction): ExactAction | null;
}

/** Ranks = positions in an ordered tier list, weakest first (params.swe.tiers). Exact (provider, model, effort) match. */
export function tierRankLookup(tiers: readonly ExactAction[]): RankLookup {
  const rank = (a: ExactAction): number | null => {
    const i = tiers.findIndex((t) => sameAction(t, a));
    return i < 0 ? null : i;
  };
  return { rank, oneBelow: (a) => { const r = rank(a); return r === null || r === 0 ? null : tiers[r - 1]! } };
}

/** Ranks from the params-declared pool (params.pool): declared rank; one below = the unique nearest lower rank (tie → none). */
export function poolRankLookup(pool: ActionPool): RankLookup {
  return { rank: (a) => poolRank(pool, a), oneBelow: (a) => poolNeighbor(pool, a, "down")?.action ?? null };
}

// ---------------------------------------------------------------- state

export const DEESCALATION_PURPOSES = ["gate_pass_settled", "test_passed", "clean_step"] as const;
export type DeescalationPurpose = (typeof DEESCALATION_PURPOSES)[number];

/** What evidence satisfies an applied escalation's purpose (frozen rule; see the module header). */
export function escalationPurposeFor(source: GateFlagSource, coding: boolean): DeescalationPurpose {
  if (source === "rule" || source === "jev" || source === "timeout") return "gate_pass_settled";
  if (source === "error_signal" && !coding) return "clean_step";
  return "test_passed";
}

export interface AppliedEscalation {
  readonly from: ExactAction;
  readonly to: ExactAction;
  readonly checkKey: CheckKey;
  readonly purpose: DeescalationPurpose;
  readonly resolved: boolean;
}

export interface DeescalationState {
  /** The request's start action (floor `start`); null when unknown (then floor `start` blocks every jev down-switch). */
  readonly start: ExactAction | null;
  /** Applied upward escalations not yet unwound, oldest first. */
  readonly stack: readonly AppliedEscalation[];
  /** Settled tool steps (quiescent boundaries) since the last applied switch, up or down. */
  readonly settledOnTier: number;
  /** Consecutive counting DE readings on the current tier. */
  readonly streak: number;
  readonly ups: number;
  readonly downs: number;
  /** Checks whose escalations a down-switch unwound; a later upward escalation on one of them pins the task. */
  readonly unwound: readonly CheckKey[];
  readonly pinned: boolean;
}

export function initialDeescalationState(start: ExactAction | null): DeescalationState {
  return Object.freeze({ start, stack: Object.freeze([]), settledOnTier: 0, streak: 0, ups: 0, downs: 0, unwound: Object.freeze([]), pinned: false });
}

/** An upward switch was applied (any trigger). Down-then-up on an unwound check → pinned (thrash guard). */
export function noteEscalation(s: DeescalationState, e: { readonly from: ExactAction; readonly to: ExactAction; readonly checkKey: CheckKey; readonly purpose: DeescalationPurpose }): DeescalationState {
  return Object.freeze({
    ...s, stack: Object.freeze([...s.stack, Object.freeze({ ...e, resolved: false })]), settledOnTier: 0, streak: 0, ups: s.ups + 1,
    pinned: s.pinned || s.unwound.includes(e.checkKey),
  });
}

export interface SettledStepObservation {
  /** Every call of the settled batch finished without an error result. */
  readonly allOk: boolean;
  /** The batch was held for the commit gate and passed it. */
  readonly gatePassed: boolean;
  /** A test-like command in the batch passed (`testPassedFrom`). */
  readonly testPassed: boolean;
}

/** A quiescent boundary: one more settled step on the tier; resolves stacked escalations whose purpose it satisfies. */
export function noteSettledStep(s: DeescalationState, o: SettledStepObservation): DeescalationState {
  const satisfied = (p: DeescalationPurpose) => p === "gate_pass_settled" ? o.gatePassed && o.allOk : p === "test_passed" ? o.testPassed : o.allOk;
  return Object.freeze({
    ...s, settledOnTier: s.settledOnTier + 1,
    stack: Object.freeze(s.stack.map((e) => e.resolved || !satisfied(e.purpose) ? e : Object.freeze({ ...e, resolved: true }))),
  });
}

/**
 * One DE reading (per settled step). Counts iff routine ≥ routineThreshold and onTrack ≥ onTrackThreshold and the
 * trajectory judge did not count the same step as trouble; a non-counting reading resets the streak; an unavailable
 * reading (Jev failed, deadline) preserves it.
 */
export function noteReading(s: DeescalationState, r: DeescalationReading | null, de: DeescalationJevParams, trajectoryCounted = false): { readonly state: DeescalationState; readonly counted: boolean | null } {
  if (r === null) return { state: s, counted: null };
  const counted = !trajectoryCounted && r.routine >= de.routineThreshold && r.onTrack >= de.onTrackThreshold;
  return { state: Object.freeze({ ...s, streak: counted ? s.streak + 1 : 0 }), counted };
}

// ---------------------------------------------------------------- cost guard

export interface DeescalationCostGuard {
  readonly ok: boolean;
  readonly reason: "cost_unknown" | "cost_exceeds_savings" | null;
  /** Conservative stay − switch (excluding the cold prefill) over the horizon; null when unknown. */
  readonly savingsUsd: number | null;
  readonly coldPrefillUsd: number | null;
  readonly netUsd: number | null;
  readonly source: string;
}

/** Switch down only if conservative savings − cold prefill > minSavingsUsd; any unknown amount → blocked. */
export function deescalationCostGuard(c: BoundaryCostInputs, minSavingsUsd: number): DeescalationCostGuard {
  const stay = totalTrajectoryCost(c.stayCost);
  const zero = { usd: 0, ms: 0, usdUncertainty: 0, msUncertainty: 0 };
  const sw = totalTrajectoryCost({ ...c.switchCostExcludingColdPrefill, uncachedPrefill: zero });
  const cold = c.coldPrefill.usd;
  const savings = stay.usd === null || sw.usd === null ? null : stay.usd - sw.usd - stay.usdUncertainty - sw.usdUncertainty;
  const net = savings === null || cold === null ? null : savings - cold - c.coldPrefill.usdUncertainty;
  const base = { savingsUsd: savings, coldPrefillUsd: cold, netUsd: net, source: c.coldPrefill.source };
  if (net === null) return Object.freeze({ ok: false, reason: "cost_unknown" as const, ...base });
  return Object.freeze(net > minSavingsUsd ? { ok: true, reason: null, ...base } : { ok: false, reason: "cost_exceeds_savings" as const, ...base });
}

// ---------------------------------------------------------------- proposal

export interface DeescalationBlockers {
  readonly ladderStopped: boolean;
  /** A held batch awaiting resolution (commit gate hold). */
  readonly gateHold: boolean;
  /** An upward escalation decided but not yet applied. */
  readonly pendingEscalation: boolean;
  /** A finish-check (pre-finish / obligation) continuation was sent in this task. */
  readonly finishContinuation: boolean;
}

export interface DeescalationContext {
  readonly switches: { readonly jevDeescalate: boolean; readonly returnAfterEscalation: boolean };
  readonly params: DeescalationParams;
  readonly current: ExactAction;
  readonly ranks: RankLookup;
  readonly blockers: DeescalationBlockers;
  /** Cost inputs for (proposal, current), e.g. the rate-card BoundaryCostSource over params.cost.horizonCalls. */
  readonly cost: (proposal: ExactAction, current: ExactAction) => BoundaryCostInputs;
  /**
   * Router v6 only (human decision 2026-10-09, spec §v6.7): for an `escalation_resolved` return to the exact
   * pre-escalation action, a `cost_unknown` cost guard (missing or non-monotone token data; never `cost_exceeds_savings`)
   * is overridden when every per-token price of the target (input, output, cache read/write; gateway price card v2, at
   * the tier of the current context) is ≤ the current action's. Absent → the full cost guard (v5, Jev routine).
   */
  readonly returnPriceLe?: (to: ExactAction, current: ExactAction) => ReturnPriceComparison;
}

export interface ReturnPriceComparison {
  readonly ok: boolean;
  readonly to: DeescalationJsonValue;
  readonly current: DeescalationJsonValue;
  readonly source: string;
}

export interface DeescalationOutcome {
  readonly kind: "blocked" | "proposed";
  readonly trigger: DeescalationTrigger;
    readonly reason: DeescalationReasonCode;
    readonly from: ExactAction;
    readonly to: ExactAction | null;
    /** Checks the switch unwinds (removed from the ladder's escalatedOnChecks when applied). */
    readonly unwound: readonly CheckKey[];
    readonly guards: Readonly<Record<string, DeescalationJsonValue>>;
}
export type DeescalationProposal = { readonly kind: "none" } | DeescalationOutcome;

const spec = (a: ExactAction | null) => a === null ? null : `${a.providerId}/${a.modelId}@${a.effort}`;

/** Pure: does a trigger fire, and does every guard pass? Order: see the module header. */
export function proposeDeescalation(s: DeescalationState, ctx: DeescalationContext): DeescalationProposal {
  const { params: p, current, ranks } = ctx;
  let trigger: DeescalationTrigger;
  let to: ExactAction | null;
  let unwound: CheckKey[];
  const top = s.stack.at(-1);
  if (ctx.switches.returnAfterEscalation && top !== undefined && top.resolved) {
    trigger = "escalation_resolved";
    to = top.from;
    unwound = [top.checkKey];
  } else if (ctx.switches.jevDeescalate && p.jev !== undefined && s.streak >= p.jev.confirmations) {
    trigger = "jev_routine";
    to = ranks.oneBelow(current);
    const tr = to === null ? null : ranks.rank(to);
    // A jev down-switch unwinds every stacked escalation whose target sits above the new action.
    unwound = tr === null ? [] : s.stack.filter((e) => { const r = ranks.rank(e.to); return r === null || r > tr; }).map((e) => e.checkKey);
  } else return { kind: "none" };
  const rc = ranks.rank(current);
  const rt = to === null ? null : ranks.rank(to);
  const guards: Record<string, DeescalationJsonValue> = {
    revision: DEESCALATION_REVISION, settledOnTier: s.settledOnTier, minSettledSteps: p.minSettledSteps, streak: s.streak,
    ups: s.ups, downs: s.downs, maxSwitchesPerTask: p.maxSwitchesPerTask, floor: p.floor, start: spec(s.start), currentRank: rc, targetRank: rt,
  };
  const out = (kind: "blocked" | "proposed", reason: DeescalationReasonCode, extra: Record<string, DeescalationJsonValue> = {}): DeescalationProposal =>
    Object.freeze({ kind, trigger, reason, from: current, to, unwound: Object.freeze(unwound), guards: Object.freeze({ ...guards, ...extra }) });
  const b = ctx.blockers;
  if (b.ladderStopped) return out("blocked", "ladder_stopped");
  if (b.gateHold) return out("blocked", "gate_hold");
  if (b.pendingEscalation) return out("blocked", "pending_escalation");
  if (b.finishContinuation) return out("blocked", "finish_continuation");
  if (s.pinned) return out("blocked", "thrash_pinned");
  if (s.ups + s.downs >= p.maxSwitchesPerTask) return out("blocked", "switch_cap");
  if (s.settledOnTier < p.minSettledSteps) return out("blocked", "min_steps");
  if (to === null) return out("blocked", rc === null ? "no_rank" : "at_floor");
  if (sameAction(to, current)) return out("blocked", "superseded");
  if (trigger === "jev_routine") {
    if (rc === null || rt === null) return out("blocked", "no_rank");
    if (p.floor === "start") {
      const rs = s.start === null ? null : ranks.rank(s.start);
      if (rs === null || rt < rs) return out("blocked", "at_floor");
    }
  } else if (rc !== null && rt !== null && rt >= rc && !(ctx.returnPriceLe !== undefined && rt === rc && to !== null && to.providerId === current.providerId
    && to.modelId === current.modelId && EFFORT_LEVELS.indexOf(to.effort) < EFFORT_LEVELS.indexOf(current.effort))) {
    // (v6: a same-model lower-effort return across a declared rank tie, e.g. opus@high → opus@medium, is a real return.)
    // Returning "down" to an action ranked at or above the current one is not a down-switch (another switch moved it).
    return out("blocked", "superseded");
  }
  let guard: DeescalationCostGuard;
  try {
    guard = deescalationCostGuard(ctx.cost(to, current), p.cost.minSavingsUsd);
  } catch (error) {
    guard = { ok: false, reason: "cost_unknown", savingsUsd: null, coldPrefillUsd: null, netUsd: null, source: `cost source threw: ${error instanceof Error ? error.message : String(error)}` };
  }
  const costFields = { savingsUsd: guard.savingsUsd, coldPrefillUsd: guard.coldPrefillUsd, netUsd: guard.netUsd, minSavingsUsd: p.cost.minSavingsUsd, horizonCalls: p.cost.horizonCalls, costSource: guard.source.slice(0, 300) };
  if (!guard.ok) {
    // Option B covers missing / inconsistent token data only (cost_unknown, incl. non-monotone pairs), never a computed loss.
    if (trigger === "escalation_resolved" && ctx.returnPriceLe !== undefined && guard.reason === "cost_unknown") {
      let pr: ReturnPriceComparison;
      try { pr = ctx.returnPriceLe(to, current); } catch (error) { pr = { ok: false, to: null, current: null, source: `price lookup threw: ${error instanceof Error ? error.message : String(error)}` }; }
      const priceFields = { costGuardBlocked: guard.reason!, pricesTo: pr.to, pricesCurrent: pr.current, priceSource: pr.source.slice(0, 200) };
      if (pr.ok) return out("proposed", "proposed", { ...costFields, ...priceFields, costGuard: "allowed_return_price_le" });
      return out("blocked", guard.reason!, { ...costFields, ...priceFields, costGuard: "return_price_not_le" });
    }
    return out("blocked", guard.reason!, costFields);
  }
  return out("proposed", "proposed", costFields);
}

/**
 * Whether a DE reading at this step could still lead to a jev down-switch (otherwise the DE questions are not asked):
 * not pinned, switch budget left, and a ranked action below the current one that the floor allows.
 */
export function deescalationReadingUseful(s: DeescalationState, p: DeescalationParams, current: ExactAction, ranks: RankLookup): boolean {
  if (s.pinned || s.ups + s.downs >= p.maxSwitchesPerTask) return false;
  const below = ranks.oneBelow(current);
  if (below === null) return false;
  if (p.floor === "bottom") return true;
  const rs = s.start === null ? null : ranks.rank(s.start);
  const rb = ranks.rank(below);
  return rs !== null && rb !== null && rb >= rs;
}

/** State after an applied down-switch: unwound escalations popped, counters reset on the new tier. */
export function applyDeescalation(s: DeescalationState, p: DeescalationOutcome): DeescalationState {
  const stack = p.trigger === "escalation_resolved" ? s.stack.slice(0, -1) : s.stack.filter((e) => !p.unwound.includes(e.checkKey));
  return Object.freeze({
    ...s, stack: Object.freeze(stack), settledOnTier: 0, streak: 0, downs: s.downs + 1,
    unwound: Object.freeze([...new Set([...s.unwound, ...p.unwound])]),
  });
}

// ---------------------------------------------------------------- evidence helpers

const FAILURE_MARKERS = /\b\d+ (?:failed|errors?)\b|\bFAILED\b|\bTraceback \(most recent call last\)|\bERROR:/;
const PASS_MARKERS = /\b\d+ passed\b|^OK\b|\nOK\b|\bOK \(/;

/** A test-like bash command (SWEBENCH_TEST_COMMAND) whose result is not an error and shows a pass without failures. */
export function testPassedFrom(command: string | undefined, isError: boolean, output: string): boolean {
  return command !== undefined && SWEBENCH_TEST_COMMAND.test(command) && !isError && PASS_MARKERS.test(output) && !FAILURE_MARKERS.test(output);
}

const REASON_TEXT: Readonly<Record<DeescalationTrigger, string>> = Object.freeze({
  escalation_resolved: "the step the stronger model was brought in for is now done",
  jev_routine: "a step check judged the remaining work routine and the run on track",
});

/** Appended note after a down-switch (nothing was held; every call above executed). */
export function buildDeescalationNote(trigger: DeescalationTrigger, from: ExactAction, to: ExactAction): { readonly content: string; readonly digest: string } {
  const lines = [
    `[Router handoff note ${DEESCALATION_NOTE_CUSTOM_TYPE}: appended context for the model now handling this conversation; the conversation above is unchanged.]`,
    `The model changed from ${spec(from)} to ${spec(to)} because ${REASON_TEXT[trigger]}.`,
    "Every tool call above was executed; its result is in the conversation. Nothing was held or undone.",
    "Next: continue from the latest tool output; re-run the relevant tests after any change and finish only when they pass.",
  ];
  const content = lines.join("\n");
  return Object.freeze({ content, digest: digestOf({ kind: DEESCALATION_NOTE_CUSTOM_TYPE, content }) });
}
