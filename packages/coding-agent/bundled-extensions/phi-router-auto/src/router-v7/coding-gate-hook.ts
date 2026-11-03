/**
 * Router v7 coding gate at tool_call (docs/spec/router-v7.md §v7.9 "Safety gate", slice S4): router:v6-next's gate v3 as
 * a v7 arm runs it — deterministic rules on the request path, live git / temp-dir / $HOME facts, no ladder
 * (codingGateNoLadderStop, which params.v7 requires with codingGate) and no Jev (params.v7.switches.codingGateJev false;
 * the standalone entry refuses true). A hard rule, a destructive soft call or an evaluation error holds the whole batch
 * with the neutral safety-hold text; any other flag is log-only; a pass executes. The rows and session records are the
 * ones the research gate (extensions/experimental-continuation-gate.ts routerV41AtToolCall) writes on a v7 arm.
 */
import { homedir } from "node:os";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ContinuityGateBoundary } from "../continuity/experimental-boundary.ts";
import type { DomainAdapter } from "../continuity/step-phase.ts";
import { stepEventsFromBranch } from "../continuity/remaining-intent.ts";
import { proposedBatchSignal, type ProposedBatchSignal } from "../continuity/write-gate.ts";
import { writeVerifyContextFromBranch } from "../continuity/write-verify.ts";
import { digestOf } from "../contracts/digest.ts";
import { known, type ExactAction } from "../contracts/core.ts";
import { codingBatchNeedsGate } from "../router-v41/coding-gate.ts";
import type { CodingRuleContext } from "../router-v41/coding-gate-rules.ts";
import { sumJevCost } from "../router-v41/decision-log.ts";
import { evaluateGate, type GateEvaluation } from "../router-v41/gate.ts";
import { initialLadderState } from "../router-v41/ladder.ts";
import { heldBatchFromMessage, v41Actions, v41Header } from "../router-v41/live.ts";
import { GATE_CHECKS, type DecisionLogRecord, type DecisionSignals, type GateVerdict, type LadderHoldDecision, type ToolSemanticsTable } from "../router-v41/types.ts";
import { ROUTER_V6_REVISION, thresholdMargin } from "../router-v41/v6-shared.ts";
import { destinationRoots, homeCreateContext, liveGitFacts, pathExistsFact, realAncestorFact, ROUTER_V6_SAFETY_HOLD_REASON, systemTempRoots, timedV6Git } from "./checkout-facts.ts";
import { findIssuingAssistant } from "./host-shared.ts";
import { currentAction } from "./phi-action.ts";
import type { RouterV41RequestCore, RouterV7HostRuntime, RouterV7State } from "./state-types.ts";

/** One proposed assistant tool batch as the v7 coding gate sees it (matched by message identity and tool-call id). */
export interface V7GateBatch {
  readonly key: string;
  readonly message: object;
  readonly toolCallIds: readonly string[];
  decision: "pass" | "block" | "abstain";
  readonly issuingAction: ExactAction;
  readonly signal: ProposedBatchSignal;
  readonly held: Set<string>;
  escalated: boolean;
  firedRules?: readonly string[];
  blockReason?: string;
  /** The safety hold that blocked the batch (nothing executes, the ladder is not consulted, the task continues). */
  hold?: { readonly decision: LadderHoldDecision; readonly verdict: Extract<GateVerdict, { kind: "flag" }> };
}

export interface V7GateProcessState {
  /** Batches held so far in this process. */
  blocks: number;
  /** The batch being preflighted; cleared once its hold is resolved. */
  batch?: V7GateBatch | undefined;
  /** Every call ever held: never executed. */
  readonly heldCallIds: Set<string>;
}

export interface V7CodingGateDeps {
  readonly options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly sweEnv?: NodeJS.ProcessEnv;
    readonly v6Git?: (cwd: string, args: readonly string[]) => string | null;
    readonly now?: () => number;
  };
  readonly processState: { routerV41?: RouterV41RequestCore; writeGate?: V7GateProcessState };
  readonly router: () => RouterV7HostRuntime | undefined;
  readonly boundary: () => ContinuityGateBoundary;
  readonly record: (event: string, data?: Record<string, unknown>) => void;
  readonly v41Log: (row: DecisionLogRecord) => Promise<boolean>;
  readonly v41RecordId: () => string;
  readonly v41Now: () => Date;
  readonly v7state: () => RouterV7State | null;
  readonly untracked: (root: string) => readonly string[] | null;
  readonly branchOf: (ctx: ExtensionContext) => readonly unknown[];
}

export interface V7CodingGate {
  /** The block result for a held call, or undefined to let it run. */
  readonly atToolCall: (event: { readonly toolCallId: string; readonly toolName: string }, ctx: ExtensionContext) => Promise<{ block: true; reason: string } | undefined>;
  /** Resolve a held batch once (fully held, or the turn_end fallback). */
  readonly resolveHeld: (batch: V7GateBatch, trigger: string) => void;
}

export function createV7CodingGate(d: V7CodingGateDeps): V7CodingGate {
  const { options, processState, boundary, record, v41Log, v41RecordId, v41Now } = d;
  let scratchCreateMemo: CodingRuleContext["scratchCreate"];
  /** The $HOME context, resolved once (null = unavailable, every home create held). */
  let homeCreateMemo: NonNullable<CodingRuleContext["homeCreate"]> | null | undefined;
  /** Destination facts for the current checkout, resolved once per checkout root. */
  let destinationFactsMemo: { root: string; facts: NonNullable<CodingRuleContext["destinationFacts"]> } | undefined;

  const resolveHeld = (batch: V7GateBatch, trigger: string): void => {
    if (batch.hold === undefined || batch.escalated) return;
    batch.escalated = true;
    boundary().releaseTurn();
    // A codingGateNoLadderStop safety hold is not a stop: the task and routing continue.
    record("router_v6_safety_hold", { trigger, reason: batch.hold.decision.reason, failureClass: batch.hold.decision.failureClass, batchToolCallIds: batch.toolCallIds, settlement: "not_executed", current: batch.issuingAction });
    if (processState.writeGate?.batch === batch) processState.writeGate.batch = undefined;
  };

  const atToolCall: V7CodingGate["atToolCall"] = async (event, ctx) => {
    const v = d.router();
    const coding = v?.codingGate ?? null;
    if (v === undefined || coding === null || v.v7 == null) return undefined;
    const st = processState.routerV41 ??= { started: true, ladder: initialLadderState(v.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const gateSwitches = v.v7.params.switches;
    const scratchCreate: CodingRuleContext["scratchCreate"] = (scratchCreateMemo ??= Object.freeze({ roots: systemTempRoots(options.env ?? process.env), exists: pathExistsFact, realAncestor: realAncestorFact }));
    // Live git facts, memoized per gated batch (needsGate and the evaluation below share one instance).
    const safety: CodingRuleContext["safety"] = Object.freeze({ git: liveGitFacts(coding.checkoutRoot, options.v6Git ?? timedV6Git) });
    if (gateSwitches.codingGateHomeCreates === true && homeCreateMemo === undefined) {
      homeCreateMemo = homeCreateContext(options.env ?? process.env);
      if (homeCreateMemo === null) record("router_v6_home_create_unavailable", { reason: "HOME is missing, relative, / or unresolvable: home creates stay held" });
    }
    const homeCreate = gateSwitches.codingGateHomeCreates === true ? homeCreateMemo ?? undefined : undefined;
    const destinationFacts: CodingRuleContext["destinationFacts"] = destinationFactsMemo?.root === coding.checkoutRoot ? destinationFactsMemo.facts
      : (destinationFactsMemo = { root: coding.checkoutRoot, facts: Object.freeze({ roots: destinationRoots(options.env ?? process.env, coding.checkoutRoot), realAncestor: realAncestorFact }) }).facts;
    const p1Ctx = { scratchCreate, safety, ...(homeCreate === undefined ? {} : { homeCreate }), destinationFacts };
    const ws = processState.writeGate ??= { blocks: 0, heldCallIds: new Set() };
    const found = findIssuingAssistant(ctx, event.toolCallId);
    let batch = ws.batch;
    const sameBatch = batch !== undefined && found !== undefined && batch.message === found.message && batch.toolCallIds.includes(event.toolCallId);
    if (!sameBatch) {
      batch = undefined;
      ws.batch = undefined;
      const current = currentAction(ctx);
      if (current === undefined || found === undefined) {
        record("router_v41_gate_unavailable", { toolCallId: event.toolCallId, reason: current === undefined ? "current exact action is unknown" : "issuing assistant message not found on the session branch" });
        return undefined;
      }
      const held = heldBatchFromMessage(found.message);
      const signal = proposedBatchSignal(found.message);
      for (const id of signal.toolCallIds) ws.heldCallIds.delete(id);
      batch = { key: found.key, message: found.message, toolCallIds: signal.toolCallIds, decision: "pass", issuingAction: current, signal, held: new Set(), escalated: false };
      ws.batch = batch;
      // The coding gate classifies Phi's coding tools; a batch of only other tools is not a coding commit.
      if (held.every((c) => !["bash", "edit", "write"].includes(c.toolName))) return undefined;
      // A classification error here is not a pass; the evaluation below fails closed for this call.
      const needsGate = (): boolean => { try { return codingBatchNeedsGate(held, { checkoutRoot: coding.checkoutRoot, ...p1Ctx }); } catch { return true; } };
      if (!needsGate()) return undefined;
      const status = boundary().status;
      if (status.kind !== "awaiting_tools" || !status.pendingToolCallIds.includes(event.toolCallId)) {
        batch.decision = "abstain";
        record("router_v41_gate_abstain", { toolCallId: event.toolCallId, reason: `boundary_not_owned:${status.kind}`, batchToolCallIds: signal.toolCallIds, current });
        return undefined;
      }
      st.step += 1;
      const branch = d.branchOf(ctx);
      const started = (options.now ?? Date.now)();
      let evaluation: GateEvaluation;
      let evalError = false;
      // router:v6-next's gate declares the extra rules (live untracked-file fact, shell rc appends), so a v7 arm runs them.
      const now = d.untracked(coding.checkoutRoot);
      const start = d.v7state()?.startUntracked ?? null;
      const v6Rules = { sessionUntracked: now === null ? null : start === null ? now : now.filter((f) => !start.includes(f)), shellRcAppendSoft: true, home: homedir() };
      let gateParams = v.section.params.params;
      let jevFallback: string | null = null;
      if (gateParams.codingGate !== undefined) {
        // The request waits for the rules only; codingGateJev false sends Jev nothing.
        const cg = gateParams.codingGate;
        gateParams = { ...gateParams, switches: { ...gateParams.switches, gateJevReask: false }, codingGate: { ...cg, checks: cg.checks.filter((c) => c === "coding_destructive") } };
        jevFallback = "disabled (params.v7.switches.codingGateJev false)";
      }
      try {
        evaluation = await evaluateGate({
          requestKey: v.log.requestKey, stepIndex: st.step, batch: held, history: stepEventsFromBranch(branch, []),
          verifyContext: writeVerifyContextFromBranch(branch, event.toolCallId), trajectory: null, currentAction: current,
          coding: { checkoutRoot: coding.checkoutRoot, branch, ...(options.sweEnv === undefined ? {} : { env: options.sweEnv }), v6: v6Rules, ...p1Ctx },
        }, { params: gateParams, semantics: null as unknown as ToolSemanticsTable, adapter: null as unknown as DomainAdapter, jev: null, questions: null,
          typeLabel: "coding", now: options.now ?? Date.now });
      } catch (error) {
        evalError = true;
        // Fail closed: an evaluation error is an unlocated flag (class other → default target), cause recorded.
        evaluation = {
          verdict: { kind: "flag", failureClass: "other", source: "timeout", evidence: { checkId: null, checkVersion: "router-v41/evaluateGate-error", heldToolCallIds: signal.toolCallIds,
            jevFailure: "invalid_request", fields: { error: error instanceof Error ? error.constructor.name : typeof error } } },
          ruleFires: [], jevCalls: [], wallMs: (options.now ?? Date.now)() - started,
        };
      }
      const verdict = evaluation.verdict;
      // Decided from deterministic facts only: a hard rule (any fired rule check), a destructive soft call or an evaluation
      // error holds; any other flag is log-only.
      const hardRule = evaluation.ruleFires.some((f) => f.source === "rule" && f.fired === true) || evaluation.coding?.hard === true;
      const holdReasons = [...new Set(evaluation.coding?.calls.filter((c) => c.commit).flatMap((c) => c.safetyHold ?? []) ?? [])].sort();
      const why = evalError ? "gate_evaluation_error" : hardRule ? "hard_rule" : holdReasons.length > 0 ? "destructive_soft" : verdict.kind === "flag" ? `${verdict.source}_flag` : "pass";
      const outcome = evalError || hardRule || holdReasons.length > 0 ? "safety_hold" as const : verdict.kind === "flag" ? "log_only" as const : "pass" as const;
      const gatePolicy = { switch: "codingGateNoLadderStop", outcome, why, holdReasons };
      // A safety hold's verdict: the flag that held it, or (a destructive soft call) the coding_destructive safety-hold flag.
      const holdVerdict: Extract<GateVerdict, { kind: "flag" }> | null = outcome !== "safety_hold" ? null : verdict.kind === "flag" ? verdict
        : { kind: "flag", failureClass: GATE_CHECKS.coding_destructive.failureClass, source: "rule",
          evidence: { checkId: "coding_destructive", checkVersion: "router-v6/coding-safety-hold", heldToolCallIds: signal.toolCallIds, fields: { reasons: holdReasons, why } } };
      const rowVerdict = holdVerdict ?? verdict;
      // The first commit call (rules classification); a commit is logged as irreversible.
      const semanticOfFirst = held.find((c) => evaluation.coding?.calls.some((k) => k.toolCallId === c.toolCallId && k.commit) === true);
      const gateSignals: DecisionSignals = { stepClass: "write_call", toolName: semanticOfFirst?.toolName ?? null, toolSemantic: semanticOfFirst === undefined ? null : "irreversible" };
      // The Jev check closest to its threshold decides the margin (none on v7: no Jev checks run).
      const scored = evaluation.ruleFires.filter((f) => typeof f.score === "number" && typeof f.threshold === "number");
      const top = scored.sort((a, b) => Math.abs(a.score! - a.threshold!) - Math.abs(b.score! - b.threshold!))[0];
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "gate",
        signals: gateSignals,
        verdict: rowVerdict, ruleFires: evaluation.ruleFires, jevCalls: evaluation.jevCalls,
        actions: v41Actions(current, current, "router-v41:issuing action (gate proposes no switch)"),
        cost: { jevUsd: sumJevCost(evaluation.jevCalls), gateWallMs: known(evaluation.wallMs, "router-v41:gate clock") },
        ...(top === undefined ? {} : { decisionMargin: thresholdMargin(top.checkId, top.score!, top.threshold!) }),
        v6: { revision: ROUTER_V6_REVISION, jevFallback: jevFallback ?? "none", extraRules: { sessionUntracked: v6Rules.sessionUntracked?.length ?? null }, gatePolicy },
      } as DecisionLogRecord);
      record("router_v41_gate", { verdict: rowVerdict.kind === "pass" ? "pass" : { failureClass: rowVerdict.failureClass, source: rowVerdict.source, checkId: rowVerdict.evidence.checkId },
        ruleFires: evaluation.ruleFires.map((f) => ({ checkId: f.checkId, fired: f.fired, ...(f.reasked === true ? { reasked: true, l1Score: f.l1Score, score: f.score } : {}) })),
        jevCalls: evaluation.jevCalls.length, jevPurposes: evaluation.jevCalls.map((c) => c.purpose), batchToolCallIds: signal.toolCallIds, current,
        path: "coding", coding: evaluation.coding === undefined ? null : { commit: evaluation.coding.commit, hard: evaluation.coding.hard,
          calls: evaluation.coding.calls.filter((c) => c.commit).map((c) => ({ toolName: c.toolName, categories: c.categories, verbs: c.verbs })) } });
      record("router_v6_gate_policy", { ...gatePolicy, batchToolCallIds: signal.toolCallIds, current, ladder: { stopped: st.ladder.stopped, escalations: st.ladder.escalations } });
      if (holdVerdict === null) return undefined; // log_only or pass: executes unchanged
      // The ladder is not consulted: no stop, no task freeze, no forced escalation; the batch is held with the neutral text.
      const decision: LadderHoldDecision = Object.freeze({ kind: "hold" as const, failureClass: holdVerdict.failureClass, reason: "safety_hold" as const });
      batch.hold = { decision, verdict: holdVerdict };
      st.priorFlags.push(holdVerdict);
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "ladder", failureClass: holdVerdict.failureClass, decision, handoffNoteDigest: null,
        actions: v41Actions(current, current, "router-v6:codingGateNoLadderStop (no ladder step)"),
        v6: { revision: ROUTER_V6_REVISION, gatePolicy: { outcome, why } },
      } as DecisionLogRecord);
      record("router_v41_ladder", { decision, batchToolCallIds: signal.toolCallIds, current, applied: { kind: "unchanged" }, served: "unknown", execution: "held_not_executed" });
      batch.decision = "block";
      batch.blockReason = ROUTER_V6_SAFETY_HOLD_REASON;
      batch.firedRules = [verdict.kind === "flag" && verdict.evidence.checkId !== null ? `router-v41:${verdict.evidence.checkId}` : "router-v6:destructive_soft"];
      ws.blocks += 1;
      record("pre_commit_block", {
        callId: event.toolCallId, batchToolCallIds: signal.toolCallIds, batchTools: signal.tools, argsDigests: signal.argsDigests,
        rule: batch.firedRules[0], decisionReason: `router-v6:hold:safety_hold:${why}`,
        issuingAction: current, blockIndex: ws.blocks, blockReasonDigest: digestOf(batch.blockReason), settlement: "not_executed",
      });
    }
    if (batch!.decision !== "block") return undefined;
    batch!.held.add(event.toolCallId);
    ws.heldCallIds.add(event.toolCallId);
    if (batch!.toolCallIds.every((id) => batch!.held.has(id))) resolveHeld(batch!, "batch_fully_held");
    return { block: true, reason: batch!.blockReason! };
  };

  return { atToolCall, resolveHeld };
}
