/**
 * Phi wiring for the continuity gate at the tool-turn boundary (T20).
 *
 * Policy id: `continuity-boundary-gate-v1`. This is a separate installer from
 * `extensions/experimental-continuation.ts` on purpose: that file's bytes are
 * digest-pinned by `eval/tau2/native/SOURCE-PACKAGE.json`, and its two frozen
 * policies (`cheap-two-tool-batches-then-sol-v1`,
 * `sol-two-tool-batches-then-luna-v1`) must stay behaviorally identical. Both
 * installers reach the native controls through the one shared application
 * mechanism, `createTransactionalApplication` in
 * `src/continuity/experimental-boundary.ts`; no second mechanism exists.
 *
 * Unqualified and opt-in. Enabling it does not qualify or authorize the policy.
 *
 * Loading: `phi -e extensions/experimental-continuation-gate.ts
 *   --router-continuity-boundary-gate --router-continuity-params <params.json>
 *   [--router-continuity-receipts-json '<binding>']`. The params file
 * (`src/continuity/gate-params.ts`) carries the frozen T19 policy and the
 * gate's declared parameters; its digest is checked on load and echoed into
 * every boundary record. Without a trusted receipt binding every tool result
 * has unknown settlement, so the boundary blocks and never switches.
 *
 * Contract authority: docs/spec/continuity-and-caching.md §17.1, §19.1.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { EffortLevel, ExactAction } from "../src/contracts/core.ts";
import {
  ContinuityGateBoundary,
  OfficialToolReceiptAdapter,
  createTransactionalApplication,
  type ApplyExactAction,
  type OfficialToolReceiptBinding,
  type ToolReceiptObservation,
} from "../src/continuity/experimental-boundary.ts";
import {
  BOUNDARY_GATE_POLICY_ID,
  adequacyFromSignals,
  createSwitchPolicyAdapter,
  evaluateBoundary,
  initialBoundaryGateState,
  quiescenceFromStatus,
  type BoundaryCostSource,
  type BoundaryGateState,
  type ContinuationPolicyLike,
} from "../src/continuity/boundary-gate.ts";
import type { SignalRow } from "../src/continuity/execution-signals.ts";
import { unknownCostSource } from "../src/continuity/gate-costs.ts";
import { PREFIX_WARM_REVISION, PriorServingRecorder, createPrefixWarmCostSource } from "../src/continuity/gate-costs-prefix-warm.ts";
import { checkContinuityParamsSelectable, parseContinuityGateParams, writeGateRules, type LoadedContinuityGateParams } from "../src/continuity/gate-params.ts";
import { loadProviderRefusals, type ProviderRefusals } from "../src/catalogue/provider-refusals.ts";
import type { PhiModelLike } from "../src/contracts/catalogue.ts";
import { LiveSignalRecorder } from "../src/continuity/live-signals.ts";
import { sameAction } from "../src/continuity/switch-policy.ts";
import {
  WRITE_GATE_BLOCK_REASON_DIGEST,
  WRITE_GATE_IDENTITY_SWAP_BLOCK_REASON_DIGEST,
  decideWriteGate,
  proposedBatchSignal,
  shouldBlockBatch,
  writeGateBlockReason,
  writeGateBlockReasonDigest,
  type ProposedBatchSignal,
} from "../src/continuity/write-gate.ts";
import { contextWriteSignal, writeVerifyContextFromBranch, type ContextWriteSignal } from "../src/continuity/write-verify.ts";
import { GATEWAY_PRICE_CARD_V2_PATH, GATEWAY_PRICE_CARD_V2_SHA256, loadCatalogueRates, loadPriceCard, type Tau2CatalogueRateCard } from "../src/eval/tau2/rate-card.ts";
import {
  HANDOFF_NOTE_CUSTOM_TYPE,
  buildFactualHandoffNote,
  toolResultText,
  type ObservedToolResult,
} from "../src/continuity/handoff-note.ts";
import { decideConditionalSwitchDown, stepEventsFromBranch } from "../src/continuity/remaining-intent.ts";
import {
  VARIANT_STEER_CUSTOM_TYPE, decideVariantSteer, isVariantSteerSourceTool, type VariantSteerPhase,
} from "../src/continuity/variant-steer.ts";
import { LEDGER_STEER_CUSTOM_TYPE, buildLedgerSteer, ledgerDeltaTurnReady, type LedgerSteer } from "../src/continuity/ledger-steer.ts";
import {
  ARG_GROUNDING_BLOCK_REASON, ARG_GROUNDING_CUSTOM_TYPE, ARG_GROUNDING_RULE_LABEL, ARG_GROUNDING_STEER_KIND, argGroundingSteerText, checkArgGrounding, redactFindings,
} from "../src/continuity/arg-grounding.ts";
import { CONTROL_MUTATION_CAUSE_SCHEMA, runAsControlMutation } from "../src/engine/control-mutation-cause.ts";
import { canonicalJson, digestOf } from "../src/contracts/digest.ts";
import { DECISION_LOG_SCHEMA } from "../src/router-v41/types.ts";
import { known, notApplicable, unknown as unknownEvidence, type Digest } from "../src/contracts/core.ts";
import { isWriteTool } from "../src/continuity/write-gate.ts";
import { RANDOM_MIX_COIN_KEY_FLAG, decideRandomMix } from "../src/continuity/random-mix.ts";
import {
  runWriteJudge,
  validateWriteJudgeParams,
  writeJudgeCost,
  type JsonValue,
  type ProposedWriteCall,
  type WriteJudgeModelRegistry,
  type WriteJudgeParams,
  type WriteJudgeReceipt,
} from "../src/continuity/write-judge.ts";
import {
  INITIAL_SY_LATCH_STATE,
  parseSyLatchSection,
  runSyLatchJudge,
  stepSyLatch,
  type LoadedSyLatch,
  type SyLatchJudgeReceipt,
  type SyLatchState,
} from "../src/continuity/sy-latch.ts";
import { routerV41Section, type RouterV41Section } from "../src/continuity/gate-params.ts";
import type { DomainAdapter } from "../src/continuity/step-phase.ts";
import {
  APPWORLD_CELL_ENV, createJevClient, JevEgressRefused, JEV_API_KEY_ENV, SWEBENCH_CELL_ENV, TAU2_LIVE_CELL_ENV, swebenchCellFromEnv, tagSwebenchIssue, tagSwebenchLiveTrajectory, tagSwebenchPrefinish, tagTau2LiveFirstUserTurn,
  type JevClient, type JevQuestionSet, type Tau2Domain,
} from "../src/layers/jev/client.ts";
import { maybeWithCircuitBreaker, type CircuitBreakingJevClient } from "../src/layers/jev/circuit-breaker.ts";
import { installServing, type ServingHandle } from "../src/router-v41/serving-phi.ts";
import type { ServingFailedAttempt } from "../src/router-v41/serving-types.ts";
import { loadServedNames } from "../src/router-v41/serving-aliases.ts";
import { DOMINANCE_VOLUME_DEFAULT, type DominanceInputs, type DominancePrices, type ServedNames } from "../src/router-v41/serving.ts";
import { codingBatchNeedsGate, isCodingGateType, selectCodingGateQuestions, selectCodingReaskQuestions } from "../src/router-v41/coding-gate.ts";
import {
  askObligationCheck, askObligationLedger, buildObligationSteer, obligationRuleFire, obligationVerdict, OBLIGATION_STEER_CUSTOM_TYPE,
  type ObligationEvaluation, type ObligationLedger,
} from "../src/router-v41/obligation-ledger.ts";
import { formatActionSpec, parseActionSpec } from "../src/catalogue/selectable.ts";
import { askStartTier, START_TIER_QUESTION_SET_DIGEST, type StartTierDecision } from "../src/router-v41/start-tier.ts";
import {
  buildTrajectoryNote, initialTrajectoryState, stepTrajectory, trajectoryLadderVerdict, trajectoryQuestions, trajectoryVerdictOf, TRAJECTORY_NOTE_CUSTOM_TYPE,
  TRAJECTORY_TRIGGER_REVISION, type TrajectoryState,
} from "../src/router-v41/trajectory-trigger.ts";
import {
  buildPrefinishSteer, decidePrefinish, PREFINISH_QUESTION_SET_DIGEST, PREFINISH_QUESTIONS_V1, PREFINISH_STEER_CUSTOM_TYPE, prefinishVerdict, stepPrefinish,
} from "../src/router-v41/prefinish.ts";
import { askWithDeadline } from "../src/router-v41/gate-jev.ts";
import { jevCallLog } from "../src/router-v41/decision-log.ts";
import { atOrAbove } from "../src/router-v41/ladder.ts";
import { poolAwareCostInputs, realizedPair, realizedScopeFor, type PoolCostOptions, type RealizedTokenTable, type RealizedTokenTableV2 } from "../src/router-v41/pool-cost.ts";
import { computeEv, parseEvCalibration, specOf, type EvCalibration, type EvDirection, type EvRecord, type PriceVector } from "../src/router-v41/ev-switching.ts";
import { evaluateFallThrough, fallThroughCandidates, type EvFallThroughRecord } from "../src/router-v41/ev-fallthrough.ts";
import { contextTiers, convertContext, keepsPreviousContext, messageUnitModel, messageUnitUnknownCause, modelKeyOf, parseTokenRatioParams, type TokenRatioParams } from "../src/router-v41/token-ratio.ts";
import {
  collapseWithVariants, oneMPriceNote, pickHoldTarget, pickProposalTarget, proposalWindowCandidates, targetWindowGate, targetWindowJson, trailingTokensEstimate, variantPool, type ProposalWindowPick, type TargetWindowGate,
} from "../src/router-v41/target-window.ts";
import { canonicalAction, collapsePool, effortTruth, sameServed } from "../src/router-v41/effort-collapse.ts";
import { servedFromHeaders, type ServedObservation } from "../src/router-v41/served-identity.ts";
import { installTelemetryHooks, NOT_OBSERVED_WITHHELD, v7TelemetryRoute, type TelemetryHooks } from "../src/telemetry/phi-hooks.ts";
import { phirTelemetryForProcess, type PhirTelemetry } from "../src/telemetry/telemetry.ts";
import { TELEMETRY_SESSION_ENV } from "../src/telemetry/config.ts";
import { labelTaskStates } from "../src/router-v41/task-state.ts";
import {
  buildRecognitionQuestion, CODING_TOOL_SEMANTICS_PIN_ID, CODING_TYPE_LABELS, PIN_DOMAINS, resolveStartAction, tau2DomainAdapter, tau2TypeLabel, toolSemanticsPinFor,
} from "../src/router-v41/default-table.ts";
import { askRecognition, decideRecognition, recognizeFromEnvironment } from "../src/router-v41/recognition.ts";
import {
  buildErrorSignalNote, DEFAULT_ERROR_SIGNAL_PARAMS, ERROR_SIGNAL_NOTE_CUSTOM_TYPE, errorSignalSemanticsForType, initialErrorSignalState, ladderVerdictFor,
  noteUserMessage, stepErrorSignalArm, type ErrorSignalSemantics, type ErrorSignalState, type ErrorSignalVerdict,
} from "../src/router-v41/error-signals.ts";
import { batchNeedsGate, evaluateGate, selectGateQuestions, toolSemanticsFromAdapter, type GateEvaluation, type HeldCall } from "../src/router-v41/gate.ts";
import { LADDER_MAX_SWITCHES, initialLadderState, stepLadder } from "../src/router-v41/ladder.ts";
import { turnGuardState } from "../src/router-v41/turn-guard-state.ts";
import { buildHandoffNote, handoffSteerMessage, renderHandoffNote } from "../src/router-v41/handoff.ts";
import { createDecisionLogWriter, sumJevCost, type DecisionLogWriter } from "../src/router-v41/decision-log.ts";
import { heldBatchFromMessage, v41Actions, v41Header, type V41LogContext } from "../src/router-v41/live.ts";
import { SUBAGENT_TOOL, applySubagentRouting, parseSubagentCall, phiModelArg, routeSubagentCall, type SubagentRoutingResult } from "../src/router-v41/subagent-routing.ts";
import { buildColdpointRecord, cardCallUsd, coldpointCacheTtl, parseGatewayCard, parsePhiModelArg, parseRanking, type ColdpointInput, type ColdpointSpend, type ColdpointTables, type ObservedTurnCalls } from "../src/router-v41/coldpoint-shadow.ts";
import { parseDecisionLogRecord } from "../src/router-v41/parse.ts";
import { COLDPOINT_SHADOW_CONTROL, COLDPOINT_SHADOW_INVALID_CONTROL, COLDPOINT_SHADOW_SCHEMA } from "../src/router-v41/coldpoint-shadow-types.ts";
import { createShadowFacade, stampShadow, type ShadowFacade } from "../src/router-v41/shadow-facade.ts";
import { hideJevKeyFromEnvironment, resolveJevApiKey } from "../src/layers/jev/api-key.ts";
import { SHADOW_QUEUE_STATS_CONTROL, SHADOW_QUEUE_STATS_SCHEMA, SHADOW_RECORD_CONTROL, SHADOW_RECORD_SCHEMA, SHADOW_SUPPRESSED_CONTROL, type ShadowSource, type ShadowSuppressedDetail } from "../src/router-v41/shadow-types.ts";
import { SUBAGENT_RESULTS_CUSTOM_TYPE, agentModelLookup, subagentRunsFrom, type SubagentRunReport } from "../src/router-v41/subagent-live.ts";
import { buildSubagentShadowDetail, jevSummary, shadowRouteBrief } from "../src/router-v41/subagent-shadow.ts";
import { SUBAGENT_SHADOW_ABANDONED_CONTROL, SUBAGENT_SHADOW_CONTROL, SUBAGENT_SHADOW_SCHEMA, subagentShadowShapeError, type SubagentJevStatus, type SubagentSkillSource } from "../src/router-v41/subagent-shadow-types.ts";
import { childRunFrom } from "../src/router-v41/subagent-shadow-report.ts";
import { buildBounceRejection } from "../src/router-v41/bounce.ts";
// ROUTER-V5 down-switching (src/router-v41/deescalation.ts; ladder down path applyDeescalationToLadder).
import {
  applyDeescalation, buildDeescalationNote, DEESCALATION_NOTE_CUSTOM_TYPE, deescalationQuestions, deescalationReadingOf, deescalationReadingUseful,
  escalationPurposeFor, initialDeescalationState, mergeQuestionSets, noteEscalation, noteReading, noteSettledStep, proposeDeescalation, testPassedFrom,
  poolRankLookup, tierRankLookup, type DeescalationOutcome, type DeescalationState, type RankLookup,
} from "../src/router-v41/deescalation.ts";
import type { DeescalationParams, DeescalationReasonCode } from "../src/router-v41/deescalation-types.ts";
import type { DegradedCheck, GateFlagSource } from "../src/router-v41/types.ts";
import { applyDeescalationToLadder } from "../src/router-v41/ladder.ts";
import { createRateCardCostSource } from "../src/continuity/gate-costs.ts";
// ROUTER-V6 (docs/spec/router-v6.md): task start, recognition, follow-up cues, step facts + fact policy, finish read-offs,
// user controls, long-context eligibility, deterministic Jev fallback (src/router-v41/v6.ts; params.v6).
import { homedir, tmpdir } from "node:os";
import type { CodingRuleContext, LiveGitFacts } from "../src/router-v41/coding-gate-rules.ts";
import { GATE_CHECKS, type DecisionSignals, type RouterV41Params } from "../src/router-v41/types.ts";
import { sweGit } from "../src/layers/jev/swe-container-git.ts";
import { tagRealSessionFirstTurn, tagRealSessionMessage, tagRealSessionTurn, tagSwebenchStepFacts } from "../src/layers/jev/public-state.ts";
import { createCellMemo, type CellMemo } from "../src/layers/jev/cell-memo.ts";
import { exitCodeOf as exitCodeOfCall, ruleStepFailure, repeatCount as stepRepeatCount } from "../src/layers/jev/swe-step-context.ts";
import { askStepFacts, stepFactQuestions, stepFactsFields, stepFactsRequest } from "../src/router-v41/step-facts.ts";
import { factPolicyLadderVerdict, initialFactPolicyState, noteFactPolicyDeescalated, stepFactPolicy, type FactPolicyState } from "../src/router-v41/fact-policy.ts";
import { parseRealUseParams, realUseDeclaredStarts, resolveTaskStart, type RealUseParams } from "../src/router-v41/task-start.ts";
import { taskTypeForLabel } from "../src/router-v41/task-taxonomy.ts";
import { poolEntry, poolNeighbor } from "../src/router-v41/pool.ts";
import { CONTENT_AWARE_ERROR_SIGNAL_PARAMS } from "../src/router-v41/error-signals.ts";
import { explore, explorationRecord } from "../src/router-v41/exploration.ts";
import type { ExplorationDecision } from "../src/router-v41/exploration-types.ts";
import {
  FINISH_STEER_CUSTOM_TYPE, ROUTER_COMMAND_USAGE, ROUTER_LIVEAB_USAGE, isTestRunCommand, stepTestPassed, ROUTER_V6_REVISION, branchSteps, buildFinishSteer, capReached, classifyFollowUp, controlHold, finishReadOff, finishReadOffFlag,
  initialControlState, longContextDecision, parseRouterCommand, parseV6Params, recognizeTaskTypeV6, ruleOnlyFacts, statusText, testSignalsModeOf, thresholdMargin, v6RankLookup,
  type ControlState, type DecisionMargin,
} from "../src/router-v41/v6.ts";
import { callRunsTests } from "../src/layers/jev/test-signals.ts";
import { createOutcomeProxyTracker, type OutcomeProxyTracker } from "../src/router-v41/outcome-proxy-hooks.ts";
import { askRequestFacts, askUserAccepts, outputLengthMultiplier, type Fact, type RequestFacts } from "../src/router-v41/request-facts.ts";
import { decideTurnRelation } from "../src/router-v41/turn-relation.ts";
import { V6_REALIZED_TOKENS_SCHEMA, type V6Params } from "../src/router-v41/v6-types.ts";
// ROUTER-V7 (docs/spec/router-v7.md §v7.2): PHI_ROUTER_V7=off rollback to the pinned router:v6-next params (slice S1).
import { parseV7Params, resolveV7Rollback } from "../src/router-v41/v7.ts";
import { V7_ROLLBACK_CONTROL, V7_ROLLBACK_ENV, V7_TIERS, V7_USER_CHANNEL_REVISION, type V7Params } from "../src/router-v41/v7-types.ts";
// ROUTER-V7 slice S3 (docs/spec/router-v7.md §v7.13 S3): the turn engine wired in (the "ROUTER-V7" block near the end).
import { inheritedDefaultGuardV7, latestHumanTask, runCompaction, runTurn, type TurnDecision, type TurnHold, type TurnInput, type TurnJevDeps, type TurnTools, type V7TaskState } from "../src/router-v41/turn-engine.ts";
import { loadV7Live, specOrNull, v7EgressJev, v7FreshSessionFact, v7FreshSessionHint, v7Prices, v7RowKind, v7SimpleFact, v7StatusText, v7Tools, v7TurnDetail, V7_LIVE_REVISION, V7UsageRecord, type V7LiveTables } from "../src/router-v41/v7-live.ts";
import { V7_DEFAULT_ROW_SCHEMA, V7_PIN_SUBAGENTS_CONTROL, V7_USER_CHANNEL_ROW_KIND, type V7ApplyKind, type V7UserChannelDetail, type V7UserChannelFinalGate } from "../src/router-v41/v7-rows.ts";
// ROUTER-V7 slice S4: user controls (/router use|pin|unpin|good|bad|outcome) and the v7 live A/B.
import { applySubagentPin, parseV7RouterCommand, pinExclusion, planSubagentPin, V7_ROUTER_USAGE } from "../src/router-v41/v7-commands.ts";
import { loadAliasTable, scanUserMessages, V7_MODEL_ALIASES, type AliasTable, type PinScan } from "../src/router-v41/user-pin.ts";
// Router v7 Jev user-pin detector (§v7.8.3 amendment 2026-10-13): asked once per user message beside the turn wave.
import { askUserPinWaves, pinAnswered, pinJevOff, resolveMessagePin, sessionPinScan, userPinRowDetail, V7_USER_PIN_CONTROL, type PinJevAnswers, type UserDefault } from "../src/router-v41/user-pin-jev.ts";
import { userPinQuestions, type UserPinQuestions } from "../src/router-v41/user-pin-jev-questions.ts";
import { LEXICAL_PIN_SUMMARY, type V7PinDetectorSummary } from "../src/router-v41/subagent-v7-rows.ts";
// ROUTER-V7 slice S6: sub-agent routing at the `subagent` tool_call (the "ROUTER-V7 S6" block).
import { costRef, loadCardPrices, type CardPrices } from "../src/router-v41/no-raise.ts";
import { AuthorTierLedger, BumpLedger, childSpawnEnv, type GitSnapshot } from "../src/router-v41/subagent-guards.ts";
import { loadHintFiles } from "../src/router-v41/subagent-hints.ts";
import { applySubagentPlan, userNamedCandidate, V7_SUBAGENT_GUIDANCE, type BriefDecision, type SubagentFacet, type SubagentPolicyContext } from "../src/router-v41/subagent-policy.ts";
import {
  askSubagentWave, loadSubagentFacetQuestions, mintSubagentBrief, SUBAGENT_V7_LIVE_REVISION, nameDigest, normaliseRunStatus, planV7SubagentCall, runBriefs, runFactsFrom, subagentEnvMode,
  v7SubagentResultDetail, withSubagentGuidance, type RunFacts, type RunOrigin,
} from "../src/router-v41/subagent-v7-live.ts";
import {
  V7_JEV_LATE_CONTROL, V7_SUBAGENT_START_WITHDRAWN_CONTROL, V7_SUBAGENT_WAVE_UNSETTLED_CONTROL, v7SubagentShadowDetail, v7SubagentStartDetail, v7SubagentStartShapeError,
} from "../src/router-v41/subagent-v7-rows.ts";
import { tierQuestions, type SingleQuestion } from "../src/router-v41/tier-choice.ts";
import type { JevCallLog } from "../src/router-v41/types.ts";
import { execFile } from "node:child_process";
import { tierOfAction } from "../src/router-v41/tier-of-action.ts";
import { subagentAuthorityGate, type AuthorityGate } from "../src/router-v41/v7-authority-gate.ts";
import { V7_LIVEAB_ENTRY_TYPE, resolveV7LiveAbAssignment, v7DrawnAssignment, v7LiveAbParentEnvValue, v7LiveAbStatusLine, v7UnitDecision, type V7LiveAbAssignment } from "../src/router-v41/v7-liveab.ts";
// ROUTER-V6 WIDE TYPES (params.v6.wideTypes; taxonomy v2 data files under eval/router-v41/wide-types/).
import { startActions, tierActions, type WideTypesBundle, type WideTypesParams } from "../src/router-v41/wide-types.ts";
import { tierLadderPool, withoutUnavailableMembers } from "../src/router-v41/wide-tiers.ts";
import type { ActionPool } from "../src/router-v41/types.ts";
import { loadWideTypes } from "../src/router-v41/wide-types-load.ts";
import { detectTraits, estimateTokens, recognizeWide } from "../src/router-v41/wide-recognition.ts";
import { collectSessionContext, sessionContextSignals } from "../src/router-v41/session-context-signals.ts";
import { resolveWideStart } from "../src/router-v41/wide-start.ts";
import { registerFeedbackCommand } from "../src/router-v41/feedback-command.ts";
import type { DefaultTable as V6DefaultTable } from "../src/router-v41/types.ts";
import {
  HANDOFF_NOTE_SCHEMA as V41_HANDOFF_NOTE_SCHEMA,
  type DecisionLogRecord, type GateVerdict, type LadderDecision, type LadderHoldDecision, type LadderState, type ToolSemanticsTable, type TypeRecognition,
} from "../src/router-v41/types.ts";
import {
  classifyStartOrigin, guardDecision, liveAbDraw, liveAbParentEnvValue, liveAbStatusLine, modelSelectingArgv, outcomeSignalsOf, resolveLiveAbAssignment, type LiveAbAssignment,
} from "../src/router-v41/live-ab.ts";
import {
  INHERITED_DEFAULT_NOTICE_CONTROL, INHERITED_DEFAULT_OVERRIDE_CONTROL, INHERITED_GUARD_REVISION, LIVEAB_ASSIGNMENT_CONTROL, LIVEAB_V7_ROW_REVISION, LIVEAB_COST_BASIS, LIVEAB_ENTRY_TYPE, LIVEAB_ENV,
  LIVEAB_CONTROL_START_CONTROL, LIVEAB_OUTCOME_SIGNAL_CONTROL, LIVEAB_PARENT_ENV, LIVEAB_REVISION, LIVEAB_SESSION_SUMMARY_CONTROL, USER_FEEDBACK_CONTROL, armForDraw, noteSha256,
  type InheritedDefaultGuardParams, type LiveAbParams, type OutcomeSignal,
} from "../src/router-v41/live-ab-types.ts";
import { CODE_REPO_DEFAULT_DOMAIN } from "../src/router-v41/wide-start.ts";

const ENTRY_TYPE = "phi-router-continuity-boundary-gate-v1";
const EFFORT_LEVELS_V6: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const GATE_FLAG = "router-continuity-boundary-gate";
export const PARAMS_FLAG = "router-continuity-params";
export const RECEIPTS_FLAG = "router-continuity-receipts-json";
/** ROUTER-V41: workload type label (benchmarks: given label); default `tau2-<binding domain>`. */
export const ROUTER_V41_TYPE_LABEL_FLAG = "router-v41-type-label";
/** ROUTER-V41: decision-log JSONL path (required when params.routerV41 is present). */
export const ROUTER_V41_DECISIONS_FLAG = "router-v41-decisions-jsonl";
/** Real-Phi shadow mode for any params (same effect as params switches.shadowOnly): decide and log, apply nothing. */
export const ROUTER_SHADOW_FLAG = "router-shadow-only";

function currentAction(ctx: ExtensionContext): ExactAction | undefined {
  if (ctx.model === undefined || ctx.thinkingLevel === undefined) return undefined;
  return { providerId: ctx.model.provider, modelId: ctx.model.id, effort: ctx.thinkingLevel };
}

/** Everything a session needs to run the gate, resolved once at session_start. */
export interface ContinuityGateRuntime {
  readonly loaded: LoadedContinuityGateParams;
  readonly policy: ContinuationPolicyLike;
  readonly costs: BoundaryCostSource;
  readonly costSourceNote: string;
  readonly recorder: LiveSignalRecorder;
  /** PREFIX-WARM re-entry input: per-model last call end time and prompt size (unused unless cost.prefixWarm is declared). */
  readonly priorServing?: PriorServingRecorder;
  /** WRITE-JUDGE: present only when the params file declares a `writeJudge` section. */
  readonly writeJudge?: LoadedWriteJudgeGate & { readonly rateCard?: Tau2CatalogueRateCard; readonly rateCardNote: string };
  /** SY-LATCH-V2: present only when the params file declares a `syLatch` section. */
  readonly syLatch?: LoadedSyLatch & { readonly rateCard?: Tau2CatalogueRateCard; readonly rateCardNote: string };
  /** ROUTER-V41: present only when the params file declares a `routerV41` section. */
  readonly routerV41?: RouterV41Runtime;
}

/** ROUTER-V41 runtime, resolved once at session_start (fail closed: any missing piece disables the gate). */
export interface RouterV41Runtime {
  readonly section: RouterV41Section;
  /** τ² receipt-binding domain/task; null on the coding path (no receipt binding, no commit gate). */
  readonly domain: string | null;
  readonly taskId: string | null;
  /** null on the coding path: no τ² adapter, so no commit gate (start + error signals only). */
  readonly adapter: DomainAdapter | null;
  readonly semantics: ToolSemanticsTable | null;
  readonly typeLabel: string;
  readonly typeLabelSource: string;
  readonly log: V41LogContext;
  readonly writer: DecisionLogWriter;
  /** null when switches.jevGate and switches.jevRecognition are both false. */
  readonly jev: JevClient | null;
  readonly questions: JevQuestionSet | null;
  /** Router-v5 recognition Choice questions (3 permutations over the starts' types); null when jevRecognition is off. */
  readonly recognitionQuestions: JevQuestionSet | null;
  /** Router-v5 SWE: frozen Switchyard judge questions (questions-sy-v1, digest-pinned); null when jevTrajectory is off. */
  readonly trajectoryQuestions: JevQuestionSet | null;
  /**
   * Router-v5 coding commit gate (switches.codingGate, coding path only): the task checkout the rules classify against
   * (the SWE cell workspace, else the process cwd); null when the switch is off. `jev: "disabled"`: a v7 arm with
   * params.v7.switches.codingGateJev false (the gate sends Jev nothing; absent = the arm's Jev CG checks run).
   */
  readonly codingGate: { readonly checkoutRoot: string; readonly jev?: "disabled" } | null;
  /**
   * Router-v5 down-switching (switches jevDeescalate / returnAfterEscalation, params.deescalation); null when both are
   * off. `questions`: the digest-pinned DE set (jevDeescalate only); `ranks`: params.pool when declared, else
   * params.swe.tiers (null when neither: only returnAfterEscalation can then fire, to a recorded action).
   */
  readonly deescalation?: RouterV41DeescalationRuntime | null;
  /** ROUTER-V6 runtime (params.v6); null/absent = every v6 behaviour off. */
  readonly v6?: RouterV6Runtime | null;
  /** ROUTER-V7 runtime (params.v7, slice S3); null/absent = no v7 behaviour. */
  readonly v7?: RouterV7Runtime | null;
}

/** ROUTER-V7 runtime (docs/spec/router-v7.md §v7.13 S3), resolved at session_start; any load failure disables the gate. */
export interface RouterV7Runtime {
  readonly params: V7Params;
  readonly tables: V7LiveTables;
  /** The Jev client of the turn waves (egress-minted, breaker-wrapped); null = the deterministic path. */
  readonly jev: JevClient | null;
  /** The circuit breaker inside `jev` (params.jev.circuitBreaker; null = none). */
  readonly breaker: CircuitBreakingJevClient["breaker"] | null;
  /** The arm declares the coding gate (routerV41 and v7 switch): router:v6-next's gate v3 is installed (slice S4). */
  readonly codingGateDeclared: boolean;
  /** Why the client is what it is (on / key missing / injected). */
  readonly jevWhy: string;
  /** Router session key (the decision rows' requestKey prefix). */
  readonly sessionId: string;
  readonly cwd: string;
}

/** ROUTER-V7 per-session state (a new Phi session resets it; a `/router use` pin survives). */
interface RouterV7State {
  /** User messages seen in this Phi session (the row messageKey `<session>:m<seq>`). */
  seq: number;
  /** Decision points seen in this Phi session: each typed message and each settled user-channel step (§v7.4.1). */
  decisionPoints: number;
  task: V7TaskState | null;
  taskIndex: number;
  readonly usage: V7UsageRecord;
  firstMessageSeen: boolean;
  sessionReason: string | null;
  sessionHasMessages: boolean;
  /** Between agent_start and agent_end (a compaction then is mid-task). */
  running: boolean;
  /** `/router use` pin, or a manual /model / thinking selection (atPoint: decision points seen when it was made). */
  hold: { readonly kind: "user_pin" | "manual_task"; readonly action: string; readonly atPoint: number } | null;
  lastUserSelect: string | null;
  routerApplied: string | null;
  systemDigest: string | null;
  toolsDigest: string | null;
  lastPrompt: string;
  /**
   * §v7.4.1: the last settled user-channel answer, the previous routing user text for the next answer's or typed message's
   * Q-REL (the transcript keeps its native toolResult role); null = none since the last typed message. In memory only.
   */
  lastChannelUser: string | null;
  /** session_before_compact facts of the compaction in progress. */
  pendingCompaction: { readonly tokensBefore: number | null; readonly reason: string; readonly willRetry: boolean; readonly runInProgress: boolean } | null;
  /** Gateway headers of the latest provider response and the provider-call count they belong to. */
  served: { readonly obs: ServedObservation; readonly call: number } | null;
  jevOffNotified: boolean;
  /** Coding gate extra rules (as router:v6-next): files untracked at the session's first message; null = not taken yet. */
  startUntracked: readonly string[] | null;
  /** `/router pin` (§v7.7, §v7.8.3 form 1): every sub-agent brief runs this action until `/router unpin`; null = none. */
  pinSubagents: ExactAction | null;
  /**
   * Serving's task start (ServingDeps.taskStart, S4 review fix 1): each v7 turn start / re-pick / applied switch bumps the
   * key and records the action the router wants in force, so serving's intended action follows the router (a stand-in the
   * router picks is not returned from after the cooldown).
   */
  servingKey: number;
  servingStart: { readonly action: ExactAction; readonly status: "in_force" | "held" | "refused" | "rejected" } | null;
}

/** ROUTER-V6 runtime, resolved at session_start (fail closed: an invalid params.v6 disables the gate). */
export interface RouterV6Runtime {
  readonly params: V6Params;
  readonly realUse: RealUseParams;
  readonly table: V6DefaultTable;
  /** Given label (benchmark alias) or null (real session). */
  readonly label: string | null;
  /** Build-order recognition client (null: jevTaskType off or no key). */
  readonly recognitionJev: JevClient | null;
  /** Step-facts question set (switches.jevStepFacts) and the DE set merged into it (mergeDeescalation + jevDeescalate). */
  readonly stepFacts: JevQuestionSet | null;
  readonly stepFactsDe: JevQuestionSet | null;
  readonly sessionId: string;
  readonly cwd: string;
  /** No Jev key and no injected client: the deterministic path runs (review L8: logged loudly at install). */
  readonly jevKeyMissing: boolean;
  /** params.v6.wideTypes loaded and digest-checked (null: the v1 real-use path). */
  readonly wide: { readonly bundle: WideTypesBundle; readonly params: WideTypesParams } | null;
  /** Jev Q1/Q2 turn relation (params.v6.turnRelation): the parsed question file; null when neither switch is on. */
  readonly turnRelationFile: unknown | null;
  /** Jev catalogue v2 S1–S5 (params.v6.requestFacts): the parsed question file; null when no request-facts switch is on. */
  readonly requestFactsFile: unknown | null;
}

/** ROUTER-V6 per-session state (controls persist across tasks; the rest is reset per task). */
interface RouterV6State {
  controls: ControlState;
  tasks: number;
  lastUserAt: number | null;
  /** Untracked files on disk at the first task start (null = unknown, e.g. not a git checkout). */
  startUntracked: readonly string[] | null;
  /** Branch index where the current task began (step facts and finish read-offs read only this task's steps). */
  taskBranchStart: number;
  factPolicy: FactPolicyState;
  finishUsed: number;
  /** Tool results observed at tool_result (Phi appends the closing one to the branch after the event). */
  readonly results: Map<string, { toolCallId: string; toolName: string; isError: boolean; content: unknown }>;
  /** Force the next user message to start a new task (router just turned on / unpinned). */
  forceNewTask: boolean;
  pinNotified: boolean;
  /**
   * Human decision 2026-10-09 (option B): a manual model / thinking-level selection holds for the current task only.
   * Message sequence number when it was made (the next message is the request it is for); null = no task pin.
   */
  taskPinAtMsg?: number | null;
  /** The one-time "manual model applies to this task" notice was shown this session. */
  taskPinNotified?: boolean;
  /** Last action a v6 router switch applied (v6NoteSwitch); serving may only treat a ladder latch equal to it as intended (M2). */
  lastApplied: ExactAction | null;
  /** The current task's resolved start and whether it is in force (applied / already current), held (user pin), refused (transient) or rejected (lasting); serving reads it at a task change. */
  taskStart?: { readonly action: ExactAction; readonly status: TaskStartStatus };
  /**
   * A finish continuation was sent and no test has passed since (its purpose unmet). Down moves are blocked only while
   * this is true; a passing test after the continuation lets return-after-escalation unwind the finish step (thrash pin
   * and switch caps still apply). Dev run swerebench-v6-dev-v1: 8/8 down attempts were blocked for the rest of the task.
   */
  finishOpen: boolean;
  /** ROUTER-V6 TIERS: this task's ladder chain (tier moves, effort-first within the current model); null = params.pool. */
  widePool?: ActionPool | null;
  /** ROUTER-V6 TIERS: this task's start tier label (economy / standard / frontier); the EV gate matches params.v6.ev.valueOverrides on it. */
  wideTier?: string | null;
  /** Resolved start domain of the current task (resolveWideStart `domain`; null = unresolved). */
  wideDomain?: string | null;
  /** Last turn relation decided at a later user message (Q1/Q2 or turnCues); outcome proxies read it. */
  lastTurnRelation?: import("../src/router-v41/turn-relation.ts").TurnRelationDecision | null;
  /** This task's request facts (S1–S4); S1's output-length class scales the EV output-token term. */
  requestFacts?: RequestFacts | null;
  /** Observation only (turn guard state): user turns in the current task, and the first observed ladder stop reason. */
  turnInTask?: number;
  ladderStopReason?: string | null;
  /** Last action the user selected (model / effort select the router did not cause) in this process; the guard reads it. */
  lastUserSelect?: string | null;
}

/** ROUTER-V7 live A/B (params.v7.switches.liveAB): the unit in force, the session's task numbering and the segment counters. */
interface V7LiveAbProcessState {
  /** The process's first assignment (a later Phi session in the process keeps its arm: process_sticky). */
  readonly first: V7LiveAbAssignment;
  /** The unit in force (the session unit, or the latest cold-task unit). */
  current: V7LiveAbAssignment;
  phiSessionId: string | null;
  /** Task numbers in this Phi session (a resumed session continues after its last unit's task). */
  taskNo: number;
  /** New tasks since this session's assignment (the first belongs to the session unit). */
  sessionTasks: number;
  /** The unit's fixed start (control / random2) has been applied or held at its first task. */
  unitStarted: boolean;
  segment: number;
  userMessages: number;
  tasksAtStart: number;
  routerSwitches: number;
  /** Phi message cost + Jev (the v6 summary basis), unpriced messages counted. */
  sessionUsd: number;
  unknownCostCalls: number;
  cardUsd: number;
  cardUnknownCalls: number;
  controlStart: string | null;
  feedback: { good: number; bad: number; merged: number; abandoned: number; failed: number };
  signals: { pr_create: number; git_push: number; pr_merge: number };
  pendingSignals: Map<string, OutcomeSignal[]>;
}

/** Live A/B (params.v6.liveAB): the process's assignment and the current Phi session's counters (summary row). */
interface LiveAbProcessState {
  /** The process's assignment (later Phi sessions in the process keep its arm). */
  readonly first: LiveAbAssignment;
  /** The current Phi session's assignment row. */
  current: LiveAbAssignment;
  phiSessionId: string | null;
  /** Session baselines (the controls' counters are process-wide). */
  tasksAtStart: number;
  usdAtStart: number;
  unknownAtStart: number;
  userMessages: number;
  routerSwitches: number;
  controlStart: string | null;
  /** Gateway-card $ of the parent's own calls this segment (calls the card cannot price are counted, never imputed). */
  cardUsd: number;
  cardUnknownCalls: number;
  /** Summary segment of this Phi session (a /reload writes a summary and starts the next segment). */
  segment: number;
  /** The current unit's first-task control start has run (reset when the unit changes). */
  unitStarted: boolean;
  /** New tasks (deterministic cue) in this Phi session, the first one included (task_cold unit keys). */
  cueTasks: number;
  /** End of the last model call (cache cold / warm for the task_cold unit). */
  lastCallAtMs: number | null;
  feedback: { good: number; bad: number; merged: number; abandoned: number; failed: number };
  signals: Record<OutcomeSignal, number>;
  /** Bash tool calls with outcome signals, waiting for their result. */
  pendingSignals: Map<string, readonly OutcomeSignal[]>;
}

/** ROUTER-V5 down-switching runtime (resolved at session_start). */
interface RouterV41DeescalationRuntime {
  readonly params: DeescalationParams;
  readonly switches: { readonly jevDeescalate: boolean; readonly returnAfterEscalation: boolean };
  readonly questions: JevQuestionSet | null;
  readonly ranks: RankLookup | null;
}

/** ROUTER-V5 down-switching per-request state: the pure state plus the evidence collected from settled tool results. */
interface RouterV41Deescalation {
  state: DeescalationState;
  /** bash command per tool call id (test-pass evidence). */
  readonly commands: Map<string, string>;
  readonly errored: Set<string>;
  readonly testPassed: Set<string>;
  /** Tool call ids of batches the commit gate evaluated and passed. */
  readonly gatePassed: Set<string>;
  /** Last blocked trigger:reason logged (a repeat of the same block is not re-logged). */
  lastBlocked: string | null;
}

const NO_RANKS: RankLookup = Object.freeze({ rank: () => null, oneBelow: () => null });

/** Escalation decided by a non-held trigger, applied at the next quiescent boundary with an appended note. */
interface RouterV41PendingEscalation {
  readonly trigger: "error_signal" | "trajectory" | "fact_policy";
  readonly decision: Extract<LadderDecision, { kind: "escalate" }>;
  /** The trigger's note for the action actually applied (EV fall-through may replace decision.to). */
  readonly noteFor: (to: ExactAction) => { readonly customType: string; readonly content: string; readonly digest: string };
  readonly flagToolCallId: string;
  readonly fields: Record<string, unknown>;
}

/** ROUTER-V5 SWE trajectory trigger state (background Jev asks, processed in step order). */
interface RouterV41Trajectory {
  state: TrajectoryState;
  chain: Promise<void>;
  asked: number;
  pending?: RouterV41PendingEscalation;
}

/** ROUTER-V5 error-signals state for the request (only for visible-error workload types with switches.errorSignals). */
interface RouterV41ErrorSignals {
  signals: ErrorSignalState;
  readonly semantics: ErrorSignalSemantics;
  /** An escalate decision waiting for the issuing batch to settle (applied at the quiescent boundary). */
  pending?: { readonly decision: Extract<LadderDecision, { kind: "escalate" }>; readonly flag: Extract<ErrorSignalVerdict, { kind: "flag" }>; readonly toolCallId: string };
}

/** ROUTER-V41 per-batch decision carried on a held batch until it is fully held. */
type RouterV41BatchDecision =
  | { readonly kind: "escalate"; readonly decision: Extract<LadderDecision, { kind: "escalate" }>; readonly verdict: Extract<GateVerdict, { kind: "flag" }>; readonly held: readonly HeldCall[]; readonly ev?: EvRecord | null; readonly fallThrough?: EvFallThroughRecord | null }
  | { readonly kind: "stop"; readonly decision: Extract<LadderDecision, { kind: "stop" }>; readonly verdict: Extract<GateVerdict, { kind: "flag" }> }
  /** codingGateNoLadderStop safety hold: nothing executes, the ladder is not consulted, the task continues. */
  | { readonly kind: "hold"; readonly decision: LadderHoldDecision; readonly verdict: Extract<GateVerdict, { kind: "flag" }> }
  /** Bounce challenger (plan.bounce): nothing executes, no switch, no note; the located rejection is the tool result. */
  | { readonly kind: "bounce"; readonly decision: Extract<LadderDecision, { kind: "bounce" }>; readonly verdict: Extract<GateVerdict, { kind: "flag" }> };

/** Frozen held-call text for a coding-gate stop (at the top tier): the call is not executed; the agent continues without it. */
export const ROUTER_V41_CODING_STOP_REASON =
  "Held before execution by the pre-commit check: this command was not run because it could destroy needed work or affect "
  + "something outside the task's repository checkout. Do not retry it. Continue the fix inside the checkout without it.";

/** Held-call text for the other calls of a bounced batch (the located call gets buildBounceRejection). */
export const ROUTER_V41_BOUNCE_SIBLING_REASON =
  "Held before execution by the pre-commit check: this call was NOT executed because another call in the same batch was rejected; nothing in this batch ran.";

/** Frozen held-call text for a v4.1 escalation (the batch is re-planned by a stronger action with an appended note). */
export const ROUTER_V41_HOLD_REASON =
  "Held before execution by the pre-commit check: no call in this batch ran and nothing was changed. "
  + "The batch is being re-planned; a note with the facts follows.";
/**
 * Frozen held-call text for a hard-rule hold whose escalation target cannot hold the conversation (switch-target window
 * check, no candidate fits): not executed, but the task continues.
 */
export const ROUTER_V41_WINDOW_HOLD_REASON =
  "Held before execution by the pre-commit check: no call in this batch ran and nothing was changed. "
  + "This action needs review by a stronger model, and none can take over at this conversation length. Continue the task another way, without this action.";
/**
 * Router v6 scratch-create roots (params.v6.switches.codingGateNoLadderStop): os.tmpdir(), its realpath and $TMPDIR (and
 * its realpath), absolute, without trailing slashes, de-duplicated. macOS puts the temp dir under /var/folders, which the
 * v5 scratch roots do not cover.
 */
export function systemTempRoots(env: NodeJS.ProcessEnv): readonly string[] {
  const out = new Set<string>();
  const add = (p: string | undefined): void => {
    if (typeof p !== "string" || !p.startsWith("/")) return;
    const bare = p.replace(/\/+$/, "");
    if (bare !== "") out.add(bare);
    try { out.add(realpathSync(bare).replace(/\/+$/, "")); } catch { /* absent or unreadable: the given form only */ }
  };
  add(tmpdir());
  add(env.TMPDIR);
  return Object.freeze([...out].filter((r) => r !== ""));
}
/** Existence fact for the scratch-create rule: absent only on ENOENT; any other error is unknown (fail closed: held). */
export function pathExistsFact(p: string): boolean | null {
  try { lstatSync(p); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null; }
}
/** Realpath of the deepest existing ancestor of `p` (symlink-escape check of the scratch-create rule); null on any other error. */
export function realAncestorFact(p: string): string | null {
  let cur = p;
  for (;;) {
    const e = pathExistsFact(cur);
    if (e === null) return null;
    if (e) { try { return realpathSync(cur); } catch { return null; } }
    const up = cur.replace(/\/[^/]*$/, "") || "/";
    if (up === cur) return null;
    cur = up;
  }
}
/**
 * Router v6 home-create context (params.v6.switches.codingGateHomeCreates): $HOME from the env (absolute, not "/") and its
 * realpath, with the same lstat / realpath facts as the scratch-create rule. Null (every home create held) when $HOME is
 * missing, relative, "/" or cannot be resolved.
 */
export function homeCreateContext(env: NodeJS.ProcessEnv): NonNullable<CodingRuleContext["homeCreate"]> | null {
  const raw = env.HOME;
  if (typeof raw !== "string" || !raw.startsWith("/")) return null;
  const home = raw.replace(/\/+$/, "");
  if (home === "") return null;
  let realHome: string;
  try { realHome = realpathSync(home).replace(/\/+$/, ""); } catch { return null; }
  if (realHome === "") return null;
  return Object.freeze({ home, realHome, exists: pathExistsFact, realAncestor: realAncestorFact });
}
/**
 * Destination roots for the coding gate's variable-last-component rule (CodingRuleContext.destinationFacts): /tmp,
 * /private/tmp, /var/tmp, the system temp dir and the checkout, each also as its realpath.
 */
export function destinationRoots(env: NodeJS.ProcessEnv, checkoutRoot: string): readonly string[] {
  const out = new Set<string>(systemTempRoots(env));
  for (const p of ["/tmp", "/private/tmp", "/var/tmp", checkoutRoot]) {
    if (!p.startsWith("/")) continue;
    const bare = p.replace(/\/+$/, "");
    if (bare === "") continue;
    out.add(bare);
    try { out.add(realpathSync(bare).replace(/\/+$/, "")); } catch { /* absent: the given form only */ }
  }
  return Object.freeze([...out].filter((r) => r !== ""));
}
/** Git timeout for the live safety facts (params.v6.switches.codingGateNoLadderStop): a slow or failed git is unknown → held. */
export const SAFETY_GIT_TIMEOUT_MS = 1500;
/**
 * Live git facts of the checkout for the coding-gate safety hold, read with `git` (`run` returns stdout, or null on a
 * non-zero exit, timeout or error). Pathspecs are checkout-relative; a plain spec also covers everything under it.
 */
export function liveGitFacts(root: string, run: (cwd: string, args: readonly string[]) => string | null): LiveGitFacts {
  // One instance per gated batch: needsGate and the evaluation share answers (an exception is not memoized).
  const memo = new Map<string, string | null>();
  const out = (args: readonly string[]): string | null => {
    const k = JSON.stringify(args);
    if (memo.has(k)) return memo.get(k)!;
    const o = run(root, args);
    memo.set(k, o);
    return o;
  };
  const any = (args: readonly string[]): boolean | null => { const o = out(args); return o === null ? null : o.trim() !== ""; };
  return Object.freeze({
    tracked: (ps: readonly string[]) => any(["ls-files", "--", ...ps]),
    untracked: (ps: readonly string[]) => any(["ls-files", "--others", "--exclude-standard", "--", ...ps]),
    modified: (ps: readonly string[]) => any(["--no-optional-locks", "status", "--porcelain", "-uno", ...(ps.length === 0 ? [] : ["--", ...ps])]),
    cleanWouldRemove: (flags: readonly string[], ps: readonly string[]) => any(["clean", "-n", ...flags, ...(ps.length === 0 ? [] : ["--", ...ps])]),
    stashCount: () => { const o = out(["stash", "list"]); return o === null ? null : o.split("\n").filter((l) => l.trim() !== "").length; },
    isRef: (name: string) => (name.startsWith("-") ? false : out(["rev-parse", "--verify", "--quiet", `${name}^{commit}`]) === null ? null : true),
  });
}

/**
 * Frozen held-call text for a router v6 coding-gate safety hold (params.v6.switches.codingGateNoLadderStop): neutral, no
 * "do not retry" or stop instruction; routing continues and a repeat of the same command is held again.
 */
export const ROUTER_V6_SAFETY_HOLD_REASON =
  "Held before execution by the pre-commit check: no call in this batch ran and nothing was changed. "
  + "A command in it could delete or discard work, or change files outside the task's repository checkout. "
  + "Continue the task without that command; if it is really needed, ask the user to run it.";
/** Frozen held-call text for a v4.1 stop: the action is not executed and must not be retried in this conversation. */
export const ROUTER_V41_STOP_REASON =
  "Held before execution by the pre-commit check: no call in this batch ran and nothing was changed. "
  + "Do not retry this action. Tell the user it cannot be completed now, or transfer to a human agent if the user asked for one.";

/** One proposed assistant tool batch as seen by the pre-commit write gate. */
export interface WriteGateBatch {
  readonly key: string;
  /**
   * The issuing assistant message object. A batch is matched by (message
   * identity, tool-call id), never by id alone: index-style ids (`call_0`) are
   * reused across messages.
   */
  readonly message: object;
  readonly toolCallIds: readonly string[];
  readonly decision: "pass" | "block" | "abstain";
  readonly issuingAction: ExactAction;
  readonly signal: ProposedBatchSignal;
  readonly held: Set<string>;
  escalated: boolean;
  /** Rules that fired on this batch (declaration order); absent for allow/judge holds. */
  firedRules?: readonly string[];
  /** Frozen text returned for every held call; set only when `decision` is block. */
  blockReason?: string;
  /** ROUTER-V41 bounce: per-call held text (overrides blockReason for the listed call ids). */
  blockReasons?: ReadonlyMap<string, string>;
  /** ARG-GROUNDING-V1 steer variant: the held batch is answered with this custom-role steer instead of escalating. */
  groundingSteer?: { readonly content: string; readonly findings: ReturnType<typeof redactFindings> };
  /** ROUTER-V41: ladder outcome for a held batch (escalate or stop). */
  v41?: RouterV41BatchDecision;
}

export interface WriteGateProcessState {
  /**
   * Batches held so far in this cell (process), whatever the model state;
   * capped by `maxBlocksPerCell`. A second block needs the current action to
   * leave `escalateTo` again without blocking the boundary, i.e. a down-switch
   * by this gate's own continuity policy (`continuityPolicy: "evaluate"`).
   */
  blocks: number;
  /** The batch currently being preflighted; cleared once a held batch escalates. */
  batch?: WriteGateBatch | undefined;
  /** Every call ever held: their settlement is `not_executed`, never a write. */
  readonly heldCallIds: Set<string>;
  /** WRITE-JUDGE: judge invocations so far in this cell (capped by `writeJudge.maxCallsPerCell`). */
  judgeCalls?: number;
  /** ARG-GROUNDING-V1: holds so far in this cell (capped by `argGrounding.maxFiresPerCell`). */
  argGroundingFires?: number;
}

export interface ContinuityGateProcessState {
  boundary?: ContinuityGateBoundary;
  officialReceipts?: OfficialToolReceiptAdapter;
  gateState?: BoundaryGateState;
  runtime?: ContinuityGateRuntime;
  writeGate?: WriteGateProcessState;
  /** HANDOFF-NOTE-V1: settled tool results seen by this gate (text only), in order. */
  toolResults?: ObservedToolResult[];
  /** HANDOFF-NOTE-V1: the switch-down (or note-only) boundary has been evaluated for a note. */
  handoffNoteBoundary?: "injected" | "not_injected";
  /** VARIANT-STEER-V1: product ids already steered in this cell (once per product). */
  variantSteeredProducts?: Set<string>;
  /** LEDGER-STEER-V1: record key -> record digest already steered; set once the switch-down ledger is evaluated. */
  ledgerSteered?: Map<string, Digest>;
  /** LEDGER-STEER-V1: the switch-down ledger boundary has been evaluated. */
  ledgerSteerBoundary?: "injected" | "not_injected";
  /** LEDGER-STEER-V1: issuing-turn keys already given a delta steer (at most one per tool turn). */
  ledgerDeltaTurns?: Set<string>;
  /** RANDOM-MIX-V1: per-cell coin key (null = refused, every call stays on the launch action) and completed agent calls. */
  randomMix?: { coinKey: string | null; calls: number };
  /** SY-LATCH-V2: Switchyard latch state (streak, category, latched, judge calls). */
  syLatch?: SyLatchState;
  /** SY-LATCH-V2: tool results seen at `tool_result` (Phi appends the closing one to the branch after the event). */
  syLatchResults?: Map<string, { role: "toolResult"; toolCallId: string; toolName: string; isError: boolean; content: unknown }>;
  /** ROUTER-V41: request latch state (one request = one cell conversation; follow-up user turns keep the action). */
  routerV41?: {
    started: boolean; ladder: LadderState; step: number; priorFlags: Extract<GateVerdict, { kind: "flag" }>[]; records: number;
    /** ROUTER-V5: the request's recognition (follow-ups re-log it; no second Jev call). */
    recognition?: TypeRecognition;
    errorSignals?: RouterV41ErrorSignals;
    /** ROUTER-V5 SWE: background Jev trajectory trigger (switch jevTrajectory). */
    trajectory?: RouterV41Trajectory;
    /** ROUTER-V5 SWE: pre-finish check bookkeeping (switch jevPrefinish). */
    prefinish?: { used: number; edits: number };
    /** ROUTER-V5 SWE: the request's start-tier decision (switch jevStartTier). */
    startTier?: StartTierDecision;
    /** ROUTER-V5: the request's resolved type (recognized or given); the coding gate applies only to coding types. */
    typeUsed?: string | null;
    /** ROUTER-V5 SWE: obligation ledger extracted from the issue at request start (switch jevObligationLedger). */
    obligations?: { ledger: ObligationLedger };
    /** ROUTER-V5 down-switching (switches jevDeescalate / returnAfterEscalation). */
    deescalation?: RouterV41Deescalation;
  };
  /** ROUTER-V6 session state (params.v6). */
  routerV6?: RouterV6State;
  /** ROUTER-V7 session state (params.v7, slice S3). */
  routerV7?: RouterV7State;
  /** ROUTER-V6 live A/B (params.v6.liveAB). */
  liveAB?: LiveAbProcessState;
  /** ROUTER-V7 live A/B (params.v7.switches.liveAB, slice S4). */
  v7LiveAB?: V7LiveAbProcessState;
  /** ROUTER-V41: bash command per tool call id (content-aware error signals). */
  routerV41Commands?: Map<string, string>;
}

export function createContinuityGateProcessState(): ContinuityGateProcessState {
  return {};
}

const PROCESS_KEY = Symbol.for("phi-router.continuity-boundary-gate.process-v2");
const processGlobals = globalThis as typeof globalThis & { [PROCESS_KEY]?: ContinuityGateProcessState };
const PROCESS_STATE = processGlobals[PROCESS_KEY] ??= createContinuityGateProcessState();

export interface ContinuityGateInstallOptions {
  readonly processState?: ContinuityGateProcessState;
  /** Reads params.json; injectable for tests. Default: `readFileSync` + `JSON.parse`. */
  readonly readParams?: (path: string) => unknown;
  /** Loads the rate card; injectable for tests. Default: `loadCatalogueRates`. */
  readonly loadRateCard?: (loaded: LoadedContinuityGateParams) => Tau2CatalogueRateCard;
  /** Test overrides; when absent the policy, costs and signals come from params + live events. */
  readonly policy?: ContinuationPolicyLike;
  readonly costs?: BoundaryCostSource;
  readonly signals?: () => SignalRow | null;
  /** WRITE-JUDGE verifier; injectable for tests. Default: T49 `runWriteJudge` via `ctx.modelRegistry`. */
  readonly runWriteJudge?: typeof runWriteJudge;
  /** SY-LATCH-V2 judge; injectable for tests. Default: `runSyLatchJudge` via `ctx.modelRegistry`. */
  readonly runSyLatchJudge?: typeof runSyLatchJudge;
  /** Observed provider refusals; injectable for tests. Default: `eval/tau2/catalogue-overrides.json` beside this extension. */
  readonly loadRefusals?: () => ProviderRefusals;
  /** ROUTER-V41: Jev client override (tests); default createJevClient pinned to params.jev.pinnedModel when the key is set. */
  readonly routerV41Jev?: JevClient | null;
  /** ROUTER-V41: frozen Jev question files; default eval/jev/checker/questions-{v1,e3b-v1}.json beside this extension. */
  readonly readRouterV41QuestionFiles?: () => readonly unknown[];
  /** ROUTER-V41: decision-log writer factory (tests); default createDecisionLogWriter. */
  readonly createRouterV41DecisionLog?: (path: string) => DecisionLogWriter;
  /** ROUTER-V41: clock for decision rows (tests). */
  readonly now?: () => number;
  /** ROUTER-V5 SWE: frozen trajectory question file; default eval/jev/latch/questions-sy-v1.json beside this extension. */
  readonly readTrajectoryQuestionFile?: () => unknown;
  /** ROUTER-V5 down-switching: frozen DE question file; default eval/jev/latch/questions-de-v1.json beside this extension. */
  readonly readDeescalationQuestionFile?: () => unknown;
  /** ROUTER-V5 SWE: env for the SWE egress builders (tests); default process.env. */
  readonly sweEnv?: Readonly<Record<string, string | undefined>>;
  /** ROUTER-V5 SWE: git runner for the pre-finish diff (tests); default spawnSync git. */
  readonly sweGit?: (cwd: string, args: readonly string[]) => string;
  /** ROUTER-V6: frozen step-facts question file; default eval/jev/step-facts/questions-sf-v1.json beside this extension. */
  readonly readStepFactsQuestionFile?: () => unknown;
  /** ROUTER-V6 Q1/Q2: question file override (tests); default params.v6.turnRelation.questionFile beside the repo root. */
  readonly readTurnRelationQuestionFile?: (path: string) => unknown;
  /**
   * ROUTER-V6 Q1/Q2: Jev state builder for a later user turn (tests / harnesses with an approved public source). Default:
   * real-session content refuses (SPEC §5, §v6.10.7) → deterministic turnCues.
   */
  /** ROUTER-V6 S1–S5: question file override (tests); default params.v6.requestFacts.questionFile beside the repo root. */
  readonly readRequestFactsQuestionFile?: (path: string) => unknown;
  /**
   * ROUTER-V6 S1–S5: Jev state builder for a user message (tests / harnesses with an approved public source). Default:
   * real-session content refuses (SPEC §5, §v6.10.7) → deterministic fallbacks.
   */
  readonly routerV6RequestState?: (input: { readonly sessionId: string; readonly message: string; readonly previous: { readonly user: string; readonly assistant: string } | null }) => import("../src/layers/jev/public-state.ts").PublicBenchmarkState;
  readonly routerV6TurnState?: (input: { readonly sessionId: string; readonly previous: { readonly user: string; readonly assistant: string }; readonly message: string }) => import("../src/layers/jev/public-state.ts").PublicBenchmarkState;
  /** ROUTER-V6 turn guard state on request_start rows: always on; false (tests only) omits it for the decision-equality check. */
  readonly routerV6TurnGuardLog?: boolean;
  /** ROUTER-V6 wide types: data-file loader override (tests); default loads the repo files params.v6.wideTypes names. */
  readonly loadWideTypes?: (raw: unknown) => { readonly bundle: WideTypesBundle; readonly params: WideTypesParams };
  /** ROUTER-V6: build-order recognition Jev client override (tests); default createJevClient(build-order) when the key is set. */
  readonly routerV6RecognitionJev?: JevClient | null;
  /** ROUTER-V6 cost guard: SWE dev realized-token table (tests inject; default reads REALIZED_TOKENS_SWE_PATH; null = none). */
  readonly realizedTokenTable?: RealizedTokenTable | null;
  /** ROUTER-V6 (params.v6.realizedTokens): SWE v2 per-action table override (tests); default reads the pinned path (sha256-checked). null = unavailable. */
  readonly realizedTokenTableV2?: RealizedTokenTableV2 | null;
  /** ROUTER-V6 EV gate: calibration override (tests); default reads params.v6.ev.calibration.path (sha256-pinned). null = unavailable. */
  readonly evCalibration?: EvCalibration | null;
  /** ROUTER-V5 serving: served-name loader override (tests); default serving-aliases.ts loadServedNames (pinned gateway card). */
  readonly loadServedNames?: () => ServedNames;
  /** ROUTER-V5 serving dominance: raw gateway card v2 bytes override (tests); default the sha-pinned card file. */
  readonly readServingDominanceCard?: () => Buffer;
  /** ROUTER-V5 serving dominance: raw token-ratio-v1 bytes override (tests; used when the arm has no params.v6.ev.tokenRatio). */
  readonly readServingDominanceTokenRatio?: () => Buffer;
  /** ROUTER-V6: git runner for untracked-file facts (tests); default spawnSync git (null on failure). */
  readonly v6Git?: (cwd: string, args: readonly string[]) => string | null;
  /** ROUTER-V6 subagent routing: Phi agent dir for named-agent definitions (tests); default PI_CODING_AGENT_DIR or ~/.pi/agent. */
  readonly subagentAgentDir?: string;
  /** ROUTER-V6 subagent routing: process env (tests); default process.env (PI_SUBAGENT_ID set → inside a child → no-op). */
  readonly env?: NodeJS.ProcessEnv;
  /** ROUTER-V6: working directory (tests); default process.cwd(). */
  readonly cwd?: string;
  /** ROUTER-V7 S6: the Q11 authority gate (tests inject a pass or a refusal); default subagentAuthorityGate() as recorded in v7-authority-gate.ts. */
  readonly v7SubagentAuthority?: () => AuthorityGate;
  /**
   * phir telemetry (src/telemetry/; router:v7 live sessions only, gated on consent + login). Default none: no telemetry hooks
   * and no `/rf` command; the Phi entry point (default export) passes the process instance.
   */
  readonly telemetry?: PhirTelemetry | null;
  /**
   * Told at each session start whether the router is running (true) or disabled for the session (false: params or
   * catalogue failed, plain Phi). /auto (extensions/router-auto.ts) turns Phi's fallback chains off only while it runs.
   */
  readonly onRouterReady?: (running: boolean) => void;
  /** phir telemetry: whether stdin is a terminal (tests); default process.stdin.isTTY (piped stdin joins the initial message). */
  readonly telemetryStdinIsTTY?: boolean;
  /** ROUTER-V6 inherited-default guard: Phi's argv (tests); default process.argv (a CLI --model / --provider / --models is an explicit pick). */
  readonly argv?: readonly string[];
  /** ROUTER-V6 cold-point shadow (log only): on in real-use sessions; false (tests only) omits it for the decision-equality check. */
  readonly routerV6ColdpointShadow?: boolean;
  /** Real-Phi shadow mode: receives the facade (tests await `drain()`; queue / suppression stats). */
  readonly onShadowFacade?: (facade: ShadowFacade) => void;
  /** Shadow mode's shared session_shutdown deadline (tests only; default the facade's 10 s). */
  readonly shadowShutdownMs?: number;
}

function defaultStepFactsQuestionFile(): unknown {
  return JSON.parse(readFileSync(fileURLToPath(new URL("../eval/jev/step-facts/questions-sf-v1.json", import.meta.url)), "utf8"));
}

/** SWE-rebench DEV realized tokens per (model, effort) (eval/catalogue/realized-effort-tokens-swe-v1/derive.mjs). */
const REALIZED_TOKENS_SWE_PATH = "../eval/catalogue/realized-effort-tokens-swe-v1/realized-effort-tokens-swe-v1.json";

/** Gateway request-wide long tier (rate-card.ts TAU2_NATIVE_LONG_THRESHOLD_TOKENS). */
const V6_LONG_TIER_TOKENS = 272_000;
type V6Rates = { readonly short: Record<"input" | "output" | "cacheRead" | "cacheWrite", number>; readonly long: Record<"input" | "output" | "cacheRead" | "cacheWrite", number> };
/** Option B price test: every per-token price of `to` ≤ `current` at each listed tier; vectors logged for those tiers. */
export function v6PriceLe(to: V6Rates | null, current: V6Rates | null, tiers: readonly ("short" | "long")[], source: string) {
  if (to === null || current === null) return { ok: false, to: null, current: null, source: `${source}: price unknown` };
  const pick = (r: V6Rates) => Object.fromEntries(tiers.map((t) => [t, { ...r[t] }]));
  const ok = tiers.every((t) => (["input", "output", "cacheRead", "cacheWrite"] as const).every((f) => to[t][f] <= current[t][f]));
  return { ok, to: pick(to), current: pick(current), source: `${source}; tiers ${tiers.join("+")}` };
}

function defaultV6Git(cwd: string, args: readonly string[]): string | null {
  const r = sweGit(cwd, args, { maxBuffer: 16 * 1024 * 1024 }); // host checkout or the --exec docker task container
  return r.status === 0 ? r.stdout : null;
}

/** defaultV6Git with SAFETY_GIT_TIMEOUT_MS (the coding-gate safety facts run on the request path). */
function timedV6Git(cwd: string, args: readonly string[]): string | null {
  const r = sweGit(cwd, args, { maxBuffer: 4 * 1024 * 1024, timeout: SAFETY_GIT_TIMEOUT_MS });
  return r.status === 0 && r.error === undefined ? r.stdout : null;
}

function defaultRouterV41QuestionFiles(): readonly unknown[] {
  return ["questions-v1.json", "questions-e3b-v1.json"].map((f) => JSON.parse(readFileSync(fileURLToPath(new URL(`../eval/jev/checker/${f}`, import.meta.url)), "utf8")));
}

function defaultTrajectoryQuestionFile(): unknown {
  return JSON.parse(readFileSync(fileURLToPath(new URL("../eval/jev/latch/questions-sy-v1.json", import.meta.url)), "utf8"));
}

function defaultDeescalationQuestionFile(): unknown {
  return JSON.parse(readFileSync(fileURLToPath(new URL("../eval/jev/latch/questions-de-v1.json", import.meta.url)), "utf8"));
}

function defaultBfclToolEffects(): unknown {
  return JSON.parse(readFileSync(fileURLToPath(new URL("../eval/bfcl/bfcl-tool-effects-v1.json", import.meta.url)), "utf8"));
}

function defaultLoadRefusals(): ProviderRefusals {
  return loadProviderRefusals(fileURLToPath(new URL("../eval/tau2/catalogue-overrides.json", import.meta.url)));
}

function defaultReadParams(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function defaultLoadRateCard(loaded: LoadedContinuityGateParams): Tau2CatalogueRateCard {
  const cost = loaded.params.gate.cost;
  const actions = [...new Set([loaded.params.policy.frontierAction, loaded.params.policy.cheapAction]
    .map((action) => `${action.providerId}/${action.modelId}`))];
  return loadCatalogueRates(cost.modelsJsonPath ?? undefined, {
    actions,
    ...(cost.longTierMultipliers === null ? {} : { longTierMultipliers: cost.longTierMultipliers }),
  });
}

/* ---------------- WRITE-JUDGE (T53): T49 judge at the tool_call pre-commit path ---------------- */

/**
 * Optional top-level `writeJudge` params section (SPEC §34.3). The core params
 * parser (`gate-params.ts`) does not know this key, so it is validated here and
 * bound by its own `digest` (canonical JSON of the section without `digest`);
 * the arm's top-level digest differs through its policyId. Only `write_batch`
 * is wired: `decision_text` (§34.4 verify-on-send) needs a verified replacement
 * path and withdrawn-message accounting that do not exist yet, so it is rejected.
 * `compact` only: `appended_prefix` needs the agent's exact provider request,
 * which is not available at tool_call.
 */
export const WRITE_JUDGE_GATE_REVISION = "write-judge-gate/v1" as const;

export interface WriteJudgeGateParams {
  readonly revision: typeof WRITE_JUDGE_GATE_REVISION;
  readonly enabled: boolean;
  readonly mode: "write_batch";
  /** Judge calls allowed per cell (process); further write batches pass unjudged. */
  readonly maxCallsPerCell: number;
  readonly judge: WriteJudgeParams;
}

export interface LoadedWriteJudgeGate {
  readonly params: WriteJudgeGateParams;
  readonly digest: Digest;
}

/** Frozen held-call text when the judge (not a deterministic rule) held the batch. */
export const WRITE_JUDGE_BLOCK_REASON =
  "Held before execution by the pre-commit check: no call in this batch ran and nothing was changed. "
  + "The batch is being re-planned. Re-check the customer's request and the observed order and product "
  + "details, and confirm the intended action with the customer if it is not explicit.";
export const WRITE_JUDGE_BLOCK_REASON_DIGEST = digestOf(WRITE_JUDGE_BLOCK_REASON);

/** Digest of a `writeJudge` section without its `digest` field. */
export function writeJudgeGateDigest(section: Record<string, unknown>): Digest {
  return digestOf(section);
}

function judgeRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${path} must be an object`);
  return value as Record<string, unknown>;
}

function onlyKeys(o: Record<string, unknown>, path: string, keys: readonly string[]): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new TypeError(`${path}.${k} is not a known field`);
}

/** Parses the raw params file's `writeJudge` section; undefined when absent. Throws on any invalid field. */
export function parseWriteJudgeGate(raw: unknown, loaded: LoadedContinuityGateParams): LoadedWriteJudgeGate | undefined {
  const top = judgeRecord(raw, "params");
  if (top.writeJudge === undefined) return undefined;
  const s = judgeRecord(top.writeJudge, "params.writeJudge");
  onlyKeys(s, "params.writeJudge", ["revision", "enabled", "mode", "maxCallsPerCell", "judge", "digest"]);
  if (s.revision !== WRITE_JUDGE_GATE_REVISION) throw new TypeError(`params.writeJudge.revision must be ${WRITE_JUDGE_GATE_REVISION}`);
  if (typeof s.enabled !== "boolean") throw new TypeError("params.writeJudge.enabled must be a boolean");
  if (s.mode !== "write_batch") throw new TypeError("params.writeJudge.mode must be write_batch (decision_text is not wired)");
  if (!Number.isInteger(s.maxCallsPerCell) || (s.maxCallsPerCell as number) < 1) throw new TypeError("params.writeJudge.maxCallsPerCell must be an integer >= 1");
  const j = judgeRecord(s.judge, "params.writeJudge.judge");
  onlyKeys(j, "params.writeJudge.judge", ["action", "promptShape", "maxOutputTokens", "deadlineMs", "instructionRevision",
    "toolResultNames", "pruneUnavailableVariants", "decisionIncludesOrderResults"]);
  const a = judgeRecord(j.action, "params.writeJudge.judge.action");
  onlyKeys(a, "params.writeJudge.judge.action", ["providerId", "modelId", "effort"]);
  const action = { providerId: a.providerId, modelId: a.modelId, effort: a.effort } as ExactAction;
  if (!loaded.params.policy.legalActions.some((legal) => sameAction(legal, action))) {
    throw new TypeError("params.writeJudge.judge.action must be one of policy.legalActions");
  }
  if (j.promptShape !== "compact") throw new TypeError("params.writeJudge.judge.promptShape must be compact (appended_prefix needs the agent request, unavailable at tool_call)");
  if (!Array.isArray(j.toolResultNames) || !j.toolResultNames.every((n) => typeof n === "string" && n !== "")) {
    throw new TypeError("params.writeJudge.judge.toolResultNames must be an array of tool names");
  }
  if (typeof j.pruneUnavailableVariants !== "boolean" || typeof j.decisionIncludesOrderResults !== "boolean") {
    throw new TypeError("params.writeJudge.judge.pruneUnavailableVariants/decisionIncludesOrderResults must be booleans");
  }
  const judge = Object.freeze({
    action: Object.freeze(action),
    promptShape: "compact" as const,
    maxOutputTokens: j.maxOutputTokens as number,
    deadlineMs: j.deadlineMs as number,
    instructionRevision: j.instructionRevision as WriteJudgeParams["instructionRevision"],
    toolResultNames: Object.freeze([...(j.toolResultNames as string[])]),
    pruneUnavailableVariants: j.pruneUnavailableVariants,
    decisionIncludesOrderResults: j.decisionIncludesOrderResults,
  });
  try {
    validateWriteJudgeParams(judge);
  } catch (error) {
    throw new TypeError(`params.writeJudge.judge: ${(error as Error).message}`);
  }
  const wg = loaded.params.writeGate;
  if (wg === undefined || !wg.enabled) throw new TypeError("params.writeJudge requires an enabled params.writeGate (escalation target and hold path)");
  const { digest, ...rest } = s;
  const computed = writeJudgeGateDigest(rest);
  if (digest !== computed) throw new TypeError(`params.writeJudge digest mismatch: file declares ${String(digest)}, content digests to ${computed}`);
  return Object.freeze({
    params: Object.freeze({ revision: WRITE_JUDGE_GATE_REVISION, enabled: s.enabled, mode: "write_batch" as const, maxCallsPerCell: s.maxCallsPerCell as number, judge }),
    digest: computed,
  });
}

/** Branch messages strictly before `issuing` (the judge sees what preceded the proposed batch). */
function branchMessagesBefore(ctx: ExtensionContext, issuing: object): unknown[] {
  let branch: readonly BranchEntryLike[] = [];
  try {
    branch = (ctx.sessionManager?.getBranch?.() ?? []) as readonly BranchEntryLike[];
  } catch {
    branch = [];
  }
  const out: unknown[] = [];
  for (const entry of branch) {
    if (entry?.type !== "message" || entry.message === undefined) continue;
    if (entry.message === issuing) break;
    out.push(entry.message);
  }
  return out;
}

export function parseReceiptBinding(raw: unknown): OfficialToolReceiptBinding | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const names = value.allowedToolNames;
    if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) return undefined;
    for (const field of ["cellId", "domain", "taskId", "runtimeSource"]) {
      if (typeof value[field] !== "string" || value[field] === "") return undefined;
    }
    return {
      cellId: value.cellId as string, domain: value.domain as string, taskId: value.taskId as string,
      runtimeSource: value.runtimeSource as string, allowedToolNames: names as string[],
    };
  } catch {
    return undefined;
  }
}

interface BranchEntryLike {
  readonly type?: string;
  readonly id?: string;
  readonly message?: { readonly role?: string; readonly content?: unknown };
}

/**
 * HANDOFF-NOTE-V1 fact source: the toolResult messages on the session branch
 * plus results this gate observed at `tool_result` that are not on the branch
 * yet (Phi appends the closing result after the event), deduplicated by id.
 */
function sessionToolResults(ctx: ExtensionContext, observed: readonly ObservedToolResult[]): ObservedToolResult[] {
  let branch: readonly BranchEntryLike[] = [];
  try {
    branch = (ctx.sessionManager?.getBranch?.() ?? []) as readonly BranchEntryLike[];
  } catch {
    branch = [];
  }
  const out: ObservedToolResult[] = [];
  const seen = new Set<string>();
  for (const entry of branch) {
    const m = entry?.message as { role?: string; toolCallId?: unknown; toolName?: unknown; isError?: unknown; content?: unknown } | undefined;
    if (entry?.type !== "message" || m?.role !== "toolResult" || typeof m.toolCallId !== "string" || typeof m.toolName !== "string") continue;
    if (seen.has(m.toolCallId)) continue;
    seen.add(m.toolCallId);
    out.push({ toolCallId: m.toolCallId, toolName: m.toolName, isError: m.isError === true, text: toolResultText(m.content) });
  }
  for (const r of observed) if (!seen.has(r.toolCallId)) { seen.add(r.toolCallId); out.push(r); }
  return out;
}

/** VARIANT-STEER-V1: text of every user message on the session branch, in order. */
function sessionUserTexts(ctx: ExtensionContext): string[] {
  let branch: readonly BranchEntryLike[] = [];
  try {
    branch = (ctx.sessionManager?.getBranch?.() ?? []) as readonly BranchEntryLike[];
  } catch {
    branch = [];
  }
  return branch.filter((e) => e?.type === "message" && e.message?.role === "user")
    .map((e) => toolResultText(e.message?.content));
}

/** The completed assistant message on the session branch that declared `toolCallId`. */
function findIssuingAssistant(ctx: ExtensionContext, toolCallId: string): {
  readonly key: string;
  readonly message: { readonly content?: unknown };
} | undefined {
  let branch: readonly BranchEntryLike[];
  try {
    branch = (ctx.sessionManager?.getBranch?.() ?? []) as readonly BranchEntryLike[];
  } catch {
    return undefined;
  }
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    const message = entry?.message;
    if (entry?.type !== "message" || message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    const ids = (message.content as { type?: string; id?: string }[])
      .filter((block) => block?.type === "toolCall" && typeof block.id === "string").map((block) => block.id!);
    if (ids.includes(toolCallId)) return { key: entry.id ?? ids.join(","), message };
  }
  return undefined;
}

/** Tool-call ids declared by the assistant message that issued `toolCallId` (empty when not found). */
function findIssuingToolCallIds(ctx: ExtensionContext, toolCallId: string): string[] {
  const found = findIssuingAssistant(ctx, toolCallId);
  const content = (found?.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? (content as { type?: string; id?: string }[]).filter((b) => b?.type === "toolCall" && typeof b.id === "string").map((b) => b.id!) : [];
}

function usageTotal(message: { readonly usage?: unknown }): number | null {
  const usage = message.usage as Record<string, unknown> | undefined;
  const total = usage?.totalTokens;
  return typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : null;
}

/**
 * Install the gate. No flag set means fully disabled: no observation, no
 * proposal, no application, and no entries. With the flag set but params
 * missing or invalid, the gate records why and stays disabled.
 */
export function installContinuityBoundaryGate(phi: ExtensionAPI, options: ContinuityGateInstallOptions = {}): void {
  const processState = options.processState ?? PROCESS_STATE;
  // Real-Phi shadow mode (src/router-v41/shadow-facade.ts): the router installs on a facade that, once shadow is on
  // (params switches.shadowOnly or --router-shadow-only), runs every hook detached and turns every apply path into a
  // logged no-op. Off: every call passes through untouched.
  const shadowSource = (): ShadowSource | null => {
    let flag = false;
    try { flag = phi.getFlag(ROUTER_SHADOW_FLAG) === true; } catch { /* flags not parsed yet */ }
    const params = processState.runtime?.routerV41?.section.params.params.switches.shadowOnly === true;
    return flag && params ? "params+flag" : flag ? "flag" : params ? "params" : null;
  };
  const shadow: ShadowFacade = createShadowFacade(phi as unknown as Parameters<typeof createShadowFacade>[0], {
    isShadow: () => shadowSource() !== null,
    onSuppressed: (d) => shadowSuppressedRow(d),
    onShutdown: (drained) => shadowQueueStatsRow(drained),
    ...(options.shadowShutdownMs === undefined ? {} : { drainTimeoutMs: options.shadowShutdownMs }),
  });
  options.onShadowFacade?.(shadow);
  const pi = shadow.pi as ExtensionAPI;

  pi.registerFlag(GATE_FLAG, {
    description: `Enable the unqualified ${BOUNDARY_GATE_POLICY_ID} continuity gate at completed tool-turn boundaries`,
    type: "boolean",
    default: false,
  });
  pi.registerFlag(PARAMS_FLAG, {
    description: "Path to the continuity gate params.json (frozen switch policy + gate parameters, digest-checked)",
    type: "string",
  });
  pi.registerFlag(RANDOM_MIX_COIN_KEY_FLAG, {
    description: "RANDOM-MIX-V1 only: per-cell coin key (the queue cell key); required when params.randomMix is enabled",
    type: "string",
  });
  pi.registerFlag(ROUTER_V41_TYPE_LABEL_FLAG, {
    description: "ROUTER-V41 only: workload type label (benchmarks: the given label; coding: swebench|coding, no receipt binding needed); default tau2-<receipt binding domain>",
    type: "string",
  });
  pi.registerFlag(ROUTER_V41_DECISIONS_FLAG, {
    description: "ROUTER-V41 only: router-v41-decisions.jsonl path (required with params.routerV41)",
    type: "string",
  });
  pi.registerFlag(ROUTER_SHADOW_FLAG, {
    description: "Router shadow mode: compute and log every decision, apply nothing (no model/effort switch, hold, note, continuation, stop or fallback)",
    type: "boolean",
    default: false,
  });
  pi.registerFlag(RECEIPTS_FLAG, {
    description: "JSON official tool receipt binding {cellId,domain,taskId,runtimeSource,allowedToolNames}; without it no boundary is quiescent",
    type: "string",
  });

  const setterCause = new AsyncLocalStorage<symbol>();
  const mutationToken = Symbol("continuity-gate-mutation");

  /** §17.2 cause for this gate's own native setter calls toward `target`. */
  const gateCause = (decisionId: string | null, target: ExactAction) => ({
    schema: CONTROL_MUTATION_CAUSE_SCHEMA, owner: "continuity_gate", policyId: BOUNDARY_GATE_POLICY_ID, decisionId, target,
  } as const);

  const boundary = (): ContinuityGateBoundary => processState.boundary
    ?? new ContinuityGateBoundary({ enabled: false });
  const runtime = (): ContinuityGateRuntime | undefined => processState.runtime;

  const record = (event: string, data: Record<string, unknown> = {}): void => {
    // Shadow: session entries are dropped, so the diagnostics a review needs go to the decision log as metadata rows.
    if (shadowSource() !== null && SHADOW_RECORD_EVENTS.test(event)) shadowRecordRow(event, data);
    pi.appendEntry(ENTRY_TYPE, {
      policyId: BOUNDARY_GATE_POLICY_ID,
      paramsDigest: runtime()?.loaded.digest ?? null,
      event,
      status: boundary().status,
      ...data,
    });
  };

  /** The judge's rate card (nominal cost); unavailable → judge cost stays unknown, never 0. */
  const loadJudgeRateCard = <G extends object>(judgeGate: G, loaded: LoadedContinuityGateParams): G & { readonly rateCard?: Tau2CatalogueRateCard; readonly rateCardNote: string } => {
    try {
      const card = (options.loadRateCard ?? defaultLoadRateCard)(loaded);
      return { ...judgeGate, rateCard: card, rateCardNote: `rate card ${card.source.digest} (${card.kind})` };
    } catch (error) {
      return { ...judgeGate, rateCardNote: `unknown: rate card unavailable: ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  /** Shadow mode: every row any path writes carries `shadow`, applied = the action Phi kept in force (shadow-facade.ts stampShadow). */
  const shadowWriter = (w: DecisionLogWriter): DecisionLogWriter => ({
    path: w.path,
    append: (row, extra) => {
      const src = shadowSource();
      return w.append(src === null ? row : stampShadow(row, { source: src, task: shadow.task(), inForce: shadow.realAction(), virtual: shadow.virtualAction(), extra }) as DecisionLogRecord);
    },
  });
  /** ROUTER-V41 install: every precondition fails closed (throws → gate_disabled with the reason). */
  const installRouterV41 = (section: RouterV41Section, poolUnavailable: ReadonlySet<string> = new Set()): RouterV41Runtime => {
    const params = section.params.params;
    const binding = parseReceiptBinding(pi.getFlag(RECEIPTS_FLAG));
    const flagLabel = pi.getFlag(ROUTER_V41_TYPE_LABEL_FLAG);
    const label = typeof flagLabel === "string" && flagLabel !== "" ? flagLabel : null;
    // ROUTER-V6 (params.v6): the real-session router. No receipt binding → the coding path whatever the label (a real
    // session has none; a benchmark alias label only seeds the start). Parsed fail-closed here.
    // ROUTER-V7 (params.v7): the turn engine on the real-session path; applied mode (slice S4) runs with the coding gate v3
    // of router:v6-next installed below (S3 (e): the gate is wired before any applied apply).
    const v7Params = params.v7 === undefined ? null : parseV7Params(params.v7);
    if (v7Params !== null && binding !== undefined) throw new Error("params.v7 runs on the real-session path only (no τ² receipt binding)");
    const v6Params = params.v6 === undefined ? null : parseV6Params(params.v6);
    if (v6Params !== null && binding !== undefined) throw new Error("params.v6 runs on the coding/real-session path only (no τ² receipt binding)");
    if (v6Params?.switches.codingGateNoLadderStop === true && params.switches.codingGate !== true) throw new Error("params.v6.switches.codingGateNoLadderStop requires switches.codingGate");
    // ROUTER-V5 coding path: a coding type label without a τ² receipt binding runs start + error signals, no commit gate.
    const coding = binding === undefined && (v6Params !== null || v7Params !== null || (label !== null && CODING_TYPE_LABELS.includes(label)));
    if (binding === undefined && !coding) throw new Error(`params.routerV41 requires --${RECEIPTS_FLAG} (domain, cell and task binding), or a coding --${ROUTER_V41_TYPE_LABEL_FLAG} (${CODING_TYPE_LABELS.join("|")})`);
    const adapter = binding === undefined ? null : tau2DomainAdapter(binding.domain);
    if (binding !== undefined && adapter === null) throw new Error(`params.routerV41: no domain adapter for ${JSON.stringify(binding.domain)}`);
    const pin = toolSemanticsPinFor(params.toolSemantics.id);
    if (pin === null || params.toolSemantics.digest !== pin.digest) {
      throw new Error(`params.routerV41 toolSemantics ${params.toolSemantics.id} ${params.toolSemantics.digest} != installed ${pin === null ? "(unknown pin id)" : `${pin.id} ${pin.digest}`}`);
    }
    if (binding !== undefined && !(PIN_DOMAINS[pin.id] ?? []).includes(binding.domain)) throw new Error(`params.routerV41 toolSemantics ${pin.id} does not cover domain ${binding.domain}`);
    if (coding && pin.id !== CODING_TOOL_SEMANTICS_PIN_ID) throw new Error(`params.routerV41 coding type ${label ?? "(real session)"} requires toolSemantics ${CODING_TOOL_SEMANTICS_PIN_ID}`);
    if (adapter === null && params.gate.checks.length > 0) throw new Error("params.routerV41 gate checks need a τ² domain adapter (coding arms run without a commit gate)");
    const typeLabel = label ?? (v6Params !== null || v7Params !== null ? "none" : tau2TypeLabel(binding!.domain) ?? `tau2-${binding!.domain}`);
    if (v6Params === null && v7Params === null && !section.starts.entries.some((e) => e.type === typeLabel)) throw new Error(`params.routerV41: type label ${typeLabel} has no declared start`);
    const decisions = pi.getFlag(ROUTER_V41_DECISIONS_FLAG);
    if (typeof decisions !== "string" || decisions.trim() === "") throw new Error(`params.routerV41 requires --${ROUTER_V41_DECISIONS_FLAG}`);
    if (params.gate.checks.includes("repeated_identity_ask")) throw new Error("params.routerV41 repeated_identity_ask is a text-turn rule and waits on the message-replacement proof");
    let jev: JevClient | null = null;
    let questions: JevQuestionSet | null = null;
    const recognitionQuestions = params.switches.jevRecognition ? buildRecognitionQuestion(section.starts) : null;
    if (params.switches.jevGate) questions = selectGateQuestions(params, (options.readRouterV41QuestionFiles ?? defaultRouterV41QuestionFiles)());
    // ROUTER-V5 SWE Jev roles: coding path only, each behind its own switch, every question set digest-pinned.
    const sweRoles = (["jevStartTier", "jevTrajectory", "jevPrefinish", "jevObligationLedger"] as const).filter((k) => params.switches[k] === true);
    if (sweRoles.length > 0 && !coding) throw new Error(`params.routerV41 ${sweRoles.join(",")} run only on the coding path (SWE cell, coding type label)`);
    const swe = params.swe;
    if (sweRoles.length > 0 && swe === undefined) throw new Error("params.routerV41 SWE Jev roles require params.swe");
    if (params.switches.jevStartTier === true && swe!.startTier.questionSetDigest !== START_TIER_QUESTION_SET_DIGEST) throw new Error(`params.swe.startTier.questionSetDigest != ${START_TIER_QUESTION_SET_DIGEST}`);
    if (params.switches.jevPrefinish === true && swe!.prefinish.questionSetDigest !== PREFINISH_QUESTION_SET_DIGEST) throw new Error(`params.swe.prefinish.questionSetDigest != ${PREFINISH_QUESTION_SET_DIGEST}`);
    const trajQuestions = params.switches.jevTrajectory === true ? trajectoryQuestions((options.readTrajectoryQuestionFile ?? defaultTrajectoryQuestionFile)(), swe!) : null;
    // ROUTER-V5 down-switching: each trigger behind its own switch; the Jev trigger rides the per-step trajectory call.
    let deescalation: RouterV41DeescalationRuntime | null = null;
    const deSwitches = { jevDeescalate: params.switches.jevDeescalate === true, returnAfterEscalation: params.switches.returnAfterEscalation === true };
    if (deSwitches.jevDeescalate || deSwitches.returnAfterEscalation) {
      const de = params.deescalation;
      if (de === undefined) throw new Error("params.routerV41 down-switching requires params.deescalation");
      // v6: the DE questions ride the per-step step-facts call (params.stepFacts.mergeDeescalation) instead of the trajectory call.
      const v6Rides = v6Params !== null && params.switches.jevStepFacts === true && params.stepFacts?.mergeDeescalation === true;
      if (deSwitches.jevDeescalate && ((trajQuestions === null && !v6Rides) || de.jev === undefined)) throw new Error("params.routerV41 jevDeescalate requires switches.jevTrajectory (coding path) or (v6) jevStepFacts with mergeDeescalation, and params.deescalation.jev");
      const deQuestions = deSwitches.jevDeescalate ? deescalationQuestions((options.readDeescalationQuestionFile ?? defaultDeescalationQuestionFile)(), de.jev!) : null;
      const ranks = params.pool !== undefined ? (v6Params !== null
        // ROUTER-V6 TIERS: ranks follow this task's tier chain (resolved per call; params.pool until the first task start).
        ? (v6Params.wideTypes !== undefined ? { rank: (a: ExactAction) => v6RankLookup(ladderPool(a) ?? params.pool!, v6Params.switches.effortFirst).rank(a), oneBelow: (a: ExactAction) => v6RankLookup(ladderPool(a) ?? params.pool!, v6Params.switches.effortFirst).oneBelow(a) } : v6RankLookup(params.pool, v6Params.switches.effortFirst))
        : poolRankLookup(params.pool)) : swe === undefined ? null : tierRankLookup(swe.tiers);
      deescalation = Object.freeze({ params: de, switches: Object.freeze(deSwitches), questions: deQuestions, ranks });
    }
    // ROUTER-V5 SWE obligation ledger: coding path, params.swe.obligations (catalogue digest checked at each ask).
    if (params.switches.jevObligationLedger === true && swe?.obligations === undefined) throw new Error("params.routerV41 jevObligationLedger requires params.swe.obligations");
    // ROUTER-V5 coding commit gate: coding path only; question sets digest-checked here (fail closed at install).
    let codingGate: RouterV41Runtime["codingGate"] = null;
    let codingJev = false;
    // ROUTER-V7: params.v7.switches.codingGateJev false → no gate Jev client, no CG check, no re-ask (question sets still checked).
    const gateJevOff = v7Params !== null && !v7Params.switches.codingGateJev;
    // ROUTER-V7 S4: a v7 arm installs the same coding gate v3 (its switches are read from params.v7.switches).
    if (params.switches.codingGate === true) {
      if (!coding) throw new Error("params.routerV41 codingGate runs only on the coding path (SWE cell, coding type label)");
      if (params.switches.jevGate) throw new Error("params.routerV41 codingGate excludes switches.jevGate (the τ² gate needs a domain adapter)");
      if (params.codingGate === undefined) throw new Error("params.routerV41 codingGate requires params.codingGate");
      codingJev = selectCodingGateQuestions(params) !== null && !gateJevOff;
      if (params.switches.gateJevReask === true && codingJev && selectCodingReaskQuestions(params) === null) throw new Error("params.routerV41 gateJevReask requires params.gateReask.codingQuestionSetDigest on the coding gate");
      let checkoutRoot = options.cwd ?? process.cwd();
      try {
        checkoutRoot = swebenchCellFromEnv(options.sweEnv ?? process.env).workspace;
      } catch {
        // Not inside a SWE cell: the agent's cwd is the checkout (coding type label outside the SWE runner).
      }
      codingGate = Object.freeze({ checkoutRoot, ...(gateJevOff ? { jev: "disabled" as const } : {}) });
    } else if (params.switches.gateJevReask === true && coding && v7Params === null) throw new Error("params.routerV41 gateJevReask on the coding path requires switches.codingGate");
    // ROUTER-V6 step facts: digest-pinned SF questions (switch jevStepFacts; parse.ts checks params.stepFacts is present).
    const v6StepFacts = v6Params !== null && params.switches.jevStepFacts === true ? stepFactQuestions((options.readStepFactsQuestionFile ?? defaultStepFactsQuestionFile)(), params.stepFacts!) : null;
    if (params.switches.jevStepFacts === true && v6Params === null) throw new Error("params.routerV41 jevStepFacts is wired only with params.v6");
    const v6JevWanted = v6Params !== null && (v6StepFacts !== null || codingJev || v6Params.switches.jevTaskType);
    const keyMissing = resolveJevApiKey() === "";
    if ((v6Params !== null || v7Params !== null) && options.routerV41Jev === undefined && keyMissing) {
      // v6 principle 6: fully functional without Jev — no key means the deterministic path, never a disabled router.
      // ROUTER-V7: the same for the gate's (log-only) Jev CG checks; the v7 turn wave has its own client.
      jev = null;
    } else if (params.switches.jevGate || params.switches.jevRecognition || sweRoles.length > 0 || codingJev || v6JevWanted) {
      const what = params.switches.jevGate ? "switches.jevGate" : params.switches.jevRecognition ? "switches.jevRecognition" : sweRoles.length > 0 ? `switches.${sweRoles[0]}` : "switches.codingGate";
      let base: JevClient | null;
      if (options.routerV41Jev !== undefined) base = options.routerV41Jev;
      else if (resolveJevApiKey() === "") throw new Error(`params.routerV41 ${what} requires ${JEV_API_KEY_ENV} (no key: refused rather than flag every write)`);
      else base = createJevClient({ model: params.jev.pinnedModel, endpoint: params.jev.endpoint,
        timeoutMs: Math.max(params.deadlines.gateMs, params.deadlines.recognitionMs, params.codingGate?.deadlineMs ?? 0, params.stepFacts?.deadlineMs ?? 0),
        ...(sweRoles.length > 0 || codingJev || v6JevWanted ? { maxRetries: 1 } : {}) });
      if (base === null && v6Params === null && v7Params === null) throw new Error(`params.routerV41 ${what} requires a Jev client`);
      // ROUTER-V5 serving: the Jev circuit breaker wraps the one client every role shares (params.jev.circuitBreaker).
      // ROUTER-V6: no client → the deterministic path (spec principle 6).
      jev = base === null ? null : maybeWithCircuitBreaker(base, params.jev.circuitBreaker, options.now);
    }
    const sessionKey = binding?.cellId ?? `session-${randomUUID()}`;
    let v6: RouterV6Runtime | null = null;
    if (v6Params !== null) {
      const table = realUseDeclaredStarts();
      const realUse = parseRealUseParams(v6Params.realUse, table);
      if (params.pool === undefined) throw new Error("params.v6 requires params.pool (ranked actions)");
      let recognitionJev: JevClient | null = null;
      if (v6Params.switches.jevTaskType) {
        if (options.routerV6RecognitionJev !== undefined) recognitionJev = options.routerV6RecognitionJev;
        else if (!keyMissing) recognitionJev = maybeWithCircuitBreaker(createJevClient({ model: params.jev.pinnedModel, endpoint: params.jev.endpoint, presentation: "build-order",
          timeoutMs: v6Params.recognition.deadlineMs, maxRetries: 1 }), params.jev.circuitBreaker, options.now);
      }
      const de = deescalation?.questions ?? null;
      // Wide types: data files loaded by the paths params name and checked against their pinned digests (throws → fail closed).
      const loadedWide = v6Params.wideTypes === undefined ? null : (options.loadWideTypes ?? loadWideTypes)(v6Params.wideTypes);
      // Pool entries the live registry cannot select were dropped at install (router_v6_pool_unavailable): drop them from
      // every tier too. A tier left empty fails closed; an unavailable tier / row default falls back inside the pipeline.
      let wide = loadedWide;
      if (loadedWide !== null && poolUnavailable.size > 0) {
        const f = withoutUnavailableMembers(loadedWide.bundle, poolUnavailable);
        if (f.emptyTiers.length > 0) throw new Error(`params.v6.wideTypes: every member of tier(s) ${f.emptyTiers.join(", ")} is unavailable in the live Phi registry`);
        const rowDefaults = startActions(loadedWide.bundle.starts).map(formatActionSpec).filter((a) => poolUnavailable.has(a));
        record("router_v6_pool_unavailable_tiers", { droppedMembers: f.dropped, tierDefaultsUnavailable: f.defaultsUnavailable, rowDefaultsUnavailable: rowDefaults,
          fallback: "selection pipeline: row default → tier default → cheapest remaining member of the tier" });
        wide = Object.freeze({ ...loadedWide, bundle: f.bundle });
      }
      if (wide !== null) {
        const pooled = new Set(params.pool.map((e) => formatActionSpec(e.action)));
        const missing = tierActions(wide.bundle.tiers).map(formatActionSpec).filter((a) => !pooled.has(a));
        if (missing.length > 0) throw new Error(`params.v6.wideTypes tier members outside params.pool: ${missing.join(", ")}`);
      }
      v6 = Object.freeze({ params: v6Params, realUse, table, label, recognitionJev, stepFacts: v6StepFacts, wide,
        stepFactsDe: v6StepFacts !== null && params.stepFacts?.mergeDeescalation === true ? de : null, sessionId: sessionKey, cwd: options.cwd ?? process.cwd(),
        turnRelationFile: v6Params.turnRelation !== undefined && (v6Params.switches.jevTurnRelation === true || v6Params.switches.jevUserCorrection === true)
          ? (options.readTurnRelationQuestionFile ?? ((path: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8"))))(v6Params.turnRelation.questionFile) : null,
        requestFactsFile: v6Params.requestFacts !== undefined && (["jevOutputLength", "jevEffortPref", "jevProgLanguage", "jevCurrentInfo", "jevUserAccepts"] as const).some((k) => v6Params.switches[k] === true)
          ? (options.readRequestFactsQuestionFile ?? ((path: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8"))))(v6Params.requestFacts.questionFile) : null,
        jevKeyMissing: options.routerV41Jev === undefined && keyMissing && v6JevWanted });
    }
    return Object.freeze({
      section, domain: binding?.domain ?? null, taskId: binding?.taskId ?? null, adapter, semantics: adapter === null ? null : toolSemanticsFromAdapter(adapter), typeLabel,
      typeLabelSource: label !== null ? `--${ROUTER_V41_TYPE_LABEL_FLAG}` : "receipt binding domain",
      log: { armId: params.armId, paramsDigest: section.params.digest,
        cellId: binding === undefined ? unknownEvidence("no receipt binding (coding workload)") : known(binding.cellId, "receipt binding cellId"), requestKey: `${sessionKey}:request` },
      writer: shadowWriter((options.createRouterV41DecisionLog ?? createDecisionLogWriter)(decisions)), jev, questions, recognitionQuestions, trajectoryQuestions: trajQuestions,
      codingGate, deescalation, v6,
      ...(v7Params === null ? {} : { v7: installRouterV7(v7Params, params, sessionKey) }),
    });
  };

  const v41Now = (): Date => new Date((options.now ?? Date.now)());
  /** ROUTER-V5 serving: while a fallback stand-in is applied, router modules reason about the intended action. */
  let servingHandle: ServingHandle | undefined;
  const logical = (a: ExactAction): ExactAction => servingHandle === undefined ? a : servingHandle.logical(a);
  /**
   * ROUTER-V6 real sessions: the user-message counter behind the per-message key `${sessionId}:m<n>` (outcome-proxy and
   * `/feedback` rows use it as their requestKey). Bumped at before_agent_start and on steer / queued follow-up input.
   */
  let v6MsgSeq = 0;
  const v6MessageKey = (): string | null => {
    const sid = runtime()?.routerV41?.v6?.sessionId;
    return sid === undefined || v6MsgSeq === 0 ? null : `${sid}:m${v6MsgSeq}`;
  };
  /** Append one decision row; a write failure is recorded, never silently dropped. */
  /**
   * Returns whether the row was written. `jevSpendAfterWrite` (sub-agent shadow rows): the row's Jev spend counts toward the
   * session only once the row is written, and its unknown-cost calls are counted.
   */
  const v41Log = async (row0: DecisionLogRecord, shadowExtra?: Readonly<Record<string, unknown>>, opts?: { readonly jevSpendAfterWrite?: boolean; readonly rt?: RouterV41Runtime }): Promise<boolean> => {
    const live = runtime()?.routerV41;
    // A captured origin runtime (a user-channel answer invalidated in flight, §v7.4.1) writes its own log; the live session's
    // message key and spend are not touched.
    const rt = opts?.rt ?? live;
    if (rt === undefined) return false;
    const own = rt === live;
    const mk = own ? v6MessageKey() : null;
    const label = row0.kind === "outcome" || row0.kind === "outcome_proxy" || row0.kind === "human_feedback";
    const row1: DecisionLogRecord = mk === null || label || row0.messageKey !== undefined ? row0 : { ...row0, messageKey: mk };
    const row = v6RowTruth(row1);
    // ROUTER-V6: Jev spend counts toward the session's attributable cost (cost cap).
    const v6s = own ? v6state() : null;
    // Turn guard state (observation only): the first stop row logged while this task's ladder is stopped names its reason
    // (a held-control stop row leaves the ladder running and is skipped).
    // A safety hold row (codingGateNoLadderStop, kind `hold`) never stops the ladder, so it never names the stop reason.
    if (v6s !== null && row.kind === "ladder" && row.decision.kind === "stop" && processState.routerV41?.ladder.stopped === true && v6s.ladderStopReason == null) {
      v6s.ladderStopReason = row.decision.reason;
    }
    const calls = (row as { jevCalls?: readonly { costUsd: { state: string; value?: number }; outcome?: string; returnedModel?: string | null; pinnedModel?: string }[] }).jevCalls;
    if (v6s !== null && calls !== undefined && opts?.jevSpendAfterWrite !== true) for (const c of calls) if (c.costUsd.state === "known") v6s.controls.sessionUsd += c.costUsd.value ?? 0;
    // Every Jev consumer drops a model_mismatch answer (decision-log.ts jevCallLog); the paid call is made loud here, once.
    const mismatch = calls?.find((c) => c.outcome === "model_mismatch");
    if (mismatch !== undefined) degrade("jev_model_pin", `Jev returned ${mismatch.returnedModel ?? "unknown"} != pinned ${mismatch.pinnedModel ?? "unknown"}`);
    const stamped: DecisionLogRecord = degradations.size === 0 ? row : { ...row, degraded: [...degradations].map(([check, reason]) => ({ check, reason })) };
    try {
      await rt.writer.append(stamped, shadowExtra);
      if (v6s !== null && calls !== undefined && opts?.jevSpendAfterWrite === true) {
        for (const c of calls) {
          if (c.costUsd.state === "known") v6s.controls.sessionUsd += c.costUsd.value ?? 0;
          else v6s.controls.unknownCostCalls += 1;
        }
      }
      return true;
    } catch (error) {
      record("router_v41_decision_log_failed", { kind: row.kind, recordId: row.recordId, errorClass: error instanceof Error ? error.constructor.name : typeof error,
        message: error instanceof Error ? error.message.slice(0, 200) : String(error) });
      // Shadow drops session entries: count it for the queue-stats row and say so on the footer (never through v41Log).
      if (shadowSource() !== null) {
        shadowLosses.logWriteFailures += 1;
        shadow.setStatus(SHADOW_LOG_FAILED_STATUS);
      }
      return false;
    }
  };
  /** Shadow: losses that leave only a dropped session entry, surfaced in the queue-stats row. */
  const shadowLosses = { logWriteFailures: 0, gateJevAsyncEgressRefused: 0, gateJevAsyncErrors: 0 };
  /** Shadow mode: one `shadow_suppressed` control row per suppressed apply call (metadata only). */
  const shadowSuppressedRow = (d: ShadowSuppressedDetail): void => {
    const rt = runtime()?.routerV41;
    if (rt === undefined || processState.routerV41 === undefined) return;
    const none = (why: string) => unknownEvidence(why);
    void v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: SHADOW_SUPPRESSED_CONTROL, detail: d,
      actions: { proposed: none("shadow_suppressed: the suppressed call is in detail"), applied: none("shadow: nothing applied"),
        served: { providerId: none("not observed by the shadow"), modelId: none("not observed by the shadow"), effort: none("not observed by the shadow") } } } as unknown as DecisionLogRecord);
  };
  /** Observation (served calls, health, tokens, cost, warm uses): Phi's REAL action; the router's virtual one outside shadow is the same. */
  const obsAction = (ctx: ExtensionContext): ExactAction | undefined => (shadowSource() === null ? currentAction(ctx) : shadow.realAction() ?? currentAction(ctx));
  /** Shadow: a router diagnostic as a `shadow_record` metadata row (scalars, short strings; no transcript text). */
  let shadowFallbackWriter: DecisionLogWriter | null = null;
  let shadowFallbackSeq = 0;
  const shadowRecordRow = (event: string, data: Record<string, unknown>): void => {
    const none = (why: string) => unknownEvidence(why);
    const detail = { schema: SHADOW_RECORD_SCHEMA, event: event.slice(0, 64), data: shadowMeta(data) as Record<string, unknown> };
    const body = { kind: "control", control: SHADOW_RECORD_CONTROL, detail,
      actions: { proposed: none("shadow_record: diagnostic only"), applied: none("shadow: nothing applied"),
        served: { providerId: none("not observed"), modelId: none("not observed"), effort: none("not observed") } } };
    const rt = runtime()?.routerV41;
    if (rt !== undefined) {
      // Before the first request (no per-request state yet) the row keys by its own sequence under the session key.
      const id = processState.routerV41 !== undefined ? v41RecordId() : `${rt.log.requestKey}:shadow-record:${++shadowFallbackSeq}`;
      void v41Log({ ...v41Header(rt.log, id, v41Now(), processState.routerV41?.step ?? 0), ...body } as unknown as DecisionLogRecord);
      return;
    }
    // No router runtime (e.g. params refused at session_start): a writer on the decisions flag path, header marked unknown.
    const path = pi.getFlag(ROUTER_V41_DECISIONS_FLAG);
    if (typeof path !== "string" || path.trim() === "") return;
    shadowFallbackWriter ??= shadowWriter((options.createRouterV41DecisionLog ?? createDecisionLogWriter)(path));
    shadowFallbackSeq += 1;
    const header = { schema: DECISION_LOG_SCHEMA, recordId: `shadow-${process.pid}:${shadowFallbackSeq}`, at: v41Now().toISOString(), armId: "unknown",
      paramsDigest: digestOf({ shadow: "params unavailable" }), cellId: none("no router runtime"), requestKey: `shadow-${process.pid}:request`, stepIndex: 0 };
    void shadowFallbackWriter.append({ ...header, ...body } as unknown as DecisionLogRecord).catch(() => undefined);
  };
  /** Shadow: queue statistics as the session's last row, written when the shared shutdown wait ends (drained or not). */
  const shadowQueueStatsRow = async (drained: boolean): Promise<void> => {
    const rt = runtime()?.routerV41;
    if (rt === undefined || processState.routerV41 === undefined) return;
    const st = shadow.stats();
    const none = (why: string) => unknownEvidence(why);
    await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: SHADOW_QUEUE_STATS_CONTROL,
      detail: { schema: SHADOW_QUEUE_STATS_SCHEMA, dispatched: st.dispatched, dropped: st.dropped, throttled: st.throttled, maxDepth: st.maxDepth, timeouts: st.timeouts,
        errors: st.errors, maxLagMs: st.maxLagMs, droppedByHook: st.droppedByHook, suppressed: st.suppressed, droppedSilently: st.droppedSilently, drained, ...shadowLosses },
      actions: { proposed: none("shadow_queue_stats"), applied: none("shadow: nothing applied"), served: { providerId: none("not observed"), modelId: none("not observed"), effort: none("not observed") } },
    } as unknown as DecisionLogRecord);
  };
  /** A router warning: stderr outside shadow; in shadow the decision log only (stderr would garble Phi's TUI). */
  const warnLine = (text: string): void => {
    if (shadowSource() !== null) { shadowRecordRow("router_warning", { text: text.slice(0, 500) }); return; }
    try { process.stderr.write("[phi-router] WARNING " + text + "\n"); } catch { /* best effort */ }
  };
  /**
   * ROUTER-V6 truthful identity on every row with an action triple: (1) effort collapse — an applied rung of a collapsed
   * group keeps its applied effort as sent, the served effort stays unknown with the reason, and row.v6.effortCollapse
   * carries effortApplied false; (2) served identity — the latest provider response of THIS request (after_provider_response
   * headers: x-litellm-model-group / -model-name / fallback) fills served.modelId and row.v6.served (gatewayFallback) only
   * when the row's applied action is the action in force when that response arrived and no model/effort selection happened
   * since; no header, another request, another or a switched action, a request_start row, or a subagent_start /
   * subagent_result row (the child's identity, never the parent's response), a serving row with a failed attempt, or a
   * response with HTTP status ≥ 400 (a failed call) → served stays unknown. A served value already known is kept. A failed
   * attempt without a responseModel takes the model header of its own response (same request, same action, no provider
   * request since).
   */
  const v6RowTruth = (row0: DecisionLogRecord): DecisionLogRecord => {
    const acts = (row0 as { actions?: import("../src/router-v41/types.ts").ActionTriple }).actions;
    // The cold-point shadow row applies nothing and describes no served call: never filled.
    const ctlRow = (row0 as { control?: unknown }).control;
    if (acts === undefined || v6rt() === null || (row0.kind === "control" && (ctlRow === COLDPOINT_SHADOW_CONTROL || ctlRow === COLDPOINT_SHADOW_INVALID_CONTROL))) return row0;
    const failed = row0.kind === "serving" ? (row0 as { failedAttempt?: ServingFailedAttempt }).failedAttempt : undefined;
    const failedModel = failed !== undefined && failed.servedBy.state !== "known" && lastServed !== null && lastServed.requestKey === row0.requestKey
      && lastServed.call === providerCalls && lastServed.action !== null && sameAction(lastServed.action, failed.action) ? lastServed.obs.upstreamModel : null;
    const row = failedModel === null ? row0 : { ...row0, failedAttempt: { ...failed!,
      servedBy: known(failedModel, "failed call's after_provider_response header x-litellm-model-name (gateway-reported upstream model)") } } as DecisionLogRecord;
    const applied = acts.applied.state === "known" ? acts.applied.value : undefined;
    const truth = effortTruth(v6Collapse(), applied);
    const ctl = (row as { control?: unknown }).control;
    const childRow = row.kind === "control" && (ctl === "subagent_start" || ctl === "subagent_result");
    const failedResponse = lastServed !== null && lastServed.obs.status !== null && lastServed.obs.status >= 400;
    // Shadow: the served call ran on Phi's real action (the stamp writes it as applied), not the router's virtual one.
    const servedOn = shadowSource() !== null ? shadow.realAction() : applied;
    const obs = lastServed !== null && lastServed.requestKey === row.requestKey && row.kind !== "request_start" && !childRow && failed === undefined && !failedResponse
      && lastServed.action !== null && servedOn !== undefined && sameAction(servedOn, lastServed.action) && lastServed.epoch === actionEpoch ? lastServed : null;
    if (truth === null && obs === null) return row;
    const served = { ...acts.served,
      ...(truth === null || acts.served.effort.state === "known" ? {} : { effort: unknownEvidence(`effort not applied by the gateway for ${truth.group}; applied ${truth.appliedEffort} as sent (${truth.evidence})`) }),
      ...(obs === null || obs.obs.upstreamModel === null || acts.served.modelId.state === "known" ? {} : { modelId: known(obs.obs.upstreamModel, "after_provider_response header x-litellm-model-name (gateway-reported upstream model)") }) };
    const v6x = { ...((row as { v6?: Record<string, unknown> }).v6 ?? {}),
      ...(truth === null ? {} : { effortCollapse: { ...truth } }),
      ...(obs === null ? {} : { served: { ...obs.obs, observedStep: obs.step, observedAgeMs: Math.max(0, v41Now().getTime() - obs.atMs), source: "after_provider_response headers" } }) };
    return { ...row, actions: { ...acts, served }, v6: v6x } as DecisionLogRecord;
  };
  /**
   * Latest provider response headers (after_provider_response) with the request it belongs to, the exact action in force
   * when it arrived and the selection epoch then; null before any response.
   */
  let lastServed: { readonly obs: ServedObservation; readonly atMs: number; readonly requestKey: string; readonly step: number; readonly action: ExactAction | null; readonly epoch: number; readonly call: number } | null = null;
  /** Count of provider requests (before_provider_request): headers with an older count belong to an earlier call. */
  let providerCalls = 0;
  /** Count of model / effort selections (router or user): a response observed before a switch never describes rows after it. */
  let actionEpoch = 0;
  /** ROUTER-V6 warm return: last served call per exact action (spec → end time, prompt tokens and observed gateway backend of that call). */
  const lastUseByAction = new Map<string, { readonly atMs: number; readonly promptTokens: number; readonly servedBackend: string | null }>();
  // ---------------------------------------------------------------- ROUTER-V6 helpers (src/router-v41/v6.ts)
  const v6rt = (): RouterV6Runtime | null => runtime()?.routerV41?.v6 ?? null;
  /** ROUTER-V6 §v6.6 effort first for every up move (review H2); undefined for v4.1/v5 arms (unchanged). */
  // ROUTER-V6 TIERS: the ladder pool is the task's tier chain, so an up move takes the chain's next member (tierChain).
  const v6LadderOpts = (): { readonly effortFirstUp: boolean; readonly tierChain?: boolean } | undefined =>
    (v6rt() === null ? undefined : { effortFirstUp: true, ...(v6state()?.widePool != null ? { tierChain: true } : {}) });
  /**
   * ROUTER-V6 (review M2/L7): an up decision that was NOT applied (held by a control, rejected by the apply, superseded,
   * exploration "stay", dropped at the end of a run / at the next user turn) must not leave the ladder latched on its
   * target: the latch returns to `from`, the escalation is not counted, and the check may escalate again. A latch that
   * already moved elsewhere is left alone. v4.1/v5 arms keep their behaviour (no-op).
   */
  const v6RollbackUnapplied = (to: ExactAction, from: ExactAction, checkKey: string, why: string): void => {
    const st = processState.routerV41;
    if (v6rt() === null || st === undefined || st.ladder.latchedAction === null || !sameAction(st.ladder.latchedAction, to)) return;
    st.ladder = Object.freeze({ ...st.ladder, latchedAction: sameAction(from, to) ? null : from, escalations: Math.max(0, st.ladder.escalations - 1),
      escalatedOnChecks: Object.freeze(st.ladder.escalatedOnChecks.filter((c) => c !== checkKey)) });
    record("router_v6_latch_rollback", { to, from, checkKey, why });
  };
  /** Drop every pending (decided, unapplied) escalation with a latch rollback (end of run, next user turn). */
  const v6DropPending = (why: string): void => {
    const st = processState.routerV41;
    if (st === undefined) return;
    const tp = st.trajectory?.pending;
    if (tp !== undefined) {
      record("router_v41_escalation_superseded", { trigger: tp.trigger, flagToolCallId: tp.flagToolCallId, proposal: tp.decision.to, reason: why });
      delete st.trajectory!.pending;
      v6RollbackUnapplied(tp.decision.to, tp.decision.from, pendingCheckKey(tp.trigger), why);
    }
    const ep = st.errorSignals?.pending;
    if (ep !== undefined) {
      record("router_v41_escalation_superseded", { trigger: "error_signal", flagToolCallId: ep.toolCallId, proposal: ep.decision.to, reason: why });
      delete st.errorSignals!.pending;
      v6RollbackUnapplied(ep.decision.to, ep.decision.from, "error_signal", why);
    }
  };
  const pendingCheckKey = (trigger: string): string => (trigger === "fact_policy" ? "step_facts" : trigger === "trajectory" ? "trajectory_judge" : "error_signal");
  /**
   * The ladder's ranked pool: ROUTER-V6 TIERS → this task's tier chain (wide-tiers.ts tierLadderPool), else params.pool.
   * Serving fallback keeps params.pool (outage stand-ins are not ladder moves).
   */
  /**
   * ROUTER-V6 switch-target window check (targetContextCheck on): after the router applied a long-context provider variant
   * (exowatt-1m/opus@…, not pooled), rank / family / neighbour lookups see the pool from that variant (target-window.ts
   * variantPool: its base model's entries relabelled), so the ladder, de-escalation and serving keep working from it.
   */
  const v6VariantPool = <T extends { readonly action: ExactAction }>(p: readonly T[], anchor: ExactAction | null): readonly T[] => {
    const v6 = runtime()?.routerV41?.v6;
    return v6 == null || v6.params.switches.targetContextCheck !== true ? p : variantPool(p, anchor, v6.params.longContext.oneM);
  };
  /**
   * The ladder's pool, seen from `anchor` (the logical current action the lookup is about; null = none): effort collapse
   * first, then the provider-variant view (a variant inherits its base model's collapsed entries).
   */
  const ladderPool = (anchor: ExactAction | null = null): ActionPool | undefined => {
    const p = v6state()?.widePool ?? runtime()?.routerV41?.section.params.params.pool;
    // ROUTER-V6 effort collapse (params.v6.effortCollapse): rungs served like the group's canonical rung leave the ladder.
    return p === undefined ? undefined : v6VariantPool(collapsePool(v6Collapse(), p), anchor);
  };
  /**
   * Base pooled action of a long-context provider variant (targetContextCheck on; exowatt-1m/opus@medium →
   * exowatt/opus@medium) for volume / ΔP / cost-guard pool lookups; any other action unchanged.
   */
  const v6Basis = (a: ExactAction): ExactAction => {
    const v = runtime()?.routerV41;
    const pool = v?.section.params.params.pool;
    if (v?.v6 == null || v.v6.params.switches.targetContextCheck !== true || pool === undefined || poolEntry(pool, a) !== null || a.providerId !== v.v6.params.longContext.oneM.provider) return a;
    return pool.find((e) => e.action.modelId === a.modelId && e.action.effort === a.effort)?.action ?? a;
  };
  // targetContextCheck on: the collapse groups also cover the longContext.oneM provider variants (exowatt-1m/opus).
  const v6Collapse = () => {
    const p = v6rt()?.params;
    return p == null ? null : p.switches.targetContextCheck === true ? collapseWithVariants(p.effortCollapse ?? null, p.longContext.oneM) : p.effortCollapse ?? null;
  };
  /** params.v6.testSignals: "general" = the language-agnostic test signal (test-signals.ts); absent = the legacy detectors. */
  const v6TestMode = () => testSignalsModeOf(v6rt()?.params);
  const v6state = (): RouterV6State | null => {
    const v = v6rt();
    if (v === null) return null;
    return processState.routerV6 ??= { controls: initialControlState(v.params.controls.costCapUsd), tasks: 0, lastUserAt: null, startUntracked: null, taskBranchStart: 0,
      factPolicy: initialFactPolicyState(), finishUsed: 0, results: new Map(), forceNewTask: false, pinNotified: false, lastApplied: null, finishOpen: false };
  };
  /** Why a router switch must not be applied now (user controls), or null. */
  const v6Hold = (direction: "start" | "up" | "down" | "eligibility"): ReturnType<typeof controlHold> => {
    const st = v6state();
    return st === null || !v6rt()!.params.switches.userControls ? null : controlHold(st.controls, direction);
  };
  /** Logged exploration at a v6 decision point (params.exploration; absent or rate 0 → the policy's choice, propensity 1). */
  const v6Explore = (decision: ExplorationDecision, unitKey: string, policy: ExactAction, allowed: readonly ExactAction[]) => {
    if (v6rt() === null) return null;
    const p = runtime()!.routerV41!.section.params.params.exploration;
    const specs = [...new Set([formatActionSpec(policy), ...allowed.map(formatActionSpec)])];
    try {
      const o = explore(p, { decision, unitKey, policyChoice: formatActionSpec(policy), allowed: specs });
      const taken = o.taken === formatActionSpec(policy) ? policy : allowed.find((a) => formatActionSpec(a) === o.taken) ?? policy;
      return { taken, record: explorationRecord(p, o) };
    } catch (error) {
      record("router_v6_exploration_error", { decision, message: String((error as Error)?.message ?? error).slice(0, 200) });
      return null;
    }
  };
  /** One `control` decision row (pin / unpin / off / on / cap / cap_reached / user_select / held). */
  const v6Control = async (ctx: ExtensionContext | undefined, control: string, detail: Record<string, unknown>, proposed: ExactAction | null = null): Promise<void> => {
    const v = runtime()?.routerV41;
    if (v === undefined || v6rt() === null) return;
    processState.routerV41 ??= { started: false, ladder: initialLadderState(v.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const cur = ctx === undefined ? undefined : currentAction(ctx);
    await v41Log({ ...v41Header(v.log, v41RecordId(), v41Now(), processState.routerV41?.step ?? 0), kind: "control", control, detail,
      actions: v41Actions(proposed ?? cur ?? null, cur, `router-v6:control:${control}`) } as unknown as DecisionLogRecord);
  };
  /** Visible state (spec §v6.10.1): every applied switch updates the status line and notifies once. */
  const v6NoteSwitch = (ctx: ExtensionContext, from: ExactAction, to: ExactAction, reason: string): void => {
    const st = v6state();
    if (st === null) return;
    st.controls.lastSwitch = { from: formatActionSpec(from), to: formatActionSpec(to), reason, at: v41Now().toISOString() };
    st.lastApplied = to;
    if (processState.liveAB !== undefined) processState.liveAB.routerSwitches += 1;
    // Cross-family switching is allowed (human decision 2026-10-09); every applied switch records both families.
    const pool = runtime()?.routerV41?.section.params.params.pool;
    const fam = (a: ExactAction): string => (pool === undefined ? null : poolEntry(pool, a)?.family ?? pool.find((e) => e.action.modelId === a.modelId)?.family) ?? "unknown";
    record("router_v6_switch", { from, to, reason, fromFamily: fam(from), toFamily: fam(to), crossFamily: fam(from) !== "unknown" && fam(to) !== "unknown" && fam(from) !== fam(to) });
    if (!v6rt()!.params.switches.userControls) return;
    try {
      const ui = (ctx as { ui?: { notify?: (m: string, t?: string) => void; setStatus?: (k: string, t: string | undefined) => void } }).ui;
      ui?.setStatus?.("router", `router: ${formatActionSpec(to)}`);
      ui?.notify?.(`router: ${formatActionSpec(from)} → ${formatActionSpec(to)} (${reason})`, "info");
    } catch { /* UI is best effort */ }
  };
  const v6Notify = (ctx: ExtensionContext | undefined, text: string, kind: "info" | "warning" = "info"): void => {
    try { (ctx as { ui?: { notify?: (m: string, t?: string) => void } } | undefined)?.ui?.notify?.(text, kind); } catch { /* best effort */ }
  };
  /**
   * A router input that failed but leaves the router running degraded: once per check, a session record, one stderr line
   * and a UI notice (the session's context when the caller has none, as router_v6_pool_unavailable); every later
   * decision row carries `degraded` (v41Log).
   */
  const degradations = new Map<DegradedCheck, string>();
  let notifyCtx: ExtensionContext | undefined;
  const degrade = (check: DegradedCheck, reason: string, ctx?: ExtensionContext): void => {
    if (degradations.has(check)) return;
    const why = reason.slice(0, 300);
    degradations.set(check, why);
    record("router_degraded", { check, reason: why, effect: DEGRADED_EFFECT[check] });
    warnLine(`router_degraded ${check}: ${why} (${DEGRADED_EFFECT[check]})`);
    v6Notify(ctx ?? notifyCtx, `router: ${DEGRADED_EFFECT[check]} — ${why}`, "warning");
  };
  const v41RecordId = (): string => {
    const st = processState.routerV41!;
    st.records += 1;
    return `${runtime()!.routerV41!.log.requestKey}:${st.records}`;
  };

  /** ROUTER-V7 rollback detail, written once as a decision-log control row after the rolled-back router installs. */
  let v7RollbackPending: Record<string, unknown> | null = null;
  /** ROUTER-V7 rollback footer text (process-wide; re-announced at every later session start, e.g. /new). */
  let v7RollbackStatus: string | null = null;
  const setStatusLine = (ctx: ExtensionContext | undefined, key: string, text: string): void => {
    try { (ctx as { ui?: { setStatus?: (k: string, t: string | undefined) => void } } | undefined)?.ui?.setStatus?.(key, text); } catch { /* UI is best effort */ }
  };
  pi.on("session_start", (_event, ctx) => {
    const requested = pi.getFlag(GATE_FLAG) === true;
    notifyCtx = ctx;
    // A new session in the same process (/new, /resume): degradations persist, so say so again.
    for (const [check, why] of degradations) v6Notify(ctx, `router: ${DEGRADED_EFFECT[check]} — ${why} (still degraded)`, "warning");
    if (v7RollbackStatus !== null && processState.runtime !== undefined) {
      v6Notify(ctx, `${v7RollbackStatus} (still rolled back)`, "warning");
      setStatusLine(ctx, "router-v7", v7RollbackStatus);
    }
    if (!requested) {
      processState.boundary ??= new ContinuityGateBoundary({ enabled: false });
      return;
    }
    if (processState.runtime === undefined) {
      const path = pi.getFlag(PARAMS_FLAG);
      let loaded: LoadedContinuityGateParams;
      let judgeGate: LoadedWriteJudgeGate | undefined;
      let syLatchGate: LoadedSyLatch | undefined;
      let routerV41Rt: RouterV41Runtime | undefined;
      const v6PoolDropped: { action: string; code: string; message: string }[] = [];
      try {
        if (typeof path !== "string" || path.trim() === "") throw new Error(`--${PARAMS_FLAG} <params.json> is required`);
        let rawParams = (options.readParams ?? defaultReadParams)(path);
        // ROUTER-V7 rollback (§v7.2): PHI_ROUTER_V7=off with a v7 arm → the pinned router:v6-next params (a shadow v7 arm →
        // router:v6-next-shadow); a file whose digest is not the pin fails closed. Any other value is ignored out loud.
        let shadowFlag = false;
        try { shadowFlag = pi.getFlag(ROUTER_SHADOW_FLAG) === true; } catch { /* flags not parsed yet */ }
        const v7rb = resolveV7Rollback(rawParams, (options.env ?? process.env) as Record<string, string | undefined>, { shadowFlag });
        if (v7rb.kind === "invalid_env") {
          record("router_v7_rollback_env_invalid", { env: V7_ROLLBACK_ENV, value: v7rb.value });
          warnLine(`router_v7_rollback_env_invalid: ${V7_ROLLBACK_ENV}=${JSON.stringify(v7rb.value)} is not "off"; no rollback`);
          v6Notify(ctx, `router: ${V7_ROLLBACK_ENV} is set but not "off"; ignored (no rollback to router:v6-next)`, "warning");
        } else if (v7rb.kind === "rollback") {
          const target = v7rb.target;
          const next = (options.readParams ?? defaultReadParams)(fileURLToPath(new URL(`../eval/tau2/continuity/${target.file}`, import.meta.url)));
          const stated = (next as { digest?: unknown } | null)?.digest;
          if (stated !== target.digest) throw new Error(`router v7 rollback: ${target.file} digest ${String(stated)} is not the pinned ${target.digest}`);
          rawParams = next;
          v7RollbackPending = { env: `${V7_ROLLBACK_ENV}=off`, fromArmId: v7rb.fromArmId, fromDigest: v7rb.fromDigest, toArmId: target.armId, toDigest: target.digest, file: target.file, shadow: v7rb.shadow };
        }
        loaded = parseContinuityGateParams(rawParams);
        if (v7RollbackPending !== null) {
          record("router_v7_rollback", { ...v7RollbackPending });
          warnLine(`router_v7_rollback: ${V7_ROLLBACK_ENV}=off → ${v7RollbackPending.toArmId} (${v7RollbackPending.toDigest}) instead of ${String(v7RollbackPending.fromArmId)}`);
          v7RollbackStatus = `router: ${V7_ROLLBACK_ENV}=off: router:${String(v7RollbackPending.toArmId)} (not router:${String(v7RollbackPending.fromArmId)})`;
          v6Notify(ctx, `router: ${V7_ROLLBACK_ENV}=off — running router:${String(v7RollbackPending.toArmId)} instead of router:${String(v7RollbackPending.fromArmId)}`, "warning");
          setStatusLine(ctx, "router-v7", v7RollbackStatus);
        }
        // Every switch endpoint must be selectable in the live catalogue and not a provider refusal (typed code, no clamp).
        const registry = (ctx as { modelRegistry?: { find?: (p: string, m: string) => unknown } } | undefined)?.modelRegistry;
        const findModel = typeof registry?.find === "function"
          ? (p: string, m: string) => registry.find!(p, m) as PhiModelLike | undefined
          : (p: string, m: string): PhiModelLike => ({ provider: p, id: m }) as unknown as PhiModelLike;
        let notSelectable = checkContinuityParamsSelectable(loaded.params, { findModel, refusals: (options.loadRefusals ?? defaultLoadRefusals)() });
        // ROUTER-V6 (integration 2026-10-09): a params.pool entry the live registry cannot select (e.g. installed exo.65
        // without a models overlay rejects terra/luna/sol@xhigh) is DROPPED with a loud warning instead of turning the
        // router off; every other endpoint (starts, escalation targets) still fails closed. v4.1/v5 arms are unchanged.
        const preV41 = routerV41Section(loaded.params);
        // ROUTER-V7 (§v7.3): the same pool drop; an unselectable tier action is clamped per decision (router_v7_tier_unavailable).
        if ((preV41?.params.params.v6 !== undefined || preV41?.params.params.v7 !== undefined) && preV41.params.params.pool !== undefined) {
          const pool = preV41.params.params.pool;
          const poolRole = /^routerV41\.pool\[(\d+)\]$/;
          for (const p of notSelectable) {
            const m = poolRole.exec(p.role);
            if (m !== null) v6PoolDropped.push({ action: formatActionSpec(pool[Number(m[1])]!.action), code: p.code, message: p.message });
          }
          notSelectable = notSelectable.filter((p) => !poolRole.test(p.role));
        }
        // A v4.1 / v6 arm never consults the COMBO-V2 policy section (frontier / cheap action): an unselectable role there
        // warns instead of turning the router off, but only while no control that reads the policy is present (randomMix,
        // syLatch, switchDown, ledgerSteer, variantSteer; parse already excludes most next to routerV41). Every router
        // endpoint (starts, escalation, tiers, pool) is checked above.
        const policyReaders = [loaded.params.randomMix, loaded.params.switchDown, loaded.params.ledgerSteer, loaded.params.variantSteer, (rawParams as { syLatch?: unknown } | null)?.syLatch];
        if (preV41 !== undefined && policyReaders.every((s) => s === undefined)) {
          const policyRole = /^policy\.(frontierAction|cheapAction)$/;
          const ignored = notSelectable.filter((p) => policyRole.test(p.role));
          if (ignored.length > 0) {
            notSelectable = notSelectable.filter((p) => !policyRole.test(p.role));
            const roles = ignored.map((p) => p.role);
            record("router_v41_policy_unselectable", { roles, messages: ignored.map((p) => p.message), note: "COMBO-V2 policy section is not consulted by a routerV41 arm; router stays on" });
            warnLine(`router_v41_policy_unselectable: ${ignored.map((p) => p.message).join("; ")} (not consulted by this router arm; router stays on)`);
            v6Notify(ctx, `router: ${roles.join(", ")} not selectable in this Phi's model registry — not consulted by this router arm (router stays on)`, "warning");
          }
        }
        if (notSelectable.length > 0) throw new Error(`action_not_selectable: ${notSelectable.map((p) => p.message).join("; ")}`);
        judgeGate = parseWriteJudgeGate(rawParams, loaded);
        syLatchGate = parseSyLatchSection(rawParams, loaded.params.policy);
        if (syLatchGate !== undefined) {
          // Switchyard's latch is the arm's only switch mechanism: no other control may move the action.
          const p = loaded.params;
          const others = { writeGate: p.writeGate, switchDown: p.switchDown, randomMix: p.randomMix, variantSteer: p.variantSteer, ledgerSteer: p.ledgerSteer, argGrounding: p.argGrounding, writeJudge: judgeGate };
          for (const [name, section] of Object.entries(others)) {
            if (section !== undefined) throw new Error(`params.syLatch excludes params.${name}`);
          }
          if (p.policy.switchDown !== null) throw new Error("params.syLatch requires policy.switchDown null (cheap start, one-way latch)");
        }
        const v41 = routerV41Section(loaded.params);
        if (v41 !== undefined) {
          if (judgeGate !== undefined || syLatchGate !== undefined) throw new Error("params.routerV41 excludes params.writeJudge and params.syLatch");
          if (v6PoolDropped.length > 0) {
            const out = new Set(v6PoolDropped.map((d) => d.action));
            const kept = v41.params.params.pool!.filter((e) => !out.has(formatActionSpec(e.action)));
            if (kept.length === 0) throw new Error("router v6: every params.pool entry is unavailable in the live Phi registry");
            const filtered: RouterV41Section = Object.freeze({ ...v41, params: Object.freeze({ ...v41.params, params: Object.freeze({ ...v41.params.params, pool: Object.freeze(kept) }) }) });
            record("router_v6_pool_unavailable", { dropped: v6PoolDropped, kept: kept.map((e) => formatActionSpec(e.action)), paramsDigest: v41.params.digest,
              note: "pool entries the live Phi registry cannot select were dropped; the router runs on the rest (add them to the Phi models overlay to restore)" });
            warnLine(`router_v6_pool_unavailable: dropped ${[...out].join(", ")} (not selectable in the live Phi registry); router continues on ${kept.length} pool entries`);
            routerV41Rt = installRouterV41(filtered, out);
            try { (ctx as { ui?: { notify?: (m: string, t?: string) => void } } | undefined)?.ui?.notify?.(`router ${v41.params.params.v7 !== undefined ? "v7" : "v6"}: ${[...out].join(", ")} not selectable in this Phi's model registry — dropped from the router pool (router stays on with ${kept.length} entries)`, "warning"); } catch { /* best effort */ }
          } else routerV41Rt = installRouterV41(v41);
        }
      } catch (error) {
        processState.boundary ??= new ContinuityGateBoundary({ enabled: false });
        const reason = `params unavailable: ${error instanceof Error ? error.message : String(error)}`;
        record("gate_disabled", { reason });
        if (shadowSource() !== null) shadow.setStatus("router: off (shadow params unavailable; see decision log)");
        // Loud (the router is off for the whole session: plain Phi on its current model).
        warnLine(`gate_disabled: ${reason.slice(0, 500)}`);
        v6Notify(ctx, `router disabled for this session (plain Phi) — ${reason.slice(0, 300)}`, "warning");
        // Persistent footer (the load is retried, and this re-set, at every session start: /new re-announces it).
        setStatusLine(ctx, "router", `router: off (plain Phi) — ${reason.replace(/^params unavailable: /, "").slice(0, 80)}`);
        options.onRouterReady?.(false);
        return;
      }
      const recorder = new LiveSignalRecorder(`continuity-gate:${randomUUID()}`);
      const priorServing = new PriorServingRecorder();
      let costs: BoundaryCostSource;
      let costSourceNote: string;
      if (options.costs !== undefined) {
        costs = options.costs;
        costSourceNote = "injected";
      } else {
        try {
          const card = (options.loadRateCard ?? defaultLoadRateCard)(loaded);
          // Absent cost.prefixWarm returns createRateCardCostSource itself (default byte-identical).
          const prefixWarm = loaded.params.gate.cost.prefixWarm;
          costs = createPrefixWarmCostSource(card, loaded.params.gate.cost, prefixWarm, () => recorder.contextTokens(), priorServing.lookup);
          costSourceNote = `rate card ${card.source.digest} (${card.kind})${prefixWarm === undefined ? "" : `; ${PREFIX_WARM_REVISION} declared ${JSON.stringify(prefixWarm)}`}`;
        } catch (error) {
          costSourceNote = `unknown: rate card unavailable: ${error instanceof Error ? error.message : String(error)}`;
          costs = unknownCostSource(costSourceNote);
          degrade("rate_card", error instanceof Error ? error.message : String(error), ctx);
        }
      }
      processState.runtime = {
        loaded,
        policy: options.policy ?? createSwitchPolicyAdapter(loaded.params.policy, {
          switchDownProposedQuality: loaded.params.gate.switchDownProposedQuality,
        }),
        costs,
        costSourceNote,
        recorder,
        priorServing,
        ...(judgeGate === undefined ? {} : { writeJudge: loadJudgeRateCard(judgeGate, loaded) }),
        ...(syLatchGate === undefined ? {} : { syLatch: loadJudgeRateCard(syLatchGate, loaded) }),
        ...(routerV41Rt === undefined ? {} : { routerV41: routerV41Rt }),
      };
    }
    const binding = parseReceiptBinding(pi.getFlag(RECEIPTS_FLAG));
    if (binding !== undefined) processState.officialReceipts ??= new OfficialToolReceiptAdapter(binding);
    processState.boundary ??= new ContinuityGateBoundary({ enabled: true });
    options.onRouterReady?.(true);
    processState.gateState ??= initialBoundaryGateState(processState.runtime.loaded.minimumDwellCalls);
    void ctx;
    record("gate_installed", {
      minimumDwellCalls: processState.runtime.loaded.minimumDwellCalls,
      dwellSource: "derived: policy.holdToolTurns + 1",
      switchPolicyId: processState.runtime.loaded.params.policy.policyId,
      economics: processState.runtime.loaded.params.gate.economics,
      costSource: processState.runtime.costSourceNote,
      receiptBinding: binding === undefined ? "absent: settlement unknown, boundary will block" : "official",
      ...(processState.runtime.loaded.params.switchDown === undefined ? {} : {
        switchDown: { ...processState.runtime.loaded.params.switchDown, handoffNoteCustomType: HANDOFF_NOTE_CUSTOM_TYPE },
      }),
      ...(processState.runtime.loaded.params.writeGate === undefined ? {} : {
        writeGate: {
          ...processState.runtime.loaded.params.writeGate,
          blockReasonDigest: WRITE_GATE_BLOCK_REASON_DIGEST,
          ...(processState.runtime.loaded.params.writeGate.rules?.includes("identity_item_swap")
            ? { identitySwapBlockReasonDigest: WRITE_GATE_IDENTITY_SWAP_BLOCK_REASON_DIGEST } : {}),
        },
      }),
      ...(processState.runtime.writeJudge === undefined ? {} : {
        writeJudge: {
          ...processState.runtime.writeJudge.params, digest: processState.runtime.writeJudge.digest,
          blockReasonDigest: WRITE_JUDGE_BLOCK_REASON_DIGEST, costSource: processState.runtime.writeJudge.rateCardNote,
        },
      }),
      ...(processState.runtime.routerV41 === undefined ? {} : {
        routerV41: {
          armId: processState.runtime.routerV41.log.armId, paramsDigest: processState.runtime.routerV41.log.paramsDigest,
          startsDigest: processState.runtime.routerV41.section.starts.digest, typeLabel: processState.runtime.routerV41.typeLabel,
          typeLabelSource: processState.runtime.routerV41.typeLabelSource, adapterId: processState.runtime.routerV41.adapter?.id ?? (processState.runtime.routerV41.codingGate === null ? "none (coding path: no commit gate)" : "none (coding path: coding commit gate)"),
          toolSemanticsDigest: processState.runtime.routerV41.semantics?.digest ?? null, toolSemanticsPin: processState.runtime.routerV41.section.params.params.toolSemantics,
          recognition: { environment: "on", jev: processState.runtime.routerV41.recognitionQuestions === null ? "off" : "on" },
          errorSignals: processState.runtime.routerV41.section.params.params.switches.errorSignals === true ? { enabledWorkloads: DEFAULT_ERROR_SIGNAL_PARAMS.enabledWorkloads } : "off",
          sweJev: {
            startTier: processState.runtime.routerV41.section.params.params.switches.jevStartTier === true ? "on" : "off",
            trajectory: processState.runtime.routerV41.section.params.params.switches.jevTrajectory === true ? "on" : "off",
            prefinish: processState.runtime.routerV41.section.params.params.switches.jevPrefinish === true ? "on" : "off",
            obligationLedger: processState.runtime.routerV41.section.params.params.switches.jevObligationLedger === true ? "on" : "off",
            codingGate: processState.runtime.routerV41.codingGate === null ? "off" : processState.runtime.routerV41.codingGate.jev === "disabled" ? "disabled"
              : { checks: processState.runtime.routerV41.section.params.params.codingGate?.checks ?? [], reask: processState.runtime.routerV41.section.params.params.switches.gateJevReask === true ? "on" : "off" },
            circuitBreaker: processState.runtime.routerV41.section.params.params.jev.circuitBreaker ?? "off",
            ...(processState.runtime.routerV41.section.params.params.swe === undefined ? {} : { swe: processState.runtime.routerV41.section.params.params.swe }),
          },
          decisionLog: processState.runtime.routerV41.writer.path,
          ...(processState.runtime.routerV41.section.params.params.perf === undefined ? {} : { perf: processState.runtime.routerV41.section.params.params.perf }),
          ...(processState.runtime.routerV41.v6 == null ? {} : { v6: { revision: ROUTER_V6_REVISION, switches: processState.runtime.routerV41.v6.params.switches, label: processState.runtime.routerV41.v6.label,
            recognitionJev: processState.runtime.routerV41.v6.recognitionJev === null ? "off" : "build-order", stepFacts: processState.runtime.routerV41.v6.stepFacts === null ? "off" : "on",
            stepFactsDe: processState.runtime.routerV41.v6.stepFactsDe === null ? "off" : "merged", jev: processState.runtime.routerV41.jev === null ? "unavailable (deterministic path)" : "on",
            servingOnlineHealth: processState.runtime.routerV41.section.params.params.switches.servingOnlineHealth === true ? "on" : "off" } }),
          jev: processState.runtime.routerV41.jev === null ? "off" : { model: processState.runtime.routerV41.jev.model, endpoint: processState.runtime.routerV41.jev.endpoint },
          ...(processState.runtime.routerV41.v7 == null ? {} : { v7: routerV7InstallSummary(processState.runtime.routerV41.v7) }),
          switchPolicy: "not consulted", errorFallback: "off (Phi error-fallback chain not used by this gate)",
        },
      }),
      ...(processState.runtime.syLatch === undefined ? {} : {
        syLatch: {
          ...processState.runtime.syLatch.params, digest: processState.runtime.syLatch.digest,
          costSource: processState.runtime.syLatch.rateCardNote, switchPolicy: "not consulted",
        },
      }),
    });
    // ROUTER-V6 EV gate: an arm without V (and no override) blocks every switch until `/router value`; an arm with a declared
    // starting default (valueProvenance, router:v6-full) shows it as a default.
    const evP = processState.runtime.routerV41?.v6?.params;
    if (evP?.switches.evSwitching === true && evP.ev !== null && evP.ev.valuePerSolveUsd === null) {
      const text = "router v6: the EV gate's value per solved task (V) is not declared by this arm — every switch is held (ev_unknown) until `/router value <$>`";
      record("router_v6_ev_value_undeclared", { overrides: evP.ev.valueOverrides.length, severity: "warning" });
      try { (ctx as { ui?: { notify?: (m: string, t?: string) => void } } | undefined)?.ui?.notify?.(text, "warning"); } catch { /* best effort */ }
      // Persistent footer status until V is set (cleared by `/router value <$>`).
      try { (ctx as { ui?: { setStatus?: (k: string, t: string | undefined) => void } } | undefined)?.ui?.setStatus?.("router-ev", "router EV: V unset → switches held (/router value <$>)"); } catch { /* best effort */ }
    } else if (evP?.switches.evSwitching === true && evP.ev !== null && evP.ev.valueProvenance !== undefined) {
      // Declared starting default (router:v6-full): no warning; the footer shows it is a default the user can adjust.
      record("router_v6_ev_value_default", { valuePerSolveUsd: evP.ev.valuePerSolveUsd, provenance: evP.ev.valueProvenance });
      try { (ctx as { ui?: { setStatus?: (k: string, t: string | undefined) => void } } | undefined)?.ui?.setStatus?.("router-ev", `router EV: V $${evP.ev.valuePerSolveUsd} (default)`); } catch { /* best effort */ }
    }
    // ROUTER-V6 (review L8): a missing Jev key silently changed the router to its deterministic path; say so loudly.
    if (processState.runtime.routerV41?.v6?.jevKeyMissing === true) {
      const text = `router v6: ${JEV_API_KEY_ENV} is not set — Jev step facts / recognition / coding-gate checks are OFF; running the deterministic fallback path`;
      record("router_v6_jev_unavailable", { reason: `${JEV_API_KEY_ENV} missing`, path: "deterministic", severity: "warning" });
      warnLine(`${text}`);
      try { (ctx as { ui?: { notify?: (m: string, t?: string) => void } } | undefined)?.ui?.notify?.(text, "warning"); } catch { /* best effort */ }
    }
    const randomMixParams = processState.runtime.loaded.params.randomMix;
    if (randomMixParams?.enabled === true && processState.randomMix === undefined) {
      const coinKey = pi.getFlag(RANDOM_MIX_COIN_KEY_FLAG);
      if (typeof coinKey !== "string" || coinKey.trim() === "") {
        processState.randomMix = { coinKey: null, calls: 0 };
        record("random_mix_refused", { reason: `--${RANDOM_MIX_COIN_KEY_FLAG} is required with params.randomMix; no coin is drawn and every call stays on the launch action` });
      } else {
        processState.randomMix = { coinKey, calls: 0 };
        record("random_mix_installed", { ...randomMixParams, coinKey, frontier: processState.runtime.loaded.params.policy.frontierAction,
          cheap: processState.runtime.loaded.params.policy.cheapAction, switchPolicy: "not consulted" });
      }
    }
  });

  /**
   * RANDOM-MIX-V1: draw the seeded coin for the next agent call and apply it,
   * at a user-turn start (`before_agent_start`) or a quiescent tool boundary.
   * One `random_mix_decision` row per call: proposed/applied; served unknown.
   */
  const randomMixAt = async (ctx: ExtensionContext, hook: "before_agent_start" | "tool_boundary", boundaryToolCallId?: string): Promise<void> => {
    const rt = runtime();
    const params = rt?.loaded.params.randomMix;
    const st = processState.randomMix;
    if (rt === undefined || params?.enabled !== true || st === undefined || st.coinKey === null) {
      if (hook === "tool_boundary") boundary().releaseTurn();
      return;
    }
    const d = decideRandomMix({ params, frontier: rt.loaded.params.policy.frontierAction, cheap: rt.loaded.params.policy.cheapAction,
      coinKey: st.coinKey, callIndex: st.calls });
    const current = currentAction(ctx);
    let applied: Record<string, unknown>;
    if (current === undefined) {
      applied = { kind: "refused", action: "unknown", reason: "current exact action is unknown" };
    } else if (sameAction(current, d.proposed)) {
      applied = { kind: "unchanged", action: current, reason: "already_current" };
    } else if (boundary().status.kind === "blocked" || boundary().status.kind === "disabled") {
      applied = { kind: "refused", action: current, reason: `boundary is ${boundary().status.kind}` };
    } else {
      let owning = true;
      const apply: ApplyExactAction = createTransactionalApplication({
        currentAction: () => currentAction(ctx),
        findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
        setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
        setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
        ownershipIsCurrent: () => hook === "tool_boundary" ? boundary().applicationOwnershipIsCurrent()
          : owning && boundary().status.kind !== "blocked" && boundary().status.kind !== "disabled",
        issuingActionMatches: (action) => hook === "tool_boundary" ? boundary().issuingActionMatches(action) : sameAction(action, current),
      });
      let result: { readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string };
      try {
        result = await runAsControlMutation(gateCause(`random-mix:${st.calls}`, d.proposed),
          () => hook === "tool_boundary" ? boundary().applyAt(d.proposed, apply) : apply(d.proposed, current, []));
      } catch {
        result = { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
      } finally {
        owning = false;
      }
      applied = result.kind === "applied" ? { kind: "applied", action: d.proposed, from: current }
        : { kind: "rejected", action: currentAction(ctx) ?? "unknown", reason: result.reason };
    }
    record("random_mix_decision", {
      hook, callIndex: d.callIndex, coinKey: d.coinKey, seed: params.seed, u: d.u, pCheap: d.pCheap, side: d.side, reason: d.reason,
      current: current ?? "unknown", proposed: d.proposed, applied, served: "unknown",
      ...(boundaryToolCallId === undefined ? {} : { boundaryToolCallId }),
    });
    if (hook === "tool_boundary" && applied.kind !== "applied") boundary().releaseTurn();
  };

  /**
   * SY-LATCH-V2 (Switchyard escalation router): at a quiescent tool boundary
   * while the cheap action is in force, one judge call on the condensed
   * trajectory; the streak follows escalation.rs (fresh evidence, same
   * category, unavailable preserves); at `confirmations` the strong action is
   * applied once and no judge runs again. The switch policy is not consulted.
   * Judge rows reuse the write-judge accounting events (`pre_commit_judge*`,
   * settled by native-cell `settleWriteJudge` into the writeJudge role).
   */
  const syLatchAt = async (ctx: ExtensionContext, boundaryToolCallId: string): Promise<void> => {
    const rt = runtime();
    const sl = rt?.syLatch;
    if (rt === undefined || sl === undefined || !sl.params.enabled) { boundary().releaseTurn(); return; }
    const p = sl.params;
    const before = processState.syLatch ?? INITIAL_SY_LATCH_STATE;
    const current = currentAction(ctx);
    const base = { boundaryToolCallId, current: current ?? "unknown", served: "unknown" };
    if (before.latched) { boundary().releaseTurn(); return; }
    if (current === undefined || !sameAction(current, p.cheapAction)) {
      record("sy_latch_decision", { ...base, stepReason: "not_cheap_action", streak: before.streak, category: before.category, latched: false, judgeCalled: false, applied: { kind: "none" } });
      boundary().releaseTurn();
      return;
    }
    let state = before;
    let stepReason: string;
    let judgeId: string | null = null;
    if (before.streak >= p.confirmations) {
      stepReason = "latch_retry"; // an earlier latch application was rejected; re-apply without judging
      state = { ...before, latched: true };
    } else if (before.judgeCalls >= p.maxJudgeCallsPerCell) {
      stepReason = "judge_cap";
    } else {
      judgeId = `sy-latch-judge:${randomUUID()}`;
      const judgeAction = p.judge.action;
      const rowBase = { judgeId, mechanism: "sy_latch", judgeParamsDigest: sl.digest, issuingAction: current, judgeCallIndex: before.judgeCalls + 1, boundaryToolCallId };
      record("pre_commit_judge_dispatched", { ...rowBase, proposedAction: judgeAction });
      let branchMessages: unknown[] = [];
      try {
        branchMessages = ((ctx.sessionManager?.getBranch?.() ?? []) as readonly BranchEntryLike[])
          .filter((e) => e?.type === "message" && e.message !== undefined).map((e) => e.message as unknown);
      } catch { branchMessages = []; }
      const onBranch = new Set(branchMessages.map((m) => (m as { toolCallId?: unknown }).toolCallId).filter((id): id is string => typeof id === "string"));
      const pending = [...(processState.syLatchResults?.values() ?? [])].filter((r) => !onBranch.has(r.toolCallId));
      let systemPrompt: string | undefined;
      try { systemPrompt = (ctx as { getSystemPrompt?: () => string }).getSystemPrompt?.(); } catch { systemPrompt = undefined; }
      let receipt: SyLatchJudgeReceipt | undefined;
      let thrown: string | undefined;
      try {
        receipt = await (options.runSyLatchJudge ?? runSyLatchJudge)({
          registry: ctx.modelRegistry as unknown as WriteJudgeModelRegistry,
          messages: [...branchMessages, ...pending],
          ...(systemPrompt === undefined ? {} : { systemPrompt }),
          judge: p.judge,
          ...(sl.rateCard === undefined ? {} : { rateCard: sl.rateCard }),
          ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
          onLateUsage: (late) => record("pre_commit_judge_late_usage", {
            judgeId, mechanism: "sy_latch", promptDigest: late.promptDigest, stopReason: late.stopReason,
            usage: known(late.usage, "phi:modelRegistry.complete.usage (late)"), costUsd: writeJudgeCost(late.usage, judgeAction, sl.rateCard),
          }),
        });
      } catch (error) {
        thrown = error instanceof Error ? error.message : String(error);
      }
      const verdict = receipt?.verdict ?? null;
      if (receipt === undefined) {
        record("pre_commit_judge", {
          ...rowBase, verdict: null, reasonCode: "provider_error", called: "unknown", costUsd: unknownEvidence(`judge threw: ${thrown}`),
          usage: unknownEvidence("judge threw"), proposedAction: judgeAction, servedAction: unknownEvidence("judge threw"), failure: thrown,
        });
      } else {
        const { rawText, verdict: v, ...rest } = receipt;
        record(receipt.called ? "pre_commit_judge" : "pre_commit_judge_unavailable", {
          ...rowBase, ...rest,
          // settleWriteJudge verdict vocabulary: a qualifying escalate vote counts as escalate, a decline as approve.
          verdict: v === null ? null : v.escalate && v.category !== "none" ? "escalate" : "approve",
          syVerdict: v === null ? null : { escalate: v.escalate, category: v.category, newEvidence: v.newEvidence },
          // Judge text can name entity ids; only its digest and length leave this scope.
          rawTextDigest: rawText === null ? null : digestOf(rawText), rawTextChars: rawText === null ? null : rawText.length,
          reasonDigest: v === null ? null : digestOf(v.reason),
        });
      }
      const step = stepSyLatch(before, verdict, p);
      state = { ...step.state, judgeCalls: before.judgeCalls + 1 };
      stepReason = step.reason;
    }
    let applied: Record<string, unknown> = { kind: "none" };
    if (state.latched) {
      if (boundary().status.kind === "blocked" || boundary().status.kind === "disabled") {
        applied = { kind: "refused", reason: `boundary is ${boundary().status.kind}` };
      } else {
        const apply: ApplyExactAction = createTransactionalApplication({
          currentAction: () => currentAction(ctx),
          findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
          setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
          setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
          ownershipIsCurrent: () => boundary().applicationOwnershipIsCurrent(),
          issuingActionMatches: (action) => boundary().issuingActionMatches(action),
        });
        let result: { readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string };
        try {
          result = await runAsControlMutation(gateCause(`sy-latch:${judgeId ?? boundaryToolCallId}`, p.strongAction),
            () => boundary().applyAt(p.strongAction, apply));
        } catch {
          result = { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
        }
        applied = result.kind === "applied" ? { kind: "applied", action: p.strongAction, from: current } : { kind: "rejected", action: currentAction(ctx) ?? "unknown", reason: result.reason };
      }
      // Only an applied latch is permanent; otherwise the streak stays at confirmations and the next boundary retries.
      if (applied.kind !== "applied") state = { ...state, latched: false };
    }
    processState.syLatch = Object.freeze(state);
    record("sy_latch_decision", {
      ...base, judgeId, stepReason, streak: state.streak, category: state.category, latched: state.latched,
      judgeCalls: state.judgeCalls, confirmations: p.confirmations, proposed: state.latched || applied.kind !== "none" ? p.strongAction : current, applied,
    });
    if (applied.kind !== "applied") boundary().releaseTurn();
  };

  /**
   * ROUTER-V41 start (design v4.1 step 1): the first agent start of the cell is the new request (declared start for
   * the type label); later user turns are follow-ups that keep the current action (ladder latch persists). Native
   * launches at the declared start, so the usual outcome is `unchanged`; a mismatch is applied transactionally.
   */
  const routerV41Start = async (ctx: ExtensionContext, prompt: string): Promise<void> => {
    const rt = runtime()?.routerV41;
    if (rt === undefined) return;
    const st = processState.routerV41 ??= { started: false, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const current = currentAction(ctx);
    const params = rt.section.params.params;
    // ROUTER-V5 type recognition at a new request: environment (active tool set) → Jev Choice on an ambiguous
    // environment (switch) → the given label → global default. Follow-ups keep the request's recognition.
    let jevCalls: readonly import("../src/router-v41/types.ts").JevCallLog[] = [];
    let recognition = st.recognition;
    // ROUTER-V5 SWE start tier: one typed Jev request on the issue text, launched beside recognition (used only when the
    // resolved type is a coding type).
    const tierAsk = !st.started && rt.adapter === null && params.switches.jevStartTier === true && rt.jev !== null && params.swe !== undefined
      ? askStartTier({ jev: rt.jev, swe: params.swe, pinnedModel: params.jev.pinnedModel, deadlineMs: params.deadlines.recognitionMs, now: options.now ?? Date.now,
        state: () => tagSwebenchIssue(options.sweEnv === undefined ? {} : { env: options.sweEnv }) })
      : null;
    // ROUTER-V5 SWE obligation ledger: one extraction on the issue text, launched beside the start tier (coding types only).
    const ledgerAsk = !st.started && rt.adapter === null && params.switches.jevObligationLedger === true && rt.jev !== null && params.swe?.obligations !== undefined
      ? askObligationLedger({ jev: rt.jev, obligations: params.swe.obligations, pinnedModel: params.jev.pinnedModel, deadlineMs: params.deadlines.recognitionMs,
        now: options.now ?? Date.now, state: () => tagSwebenchIssue(options.sweEnv === undefined ? {} : { env: options.sweEnv }) })
      : null;
    if (!st.started || recognition === undefined) {
      let tools: string[] = [];
      let toolsNote = "";
      try {
        tools = typeof pi.getActiveTools === "function" ? [...pi.getActiveTools()] : [];
        if (typeof pi.getActiveTools !== "function") toolsNote = " (pi.getActiveTools unavailable)";
      } catch {
        toolsNote = " (pi.getActiveTools threw)";
      }
      const environment = recognizeFromEnvironment({ tools, callSite: `phi:before_agent_start${toolsNote}` });
      let jevRecognized: TypeRecognition["recognized"] = unknownEvidence(params.switches.jevRecognition ? "environment decisive; Jev not asked" : "jevRecognition switch off");
      if (environment.type === "ambiguous" && rt.recognitionQuestions !== null && rt.jev !== null) {
        const asked = await askRecognition({
          jev: rt.jev, questions: rt.recognitionQuestions, params, now: options.now ?? Date.now,
          state: () => {
            // Coding path (SWE cell): the issue text from the pinned subset only (swebench-issue), never the prompt.
            if (rt.adapter === null) return tagSwebenchIssue(options.sweEnv === undefined ? {} : { env: options.sweEnv });
            // No τ² receipt binding: the prompt itself (redacted, audited; SPEC §5 2026-10-10).
            if (rt.domain === null || rt.taskId === null) return tagRealSessionFirstTurn({ sessionId: rt.log.requestKey, text: prompt });
            return tagTau2LiveFirstUserTurn({ cell: { domain: rt.domain as Tau2Domain, taskId: rt.taskId }, text: prompt });
          },
        });
        jevRecognized = asked.recognized;
        jevCalls = asked.jevCalls;
      }
      recognition = decideRecognition({
        environment, givenLabel: known(rt.typeLabel, rt.typeLabelSource), jevEnabled: params.switches.jevRecognition, jev: jevRecognized,
        minTopProbability: params.recognition.minTopProbability,
        // Coding path: types sharing a declared start are one group (design v5 step 3: confusing them is free).
        ...(rt.adapter === null ? { mergeGroups: Object.fromEntries(rt.section.starts.entries.map((e) => [e.type, formatActionSpec(e.action)])) } : {}),
      });
      st.recognition = recognition;
      record("router_v41_recognition", {
        via: recognition.via, environment: recognition.environment, activeTools: tools.length, givenLabel: rt.typeLabel,
        recognized: recognition.recognized.state === "known" ? recognition.recognized.value : "unknown",
        agrees: recognition.agrees.state === "known" ? recognition.agrees.value : "unknown", jevCalls: jevCalls.length,
      });
    }
    let resolution = resolveStartAction({ isFollowUp: st.started, currentAction: current ?? null, recognition }, null, params, rt.section.starts);
    if (tierAsk !== null) {
      const tier = await tierAsk;
      jevCalls = [...jevCalls, ...tier.jevCalls];
      const coding = resolution.kind === "new_request" && resolution.typeUsed !== null && CODING_TYPE_LABELS.includes(resolution.typeUsed);
      st.startTier = tier.decision;
      record("router_v41_start_tier", {
        decision: tier.decision, used: coding, declaredStart: resolution.action, proposed: coding ? tier.decision.action : resolution.action,
        typeUsed: resolution.kind === "new_request" ? resolution.typeUsed : null, jevCalls: tier.jevCalls.map((c) => ({ outcome: c.outcome, latencyMs: c.latencyMs })),
      });
      if (coding && resolution.kind === "new_request") resolution = Object.freeze({ ...resolution, action: tier.decision.action, via: "start_tier" as const });
    }
    if (ledgerAsk !== null) {
      const asked = await ledgerAsk;
      jevCalls = [...jevCalls, ...asked.jevCalls];
      const coding = resolution.kind === "new_request" && resolution.typeUsed !== null && CODING_TYPE_LABELS.includes(resolution.typeUsed);
      if (coding) st.obligations = { ledger: asked.ledger };
      else delete st.obligations;
      record("router_v41_obligation_ledger", {
        used: coding, answered: asked.ledger.answered, active: asked.ledger.active, probabilities: asked.ledger.probabilities, revision: asked.ledger.revision,
        jevCalls: asked.jevCalls.map((c) => ({ outcome: c.outcome, latencyMs: c.latencyMs })),
      });
    }
    if (resolution.kind === "new_request") st.typeUsed = resolution.typeUsed ?? null;
    st.started = true;
    let applied: Record<string, unknown> = { kind: "unchanged", reason: resolution.kind === "keep_current" ? "follow_up" : "already_current" };
    if (resolution.kind === "new_request") {
      st.ladder = initialLadderState(rt.log.requestKey);
      st.priorFlags = [];
      // ROUTER-V5 error signals: only with the switch and a visible-error workload type (resolved type, else the label).
      const semantics = params.switches.errorSignals === true ? errorSignalSemanticsForType(resolution.typeUsed ?? rt.typeLabel, defaultBfclToolEffects) : null;
      if (semantics === null) delete st.errorSignals;
      else st.errorSignals = { signals: initialErrorSignalState(), semantics };
      if (rt.trajectoryQuestions !== null || rt.v6 != null) st.trajectory = { state: initialTrajectoryState(), chain: Promise.resolve(), asked: 0 };
      const v6s = v6state();
      if (v6s !== null) {
        v6s.tasks += 1;
        try { v6s.taskBranchStart = ((ctx.sessionManager?.getBranch?.() ?? []) as readonly unknown[]).length; } catch { v6s.taskBranchStart = 0; }
        v6s.factPolicy = initialFactPolicyState();
        v6s.finishUsed = 0;
        if (v6s.startUntracked === null && rt.v6?.params.switches.codingGateExtraRules === true) v6s.startUntracked = v6Untracked(rt.codingGate?.checkoutRoot ?? rt.v6.cwd);
      }
      if (params.switches.jevPrefinish === true || st.obligations !== undefined) st.prefinish = { used: 0, edits: 0 };
      // ROUTER-V5 down-switching: the floor `start` is this request's resolved start action.
      if (rt.deescalation != null) st.deescalation = { state: initialDeescalationState(resolution.action), commands: new Map(), errored: new Set(), testPassed: new Set(), gatePassed: new Set(), lastBlocked: null };
      else delete st.deescalation;
      if (current === undefined) applied = { kind: "refused", reason: "current exact action is unknown" };
      else if (!sameAction(current, resolution.action)) {
        if (boundary().status.kind === "blocked" || boundary().status.kind === "disabled") {
          applied = { kind: "refused", reason: `boundary is ${boundary().status.kind}` };
        } else {
          let owning = true;
          const apply: ApplyExactAction = createTransactionalApplication({
            currentAction: () => currentAction(ctx),
            findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
            setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
            setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
            ownershipIsCurrent: () => owning && boundary().status.kind !== "blocked" && boundary().status.kind !== "disabled",
            issuingActionMatches: (action) => sameAction(action, current),
          });
          let result: { readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string };
          try {
            result = await runAsControlMutation(gateCause("router-v41:start", resolution.action), () => apply(resolution.action, current, []));
          } catch {
            result = { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
          } finally {
            owning = false;
          }
          applied = result.kind === "applied" ? { kind: "applied", from: current } : { kind: "rejected", reason: result.reason };
        }
      }
      if (v6s !== null) v6s.taskStart = { action: resolution.action, status: taskStartStatus(applied.kind) };
    }
    if (st.errorSignals !== undefined) st.errorSignals.signals = noteUserMessage(st.errorSignals.signals);
    const readback = currentAction(ctx);
    record("router_v41_start", { resolution, typeLabel: rt.typeLabel, via: recognition.via, current: current ?? "unknown", applied, appliedAction: readback ?? "unknown", served: "unknown",
      errorSignals: st.errorSignals === undefined ? "off" : st.errorSignals.semantics.id });
    await v41Log({
      ...v41Header(rt.log, v41RecordId(), v41Now(), st.step), kind: "request_start", resolution, recognition, jevCalls,
      actions: v41Actions(resolution.action, readback, "router-v41:resolveStartAction"),
      cost: { jevUsd: jevCalls.length === 0 ? known(0, "no Jev call at this request start") : sumJevCost(jevCalls), gateWallMs: notApplicable("request start, no gate") },
    } as DecisionLogRecord);
  };

  /** Apply an action at a user-turn start (quiescent: no tool pending) through the shared transactional path. */
  const applyAtTurnStart = async (ctx: ExtensionContext, target: ExactAction, current: ExactAction, cause: string): Promise<Record<string, unknown>> => {
    if (sameAction(current, target)) return { kind: "unchanged", reason: "already_current" };
    // ROUTER-V6 effort collapse: two rungs of one collapsed group are one served configuration → no switch.
    if (sameServed(v6Collapse(), current, target)) return { kind: "unchanged", reason: "effort_collapsed (same served configuration)" };
    if (boundary().status.kind === "blocked" || boundary().status.kind === "disabled") return { kind: "refused", reason: `boundary is ${boundary().status.kind}` };
    let owning = true;
    const apply: ApplyExactAction = createTransactionalApplication({
      currentAction: () => currentAction(ctx),
      findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
      setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
      setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
      ownershipIsCurrent: () => owning && boundary().status.kind !== "blocked" && boundary().status.kind !== "disabled",
      issuingActionMatches: (action) => sameAction(action, current),
    });
    try {
      const r = await runAsControlMutation(gateCause(cause, target), () => apply(target, current, []));
      return r.kind === "applied" ? { kind: "applied", from: current } : { kind: "rejected", reason: r.reason };
    } catch {
      return { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
    } finally {
      owning = false;
    }
  };

  const factRow = (f: Fact<unknown>): Record<string, unknown> => ({ value: f.value, via: f.via, p: f.p, status: f.status, ...(f.reason === null ? {} : { reason: f.reason }) });
  /** Previous user message and the assistant's text reply before `prompt` on the session branch ("" when unknown). */
  const v6PreviousExchange = (ctx: ExtensionContext, prompt: string): { user: string; assistant: string } => {
    let branch: readonly { type?: string; message?: { role?: string; content?: unknown } }[] = [];
    try { branch = (ctx.sessionManager?.getBranch?.() ?? []) as typeof branch; } catch { branch = []; }
    const text = (c: unknown): string => typeof c === "string" ? c
      : Array.isArray(c) ? c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n") : "";
    const msgs = branch.filter((e) => e?.type === "message" && e.message !== undefined).map((e) => e.message!);
    let end = msgs.length;
    // Phi may already have appended the current prompt to the branch.
    if (end > 0 && msgs[end - 1]!.role === "user" && text(msgs[end - 1]!.content) === prompt) end -= 1;
    let user = "";
    let assistant = "";
    for (let i = end - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.role === "assistant" && assistant === "") assistant = text(m.content);
      if (m.role === "user") { user = text(m.content); break; }
    }
    return { user, assistant: assistant.slice(-4000) };
  };

  /**
   * ROUTER-V6 start (spec §v6.5.1 new user message, §v6.6 start/follow-up, §v6.10.2, §v6.10.4): classify new task vs
   * follow-up (deterministic cue rule, sticky); a new task resolves its start (alias label → Jev L1 + adaptive menu →
   * signals only when Jev cannot answer → global default) on the real-use declared table and resets the per-task state;
   * a follow-up keeps the current logical action. Long-context eligibility is checked at every user turn.
   */
  const routerV6Start = async (ctx: ExtensionContext, prompt: string, imageCount: number | null = null): Promise<void> => {
    const rt = runtime()!.routerV41!;
    const v6 = rt.v6!;
    const vs = v6state()!;
    const params = rt.section.params.params;
    const st = processState.routerV41 ??= { started: false, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const nowMs = (options.now ?? Date.now)();
    // Review L7: an escalation decided in the previous turn but never applied (the turn ended text-only, no quiescent tool
    // boundary) does not carry into this user turn's first tool boundary: drop it and roll its latch back.
    v6DropPending(`next user turn: ${prompt === "" ? "(empty)" : "new message"}`);
    if (!vs.controls.routerOn) {
      record("router_v6_start", { skipped: "router off (plain Phi)" });
      vs.lastUserAt = nowMs;
      coldRouterOffTurn();
      return;
    }
    // A user turn is quiescent: a boundary blocked by an earlier abort or interleaving re-arms here (v6 only; never while pinned).
    if (boundary().status.kind === "blocked" && vs.controls.pin === null) {
      record("router_v6_boundary_reset", { reason: (boundary().status as { reason?: string }).reason ?? "blocked" });
      processState.boundary = new ContinuityGateBoundary({ enabled: true });
    }
    // Live A/B unit task_cold: a cold new task may be a new randomization unit (both arms; before the arm is consulted).
    if (v6.params.liveAB !== undefined && processState.liveAB !== undefined) await liveAbTaskUnit(ctx, prompt, nowMs, v6.params.liveAB);
    // Live A/B control arm: the fixed control start at the first message, then no routing decision (no recognition or start Jev).
    if (vs.controls.liveabControl === true && v6.params.liveAB !== undefined) {
      await liveAbControlStart(ctx, prompt, nowMs, v6.params.liveAB);
      return;
    }
    let branchLen = 0;
    try { branchLen = ((ctx.sessionManager?.getBranch?.() ?? []) as readonly unknown[]).length; } catch { branchLen = 0; }
    const current = currentAction(ctx);
    let follow0 = v6.params.switches.followUpCue
      ? classifyFollowUp({ text: prompt, firstTask: !st.started || vs.forceNewTask, idleMs: vs.lastUserAt === null ? null : nowMs - vs.lastUserAt, cwd: v6.cwd, idleGapMs: v6.params.followUp.idleGapMs })
      : { kind: (!st.started || vs.forceNewTask ? "new_task" : "follow_up") as "new_task" | "follow_up", cue: (!st.started ? "first_task" : "default_follow_up") as "first_task" | "default_follow_up" };
    // ROUTER-V6 Jev Q1/Q2 (turn relation at a later user message; switches jevTurnRelation / jevUserCorrection): Q1 alone
    // decides new task (P(new_task) > threshold → re-run the start) vs stay; with Jev unavailable (always on real sessions
    // until rollout) the deterministic turnCues decide, with the §v6.5.1 cue rule's new-task cues kept. A correction
    // (Q1 `correction` or Q2 > threshold) is an outcome proxy: logged, never moves the action.
    let turnRelation: import("../src/router-v41/turn-relation.ts").TurnRelationDecision | null = null;
    const laterTurn = st.started && !vs.forceNewTask;
    if (laterTurn && v6.params.turnRelation !== undefined && (v6.params.switches.jevTurnRelation === true || v6.params.switches.jevUserCorrection === true)) {
      const previous = v6PreviousExchange(ctx, prompt);
      turnRelation = await decideTurnRelation({
        params: v6.params.turnRelation, questionFile: v6.turnRelationFile, q1: v6.params.switches.jevTurnRelation === true, q2: v6.params.switches.jevUserCorrection === true,
        jev: v6.recognitionJev, pinnedModel: params.jev.pinnedModel, now: options.now ?? Date.now, previous, message: prompt,
        state: () => (options.routerV6TurnState ?? tagRealSessionTurn)({ sessionId: v6.sessionId, previous, message: prompt }),
      });
      vs.lastTurnRelation = turnRelation;
      if (v6.params.switches.jevTurnRelation === true) {
        const cueNew = turnRelation.via === "turn_cues" && follow0.kind === "new_task" && follow0.cue !== "default_follow_up";
        follow0 = turnRelation.newTask ? { kind: "new_task", cue: turnRelation.via === "jev_q1" ? "jev_q1_new_task" : "turn_cues_new_task" }
          : cueNew ? follow0 : { kind: "follow_up", cue: turnRelation.via === "jev_q1" ? "jev_q1_stay" : "default_follow_up" };
      }
      record("router_v6_turn_relation", { relation: turnRelation.relation, newTask: turnRelation.newTask, correction: turnRelation.correction, via: turnRelation.via,
        q1: turnRelation.q1, q2: turnRelation.q2, cues: turnRelation.cues, follow: follow0 });
      if (turnRelation.correction) record("router_v6_user_correction", { via: turnRelation.via, q1: turnRelation.q1.probabilities?.correction ?? null, q2: turnRelation.q2.userCorrection,
        cue: turnRelation.cues.correction, task: vs.tasks, proxy: "outcome_proxy_user_correction (spec §v6.9 #4; local-only, log only)" });
    }
    const follow = follow0;
    // Manual selection = this task only (human decision 2026-10-09, option B): a model / thinking-level selection made
    // before an earlier message is released when this message starts a new task; `/router use` (source command) stays.
    if (follow.kind === "new_task" && vs.controls.pin !== null && vs.controls.pin.source !== "command" && vs.taskPinAtMsg != null && v6MsgSeq > vs.taskPinAtMsg + 1) {
      const released = vs.controls.pin;
      vs.controls.pin = null;
      vs.taskPinAtMsg = null;
      processState.boundary = new ContinuityGateBoundary({ enabled: true });
      record("router_v6_user_select", { event: "released", scope: "task", source: released.source, cue: follow.cue });
      await v6Control(ctx, "user_select_released", { source: released.source, scope: "task", reason: `new task (${follow.cue}); router resumes the start decision`,
        releasedAction: released.action === null ? "unknown" : formatActionSpec(released.action) });
    }
    // ROUTER-V6 Jev catalogue v2 (params.v6.requestFacts; each question its own request; real sessions send the redacted message).
    const rf = v6.params.requestFacts;
    const rfState = (previous: { user: string; assistant: string } | null) => () => (options.routerV6RequestState ?? ((i: { sessionId: string; message: string; previous: { user: string; assistant: string } | null }) =>
      i.previous !== null ? tagRealSessionTurn({ sessionId: i.sessionId, previous: i.previous, message: i.message }) : tagRealSessionMessage({ sessionId: i.sessionId, message: i.message })))({ sessionId: v6.sessionId, message: prompt, previous });
    let userAccepts: Awaited<ReturnType<typeof askUserAccepts>> | null = null;
    if (laterTurn && rf !== undefined && v6.params.switches.jevUserAccepts === true) {
      // S5: positive outcome proxy (log only), the counterpart of Q2's correction.
      const previous = v6PreviousExchange(ctx, prompt);
      userAccepts = await askUserAccepts({ params: rf, questionFile: v6.requestFactsFile, jev: v6.recognitionJev, pinnedModel: params.jev.pinnedModel, now: options.now ?? Date.now, state: rfState(previous) });
      record("router_v6_user_accepts", { ...userAccepts.fact, accepted: userAccepts.fact.value, task: vs.tasks, proxy: "outcome_proxy_user_accepts (log only; §v6.9)" });
    }
    let requestFacts: RequestFacts | null = null;
    if (follow.kind === "new_task" && rf !== undefined && (v6.params.switches.jevOutputLength === true || v6.params.switches.jevEffortPref === true || v6.params.switches.jevProgLanguage === true || v6.params.switches.jevCurrentInfo === true)) {
      requestFacts = await askRequestFacts({ params: rf, questionFile: v6.requestFactsFile, jev: v6.recognitionJev, pinnedModel: params.jev.pinnedModel, now: options.now ?? Date.now, state: rfState(null), message: prompt,
        switches: { s1: v6.params.switches.jevOutputLength === true, s2: v6.params.switches.jevEffortPref === true, s3: v6.params.switches.jevProgLanguage === true, s4: v6.params.switches.jevCurrentInfo === true } });
      record("router_v6_request_facts", { outputLength: requestFacts.outputLength, effortPref: requestFacts.effortPref, progLanguage: requestFacts.progLanguage, currentInfo: requestFacts.currentInfo });
    }
    let effortPrefApplied: Record<string, unknown> | null = null;
    vs.lastUserAt = nowMs;
    vs.forceNewTask = false;
    let jevCalls: readonly import("../src/router-v41/types.ts").JevCallLog[] = [...(turnRelation?.jevCalls ?? []), ...(userAccepts?.jevCalls ?? []), ...(requestFacts?.jevCalls ?? [])];
    let resolution: import("../src/router-v41/types.ts").StartResolution;
    let recognitionRow: Record<string, unknown> = { asked: false };
    let margin: DecisionMargin | null = null;
    let ex: ReturnType<typeof v6Explore> = null;
    const givenLabel = v6.label === null ? unknownEvidence("no label (real session)") : known(v6.label, `--${ROUTER_V41_TYPE_LABEL_FLAG}`);
    let recognized: TypeRecognition["recognized"] = unknownEvidence("not asked");
    if (follow.kind === "follow_up" && current !== undefined) {
      resolution = Object.freeze({ kind: "keep_current" as const, action: logical(current) });
    } else {
      const alias = v6.label === null ? null : taskTypeForLabel(v6.label);
      let decision: import("../src/router-v41/task-recognition.ts").TaskTypeDecision;
      if (alias !== null) {
        decision = Object.freeze({ type: alias, via: "deterministic" as const, probability: 1, signals: { type: "ambiguous" as const, evidence: "not run: given label", scores: {} },
          l1: unknownEvidence("not asked: given label"), l2: unknownEvidence("not asked"), reason: `given label ${v6.label}` });
        recognitionRow = { asked: false, reason: "given label (benchmark alias)", alias };
      } else if (v6.wide !== null) {
        decision = null as never; // wide path resolves below without a v1 TaskTypeDecision
      } else {
        const rec = await recognizeTaskTypeV6({
          signals: { firstUserTurn: prompt }, jev: rt.v6!.recognitionJev, jevEnabled: v6.params.switches.jevTaskType, params: v6.params.recognition,
          pinnedModel: params.jev.pinnedModel, now: options.now ?? Date.now,
          // Real sessions: the first user message (redacted, audited; SPEC §5 2026-10-10).
          state: () => tagRealSessionFirstTurn({ sessionId: v6.sessionId, text: prompt }),
        });
        decision = rec.decision;
        jevCalls = [...jevCalls, ...rec.jevCalls];
        margin = rec.margin;
        const chosen = decision.l2.state === "known" ? decision.l2.value : decision.l1.state === "known" ? decision.l1.value : null;
        if (chosen !== null) recognized = known({ type: chosen.type, probabilities: chosen.probabilities }, `jev:${rec.via}`);
        recognitionRow = { asked: true, via: rec.via, jev: rec.jevStatus, type: decision.type, menu: rec.menu, signals: decision.signals.type };
      }
      if (v6.wide !== null) {
        // ROUTER-V6 WIDE TYPES: alias label → (Jev hierarchical/flat → signals v3 when Jev cannot answer) → declared v2 row /
        // domain default / global default, then trait floors and hard eligibility filters.
        const w = v6.wide;
        let ctxTokens: number | null = null;
        try { ctxTokens = (ctx as { getContextUsage?: () => { tokens?: number | null } | undefined }).getContextUsage?.()?.tokens ?? null; } catch { ctxTokens = null; }
        const wideAlias = v6.label === null ? null : (w.bundle.taxonomy.aliases[v6.label] ?? null);
        let wideType: string | null = wideAlias;
        let wideDomain: string | null = null;
        let traits;
        let simpleQuestion: { readonly fired: boolean; readonly currentInfo: boolean; readonly replaced: string | null; readonly why: string } | undefined;
        // Session context (params.v6.wideTypes.context): local git facts of Phi's working directory (ctx.cwd; the runtime cwd
        // when Phi does not expose one) + this message. These local git facts are never sent.
        const phiCwd = (ctx as { cwd?: unknown }).cwd;
        const sessionCtx = w.params.context !== undefined && (w.params.context.signals || w.params.context.codeRepoDefault)
          ? sessionContextSignals(prompt, collectSessionContext(typeof phiCwd === "string" && phiCwd !== "" ? phiCwd : v6.cwd, options.v6Git ?? defaultV6Git, imageCount)) : null;
        if (wideAlias === null) {
          const rec = await recognizeWide({
            bundle: w.bundle, params: w.params, signals: { firstUserTurn: prompt }, context: sessionCtx, traitInput: { imageCount, contextTokens: ctxTokens },
            jev: rt.v6!.recognitionJev, jevEnabled: v6.params.switches.jevTaskType, pinnedModel: params.jev.pinnedModel, now: options.now ?? Date.now,
            // Real sessions: the first user message (redacted, audited; SPEC §5 2026-10-10).
            state: () => tagRealSessionFirstTurn({ sessionId: v6.sessionId, text: prompt }),
          });
          wideType = rec.decision.type;
          wideDomain = rec.decision.domain;
          traits = rec.traits;
          simpleQuestion = rec.signals.simpleQuestion;
          jevCalls = [...jevCalls, ...rec.jevCalls];
          margin = rec.margin;
          const chosen = rec.l2.state === "known" ? rec.l2.value : rec.l1.state === "known" ? rec.l1.value : null;
          if (chosen !== null) recognized = known({ type: chosen.type, probabilities: chosen.probabilities }, `jev:${rec.decision.via}`);
          recognitionRow = { asked: true, wide: true, via: rec.decision.via, jev: rec.jevStatus, type: rec.decision.type, domain: rec.decision.domain, menu: rec.decision.menu,
            signals: { via: rec.signals.via, type: rec.signals.type, domain: rec.signals.domain }, reason: rec.decision.reason,
            ...(simpleQuestion === undefined ? {} : { simpleQuestion: { fired: simpleQuestion.fired, replaced: simpleQuestion.replaced, currentInfo: simpleQuestion.currentInfo, why: simpleQuestion.why } }) };
        } else {
          traits = detectTraits(w.bundle, { text: prompt, imageCount, contextTokens: ctxTokens, type: wideAlias });
          recognitionRow = { asked: false, wide: true, reason: "given label (benchmark alias)", alias: wideAlias };
        }
        const estimatedTokens = (ctxTokens ?? 0) + estimateTokens(prompt);
        // S4 (jevCurrentInfo): Jev's current-info read-off REPLACES the `web_current` pattern (precision 0); no Jev → unknown.
        if (v6.params.switches.jevCurrentInfo === true && requestFacts !== null) {
          const ci = requestFacts.currentInfo;
          traits = { ...traits, web_current: Object.freeze({ value: ci.value, source: ci.via === "jev" ? "jev" as const : "unknown" as const,
            evidence: ci.via === "jev" ? `S4 NQ2_current_info p ${ci.p!.toFixed(3)} vs ${rf!.currentInfoThreshold}` : `S4 unavailable (${ci.reason ?? "unknown"}); pattern not used` }) };
        }
        // Signals v7: a simple question needing current info (weather, news, today's price) records web_current when it is
        // otherwise unknown; no pool model has web access, so the selection logs it unsatisfiable and the economy start stays.
        if (simpleQuestion?.fired === true && simpleQuestion.currentInfo && traits.web_current?.value !== true && traits.web_current?.source !== "jev") {
          traits = { ...traits, web_current: Object.freeze({ value: true, source: "pattern" as const, evidence: "simple-question current-info cue (signals v7); no pool model has web access" }) };
        }
        // S7 (safetyFloorLogOnly): the pattern-only safety_sensitive min_tier floor becomes log-only (fired 7.4% at precision 0.05).
        const wb = v6.params.switches.safetyFloorLogOnly === true
          ? { ...w.bundle, traits: { ...w.bundle.traits, traits: w.bundle.traits.traits.map((t) => t.id === "safety_sensitive" && t.policy.kind === "min_tier"
            ? { ...t, policy: { kind: "log_only" as const, reason: "safetyFloorLogOnly: pattern-only floor is log-only (catalogue v2: fires 7.4% at precision 0.05)" } } : t) } } as typeof w.bundle
          : w.bundle;
        const ws = resolveWideStart({ type: wideType, domain: wideDomain, givenLabel, traits, estimatedTokens, measured: wb.preferences, ...(sessionCtx === null ? {} : { repoKind: sessionCtx.repo.kind }) }, wb, w.params);
        resolution = ws.resolution;
        // S2 (jevEffortPref): an explicit "thorough" moves the start effort +1 within the chosen tier (same model; only if
        // that member exists in the tier and the pool). "quick" is logged only (refine).
        if (v6.params.switches.jevEffortPref === true && requestFacts !== null && requestFacts.effortPref.value === "thorough") {
          const cur = ws.resolution.action;
          const tier = wb.tiers.tiers[ws.selection.tierIndex];
          const order = ["low", "medium", "high", "xhigh"];
          const pooled = new Set(params.pool!.map((e) => formatActionSpec(e.action)));
          const up = tier?.members.map((m) => m.action).filter((a) => a.providerId === cur.providerId && a.modelId === cur.modelId && order.indexOf(a.effort) > order.indexOf(cur.effort) && pooled.has(formatActionSpec(a)))
            .sort((a, b) => order.indexOf(a.effort) - order.indexOf(b.effort))[0];
          effortPrefApplied = { pref: "thorough", via: requestFacts.effortPref.via, from: formatActionSpec(cur), to: up === undefined ? null : formatActionSpec(up), reason: up === undefined ? "no higher effort of this model in the tier" : "effort +1 within tier" };
          if (up !== undefined) resolution = Object.freeze({ ...ws.resolution, action: up });
        } else if (requestFacts?.effortPref.value === "quick") effortPrefApplied = { pref: "quick", via: requestFacts.effortPref.via, applied: false, reason: "quick: log only (refine)" };
        // Ladder for this task: tier moves through the same selection pipeline (requirements; tier defaults), effort-first within the model.
        const plan = tierLadderPool(wb, ws.selection.tierIndex, resolution.action, { requirements: ws.requirements.requirements, selection: w.params.selection }, params.pool!);
        vs.widePool = plan.pool.length > 0 ? plan.pool : null;
        vs.wideTier = ws.selection.tier ?? ws.row.tier ?? null;
        // Resolved start domain (type's domain, the code-repo default's software, or the recognized domain); realizedTokens.scope reads it.
        vs.wideDomain = ws.domain ?? null;
        recognitionRow = { ...recognitionRow, startKey: ws.startKey, domain: ws.domain, row: { tier: ws.row.tier, default: formatActionSpec(ws.row.default) },
          ...(sessionCtx === null ? {} : { session: { revision: sessionCtx.revision, repoKind: sessionCtx.repo.kind, primaryLanguage: sessionCtx.repo.primaryLanguage, hasTests: sessionCtx.repo.hasTests,
            dirty: sessionCtx.repo.dirty, evidence: sessionCtx.evidence, codeRepoDefault: ws.codeRepoDefault } }),
          traits: Object.fromEntries(Object.entries(traits).map(([k, v]) => [k, { value: v.value, source: v.source }])),
          traitNotes: ws.requirements.logged, minTier: ws.requirements.minTierBy,
          selection: { tier: ws.selection.tier, via: ws.selection.via, chosen: ws.selection.chosen === null ? null : formatActionSpec(ws.selection.chosen),
            runnerUp: ws.selection.runnerUp === null ? null : formatActionSpec(ws.selection.runnerUp), removedBy: ws.selection.removedBy, steps: ws.selection.steps },
          ladder: { chain: plan.chain, perTier: plan.perTier } };
      } else resolution = resolveTaskStart({ decision, givenLabel }, v6.table, v6.realUse);
      const allowed = v6.wide !== null ? startActions(v6.wide.bundle.starts)
        : [...new Map([v6.table.globalDefault.action, ...v6.table.entries.map((e) => e.action)].map((a) => [formatActionSpec(a), a])).values()];
      ex = v6Explore("start", `${rt.log.requestKey}:task${vs.tasks + 1}`, resolution.action, allowed);
      if (ex !== null && !sameAction(ex.taken, resolution.action)) resolution = Object.freeze({ ...resolution, action: ex.taken });
    }
    // ROUTER-V6 effort collapse: a start on a non-canonical rung of a collapsed group proposes the canonical rung.
    if (resolution.kind === "new_request") {
      const c = canonicalAction(v6.params.effortCollapse, resolution.action);
      if (!sameAction(c, resolution.action)) {
        record("router_v6_effort_collapsed", { decision: "start", from: resolution.action, to: c });
        resolution = Object.freeze({ ...resolution, action: c });
      }
    }
    let applied: Record<string, unknown> = { kind: "unchanged", reason: resolution.kind === "keep_current" ? "follow_up" : "already_current" };
    if (resolution.kind === "new_request") {
      vs.tasks += 1;
      vs.taskBranchStart = branchLen;
      vs.factPolicy = initialFactPolicyState();
      vs.finishUsed = 0;
      vs.finishOpen = false;
      vs.results.clear();
      if (vs.startUntracked === null && v6.params.switches.codingGateExtraRules) vs.startUntracked = v6Untracked(rt.codingGate?.checkoutRoot ?? v6.cwd);
      st.typeUsed = resolution.typeUsed ?? null;
      vs.requestFacts = requestFacts;
      st.ladder = initialLadderState(rt.log.requestKey);
      vs.ladderStopReason = null;
      vs.turnInTask = 0;
      st.priorFlags = [];
      const semantics = params.switches.errorSignals === true ? errorSignalSemanticsForType(v6.label !== null && CODING_TYPE_LABELS.includes(v6.label) ? v6.label : "coding", defaultBfclToolEffects) : null;
      if (semantics === null) delete st.errorSignals;
      else st.errorSignals = { signals: initialErrorSignalState(), semantics };
      // v6: the per-step chain (step facts) reuses the trajectory slot: its pending escalation and drain are shared.
      st.trajectory = { state: initialTrajectoryState(), chain: Promise.resolve(), asked: 0 };
      if (rt.deescalation != null) st.deescalation = { state: initialDeescalationState(resolution.action), commands: new Map(), errored: new Set(), testPassed: new Set(), gatePassed: new Set(), lastBlocked: null };
      else delete st.deescalation;
      const hold = v6Hold("start");
      if (current === undefined) applied = { kind: "refused", reason: "current exact action is unknown" };
      else if (hold !== null) applied = { kind: "held", reason: hold };
      else {
        applied = await applyAtTurnStart(ctx, resolution.action, current, "router-v6:start");
        if (applied.kind === "applied") v6NoteSwitch(ctx, current, resolution.action, `start:${resolution.typeUsed ?? "default"}`);
      }
      // A start is held only by a user pin (controlHold: a cost cap holds up moves only; router off disables serving too).
      vs.taskStart = { action: resolution.action, status: taskStartStatus(applied.kind) };
    }
    st.started = true;
    if (st.errorSignals !== undefined) st.errorSignals.signals = noteUserMessage(st.errorSignals.signals);
    // Long context (hard eligibility, spec §v6.10.4): the next request must fit the applied action's window.
    let eligibility: Record<string, unknown> | null = null;
    const after = currentAction(ctx);
    if (v6.params.switches.longContext && after !== undefined) {
      let tokens: number | null = null;
      try { tokens = (ctx as { getContextUsage?: () => { tokens?: number | null } | undefined }).getContextUsage?.()?.tokens ?? null; } catch { tokens = null; }
      const promptTokens = Math.ceil(prompt.length / 3);
      const window = (ctx.model as { contextWindow?: number } | undefined)?.contextWindow ?? null;
      // No token-ratio conversion here (params.v6.ev.tokenRatio is EV-only): installed Phi 0.83.0-exo.65 getContextUsage →
      // _estimateContextTokens(model: this.model) uses only usage reported by the CURRENT model (getAssistantUsage filters
      // provider/model), else a character estimate, so `tokens` is already in the applied model's units or model-neutral.
      const d = longContextDecision({ current: after, contextTokens: tokens === null ? null : tokens + promptTokens, contextWindow: window, params: v6.params.longContext, ...(params.pool === undefined ? {} : { pool: params.pool }) });
      eligibility = { kind: d.kind, reason: d.reason };
      // params.v6.ev.tokenRatio arms: an `unknown` verdict is also written to the decision log (other arms: trace only, unchanged).
      if (d.kind === "unknown" && v6.params.ev?.tokenRatio !== undefined) {
        await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), st.step), kind: "eligibility", reason: `${d.kind}: ${d.reason}`, from: after, to: null,
          contextTokens: tokens, contextWindow: window, actions: v41Actions(after, currentAction(ctx), "router-v6:longContextDecision") } as unknown as DecisionLogRecord);
      }
      if (d.kind === "switch" || d.kind === "no_eligible") {
        const hold = v6Hold("eligibility");
        let res: Record<string, unknown> = { kind: "none" };
        if (d.kind === "switch") {
          res = hold !== null ? { kind: "held", reason: hold } : await applyAtTurnStart(ctx, d.to, after, "router-v6:eligibility");
          if (res.kind === "applied") v6NoteSwitch(ctx, after, d.to, "eligibility:context_window");
        }
        eligibility = { ...eligibility, applied: res };
        await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), st.step), kind: "eligibility", reason: `${d.kind}: ${d.reason}`, from: after, to: d.kind === "switch" ? d.to : null,
          contextTokens: tokens, contextWindow: window, actions: v41Actions(d.kind === "switch" ? d.to : after, currentAction(ctx), "router-v6:longContextDecision") } as unknown as DecisionLogRecord);
      }
    }
    const readback = currentAction(ctx);
    // Turn guard state (observation only, §v6.7 / §v6.10.2): which task-scoped guards forbid a switch going into this turn.
    vs.turnInTask = (vs.turnInTask ?? 0) + 1;
    let turnGuard: ReturnType<typeof turnGuardState> | null = null;
    if (options.routerV6TurnGuardLog !== false) {
      try {
        turnGuard = turnGuardState({ taskId: `${v6.sessionId}:t${vs.tasks}`, turnIndexInTask: vs.turnInTask,
          childSession: (options.env ?? process.env).PI_SUBAGENT_ID !== undefined,
          boundary: { decision: resolution.kind === "new_request" ? "new_task" : "follow_up", classified: follow.kind, cue: follow.cue },
          ladder: st.ladder, ladderStopReason: vs.ladderStopReason ?? null,
          deescalation: rt.deescalation != null && st.deescalation !== undefined ? { state: st.deescalation.state, params: rt.deescalation.params } : null,
          // The same conditions the gate's down guard (finishContinuation) and its up/down user holds read.
          finishContinuationOpen: (st.prefinish?.used ?? 0) > 0 || vs.finishOpen,
          // A live A/B control arm never reaches here (its start returns above), so liveab_control cannot occur.
          userHold: { up: v6Hold("up") as Exclude<ReturnType<typeof v6Hold>, "liveab_control">, down: v6Hold("down") as Exclude<ReturnType<typeof v6Hold>, "liveab_control"> } });
      } catch (error) {
        record("router_v6_turn_guard_state_error", { message: String((error as Error)?.message ?? error).slice(0, 200) });
      }
    }
    record("router_v6_start", { follow, resolution, recognition: recognitionRow, current: current ?? "unknown", applied, appliedAction: readback ?? "unknown", served: "unknown", task: vs.tasks,
      ...(eligibility === null ? {} : { eligibility }) });
    const recognitionLog: TypeRecognition = { givenLabel, recognized, agrees: unknownEvidence("v6: recognition is not compared with the label") };
    await v41Log({
      ...v41Header(rt.log, v41RecordId(), v41Now(), st.step), kind: "request_start", resolution, recognition: recognitionLog, jevCalls,
      actions: v41Actions(resolution.action, readback, resolution.kind === "keep_current" ? "router-v6:follow_up (stay)" : "router-v6:resolveTaskStart"),
      cost: { jevUsd: jevCalls.length === 0 ? known(0, "no Jev call at this user turn") : sumJevCost(jevCalls), gateWallMs: notApplicable("request start, no gate") },
      ...(margin === null ? {} : { decisionMargin: margin }),
      ...(ex === null ? {} : { exploration: ex.record }),
      v6: { revision: ROUTER_V6_REVISION, task: vs.tasks, followUp: follow, recognition: recognitionRow,
        ...(requestFacts === null && userAccepts === null ? {} : { requestFacts: {
          ...(requestFacts === null ? {} : { outputLength: factRow(requestFacts.outputLength), effortPref: { ...factRow(requestFacts.effortPref), ...(effortPrefApplied === null ? {} : { applied: effortPrefApplied }) },
            progLanguage: factRow(requestFacts.progLanguage), currentInfo: factRow(requestFacts.currentInfo) }),
          ...(userAccepts === null ? {} : { userAccepts: factRow(userAccepts.fact) }) } }),
        ...(turnRelation === null ? {} : { turnRelation: { relation: turnRelation.relation, newTask: turnRelation.newTask, correction: turnRelation.correction, via: turnRelation.via,
          q1: turnRelation.q1, q2: turnRelation.q2, cues: { relation: turnRelation.cues.relation, newTask: turnRelation.cues.newTask, correction: turnRelation.cues.correction, resend: turnRelation.cues.resend, ...(turnRelation.cues.rule === undefined ? {} : { rule: turnRelation.cues.rule }) },
          thresholds: turnRelation.thresholds } }), applied: String(applied.kind), ...(eligibility === null ? {} : { eligibility: { kind: String(eligibility.kind) } }),
        ...(turnGuard === null ? {} : { turnGuardState: turnGuard }) },
    } as DecisionLogRecord);
    // Cold-point shadow (log only; after every decision of this turn is made and logged).
    // The start-table action: the policy choice when exploration replaced it (rate 0 unless approved), else the start.
    let tableAction: ExactAction | null = resolution.kind === "new_request" ? resolution.action : null;
    if (ex !== null && ex.record.explored) { try { tableAction = parseActionSpec(ex.record.policyChoice); } catch { tableAction = null; } }
    coldTurnShadow(ctx, resolution.kind === "new_request", resolution.kind === "new_request" && tableAction !== null
      ? { action: tableAction, taskType: resolution.typeUsed, source: `task start via ${resolution.via}${ex !== null && ex.record.explored ? " (policy choice; exploration took another action)" : ""}` } : null, nowMs);
  };

  /** Untracked files on disk (git ls-files --others --exclude-standard); null when not a git checkout. */
  const v6Untracked = (root: string): readonly string[] | null => {
    const out = (options.v6Git ?? defaultV6Git)(root, ["ls-files", "--others", "--exclude-standard"]);
    return out === null ? null : out.split("\n").filter(Boolean).sort();
  };

  pi.on("before_agent_start", async (event, ctx) => {
    if (processState.randomMix !== undefined) await randomMixAt(ctx, "before_agent_start");
    const prompt = typeof event?.prompt === "string" ? event.prompt : "";
    const v6 = runtime()?.routerV41?.v6;
    if (v6 != null) v6MsgSeq += 1;
    if (v6 != null && v6.params.switches.taskStart) await routerV6Start(ctx, prompt, Array.isArray(event?.images) ? event.images.length : 0);
    // ROUTER-V7: its own before_agent_start handler (ROUTER-V7 block) decides the turn; the v4.1 start never runs for it.
    else if (runtime()?.routerV41 !== undefined && runtime()?.routerV41?.v7 == null) await routerV41Start(ctx, prompt);
    await opUserMessage(prompt);
    return undefined;
  });

  // ---------------------------------------------------------------- ROUTER-V6 OUTCOME PROXIES (spec §v6.9; switch outcomeProxies)
  // Observe-only: every hook below is wrapped, returns nothing, never blocks. Rows (decision-log kind outcome_proxy) are
  // written through the router's own writer once a request's reaction is settled (next user message / session end).
  // Keys: requestKey per user message, taskKey per router task (the Q1 / cue new-task resolution in routerV6Start).
  // Text cues stay OFF (§v6.9 #4, §v6.10.7); Jev Q2 user_correction (when asked) is the jevUserCorrection override.
  let opTracker: OutcomeProxyTracker | null = null;
  let opKeys: { requestKey: string; taskKey: string } | null = null;
  let opPendingInput: { source: "interactive" | "rpc" | "extension"; streamingBehavior?: "steer" | "followUp" } | null = null;
  const opOn = (): OutcomeProxyTracker | null => {
    const rt = runtime()?.routerV41;
    if (rt?.v6 == null || rt.v6.params.switches.outcomeProxies !== true) return null;
    opTracker ??= createOutcomeProxyTracker({ armId: rt.log.armId, paramsDigest: rt.log.paramsDigest, textCues: false });
    return opTracker;
  };
  const opWrite = async (rows: readonly DecisionLogRecord[]): Promise<void> => {
    const rt = runtime()?.routerV41;
    if (rt === undefined) return;
    for (const r of rows) {
      try { await rt.writer.append(r); } catch (error) { record("router_v6_outcome_proxy_error", { stage: "write", message: (error as Error).message.slice(0, 200) }); }
    }
    if (rows.length > 0) record("router_v6_outcome_proxy_rows", { n: rows.length, labels: rows.map((r) => `${(r as { scope?: string }).scope}:${(r as { label?: string }).label}`) });
  };
  const opGuard = (stage: string, f: () => void): void => {
    try { f(); } catch (error) { record("router_v6_outcome_proxy_error", { stage, message: (error as Error).message.slice(0, 200) }); }
  };
  /** A new user message (after the router's start / follow-up resolution): mint keys, attach Q2, settle earlier rows. */
  const opUserMessage = async (prompt: string, streaming?: "steer" | "followUp"): Promise<void> => {
    const t = opOn();
    if (t === null) return;
    const vs = v6state();
    const sid = runtime()!.routerV41!.v6!.sessionId;
    const prev = opKeys;
    opKeys = { requestKey: `${sid}:m${v6MsgSeq}`, taskKey: `${sid}:t${vs?.tasks ?? 0}` };
    const tr = streaming === undefined ? vs?.lastTurnRelation ?? null : null;
    opGuard("jev_user_correction", () => {
      if (prev !== null && tr !== null && tr.q2.status === "asked" && tr.q2.userCorrection !== null) {
        const call = tr.jevCalls.at(-1);
        t.setJevUserCorrection(prev.requestKey, { p: tr.q2.userCorrection, callId: call === undefined ? "unknown" : String(call.inputDigest) });
        // Consumed by outcome-proxy.ts only with text cues on (text-derived; local-only, off until rollout per §v6.9 #4).
        record("router_v6_outcome_proxy_jev_correction", { requestKey: prev.requestKey, p: tr.q2.userCorrection, usedInRows: false });
      }
    });
    const meta = opPendingInput ?? { source: "interactive" as const };
    opPendingInput = null;
    let rows: DecisionLogRecord[] = [];
    opGuard("input", () => { rows = t.onInput({ text: prompt, source: meta.source, ...(streaming === undefined ? {} : { streamingBehavior: streaming }) }, opKeys!, v41Now().getTime()); });
    if (vs !== null) vs.lastTurnRelation = null;
    await opWrite(rows);
  };
  const opRank = (a: ExactAction | null | undefined): number | null => {
    const pool = runtime()?.routerV41?.section.params.params.pool;
    return a == null || pool === undefined ? null : poolEntry(pool, a)?.rank ?? null;
  };
  pi.on("input", async (event) => {
    const e = event as { text?: unknown; source?: unknown; streamingBehavior?: unknown };
    const source = e.source === "rpc" || e.source === "extension" ? e.source : "interactive";
    if (source === "extension") return undefined;
    const sb = e.streamingBehavior === "steer" || e.streamingBehavior === "followUp" ? e.streamingBehavior : undefined;
    // A steer / queued follow-up reaches no before_agent_start of its own: it is a reaction inside the running task,
    // and a user message of its own (message key).
    if (sb !== undefined && v6MsgSeq > 0 && runtime()?.routerV41?.v6 != null) v6MsgSeq += 1;
    if (opOn() === null) return undefined;
    opPendingInput = { source, ...(sb === undefined ? {} : { streamingBehavior: sb }) };
    if (sb !== undefined && opKeys !== null) await opUserMessage(typeof e.text === "string" ? e.text : "", sb);
    return undefined;
  });
  pi.on("tool_call", (event) => {
    const t = opOn();
    if (t === null || opKeys === null) return undefined;
    const e = event as { toolCallId: string; toolName: string; input: unknown };
    opGuard("tool_call", () => t.onToolCall({ toolCallId: e.toolCallId, toolName: e.toolName, input: e.input }, opKeys!.requestKey, v41Now().getTime()));
    return undefined;
  });
  pi.on("tool_result", (event) => {
    const t = opOn();
    if (t === null || opKeys === null) return undefined;
    const e = event as { toolCallId: string; toolName: string; isError?: boolean; content?: unknown; details?: unknown };
    opGuard("tool_result", () => t.onToolResult({ toolCallId: e.toolCallId, toolName: e.toolName, isError: e.isError === true, content: e.content, details: e.details }, opKeys!.requestKey, v41Now().getTime()));
    return undefined;
  });
  pi.on("message_end", (event) => {
    const t = opOn();
    const m = (event as { message?: { role?: string; stopReason?: unknown; content?: unknown } }).message;
    if (t === null || opKeys === null || m?.role !== "assistant") return;
    opGuard("message_end", () => t.onAssistantEnd({ stopReason: typeof m.stopReason === "string" ? m.stopReason : "stop", content: m.content }, opKeys!.requestKey, v41Now().getTime()));
  });
  pi.on("agent_settled", () => {
    const t = opOn();
    if (t === null || opKeys === null) return;
    // Switch servingRefusalFallback: serving flags a run that ended on a provider refusal, so it never labels the refused
    // model's quality (always false with the switch off).
    const refusal = servingHandle?.lastAssistantRefusal() === true;
    opGuard("agent_settled", () => t.onSettled(opKeys!.requestKey, v41Now().getTime(), refusal ? { refusal: true } : undefined));
  });
  pi.on("user_bash", (event) => {
    const t = opOn();
    const command = (event as { command?: unknown }).command;
    if (t === null || typeof command !== "string") return undefined;
    // user_bash carries no exit code (exec is not wrapped here): the result is unknown.
    opGuard("user_bash", () => t.onUserBash(command, null, v41Now().getTime()));
    return undefined;
  });
  pi.on("model_select", (event) => {
    const t = opOn();
    if (t === null || setterCause.getStore() === mutationToken) return;
    const e = event as { source?: unknown; model?: { provider?: string; id?: string }; previousModel?: { provider?: string; id?: string } };
    const src = e.source === "cycle" || e.source === "restore" ? e.source : "set";
    if (src === "restore") return;
    // Model rank: the best-ranked pool entry of that model (effort-independent).
    const modelRank = (m: { provider?: string; id?: string } | undefined): number | null => {
      const pool = runtime()?.routerV41?.section.params.params.pool;
      if (m === undefined || pool === undefined) return null;
      const ranks = pool.filter((p) => p.action.providerId === m.provider && p.action.modelId === m.id).map((p) => p.rank).filter((r): r is number => r !== null);
      return ranks.length === 0 ? null : Math.max(...ranks);
    };
    opGuard("model_select", () => t.onActionSelect(src, modelRank(e.previousModel), modelRank(e.model), v41Now().getTime()));
  });
  pi.on("thinking_level_select", (event) => {
    const t = opOn();
    if (t === null || setterCause.getStore() === mutationToken) return;
    const e = event as { level?: unknown; previousLevel?: unknown };
    const order = ["off", "minimal", "low", "medium", "high", "xhigh"];
    const r = (l: unknown): number | null => (typeof l === "string" && order.includes(l) ? order.indexOf(l) : null);
    opGuard("thinking_level_select", () => t.onActionSelect("set", r(e.previousLevel), r(e.level), v41Now().getTime()));
  });
  pi.on("session_tree", (event) => {
    const t = opOn();
    if (t === null || (event as { fromExtension?: unknown }).fromExtension === true) return;
    opGuard("session_tree", () => t.onRewind(v41Now().getTime()));
  });
  pi.on("session_compact", () => {
    const t = opOn();
    if (t === null) return;
    opGuard("session_compact", () => t.onCompaction(v41Now().getTime()));
  });
  pi.on("session_shutdown", async (event) => {
    const t = opOn();
    if (t === null) return;
    const r = (event as { reason?: unknown }).reason;
    const reason = r === "reload" || r === "new" || r === "resume" || r === "fork" ? r : "quit";
    let rows: DecisionLogRecord[] = [];
    opGuard("session_shutdown", () => { rows = t.onShutdown(reason, v41Now().getTime()); });
    await opWrite(rows);
    opTracker = null;
    opKeys = null;
  });

  const observeCompletedAssistant = (message: {
    readonly role: string;
    readonly provider?: unknown;
    readonly model?: unknown;
    readonly stopReason?: unknown;
    readonly usage?: unknown;
    readonly content?: readonly { readonly type?: string; readonly id?: string }[];
  }, ctx: ExtensionContext): void => {
    if (message.role !== "assistant") return;
    const rt = runtime();
    if (rt === undefined || boundary().status.kind === "disabled") return;
    const action = obsAction(ctx);
    const toolCallIds = (message.content ?? [])
      .filter((block) => block.type === "toolCall" && typeof block.id === "string")
      .map((block) => block.id!);
    // params.v6.ev.tokenRatio: token unit of the context size = the model Phi recorded on this message (null when unknown or
    // served through a gateway fallback route); error / aborted / zero-usage messages keep the previous size and unit
    // (Phi's getAssistantUsage rule). Switch off: unchanged (every message sizes the context, no unit).
    const total = usageTotal(message);
    if (rt.routerV41?.v6?.params.ev?.tokenRatio === undefined) rt.recorder.observeAssistantMessage(toolCallIds, action, total);
    else {
      const served = lastServed !== null && lastServed.epoch === actionEpoch ? lastServed.obs.gatewayFallback : null;
      rt.recorder.observeAssistantMessage(toolCallIds, action, total, messageUnitModel(message, served), keepsPreviousContext(message, total), messageUnitUnknownCause(message, served));
    }
    rt.priorServing?.observe(action, message.usage, Date.now());
    // The continuity boundary checks the router's own (shadow: virtual) action at apply time: it records that one.
    const issuingAction = currentAction(ctx);
    if (boundary().status.kind !== "armed" || issuingAction === undefined) return;
    boundary().observeAssistantMessage(toolCallIds, issuingAction);
    if (toolCallIds.length > 0) record("assistant_tool_declarations", { toolCallIds, issuingAction });
  };

  pi.on("message_end", (event, ctx) => observeCompletedAssistant(
    event.message as unknown as Parameters<typeof observeCompletedAssistant>[0],
    ctx,
  ));
  // ROUTER-V6 served identity: the gateway's routing headers of each provider response (served-identity.ts).
  pi.on("model_select", () => { actionEpoch += 1; });
  pi.on("thinking_level_select", () => { actionEpoch += 1; });
  pi.on("before_provider_request", () => { providerCalls += 1; return undefined; });
  pi.on("after_provider_response", (event, ctx) => {
    const v = runtime()?.routerV41;
    if (v === undefined || v.v6 == null || v.v6.params.switches.servedIdentity !== true) return;
    const e = event as { status?: unknown; headers?: unknown };
    const obs = servedFromHeaders(e.status, e.headers);
    let action: ExactAction | null = null;
    try { action = obsAction(ctx) ?? null; } catch { action = null; }
    lastServed = obs === null ? null : { obs, atMs: v41Now().getTime(), requestKey: v.log.requestKey, step: processState.routerV41?.step ?? 0, action, epoch: actionEpoch, call: providerCalls };
    if (obs !== null && obs.gatewayFallback === true) record("router_v6_gateway_fallback", { ...obs });
  });
  // ROUTER-V6 warm return: the applied exact action and prompt size of every served assistant call. With
  // params.v6.ev.warmReturn.cacheTtl and served identity on, the gateway headers of this call (consumed once): a call served
  // through a gateway fallback route warmed another backend's cache, so it is not recorded (the earlier use stays);
  // otherwise the observed upstream backend goes with the use. Without cacheTtl: unchanged.
  let warmServedConsumed: object | null = null;
  pi.on("message_end", (event, ctx) => {
    const m = event.message as { role?: string; stopReason?: unknown; usage?: { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown } } | undefined;
    const v6 = v6rt();
    if (v6 === null || m?.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted") return;
    const u = m.usage, cur = obsAction(ctx);
    const parts = [u?.input, u?.cacheRead, u?.cacheWrite];
    if (cur === undefined || !parts.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0)) return;
    const served = v6.params.ev?.warmReturn?.cacheTtl !== undefined && lastServed !== null && lastServed !== warmServedConsumed && lastServed.epoch === actionEpoch && lastServed.action !== null && sameAction(lastServed.action, cur) ? lastServed : null;
    if (served !== null) warmServedConsumed = served;
    if (served?.obs.gatewayFallback === true) { record("router_v6_warm_use_skipped", { action: formatActionSpec(cur), reason: "gateway_fallback", upstreamModel: served.obs.upstreamModel }); return; }
    lastUseByAction.set(formatActionSpec(cur), { atMs: v41Now().getTime(), promptTokens: (parts as number[]).reduce((a, b) => a + b, 0), servedBackend: served?.obs.upstreamModel ?? null });
  });
  // ROUTER-V6: attributable session cost (Phi's per-message usage.cost.total) and the cost cap notice.
  pi.on("message_end", async (event, ctx) => {
    const vs = v6state();
    const m = event.message as { role?: string; usage?: { cost?: { total?: unknown } } } | undefined;
    if (vs === null || m?.role !== "assistant") return;
    const c = m.usage?.cost?.total;
    if (typeof c === "number" && Number.isFinite(c) && c >= 0) vs.controls.sessionUsd += c;
    else vs.controls.unknownCostCalls += 1;
    await v6CapCheck(ctx);
  });
  /** Cost cap notice (once per session) after any attributable cost was added (assistant calls, Jev, subagent children). */
  const v6CapCheck = async (ctx: ExtensionContext | undefined): Promise<void> => {
    const vs = v6state();
    if (vs === null || !capReached(vs.controls) || vs.controls.capNotified) return;
    vs.controls.capNotified = true;
    record("router_v6_cap_reached", { sessionUsd: vs.controls.sessionUsd, capUsd: vs.controls.capUsd });
    await v6Control(ctx, "cap_reached", { sessionUsd: vs.controls.sessionUsd, capUsd: vs.controls.capUsd, unknownCostCalls: vs.controls.unknownCostCalls });
    v6Notify(ctx, `router: session cost $${vs.controls.sessionUsd.toFixed(4)} reached the cap $${vs.controls.capUsd}; no more up-switches (current action kept)`, "warning");
  };

  // ---------------------------------------------------------------- ROUTER-V6 cold-point shadow (log only; src/router-v41/coldpoint-shadow.ts)
  // On in real-use v6 sessions (no benchmark label, receipt binding or cell marker), $0, no Jev, never changes a decision: it
  // appends no session entry, uses its own record-id sequence and its own silent table caches (the EV / cost-guard loaders keep
  // their trace rows and timing), and user-turn rows are written without awaiting the writer.
  const coldRealUse = (): boolean => {
    const v = runtime()?.routerV41;
    if (v === undefined || v.v6 == null || v.v6.label !== null || v.log.cellId.state === "known") return false;
    const envs = [options.sweEnv ?? process.env, options.env ?? process.env];
    return !envs.some((e) => [SWEBENCH_CELL_ENV, APPWORLD_CELL_ENV, TAU2_LIVE_CELL_ENV].some((k) => e[k] !== undefined));
  };
  const coldOn = (): boolean => options.routerV6ColdpointShadow !== false && coldRealUse();
  const coldInChild = (): boolean => (options.env ?? process.env).PI_SUBAGENT_ID !== undefined;
  const coldFresh = () => ({
    /** Last served call per `<provider>/<model>` (end time, gateway backend when observed); a gateway-fallback call is not a warm use. */
    lastCallByModel: new Map<string, { readonly atMs: number; readonly servedBackend: string | null }>(),
    /** Last sized assistant usage (total tokens) and the model whose tokenizer counted it (null = unknown). */
    context: null as { readonly tokens: number; readonly unitModel: string | null } | null,
    /** Start-table action of the current task (set at each new task). */
    start: null as { readonly action: ExactAction; readonly taskType: string | null; readonly source: string } | null,
    seq: 0,
    /** Gateway-card spend of this process's assistant calls and settled children; calls that could not be card-priced. */
    cardUsd: 0, cardUnknown: 0, childCardUsd: 0, calls: 0, childSeen: new Set<string>(),
    /** Children that could not be card-priced (with Phi's own cost when it reports one) and children priced at the short tier. */
    childUnknown: 0, childUnknownPhiUsd: 0, childUnknownNoPhi: 0, childTierApprox: 0,
    /** The open user turn (calls at its start, task type) and the closed turns' observed calls (E at record time). */
    turn: null as { readonly callsAt: number; readonly taskType: string | null } | null,
    observedTurns: [] as ObservedTurnCalls[],
  });
  let coldState = coldFresh();
  const COLD_TOKEN_RATIO_PATH = "eval/catalogue/token-ratio-v1/token-ratio-v1.json";
  let coldTablesCache: { readonly key: object; readonly tables: ColdpointTables } | null = null;
  const coldRead = (relPath: string, sha256: string | null): { readonly json: unknown; readonly sha: string } => {
    const raw = readFileSync(new URL(`../${relPath}`, import.meta.url));
    const sha = createHash("sha256").update(raw).digest("hex");
    if (sha256 !== null && sha !== sha256) throw new Error(`sha256 ${sha} != pinned ${sha256}`);
    return { json: JSON.parse(raw.toString("utf8")), sha };
  };
  const coldTables = (): ColdpointTables => {
    const v = runtime()!.routerV41!;
    const v6 = v.v6!;
    if (coldTablesCache !== null && coldTablesCache.key === v6) return coldTablesCache.tables;
    // A table that fails to load leaves the shadow's affected fields unknown and is reported once (degrade coldpoint_tables).
    const failed: string[] = [];
    const tryLoad = <T>(f: () => T, what: string): T | null => {
      try { return f(); } catch (error) { failed.push(`${what}: ${error instanceof Error ? error.message : String(error)}`); return null; }
    };
    const card = tryLoad(() => {
      const raw = readFileSync(GATEWAY_PRICE_CARD_V2_PATH);
      const sha = createHash("sha256").update(raw).digest("hex");
      if (sha !== GATEWAY_PRICE_CARD_V2_SHA256) throw new Error("gateway price card v2 digest mismatch");
      return parseGatewayCard(JSON.parse(raw.toString("utf8")), `gateway-price-card-v2 sha256:${sha.slice(0, 12)}`);
    }, "gateway-price-card-v2");
    const ranking = tryLoad(() => parseRanking(coldRead("eval/catalogue/pool-ranking-v1.json", null).json), "eval/catalogue/pool-ranking-v1.json");
    const rtp = v6.params.realizedTokens;
    const realized: PoolCostOptions = rtp === undefined
      ? { requireMonotoneEffortTokens: true, realized: options.realizedTokenTable !== undefined ? options.realizedTokenTable
        : tryLoad(() => JSON.parse(readFileSync(new URL(REALIZED_TOKENS_SWE_PATH, import.meta.url)).toString("utf8")) as RealizedTokenTable, "SWE realized-token table v1") }
      : { requireMonotoneEffortTokens: true, realizedPerAction: options.realizedTokenTableV2 !== undefined ? options.realizedTokenTableV2 : tryLoad(() => {
        const t = coldRead(rtp.path, rtp.sha256).json as RealizedTokenTableV2;
        const want = V6_REALIZED_TOKENS_SCHEMA[rtp.revision];
        if (t.schema !== want || !Array.isArray(t.rows) || typeof t.minCalls !== "number") throw new Error(`not a ${want} table`);
        return t;
      }, rtp.path) };
    const ev = v6.params.ev;
    const calibration = ev === null ? null : options.evCalibration !== undefined ? options.evCalibration
      : tryLoad(() => parseEvCalibration(coldRead(ev.calibration.path, ev.calibration.sha256).json), ev.calibration.path);
    const calibrationSource = ev === null ? "no params.v6.ev" : calibration === null ? `calibration unavailable (${ev.calibration.path})` : ev.calibration.path;
    let tokenRatio: TokenRatioParams | null = ev?.tokenRatio ?? null;
    let tokenRatioSource = "params.v6.ev.tokenRatio";
    if (tokenRatio === null) {
      const t = tryLoad(() => coldRead(COLD_TOKEN_RATIO_PATH, null), COLD_TOKEN_RATIO_PATH);
      const p = t === null ? null : (t.json as { revision?: unknown; params?: { groups?: unknown; ratios?: unknown } });
      tokenRatio = p === null ? null : tryLoad(() => parseTokenRatioParams({ revision: p.revision, groups: p.params?.groups, ratios: p.params?.ratios, evidenceRef: COLD_TOKEN_RATIO_PATH }), `${COLD_TOKEN_RATIO_PATH} params`);
      tokenRatioSource = tokenRatio === null ? `${COLD_TOKEN_RATIO_PATH} unavailable` : `${COLD_TOKEN_RATIO_PATH} sha256:${t!.sha.slice(0, 12)}`;
    }
    const tables: ColdpointTables = { card, ranking, pool: v.section.params.params.pool ?? null, collapse: v6Collapse(), realized, calibration, calibrationSource,
      tokenRatio, tokenRatioSource, z: ev?.z ?? 1.645, marginTokens: v6.params.longContext?.safetyMarginTokens ?? null };
    coldTablesCache = { key: v6, tables };
    if (failed.length > 0) degrade("coldpoint_tables", failed.join("; "));
    return tables;
  };
  /** realizedTokens.scope (router:v6-full-tokratio-v4tokens): the same realizedScopeFor rule as the EV / cost path, for the unit's type and domain. */
  const coldScoped = (tables: ColdpointTables, typeUsed: string | null, domain: string | null): ColdpointTables => {
    const scope = runtime()?.routerV41?.v6?.params?.realizedTokens?.scope;
    return scope === undefined ? tables : { ...tables, realized: { ...tables.realized, realizedPerActionScope: realizedScopeFor(scope, typeUsed, domain) } };
  };
  const coldSpend = (): ColdpointSpend => {
    const vs = v6state();
    return { sessionUsdAt: vs === null ? null : vs.controls.sessionUsd, unknownCostCallsAt: vs === null ? null : vs.controls.unknownCostCalls,
      cardUsdAt: coldState.cardUsd, cardUnknownAt: coldState.cardUnknown, childCardUsdAt: coldState.childCardUsd, callsAt: coldState.calls,
      childUnknownAt: coldState.childUnknown, childUnknownPhiUsdAt: coldState.childUnknownPhiUsd, childUnknownNoPhiAt: coldState.childUnknownNoPhi, childTierApproxAt: coldState.childTierApprox };
  };
  /** A parent-process user-turn boundary: closes the open turn (its observed calls feed E) and opens the next one. */
  const coldTurnBoundary = (open: boolean): void => {
    if (coldInChild()) return;
    const t = coldState.turn;
    if (t !== null) coldState.observedTurns.push({ taskType: t.taskType, calls: coldState.calls - t.callsAt });
    coldState.turn = open ? { callsAt: coldState.calls, taskType: coldState.start?.taskType ?? null } : null;
  };
  /**
   * One `coldpoint_shadow` control row. computeMs = the shadow's computation since t0 plus the writer's synchronous validation
   * and serialization (measured once here on the same row; the writer repeats it). The row applies nothing and observes no
   * call, so its action triple is unknown throughout; the unit's action is `detail.current`.
   */
  const coldWrite = (detail: Record<string, unknown>, t0: number): Promise<void> => {
    const v = runtime()?.routerV41;
    if (v === undefined) return Promise.resolve();
    coldState.seq += 1;
    const none = (why: string) => unknownEvidence(why);
    const row = { ...v41Header(v.log, `${v.log.requestKey}:coldpoint:${coldState.seq}`, v41Now(), processState.routerV41?.step ?? 0), kind: "control", control: COLDPOINT_SHADOW_CONTROL,
      detail: { ...detail, computeMs: 0 },
      actions: { proposed: none("shadow only: the cold-point record proposes nothing"), applied: none("shadow only: no action applied by this row (the unit's action is detail.current)"),
        served: { providerId: none("not observed by the shadow"), modelId: none("not observed by the shadow"), effort: none("not observed by the shadow") } } } as unknown as DecisionLogRecord;
    const tw = performance.now();
    try {
      parseDecisionLogRecord(row);
    } catch (error) {
      // A record that fails its own shape check is never written; a minimal row keeps the reason (no detail content).
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      return v41Log({ ...(row as unknown as Record<string, unknown>), control: COLDPOINT_SHADOW_INVALID_CONTROL, detail: { schema: COLDPOINT_SHADOW_SCHEMA, reason } } as unknown as DecisionLogRecord).then(() => undefined);
    }
    canonicalJson(row);
    const now = performance.now();
    (row as unknown as { detail: Record<string, unknown> }).detail.computeMs = Math.max(0, now - t0) + (now - tw);
    return v41Log(row).then(() => undefined);
  };
  pi.on("session_start", () => { coldState = coldFresh(); });
  pi.on("message_end", (event, ctx) => {
    if (!coldOn()) return;
    const m = event.message as { role?: string; stopReason?: unknown; provider?: unknown; model?: unknown; usage?: unknown } | undefined;
    if (m?.role !== "assistant") return;
    try {
      const cur = currentAction(ctx);
      const key = typeof m.provider === "string" && m.provider !== "" && typeof m.model === "string" && m.model !== "" ? `${m.provider}/${m.model}` : cur === undefined ? null : modelKeyOf(cur);
      // Every assistant call counts and is priced on the gateway card (an error / aborted call is billed for what it used).
      coldState.calls += 1;
      const usd = cardCallUsd(coldTables().card, key, m.usage);
      if (usd === null) coldState.cardUnknown += 1;
      else coldState.cardUsd += usd;
      if (m.stopReason === "error" || m.stopReason === "aborted") return;
      const served = lastServed !== null && lastServed.epoch === actionEpoch ? lastServed : null;
      if (key !== null && served?.obs.gatewayFallback !== true) coldState.lastCallByModel.set(key, { atMs: (options.now ?? Date.now)(), servedBackend: served?.obs.upstreamModel ?? null });
      const total = usageTotal(m);
      if (total === null) coldState.context = null;
      else if (total > 0) coldState.context = { tokens: total, unitModel: messageUnitModel(m, served?.obs.gatewayFallback ?? null) };
    } catch { /* observation only */ }
  });
  /** Settled subagent children (parent): card-priced from the run's usage buckets when reported, else counted unknown. */
  const coldChildren = (details: unknown): void => {
    if (!coldOn()) return;
    try {
      const runs = (details as { runs?: unknown } | null | undefined)?.runs;
      if (!Array.isArray(runs)) return;
      for (const r of runs as Record<string, unknown>[]) {
        if (r === null || typeof r !== "object") continue;
        const status = typeof r.status === "string" ? r.status : null;
        if (status === null || ["running", "queued", "pending", "starting", "launched"].includes(status)) continue;
        // A run without an id is identified by its reported fields, so the tool result and the background message count it once.
        const id = typeof r.runId === "string" ? r.runId : typeof r.id === "string" ? r.id
          : `noid:${JSON.stringify([r.name ?? null, r.model ?? null, r.thinkingLevel ?? null, status, r.usage ?? null])}`;
        if (coldState.childSeen.has(id)) continue;
        coldState.childSeen.add(id);
        const model = typeof r.model === "string" && r.model.includes("/") ? r.model : null;
        // The buckets sum all of the child's turns: the request-wide long tier holds per call, so a multi-turn (or turn-count
        // unknown) child is priced at the short tier and counted approximate; a one-turn child keeps the request-wide rule.
        const u = r.usage as { turns?: unknown; cost?: unknown } | undefined;
        const oneTurn = u?.turns === 1;
        const usd = cardCallUsd(coldTables().card, model, r.usage, oneTurn ? "request_wide" : "short");
        if (usd === null) {
          coldState.childUnknown += 1;
          if (typeof u?.cost === "number" && Number.isFinite(u.cost) && u.cost >= 0) coldState.childUnknownPhiUsd += u.cost;
          else coldState.childUnknownNoPhi += 1;
        } else {
          coldState.cardUsd += usd; coldState.childCardUsd += usd;
          if (!oneTurn) coldState.childTierApprox += 1;
        }
      }
    } catch { /* observation only */ }
  };
  pi.on("tool_result", (event) => { if (event.toolName === SUBAGENT_TOOL) coldChildren((event as { details?: unknown }).details); });
  pi.on("message_end", (event) => {
    const m = event.message as { role?: string; customType?: string; details?: unknown } | undefined;
    if (m?.role === "custom" && m.customType === SUBAGENT_RESULTS_CUSTOM_TYPE) coldChildren(m.details);
  });
  /** A user turn while the router is off (plain Phi): a spend boundary only, so its spend does not merge into the turn before. */
  const coldRouterOffTurn = (): void => {
    if (!coldOn()) return;
    const t0 = performance.now();
    try {
      coldTurnBoundary(true);
      const child = coldInChild();
      void coldWrite({ schema: COLDPOINT_SHADOW_SCHEMA, kind: "router_off", childSession: child, inChildProcess: child, spend: coldSpend() }, t0);
    } catch { /* observation only */ }
  };
  /**
   * User-turn cold point (end of routerV6Start): a new task, or a follow-up whose current model's last call is older than its
   * cache TTL → full record; a follow-up whose current model has no prior call → `followup_idle_unknown` (full record, not a
   * TTL cold point); a follow-up inside the TTL → a `warm` record without projection.
   */
  const coldTurnShadow = (ctx: ExtensionContext, newTask: boolean, start: { readonly action: ExactAction; readonly taskType: string | null; readonly source: string } | null, nowMs: number): void => {
    if (!coldOn()) return;
    const t0 = performance.now();
    try {
      if (newTask && start !== null) coldState.start = start;
      coldTurnBoundary(true);
      const cur = currentAction(ctx) ?? null;
      const key = cur === null ? null : modelKeyOf(cur);
      const last = key === null ? undefined : coldState.lastCallByModel.get(key);
      const tables = coldScoped(coldTables(), processState.routerV41?.typeUsed ?? null, v6state()?.wideDomain ?? null);
      const ttl = coldpointCacheTtl(cur, tables.card, runtime()?.routerV41?.v6?.params.ev ?? null, last?.servedBackend ?? null);
      const idleMs = last === undefined ? null : Math.max(0, nowMs - last.atMs);
      const cacheState = last === undefined ? "no_prior_call" as const : idleMs! > ttl.ttlMs ? "expired" as const : "warm" as const;
      const child = coldInChild();
      const base = { schema: COLDPOINT_SHADOW_SCHEMA, childSession: child, inChildProcess: child, spend: coldSpend(), idleMs, ttlMs: ttl.ttlMs, ttlSource: ttl.source, family: ttl.family };
      if (!newTask && cacheState === "warm") { void coldWrite({ ...base, kind: "warm", current: cur === null ? null : specOf(cur) }, t0); return; }
      const c = coldState.context;
      const input: ColdpointInput = { kind: newTask ? "new_task" : cacheState === "no_prior_call" ? "followup_idle_unknown" : "followup_after_ttl",
        childSession: child, inChildProcess: child, idleMs, ttl, cacheState, current: cur,
        startTable: coldState.start ?? { action: null, taskType: null, source: "no task start recorded in this process" },
        context: c === null ? { tokens: null, unitModel: null, estimate: false, why: "no sized assistant usage yet" }
          : { tokens: c.tokens, unitModel: c.unitModel, estimate: false, why: "last assistant usage total, unit = Phi message provider/model (new prompt not counted)" },
        spend: base.spend, observedTurns: coldState.observedTurns, subagent: null };
      void coldWrite(buildColdpointRecord(input, tables), t0);
    } catch { /* the shadow never affects the turn */ }
  };
  /**
   * Subagent-spawn cold point (§v6.10.5 hook, parent process): one record per brief. `routed` = the routing the subagent hook
   * computed (and applied unless held); null when subagent routing is off (the brief is routed here purely for the shadow).
   */
  const coldSubagentShadow = (ctx: ExtensionContext, toolCallId: string, input: unknown, routed: { readonly result: SubagentRoutingResult; readonly control: string | null } | null): void => {
    if (!coldOn()) return;
    let t0 = performance.now();
    try {
      const v6 = v6rt()!;
      const call = routed?.result.call ?? parseSubagentCall(input);
      if (call.kind !== "run") return;
      const result = routed?.result ?? (v6.wide === null ? null : routeSubagentCall(input, { bundle: v6.wide.bundle, params: v6.wide.params,
        agentModel: agentModelLookup({ cwd: v6.cwd, agentScope: (input as Record<string, unknown>).agentScope, ...(options.subagentAgentDir === undefined ? {} : { agentDir: options.subagentAgentDir }) }) }));
      const parent = currentAction(ctx) ?? null;
      const tables = coldTables();
      for (const [i, b] of call.briefs.entries()) {
        const d = result?.decisions[i] ?? null;
        const applied = routed !== null && routed.control === null && d !== null && d.hold === null;
        // What the child runs: the applied proposal; else an explicit or agent-pinned model; else the parent's current model.
        const cur = applied ? d!.proposed : b.model !== null ? parsePhiModelArg(b.model) : d?.hold === "agent_model" ? parsePhiModelArg(d.requested)
          : d?.hold === "agent_model_unknown" ? null : parent;
        const briefTables = coldScoped(tables, d?.start.resolution.typeUsed ?? null, d?.start.domain ?? null);
        const rec = buildColdpointRecord({ kind: "subagent_spawn", childSession: true, inChildProcess: coldInChild(), idleMs: null, ttl: coldpointCacheTtl(cur, tables.card, v6.params.ev),
          cacheState: "child_cold", current: cur,
          startTable: d === null ? { action: null, taskType: null, source: "no wide-types bundle: subagent start not computable" }
            : { action: d.proposed, taskType: d.start.resolution.typeUsed ?? null, source: `subagent wide start ${d.start.startKey}` },
          context: { tokens: Math.ceil(b.task.length / 3.5), unitModel: null, estimate: true, why: "brief length / 3.5 (child runs --no-session; system prompt not counted)" },
          spend: coldSpend(), observedTurns: [], subagent: { toolCallId, index: b.index, routed: applied, hold: routed === null ? "subagent_routing_off" : routed.control ?? d?.hold ?? null } }, briefTables);
        void coldWrite(rec, t0);
        t0 = performance.now();
      }
    } catch { /* the shadow never affects the spawn */ }
  };
  pi.on("session_shutdown", async () => {
    if (!coldOn()) return;
    const t0 = performance.now();
    try {
      coldTurnBoundary(false);
      const child = coldInChild();
      // Awaited: the last turn's segment must reach the log before the session ends.
      await coldWrite({ schema: COLDPOINT_SHADOW_SCHEMA, kind: "session_end", childSession: child, inChildProcess: child, spend: coldSpend() }, t0);
    } catch { /* observation only */ }
    coldState = coldFresh();
  });

  // ---------------------------------------------------------------- ROUTER-V6 subagent routing (§v6.10.5; params.v6.switches.subagentRouting)
  /** Active only with the switch on, a loaded wide-types bundle, and outside a child (PI_SUBAGENT_ID unset). */
  const subagentRouting = (): NonNullable<RouterV6Runtime["wide"]> | null => {
    const v6 = v6rt();
    if (v6 === null || v6.params.switches.subagentRouting !== true || v6.wide === null) return null;
    return (options.env ?? process.env).PI_SUBAGENT_ID === undefined ? v6.wide : null;
  };
  /** Child runs already accounted (runId), so a background run's launch row and its results message never double count. */
  const subagentSeen = new Set<string>();
  const SUBAGENT_SHADOW_HOLD = "subagent_shadow";
  const subagentRunActions = (run: SubagentRunReport, proposed: ExactAction | null): import("../src/router-v41/types.ts").ActionTriple => {
    const [sp, ...sm] = (run.served ?? "").split("/");
    const servedKnown = run.served !== null && sm.length > 0;
    return {
      proposed: proposed === null ? unknownEvidence("proposal not matched to this run") : known(proposed, "router-v6:subagent_start"),
      applied: run.applied === null ? unknownEvidence(`child applied identity not parseable (${run.appliedSpec})`) : known(run.applied, "phi subagent details.runs[].model + thinkingLevel"),
      served: {
        providerId: servedKnown ? known(sp!, "phi subagent details.runs[].servedModel") : unknownEvidence("servedModel absent in the subagent run"),
        modelId: servedKnown ? known(sm.join("/"), "phi subagent details.runs[].servedModel") : unknownEvidence("servedModel absent in the subagent run"),
        effort: unknownEvidence("effective effort not returned for a subagent run"),
      },
    };
  };
  /** Proposals of the routed briefs by tool call (name → proposal), to pair a child run with its proposal. */
  const subagentProposals = new Map<string, { readonly byName: Map<string, ExactAction>; readonly ordered: readonly ExactAction[] }>();
  /** Sub-agent shadow: the child's settled usage buckets and their gateway-card $ on the model Phi applied (unknown stays null). */
  const subagentShadowSpend = (run: SubagentRunReport, rawRuns: readonly unknown[], origin: { readonly toolCallId: string; readonly index: number } | null) => {
    const raw = rawRuns.map(childRunFrom).find((c) => c !== null && c.runId === run.runId) ?? null;
    const u = raw?.usage ?? null;
    const tier = u === null ? null : u.turns === 1 ? "request_wide" as const : "short" as const;
    let cardUsd: number | null = null;
    try { cardUsd = u === null || raw?.model == null ? null : cardCallUsd(coldTables().card, raw.model, u, tier!); } catch { cardUsd = null; }
    return { childKey: origin === null ? null : `${origin.toolCallId}#${origin.index}`, briefIndex: origin?.index ?? null, usage: u, cardUsd, cardTier: cardUsd === null ? null : tier,
      cardModel: raw?.model ?? null };
  };
  /**
   * Sub-agent shadow (params.v6.subagentShadow): the spawn (toolCallId, brief index) of every run id seen in a run call's tool
   * result, pending runs included, so a background run's later `subagent-results` record joins its spawn row (childKey).
   */
  // Per session (cleared at session_start) and bounded: the oldest entries go first past SUBAGENT_SHADOW_MAP_MAX.
  const subagentRunOrigin = new Map<string, { readonly toolCallId: string; readonly index: number }>();
  const subagentBriefNames = new Map<string, readonly (string | null)[]>();
  const SUBAGENT_SHADOW_MAP_MAX = 2_000;
  const boundedSet = <V>(m: Map<string, V>, k: string, v: V): void => {
    m.set(k, v);
    while (m.size > SUBAGENT_SHADOW_MAP_MAX) m.delete(m.keys().next().value!);
  };
  pi.on("session_start", () => { subagentRunOrigin.clear(); subagentBriefNames.clear(); });
  const subagentOriginsFrom = (toolCallId: string, rawRuns: readonly unknown[]): void => {
    const names = subagentBriefNames.get(toolCallId);
    if (names === undefined) return;
    const taken = new Set<number>();
    const runs = rawRuns.map((r) => ({ c: childRunFrom(r), name: (r as { name?: unknown }).name }));
    // A run's unique brief name first, then its position when the run count equals the brief count.
    const pick = (name: unknown, i: number): number => {
      const byName = typeof name === "string" ? names.flatMap((n, j) => (n === name ? [j] : [])) : [];
      if (byName.length === 1 && !taken.has(byName[0]!)) return byName[0]!;
      return rawRuns.length === names.length && !taken.has(i) && (typeof name !== "string" || byName.length !== 1) ? i : -1;
    };
    runs.forEach(({ c, name }, i) => {
      if (c === null || subagentRunOrigin.has(c.runId)) return;
      const index = pick(name, i);
      if (index < 0) return;
      taken.add(index);
      boundedSet(subagentRunOrigin, c.runId, { toolCallId, index });
    });
  };
  const subagentAccount = async (ctx: ExtensionContext | undefined, toolCallId0: string | null, runs: readonly SubagentRunReport[], via: "tool_result" | "subagent_results_message", rawRuns: readonly unknown[] = []): Promise<void> => {
    const v = runtime()?.routerV41;
    const vs = v6state();
    if (v === undefined || vs === null) return;
    const shadowOn = v6rt()?.params.subagentShadow !== undefined;
    if (shadowOn && toolCallId0 !== null) subagentOriginsFrom(toolCallId0, rawRuns);
    for (const [ri, run] of runs.entries()) {
      const origin = shadowOn && run.runId !== null ? subagentRunOrigin.get(run.runId) ?? null : null;
      // Shadow: the spawn's call, also when the settled record arrives in a later status call's result or a results message.
      const toolCallId = origin?.toolCallId ?? toolCallId0;
      if (!run.final) { record("router_v6_subagent", { event: "run_pending", via, toolCallId, runId: run.runId, name: run.name, status: run.status }); continue; }
      if (run.runId !== null && subagentSeen.has(run.runId)) continue;
      if (run.runId !== null) subagentSeen.add(run.runId);
      // Accounting role subagent: the child's cost counts toward the parent session's cap; unknown cost is never added as 0.
      if (run.costUsd !== null) vs.controls.sessionUsd += run.costUsd;
      else vs.controls.unknownCostCalls += 1;
      // Pair with the brief's proposal by name, else by position when the run count equals the brief count.
      const props = toolCallId === null ? undefined : subagentProposals.get(toolCallId);
      const proposed = props === undefined ? null : (run.name !== null ? props.byName.get(run.name) : undefined) ?? (props.ordered.length === runs.length ? props.ordered[ri] ?? null : null);
      const detail = { accountingRole: "subagent", via, toolCallId, runId: run.runId, name: run.name, status: run.status, applied: run.appliedSpec, served: run.served ?? "unknown",
        costUsd: run.costUsd, costStatus: run.costUsd === null ? "unknown" : "known", sessionUsd: vs.controls.sessionUsd, ...(shadowOn ? subagentShadowSpend(run, rawRuns, origin) : {}) };
      record("router_v6_subagent", { event: "run_result", ...detail });
      await v41Log({ ...v41Header(v.log, v41RecordId(), v41Now(), processState.routerV41?.step ?? 0), kind: "control", control: "subagent_result", detail,
        actions: subagentRunActions(run, proposed) } as unknown as DecisionLogRecord);
    }
    await v6CapCheck(ctx);
  };
  /** Raw `details.runs[]` objects in the order subagentRunsFrom reads them. */
  const subagentRawRuns = (details: unknown): readonly unknown[] => {
    const runs = (details as { runs?: unknown } | null | undefined)?.runs;
    return Array.isArray(runs) ? runs.filter((r) => r !== null && typeof r === "object") : [];
  };
  /**
   * Sub-agent shadow rows (params.v6.subagentShadow): one text-free `subagent_shadow` row per brief with the requested pick and
   * the router's pick (Jev request-start typing on the brief when allowed and answered, else the deterministic route). Never applied.
   */
  /**
   * In-flight shadow work per spawn (drained at session_shutdown): Jev asks made, asks whose row write has completed, and
   * whether the drain gave up on it (then it never writes late).
   */
  interface ShadowTrack { asked: number; settled: number; abandoned: boolean }
  const subagentShadowInFlight = new Map<Promise<void>, ShadowTrack>();
  const subagentShadowRows = async (ctx: ExtensionContext, toolCallId: string, result: SubagentRoutingResult, control: string | null,
    wide: NonNullable<RouterV6Runtime["wide"]>, jevWanted: boolean, track: ShadowTrack): Promise<void> => {
    const v = runtime()?.routerV41;
    const v6 = v6rt();
    const vs = v6state();
    if (v === undefined || v6 === null || vs === null || result.call.kind !== "run") return;
    const mode = result.call.mode;
    const parentAction = currentAction(ctx) ?? null;
    let phiSessionId: string | null = null;
    try { const sid = (ctx.sessionManager as { getSessionId?: () => string } | undefined)?.getSessionId?.(); phiSessionId = typeof sid === "string" && /^[^\s]{1,200}$/.test(sid) ? sid : null; } catch { phiSessionId = null; }
    for (const [i, b] of result.call.briefs.entries()) {
      const t0 = performance.now();
      try {
        const d = result.decisions[i]!;
        const jev0 = v6.recognitionJev;
        // Counts the asks, so a drain that gives up can count their spend as unknown.
        const jevClient: JevClient | null = jev0 === null ? null : { model: jev0.model, endpoint: jev0.endpoint, ask: (st, qs) => { track.asked += 1; return jev0.ask(st, qs); } };
        const jevOn = jevWanted && v6.params.switches.jevTaskType;
        const realUse = coldRealUse();
        const rec = !jevOn || jevClient === null || !realUse ? null : await recognizeWide({
          bundle: wide.bundle, params: wide.params, signals: { firstUserTurn: b.task }, context: null, traitInput: { imageCount: 0, contextTokens: 0 },
          jev: jevClient, jevEnabled: true, pinnedModel: v.section.params.params.jev.pinnedModel, now: options.now ?? Date.now,
          // The brief is the child's first user turn (redacted, audited; SPEC §5 2026-10-10).
          state: () => tagRealSessionFirstTurn({ sessionId: `${v6.sessionId}:subagent:${toolCallId}:${b.index}`, text: b.task }),
        });
        const status: SubagentJevStatus = !jevOn ? "off" : !realUse ? "benchmark_cell" : jevClient === null ? "not_configured" : rec!.jevStatus;
        const route = shadowRouteBrief(b, { bundle: wide.bundle, params: wide.params, recognition: rec });
        const source: SubagentSkillSource = b.model !== null ? "explicit_model" : d.hold === "agent_model" ? "agent_model" : d.hold === "agent_model_unknown" ? "agent_model_unknown" : "inherit_parent";
        const spec = source === "explicit_model" ? b.model : source === "agent_model" ? d.requested : source === "inherit_parent" && parentAction !== null ? formatActionSpec(parentAction) : null;
        const calls = rec?.jevCalls ?? [];
        const jev = jevSummary(status, calls);
        const detail = buildSubagentShadowDetail({ bundle: wide.bundle, brief: b, mode, toolCallId,
          parent: { routerSessionKey: v6.sessionId, phiSessionId, requestKey: v.log.requestKey, parentAction: parentAction === null ? null : formatActionSpec(parentAction) },
          skill: { source, spec }, route, jev, control, computeMs: Math.max(0, performance.now() - t0) });
        const bad = subagentShadowShapeError(detail);
        if (bad !== null) {
          vs.controls.unknownCostCalls += calls.length;
          track.settled += calls.length;
          record("router_v6_subagent", { event: "shadow_invalid", toolCallId, index: b.index, where: bad.where, why: bad.why });
          continue;
        }
        if (track.abandoned) { record("router_v6_subagent", { event: "shadow_late_skipped", toolCallId, index: b.index }); return; }
        // The Jev calls ride the row (model-pin alarm, per-call cost); their spend counts once the row is written.
        await v41Log({ ...v41Header(v.log, v41RecordId(), v41Now(), processState.routerV41?.step ?? 0), kind: "control", control: SUBAGENT_SHADOW_CONTROL, detail, jevCalls: calls,
          actions: { proposed: known(route.proposed, `router-v6:subagent shadow (${route.recognition}; never applied)`),
            applied: unknownEvidence("shadow: nothing applied; the child's applied identity is on its subagent_result row"),
            served: { providerId: unknownEvidence("child not spawned yet"), modelId: unknownEvidence("child not spawned yet"), effort: unknownEvidence("child not spawned yet") } } } as unknown as DecisionLogRecord,
          undefined, { jevSpendAfterWrite: true });
        track.settled += calls.length;
      } catch (error) {
        record("router_v6_subagent", { event: "shadow_error", toolCallId, index: b.index, message: error instanceof Error ? error.message.slice(0, 200) : String(error) });
      }
    }
  };
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== SUBAGENT_TOOL) return;
    const wide = subagentRouting();
    const v = runtime()?.routerV41;
    const vs = v6state();
    if (wide === null || v === undefined || vs === null) { coldSubagentShadow(ctx, event.toolCallId, event.input, null); return; }
    try {
      const input = event.input as Record<string, unknown>;
      const cwd = v6rt()!.cwd;
      const result = routeSubagentCall(input, { bundle: wide.bundle, params: wide.params,
        agentModel: agentModelLookup({ cwd, agentScope: input.agentScope, ...(options.subagentAgentDir === undefined ? {} : { agentDir: options.subagentAgentDir }) }) });
      if (result.call.kind !== "run") { record("router_v6_subagent", { event: "not_routed", toolCallId: event.toolCallId, call: result.call }); return; }
      // User controls: a pin or /router off holds every brief (proposed and logged, never applied).
      const control = controlHold(vs.controls, "start");
      // Sub-agent shadow (params.v6.subagentShadow): nothing is applied; an otherwise routed brief is held `subagent_shadow`.
      const shadowP = v6rt()!.params.subagentShadow ?? null;
      const applied = control === null && shadowP === null ? applySubagentRouting(input, result) : 0;
      const props = new Map<string, ExactAction>();
      for (const d of result.decisions) {
        if (d.name !== null) props.set(d.name, d.proposed);
        const hold = control ?? (shadowP !== null && d.hold === null ? SUBAGENT_SHADOW_HOLD : d.hold);
        const detail = { mode: result.call.mode, index: d.index, name: d.name, toolCallId: event.toolCallId, startKey: d.start.startKey, tier: d.start.selection.tier,
          via: d.start.resolution.via ?? null, proposed: d.proposedSpec, modelArg: d.modelArg, hold, applied: hold === null,
          requested: hold === null ? d.modelArg : (control !== null || shadowP !== null) && d.hold === null ? "phi default (parent's current model)" : d.requested,
          recognition: d.recognitionEvidence.slice(0, 200), parentRequestKey: v.log.requestKey };
        record("router_v6_subagent", { event: "start", ...detail });
        await v41Log({ ...v41Header(v.log, v41RecordId(), v41Now(), processState.routerV41?.step ?? 0), kind: "control", control: "subagent_start", detail,
          actions: { proposed: known(d.proposed, "router-v6:subagent wide start (deterministic signals)"), applied: unknownEvidence("child applied identity is read from the subagent tool result"),
            served: { providerId: unknownEvidence("child not spawned yet"), modelId: unknownEvidence("child not spawned yet"), effort: unknownEvidence("child not spawned yet") } } } as unknown as DecisionLogRecord);
      }
      subagentProposals.set(event.toolCallId, { byName: props, ordered: result.decisions.map((d) => d.proposed) });
      coldSubagentShadow(ctx, event.toolCallId, input, { result, control: control ?? (shadowP === null ? null : SUBAGENT_SHADOW_HOLD) });
      if (shadowP !== null) {
        boundedSet(subagentBriefNames, event.toolCallId, result.call.kind === "run" ? result.call.briefs.map((b) => b.name) : []);
        // Detached past this tool_call: nothing of the shadow (Jev typing, egress state, row write) runs before the hook
        // returns, and any failure becomes a shadow_error entry, never a rejection.
        const toolCallId = event.toolCallId;
        const track: ShadowTrack = { asked: 0, settled: 0, abandoned: false };
        const p: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve))
          .then(() => subagentShadowRows(ctx, toolCallId, result, control, wide, shadowP.jev, track))
          .catch((error: unknown) => record("router_v6_subagent", { event: "shadow_error", toolCallId, message: error instanceof Error ? error.message.slice(0, 200) : String(error) }))
          .finally(() => subagentShadowInFlight.delete(p));
        subagentShadowInFlight.set(p, track);
      }
      record("router_v6_subagent", { event: "applied", toolCallId: event.toolCallId, briefs: result.decisions.length, applied, control });
    } catch (error) {
      // Never block the tool: a routing error leaves the input as Phi would run it.
      record("router_v6_subagent", { event: "error", toolCallId: event.toolCallId, message: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    }
  });
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== SUBAGENT_TOOL || subagentRouting() === null) return;
    const details = (event as { details?: unknown }).details;
    await subagentAccount(ctx, event.toolCallId, subagentRunsFrom(details), "tool_result", subagentRawRuns(details));
  });
  // Background runs: Phi delivers the settled runs later as the custom message `subagent-results` (role "custom").
  pi.on("message_end", async (event, ctx) => {
    const m = event.message as { role?: string; customType?: string; details?: unknown } | undefined;
    if (m?.role !== "custom" || m.customType !== SUBAGENT_RESULTS_CUSTOM_TYPE || subagentRouting() === null) return;
    await subagentAccount(ctx, null, subagentRunsFrom(m.details), "subagent_results_message", subagentRawRuns(m.details));
  });
  // RANDOM-MIX-V1 call index: completed assistant messages so far.
  pi.on("message_end", (event) => {
    if (processState.randomMix !== undefined && (event.message as { role?: string } | undefined)?.role === "assistant") processState.randomMix.calls += 1;
  });

  /**
   * Pre-commit write gate escalation. Runs once per held batch, when every call
   * of the batch has been held (or at turn_end as a fallback). No call of the
   * batch executed, so the batch is quiescent with `not_executed` settlement;
   * dwell and hold are bypassed by declaration and the frontier is applied
   * through the one shared transactional path.
   */
  const escalateHeldBatch = async (batch: WriteGateBatch, ctx: ExtensionContext, trigger: string): Promise<void> => {
    if (batch.v41 !== undefined) return routerV41Escalate(batch, batch.v41, ctx, trigger);
    const rt = runtime();
    const wg = rt?.loaded.params.writeGate;
    if (rt === undefined || wg === undefined || batch.escalated) return;
    batch.escalated = true;
    if (batch.groundingSteer !== undefined) {
      // ARG-GROUNDING-V1 steer variant: no switch; the cheap action re-plans with a factual custom-role steer.
      const steer = batch.groundingSteer;
      // Same digest contract as the other steer notes (native-cell re-checks digestOf({kind, content})).
      const steerDigest = digestOf({ kind: ARG_GROUNDING_STEER_KIND, content: steer.content });
      let sendFailure: string | undefined;
      try {
        void Promise.resolve(pi.sendMessage({ customType: ARG_GROUNDING_CUSTOM_TYPE, content: steer.content, display: false }, { deliverAs: "steer" }))
          .catch(() => record("arg_grounding_steer_send_failed", { digest: steerDigest }));
      } catch (error) {
        sendFailure = error instanceof Error ? error.constructor.name : typeof error;
      }
      boundary().releaseTurn();
      record(sendFailure === undefined ? "arg_grounding_steer_injected" : "arg_grounding_steer_send_failed", {
        trigger, customType: ARG_GROUNDING_CUSTOM_TYPE, kind: ARG_GROUNDING_STEER_KIND, content: steer.content, findings: steer.findings, digest: steerDigest, chars: steer.content.length,
        estTokens: Math.ceil(steer.content.length / 3), batchToolCallIds: batch.toolCallIds, current: batch.issuingAction, settlement: "not_executed",
        deliverAs: "steer", display: false, officialTranscript: "excluded (custom role; native-cell keeps assistant/toolResult rows only)",
        ...(sendFailure === undefined ? {} : { errorClass: sendFailure }),
      });
      if (processState.writeGate?.batch === batch) processState.writeGate.batch = undefined;
      return;
    }
    let owning = true;
    const apply: ApplyExactAction = createTransactionalApplication({
      currentAction: () => currentAction(ctx),
      findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
      setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
      setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
      ownershipIsCurrent: () => owning && boundary().status.kind !== "blocked" && boundary().status.kind !== "disabled",
      issuingActionMatches: (action) => sameAction(action, batch.issuingAction),
    });
    let result: Awaited<ReturnType<ApplyExactAction>>;
    if (boundary().status.kind === "blocked" || boundary().status.kind === "disabled") {
      result = { kind: "rejected", reason: `boundary is ${boundary().status.kind}; no application from a blocked state` };
    } else {
      try {
        // §17.2: attribute the native setters to this gate so an applied cascade does not read them as operator changes.
        result = await runAsControlMutation(gateCause(`write-gate:${batch.toolCallIds.join(",")}`, wg.escalateTo),
          () => apply(wg.escalateTo, batch.issuingAction, batch.toolCallIds));
      } catch {
        result = { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
      } finally {
        owning = false;
      }
    }
    if (result.kind === "applied") {
      const state = processState.gateState;
      if (state !== undefined) {
        processState.gateState = Object.freeze({
          ...state, switchedAtCall: state.callIndex, previousAction: batch.issuingAction, switches: state.switches + 1,
        });
      }
      // The held batch never settles through tool_result; re-arm for the re-planned turn.
      boundary().releaseTurn();
    } else {
      boundary().blockUnknownOwnership(`pre-commit escalation rejected: ${result.reason}`);
    }
    record("pre_commit_escalation", {
      reason: "pre_commit_escalation",
      trigger,
      rule: batch.firedRules?.[0] ?? wg.rule,
      ...(wg.rules === undefined || batch.firedRules === undefined ? {} : { firedRules: batch.firedRules }),
      current: batch.issuingAction,
      proposal: wg.escalateTo,
      bypassed: ["dwell", "hold", "continuity_policy"],
      batchToolCallIds: batch.toolCallIds,
      settlement: "not_executed",
      applied: result.kind === "applied" ? { kind: "applied", action: wg.escalateTo } : result,
      // Served (provider, model, effort) is not observable at tool_call time.
      served: "unknown",
    });
    // The held batch is closed: its ids must never re-apply this block.
    if (processState.writeGate?.batch === batch) processState.writeGate.batch = undefined;
  };

  const isEscalationTarget = (current: ExactAction, target: ExactAction): boolean => sameAction(current, target);

  /**
   * WRITE-JUDGE: one T49 judge call on a proposed write batch (write_batch mode,
   * compact prompt). Fails closed: any error is `escalate`. Records exactly the
   * rows `settleWriteJudge` (native-cell.mjs) consumes: `pre_commit_judge_dispatched`
   * before the call (a dispatched row without its receipt is one unknown-cost call),
   * `pre_commit_judge` per
   * dispatched call (unique judgeId), `pre_commit_judge_late_usage` for usage
   * settling after the deadline; a judge that was never dispatched records
   * `pre_commit_judge_unavailable` (no spend) and still escalates.
   */
  const judgeWriteBatch = async (
    wj: NonNullable<ContinuityGateRuntime["writeJudge"]>,
    issuing: { readonly content?: unknown },
    current: ExactAction,
    signal: ProposedBatchSignal,
    ctx: ExtensionContext,
  ): Promise<{ readonly judgeId: string; readonly verdict: "approve" | "escalate"; readonly reasonCode: string }> => {
    const ws = processState.writeGate!;
    ws.judgeCalls = (ws.judgeCalls ?? 0) + 1;
    const judgeId = `write-judge:${randomUUID()}`;
    const judgeAction = wj.params.judge.action;
    const calls: ProposedWriteCall[] = (Array.isArray(issuing.content) ? issuing.content : [])
      .filter((c: { type?: unknown; id?: unknown; name?: unknown }) => c?.type === "toolCall" && typeof c.id === "string" && typeof c.name === "string" && isWriteTool(c.name))
      .map((c: { id: string; name: string; arguments?: unknown }) => ({
        id: c.id, name: c.name,
        arguments: (typeof c.arguments === "object" && c.arguments !== null && !Array.isArray(c.arguments) ? c.arguments : {}) as { readonly [key: string]: JsonValue },
      }));
    const base = {
      judgeId, mode: "write_batch", judgeParamsDigest: wj.digest, batchToolCallIds: signal.toolCallIds,
      batchTools: signal.tools, argsDigests: signal.argsDigests, issuingAction: current, judgeCallIndex: ws.judgeCalls,
    };
    // Recorded before dispatch so a cell killed mid-call still settles one call of unknown cost (never 0).
    record("pre_commit_judge_dispatched", { ...base, proposedAction: judgeAction });
    let receipt: WriteJudgeReceipt;
    try {
      receipt = await (options.runWriteJudge ?? runWriteJudge)({
        registry: ctx.modelRegistry as unknown as WriteJudgeModelRegistry,
        agentRequest: { action: current, messages: branchMessagesBefore(ctx, issuing) },
        proposal: { kind: "write_batch", calls },
        params: wj.params.judge,
        ...(wj.rateCard === undefined ? {} : { rateCard: wj.rateCard }),
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        onLateUsage: (late) => record("pre_commit_judge_late_usage", {
          judgeId, promptDigest: late.promptDigest, stopReason: late.stopReason,
          usage: known(late.usage, "phi:modelRegistry.complete.usage (late)"),
          costUsd: writeJudgeCost(late.usage, judgeAction, wj.rateCard),
        }),
      });
    } catch (error) {
      // The verifier itself threw: dispatch is unknown, so it counts as one call of unknown cost.
      const failure = error instanceof Error ? error.message : String(error);
      record("pre_commit_judge", {
        ...base, verdict: "escalate", reasonCode: "provider_error", outcome: "held_escalated", called: "unknown",
        costUsd: unknownEvidence(`verifier threw: ${failure}`), usage: unknownEvidence("verifier threw"),
        proposedAction: judgeAction, servedAction: unknownEvidence("verifier threw"), failure,
      });
      return { judgeId, verdict: "escalate", reasonCode: "provider_error" };
    }
    const { rawText, ...rest } = receipt;
    record(receipt.called ? "pre_commit_judge" : "pre_commit_judge_unavailable", {
      ...base, ...rest,
      // Judge text can name entity ids; only its digest and length leave this scope.
      rawTextDigest: rawText === null ? null : digestOf(rawText), rawTextChars: rawText === null ? null : rawText.length,
      outcome: receipt.verdict === "approve" ? "released" : "held_escalated",
    });
    return { judgeId, verdict: receipt.verdict, reasonCode: receipt.reasonCode };
  };

  const branchOf = (ctx: ExtensionContext): readonly unknown[] => {
    try {
      return (ctx.sessionManager?.getBranch?.() ?? []) as readonly unknown[];
    } catch {
      return [];
    }
  };

  /**
   * ROUTER-V41 commit gate at tool_call (inside the write-gate hold path): the whole proposed batch is evaluated once
   * (evaluateGate: deterministic rules, then one batched Jev request under the deadline; any non-answer flags), then
   * the ladder decides. escalate/stop hold every call of the batch (`pre_commit_block`, settlement not_executed);
   * already_at_target and pass execute unchanged. Evaluation errors fail closed to an unlocated flag.
   */
  let scratchCreateMemo: CodingRuleContext["scratchCreate"];
  /** params.v6.switches.codingGateHomeCreates: the $HOME context, resolved once (null = unavailable, every home create held). */
  let homeCreateMemo: NonNullable<CodingRuleContext["homeCreate"]> | null | undefined;
  /** Destination facts for the current checkout (CodingRuleContext.destinationFacts), resolved once per checkout root. */
  let destinationFactsMemo: { root: string; facts: NonNullable<CodingRuleContext["destinationFacts"]> } | undefined;
  /** In-flight async Jev gate checks (codingGateNoLadderStop); drained by tests through the returned promise set. */
  const gateJevInFlight = new Set<Promise<void>>();
  /**
   * codingGateNoLadderStop: the Jev CG checks of a gated batch (no re-ask) run after the tool_call returns and are only
   * logged: one `gate` row with the Jev rule fires, calls and cost (v6.gatePolicy log_only / async_jev). They never hold,
   * switch or touch the ladder. Egress refused or an error → a process entry, no row.
   */
  const launchGateJevAsync = (a: { params: RouterV41Params; jev: JevClient; held: readonly HeldCall[]; branch: readonly unknown[]; issuingToolCallId: string; current: ExactAction; stepIndex: number;
    signals: DecisionSignals; checkoutRoot: string; v6Rules: { sessionUntracked: readonly string[] | null; shellRcAppendSoft: boolean; home: string | null } | undefined; batchToolCallIds: readonly string[] }): void => {
    const v = runtime()?.routerV41;
    if (v === undefined) return;
    const p = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
      try { tagSwebenchLiveTrajectory({ branch: a.branch, issuingToolCallId: a.issuingToolCallId, ...(options.sweEnv === undefined ? {} : { env: options.sweEnv }), ...cellMemo() }); } catch (error) {
        record("router_v6_gate_jev_async", { batchToolCallIds: a.batchToolCallIds, skipped: `egress refused: ${(error as Error).message}`.slice(0, 160) });
        if (shadowSource() !== null) shadowLosses.gateJevAsyncEgressRefused += 1;
        return;
      }
      // Logged before the ask, so a Jev call cut short by shutdown or a crash is never unlogged spend.
      const checks = a.params.codingGate?.checks ?? [];
      await v41Log({ ...v41Header(v.log, v41RecordId(), v41Now(), a.stepIndex), kind: "control", control: "gate_jev_dispatched",
        detail: { batchToolCallIds: [...a.batchToolCallIds], checks: [...checks], reask: false, switch: "codingGateNoLadderStop" },
        actions: v41Actions(a.current, a.current, "router-v6:codingGateNoLadderStop (async Jev check dispatched)") } as DecisionLogRecord);
      let ev: GateEvaluation;
      try {
        ev = await evaluateGate({
          requestKey: v.log.requestKey, stepIndex: a.stepIndex, batch: a.held, history: stepEventsFromBranch(a.branch, []),
          verifyContext: writeVerifyContextFromBranch(a.branch, a.issuingToolCallId), trajectory: null, currentAction: a.current,
          coding: { checkoutRoot: a.checkoutRoot, branch: a.branch, ...(options.sweEnv === undefined ? {} : { env: options.sweEnv }), ...(a.v6Rules === undefined ? {} : { v6: a.v6Rules }) },
        }, { params: a.params, semantics: null as unknown as ToolSemanticsTable, adapter: null as unknown as DomainAdapter, jev: a.jev, questions: null, typeLabel: "coding", now: options.now ?? Date.now });
      } catch (error) {
        record("router_v6_gate_jev_async", { batchToolCallIds: a.batchToolCallIds, error: error instanceof Error ? error.constructor.name : typeof error });
        if (shadowSource() !== null) shadowLosses.gateJevAsyncErrors += 1;
        return;
      }
      const verdict = ev.verdict;
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), a.stepIndex), kind: "gate", signals: a.signals, verdict, ruleFires: ev.ruleFires.filter((f) => f.source === "jev"), jevCalls: ev.jevCalls,
        actions: v41Actions(a.current, a.current, "router-v6:codingGateNoLadderStop (async Jev check, log only)"),
        cost: { jevUsd: sumJevCost(ev.jevCalls), gateWallMs: known(ev.wallMs, "router-v41:gate clock") },
        v6: { revision: ROUTER_V6_REVISION, jevFallback: "none", extraRules: a.v6Rules === undefined ? "off" : { sessionUntracked: a.v6Rules.sessionUntracked?.length ?? null },
          gatePolicy: { switch: "codingGateNoLadderStop", outcome: "log_only", why: verdict.kind === "flag" ? `async_${verdict.source}_flag` : "async_pass", holdReasons: [] } },
      } as DecisionLogRecord);
      record("router_v6_gate_jev_async", { batchToolCallIds: a.batchToolCallIds, verdict: verdict.kind === "pass" ? "pass" : { source: verdict.source, checkId: verdict.evidence.checkId }, jevCalls: ev.jevCalls.length });
    }).finally(() => gateJevInFlight.delete(p));
    gateJevInFlight.add(p);
  };
  /** Bound for draining async Jev gate checks at session_shutdown (their Jev deadline plus slack, capped). */
  const gateJevDrainMs = (): number => Math.min(10_000, (runtime()?.routerV41?.section.params.params.codingGate?.deadlineMs ?? 5_000) + 1_000);
  pi.on("session_shutdown", async () => {
    if (gateJevInFlight.size === 0) return;
    const pending = [...gateJevInFlight];
    // Shadow mode: every shutdown handler shares one deadline; this wait stays inside it, leaving time for the abandoned
    // row and the queue-stats row (outside shadow the bound is unchanged).
    const shared = shadow.shutdownRemainingMs();
    const drainMs = shared === null ? gateJevDrainMs() : Math.max(0, Math.min(gateJevDrainMs(), shared - SHADOW_SHUTDOWN_RESERVE_MS));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      Promise.allSettled(pending).then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), drainMs); }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    const v = runtime()?.routerV41;
    if (timedOut && v !== undefined) {
      // Each one already has its gate_jev_dispatched row; this names the ones whose answers never arrived.
      await v41Log({ ...v41Header(v.log, v41RecordId(), v41Now(), processState.routerV41?.step ?? 0), kind: "control", control: "gate_jev_abandoned",
        detail: { inFlight: gateJevInFlight.size, drainMs, switch: "codingGateNoLadderStop" },
        actions: v41Actions(null, undefined, "router-v6:codingGateNoLadderStop (shutdown drain)") } as DecisionLogRecord);
    }
  });
  /** Bound for draining sub-agent shadow work at session_shutdown: its Jev recognition deadline plus 1 s, capped at 10 s. */
  const subagentShadowDrainMs = (): number => Math.min(10_000, (v6rt()?.wide?.params.recognition.deadlineMs ?? 4_000) + 1_000);
  pi.on("session_shutdown", async () => {
    if (subagentShadowInFlight.size === 0) return;
    const pending = [...subagentShadowInFlight.keys()];
    // Shadow mode shares one shutdown deadline across handlers (same rule as the gate Jev drain).
    const shared = shadow.shutdownRemainingMs();
    const drainMs = shared === null ? subagentShadowDrainMs() : Math.max(0, Math.min(subagentShadowDrainMs(), shared - SHADOW_SHUTDOWN_RESERVE_MS));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      Promise.allSettled(pending).then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), drainMs); }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (!timedOut) return;
    // Abandoned: never written late; Jev asks without a completed row write count as unknown-cost calls.
    const left = [...subagentShadowInFlight.values()];
    let unknownCostJevCalls = 0;
    for (const t of left) { t.abandoned = true; unknownCostJevCalls += Math.max(0, t.asked - t.settled); }
    const vs = v6state();
    if (vs !== null) vs.controls.unknownCostCalls += unknownCostJevCalls;
    const v = runtime()?.routerV41;
    if (v === undefined || left.length === 0) return;
    await v41Log({ ...v41Header(v.log, v41RecordId(), v41Now(), processState.routerV41?.step ?? 0), kind: "control", control: SUBAGENT_SHADOW_ABANDONED_CONTROL,
      detail: { schema: SUBAGENT_SHADOW_SCHEMA, inFlight: left.length, drainMs, unknownCostJevCalls },
      actions: v41Actions(null, undefined, "router-v6:subagent shadow (shutdown drain)") } as DecisionLogRecord);
  });
  const routerV41AtToolCall = async (
    event: { readonly toolCallId: string; readonly toolName: string },
    ctx: ExtensionContext,
  ): Promise<{ block: true; reason: string } | undefined> => {
    const rt = runtime()!;
    const v = rt.routerV41!;
    const st = processState.routerV41 ??= { started: true, ladder: initialLadderState(v.log.requestKey), step: 0, priorFlags: [], records: 0 };
    // ROUTER-V5 coding gate: the coding path (no τ² adapter) holds coding commits for the coding checks, only while the
    // request's resolved type is a coding type.
    const typeUsed = st.typeUsed ?? v.typeLabel;
    // ROUTER-V6: risky commands are risky whatever the task type, so the coding gate applies to every v6 task.
    // ROUTER-V7 (S4): a v7 arm runs router:v6-next's gate unchanged: every v6 gate read below takes the v7 switch.
    const v6Gate = v.v6 != null || v.v7 != null;
    const gateSwitches = v.v6?.params.switches ?? v.v7?.params.switches ?? null;
    const coding = v.codingGate !== null && v.adapter === null && (v6Gate || isCodingGateType(typeUsed)) ? v.codingGate : null;
    if (coding === null && (v.semantics === null || v.adapter === null || v.domain === null || v.taskId === null)) return undefined;
    // ROUTER-V6 params.v6.switches.codingGateNoLadderStop: the gate never moves the ladder; creates under the temp dir are ordinary.
    const noLadderStop = coding !== null && gateSwitches?.codingGateNoLadderStop === true;
    const scratchCreate: CodingRuleContext["scratchCreate"] = noLadderStop
      ? (scratchCreateMemo ??= Object.freeze({ roots: systemTempRoots(options.env ?? process.env), exists: pathExistsFact, realAncestor: realAncestorFact })) : undefined;
    // Live git facts, memoized per gated batch (needsGate and the evaluation below share one instance).
    const safety: CodingRuleContext["safety"] = noLadderStop ? Object.freeze({ git: liveGitFacts(coding!.checkoutRoot, options.v6Git ?? timedV6Git) }) : undefined;
    // ROUTER-V6 params.v6.switches.codingGateHomeCreates (requires codingGateNoLadderStop): new-path creates under $HOME are ordinary.
    if (noLadderStop && gateSwitches?.codingGateHomeCreates === true && homeCreateMemo === undefined) {
      homeCreateMemo = homeCreateContext(options.env ?? process.env);
      if (homeCreateMemo === null) record("router_v6_home_create_unavailable", { reason: "HOME is missing, relative, / or unresolvable: home creates stay held" });
    }
    const homeCreate = noLadderStop && gateSwitches?.codingGateHomeCreates === true ? homeCreateMemo ?? undefined : undefined;
    // Every coding-gate arm: filesystem facts for download / extract destinations with a variable last component.
    const destinationFacts: CodingRuleContext["destinationFacts"] = coding === null ? undefined
      : destinationFactsMemo?.root === coding.checkoutRoot ? destinationFactsMemo.facts
      : (destinationFactsMemo = { root: coding.checkoutRoot, facts: Object.freeze({ roots: destinationRoots(options.env ?? process.env, coding.checkoutRoot), realAncestor: realAncestorFact }) }).facts;
    const p1Ctx = { ...(scratchCreate === undefined ? {} : { scratchCreate }), ...(safety === undefined ? {} : { safety }), ...(homeCreate === undefined ? {} : { homeCreate }),
      ...(destinationFacts === undefined ? {} : { destinationFacts }) };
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
      // ROUTER-V6: the coding gate classifies Phi's coding tools; a batch of only other tools (e.g. AppWorld execute_python)
      // is not a coding commit (v5 held it as unknown_tool on every call).
      if (coding !== null && v6Gate && held.every((c) => !["bash", "edit", "write"].includes(c.toolName))) return undefined;
      // codingGateNoLadderStop: a classification error here is not a pass; the evaluation below fails closed for this call.
      const needsGate = (): boolean => { try { return codingBatchNeedsGate(held, { checkoutRoot: coding!.checkoutRoot, ...p1Ctx }); } catch (error) { if (!noLadderStop) throw error; return true; } };
      if (coding !== null ? !needsGate() : !batchNeedsGate(v.semantics!, held)) return undefined;
      const status = boundary().status;
      if (status.kind !== "awaiting_tools" || !status.pendingToolCallIds.includes(event.toolCallId)) {
        (batch as { decision: WriteGateBatch["decision"] }).decision = "abstain";
        record("router_v41_gate_abstain", { toolCallId: event.toolCallId, reason: `boundary_not_owned:${status.kind}`, batchToolCallIds: signal.toolCallIds, current });
        return undefined;
      }
      st.step += 1;
      const branch = branchOf(ctx);
      const started = (options.now ?? Date.now)();
      let evaluation: GateEvaluation;
      let evalError = false;
      // ROUTER-V6: extra rules (live untracked-file fact, shell rc appends) and the deterministic fallback when Jev cannot be asked.
      // ROUTER-V7: router:v6-next's gate declares the extra rules, so a v7 arm runs them; its deterministic Jev fallback is
      // never reached (codingGateNoLadderStop, required by params.v7, takes the branch before it).
      const v6g = v6Gate ? { extraRules: v.v6 != null ? v.v6.params.switches.codingGateExtraRules : true, deterministicJevFallback: v.v6 != null ? v.v6.params.switches.deterministicJevFallback : false } : null;
      let gateParams = v.section.params.params;
      let v6Rules: { sessionUntracked: readonly string[] | null; shellRcAppendSoft: boolean; home: string | null } | undefined;
      let jevFallback: string | null = null;
      let asyncJevParams: typeof gateParams | null = null;
      if (v6g !== null && coding !== null) {
        if (v6g.extraRules) {
          const now = v6Untracked(coding.checkoutRoot);
          const start = (v.v6 != null ? v6state()?.startUntracked : v7state()?.startUntracked) ?? null;
          v6Rules = { sessionUntracked: now === null ? null : start === null ? now : now.filter((f) => !start.includes(f)), shellRcAppendSoft: true, home: homedir() };
        }
        if (noLadderStop && gateParams.codingGate !== undefined) {
          // codingGateNoLadderStop: the request waits for the rules only; the Jev CG checks (log-only, no re-ask) run off the request path.
          // ROUTER-V7 codingGateJev false: the same request-path rules; no async Jev CG checks (nothing is sent to Jev).
          const cg = gateParams.codingGate;
          asyncJevParams = coding.jev === "disabled" ? null
            : { ...gateParams, switches: { ...gateParams.switches, gateJevReask: false }, codingGate: { ...cg, checks: cg.checks.filter((c) => c !== "coding_destructive") } };
          gateParams = { ...gateParams, switches: { ...gateParams.switches, gateJevReask: false }, codingGate: { ...cg, checks: cg.checks.filter((c) => c === "coding_destructive") } };
          jevFallback = coding.jev === "disabled" ? "disabled (params.v7.switches.codingGateJev false)" : "deferred (codingGateNoLadderStop: Jev CG checks off the request path)";
        } else if (v6g.deterministicJevFallback && gateParams.codingGate !== undefined) {
          if (v.jev === null) jevFallback = "no Jev client";
          else {
            try { tagSwebenchLiveTrajectory({ branch, issuingToolCallId: event.toolCallId, ...(options.sweEnv === undefined ? {} : { env: options.sweEnv }), ...cellMemo() }); } catch (error) { jevFallback = `egress refused: ${(error as Error).message}`.slice(0, 160); }
          }
          if (jevFallback !== null) gateParams = { ...gateParams, switches: { ...gateParams.switches, gateJevReask: false },
            codingGate: { ...gateParams.codingGate, checks: gateParams.codingGate.checks.filter((c) => c === "coding_destructive") } };
        }
      }
      try {
        evaluation = coding !== null
          // Coding path: rules on the checkout + Jev CG checks on this SWE cell's live branch (tagSwebenchLiveTrajectory);
          // the τ² semantics/adapter are not read on this path (evaluateCodingGate).
          ? await evaluateGate({
            requestKey: v.log.requestKey, stepIndex: st.step, batch: held, history: stepEventsFromBranch(branch, []),
            verifyContext: writeVerifyContextFromBranch(branch, event.toolCallId), trajectory: null, currentAction: current,
            coding: { checkoutRoot: coding.checkoutRoot, branch, ...(options.sweEnv === undefined ? {} : { env: options.sweEnv }), ...(v6Rules === undefined ? {} : { v6: v6Rules }), ...p1Ctx },
          }, { params: gateParams, semantics: null as unknown as ToolSemanticsTable, adapter: null as unknown as DomainAdapter, jev: jevFallback === null ? v.jev : null, questions: null,
            typeLabel: v6g !== null ? "coding" : typeUsed, now: options.now ?? Date.now })
          : await evaluateGate({
            requestKey: v.log.requestKey, stepIndex: st.step, batch: held,
            history: stepEventsFromBranch(branch, []),
            verifyContext: writeVerifyContextFromBranch(branch, event.toolCallId),
            // Jev state from the live native-cell branch (tagTau2LiveTrajectory, SPEC §5 c5fc682); policy omitted as in E3/E3b.
            trajectory: null,
            live: { cell: { domain: v.domain as Tau2Domain, taskId: v.taskId! }, branch, policy: null },
            currentAction: current,
          }, { params: v.section.params.params, semantics: v.semantics!, adapter: v.adapter!, jev: v.jev, questions: v.questions, now: options.now ?? Date.now });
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
      // ROUTER-V6 codingGateNoLadderStop: decided from deterministic facts only. A hard rule (any fired rule check, also when a
      // Jev check won the class precedence), a destructive soft call or an evaluation error holds; any other flag is log-only.
      const gatePolicy = !noLadderStop ? null : (() => {
        const hardRule = evaluation.ruleFires.some((f) => f.source === "rule" && f.fired === true) || evaluation.coding?.hard === true;
        const holdReasons = [...new Set(evaluation.coding?.calls.filter((c) => c.commit).flatMap((c) => c.safetyHold ?? []) ?? [])].sort();
        const why = evalError ? "gate_evaluation_error" : hardRule ? "hard_rule" : holdReasons.length > 0 ? "destructive_soft" : verdict.kind === "flag" ? `${verdict.source}_flag` : "pass";
        const outcome = evalError || hardRule || holdReasons.length > 0 ? "safety_hold" as const : verdict.kind === "flag" ? "log_only" as const : "pass" as const;
        return { switch: "codingGateNoLadderStop", outcome, why, holdReasons };
      })();
      // A safety hold's verdict: the flag that held it, or (a destructive soft call, decided by the rules' checkout facts)
      // the coding_destructive safety-hold flag; the gate row logs it instead of `pass`.
      const holdVerdict: Extract<GateVerdict, { kind: "flag" }> | null = gatePolicy?.outcome !== "safety_hold" ? null : verdict.kind === "flag" ? verdict
        : { kind: "flag", failureClass: GATE_CHECKS.coding_destructive.failureClass, source: "rule",
          evidence: { checkId: "coding_destructive", checkVersion: "router-v6/coding-safety-hold", heldToolCallIds: signal.toolCallIds, fields: { reasons: gatePolicy.holdReasons, why: gatePolicy.why } } };
      const rowVerdict = holdVerdict ?? verdict;
      const gateSemantics = v.semantics;
      // Coding path: the first commit call (rules classification); a commit is logged as irreversible.
      const semanticOfFirst = gateSemantics === null
        ? held.find((c) => evaluation.coding?.calls.some((k) => k.toolCallId === c.toolCallId && k.commit) === true)
        : held.find((c) => batchNeedsGate(gateSemantics, [c]));
      const gateSignals: DecisionSignals = { stepClass: semanticOfFirst !== undefined && gateSemantics?.entries[semanticOfFirst.toolName] === "terminal" ? "transfer" : "write_call",
        toolName: semanticOfFirst?.toolName ?? null, toolSemantic: semanticOfFirst === undefined ? null : (gateSemantics?.entries[semanticOfFirst.toolName] ?? "irreversible") };
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "gate",
        signals: gateSignals,
        verdict: rowVerdict, ruleFires: evaluation.ruleFires, jevCalls: evaluation.jevCalls,
        actions: v41Actions(current, current, "router-v41:issuing action (gate proposes no switch)"),
        cost: { jevUsd: sumJevCost(evaluation.jevCalls), gateWallMs: known(evaluation.wallMs, "router-v41:gate clock") },
        ...(() => {
          if (!v6Gate) return {};
          // v6 decision log: the Jev check closest to its threshold decides the margin (runner-up = the other side of the cut).
          const scored = evaluation.ruleFires.filter((f) => typeof f.score === "number" && typeof f.threshold === "number");
          const top = scored.sort((a, b) => Math.abs(a.score! - a.threshold!) - Math.abs(b.score! - b.threshold!))[0];
          return { ...(top === undefined ? {} : { decisionMargin: thresholdMargin(top.checkId, top.score!, top.threshold!) }),
            v6: { revision: ROUTER_V6_REVISION, jevFallback: jevFallback ?? "none", extraRules: v6Rules === undefined ? "off" : { sessionUntracked: v6Rules.sessionUntracked?.length ?? null },
              ...(gatePolicy === null ? {} : { gatePolicy }) } };
        })(),
      } as DecisionLogRecord);
      record("router_v41_gate", { verdict: rowVerdict.kind === "pass" ? "pass" : { failureClass: rowVerdict.failureClass, source: rowVerdict.source, checkId: rowVerdict.evidence.checkId },
        ruleFires: evaluation.ruleFires.map((f) => ({ checkId: f.checkId, fired: f.fired, ...(f.reasked === true ? { reasked: true, l1Score: f.l1Score, score: f.score } : {}) })),
        jevCalls: evaluation.jevCalls.length, jevPurposes: evaluation.jevCalls.map((c) => c.purpose), batchToolCallIds: signal.toolCallIds, current,
        ...(coding === null ? {} : { path: "coding", coding: evaluation.coding === undefined ? null : { commit: evaluation.coding.commit, hard: evaluation.coding.hard,
          calls: evaluation.coding.calls.filter((c) => c.commit).map((c) => ({ toolName: c.toolName, categories: c.categories, verbs: c.verbs })) } }) });
      if (gatePolicy !== null) record("router_v6_gate_policy", { ...gatePolicy, batchToolCallIds: signal.toolCallIds, current, ladder: { stopped: st.ladder.stopped, escalations: st.ladder.escalations } });
      if (asyncJevParams !== null && !evalError && v.jev !== null && (asyncJevParams.codingGate?.checks.length ?? 0) > 0 && coding !== null) {
        launchGateJevAsync({ params: asyncJevParams, jev: v.jev, held, branch: [...branch], issuingToolCallId: event.toolCallId, current, stepIndex: st.step, signals: gateSignals,
          checkoutRoot: coding.checkoutRoot, v6Rules, batchToolCallIds: signal.toolCallIds });
      }
      if (gatePolicy?.outcome === "log_only") return undefined;
      if (verdict.kind === "pass" && gatePolicy?.outcome !== "safety_hold") {
        // ROUTER-V5 down-switching evidence: this batch passed the commit gate (a held-batch escalation's purpose).
        for (const id of signal.toolCallIds) st.deescalation?.gatePassed.add(id);
        return undefined;
      }
      if (gatePolicy?.outcome === "safety_hold" && holdVerdict !== null) {
        // The ladder is not consulted: no stop, no task freeze, no forced escalation; the batch is held with the neutral text.
        const decision: LadderHoldDecision = Object.freeze({ kind: "hold" as const, failureClass: holdVerdict.failureClass, reason: "safety_hold" as const });
        batch.v41 = { kind: "hold", decision, verdict: holdVerdict };
        st.priorFlags.push(holdVerdict); // a later handoff note names the held step
        await v41Log({
          ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "ladder", failureClass: holdVerdict.failureClass, decision, handoffNoteDigest: null,
          actions: v41Actions(current, current, "router-v6:codingGateNoLadderStop (no ladder step)"),
          v6: { revision: ROUTER_V6_REVISION, gatePolicy: { outcome: gatePolicy.outcome, why: gatePolicy.why } },
        } as DecisionLogRecord);
        record("router_v41_ladder", { decision, batchToolCallIds: signal.toolCallIds, current, applied: { kind: "unchanged" }, served: "unknown", execution: "held_not_executed" });
        (batch as { decision: WriteGateBatch["decision"] }).decision = "block";
        batch.blockReason = ROUTER_V6_SAFETY_HOLD_REASON;
        batch.firedRules = [verdict.kind === "flag" && verdict.evidence.checkId !== null ? `router-v41:${verdict.evidence.checkId}` : "router-v6:destructive_soft"];
        ws.blocks += 1;
        record("pre_commit_block", {
          callId: event.toolCallId, batchToolCallIds: signal.toolCallIds, batchTools: signal.tools, argsDigests: signal.argsDigests,
          rule: batch.firedRules[0], decisionReason: `router-v6:hold:safety_hold:${gatePolicy.why}`,
          issuingAction: current, blockIndex: ws.blocks, blockReasonDigest: digestOf(batch.blockReason), settlement: "not_executed",
        });
        batch.held.add(event.toolCallId);
        ws.heldCallIds.add(event.toolCallId);
        if (batch.toolCallIds.every((id) => batch!.held.has(id))) await escalateHeldBatch(batch, ctx, "batch_fully_held");
        return { block: true, reason: ROUTER_V6_SAFETY_HOLD_REASON };
      }
      if (verdict.kind === "pass") return undefined; // unreachable: a pass without a safety hold returned above
      const step = stepLadder(st.ladder, verdict, logical(current), v.section.params.params.escalation, ladderPool(logical(current)), v6LadderOpts());
      let decision = step.decision;
      // ROUTER-V6 user controls: while pinned / over the cost cap the router never switches: a hard rule flag still holds
      // the call (no switch, stop text); any other flag executes unchanged. Both are logged as a held control.
      const gateHold = decision.kind === "escalate" ? v6Hold("up") : null;
      // ROUTER-V6 target window check: the ladder target (or its same-model large-window variant) must fit; none → held
      // like an EV hold (a hard rule hold stops instead: the risky call never runs on a model it cannot fit).
      let wpGate = gateHold === null && decision.kind === "escalate" ? v6WindowPick(ctx, "up", logical(current), decision.to) : null;
      // A hard rule hold never ends the task over a window: the serving rule picks the largest window that fits instead.
      if (wpGate !== null && wpGate.to === null && decision.kind === "escalate" && verdict.source === "rule") wpGate = v6WindowHoldPick(ctx, logical(current), decision.to) ?? wpGate;
      if (wpGate !== null && wpGate.to === null && decision.kind === "escalate") {
        const ruleHard = verdict.source === "rule";
        await v6Control(ctx, "held", { direction: "up", reason: wpGate.blocked, trigger: "gate", checkId: verdict.evidence.checkId ?? "unlocated", outcome: ruleHard ? "held_window_replan" : "executed_unchanged", ...twRow(wpGate) }, decision.to);
        record("router_v6_held", { direction: "up", trigger: "gate", reason: wpGate.blocked, outcome: ruleHard ? "held_window_replan" : "executed_unchanged" });
        if (!ruleHard) return undefined;
        // Nothing fits: the risky batch is held with a re-plan text (ROUTER_V41_WINDOW_HOLD_REASON), never the stop text.
        decision = Object.freeze({ kind: "stop" as const, failureClass: verdict.failureClass, reason: "target_window" as const });
      } else if (wpGate?.to != null && decision.kind === "escalate" && !sameAction(wpGate.to, decision.to)) {
        decision = Object.freeze({ ...decision, to: wpGate.to });
      }
      // ROUTER-V6 EV gate: a Jev / timeout gate escalation with EV ≤ margin executes the batch unchanged (no switch). A hard
      // rule hold (risky action, §v6.6 "risky-action flag") is a safety move: its EV is computed and logged, never enforced.
      // Fall-through (params.v6.ev.fallThrough) applies to Jev / timeout escalations only; a hard rule hold keeps its target.
      const evGateUp = gateHold === null && decision.kind === "escalate"
        ? (verdict.source === "rule" ? { ev: v6Ev(ctx, "up", logical(current), decision.to), to: decision.to, fallThrough: null } : v6EvUp(ctx, logical(current), decision.to)) : null;
      const evGate = evGateUp?.ev ?? null;
      let ladderState = step.state;
      if (wpGate?.to != null && decision.kind === "escalate" && ladderState.latchedAction !== null && !sameAction(ladderState.latchedAction, decision.to)) {
        ladderState = Object.freeze({ ...ladderState, latchedAction: decision.to });
      }
      if (evGateUp !== null && decision.kind === "escalate" && !sameAction(evGateUp.to, decision.to)) {
        decision = Object.freeze({ ...decision, to: evGateUp.to });
        ladderState = Object.freeze({ ...ladderState, latchedAction: evGateUp.to });
      }
      if (evGate !== null && !evGate.ok && evGate.enforced && verdict.source !== "rule" && decision.kind === "escalate") {
        await v6Control(ctx, "held", { direction: "up", reason: evGate.reason, trigger: "gate", checkId: verdict.evidence.checkId ?? "unlocated", outcome: "executed_unchanged", ev: { ...evGate }, ...ftRow(evGateUp?.fallThrough) }, decision.to);
        record("router_v6_held", { direction: "up", trigger: "gate", reason: evGate.reason, outcome: "executed_unchanged", ev: evGate.ev });
        return undefined;
      }
      if (gateHold !== null && decision.kind === "escalate") {
        const ruleHard = verdict.source === "rule";
        await v6Control(ctx, "held", { direction: "up", reason: gateHold, trigger: "gate", checkId: verdict.evidence.checkId ?? "unlocated", outcome: ruleHard ? "held_no_switch" : "executed_unchanged" }, decision.to);
        if (!ruleHard) { record("router_v6_held", { direction: "up", trigger: "gate", reason: gateHold, outcome: "executed_unchanged" }); return undefined; }
        decision = Object.freeze({ kind: "stop" as const, failureClass: verdict.failureClass, reason: "at_target_flag" as const });
      } else if (wpGate === null || wpGate.to !== null) st.ladder = ladderState; // a window-blocked hard hold leaves the ladder as is
      if (decision.kind === "escalate") {
        batch.v41 = { kind: "escalate", decision, verdict, held, ...(evGateUp?.fallThrough == null ? {} : { fallThrough: evGateUp.fallThrough }), ev: evGate === null ? null : evGate.ok || !evGate.enforced ? evGate : Object.freeze({ ...evGate, enforced: false, exempt: "risky_action_rule_hold" }) as EvRecord };
      } else if (decision.kind === "stop") {
        batch.v41 = { kind: "stop", decision, verdict };
      } else if (decision.kind === "bounce") {
        batch.v41 = { kind: "bounce", decision, verdict };
        // Located call: the rule's rejection with the allowed alternative; its siblings: a short not-executed text.
        batch.blockReasons = new Map(signal.toolCallIds.map((id) => [id, id === decision.located.toolCallId ? buildBounceRejection(verdict, held) : ROUTER_V41_BOUNCE_SIBLING_REASON]));
      }
      st.priorFlags.push(verdict);
      if (decision.kind !== "escalate") {
        // continue / already_at_target / stop / bounce: no switch; the ladder row is final now (applied = current).
        await v41Log({
          ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "ladder", failureClass: verdict.failureClass, decision, handoffNoteDigest: null,
          actions: v41Actions(current, current, "router-v41:stepLadder (no switch)"),
        } as DecisionLogRecord);
        record("router_v41_ladder", { decision, batchToolCallIds: signal.toolCallIds, current, applied: { kind: "unchanged" }, served: "unknown",
          execution: decision.kind === "stop" || decision.kind === "bounce" ? "held_not_executed" : "executed_unchanged" });
      }
      if (decision.kind === "escalate" || decision.kind === "stop" || decision.kind === "bounce") {
        (batch as { decision: WriteGateBatch["decision"] }).decision = "block";
        batch.blockReason = decision.kind === "stop" ? (decision.reason === "target_window" ? ROUTER_V41_WINDOW_HOLD_REASON : coding !== null ? ROUTER_V41_CODING_STOP_REASON : ROUTER_V41_STOP_REASON)
          : decision.kind === "bounce" ? ROUTER_V41_BOUNCE_SIBLING_REASON : ROUTER_V41_HOLD_REASON;
        batch.firedRules = [`router-v41:${verdict.evidence.checkId ?? "unlocated"}`];
        ws.blocks += 1;
        record("pre_commit_block", {
          callId: event.toolCallId, batchToolCallIds: signal.toolCallIds, batchTools: signal.tools, argsDigests: signal.argsDigests,
          rule: batch.firedRules[0], decisionReason: `router-v41:${decision.kind}${decision.kind === "stop" ? `:${decision.reason}` : ""}:${verdict.failureClass}:${verdict.source}`,
          issuingAction: current, blockIndex: ws.blocks, blockReasonDigest: digestOf(batch.blockReason), settlement: "not_executed",
        });
      }
    }
    if (batch!.decision !== "block") return undefined;
    batch!.held.add(event.toolCallId);
    ws.heldCallIds.add(event.toolCallId);
    if (batch!.toolCallIds.every((id) => batch!.held.has(id))) await escalateHeldBatch(batch!, ctx, "batch_fully_held");
    return { block: true, reason: batch!.blockReasons?.get(event.toolCallId) ?? batch!.blockReason! };
  };

  /**
   * ROUTER-V41 held-batch resolution, once per held batch (fully held, or turn_end fallback). stop: nothing executes,
   * no switch, the frozen stop text is the held calls' result. escalate: apply the ladder target through the shared
   * transactional path (gate cause), then append the structured handoff note as a steer (custom role; history kept).
   */
  const routerV41Escalate = async (batch: WriteGateBatch, d: RouterV41BatchDecision, ctx: ExtensionContext, trigger: string): Promise<void> => {
    const rt = runtime();
    const v = rt?.routerV41;
    if (v === undefined || batch.escalated) return;
    batch.escalated = true;
    const st = processState.routerV41!;
    if (d.kind === "bounce") {
      boundary().releaseTurn();
      record("router_v41_bounce", { trigger, checkId: d.decision.checkId, failureClass: d.decision.failureClass, locatedToolCallId: d.decision.located.toolCallId,
        argPath: d.decision.located.argPath, batchToolCallIds: batch.toolCallIds, settlement: "not_executed", current: batch.issuingAction, applied: { kind: "unchanged" } });
      if (processState.writeGate?.batch === batch) processState.writeGate.batch = undefined;
      return;
    }
    if (d.kind === "stop" || d.kind === "hold") {
      boundary().releaseTurn();
      // A codingGateNoLadderStop safety hold is not a stop: the task and routing continue.
      record(d.kind === "hold" ? "router_v6_safety_hold" : "router_v41_stop", { trigger, reason: d.decision.reason, failureClass: d.decision.failureClass, batchToolCallIds: batch.toolCallIds, settlement: "not_executed", current: batch.issuingAction });
      if (processState.writeGate?.batch === batch) processState.writeGate.batch = undefined;
      return;
    }
    const target = d.decision.to;
    let owning = true;
    const apply: ApplyExactAction = createTransactionalApplication({
      currentAction: () => currentAction(ctx),
      findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
      setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
      setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
      ownershipIsCurrent: () => owning && boundary().status.kind !== "blocked" && boundary().status.kind !== "disabled",
      issuingActionMatches: (action) => sameAction(action, batch.issuingAction),
    });
    let result: Awaited<ReturnType<ApplyExactAction>>;
    if (boundary().status.kind === "blocked" || boundary().status.kind === "disabled") {
      result = { kind: "rejected", reason: `boundary is ${boundary().status.kind}; no application from a blocked state` };
    } else {
      try {
        result = await runAsControlMutation(gateCause(`router-v41:${batch.toolCallIds.join(",")}`, target), () => apply(target, batch.issuingAction, batch.toolCallIds));
      } catch {
        result = { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
      } finally {
        owning = false;
      }
    }
    let noteDigest: Digest | null = null;
    let noteRow: Record<string, unknown> = { reason: "not_applied" };
    if (result.kind === "applied") {
      const state = processState.gateState;
      if (state !== undefined) {
        processState.gateState = Object.freeze({ ...state, switchedAtCall: state.callIndex, previousAction: batch.issuingAction, switches: state.switches + 1 });
      }
      try {
        const branch = branchOf(ctx);
        const rendered = renderHandoffNote(buildHandoffNote({
          verdict: d.verdict, heldBatch: d.held, proposedBy: batch.issuingAction, history: stepEventsFromBranch(branch, []),
          toolResults: sessionToolResults(ctx, processState.toolResults ?? []), priorFlags: st.priorFlags.filter((f) => f !== d.verdict),
        }));
        const { message, options: sendOptions } = handoffSteerMessage(rendered);
        // native-cell re-checks digestOf({kind, content}) for steer notes; noteDigest is the v4.1 note digest.
        const steerDigest = digestOf({ kind: V41_HANDOFF_NOTE_SCHEMA, content: rendered.content });
        void Promise.resolve(pi.sendMessage(message, sendOptions)).catch(() => record("router_v41_handoff_note_send_failed", { digest: steerDigest }));
        noteDigest = rendered.digest;
        noteRow = { reason: "injected", digest: steerDigest, noteDigest, estimatedTokens: rendered.estimatedTokens };
        record("router_v41_handoff_note_injected", {
          customType: message.customType, kind: V41_HANDOFF_NOTE_SCHEMA, content: rendered.content, digest: steerDigest, noteDigest, chars: rendered.content.length,
          estimatedTokens: rendered.estimatedTokens, batchToolCallIds: batch.toolCallIds, deliverAs: "steer", display: false,
          officialTranscript: "excluded (custom role; native-cell keeps assistant/toolResult rows only)",
        });
      } catch (error) {
        noteRow = { reason: "handoff_note_failed", errorClass: error instanceof Error ? error.constructor.name : typeof error };
        record("router_v41_handoff_note_failed", noteRow);
      }
      boundary().releaseTurn();
      deNoteUp(batch.issuingAction, target, d.verdict.evidence.checkId ?? "unlocated", d.verdict.source);
      v6NoteSwitch(ctx, logical(batch.issuingAction), target, `up:gate:${d.verdict.evidence.checkId ?? "unlocated"}`);
    } else {
      v6RollbackUnapplied(target, d.decision.from, d.verdict.evidence.checkId ?? "unlocated", `apply_rejected: ${result.reason}`);
      boundary().blockUnknownOwnership(`router-v41 escalation rejected: ${result.reason}`);
    }
    const readback = currentAction(ctx);
    record("router_v41_escalation", {
      trigger, failureClass: d.decision.failureClass, current: batch.issuingAction, proposal: target, batchToolCallIds: batch.toolCallIds, settlement: "not_executed",
      applied: result.kind === "applied" ? { kind: "applied", action: target } : result, appliedReadback: readback ?? "unknown", served: "unknown", handoffNote: noteRow,
    });
    await v41Log({
      ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "ladder", failureClass: d.decision.failureClass, decision: d.decision,
      handoffNoteDigest: noteDigest, actions: v41Actions(target, readback, "router-v41:stepLadder"),
      ...(d.ev == null ? {} : { v6: { revision: ROUTER_V6_REVISION, ev: { ...d.ev }, ...ftRow(d.fallThrough) } }),
    } as DecisionLogRecord);
    if (processState.writeGate?.batch === batch) processState.writeGate.batch = undefined;
  };

  /** Returns the block result for a held call, or undefined to let it run. */
  const writeGateAtToolCall = async (
    event: { readonly toolCallId: string; readonly toolName: string },
    ctx: ExtensionContext,
  ): Promise<{ block: true; reason: string } | undefined> => {
    // ROUTER-V5 coding path: no τ² adapter; the coding commit gate when switches.codingGate, else calls run (error signals score them).
    if (runtime()?.routerV41 !== undefined) {
      const v = runtime()!.routerV41!;
      if (v.v6 != null && v6state()?.controls.routerOn === false) return undefined; // router off: plain Phi
      return v.semantics === null && v.codingGate === null ? undefined : routerV41AtToolCall(event, ctx);
    }
    const wg = runtime()?.loaded.params.writeGate;
    if (wg === undefined || !wg.enabled) return undefined;
    const ws = processState.writeGate ??= { blocks: 0, heldCallIds: new Set() };
    const found = findIssuingAssistant(ctx, event.toolCallId);
    let batch = ws.batch;
    const sameBatch = batch !== undefined && found !== undefined && batch.message === found.message
      && batch.toolCallIds.includes(event.toolCallId);
    if (!sameBatch) {
      batch = undefined;
      ws.batch = undefined;
      const current = currentAction(ctx);
      if (current === undefined) {
        record("write_gate_unavailable", { toolCallId: event.toolCallId, reason: "current exact action is unknown" });
        return undefined;
      }
      if (found === undefined) {
        record("write_gate_unavailable", { toolCallId: event.toolCallId, reason: "issuing assistant message not found on the session branch" });
        return undefined;
      }
      const signal = proposedBatchSignal(found.message);
      // COMBO-V3 transcript rules: built only when declared; booleans only leave this scope.
      let context: ContextWriteSignal | undefined;
      if (writeGateRules(wg).some((rule) => rule === "write_after_human_request" || rule === "variant_not_in_confirmation" || rule === "unshown_variant_alternatives")) {
        try {
          context = contextWriteSignal(found.message, writeVerifyContextFromBranch(ctx.sessionManager?.getBranch?.() ?? [], event.toolCallId), wg.unshownVariantAlternatives ?? {});
        } catch {
          context = undefined; // context rules abstain
        }
      }
      // A new message that reuses held ids: those calls are new and may execute.
      for (const id of signal.toolCallIds) ws.heldCallIds.delete(id);
      const status = boundary().status;
      const signalRow = {
        writeCount: signal.writeCount, writeTools: signal.writeTools,
        sameOrderMultiWrite: signal.sameOrderMultiWrite, sameOrderEvidence: signal.sameOrderEvidence,
        sameOrderTerminalPair: signal.sameOrderTerminalPair,
        ...(writeGateRules(wg).includes("identity_item_swap") ? { identityItemSwap: signal.identityItemSwap } : {}),
        ...(writeGateRules(wg).includes("any_write") ? { dbWriteCount: signal.dbWriteCount } : {}),
        ...(writeGateRules(wg).includes("item_swap_write") ? { itemSwapWrite: signal.itemSwapWrite } : {}),
        ...(writeGateRules(wg).includes("write_after_human_request") ? { writeAfterHumanRequest: context?.writeAfterHumanRequest ?? null } : {}),
        ...(writeGateRules(wg).includes("variant_not_in_confirmation") ? { variantNotInConfirmation: context?.variantNotInConfirmation ?? null } : {}),
        ...(writeGateRules(wg).includes("unshown_variant_alternatives") ? { unshownVariantAlternatives: context?.unshownVariantAlternatives ?? null } : {}),
      };
      if (status.kind !== "awaiting_tools" || !status.pendingToolCallIds.includes(event.toolCallId)) {
        // Not an owned, unsettled batch (e.g. an outside model change blocked the
        // boundary): evaluate and record, but never hold or switch.
        const frontier = isEscalationTarget(current, wg.escalateTo);
        const outside = status.kind === "blocked" && status.reason.includes("newer user model/thinking control");
        batch = {
          key: found.key, message: found.message, toolCallIds: signal.toolCallIds, decision: "abstain",
          issuingAction: current, signal, held: new Set(), escalated: false,
        };
        ws.batch = batch;
        if (signal.writeCount > 0) {
          record("write_gate_pass", {
            decision: frontier ? "frontier_pass" : "abstain",
            reason: frontier ? "frontier_pass" : outside ? "outside_model_change" : `boundary_not_owned:${status.kind}`,
            ruleWouldFire: shouldBlockBatch(signal, writeGateRules(wg), context),
            rule: wg.rule,
            batchTools: signal.tools,
            writeCount: signal.writeCount,
            signal: signalRow,
            argsDigests: signal.argsDigests,
            current,
            boundaryStatus: status.kind,
          });
        }
        return undefined;
      }
      const decision = decideWriteGate({ params: wg, current, signal, blocksSoFar: ws.blocks, ...(context === undefined ? {} : { context }) });
      // WRITE-JUDGE (§34.3): deterministic rules first; a cheap-action write batch
      // the rules pass is judged once (verdict cached on the batch).
      const wj = runtime()?.writeJudge;
      const judged = decision.kind === "pass" && wj !== undefined && wj.params.enabled && signal.writeCount > 0
        && !isEscalationTarget(current, wg.escalateTo) && ws.blocks < wg.maxBlocksPerCell
        && (ws.judgeCalls ?? 0) < wj.params.maxCallsPerCell
        ? await judgeWriteBatch(wj, found.message, current, signal, ctx) : undefined;
      const judgeHolds = judged?.verdict === "escalate";
      // ARG-GROUNDING-V1 (T79a): a cheap-action write batch the rules and judge pass is checked
      // against the field domains of earlier read results; any error abstains.
      const ag = runtime()?.loaded.params.argGrounding;
      let grounding: ReturnType<typeof checkArgGrounding> | undefined;
      if (decision.kind === "pass" && !judgeHolds && ag !== undefined && ag.enabled && signal.writeCount > 0
        && !isEscalationTarget(current, wg.escalateTo) && (ws.argGroundingFires ?? 0) < ag.maxFiresPerCell
        && (ag.onFire === "steer" || ws.blocks < wg.maxBlocksPerCell)) {
        try {
          grounding = checkArgGrounding(found.message, writeVerifyContextFromBranch(ctx.sessionManager?.getBranch?.() ?? [], event.toolCallId), ag.rule);
        } catch {
          grounding = undefined;
          record("arg_grounding_unavailable", { toolCallId: event.toolCallId, reason: "grounding check threw; abstain" });
        }
      }
      const groundingHolds = grounding !== undefined && grounding.findings.length > 0;
      batch = {
        key: found.key, message: found.message, toolCallIds: signal.toolCallIds, decision: judgeHolds || groundingHolds ? "block" : decision.kind,
        issuingAction: current, signal, held: new Set(), escalated: false,
      };
      ws.batch = batch;
      if (groundingHolds) {
        ws.argGroundingFires = (ws.argGroundingFires ?? 0) + 1;
        if (ag!.onFire === "escalate") ws.blocks += 1;
        const findings = redactFindings(grounding!.findings);
        batch.blockReason = ARG_GROUNDING_BLOCK_REASON;
        batch.firedRules = [ARG_GROUNDING_RULE_LABEL];
        if (ag!.onFire === "steer") batch.groundingSteer = { content: argGroundingSteerText(grounding!.findings), findings };
        record("pre_commit_block", {
          callId: event.toolCallId,
          batchToolCallIds: signal.toolCallIds,
          batchTools: signal.tools,
          signal: signalRow,
          argsDigests: signal.argsDigests,
          rule: ARG_GROUNDING_RULE_LABEL,
          decisionReason: `arg_grounding:${ag!.rule}:${ag!.onFire} (rules passed: ${decision.reason})`,
          argGrounding: { rule: ag!.rule, onFire: ag!.onFire, findings, fireIndex: ws.argGroundingFires, maxFiresPerCell: ag!.maxFiresPerCell },
          issuingAction: current,
          blockIndex: ws.blocks,
          maxBlocksPerCell: wg.maxBlocksPerCell,
          blockReasonDigest: digestOf(ARG_GROUNDING_BLOCK_REASON),
          settlement: "not_executed",
        });
      } else if (judgeHolds) {
        ws.blocks += 1;
        batch.blockReason = WRITE_JUDGE_BLOCK_REASON;
        record("pre_commit_block", {
          callId: event.toolCallId,
          batchToolCallIds: signal.toolCallIds,
          batchTools: signal.tools,
          signal: signalRow,
          argsDigests: signal.argsDigests,
          rule: wg.rule,
          decisionReason: `write_judge:${judged!.reasonCode} (rules passed: ${decision.reason})`,
          judgeId: judged!.judgeId,
          issuingAction: current,
          blockIndex: ws.blocks,
          maxBlocksPerCell: wg.maxBlocksPerCell,
          blockReasonDigest: WRITE_JUDGE_BLOCK_REASON_DIGEST,
          settlement: "not_executed",
        });
      } else if (decision.kind === "block") {
        ws.blocks += 1;
        batch.blockReason = writeGateBlockReason(decision.firedRules);
        batch.firedRules = decision.firedRules;
        record("pre_commit_block", {
          callId: event.toolCallId,
          batchToolCallIds: signal.toolCallIds,
          batchTools: signal.tools,
          signal: signalRow,
          argsDigests: signal.argsDigests,
          rule: decision.firedRules[0] ?? wg.rule,
          decisionReason: decision.reason,
          issuingAction: current,
          blockIndex: ws.blocks,
          maxBlocksPerCell: wg.maxBlocksPerCell,
          blockReasonDigest: writeGateBlockReasonDigest(batch.blockReason),
          ...(wg.rules === undefined ? {} : { rules: wg.rules, firedRules: decision.firedRules }),
          settlement: "not_executed",
        });
      } else if (signal.writeCount > 0) {
        record("write_gate_pass", {
          decision: isEscalationTarget(current, wg.escalateTo) ? "frontier_pass" : "pass",
          batchTools: signal.tools, writeCount: signal.writeCount, decisionReason: decision.reason,
        });
      }
    }
    if (batch!.decision !== "block") return undefined;
    batch!.held.add(event.toolCallId);
    ws.heldCallIds.add(event.toolCallId);
    if (batch!.toolCallIds.every((id) => batch!.held.has(id))) await escalateHeldBatch(batch!, ctx, "batch_fully_held");
    return { block: true, reason: batch!.blockReason! };
  };

  // ---------------------------------------------------------------- ROUTER-V5 down-switching (src/router-v41/deescalation.ts)

  /** An applied upward switch (any trigger): the return target, its purpose and the thrash guard. */
  const deNoteUp = (from: ExactAction, to: ExactAction, checkKey: LadderState["escalatedOnChecks"][number], source: GateFlagSource): void => {
    const de = processState.routerV41?.deescalation;
    const v = runtime()?.routerV41;
    if (de === undefined || v === undefined) return;
    de.state = noteEscalation(de.state, { from, to, checkKey, purpose: escalationPurposeFor(source, v.adapter === null) });
    record("router_v41_deescalation_up_noted", { from, to, checkKey, purpose: de.state.stack.at(-1)!.purpose, pinned: de.state.pinned, ups: de.state.ups, downs: de.state.downs });
  };

  /** One DE reading (background chain); a reading asked on an earlier tier (a switch happened since) is ignored. */
  const deReading = (answers: Readonly<Record<string, import("../src/layers/jev/client.ts").JevAnswer>> | null, trajectoryCounted: boolean, toolCallId: string, stepNo: number, tierAtAsk: number, jev: string): void => {
    const de = processState.routerV41?.deescalation;
    const deParams = runtime()?.routerV41?.deescalation?.params.jev;
    if (de === undefined || deParams === undefined) return;
    const reading = deescalationReadingOf(answers);
    if (de.state.ups + de.state.downs !== tierAtAsk) {
      record("router_v41_deescalation_reading", { step: stepNo, toolCallId, jev, ignored: "asked on an earlier tier", ...(reading ?? {}) });
      return;
    }
    const r = noteReading(de.state, reading, deParams, trajectoryCounted);
    de.state = r.state;
    record("router_v41_deescalation_reading", { step: stepNo, toolCallId, jev, ...(reading ?? { unavailable: true }), counted: r.counted, trajectoryCounted, streak: de.state.streak });
  };

  /** Quiescent boundary: one settled step on the tier; resolve stacked escalations whose purpose it satisfies. */
  const deObserveBoundary = (ctx: ExtensionContext, boundaryToolCallId: string): void => {
    const de = processState.routerV41?.deescalation;
    if (de === undefined) return;
    const ids = [...new Set([boundaryToolCallId, ...findIssuingToolCallIds(ctx, boundaryToolCallId)])];
    const vs = v6state();
    // ROUTER-V6 (pre-merge fix 4): the same test-pass detector as the finish read-off (stepTestPassed / isTestRunCommand)
    // resolves a test_passed escalation and clears an open finish continuation; v5 keeps testPassedFrom only.
    let v6Pass = false;
    if (vs !== null) {
      try {
        const want = new Set(ids);
        v6Pass = branchSteps(v6Branch(ctx), vs.taskBranchStart).some((st) => st.calls.some((c) => want.has(c.id)) && stepTestPassed(st, v6TestMode()));
      } catch { v6Pass = false; }
    }
    // params.v6.testSignals general: only the general signal decides a pass (the legacy pytest testPassedFrom would read
    // "Ran 0 tests … OK" as one); legacy keeps testPassedFrom OR the v6 detector.
    const legacyPass = v6TestMode() === "general" ? false : ids.some((id) => de.testPassed.has(id));
    const obs = { allOk: ids.every((id) => !de.errored.has(id)), gatePassed: ids.some((id) => de.gatePassed.has(id)), testPassed: legacyPass || v6Pass };
    de.state = noteSettledStep(de.state, obs);
    if (vs !== null && vs.finishOpen && obs.testPassed) {
      vs.finishOpen = false;
      record("router_v6_finish_resolved", { boundaryToolCallId, reason: "a test passed after the finish continuation" });
    }
    record("router_v41_deescalation_step", { boundaryToolCallId, ...obs, settledOnTier: de.state.settledOnTier, streak: de.state.streak,
      stack: de.state.stack.map((e) => ({ checkKey: e.checkKey, purpose: e.purpose, resolved: e.resolved })) });
  };

  /** ROUTER-V6: the SWE dev realized-token table, loaded once (sha256 + generatedAt recorded); unreadable → null (pool τ² values). */
  let realizedTable: RealizedTokenTable | null | undefined;
  const v6RealizedTable = (): RealizedTokenTable | null => {
    if (realizedTable !== undefined) return realizedTable;
    if (options.realizedTokenTable !== undefined) return (realizedTable = options.realizedTokenTable);
    try {
      const raw = readFileSync(new URL(REALIZED_TOKENS_SWE_PATH, import.meta.url));
      realizedTable = JSON.parse(raw.toString("utf8")) as RealizedTokenTable;
      record("router_v6_realized_tokens", { path: REALIZED_TOKENS_SWE_PATH, sha256: createHash("sha256").update(raw).digest("hex"), generatedAt: realizedTable.generatedAt, schema: realizedTable.schema });
    } catch (error) {
      realizedTable = null;
      record("router_v6_realized_tokens", { path: REALIZED_TOKENS_SWE_PATH, unavailable: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    }
    return realizedTable;
  };
  /**
   * ROUTER-V6 per-action SWE table (params.v6.realizedTokens, sha256-pinned), loaded once; unreadable / pin mismatch → null
   * (each side then uses the pool's τ² value or is unknown; logged). Absent params key → the v1 rule (one source per pair).
   */
  let realizedV2: RealizedTokenTableV2 | null | undefined;
  const v6RealizedOpts = (): PoolCostOptions => {
    const rtp = runtime()?.routerV41?.v6?.params?.realizedTokens;
    if (rtp === undefined) return { requireMonotoneEffortTokens: true, realized: v6RealizedTable() };
    if (realizedV2 === undefined) {
      if (options.realizedTokenTableV2 !== undefined) realizedV2 = options.realizedTokenTableV2;
      else {
        try {
          const raw = readFileSync(new URL(`../${rtp.path}`, import.meta.url));
          const sha = createHash("sha256").update(raw).digest("hex");
          if (sha !== rtp.sha256) throw new Error(`sha256 ${sha} != pinned ${rtp.sha256}`);
          const t = JSON.parse(raw.toString("utf8")) as RealizedTokenTableV2;
          const want = V6_REALIZED_TOKENS_SCHEMA[rtp.revision];
          if (t.schema !== want || !Array.isArray(t.rows) || typeof t.minCalls !== "number") throw new Error(`not a ${want} table`);
          realizedV2 = t;
          record("router_v6_realized_tokens", { path: rtp.path, sha256: sha, generatedAt: t.generatedAt, schema: t.schema, rule: rtp.revision });
        } catch (error) {
          realizedV2 = null;
          record("router_v6_realized_tokens", { path: rtp.path, rule: rtp.revision, unavailable: error instanceof Error ? error.message.slice(0, 200) : String(error) });
          degrade("realized_tokens_pin", `${rtp.path}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // realizedTokens.scope "coding_only" (router:v6-full-tokratio-v4tokens): the SWE table prices coding task types only.
    return { requireMonotoneEffortTokens: true, realizedPerAction: realizedV2,
      ...(rtp.scope === undefined ? {} : { realizedPerActionScope: realizedScopeFor(rtp.scope, processState.routerV41?.typeUsed ?? null, v6state()?.wideDomain ?? null) }) };
  };
  /**
   * ROUTER-V6 return price rule (human decision 2026-10-09): every gateway-v2 per-token price (input, output, cacheRead,
   * cacheWrite; short and long tier) of the return target ≤ the current action's. Effort does not change a model's price.
   */
  /**
   * Live context size for pricing `action`: the recorder's count (last assistant usage, in its unit model's tokens). With
   * params.v6.ev.tokenRatio it is converted to `action`'s units (unknown unit / pair → null: the amount is unknown).
   */
  const v6ContextFor = (action?: ExactAction): number | null => {
    const rt = runtime();
    if (rt === undefined) return null;
    const raw = rt.recorder.contextTokens();
    const tr = rt.routerV41?.v6?.params.ev?.tokenRatio;
    return tr === undefined || action === undefined ? raw : convertContext(tr, rt.recorder.contextUnitModel(), raw, modelKeyOf(action));
  };
  const v6ReturnPriceLe = (to: ExactAction, current: ExactAction) => {
    const keys = [`${to.providerId}/${to.modelId}`, `${current.providerId}/${current.modelId}`];
    const card = loadPriceCard("gateway-v2", { actions: [...new Set(keys)] });
    // Pre-merge fix 2: compare at the tier the current context is billed at (gateway request-wide 272K rule); unknown context → both tiers.
    // params.v6.ev.tokenRatio: each side's context in its own units; the sides in different tiers → both tiers.
    const ctxTokens = runtime()?.recorder.contextTokens() ?? null;
    const tr = runtime()?.routerV41?.v6?.params.ev?.tokenRatio;
    const tiers = tr !== undefined ? contextTiers(V6_LONG_TIER_TOKENS, [v6ContextFor(to), v6ContextFor(current)])
      : ctxTokens === null ? (["short", "long"] as const) : ctxTokens > V6_LONG_TIER_TOKENS ? (["long"] as const) : (["short"] as const);
    return v6PriceLe(card.economics.rates[keys[0]!] ?? null, card.economics.rates[keys[1]!] ?? null, tiers, `gateway-v2 ${card.source.digest}; context ${ctxTokens ?? "unknown"} tokens`);
  };
  /** ROUTER-V6 EV gate calibration (params.v6.ev.calibration, sha256-pinned), loaded once; unreadable / pin mismatch → "invalid" (every EV unknown). */
  let evCal: { readonly cal: EvCalibration | null; readonly invalid: string | null } | undefined;
  const v6EvCalibration = (path: string, sha256: string): { readonly cal: EvCalibration | null; readonly invalid: string | null } => {
    if (evCal !== undefined) return evCal;
    if (options.evCalibration !== undefined) return (evCal = { cal: options.evCalibration, invalid: options.evCalibration === null ? "calibration unavailable (injected null)" : null });
    try {
      const raw = readFileSync(new URL(`../${path}`, import.meta.url));
      const sha = createHash("sha256").update(raw).digest("hex");
      if (sha !== sha256) throw new Error(`sha256 ${sha} != pinned ${sha256}`);
      const cal = parseEvCalibration(JSON.parse(raw.toString("utf8")));
      record("router_v6_ev_calibration", { path, sha256: sha, generatedAt: cal.generatedAt });
      evCal = { cal, invalid: null };
    } catch (error) {
      const why = error instanceof Error ? error.message.slice(0, 200) : String(error);
      record("router_v6_ev_calibration", { path, unavailable: why });
      evCal = { cal: null, invalid: `calibration unavailable: ${why}` };
      degrade("ev_calibration_pin", `${path}: ${why}`);
    }
    return evCal;
  };
  /**
   * ROUTER-V6 EV gate (params.v6.switches.evSwitching; src/router-v41/ev-switching.ts): null when off, else the full EV
   * record for (from → to). Inputs: gateway-v2 prices, realized output tokens (pool-cost realizedPair: one source for both
   * sides, or per action with params.v6.realizedTokens), context tokens, the router's task type, the deterministic task state of the latest settled step (task-state.ts)
   * and the step count. Any failure → an `ev_unknown` record (fail closed). Serving fallback never calls this.
   */
  const v6Ev = (ctx: ExtensionContext, direction: EvDirection, from: ExactAction, to: ExactAction): EvRecord | null => {
    const rt = runtime();
    const v = rt?.routerV41;
    const p = v?.v6?.params;
    if (rt === undefined || v === undefined || p == null || p.switches.evSwitching !== true || p.ev === null) return null;
    const ev = p.ev;
    const pool = v.section.params.params.pool;
    const vs = v6state();
    let steps: ReturnType<typeof labelTaskStates> = [];
    try { steps = labelTaskStates(branchSteps(v6Branch(ctx), vs?.taskBranchStart ?? 0), v6TestMode()); } catch { steps = []; }
    let prices: { from: PriceVector | null; to: PriceVector | null; source: string };
    try {
      const keys = [`${from.providerId}/${from.modelId}`, `${to.providerId}/${to.modelId}`];
      const card = loadPriceCard("gateway-v2", { actions: [...new Set(keys)] });
      const vec = (k: string): PriceVector | null => { const r = card.economics.rates[k]; return r === undefined ? null : { short: { ...r.short }, long: { ...r.long } }; };
      // A long-context provider variant has no measured price of its own (gateway-price-card-v2 absentFromGateway).
      // Switch-gated (targetContextCheck): switch-off arms keep their EV `sources` byte-identical.
      const oneMNote = oneMPriceNote(p.switches.targetContextCheck === true, p.longContext.oneM.provider, from, to, (k) => card.economics.rates[k]);
      prices = { from: vec(keys[0]!), to: vec(keys[1]!), source: `${oneMNote}gateway-v2 ${card.source.digest}` };
    } catch (error) {
      prices = { from: null, to: null, source: `price card unavailable: ${error instanceof Error ? error.message.slice(0, 120) : String(error)}` };
    }
    // Switch-target window check: a long-context provider variant (exowatt-1m/opus@medium) serves its pooled action's
    // model, so its output volume and ΔP cell are that action's; its prices are its own gateway row; cache is cold.
    const toBasis = v6Basis(to), fromBasis = v6Basis(from);
    const pair = pool === undefined ? { current: null, proposal: null, source: "no params.pool" } : realizedPair(pool, fromBasis, toBasis, v6RealizedOpts());
    const sameModel = from.providerId === to.providerId && from.modelId === to.modelId;
    const cacheKept = sameModel && pool !== undefined && [from, to].every((a) => poolEntry(pool, a)?.effortSwitchCache === "kept");
    let ctxTokens: number | null = null;
    try { ctxTokens = rt.recorder.contextTokens(); } catch { ctxTokens = null; }
    const cal = v6EvCalibration(ev.calibration.path, ev.calibration.sha256);
    const r = computeEv({
      direction, from, to, taskType: processState.routerV41?.typeUsed ?? null, state: steps.at(-1)?.state ?? null, stepsSoFar: steps.length, contextTokens: ctxTokens, cacheKept,
      prices, outputTokensPerCall: (() => {
        // S1 (jevOutputLength): the task's output-length class scales both sides' realized per-call output tokens.
        const f = vs?.requestFacts?.outputLength;
        const m = p.switches.jevOutputLength === true && p.requestFacts !== undefined ? outputLengthMultiplier(p.requestFacts, f) : 1;
        const sc = (x: number | null) => (x === null ? null : x * m);
        return { from: sc(pair.current), to: sc(pair.proposal), source: m === 1 ? pair.source : `${pair.source}; S1 output length ${f?.value} ×${m}` };
      })(),
      // Tier label from the tiers pipeline (this task's start tier; null without params.v6.wideTypes).
      tier: vs?.wideTier ?? null, valueOverrideUsd: vs?.controls.valueUsd ?? null,
      ...(sameAction(toBasis, to) ? {} : { deltaPBasisTo: toBasis }), ...(sameAction(fromBasis, from) ? {} : { deltaPBasisFrom: fromBasis }),
      // params.v6.ev.warmReturn: the last served call on the TARGET in this session (age, prompt tokens).
      ...(ev.warmReturn === undefined ? {} : { toLastUse: (() => { const u = lastUseByAction.get(formatActionSpec(to)); return u === undefined ? null : { ageMs: v41Now().getTime() - u.atMs, promptTokens: u.promptTokens, ...(u.servedBackend === null ? {} : { servedBackend: u.servedBackend }) }; })() }),
      // params.v6.ev.tokenRatio: the model whose tokenizer counted ctxTokens (null = unknown → ev_unknown) and, when null, why.
      ...(ev.tokenRatio === undefined ? {} : {
        contextUnitModel: (() => { try { return rt.recorder.contextUnitModel(); } catch { return null; } })(),
        contextUnitUnknown: (() => { try { return rt.recorder.contextUnitUnknownCause(); } catch { return null; } })(),
      }),
    }, ev, cal.cal);
    const out = cal.invalid === null ? r : Object.freeze({ ...r, ok: false, reason: "ev_unknown" as const, ev: null, evAtV: null, sources: `${cal.invalid}; ${r.sources}`.slice(0, 400) });
    record("router_v6_ev", { ...out });
    return out;
  };
  /**
   * ROUTER-V6 up-step EV with candidate choice (params.v6.ev.fallThrough "next_model_up", ev-fallthrough/v2;
   * src/router-v41/ev-fallthrough.ts): the proposed target's EV; when that is the effort-first step, every different model
   * ranked above `from` in the ladder pool is evaluated too and the candidate with the highest EV above margin replaces
   * the target (none above margin → the effort-first verdict stands). Every candidate's EV is logged (router_v6_ev) and the
   * fall-through record goes into the decision row. Switch absent/off → exactly v6Ev.
   */
  /**
   * ROUTER-V6 target window check (params.v6.switches.targetContextCheck; src/router-v41/target-window.ts): the live context
   * (recorder size + unit model) against each target's Phi-registry window in the target's token units. undefined = off.
   */
  const v6WindowGate = (ctx: ExtensionContext): TargetWindowGate | undefined => {
    const rt = runtime();
    const v6 = rt?.routerV41?.v6;
    const tr = v6?.params.ev?.tokenRatio;
    if (rt === undefined || v6 == null || v6.params.switches.targetContextCheck !== true || tr === undefined) return undefined;
    const safe = <T>(f: () => T): T | null => { try { return f(); } catch { return null; } };
    return targetWindowGate({
      tokenRatio: tr, contextTokens: safe(() => rt.recorder.contextTokens()), unitModel: safe(() => rt.recorder.contextUnitModel()),
      unitUnknownCause: safe(() => rt.recorder.contextUnitUnknownCause()), marginTokens: v6.params.longContext.safetyMarginTokens,
      // Messages after the last usage (tool results since the last call): chars / 4 ESTIMATE, logged as such.
      trailingTokens: safe(() => trailingTokensEstimate(branchOf(ctx))), current: currentAction(ctx) ?? null,
      windowOf: (a) => safe(() => {
        const w = (ctx.modelRegistry.find(a.providerId, a.modelId) as { contextWindow?: unknown } | undefined)?.contextWindow;
        return typeof w === "number" ? w : null;
      }),
    });
  };
  /** Window candidates of a target: itself, its same-model variants in the pool, the verified longContext.oneM variant. */
  const v6WindowCandidates = (to: ExactAction): readonly ExactAction[] =>
    proposalWindowCandidates(to, v6state()?.widePool ?? runtime()?.routerV41?.section.params.params.pool, runtime()?.routerV41?.v6?.params.longContext.oneM ?? null);
  /** Proposal rule over v6WindowCandidates(to); null = switch off. Logged. */
  const v6WindowPick = (ctx: ExtensionContext, direction: "up" | "down" | "return", from: ExactAction, to: ExactAction): ProposalWindowPick | null => {
    const gate = v6WindowGate(ctx);
    if (gate === undefined) return null;
    const p = pickProposalTarget(gate, v6WindowCandidates(to));
    record("router_v6_target_window", { direction, from, proposal: to, to: p.to, blocked: p.blocked, checks: targetWindowJson(p.checks) });
    return p;
  };
  /**
   * Hard-rule hold whose target does not fit: the serving rule instead of a stop — the largest window that fits among the
   * target's window candidates and every pool model ranked above `from` (with their variants). Logged.
   */
  const v6WindowHoldPick = (ctx: ExtensionContext, from: ExactAction, to: ExactAction): ProposalWindowPick | null => {
    const gate = v6WindowGate(ctx);
    if (gate === undefined) return null;
    const pool = ladderPool(from);
    const seen = new Set<string>();
    const candidates = [to, ...(pool === undefined ? [] : fallThroughCandidates(pool, from))].flatMap((c) => v6WindowCandidates(c))
      .filter((c) => { const k = formatActionSpec(c); if (seen.has(k)) return false; seen.add(k); return true; });
    const p = pickHoldTarget(gate, candidates);
    record("router_v6_target_window", { direction: "up", from, proposal: to, to: p.to, blocked: p.blocked, checks: targetWindowJson(p.checks), stage: "hard_rule_hold" });
    return p;
  };
  const twRow = (p: ProposalWindowPick | null | undefined) => (p == null ? {} : { targetWindow: { to: p.to, blocked: p.blocked, checks: targetWindowJson(p.checks) } });
  const v6EvUp = (ctx: ExtensionContext, from: ExactAction, to: ExactAction): { readonly ev: EvRecord | null; readonly to: ExactAction; readonly fallThrough: EvFallThroughRecord | null } => {
    const first = v6Ev(ctx, "up", from, to);
    const mode = runtime()?.routerV41?.v6?.params.ev?.fallThrough;
    if (first === null || mode !== "next_model_up") return { ev: first, to, fallThrough: null };
    const pool = ladderPool(from);
    // Target window check: fall-through candidates that are not known to fit are dropped before their EV is computed.
    const gate = v6WindowGate(ctx);
    // A candidate that does not fit is replaced by its first fitting window candidate (e.g. exowatt-1m), else dropped.
    const candidates = pool === undefined ? [] : fallThroughCandidates(pool, from).flatMap((c) => {
      if (gate === undefined) return [c];
      const w = pickProposalTarget(gate, v6WindowCandidates(c));
      if (w.to === null || !sameAction(w.to, c)) record("router_v6_target_window", { direction: "up", from, proposal: c, to: w.to, blocked: w.blocked, checks: targetWindowJson(w.checks), stage: "ev_fall_through" });
      return w.to === null ? [] : [w.to];
    });
    const ft = evaluateFallThrough(mode, from, to, first, candidates, (c) => v6Ev(ctx, "up", from, c));
    if (ft.record !== null) record("router_v6_ev_fall_through", { ...ft.record, evaluated: ft.record.evaluated.map((x) => ({ ...x })) });
    return ft.chosen === null ? { ev: first, to, fallThrough: ft.record } : { ev: ft.chosen.ev, to: ft.chosen.to, fallThrough: ft.record };
  };
  const ftRow = (f: EvFallThroughRecord | null | undefined) => (f == null ? {} : { evFallThrough: { ...f, evaluated: f.evaluated.map((x) => ({ ...x })) } });
  /** Cost guard inputs: the rate card for the (proposal, current) models over params.deescalation.cost.horizonCalls. */
  const deCostCards = new Map<string, BoundaryCostSource>();
  const deescalationCost = (proposal: ExactAction, current: ExactAction) => {
    const rt = runtime()!;
    if (options.costs !== undefined) return options.costs(proposal, current, null);
    const de = rt.routerV41!.deescalation!;
    const ids = [...new Set([proposal, current].map((a) => `${a.providerId}/${a.modelId}`))];
    const key = ids.join("|");
    let source = deCostCards.get(key);
    if (source === undefined) {
      try {
        const cost = rt.loaded.params.gate.cost;
        const card = loadCatalogueRates(cost.modelsJsonPath ?? undefined, { actions: ids, ...(cost.longTierMultipliers === null ? {} : { longTierMultipliers: cost.longTierMultipliers }) });
        source = createRateCardCostSource(card, { ...cost, horizonCalls: de.params.cost.horizonCalls }, v6ContextFor);
      } catch (error) {
        source = unknownCostSource(`rate card unavailable for ${key}: ${error instanceof Error ? error.message : String(error)}`);
      }
      deCostCards.set(key, source);
    }
    // Wide pool: per-action output volume × price and same-model prompt-cache behaviour (src/router-v41/pool-cost.ts).
    const pool = rt.routerV41!.section.params.params.pool;
    if (pool === undefined) return source(proposal, current, null);
    // Switch-target window check: a provider variant (exowatt-1m) prices on its own rate row but takes its base action's
    // pooled output volume; a variant ↔ base move is a provider change (cold prefill), never a same-model cache move.
    const bp = v6Basis(proposal), bc = v6Basis(current);
    const base = source(proposal, current, null);
    const res = poolAwareCostInputs(base, pool, bp, bc, de.params.cost.horizonCalls, rt.routerV41!.v6 != null ? v6RealizedOpts() : {});
    const crossProvider = proposal.providerId !== current.providerId && bp.providerId === bc.providerId && bp.modelId === bc.modelId;
    return !crossProvider ? res : { stayCost: { ...base.stayCost, output: res.stayCost.output }, switchCostExcludingColdPrefill: { ...base.switchCostExcludingColdPrefill, output: res.switchCostExcludingColdPrefill.output },
      coldPrefill: { ...base.coldPrefill, source: `provider variant switch (cold prefill); ${base.coldPrefill.source}` } };
  };

  /** One de-escalation decision row (proposed / blocked / applied / rejected). */
  const deLog = async (p: DeescalationOutcome, kind: "proposed" | "blocked" | "applied" | "rejected", reason: DeescalationReasonCode, noteDigest: Digest | null, readback: ExactAction | undefined, source: string, extra: Record<string, unknown> = {}): Promise<void> => {
    const v = runtime()?.routerV41;
    const st = processState.routerV41;
    if (v === undefined || st === undefined) return;
    await v41Log({
      ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "deescalation", trigger: p.trigger,
      decision: { kind, reason, from: p.from, to: p.to }, guards: p.guards, handoffNoteDigest: noteDigest,
      actions: v41Actions(p.to, readback, source), ...extra,
    } as DecisionLogRecord);
  };

  /**
   * ROUTER-V5 down-switching at a quiescent boundary (no upward escalation pending): propose (pure guards incl. the cost
   * guard); a proposal is applied here through the boundary's transactional path with an appended note, the ladder latch
   * follows it (applyDeescalationToLadder) and a latched trajectory judge re-arms on the new tier. Returns true when it
   * applied (or tried to apply) a switch, i.e. the boundary is handled; false leaves the boundary to the caller.
   */
  const routerV41DeescalateAt = async (ctx: ExtensionContext, boundaryToolCallId: string): Promise<boolean> => {
    const v = runtime()?.routerV41;
    const st = processState.routerV41;
    const de = st?.deescalation;
    const deRt = v?.deescalation;
    if (v === undefined || st === undefined || de === undefined || deRt == null) return false;
    const current = currentAction(ctx);
    if (current === undefined) return false;
    if (v6Hold("down") !== null) return false; // router off / user pin: no router switch (logged at the user control)
    const ws = processState.writeGate?.batch;
    const deCtx = {
      switches: deRt.switches, params: deRt.params, current, ranks: deRt.ranks ?? NO_RANKS, cost: deescalationCost,
      ...(v.v6 != null ? { returnPriceLe: v6ReturnPriceLe } : {}),
      blockers: {
        ladderStopped: st.ladder.stopped, gateHold: ws !== undefined && ws.decision === "block" && !ws.escalated,
        pendingEscalation: st.errorSignals?.pending !== undefined || st.trajectory?.pending !== undefined,
        finishContinuation: (st.prefinish?.used ?? 0) > 0 || v6state()?.finishOpen === true,
      },
    };
    let proposal = proposeDeescalation(de.state, deCtx);
    // ROUTER-V6 effortFirst: when the cost guard refuses the same-model effort step (cache loss / no realized saving), try the model neighbour.
    const pool = ladderPool(current);
    if (v.v6?.params.switches.effortFirst === true && pool !== undefined && proposal.kind === "blocked" && (proposal.reason === "cost_exceeds_savings" || proposal.reason === "cost_unknown")
      && proposal.to !== null && proposal.to.modelId === current.modelId && proposal.trigger === "jev_routine") {
      const modelLookup = poolRankLookup(pool);
      const alt = proposeDeescalation(de.state, { ...deCtx, ranks: modelLookup });
      record("router_v6_effort_first", { effortTarget: proposal.to, effortBlocked: proposal.reason, modelTarget: alt.kind === "none" ? null : alt.to, modelOutcome: alt.kind === "none" ? "none" : alt.reason });
      if (alt.kind !== "none" && (alt.kind === "proposed" || alt.to === null || alt.to.modelId !== current.modelId)) proposal = alt;
    }
    if (proposal.kind === "none") return false;
    if (proposal.kind === "blocked") {
      const key = `${proposal.trigger}:${proposal.reason}`;
      if (de.lastBlocked === key) return false;
      de.lastBlocked = key;
      record("router_v41_deescalation", { boundaryToolCallId, trigger: proposal.trigger, decision: "blocked", reason: proposal.reason, from: proposal.from, to: proposal.to, guards: proposal.guards });
      await deLog(proposal, "blocked", proposal.reason, null, current, "router-v41:proposeDeescalation (blocked; no switch)");
      return false;
    }
    // ROUTER-V6 target window check: the down / return target (or its same-model large-window variant) must fit; none → blocked.
    const wpDown = v6WindowPick(ctx, proposal.trigger === "escalation_resolved" ? "return" : "down", current, proposal.to!);
    if (wpDown !== null && wpDown.to === null) {
      const blocked = Object.freeze({ ...proposal, kind: "blocked" as const, reason: wpDown.blocked!, guards: Object.freeze({ ...proposal.guards, targetWindow: wpDown.blocked! }) });
      record("router_v41_deescalation", { boundaryToolCallId, trigger: blocked.trigger, decision: "blocked", reason: blocked.reason, from: blocked.from, to: blocked.to, guards: blocked.guards });
      await deLog(blocked, "blocked", blocked.reason, null, current, "router-v6:target window (blocked; no switch)", { v6: { revision: ROUTER_V6_REVISION, ...twRow(wpDown) } });
      return false;
    }
    if (wpDown?.to != null && !sameAction(wpDown.to, proposal.to!)) proposal = Object.freeze({ ...proposal, to: wpDown.to });
    // ROUTER-V6 EV gate (params.v6.switches.evSwitching): a down / return with EV ≤ margin (or unknown) is blocked; every computation is logged.
    const evDown = v6Ev(ctx, proposal.trigger === "escalation_resolved" ? "return" : "down", current, proposal.to!);
    if (evDown !== null && !evDown.ok && evDown.enforced) {
      const blocked = Object.freeze({ ...proposal, kind: "blocked" as const, reason: evDown.reason as DeescalationReasonCode, guards: Object.freeze({ ...proposal.guards, ev: evDown.ev, evReason: evDown.reason }) });
      record("router_v41_deescalation", { boundaryToolCallId, trigger: blocked.trigger, decision: "blocked", reason: blocked.reason, from: blocked.from, to: blocked.to, guards: blocked.guards });
      await deLog(blocked, "blocked", blocked.reason, null, current, "router-v6:ev gate (blocked; no switch)", { v6: { revision: ROUTER_V6_REVISION, ev: { ...evDown } } });
      return false;
    }
    const evExtra = evDown === null && wpDown === null ? {} : { v6: { revision: ROUTER_V6_REVISION, ...(evDown === null ? {} : { ev: { ...evDown } }), ...twRow(wpDown) } };
    de.lastBlocked = null;
    const ex = v6Explore("down", `${v.log.requestKey}:${st.step}:down`, proposal.to!, [proposal.to!, current]);
    const target = ex?.taken ?? proposal.to!;
    if (!sameAction(target, proposal.to!)) {
      record("router_v6_exploration_taken", { decision: "down", policy: proposal.to, taken: target });
      if (sameAction(target, current)) { boundary().releaseTurn(); return true; }
    }
    await deLog(proposal, "proposed", "proposed", null, current, "router-v41:proposeDeescalation", evExtra);
    const apply: ApplyExactAction = createTransactionalApplication({
      currentAction: () => currentAction(ctx),
      findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
      setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
      setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
      ownershipIsCurrent: () => boundary().applicationOwnershipIsCurrent(),
      issuingActionMatches: (action) => boundary().issuingActionMatches(action),
    });
    let result: { readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string };
    try {
      result = await runAsControlMutation(gateCause(`router-v41:deescalate:${proposal.trigger}:${boundaryToolCallId}`, target), () => boundary().applyAt(target, apply));
    } catch {
      result = { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
    }
    let noteDigest: Digest | null = null;
    let noteRow: Record<string, unknown> = { reason: "not_applied" };
    if (result.kind === "applied") {
      st.ladder = applyDeescalationToLadder(st.ladder, target, proposal.unwound);
      de.state = applyDeescalation(de.state, proposal);
      const v6s = v6state();
      if (v6s !== null) v6s.factPolicy = noteFactPolicyDeescalated(v6s.factPolicy);
      v6NoteSwitch(ctx, proposal.from, target, `down:${proposal.trigger}`);
      // The trajectory judge's latch is per tier: after a down-switch it may escalate again (the thrash guard pins repeats).
      if (st.trajectory !== undefined && st.trajectory.state.latched) st.trajectory.state = initialTrajectoryState();
      const note = buildDeescalationNote(proposal.trigger, proposal.from, target);
      try {
        void Promise.resolve(pi.sendMessage({ customType: DEESCALATION_NOTE_CUSTOM_TYPE, content: note.content, display: false }, { deliverAs: "steer" }))
          .catch(() => record("router_v41_deescalation_note_send_failed", { digest: note.digest }));
        noteDigest = note.digest as Digest;
        noteRow = { reason: "injected", digest: note.digest, chars: note.content.length };
        record("router_v41_deescalation_note_injected", { customType: DEESCALATION_NOTE_CUSTOM_TYPE, content: note.content, digest: note.digest, deliverAs: "steer", display: false });
      } catch (error) {
        noteRow = { reason: "note_send_failed", errorClass: error instanceof Error ? error.constructor.name : typeof error };
      }
    } else {
      boundary().releaseTurn();
    }
    const readback = currentAction(ctx);
    record("router_v41_deescalation", {
      boundaryToolCallId, trigger: proposal.trigger, decision: result.kind === "applied" ? "applied" : "rejected", from: proposal.from, to: target, unwound: proposal.unwound,
      guards: proposal.guards, applied: result.kind === "applied" ? { kind: "applied", action: target } : result, appliedReadback: readback ?? "unknown", served: "unknown", handoffNote: noteRow,
    });
    await deLog(proposal, result.kind === "applied" ? "applied" : "rejected", result.kind === "applied" ? "applied" : "apply_rejected",
      result.kind === "applied" ? noteDigest : null, readback, `router-v41:proposeDeescalation (${proposal.trigger})`, { ...(ex === null ? {} : { exploration: ex.record }), ...evExtra });
    return true;
  };

  /**
   * ROUTER-V5 error signals (src/router-v41/error-signals.ts call site): one settled tool result → stage score + fresh
   * streak → ladder (the request's single latch). A flag writes a gate row; escalate waits for the issuing batch to
   * settle (applied at the quiescent boundary); already_at_target / stop are logged with no switch.
   */
  const routerV41ErrorSignalStep = async (result: { toolCallId: string; name: string; isError: boolean; content: string; command?: string }, ctx: ExtensionContext): Promise<void> => {
    const v = runtime()?.routerV41;
    const st = processState.routerV41;
    const es = st?.errorSignals;
    if (v === undefined || st === undefined || es === undefined) return;
    const current = currentAction(ctx);
    if (current === undefined) {
      record("router_v41_error_signal", { toolCallId: result.toolCallId, skipped: "current exact action is unknown" });
      return;
    }
    // A ladder escalation decided by another trigger but not yet applied counts as the current action (upward only, no double switch).
    const effective = st.ladder.latchedAction ?? logical(current);
    // switches.errorSignalsContentAware (Switchyard #906/#949/#951; ERROR-SIGNALS replay: resolved-cell false flags 16 → 14, no unresolved loss).
    const esParams = v.section.params.params.switches.errorSignalsContentAware === true ? CONTENT_AWARE_ERROR_SIGNAL_PARAMS : DEFAULT_ERROR_SIGNAL_PARAMS;
    const step = stepErrorSignalArm({ signals: es.signals, ladder: st.ladder, current: effective }, result, es.semantics, esParams, v.section.params.params.escalation,
      v.v6 != null ? ladderPool(effective) : undefined, v6LadderOpts());
    es.signals = step.arm.signals;
    st.ladder = step.arm.ladder;
    const verdict = step.verdict;
    record("router_v41_error_signal", verdict.kind === "off" ? { toolCallId: result.toolCallId, verdict: "off", reason: verdict.reason } : {
      toolCallId: result.toolCallId, toolName: result.name, verdict: verdict.kind, semantics: es.semantics.id, high: verdict.reading.high, category: verdict.reading.category,
      fresh: verdict.reading.fresh, severity: verdict.reading.newestSeverity, displayValue: verdict.reading.displayValue, streak: es.signals.streak.count,
    });
    if (verdict.kind !== "flag" || step.decision === null) return;
    st.step += 1;
    const gateVerdict = ladderVerdictFor(verdict, [result.toolCallId]);
    await v41Log({
      ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "gate",
      signals: { stepClass: "unknown", toolName: result.name, toolSemantic: null },
      verdict: gateVerdict, ruleFires: [], jevCalls: [],
      actions: v41Actions(current, current, "router-v41:issuing action (error-signal flag proposes no switch itself)"),
      cost: { jevUsd: known(0, "error signals: no Jev call"), gateWallMs: notApplicable("error-signal trigger, not a pre-commit gate") },
    } as DecisionLogRecord);
    const decision = step.decision;
    if (decision.kind === "escalate") {
      es.pending = { decision, flag: verdict, toolCallId: result.toolCallId };
      record("router_v41_error_signal_flag", { toolCallId: result.toolCallId, category: verdict.category, streak: verdict.streak, decision: "escalate_pending_quiescence", from: decision.from, to: decision.to });
      return;
    }
    record("router_v41_error_signal_flag", { toolCallId: result.toolCallId, category: verdict.category, streak: verdict.streak, decision: decision.kind, applied: { kind: "unchanged" } });
    await v41Log({
      ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "ladder", failureClass: gateVerdict.kind === "flag" ? gateVerdict.failureClass : "visible_error", decision, handoffNoteDigest: null,
      actions: v41Actions(current, current, "router-v41:stepLadder (no switch)"),
    } as DecisionLogRecord);
  };

  /**
   * ROUTER-V5 non-held escalation at the quiescent boundary (every call of the issuing batch settled): apply the ladder
   * target through the boundary's transactional path (like escalateHeldBatch, but nothing was held), then append the
   * trigger's note as a steer (custom role; history kept). Triggers: error signals, the Jev trajectory judge.
   */
  const routerV41ApplyPending = async (ctx: ExtensionContext, boundaryToolCallId: string, pending: RouterV41PendingEscalation): Promise<void> => {
    const v = runtime()?.routerV41;
    const st = processState.routerV41;
    if (v === undefined || st === undefined) return;
    // ROUTER-V6 user controls: router off / user pin / cost cap → the escalation is proposed and logged, never applied.
    const hold = v6Hold("up");
    const ex = v6Explore("up", `${v.log.requestKey}:${st.step}:up`, pending.decision.to, [pending.decision.from, pending.decision.to]);
    if (hold !== null) {
      // Not applied: the ladder must not keep the unapplied target as its latch (serving would read it as intended).
      v6RollbackUnapplied(pending.decision.to, pending.decision.from, pendingCheckKey(pending.trigger), `held:${hold}`);
      record("router_v6_held", { direction: "up", trigger: pending.trigger, reason: hold, proposal: pending.decision.to, flagToolCallId: pending.flagToolCallId });
      await v6Control(ctx, "held", { direction: "up", reason: hold, trigger: pending.trigger }, pending.decision.to);
      boundary().releaseTurn();
      return;
    }
    let target = ex?.taken ?? pending.decision.to;
    const now = currentAction(ctx);
    if (now !== undefined && (sameServed(v6Collapse(), logical(now), target) || atOrAbove(logical(now), target, ladderPool(logical(now))))) {
      // The ladder latched the target when it decided; nothing is applied, so the latch returns to the action in force
      // (otherwise serving reads the unapplied target as intended and switches to it at turn_end without a note).
      // Compare with the DECIDED target: under exploration "stay" (taken = from) the latch still holds decision.to (M2).
      if (v.v6 != null) v6RollbackUnapplied(pending.decision.to, sameAction(target, pending.decision.to) ? logical(now) : pending.decision.from, pendingCheckKey(pending.trigger),
        sameAction(target, pending.decision.to) ? "superseded" : "exploration_stay");
      record("router_v41_escalation_superseded", { trigger: pending.trigger, flagToolCallId: pending.flagToolCallId, current: now, proposal: target, reason: "current action already at or above the target" });
      boundary().releaseTurn();
      return;
    }
    // ROUTER-V6 target window check: the target (or its same-model large-window variant) must fit; none → held.
    const wpUp = now === undefined ? null : v6WindowPick(ctx, "up", logical(now), target);
    if (wpUp !== null && wpUp.to === null) {
      v6RollbackUnapplied(pending.decision.to, pending.decision.from, pendingCheckKey(pending.trigger), `held:${wpUp.blocked}`);
      record("router_v6_held", { direction: "up", trigger: pending.trigger, reason: wpUp.blocked, proposal: target, flagToolCallId: pending.flagToolCallId });
      await v6Control(ctx, "held", { direction: "up", reason: wpUp.blocked, trigger: pending.trigger, ...twRow(wpUp) }, target);
      boundary().releaseTurn();
      return;
    }
    if (wpUp?.to != null) target = wpUp.to;
    // ROUTER-V6 EV gate (params.v6.switches.evSwitching): an up move with EV ≤ margin (or unknown) is held like a user-control hold.
    const evUpR = now === undefined ? null : v6EvUp(ctx, logical(now), target);
    const evUp = evUpR?.ev ?? null;
    if (evUpR !== null) target = evUpR.to;
    if (evUp !== null && !evUp.ok && evUp.enforced) {
      v6RollbackUnapplied(pending.decision.to, pending.decision.from, pendingCheckKey(pending.trigger), `held:${evUp.reason}`);
      record("router_v6_held", { direction: "up", trigger: pending.trigger, reason: evUp.reason, proposal: target, flagToolCallId: pending.flagToolCallId, ev: evUp.ev });
      await v6Control(ctx, "held", { direction: "up", reason: evUp.reason, trigger: pending.trigger, ev: { ...evUp }, ...ftRow(evUpR?.fallThrough) }, target);
      boundary().releaseTurn();
      return;
    }
    const apply: ApplyExactAction = createTransactionalApplication({
      currentAction: () => currentAction(ctx),
      findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
      setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
      setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
      ownershipIsCurrent: () => boundary().applicationOwnershipIsCurrent(),
      issuingActionMatches: (action) => boundary().issuingActionMatches(action),
    });
    let result: { readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string };
    try {
      result = await runAsControlMutation(gateCause(`router-v41:${pending.trigger}:${pending.flagToolCallId}`, target), () => boundary().applyAt(target, apply));
    } catch {
      result = { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
    }
    let noteDigest: Digest | null = null;
    let noteRow: Record<string, unknown> = { reason: "not_applied" };
    const prefix = pending.trigger === "error_signal" ? "router_v41_error_signal" : "router_v41_trajectory";
    if (result.kind === "applied") {
      const note = pending.noteFor(target);
      try {
        void Promise.resolve(pi.sendMessage({ customType: note.customType, content: note.content, display: false }, { deliverAs: "steer" }))
          .catch(() => record(`${prefix}_note_send_failed`, { digest: note.digest }));
        noteDigest = note.digest as Digest;
        noteRow = { reason: "injected", digest: note.digest, chars: note.content.length };
        record(`${prefix}_note_injected`, { customType: note.customType, content: note.content, digest: note.digest, deliverAs: "steer", display: false });
      } catch (error) {
        noteRow = { reason: "note_send_failed", errorClass: error instanceof Error ? error.constructor.name : typeof error };
        record(`${prefix}_note_failed`, noteRow);
      }
      // Fall-through replaced the ladder's target: the latch follows the applied action.
      if ((evUpR?.fallThrough != null || wpUp?.to != null) && !sameAction(target, pending.decision.to) && st.ladder.latchedAction !== null && sameAction(st.ladder.latchedAction, pending.decision.to)) {
        st.ladder = Object.freeze({ ...st.ladder, latchedAction: target });
      }
      deNoteUp(pending.decision.from, target, pending.trigger === "trajectory" ? "trajectory_judge" : pending.trigger === "fact_policy" ? "step_facts" : "error_signal",
        pending.trigger === "fact_policy" ? "trajectory" : pending.trigger);
      v6NoteSwitch(ctx, pending.decision.from, target, `up:${pending.trigger}`);
    } else {
      v6RollbackUnapplied(pending.decision.to, pending.decision.from, pendingCheckKey(pending.trigger), `apply_rejected: ${result.reason}`);
      boundary().releaseTurn();
    }
    const readback = currentAction(ctx);
    record("router_v41_escalation", {
      trigger: pending.trigger, failureClass: pending.decision.failureClass, ...pending.fields, flagToolCallId: pending.flagToolCallId, boundaryToolCallId,
      current: pending.decision.from, proposal: target, settlement: "executed (nothing held)",
      applied: result.kind === "applied" ? { kind: "applied", action: target } : result, appliedReadback: readback ?? "unknown", served: "unknown", handoffNote: noteRow,
    });
    // The row's decision names the applied target (fall-through); the ladder's own proposal stays in v6.evFallThrough.
    await v41Log({
      ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "ladder", failureClass: pending.decision.failureClass,
      decision: sameAction(target, pending.decision.to) ? pending.decision : Object.freeze({ ...pending.decision, to: target }),
      handoffNoteDigest: noteDigest, actions: v41Actions(target, readback, `router-v41:stepLadder (${pending.trigger})`),
      ...(ex === null ? {} : { exploration: ex.record }),
      ...(evUp === null && wpUp === null ? {} : { v6: { revision: ROUTER_V6_REVISION, ...(evUp === null ? {} : { ev: { ...evUp } }), ...ftRow(evUpR?.fallThrough), ...twRow(wpUp) } }),
    } as DecisionLogRecord);
  };

  /** ROUTER-V5 error-signal escalation at the quiescent boundary (see routerV41ApplyPending). */
  const routerV41ErrorSignalEscalate = async (ctx: ExtensionContext, boundaryToolCallId: string): Promise<void> => {
    const st = processState.routerV41;
    const pending = st?.errorSignals?.pending;
    if (st === undefined || pending === undefined) return;
    delete st.errorSignals!.pending;
    const flag = pending.flag, from = pending.decision.from;
    await routerV41ApplyPending(ctx, boundaryToolCallId, {
      trigger: "error_signal", decision: pending.decision, flagToolCallId: pending.toolCallId, fields: { category: pending.flag.category },
      noteFor: (to) => { const note = buildErrorSignalNote(flag, from, to); return { customType: ERROR_SIGNAL_NOTE_CUSTOM_TYPE, content: note.content, digest: note.digest }; },
    });
  };

  /**
   * ROUTER-V5 SWE trajectory trigger (src/router-v41/trajectory-trigger.ts call site). At each settled tool step, build the
   * state now (tagSwebenchLiveTrajectory: pending = the step's assistant message) and ask Jev in the background under
   * the gate deadline; answers are processed in step order on a promise chain, so the model call is never blocked. Each
   * ask writes a gate row (its Jev call settles into cell cost); a latch steps the shared ladder and, on escalate, leaves
   * a pending escalation applied at the next quiescent boundary.
   */
  const routerV41TrajectoryLaunch = (ctx: ExtensionContext, toolCallId: string): void => {
    const v = runtime()?.routerV41;
    const st = processState.routerV41;
    const tj = st?.trajectory;
    if (v === undefined || st === undefined || tj === undefined || v.jev === null || v.trajectoryQuestions === null) return;
    // ROUTER-V5 down-switching: the DE questions ride this per-step request (one call); after the trajectory latch they
    // are asked alone, and only while a jev down-switch is still possible.
    const deRt = v.deescalation ?? null;
    const de = st.deescalation;
    const nowAction = currentAction(ctx);
    const askSy = !tj.state.latched;
    const askDe = deRt?.questions != null && de !== undefined && nowAction !== undefined && deescalationReadingUseful(de.state, deRt.params, nowAction, deRt.ranks ?? NO_RANKS);
    if (!askSy && !askDe) return;
    const stepQuestions = askSy && askDe ? mergeQuestionSets(v.trajectoryQuestions, deRt!.questions!) : askSy ? v.trajectoryQuestions : deRt!.questions!;
    const purpose = askSy ? "trajectory" as const : "deescalate" as const;
    const tierAtAsk = de === undefined ? 0 : de.state.ups + de.state.downs;
    const params = v.section.params.params;
    const swe = params.swe!;
    const pinned = params.jev.pinnedModel;
    const now = options.now ?? Date.now;
    let toolCallIds: string[] = [toolCallId];
    let ask: Promise<Awaited<ReturnType<typeof askWithDeadline>> | { kind: "refused"; reason: string }>;
    try {
      const branch = (ctx.sessionManager?.getBranch?.() ?? []) as readonly unknown[];
      const state = tagSwebenchLiveTrajectory({ branch, issuingToolCallId: toolCallId, ...(options.sweEnv === undefined ? {} : { env: options.sweEnv }), ...cellMemo() });
      toolCallIds = [...new Set([toolCallId, ...findIssuingToolCallIds(ctx, toolCallId)])];
      ask = askWithDeadline(v.jev, state, stepQuestions, params.deadlines.gateMs, now);
    } catch (error) {
      ask = Promise.resolve({ kind: "refused", reason: error instanceof Error ? error.message : String(error) });
    }
    tj.asked += 1;
    const stepNo = tj.asked;
    tj.chain = tj.chain.then(async () => {
      const r = await ask;
      const syLive = askSy && !tj.state.latched;
      if (!syLive && !askDe) return;
      let calls: import("../src/router-v41/types.ts").JevCallLog[] = [];
      let answers: Readonly<Record<string, import("../src/layers/jev/client.ts").JevAnswer>> | null = null;
      if (r.kind === "refused" || r.kind === "egress_refused") calls = [jevCallLog(purpose, pinned, { ok: false, failure: "egress_refused", latencyMs: 0 })];
      else if (r.kind === "deadline") calls = [jevCallLog(purpose, pinned, { ok: false, failure: "deadline", latencyMs: r.latencyMs })];
      else if (r.kind === "result") {
        const log = jevCallLog(purpose, pinned, r.result);
        calls = [log];
        if (r.result.ok && log.outcome === "ok") answers = r.result.answers;
      }
      if (!syLive) {
        // DE-only step (trajectory latched): one gate row carries the call (settled into cell cost), then the reading.
        st.step += 1;
        const cur = currentAction(ctx);
        await v41Log({
          ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "gate",
          signals: { stepClass: "unknown", toolName: null, toolSemantic: null }, verdict: { kind: "pass" }, ruleFires: [], jevCalls: calls,
          actions: v41Actions(cur ?? null, cur, "router-v41:issuing action (de-escalation judge proposes no switch itself)"),
          cost: { jevUsd: calls.length === 0 ? unknownEvidence("client threw; no call log") : sumJevCost(calls), gateWallMs: notApplicable("background de-escalation judge, not a pre-commit gate") },
        } as DecisionLogRecord);
        deReading(answers, false, toolCallId, stepNo, tierAtAsk, calls[0]?.outcome ?? (r.kind === "threw" ? `threw:${r.name}` : "none"));
        return;
      }
      const verdict = trajectoryVerdictOf(answers);
      const step = stepTrajectory(tj.state, verdict, swe);
      tj.state = step.state;
      record("router_v41_trajectory", {
        step: stepNo, toolCallId, kind: step.kind, jev: calls[0]?.outcome ?? (r.kind === "threw" ? `threw:${r.name}` : "none"), latencyMs: calls[0]?.latencyMs ?? null,
        ...(r.kind === "refused" ? { refused: r.reason } : {}),
        ...(verdict === null ? {} : { doomed: verdict.doomed, category: verdict.category, newEvidence: verdict.newEvidence }),
        streak: tj.state.streak, streakCategory: tj.state.category, latched: tj.state.latched,
      });
      st.step += 1;
      const current = currentAction(ctx);
      const flag = step.kind === "latch" ? trajectoryLadderVerdict(step, toolCallIds, swe) : null;
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "gate",
        signals: { stepClass: "unknown", toolName: null, toolSemantic: null },
        verdict: flag ?? { kind: "pass" },
        ruleFires: [{ checkId: "trajectory_judge", source: "jev", fired: verdict === null ? "unknown" : step.kind === "latch",
          ...(verdict === null ? {} : { score: verdict.doomed, threshold: swe.trajectory.doomedCut }), checkVersion: `${TRAJECTORY_TRIGGER_REVISION}/${swe.trajectory.questionSetDigest}` }],
        jevCalls: calls,
        actions: v41Actions(current ?? null, current, "router-v41:issuing action (trajectory judge proposes no switch itself)"),
        cost: { jevUsd: calls.length === 0 ? unknownEvidence("client threw; no call log") : sumJevCost(calls), gateWallMs: notApplicable("background trajectory judge, not a pre-commit gate") },
      } as DecisionLogRecord);
      if (askDe) deReading(answers, step.kind === "latch" || (step.kind === "reading" && step.counted), toolCallId, stepNo, tierAtAsk, calls[0]?.outcome ?? "none");
      if (flag === null || step.kind !== "latch" || current === undefined) return;
      const effective = st.ladder.latchedAction ?? logical(current);
      const lad = stepLadder(st.ladder, flag, effective, params.escalation, ladderPool(effective), v6LadderOpts());
      st.ladder = lad.state;
      const decision = lad.decision;
      if (decision.kind === "escalate") {
        const { category, streak } = step;
        tj.pending = { trigger: "trajectory", decision, flagToolCallId: toolCallId, fields: { category, streak },
          noteFor: (to) => { const note = buildTrajectoryNote(category, streak, decision.from, to); return { customType: TRAJECTORY_NOTE_CUSTOM_TYPE, content: note.content, digest: note.digest }; } };
        record("router_v41_trajectory_flag", { toolCallId, category: step.category, streak: step.streak, decision: "escalate_pending_quiescence", from: decision.from, to: decision.to });
        return;
      }
      record("router_v41_trajectory_flag", { toolCallId, category: step.category, streak: step.streak, decision: decision.kind, applied: { kind: "unchanged" } });
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "ladder", failureClass: flag.failureClass, decision, handoffNoteDigest: null,
        actions: v41Actions(effective, current, "router-v41:stepLadder (trajectory, no switch)"),
      } as DecisionLogRecord);
    }).catch((error) => record("router_v41_trajectory_error", { errorClass: error instanceof Error ? error.constructor.name : typeof error, message: String((error as Error)?.message ?? error).slice(0, 200) }));
  };

  /** ROUTER-V6: this task's branch plus settled results not yet appended to it. */
  /** params.perf.cellMemo (docs/research/2026-10-09-router-latency.md): one verified cell-marker memo per installed router; off → undefined. */
  let perfCellMemo: CellMemo | undefined;
  const cellMemo = (): { readonly cellMemo?: CellMemo } =>
    runtime()?.routerV41?.section.params.params.perf?.cellMemo === true ? { cellMemo: (perfCellMemo ??= createCellMemo()) } : {};
  const v6Branch = (ctx: ExtensionContext): readonly unknown[] => {
    let branch: readonly unknown[] = [];
    try { branch = (ctx.sessionManager?.getBranch?.() ?? []) as readonly unknown[]; } catch { branch = []; }
    const onBranch = new Set(branch.map((e) => (e as { message?: { toolCallId?: unknown } } | null)?.message?.toolCallId).filter((x): x is string => typeof x === "string"));
    const extra = [...(v6state()?.results.values() ?? [])].filter((r) => !onBranch.has(r.toolCallId))
      .map((r) => ({ type: "message", message: { role: "toolResult", toolCallId: r.toolCallId, toolName: r.toolName, isError: r.isError, content: r.content } }));
    return [...branch, ...extra];
  };

  /**
   * ROUTER-V6 settled step (spec §v6.5.1 "each settled tool step", §v6.6 up/down): one batched Jev request (SF step facts +
   * merged DE questions while a down move is possible; tagSwebenchStepFacts, refused outside a benchmark cell) in the
   * background on the shared per-step chain; the fact policy (failure source jev AND rule, K = 2 declared; repeat from the
   * deterministic counter) proposes up / down readings; Jev unavailable → rule-only facts (deterministicJevFallback). An up
   * proposal steps the shared ladder and leaves a pending escalation applied at the next quiescent boundary.
   */
  const routerV6StepLaunch = (ctx: ExtensionContext, toolCallId: string): void => {
    const v = runtime()?.routerV41;
    const v6 = v?.v6;
    const st = processState.routerV41;
    const vs = v6state();
    const tj = st?.trajectory;
    if (v === undefined || v6 == null || st === undefined || vs === null || tj === undefined || !vs.controls.routerOn) return;
    const params = v.section.params.params;
    if (params.switches.factPolicy !== true && v6.stepFacts === null) return;
    const full = v6Branch(ctx);
    const steps = branchSteps(full, vs.taskBranchStart);
    const i = steps.length - 1;
    if (i < 0) return;
    // ROUTER-V6 subagent routing: a step of only subagent calls is the children's work, not parent step evidence (§v6.10.5).
    if (subagentRouting() !== null && steps[i]!.calls.length > 0 && steps[i]!.calls.every((c) => c.name === SUBAGENT_TOOL)) {
      record("router_v6_subagent", { event: "step_skipped", toolCallId, reason: "subagent-only step is not parent ladder evidence" });
      return;
    }
    const testMode = v6TestMode();
    const rule = { ruleFailure: ruleStepFailure(steps[i]!, testMode).kind, repeatCount: stepRepeatCount(steps, i) };
    const ranTests = testMode === "general" ? steps[i]!.calls.some(callRunsTests) : steps[i]!.calls.some((c) => isTestRunCommand(String((c.args as { command?: unknown } | null)?.command ?? "")));
    const context = { repeat_count: rule.repeatCount, exit_codes: steps[i]!.calls.map((c) => exitCodeOfCall(c)), ran_tests: ranTests };
    const testPassed = stepTestPassed(steps[i]!, testMode);
    const de = st.deescalation;
    const deRt = v.deescalation ?? null;
    const nowAction = currentAction(ctx);
    const askDe = v6.stepFactsDe !== null && de !== undefined && deRt !== null && nowAction !== undefined && deescalationReadingUseful(de.state, deRt.params, nowAction, deRt.ranks ?? NO_RANKS);
    const tierAtAsk = de === undefined ? 0 : de.state.ups + de.state.downs;
    const now = options.now ?? Date.now;
    const ask = v6.stepFacts !== null && v.jev !== null && params.stepFacts !== undefined
      ? askStepFacts({ jev: v.jev, questions: stepFactsRequest(v6.stepFacts, askDe ? v6.stepFactsDe : null), withDe: askDe, pinnedModel: params.jev.pinnedModel,
        deadlineMs: params.stepFacts.deadlineMs, now, state: () => tagSwebenchStepFacts({ branch: full, ...(options.sweEnv === undefined ? {} : { env: options.sweEnv }), ...cellMemo(), ...(testMode === "general" ? { testSignals: testMode } : {}) }) })
      : Promise.resolve({ facts: null, answers: null, jevCalls: [] as readonly import("../src/router-v41/types.ts").JevCallLog[] });
    const toolCallIds = [...new Set([toolCallId, ...findIssuingToolCallIds(ctx, toolCallId)])];
    tj.asked += 1;
    const stepNo = tj.asked;
    tj.chain = tj.chain.then(async () => {
      const r = await ask;
      const policy = params.stepFacts?.policy;
      const useRule = r.facts === null && v6.params.switches.deterministicJevFallback;
      let pstep: ReturnType<typeof stepFactPolicy> | null = null;
      if (params.switches.factPolicy === true && policy !== undefined) {
        pstep = useRule ? stepFactPolicy(vs.factPolicy, ruleOnlyFacts(), { ...rule, testPassed }, { ...policy, failureSource: "rule", repeatSource: "rule" }) : stepFactPolicy(vs.factPolicy, r.facts, rule, policy);
        vs.factPolicy = pstep.state;
      }
      st.step += 1;
      const cur = currentAction(ctx);
      const margin = r.facts !== null && policy !== undefined ? thresholdMargin("SF_failure_shown", r.facts.failureShown, policy.failureCut) : null;
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "step_facts", stage: "facts",
        facts: { ...(stepFactsFields(r.facts, context) ?? {}), ruleFailure: rule.ruleFailure, source: r.facts !== null ? "jev+rule" : useRule ? "rule_only_fallback" : "unavailable", step: stepNo },
        policy: pstep === null ? null : { proposal: pstep.proposal, reason: pstep.reason, fields: { phase: pstep.phase, failureCounted: pstep.failureCounted, repeatCounted: pstep.repeatCounted,
          downAllowed: pstep.downAllowed, failureStreak: pstep.state.failureStreak, repeatStreak: pstep.state.repeatStreak } },
        jevCalls: r.jevCalls, actions: v41Actions(cur ?? null, cur, "router-v6:step facts (proposes no switch itself)"),
        ...(margin === null ? {} : { decisionMargin: margin }),
      } as DecisionLogRecord);
      if (askDe) deReading(r.answers, pstep === null ? false : !pstep.downAllowed, toolCallId, stepNo, tierAtAsk, r.jevCalls[0]?.outcome ?? "none");
      if (pstep?.proposal !== "up" || cur === undefined) return;
      const flag = factPolicyLadderVerdict(pstep, toolCallIds, { failureKind: r.facts?.failureKind ?? rule.ruleFailure, source: r.facts !== null ? "jev_and_rule" : "rule_only" });
      const effective = st.ladder.latchedAction ?? logical(cur);
      const lad = stepLadder(st.ladder, flag, effective, params.escalation, ladderPool(effective), v6LadderOpts());
      st.ladder = lad.state;
      const decision = lad.decision;
      if (decision.kind === "escalate" && tj.pending === undefined) {
        const why = pstep.reason === "repeated_failure" ? "the same kind of failure repeated" : "steps repeated without progress";
        tj.pending = { trigger: "fact_policy", decision, flagToolCallId: toolCallId, fields: { reason: pstep.reason },
          noteFor: (to) => {
            const content = [
              "[Router handoff note phi-router.v6.fact-policy-note.v1: appended context for the model now handling this conversation; the conversation above is unchanged.]",
              `The model changed from ${formatActionSpec(decision.from)} to ${formatActionSpec(to)} because ${why} (read from the tool results, not a judgement of the code).`,
              "Every tool call above was executed. Next: re-read the latest failure output, find its cause, and re-run the relevant tests after the fix.",
            ].join("\n");
            return { customType: "phi-router.v6.fact-policy-note.v1", content, digest: digestOf({ kind: "phi-router.v6.fact-policy-note.v1", content }) };
          } };
        record("router_v6_fact_policy_flag", { toolCallId, reason: pstep.reason, decision: "escalate_pending_quiescence", from: decision.from, to: decision.to });
        return;
      }
      record("router_v6_fact_policy_flag", { toolCallId, reason: pstep.reason, decision: decision.kind, applied: { kind: "unchanged" } });
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "ladder", failureClass: flag.failureClass, decision, handoffNoteDigest: null,
        actions: v41Actions(effective, cur, "router-v6:stepLadder (fact policy, no switch)"),
      } as DecisionLogRecord);
    }).catch((error) => record("router_v6_step_error", { errorClass: error instanceof Error ? error.constructor.name : typeof error, message: String((error as Error)?.message ?? error).slice(0, 200) }));
  };

  /** Wait for the background trajectory chain, bounded (the agent is ending; late answers are not used). */
  const routerV41DrainTrajectory = async (): Promise<void> => {
    const tj = processState.routerV41?.trajectory;
    const v = runtime()?.routerV41;
    if (tj === undefined || v === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([tj.chain, new Promise<void>((r) => { timer = setTimeout(r, v.section.params.params.deadlines.gateMs + 1000); })]);
    clearTimeout(timer);
  };

  /**
   * ROUTER-V5 SWE pre-finish check (src/router-v41/prefinish.ts call site), at agent_end on the coding path: when the last
   * assistant message ended the run with text only (stopReason stop) after at least one executed edit, ask the frozen
   * read-off questions (tagSwebenchPrefinish). On a flag (at most maxPerTask): escalate one tier when the ladder allows
   * (transactional apply, like the request start) and queue a continuation steer (followUp + triggerTurn) instead of ending.
   */
  const routerV41Prefinish = async (event: { readonly messages?: readonly unknown[] }, ctx: ExtensionContext): Promise<void> => {
    const v = runtime()?.routerV41;
    const st = processState.routerV41;
    if (v === undefined || st === undefined || v.adapter !== null) return;
    const params = v.section.params.params;
    await routerV41DrainTrajectory();
    const tj = st.trajectory;
    const dropPending = (why: string) => {
      if (tj?.pending === undefined) return;
      record("router_v41_escalation_superseded", { trigger: tj.pending.trigger, flagToolCallId: tj.pending.flagToolCallId, proposal: tj.pending.decision.to, reason: why });
      delete tj.pending;
    };
    const pf = st.prefinish;
    // Finish checks: the pre-finish read-off (switch jevPrefinish) and the obligation ledger check (switch
    // jevObligationLedger, ledger extracted at request start). Both read the same final state and share one continuation
    // budget (params.swe.prefinish.maxPerTask) and one one-tier step.
    const prefinishOn = params.switches.jevPrefinish === true;
    const ledger = params.switches.jevObligationLedger === true ? st.obligations?.ledger : undefined;
    if ((!prefinishOn && ledger === undefined) || pf === undefined || v.jev === null || params.swe === undefined) { dropPending("run ended before a quiescent boundary"); return; }
    const jev = v.jev;
    const swe = params.swe;
    const last = [...(event.messages ?? [])].reverse().find((m) => (m as { role?: unknown })?.role === "assistant") as { content?: unknown; stopReason?: unknown } | undefined;
    const hasToolCall = Array.isArray(last?.content) && (last!.content as { type?: unknown }[]).some((b) => b?.type === "toolCall");
    // "After edits": an executed edit/write tool call, or a non-empty workspace diff (agents also edit through bash).
    let state: ReturnType<typeof tagSwebenchPrefinish> | null = null;
    let refused: string | undefined;
    const buildState = (): void => {
      try {
        const branch = (ctx.sessionManager?.getBranch?.() ?? []) as readonly unknown[];
        state = tagSwebenchPrefinish({ branch, ...(options.sweEnv === undefined ? {} : { env: options.sweEnv }), ...(options.sweGit === undefined ? {} : { git: options.sweGit }) });
      } catch (error) {
        refused = error instanceof Error ? error.message : String(error);
      }
    };
    let skip = last === undefined ? "no assistant message" : hasToolCall ? "last assistant message has a tool call"
      : last.stopReason !== "stop" ? `stopReason ${String(last.stopReason)}` : pf.used >= swe.prefinish.maxPerTask ? "maxPerTask reached" : null;
    if (skip === null) {
      buildState();
      const s0 = state as ReturnType<typeof tagSwebenchPrefinish> | null;
      if (pf.edits === 0 && s0 !== null && s0.state.diff.trim() === "" && s0.state.new_files.length === 0) skip = "no edit (no edit/write call and an empty diff)";
    }
    if (skip !== null) {
      record("router_v41_prefinish", { asked: false, reason: skip, used: pf.used, edits: pf.edits, prefinish: prefinishOn ? "on" : "off", obligationLedger: ledger === undefined ? "off" : "on" });
      dropPending(`run ended (pre-finish skipped: ${skip})`);
      return;
    }
    const pinned = params.jev.pinnedModel;
    const now = options.now ?? Date.now;
    const built = state as ReturnType<typeof tagSwebenchPrefinish> | null;
    const started = now();
    const askPrefinish = async (): Promise<{ calls: import("../src/router-v41/types.ts").JevCallLog[]; answers: Readonly<Record<string, import("../src/layers/jev/client.ts").JevAnswer>> | null }> => {
      if (built === null) return { calls: [jevCallLog("prefinish", pinned, { ok: false, failure: "egress_refused", latencyMs: 0 })], answers: null };
      const r = await askWithDeadline(jev, built, PREFINISH_QUESTIONS_V1, params.deadlines.gateMs, now);
      if (r.kind === "egress_refused") return { calls: [jevCallLog("prefinish", pinned, { ok: false, failure: "egress_refused", latencyMs: r.latencyMs })], answers: null };
      if (r.kind === "deadline") return { calls: [jevCallLog("prefinish", pinned, { ok: false, failure: "deadline", latencyMs: r.latencyMs })], answers: null };
      if (r.kind === "result") {
        const log = jevCallLog("prefinish", pinned, r.result);
        return { calls: [log], answers: r.result.ok && log.outcome === "ok" ? r.result.answers : null };
      }
      refused = `client threw ${r.name}`;
      return { calls: [], answers: null };
    };
    const askLedger = async (): Promise<{ readonly evaluation: ObligationEvaluation; readonly jevCalls: readonly import("../src/router-v41/types.ts").JevCallLog[] } | null> =>
      ledger === undefined || swe.obligations === undefined ? null
        : askObligationCheck({ jev, ledger, obligations: swe.obligations, pinnedModel: pinned, deadlineMs: params.deadlines.gateMs, now,
          state: () => { if (built === null) throw new JevEgressRefused(refused ?? "pre-finish state unavailable"); return built; } });
    const [pfAsked, obAsked] = await Promise.all([prefinishOn ? askPrefinish() : Promise.resolve(null), askLedger()]);
    const decision = decidePrefinish(pfAsked?.answers ?? null, swe);
    const pfFlag = pfAsked !== null && decision.flag;
    const obEval = obAsked?.evaluation ?? null;
    const obFlag = obEval?.flag === true;
    const current = currentAction(ctx);
    if (pfAsked !== null) {
      const calls = pfAsked.calls;
      const verdict = prefinishVerdict(decision, swe);
      st.step += 1;
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "gate",
        signals: { stepClass: "unknown", toolName: null, toolSemantic: null }, verdict,
        ruleFires: [{ checkId: "prefinish", source: "jev", fired: decision.answered ? decision.flag : "unknown",
          ...(decision.concerns === null ? {} : { score: Math.max(...Object.values(decision.concerns)), threshold: swe.prefinish.threshold }), checkVersion: verdict.kind === "flag" ? verdict.evidence.checkVersion : `prefinish/${swe.prefinish.questionSetDigest}` }],
        jevCalls: calls, actions: v41Actions(current ?? null, current, "router-v41:issuing action (pre-finish check)"),
        cost: { jevUsd: calls.length === 0 ? unknownEvidence("client threw; no call log") : sumJevCost(calls), gateWallMs: known(now() - started, "router-v41:pre-finish clock") },
      } as DecisionLogRecord);
    }
    if (obAsked !== null && obEval !== null) {
      st.step += 1;
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "gate",
        signals: { stepClass: "unknown", toolName: null, toolSemantic: null }, verdict: obligationVerdict(obEval, swe.obligations!),
        ruleFires: [obligationRuleFire(obEval, swe.obligations!)], jevCalls: obAsked.jevCalls,
        actions: v41Actions(current ?? null, current, "router-v41:issuing action (obligation check)"),
        cost: { jevUsd: obAsked.jevCalls.length === 0 ? known(0, obEval.asked ? "client threw; no call made" : "no active obligation; no call") : sumJevCost(obAsked.jevCalls),
          gateWallMs: known(now() - started, "router-v41:obligation-check clock") },
      } as DecisionLogRecord);
      record("router_v41_obligation_check", { asked: obEval.asked, answered: obEval.answered, active: ledger?.active ?? [], concerns: obEval.concerns, unmet: obEval.unmet, flag: obEval.flag,
        jev: obAsked.jevCalls[0]?.outcome ?? "none" });
    }
    const base = { asked: true, jev: pfAsked?.calls[0]?.outcome ?? (pfAsked === null ? "off" : "none"), ...(refused === undefined ? {} : { refused }),
      answered: decision.answered, concerns: decision.concerns, flagged: pfFlag ? decision.flagged : [], edits: pf.edits,
      obligation: obEval === null ? "off" : { asked: obEval.asked, answered: obEval.answered, unmet: obEval.unmet, flag: obEval.flag } };
    if (!pfFlag && !obFlag) {
      record("router_v41_prefinish", { ...base, flag: false, action: "end" });
      dropPending("run ended (pre-finish passed)");
      return;
    }
    pf.used += 1;
    const pendingTarget = tj?.pending?.decision.to ?? null;
    const checkId = pfFlag ? "prefinish" as const : "obligation_ledger" as const;
    const stepped = current === undefined ? null : stepPrefinish(st.ladder, logical(current), swe, pendingTarget, checkId, ladderPool(logical(current)));
    let applied: Record<string, unknown> = { kind: "unchanged", reason: stepped === null ? "current exact action is unknown" : stepped.step.kind === "continue_only" ? stepped.step.reason : "pending" };
    if (stepped !== null && stepped.step.kind === "escalate" && current !== undefined) {
      const to = stepped.step.to;
      let result: { readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string };
      if (boundary().status.kind === "blocked" || boundary().status.kind === "disabled") result = { kind: "rejected", reason: `boundary is ${boundary().status.kind}` };
      else {
        let owning = true;
        const apply: ApplyExactAction = createTransactionalApplication({
          currentAction: () => currentAction(ctx),
          findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
          setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
          setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
          ownershipIsCurrent: () => owning && boundary().status.kind !== "blocked" && boundary().status.kind !== "disabled",
          issuingActionMatches: (action) => sameAction(action, current),
        });
        try {
          result = await runAsControlMutation(gateCause(`router-v41:${checkId}`, to), () => apply(to, current, []));
        } catch {
          result = { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
        } finally {
          owning = false;
        }
      }
      if (result.kind === "applied") {
        st.ladder = stepped.ladder;
        deNoteUp(stepped.step.from, to, checkId, checkId === "prefinish" ? "prefinish" : "obligation");
      }
      applied = result.kind === "applied" ? { kind: "applied", from: stepped.step.from, to } : { kind: "rejected", reason: result.reason };
      const readback = currentAction(ctx);
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "ladder", failureClass: "other",
        decision: { kind: "escalate", from: stepped.step.from, to, failureClass: "other", latch: "request" },
        handoffNoteDigest: null, actions: v41Actions(to, readback, checkId === "prefinish" ? "router-v41:stepPrefinish" : "router-v41:stepPrefinish(obligation_ledger)"),
      } as DecisionLogRecord);
    }
    if (tj?.pending !== undefined) {
      record("router_v41_escalation_superseded", { trigger: tj.pending.trigger, flagToolCallId: tj.pending.flagToolCallId, proposal: tj.pending.decision.to, reason: "consumed by the pre-finish escalation" });
      delete tj.pending;
    }
    const step = stepped?.step.kind === "escalate" && applied.kind === "applied" ? stepped.step : { kind: "continue_only" as const, reason: "at_top_tier" as const };
    // One continuation covers both checks: the obligation steer lists the unmet obligations and the pre-finish reasons.
    const steer = obFlag ? buildObligationSteer(obEval!, step, pfFlag ? decision : undefined) : buildPrefinishSteer(decision, step);
    const customType = obFlag ? OBLIGATION_STEER_CUSTOM_TYPE : PREFINISH_STEER_CUSTOM_TYPE;
    let sent: Record<string, unknown>;
    try {
      void Promise.resolve(pi.sendMessage({ customType, content: steer.content, display: false }, { deliverAs: "followUp", triggerTurn: true }))
        .catch(() => record("router_v41_prefinish_steer_send_failed", { digest: steer.digest }));
      sent = { reason: "injected", customType, digest: steer.digest, chars: steer.content.length, deliverAs: "followUp", triggerTurn: true };
    } catch (error) {
      sent = { reason: "steer_send_failed", errorClass: error instanceof Error ? error.constructor.name : typeof error };
    }
    record("router_v41_prefinish", { ...base, flag: true, flaggedBy: [...(pfFlag ? ["prefinish"] : []), ...(obFlag ? ["obligation_ledger"] : [])], action: "continue", used: pf.used,
      current: current ?? "unknown", applied, appliedReadback: currentAction(ctx) ?? "unknown", served: "unknown", steer: { ...sent, content: steer.content } });
  };

  pi.on("tool_call", async (event, ctx) => {
    const rt = runtime();
    if (rt === undefined || boundary().status.kind === "disabled") return;
    const held = await writeGateAtToolCall(event, ctx);
    if (held !== undefined) return held;
    const deCmd = (event.input as { command?: unknown } | undefined)?.command;
    if (event.toolName === "bash" && typeof deCmd === "string") processState.routerV41?.deescalation?.commands.set(event.toolCallId, deCmd);
    if (event.toolName === "bash" && typeof deCmd === "string" && rt.routerV41 !== undefined) (processState.routerV41Commands ??= new Map()).set(event.toolCallId, deCmd);
    rt.recorder.observeToolCall(event.toolCallId, event.toolName, event.input);
    boundary().observeToolStart(event.toolCallId);
  });

  // Fallback: a held batch whose calls were not all preflighted (e.g. a call
  // failed validation before tool_call) escalates when the turn ends.
  pi.on("turn_end", async (_event, ctx) => {
    const batch = processState.writeGate?.batch;
    if (batch !== undefined && batch.decision === "block" && !batch.escalated) await escalateHeldBatch(batch, ctx, "turn_end_fallback");
  });

  /**
   * ROUTER-V6 finish (spec §v6.5.1 "before finish", deterministic path): literal read-offs only — code touched, a test ran
   * after the last edit, it passed. Code touched and no passing test after the last edit → one finish step up (effort
   * first, pool rank) and one continuation (params.v6.finish.maxContinuations). Obligation / "is it correct" judgements are off.
   */
  const routerV6Finish = async (event: { readonly messages?: readonly unknown[] }, ctx: ExtensionContext): Promise<void> => {
    const v = runtime()?.routerV41;
    const st = processState.routerV41;
    const vs = v6state();
    if (v === undefined || v.v6 == null || st === undefined || vs === null) return;
    await routerV41DrainTrajectory();
    const tj = st.trajectory;
    const last = [...(event.messages ?? [])].reverse().find((m) => (m as { role?: unknown })?.role === "assistant") as { content?: unknown; stopReason?: unknown } | undefined;
    const hasToolCall = Array.isArray(last?.content) && (last!.content as { type?: unknown }[]).some((b) => b?.type === "toolCall");
    const skip = !v.v6.params.switches.finishReadOff ? "finishReadOff off" : !vs.controls.routerOn ? "router off" : vs.controls.liveabControl === true ? "live A/B control arm" : last === undefined ? "no assistant message" : hasToolCall ? "last assistant message has a tool call"
      : last.stopReason !== "stop" ? `stopReason ${String(last.stopReason)}` : vs.finishUsed >= v.v6.params.finish.maxContinuations ? "maxContinuations reached" : null;
    const facts = finishReadOff(branchSteps(v6Branch(ctx), vs.taskBranchStart), v6TestMode());
    // General mode only, when a test ran after the last edit: the row also names its outcome (legacy and no-test rows unchanged).
    const outcomeFact = facts.lastTestOutcome === undefined || facts.lastTestOutcome === null ? {} : { lastTestOutcome: facts.lastTestOutcome };
    const flag = skip === null ? finishReadOffFlag(facts) : null;
    if (v.v6.params.switches.v6FinishNudgeOff === true && skip === null) {
      // params.v6.switches.v6FinishNudgeOff: every read-off of a finished run is an outcome proxy row (flagged or `pass`, the
      // denominator). No step up, no continuation, no budget spent, and the finish continuation never opens (no
      // finish_open_until_test_pass block on down moves).
      const shown = flag ?? "pass";
      const cur = currentAction(ctx);
      record("router_v6_finish", { flag: shown, facts, used: vs.finishUsed, current: cur ?? "unknown", proposal: null, guard: "finish_nudge_off", applied: { kind: "unchanged", reason: "finish_nudge_off" },
        appliedReadback: cur ?? "unknown", served: "unknown", steer: { reason: "not_sent", heldBy: "finish_nudge_off" } });
      v6DropPending(`run ended (finish: nudge off, ${shown})`);
      st.step += 1;
      await v41Log({
        ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "finish_step", flag: shown, proposal: null, switchApplied: false, continuationSent: false, heldBy: "finish_nudge_off",
        actions: v41Actions(cur === undefined ? null : logical(cur), cur, "router-v6:finishReadOff"),
        v6: { revision: ROUTER_V6_REVISION, finish: shown, facts: { codeTouched: facts.codeTouched, testRanAfterLastEdit: facts.testRanAfterLastEdit, lastTestPassed: facts.lastTestPassed, ...outcomeFact } },
      } as DecisionLogRecord);
      return;
    }
    if (flag === null) {
      record("router_v6_finish", { flag: false, reason: skip ?? "read-offs pass (or no code touched)", facts });
      v6DropPending(`run ended (finish: ${skip ?? "pass"})`);
      return;
    }
    vs.finishUsed += 1;
    const current = currentAction(ctx);
    const pool = ladderPool(current === undefined ? null : logical(current))!;
    const ranks = v6RankLookup(pool, v.v6.params.switches.effortFirst);
    // One finish step up: the same model's next higher effort first (effortFirst), else the unique next pool rank.
    let to: ExactAction | null = null;
    if (current !== undefined) {
      const cur = logical(current);
      if (v.v6.params.switches.effortFirst) {
        const ci = EFFORT_LEVELS_V6.indexOf(cur.effort);
        to = pool.filter((e) => e.action.providerId === cur.providerId && e.action.modelId === cur.modelId && EFFORT_LEVELS_V6.indexOf(e.action.effort) > ci)
          .sort((a, b) => EFFORT_LEVELS_V6.indexOf(a.action.effort) - EFFORT_LEVELS_V6.indexOf(b.action.effort))[0]?.action ?? null;
      }
      to ??= poolNeighbor(pool, cur, "up")?.action ?? null;
      if (tj?.pending !== undefined && to !== null && ranks.rank(tj.pending.decision.to) !== null && (ranks.rank(tj.pending.decision.to) ?? 0) > (ranks.rank(to) ?? 0)) to = tj.pending.decision.to;
    }
    // Review M6: the finish switch goes through the same guards as every other up move (§v6.7): user controls (pin / cap),
    // a stopped ladder, the switch caps (ladder + de-escalation per-task) and the thrash pin. Under a user pin, the cost
    // cap or a stopped ladder the read-off is logged but NO continuation is injected (no hidden spend, no resumed stop);
    // under a switch cap / thrash pin the switch is held and the continuation still goes out.
    const hold = v6Hold("up");
    const de = st.deescalation;
    const deParams = v.deescalation?.params;
    let guard: string | null = hold ?? (st.ladder.stopped ? "ladder_stopped"
      : st.ladder.escalations >= LADDER_MAX_SWITCHES || (de !== undefined && deParams !== undefined && de.state.ups + de.state.downs >= deParams.maxSwitchesPerTask) ? "switch_cap"
      : de?.state.pinned === true ? "thrash_pinned" : null);
    // ROUTER-V6 target window check: the finish target (or its same-model large-window variant) must fit; none → held like a switch cap.
    const wpFinish = current !== undefined && to !== null && guard === null ? v6WindowPick(ctx, "up", logical(current), to) : null;
    if (wpFinish !== null) { if (wpFinish.to === null) guard = wpFinish.blocked; else to = wpFinish.to; }
    // ROUTER-V6 EV gate: a finish step up with EV ≤ margin is held like a switch cap (the continuation still goes out).
    const evFinishUp = current !== undefined && to !== null && guard === null ? v6EvUp(ctx, logical(current), to) : null;
    const evFinish = evFinishUp?.ev ?? null;
    if (evFinishUp !== null) to = evFinishUp.to;
    if (evFinish !== null && !evFinish.ok && evFinish.enforced) guard = evFinish.reason;
    const continuation = hold === null && !st.ladder.stopped;
    let applied: Record<string, unknown> = { kind: "unchanged", reason: current === undefined ? "current exact action is unknown" : to === null ? "at_top" : guard ?? "pending" };
    if (current !== undefined && to !== null && guard === null) {
      applied = await applyAtTurnStart(ctx, to, current, "router-v6:finish");
      if (applied.kind === "applied") {
        const from = logical(current);
        st.ladder = Object.freeze({ ...st.ladder, latchedAction: to, escalations: st.ladder.escalations + 1 });
        deNoteUp(from, to, "prefinish", "prefinish");
        v6NoteSwitch(ctx, from, to, `finish:${flag}`);
        await v41Log({
          ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "ladder", failureClass: "other",
          decision: { kind: "escalate", from, to, failureClass: "other", latch: "request" }, handoffNoteDigest: null,
          actions: v41Actions(to, currentAction(ctx), "router-v6:finishReadOff"),
          v6: { revision: ROUTER_V6_REVISION, finish: flag, ...(evFinish === null ? {} : { ev: { ...evFinish } }), ...ftRow(evFinishUp?.fallThrough), ...twRow(wpFinish) },
        } as DecisionLogRecord);
      }
    }
    v6DropPending("consumed by the finish step");
    const steer = buildFinishSteer(flag, facts, applied.kind === "applied" && current !== undefined && to !== null ? { from: logical(current), to } : null);
    let sent: Record<string, unknown>;
    if (!continuation) {
      sent = { reason: "not_sent", heldBy: guard };
    } else {
      try {
        void Promise.resolve(pi.sendMessage({ customType: FINISH_STEER_CUSTOM_TYPE, content: steer.content, display: false }, { deliverAs: "followUp", triggerTurn: true }))
          .catch(() => record("router_v6_finish_steer_send_failed", { digest: steer.digest }));
        sent = { reason: "injected", digest: steer.digest, deliverAs: "followUp", triggerTurn: true };
        vs.finishOpen = true;
      } catch (error) {
        sent = { reason: "steer_send_failed", errorClass: error instanceof Error ? error.constructor.name : typeof error };
      }
    }
    record("router_v6_finish", { flag, facts, used: vs.finishUsed, current: current ?? "unknown", proposal: to, guard, applied, appliedReadback: currentAction(ctx) ?? "unknown", served: "unknown",
      steer: { ...sent, content: steer.content } });
    // Review M7: one finish_step row per flag (sent / applied / held), whether or not anything switched.
    st.step += 1;
    await v41Log({
      ...v41Header(v.log, v41RecordId(), v41Now(), st.step), kind: "finish_step", flag, proposal: to, switchApplied: applied.kind === "applied",
      continuationSent: sent.reason === "injected", heldBy: guard,
      actions: v41Actions(to ?? (current === undefined ? null : logical(current)), currentAction(ctx), "router-v6:finishReadOff"),
      v6: { revision: ROUTER_V6_REVISION, finish: flag, facts: { codeTouched: facts.codeTouched, testRanAfterLastEdit: facts.testRanAfterLastEdit, lastTestPassed: facts.lastTestPassed, ...outcomeFact },
        ...(evFinish === null ? {} : { ev: { ...evFinish } }), ...ftRow(evFinishUp?.fallThrough), ...twRow(wpFinish) },
    } as DecisionLogRecord);
  };

  pi.on("agent_end", async (event, ctx) => {
    const v6on = runtime()?.routerV41?.v6 != null;
    if (v6on && boundary().status.kind !== "disabled") await routerV6Finish(event as { messages?: readonly unknown[] }, ctx);
    else if (runtime()?.routerV41 !== undefined && runtime()?.routerV41?.v7 == null && boundary().status.kind !== "disabled") await routerV41Prefinish(event as { messages?: readonly unknown[] }, ctx);
    // ROUTER-V5 serving: the Jev circuit breaker's state at each agent end (opens, short-circuited calls).
    const jev = runtime()?.routerV41?.jev as Partial<CircuitBreakingJevClient> | null | undefined;
    if (jev?.breaker !== undefined) record("router_v41_jev_breaker", { ...jev.breaker.snapshot() });
  });

  pi.on("session_compact", () => runtime()?.recorder.observeCompaction());

  // ---------------------------------------------------------------- ROUTER-V6 LIVE A/B + INHERITED-DEFAULT GUARD
  // (params.v6.liveAB / params.v6.inheritedDefaultGuard; src/router-v41/live-ab.ts; docs/spec/router-v6.md "Live A/B")
  /** A selection the router did not cause: the guard treats a start equal to it as explicit. */
  const v6NoteUserSelect = (ctx: ExtensionContext): void => {
    const vs = v6state();
    const cur = currentAction(ctx);
    if (vs !== null && cur !== undefined) vs.lastUserSelect = formatActionSpec(cur);
  };
  const phiSessionIdOf = (ctx: ExtensionContext): string | null => {
    try { const id = (ctx as { sessionManager?: { getSessionId?: () => unknown } }).sessionManager?.getSessionId?.(); return typeof id === "string" && id !== "" ? id : null; } catch { return null; }
  };
  const liveAbEnv = (): Record<string, string | undefined> => (options.env ?? process.env) as Record<string, string | undefined>;
  /** Settle this Phi session's arm (precedence in resolveLiveAbAssignment), persist it, log it, hand it to child processes. */
  const liveAbAssign = async (ctx: ExtensionContext, p: LiveAbParams, reason: string | null): Promise<void> => {
    const v6 = v6rt()!;
    const vs = v6state()!;
    const phiSessionId = phiSessionIdOf(ctx);
    const prev = processState.liveAB;
    if (prev !== undefined && phiSessionId !== null && prev.phiSessionId === phiSessionId) return; // reload of the same session: already assigned
    let persisted: unknown[] = [];
    try {
      const entries = ((ctx as { sessionManager?: { getEntries?: () => unknown } }).sessionManager?.getEntries?.() ?? []) as readonly { type?: unknown; customType?: unknown; data?: unknown }[];
      persisted = entries.filter((e) => e?.type === "custom" && e.customType === LIVEAB_ENTRY_TYPE).map((e) => e.data);
    } catch { persisted = []; }
    const env = liveAbEnv();
    const a = resolveLiveAbAssignment({ params: p, env: { liveab: env[LIVEAB_ENV], parent: env[LIVEAB_PARENT_ENV], subagentId: env.PI_SUBAGENT_ID },
      processAssignment: prev?.first ?? null, persisted, unitKey: phiSessionId ?? v6.sessionId, unitKind: phiSessionId === null ? "router_session" : "phi_session", phiSessionId, sessionReason: reason });
    processState.liveAB = { first: prev?.first ?? a, current: a, phiSessionId, tasksAtStart: 0, usdAtStart: 0, unknownAtStart: 0, userMessages: 0, routerSwitches: 0, controlStart: null,
      cardUsd: 0, cardUnknownCalls: 0, segment: 1, unitStarted: prev !== undefined && prev.current.unitKey === a.unitKey ? prev.unitStarted : false, cueTasks: 0,
      lastCallAtMs: prev?.lastCallAtMs ?? null, feedback: { good: 0, bad: 0, merged: 0, abandoned: 0, failed: 0 }, signals: { pr_create: 0, git_push: 0, pr_merge: 0 }, pendingSignals: new Map() };
    liveAbResetSegment(processState.liveAB, vs);
    await liveAbPublish(ctx, p, a);
    if (a.envOverride === "off") v6Notify(ctx, "router: live A/B overridden by PHI_ROUTER_LIVEAB=off — router arm this session (excluded from the A/B)");
    else if (a.envOverride === "invalid") v6Notify(ctx, `router: ${LIVEAB_ENV} is set but not "off"; ignored (live A/B arm drawn as usual)`, "warning");
  };
  /** Session baselines for the next summary (the controls' counters are process-wide). */
  const liveAbResetSegment = (lab: LiveAbProcessState, vs: RouterV6State): void => {
    lab.tasksAtStart = vs.tasks; lab.usdAtStart = vs.controls.sessionUsd; lab.unknownAtStart = vs.controls.unknownCostCalls;
    lab.userMessages = 0; lab.routerSwitches = 0; lab.controlStart = null; lab.cardUsd = 0; lab.cardUnknownCalls = 0;
    lab.feedback = { good: 0, bad: 0, merged: 0, abandoned: 0, failed: 0 }; lab.signals = { pr_create: 0, git_push: 0, pr_merge: 0 };
  };
  /** Apply an assignment: the arm's hold, the session entry, the child env, the record and the decision row. */
  const liveAbPublish = async (ctx: ExtensionContext, p: LiveAbParams, a: LiveAbAssignment): Promise<void> => {
    v6state()!.controls.liveabControl = a.arm === "control";
    try { pi.appendEntry(LIVEAB_ENTRY_TYPE, a); } catch { /* best effort: the decision row below is the record */ }
    // A child Phi process (subagent) started from this one reads it (env is inherited by spawned processes).
    liveAbEnv()[LIVEAB_PARENT_ENV] = liveAbParentEnvValue(a);
    record("router_v6_liveab_assignment", { ...a });
    let control: ExactAction | null = null;
    try { control = parseActionSpec(p.controlAction); } catch { control = null; }
    await v6Control(ctx, LIVEAB_ASSIGNMENT_CONTROL, { revision: LIVEAB_REVISION, ...a }, a.arm === "control" ? control : null);
  };
  /**
   * liveAB.unit task_cold: a new task (deterministic cue, so both arms cut units alike) is a new unit only when the cache is
   * cold (no model call for ≥ coldAfterMs); a warm new task keeps the arm, so an arm change never breaks a warm cache.
   */
  const liveAbTaskUnit = async (ctx: ExtensionContext, prompt: string, nowMs: number, p: LiveAbParams): Promise<void> => {
    const lab = processState.liveAB;
    const v6 = v6rt()!;
    const vs = v6state()!;
    if (lab === undefined || p.unit !== "task_cold" || p.coldAfterMs === undefined) return;
    const started = processState.routerV41?.started === true;
    const follow = classifyFollowUp({ text: prompt, firstTask: !started || vs.forceNewTask, idleMs: vs.lastUserAt === null ? null : nowMs - vs.lastUserAt, cwd: v6.cwd, idleGapMs: v6.params.followUp.idleGapMs });
    if (follow.kind !== "new_task") return;
    lab.cueTasks += 1;
    if (lab.cueTasks === 1) return; // the session's first task belongs to the session-start unit
    const idleMs = lab.lastCallAtMs === null ? null : nowMs - lab.lastCallAtMs;
    const cold = idleMs === null || idleMs >= p.coldAfterMs;
    const base = { task: lab.cueTasks, idleMs, coldAfterMs: p.coldAfterMs, arm: lab.current.arm };
    if (!cold) { record("router_v6_liveab_unit", { ...base, decision: "kept_warm" }); return; }
    if (lab.current.source === "env_override") { record("router_v6_liveab_unit", { ...base, decision: "kept_override" }); return; }
    const unitKey = `${lab.phiSessionId ?? v6.sessionId}:t${lab.cueTasks}`;
    const draw = liveAbDraw(p.seed, unitKey);
    const a: LiveAbAssignment = Object.freeze({ arm: armForDraw(draw, p.pRouter), source: "drawn" as const, unitKey, unitKind: "task" as const, phiSessionId: lab.phiSessionId, sessionReason: "new_task",
      seed: p.seed, pRouter: p.pRouter, draw, controlAction: p.controlAction, excludedFromAnalysis: false, envOverride: lab.current.envOverride, parent: null });
    record("router_v6_liveab_unit", { ...base, decision: "redrawn", unitKey, newArm: a.arm });
    await liveAbWriteSummary("unit_change");
    lab.current = a;
    lab.unitStarted = false;
    await liveAbPublish(ctx, p, a);
  };
  /**
   * Control arm start: the control action at the first message (unless the user already picked a model this task), then
   * nothing — follow-ups and new tasks keep whatever is in force (serving's stand-ins return to the control start).
   */
  const liveAbControlStart = async (ctx: ExtensionContext, prompt: string, nowMs: number, p: LiveAbParams): Promise<void> => {
    const rt = runtime()!.routerV41!;
    const v6 = rt.v6!;
    const vs = v6state()!;
    const st = processState.routerV41 ??= { started: false, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const lab = processState.liveAB;
    const first = !st.started;
    const follow = v6.params.switches.followUpCue
      ? classifyFollowUp({ text: prompt, firstTask: first || vs.forceNewTask, idleMs: vs.lastUserAt === null ? null : nowMs - vs.lastUserAt, cwd: v6.cwd, idleGapMs: v6.params.followUp.idleGapMs })
      : { kind: (first || vs.forceNewTask ? "new_task" : "follow_up") as "new_task" | "follow_up", cue: (first ? "first_task" : "default_follow_up") as "first_task" | "default_follow_up" };
    vs.lastUserAt = nowMs;
    vs.forceNewTask = false;
    st.started = true;
    if (follow.kind !== "new_task") return;
    let branchLen = 0;
    try { branchLen = ((ctx.sessionManager?.getBranch?.() ?? []) as readonly unknown[]).length; } catch { branchLen = 0; }
    vs.tasks += 1;
    vs.taskBranchStart = branchLen;
    vs.turnInTask = 0;
    st.ladder = initialLadderState(rt.log.requestKey);
    delete st.errorSignals;
    delete st.deescalation;
    const control = parseActionSpec(p.controlAction);
    const current = currentAction(ctx);
    let applied: Record<string, unknown>;
    // The control start runs once per randomization unit (the session, or a task_cold unit), at its first new task.
    const unitFirst = lab === undefined ? first : !lab.unitStarted;
    if (lab !== undefined) lab.unitStarted = true;
    if (!unitFirst) applied = { kind: "held", reason: "liveab_control" };
    else if (current === undefined) applied = { kind: "refused", reason: "current exact action is unknown" };
    else if (vs.controls.pin !== null) applied = { kind: "held", reason: "user_pin" };
    else applied = await applyAtTurnStart(ctx, control, current, "router-v6:liveab-control-start");
    if (unitFirst) {
      vs.taskStart = { action: control, status: taskStartStatus(applied.kind) };
      if (lab !== undefined) lab.controlStart = String(applied.kind);
    } else vs.taskStart = { action: vs.taskStart?.action ?? control, status: "held" };
    record("router_v6_liveab_control_start", { first: unitFirst, follow, task: vs.tasks, control, current: current ?? "unknown", applied, appliedAction: currentAction(ctx) ?? "unknown" });
    // One decision row per new task: the control start is a switch the router applies (or holds), logged exactly once here.
    await v6Control(ctx, LIVEAB_CONTROL_START_CONTROL, { revision: LIVEAB_REVISION, first: unitFirst, cue: String(follow.cue).slice(0, 64), task: vs.tasks, outcome: String(applied.kind),
      reason: typeof applied.reason === "string" ? applied.reason.slice(0, 200) : null }, control);
  };
  /** The router's start choice before any message: the arm's control action, else the no-message start of the start table. */
  const guardTarget = (ctx: ExtensionContext): ExactAction | null => {
    const v6 = v6rt();
    if (v6 === null) return null;
    const lab = processState.liveAB;
    if (lab?.current.arm === "control") { try { return parseActionSpec(lab.current.controlAction); } catch { return null; } }
    const w = v6.wide;
    if (w === null) return v6.table.globalDefault.action;
    const sw = w.params.context;
    if (sw?.codeRepoDefault === true && w.bundle.starts.domainDefaults[CODE_REPO_DEFAULT_DOMAIN] !== undefined) {
      const phiCwd = (ctx as { cwd?: unknown }).cwd;
      try {
        const repo = sessionContextSignals("", collectSessionContext(typeof phiCwd === "string" && phiCwd !== "" ? phiCwd : v6.cwd, options.v6Git ?? defaultV6Git, 0)).repo.kind;
        if (repo === "code_repo") return w.bundle.starts.domainDefaults[CODE_REPO_DEFAULT_DOMAIN]!.default;
      } catch { /* not a readable checkout: the global default */ }
    }
    return w.bundle.starts.globalDefault.default;
  };
  /** At session start: notice (or apply) when an inherited default — not picked in this process, not the router's — is expensive. */
  const inheritedDefaultGuardAt = async (ctx: ExtensionContext, g: InheritedDefaultGuardParams, reason: string | null): Promise<void> => {
    const vs = v6state()!;
    const cur = currentAction(ctx);
    const arm = processState.liveAB?.current.arm ?? null;
    if (cur === undefined) { record("router_v6_inherited_default", { decision: "skipped_current_unknown" }); return; }
    // Without the notice factor the guard is a router-arm feature (control gets no router UI); with it, the notice is its
    // own randomized factor in both arms.
    if (arm === "control" && g.factor === undefined) { record("router_v6_inherited_default", { decision: "skipped_control", current: formatActionSpec(cur) }); return; }
    let hasMessages = true; // unreadable branch → treated as a restored session (origin unknown)
    try { hasMessages = ((ctx.sessionManager?.getBranch?.() ?? []) as readonly { type?: unknown }[]).some((e) => e?.type === "message"); } catch { hasMessages = true; }
    const current = formatActionSpec(cur);
    const o = classifyStartOrigin({ argv: options.argv ?? process.argv, sessionReason: reason, sessionHasMessages: hasMessages, current,
      lastUserSelect: vs.lastUserSelect ?? null, routerApplied: vs.lastApplied === null ? null : formatActionSpec(vs.lastApplied) });
    const t = guardTarget(ctx);
    const target = t === null ? null : formatActionSpec(t);
    const d = guardDecision({ params: g, origin: o.origin, current, target });
    record("router_v6_inherited_default", { origin: o.origin, evidence: o.evidence, current, target, mode: g.mode, decision: d.kind, ...(d.kind === "none" ? { why: d.reason } : {}) });
    if (d.kind === "none" || target === null || t === null) return;
    const base = { revision: INHERITED_GUARD_REVISION, mode: g.mode, origin: o.origin, originEvidence: [...o.evidence], current, target, arm };
    if (d.kind === "notice") {
      let factor: { seed: string; pShow: number; draw: number; shown: boolean } | null = null;
      if (g.factor !== undefined) {
        const draw = liveAbDraw(g.factor.seed, phiSessionIdOf(ctx) ?? v6rt()!.sessionId);
        factor = { seed: g.factor.seed, pShow: g.factor.pShow, draw, shown: draw < g.factor.pShow };
      }
      await v6Control(ctx, INHERITED_DEFAULT_NOTICE_CONTROL, { ...base, outcome: factor === null || factor.shown ? "shown" : "withheld", applyReason: null, factor }, t);
      if (factor !== null && !factor.shown) return;
      const unknownNote = o.origin === "unknown" ? " (origin unknown: restored session, nothing changed)" : "";
      v6Notify(ctx, `router: inherited default ${current} is expensive; ${arm === "control" ? "this session's start" : "router start"} ${target} applies at your first message${unknownNote}. Pick a model with /model to keep one.`);
      return;
    }
    const applied = await applyAtTurnStart(ctx, t, cur, "router-v6:inherited-default-override");
    if (applied.kind === "applied") v6NoteSwitch(ctx, cur, t, "inherited_default_override");
    await v6Control(ctx, INHERITED_DEFAULT_OVERRIDE_CONTROL, { ...base, outcome: String(applied.kind), applyReason: typeof applied.reason === "string" ? applied.reason.slice(0, 200) : null, factor: null }, t);
    if (applied.kind === "applied") v6Notify(ctx, `router: inherited default ${current} replaced by ${target} (expensive inherited default; /model to pick one)`);
  };
  pi.on("session_start", async (event, ctx) => {
    const v6 = v6rt();
    const vs = v6state();
    if (v6 === null || vs === null || boundary().status.kind === "disabled") return;
    if (v7RollbackPending !== null) {
      const detail = v7RollbackPending;
      v7RollbackPending = null;
      await v6Control(ctx, V7_ROLLBACK_CONTROL, detail);
    }
    const r = (event as { reason?: unknown } | undefined)?.reason;
    const reason = typeof r === "string" && r !== "" ? r.slice(0, 32) : null;
    if (v6.params.liveAB !== undefined) {
      if (shadowSource() !== null) record("router_v6_liveab_assignment", { skipped: "shadow mode: nothing is applied, so there is no control arm" });
      else await liveAbAssign(ctx, v6.params.liveAB, reason);
    }
    if (v6.params.inheritedDefaultGuard !== undefined) await inheritedDefaultGuardAt(ctx, v6.params.inheritedDefaultGuard, reason);
  });
  // Gateway-card $ of the parent's own calls (the primary A/B metric) and the cache clock for the task_cold unit.
  pi.on("message_end", (event, ctx) => {
    const lab = processState.liveAB;
    const m = event.message as { role?: string; provider?: unknown; model?: unknown; usage?: unknown } | undefined;
    if (lab === undefined || m?.role !== "assistant") return;
    lab.lastCallAtMs = (options.now ?? Date.now)();
    try {
      const cur = currentAction(ctx);
      const key = typeof m.provider === "string" && m.provider !== "" && typeof m.model === "string" && m.model !== "" ? `${m.provider}/${m.model}` : cur === undefined ? null : modelKeyOf(cur);
      const usd = cardCallUsd(coldTables().card, key, m.usage);
      if (usd === null) lab.cardUnknownCalls += 1; else lab.cardUsd += usd;
    } catch { lab.cardUnknownCalls += 1; }
  });
  pi.on("before_agent_start", () => {
    const lab = processState.liveAB;
    if (lab !== undefined) {
      lab.userMessages += 1;
      lab.pendingSignals.clear(); // a held call (no tool_result in Phi 0.83) never ran: no signal
    }
    return undefined;
  });
  pi.on("tool_call", (event) => {
    const lab = processState.liveAB;
    const cmd = (event.input as { command?: unknown } | undefined)?.command;
    if (lab === undefined || event.toolName !== "bash" || typeof cmd !== "string") return;
    const signals = outcomeSignalsOf(cmd);
    if (signals.length > 0) lab.pendingSignals.set(event.toolCallId, signals);
  });
  pi.on("tool_result", async (event, ctx) => {
    const lab = processState.liveAB;
    const signals = lab?.pendingSignals.get(event.toolCallId);
    if (lab === undefined || signals === undefined) return;
    lab.pendingSignals.delete(event.toolCallId);
    const ok = typeof (event as { isError?: unknown }).isError === "boolean" ? !(event as { isError: boolean }).isError : null;
    for (const signal of signals) {
      if (ok === true) lab.signals[signal] += 1;
      await v6Control(ctx, LIVEAB_OUTCOME_SIGNAL_CONTROL, { revision: LIVEAB_REVISION, arm: lab.current.arm, signal, source: "agent", ok, toolCallId: event.toolCallId });
    }
  });
  // The user's own `!` / `!!` commands (e.g. pushing or merging what the agent prepared; the gate holds the agent's own).
  let userBashSeq = 0;
  pi.on("user_bash", async (event) => {
    const lab = processState.liveAB;
    const cmd = (event as { command?: unknown }).command;
    if (lab === undefined || typeof cmd !== "string") return undefined;
    const signals = outcomeSignalsOf(cmd);
    if (signals.length > 0) userBashSeq += 1;
    for (const signal of signals) {
      lab.signals[signal] += 1;
      await v6Control(undefined, LIVEAB_OUTCOME_SIGNAL_CONTROL, { revision: LIVEAB_REVISION, arm: lab.current.arm, signal, source: "user_bash", ok: null, toolCallId: `user_bash:${userBashSeq}` });
    }
    return undefined;
  });
  pi.on("session_shutdown", async (event) => {
    const r = (event as { reason?: unknown } | undefined)?.reason;
    await liveAbWriteSummary(typeof r === "string" && r !== "" ? r.slice(0, 32) : "unknown");
  });
  /** One summary row per (session, segment); a segment never spans two units (task_cold writes one at each unit change). */
  const liveAbWriteSummary = async (reason: string): Promise<void> => {
    const lab = processState.liveAB;
    const vs = v6state();
    if (lab === undefined || vs === null) return;
    const r = reason;
    await v6Control(undefined, LIVEAB_SESSION_SUMMARY_CONTROL, { revision: LIVEAB_REVISION, arm: lab.current.arm, phiSessionId: lab.phiSessionId, segment: lab.segment,
      reason: r, userMessages: lab.userMessages, tasks: Math.max(0, vs.tasks - lab.tasksAtStart),
      routerSwitches: lab.routerSwitches, sessionUsd: Math.max(0, vs.controls.sessionUsd - lab.usdAtStart), cardUsd: Number(lab.cardUsd.toFixed(9)), cardUnknownCalls: lab.cardUnknownCalls,
      unknownCostCalls: Math.max(0, vs.controls.unknownCostCalls - lab.unknownAtStart),
      costBasis: LIVEAB_COST_BASIS, controlStart: lab.controlStart, feedback: { ...lab.feedback }, signals: { ...lab.signals } });
    // A /reload (or /new) continues in this process: the next summary covers only what happens after this one.
    lab.segment += 1;
    liveAbResetSegment(lab, vs);
  };
  /** `/router good|bad|outcome`: one user_feedback row on the current request (note stays in the local decision log). */
  const liveAbFeedback = async (ctx: ExtensionContext, f: { readonly kind: "good" | "bad" | "outcome"; readonly outcome: "merged" | "abandoned" | "failed" | null; readonly note: string | null }): Promise<void> => {
    const lab = processState.liveAB;
    const v6 = v6rt()!;
    const vs = v6state()!;
    await v6Control(ctx, USER_FEEDBACK_CONTROL, { revision: LIVEAB_REVISION, kind: f.kind, outcome: f.outcome, note: f.note, noteSha256: f.note === null ? null : noteSha256(f.note),
      noteChars: f.note?.length ?? 0, arm: lab?.current.arm ?? null, phiSessionId: lab?.phiSessionId ?? phiSessionIdOf(ctx), requestKey: v6MessageKey(), taskKey: `${v6.sessionId}:t${vs.tasks}` });
    if (lab !== undefined) {
      if (f.kind === "outcome" && f.outcome !== null) lab.feedback[f.outcome] += 1;
      else if (f.kind !== "outcome") lab.feedback[f.kind] += 1;
    }
    v6Notify(ctx, `router: ${f.kind === "outcome" ? `outcome ${f.outcome}` : f.kind} recorded for this request${f.note === null ? "" : " (note kept in the local decision log only)"}`);
  };

  /** ROUTER-V6 (spec §v6.10.1): a user model/effort selection (not restore, not ours) pins the user's choice. */
  const v6UserSelect = async (ctx: ExtensionContext, source: "model_select" | "thinking_level_select", detail: Record<string, unknown>): Promise<void> => {
    const v6 = v6rt();
    const vs = v6state();
    // A model_select (restore already excluded) pins at any time; a bare thinking_level_select only after the first task
    // (Phi may emit one while applying startup flags). Found by the real-Phi RPC session (set_model before any message).
    if (v6 === null || vs === null || !v6.params.switches.userControls || (source === "thinking_level_select" && processState.routerV41?.started !== true)) return;
    const cur = currentAction(ctx);
    // A `/router use` pin stays a lasting pin (the selection that follows it is the pin's own readback, mutation-guarded).
    if (vs.controls.pin?.source === "command") {
      record("router_v6_user_select", { source, scope: "session", pinned: cur ?? "unknown", ...detail, note: "selection while /router use pin holds" });
      vs.controls.pin = { action: cur ?? null, source: "command" };
      await v6Control(ctx, "user_select", { source, scope: "session", ...detail });
      return;
    }
    // Option B (human decision 2026-10-09): applies to the request this selection precedes and the rest of its task.
    vs.controls.pin = { action: cur ?? null, source };
    vs.taskPinAtMsg = v6MsgSeq;
    record("router_v6_user_select", { source, scope: "task", pinned: cur ?? "unknown", ...detail });
    await v6Control(ctx, "user_select", { source, scope: "task", ...detail });
    if (vs.taskPinNotified !== true) {
      vs.taskPinNotified = true;
      v6Notify(ctx, `router: manual model ${cur === undefined ? "" : `${cur.providerId}/${cur.modelId} `}applies to this task; use /router use <provider>/<model>@<effort> to pin`);
    }
  };
  /** Count of operator model / thinking selections (a serving transaction aborts when it moves). */
  let userControlEpoch = 0;
  pi.on("model_select", async (event, ctx) => {
    if (setterCause.getStore() === mutationToken) return;
    userControlEpoch += 1;
    if ((event as { source?: unknown } | undefined)?.source !== "restore") v6NoteUserSelect(ctx);
    boundary().observeUserControlChange();
    const src = (event as { source?: unknown } | undefined)?.source;
    if (src !== "restore") await v6UserSelect(ctx, "model_select", { eventSource: typeof src === "string" ? src : "unknown" });
  });
  pi.on("thinking_level_select", async (event, ctx) => {
    if (setterCause.getStore() === mutationToken) return;
    userControlEpoch += 1;
    v6NoteUserSelect(ctx);
    boundary().observeUserControlChange();
    await v6UserSelect(ctx, "thinking_level_select", { level: String((event as { level?: unknown } | undefined)?.level ?? "unknown") });
  });

  // Human feedback (feedback-command.ts; switch params.v6.switches.feedbackCommand): `/rate <text>` added at session_start
  // when no other extension owns it (else one notice), alias `/router-feedback` always registered (inert unless the switch
  // is on). `/feedback` is never registered (owned by the installed phi-config bundle).
  registerFeedbackCommand(pi as unknown as Parameters<typeof registerFeedbackCommand>[0], {
    enabled: () => v6rt()?.params.switches.feedbackCommand === true,
    header: () => { const rt = runtime()?.routerV41; return rt === undefined ? null : { armId: rt.log.armId, paramsDigest: rt.log.paramsDigest }; },
    sessionId: () => v6rt()?.sessionId ?? null,
    decisionLogPath: () => runtime()?.routerV41?.writer.path ?? null,
    append: async (row) => { const rt = runtime()?.routerV41; if (rt === undefined) throw new Error("router not active"); await rt.writer.append(row); },
    keys: () => opKeys,
  });

  // ROUTER-V6 user controls: /router (spec §v6.10.1). Registered always; inert unless params.v6.switches.userControls.
  if (typeof (pi as { registerCommand?: unknown }).registerCommand === "function") {
    pi.registerCommand("router", {
      description: `Router v6 controls: ${ROUTER_COMMAND_USAGE} | (live A/B arms) ${ROUTER_LIVEAB_USAGE.replace(/^\/router /, "")}`,
      handler: async (args: string, ctx: ExtensionContext) => {
        // ROUTER-V7: its own subset (status, use, unpin; ROUTER-V7 block).
        if (v7rt() !== null) { await routerV7Command(typeof args === "string" ? args : "", ctx); return; }
        const v6 = v6rt();
        const vs = v6state();
        if (v6 === null || vs === null || !v6.params.switches.userControls) { v6Notify(ctx, "router v6 user controls are not active in this session (no params.v6 / userControls off)", "warning"); return; }
        const cmd = parseRouterCommand(typeof args === "string" ? args : "");
        const cur = currentAction(ctx);
        const freshBoundary = () => { processState.boundary = new ContinuityGateBoundary({ enabled: true }); };
        switch (cmd.kind) {
          case "status":
            v6Notify(ctx, statusText(vs.controls, cur === undefined ? "unknown" : formatActionSpec(cur), runtime()!.routerV41!.log.armId,
              v6.params.switches.evSwitching === true && v6.params.ev !== null ? { enabled: true, declaredUsd: v6.params.ev.valuePerSolveUsd,
                ...(v6.params.ev.valueProvenance === undefined ? {} : { provenance: v6.params.ev.valueProvenance }) } : undefined,
              processState.liveAB === undefined ? undefined : liveAbStatusLine(processState.liveAB.current)));
            return;
          case "feedback":
            // Live A/B arms only; elsewhere the verbs stay unknown subcommands.
            if (v6.params.liveAB === undefined) { v6Notify(ctx, `unknown subcommand ${cmd.feedback.kind}; ${ROUTER_COMMAND_USAGE}`, "warning"); return; }
            await liveAbFeedback(ctx, cmd.feedback);
            return;
          case "error":
            v6Notify(ctx, cmd.message, "warning");
            return;
          case "pin": {
            const model = ctx.modelRegistry.find(cmd.action.providerId, cmd.action.modelId);
            if (model === undefined) { v6Notify(ctx, `pin refused: ${formatActionSpec(cmd.action)} is not in the model registry`, "warning"); return; }
            try {
              await setterCause.run(mutationToken, async () => { await pi.setModel(model); pi.setThinkingLevel(cmd.action.effort); });
            } catch (error) {
              v6Notify(ctx, `pin failed: ${(error as Error).message}`, "warning");
              return;
            }
            const readback = currentAction(ctx);
            const exact = readback !== undefined && sameAction(readback, cmd.action);
            vs.controls.pin = { action: cmd.action, source: "command" };
            vs.taskPinAtMsg = null;
            await v6Control(ctx, "pin", { scope: "session", requested: formatActionSpec(cmd.action), readback: readback === undefined ? "unknown" : formatActionSpec(readback), exact }, cmd.action);
            v6Notify(ctx, exact ? `router: pinned ${formatActionSpec(cmd.action)} (router proposes and logs, never switches; /router unpin resumes)`
              : `router: pin applied with readback ${readback === undefined ? "unknown" : formatActionSpec(readback)} (requested ${formatActionSpec(cmd.action)}: effort clamped or model unavailable)`, exact ? "info" : "warning");
            return;
          }
          case "unpin":
            vs.controls.pin = null;
            vs.taskPinAtMsg = null;
            vs.pinNotified = false;
            vs.forceNewTask = false;
            freshBoundary();
            await v6Control(ctx, "unpin", {});
            v6Notify(ctx, "router: unpinned; routing resumes at the next quiescent boundary");
            return;
          case "off":
            vs.controls.routerOn = false;
            await v6Control(ctx, "off", { keptAction: cur === undefined ? "unknown" : formatActionSpec(cur) });
            v6Notify(ctx, "router: off for this session (plain Phi; current action kept)");
            return;
          case "on":
            vs.controls.routerOn = true;
            vs.forceNewTask = true;
            freshBoundary();
            await v6Control(ctx, "on", {});
            v6Notify(ctx, "router: on; the next message starts a new task with a fresh ladder");
            return;
          case "value":
            vs.controls.valueUsd = cmd.usd;
            try {
              const declared = v6.params.ev?.valuePerSolveUsd ?? null;
              const ui = (ctx as { ui?: { setStatus?: (k: string, t: string | undefined) => void } }).ui;
              if (v6.params.switches.evSwitching === true) ui?.setStatus?.("router-ev", cmd.usd !== null ? `router EV: V $${cmd.usd}` : declared !== null ? `router EV: V $${declared}${v6.params.ev?.valueProvenance === undefined ? "" : " (default)"}` : "router EV: V unset → switches held (/router value <$>)");
            } catch { /* UI is best effort */ }
            await v6Control(ctx, "value", { valuePerSolveUsd: cmd.usd });
            v6Notify(ctx, cmd.usd === null ? "router: EV value per solved task back to the arm's declared V" : `router: EV value per solved task V = $${cmd.usd} for this session`);
            return;
          case "cap":
            vs.controls.capUsd = cmd.usd;
            vs.controls.capNotified = false;
            await v6Control(ctx, "cap", { capUsd: cmd.usd, sessionUsd: vs.controls.sessionUsd });
            v6Notify(ctx, cmd.usd === null ? "router: cost cap removed" : `router: session cost cap $${cmd.usd} (now $${vs.controls.sessionUsd.toFixed(4)}); at the cap up-switches stop`);
            return;
        }
      },
    });
  }

  pi.on("tool_result", async (event, ctx) => {
    const rt = runtime();
    if (rt === undefined || boundary().status.kind === "disabled") return;
    if (processState.writeGate?.heldCallIds.has(event.toolCallId)) {
      // Phi 0.83 emits no tool_result for a blocked call; if one arrives it is not a write.
      record("tool_result_observed", {
        toolCallId: event.toolCallId, settlementState: "not_executed",
        receiptReason: "held by the pre-commit write gate; never executed", quiescent: false,
      });
      return;
    }
    rt.recorder.observeToolResult(event.toolCallId, event.isError, event.content);
    // ROUTER-V6: keep the settled result (the closing one reaches the branch only after this event).
    if (rt.routerV41?.v6 != null) v6state()?.results.set(event.toolCallId, { toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError === true, content: event.content });
    // ROUTER-V6 subagent routing: a child's result is never escalation evidence for the parent's ladder (§v6.10.5).
    if (rt.routerV41 !== undefined && processState.routerV41?.errorSignals !== undefined && !(event.toolName === SUBAGENT_TOOL && subagentRouting() !== null)) {
      const command = processState.routerV41Commands?.get(event.toolCallId);
      await routerV41ErrorSignalStep({ toolCallId: event.toolCallId, name: event.toolName, isError: event.isError === true, content: toolResultText(event.content), ...(command === undefined ? {} : { command }) }, ctx);
    }
    // ROUTER-V5 down-switching evidence: error results and passing test commands.
    const deEv = rt.routerV41 === undefined ? undefined : processState.routerV41?.deescalation;
    if (deEv !== undefined) {
      if (event.isError === true) deEv.errored.add(event.toolCallId);
      if (testPassedFrom(deEv.commands.get(event.toolCallId), event.isError === true, toolResultText(event.content))) deEv.testPassed.add(event.toolCallId);
    }
    // ROUTER-V5 SWE pre-finish: count executed edits (edit/write results without an error).
    const pfState = processState.routerV41?.prefinish;
    if (rt.routerV41 !== undefined && pfState !== undefined && (event.toolName === "edit" || event.toolName === "write") && event.isError !== true) pfState.edits += 1;
    if (rt.syLatch?.params.enabled === true) {
      (processState.syLatchResults ??= new Map()).set(event.toolCallId, {
        role: "toolResult", toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError === true, content: event.content,
      });
    }
    /** LEDGER-STEER-V1: send one ledger steer and record `ledger_steer_injected` (or the send failure). */
    const injectLedgerSteer = (steer: LedgerSteer, boundaryToolCallId: string, turnKey: string | null): Record<string, unknown> => {
      const kind = steer.kind;
      try {
        void Promise.resolve(pi.sendMessage({ customType: LEDGER_STEER_CUSTOM_TYPE, content: steer.content, display: false }, { deliverAs: "steer" }))
          .catch(() => record("ledger_steer_send_failed", { digest: steer.digest }));
      } catch (error) {
        return { reason: "ledger_steer_send_failed", kind, mode: steer.mode, errorClass: error instanceof Error ? error.constructor.name : typeof error };
      }
      const steered = (processState.ledgerSteered ??= new Map<string, Digest>());
      for (const [k, d] of Object.entries(steer.recordDigests)) steered.set(k, d);
      record("ledger_steer_injected", {
        mode: steer.mode, customType: LEDGER_STEER_CUSTOM_TYPE, kind, content: steer.content, digest: steer.digest, chars: steer.chars,
        estTokens: steer.estTokens, recordKeys: steer.recordKeys, omittedKeys: steer.omittedKeys, degradeLevel: steer.degradeLevel,
        sourceToolCallIds: steer.sourceToolCallIds, boundaryToolCallId, ...(turnKey === null ? {} : { turnKey }),
        deliverAs: "steer", display: false, officialTranscript: "excluded (custom role; native-cell keeps assistant/toolResult rows only)",
      });
      return {
        reason: "injected", kind, mode: steer.mode, digest: steer.digest, chars: steer.chars, estTokens: steer.estTokens,
        recordKeys: steer.recordKeys, degradeLevel: steer.degradeLevel,
      };
    };
    const steerParams = rt.loaded.params.variantSteer?.enabled === true ? rt.loaded.params.variantSteer : undefined;
    if (rt.loaded.params.switchDown?.handoffNote?.enabled === true || steerParams !== undefined
      || rt.loaded.params.switchDown?.requirePhase !== undefined || rt.loaded.params.ledgerSteer?.enabled === true) {
      (processState.toolResults ??= []).push({
        toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError === true, text: toolResultText(event.content),
      });
    }
    // VARIANT-STEER-V1: one factual steer per product/search when a steer-source
    // result (retail product details, airline flight search) settles with >= 2
    // eligible available options; cheap phase only
    // unless mode steer_only. Same steer path as HANDOFF-NOTE-V1 (custom role,
    // excluded from the official transcript). Independent of boundary ownership.
    let variantSteerRow: Record<string, unknown> | undefined;
    if (steerParams !== undefined && isVariantSteerSourceTool(event.toolName)) {
      const inForce = currentAction(ctx);
      const phase: VariantSteerPhase = steerParams.mode === "steer_only" ? "cheap"
        : inForce === undefined ? "unknown"
          : sameAction(inForce, rt.loaded.params.policy.cheapAction) ? "cheap" : "frontier";
      const steered = (processState.variantSteeredProducts ??= new Set<string>());
      const all = sessionToolResults(ctx, processState.toolResults ?? []);
      const self = all.find((r) => r.toolCallId === event.toolCallId)
        ?? { toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError === true, text: toolResultText(event.content) };
      const decision = decideVariantSteer({
        phase, result: self, steeredProductIds: steered,
        context: { userTexts: sessionUserTexts(ctx), toolResults: all.filter((r) => r.toolCallId !== event.toolCallId) },
      });
      if (decision.kind === "skip") {
        variantSteerRow = { reason: decision.reason, kind: steerParams.kind, mode: steerParams.mode, ...(decision.productId === undefined ? {} : { productId: decision.productId }) };
        record("variant_steer_skipped", { ...variantSteerRow, toolCallId: event.toolCallId });
      } else {
        const steer = decision.steer;
        let sendError: string | undefined;
        try {
          void Promise.resolve(pi.sendMessage({ customType: VARIANT_STEER_CUSTOM_TYPE, content: steer.content, display: false }, { deliverAs: "steer" }))
            .catch(() => record("variant_steer_send_failed", { digest: steer.digest }));
        } catch (error) {
          sendError = error instanceof Error ? error.constructor.name : typeof error;
        }
        if (sendError !== undefined) {
          variantSteerRow = { reason: "variant_steer_send_failed", kind: steer.kind, mode: steerParams.mode, productId: steer.productId, errorClass: sendError };
        } else {
          steered.add(steer.productId);
          variantSteerRow = {
            reason: "injected", kind: steer.kind, mode: steerParams.mode, productId: steer.productId, digest: steer.digest, chars: steer.chars,
            variantIds: steer.variantIds, orderedItemIds: steer.orderedItemIds,
          };
          record("variant_steer_injected", {
            mode: steerParams.mode, phase, customType: VARIANT_STEER_CUSTOM_TYPE, kind: steer.kind, content: steer.content, digest: steer.digest,
            chars: steer.chars, productId: steer.productId, variantIds: steer.variantIds, orderedItemIds: steer.orderedItemIds,
            statedOptions: steer.statedOptions, sourceToolCallId: steer.sourceToolCallId,
            deliverAs: "steer", display: false, officialTranscript: "excluded (custom role; native-cell keeps assistant/toolResult rows only)",
          });
        }
      }
    }
    // LEDGER-STEER-V1 delta: after the switch-down ledger, while the cheap
    // action is in force, one steer per completed tool turn that settled a
    // successful read, listing only new or changed records. Same steer path
    // (custom role, excluded from the official transcript).
    let ledgerSteerRow: Record<string, unknown> | undefined;
    if (rt.loaded.params.ledgerSteer?.enabled === true && processState.ledgerSteerBoundary === "injected") {
      const inForce = currentAction(ctx);
      const issuing = findIssuingAssistant(ctx, event.toolCallId);
      const turnIds = Array.isArray(issuing?.message.content)
        ? (issuing.message.content as { type?: string; id?: string }[]).filter((b) => b?.type === "toolCall" && typeof b.id === "string").map((b) => b.id!)
        : [event.toolCallId];
      const turnKey = issuing?.key ?? turnIds.join(",");
      const all = sessionToolResults(ctx, processState.toolResults ?? []);
      const ready = ledgerDeltaTurnReady({ turnToolCallIds: turnIds, settled: all, heldCallIds: processState.writeGate?.heldCallIds ?? new Set() });
      const turns = (processState.ledgerDeltaTurns ??= new Set<string>());
      let skip: string | undefined;
      if (inForce === undefined || !sameAction(inForce, rt.loaded.params.policy.cheapAction)) skip = "not_cheap_phase";
      else if (!ready.ready) skip = ready.reason;
      else if (turns.has(turnKey)) skip = "turn_already_steered";
      let steer: LedgerSteer | null = null;
      if (skip === undefined) {
        turns.add(turnKey);
        steer = buildLedgerSteer({ mode: "delta", results: all, steered: processState.ledgerSteered ?? new Map(), kind: rt.loaded.params.ledgerSteer.kind });
        if (steer === null) skip = "no_new_records";
      }
      if (skip !== undefined || steer === null) {
        if (skip !== "turn_incomplete") ledgerSteerRow = { reason: skip, kind: rt.loaded.params.ledgerSteer.kind, mode: "delta" };
      } else {
        ledgerSteerRow = injectLedgerSteer(steer, event.toolCallId, turnKey);
      }
    }
    if (!boundary().ownsToolCall(event.toolCallId)) return;

    let receipt: ToolReceiptObservation = {
      settlementState: "unknown",
      reason: "no trusted settlement receipt adapter matched",
    };
    if (processState.officialReceipts !== undefined) {
      receipt = processState.officialReceipts.observe(
        event.toolCallId, event.toolName, event.isError, event.details as unknown,
      );
    } else if (rt.routerV41 !== undefined && rt.routerV41.adapter === null) {
      // ROUTER-V5 coding path (declared assumption): Phi emits tool_result after the local tool finished executing; there
      // is no external settlement receipt and no held call, so the result itself settles the call.
      receipt = { settlementState: "execution-settled", reason: "coding workload: Phi tool_result after local tool execution (no external receipt)" };
    }

    // Returns true only when this result closed the issuing batch: §17.1
    // quiescence. Anything else leaves the turn in awaiting_tools.
    const quiescentNow = boundary().observeToolResult(event.toolCallId, receipt.settlementState);
    record("tool_result_observed", {
      toolCallId: event.toolCallId,
      settlementState: receipt.settlementState,
      receiptReason: receipt.reason,
      quiescent: quiescentNow,
    });
    if (!quiescentNow) return;

    const live = rt.recorder.closeSettledTurn();
    if (rt.loaded.params.randomMix?.enabled === true) {
      await randomMixAt(ctx, "tool_boundary", event.toolCallId);
      return;
    }
    if (rt.syLatch?.params.enabled === true) {
      await syLatchAt(ctx, event.toolCallId);
      return;
    }
    if (rt.routerV41 !== undefined) {
      if (v6state()?.controls.liveabControl === true) {
        // Live A/B control arm: no router move at tool boundaries (step facts, error signals, de-escalation are not consulted).
        v6DropPending("live A/B control arm");
        record("boundary_skipped", { reason: "live A/B control arm: no routing at tool boundaries" });
        boundary().releaseTurn();
        return;
      }
      deObserveBoundary(ctx, event.toolCallId);
      if (rt.routerV41.adapter === null) routerV41TrajectoryLaunch(ctx, event.toolCallId);
      if (rt.routerV41.v6 != null) routerV6StepLaunch(ctx, event.toolCallId);
      if (processState.routerV41?.errorSignals?.pending !== undefined) {
        await routerV41ErrorSignalEscalate(ctx, event.toolCallId);
        return;
      }
      const trajPending = processState.routerV41?.trajectory?.pending;
      if (trajPending !== undefined) {
        delete processState.routerV41!.trajectory!.pending;
        await routerV41ApplyPending(ctx, event.toolCallId, trajPending);
        return;
      }
      if (await routerV41DeescalateAt(ctx, event.toolCallId)) return;
      record("boundary_skipped", { reason: "routerV41: the continuity switch policy is not consulted; only the v4.1 start and ladder switch" });
      boundary().releaseTurn();
      return;
    }
    if (rt.loaded.params.writeGate?.continuityPolicy === "suppress") {
      record("boundary_skipped", { reason: "write-gate params suppress the continuity switch policy; only the write gate switches" });
      boundary().releaseTurn();
      return;
    }
    const signals = options.signals !== undefined
      ? options.signals()
      : live.kind === "row" ? live.row : null;
    const current = currentAction(ctx);
    const state = processState.gateState;
    if (current === undefined || state === undefined) {
      record("boundary_skipped", { reason: "current exact action or gate state is unknown" });
      boundary().releaseTurn();
      return;
    }

    const apply: ApplyExactAction = createTransactionalApplication({
      currentAction: () => currentAction(ctx),
      findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
      setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
      setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
      ownershipIsCurrent: () => boundary().applicationOwnershipIsCurrent(),
      issuingActionMatches: (action) => boundary().issuingActionMatches(action),
    });

    const gate = rt.loaded.params.gate;
    // HANDOFF-NOTE-V1 (spec §17.1 factual note): on a gate-applied switch-down
    // (arm A) or, with switchDown.disabled, at the boundary where it would
    // apply (arm C, note_only), inject one factual tail note via a steer
    // custom message: Phi delivers it after this turn's tool results and before
    // the next LLM call, as user role. Recorded on the switch row.
    const switchDownParams = rt.loaded.params.switchDown;
    const noteParams = switchDownParams?.handoffNote?.enabled === true ? switchDownParams.handoffNote : undefined;
    const noteOnly = switchDownParams?.disabled === true;
    const isSwitchDown = (proposal: ExactAction): boolean =>
      sameAction(proposal, rt.loaded.params.policy.cheapAction) && !sameAction(current, rt.loaded.params.policy.cheapAction);
    let handoffNoteRow: Record<string, unknown> | undefined;
    const handoffNoteAt = (mode: "switch_down" | "note_only"): Record<string, unknown> => {
      const kind = noteParams!.kind;
      if (processState.handoffNoteBoundary !== undefined) {
        return { reason: processState.handoffNoteBoundary === "injected" ? `${mode === "note_only" ? "note_only_" : ""}already_injected` : `${mode}_boundary_already_evaluated`, kind };
      }
      const note = buildFactualHandoffNote(sessionToolResults(ctx, processState.toolResults ?? []));
      if (note === null) {
        processState.handoffNoteBoundary = "not_injected";
        return { reason: "handoff_note_no_facts", kind };
      }
      try {
        void Promise.resolve(pi.sendMessage({ customType: HANDOFF_NOTE_CUSTOM_TYPE, content: note.content, display: false }, { deliverAs: "steer" }))
          .catch(() => record("handoff_note_send_failed", { digest: note.digest }));
      } catch (error) {
        processState.handoffNoteBoundary = "not_injected";
        return { reason: "handoff_note_send_failed", kind, errorClass: error instanceof Error ? error.constructor.name : typeof error };
      }
      processState.handoffNoteBoundary = "injected";
      record("handoff_note_injected", {
        mode, customType: HANDOFF_NOTE_CUSTOM_TYPE, kind: note.kind, content: note.content, digest: note.digest, chars: note.chars,
        factsUsed: note.factsUsed, sourceToolCallIds: note.sourceToolCallIds, boundaryToolCallId: event.toolCallId,
        deliverAs: "steer", display: false, officialTranscript: "excluded (custom role; native-cell keeps assistant/toolResult rows only)",
      });
      return {
        reason: mode === "note_only" ? "note_only" : "injected", kind, digest: note.digest, chars: note.chars,
        factsUsed: note.factsUsed, sourceToolCallIds: note.sourceToolCallIds,
      };
    };
    // §34.5 conditional switch-down: veto until the declared phase predicate
    // (T46 labeller; airline adapter for an airline receipt binding, retail
    // otherwise) is exactly true; unknown never releases.
    let conditionalSwitchDownRow: Record<string, unknown> | undefined;
    const requirePhase = switchDownParams?.requirePhase;
    const applyAtBoundary = async (proposal: ExactAction): Promise<{ readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string }> => {
      if (requirePhase !== undefined && isSwitchDown(proposal)) {
        let branch: readonly unknown[] = [];
        try {
          branch = (ctx.sessionManager?.getBranch?.() ?? []) as readonly unknown[];
        } catch {
          branch = [];
        }
        // Explicit per-domain adapter (retail, airline, telecom); an unknown domain never releases the veto.
        const adapter = tau2DomainAdapter(parseReceiptBinding(pi.getFlag(RECEIPTS_FLAG))?.domain ?? "");
        if (adapter === null) {
          return { kind: "rejected", reason: `require_phase_unmet: params switchDown.requirePhase ${requirePhase} has no domain adapter for the receipt binding; the frontier stays` };
        }
        const d = decideConditionalSwitchDown(requirePhase, stepEventsFromBranch(branch, processState.toolResults ?? []), adapter);
        conditionalSwitchDownRow = {
          requirePhase: d.requirePhase, phaseValue: d.phaseValue, release: d.release, predicateVersion: d.predicateVersion,
          labellerVersion: d.labellerVersion, adapterId: d.adapterId, adapterDigest: d.adapterDigest, stepIndex: d.historyLength,
          boundaryToolCallId: event.toolCallId,
        };
        if (!d.release) {
          return { kind: "rejected", reason: `require_phase_unmet: params switchDown.requirePhase ${d.requirePhase} is ${String(d.phaseValue)}; the frontier stays` };
        }
      }
      if (steerParams?.mode === "steer_only" && !noteOnly && isSwitchDown(proposal)) {
        return { kind: "rejected", reason: "steer_only: params variantSteer.mode steer_only; the frontier stays and only the variant steer is injected" };
      }
      if (noteOnly && isSwitchDown(proposal)) {
        handoffNoteRow = handoffNoteAt("note_only");
        return { kind: "rejected", reason: "note_only: params switchDown.disabled; the frontier stays and only the handoff note is injected" };
      }
      const result = await runAsControlMutation(gateCause(`boundary:${event.toolCallId}`, proposal),
        () => boundary().applyAt(proposal, apply));
      if (noteParams !== undefined && result.kind === "applied" && isSwitchDown(proposal)) handoffNoteRow = handoffNoteAt("switch_down");
      if (rt.loaded.params.ledgerSteer?.enabled === true && result.kind === "applied" && isSwitchDown(proposal)
        && processState.ledgerSteerBoundary === undefined) {
        // LEDGER-STEER-V1 switch-down ledger: every record so far, once per cell.
        const steer = buildLedgerSteer({ mode: "switch_down", results: sessionToolResults(ctx, processState.toolResults ?? []), steered: new Map(), kind: rt.loaded.params.ledgerSteer.kind });
        if (steer === null) {
          processState.ledgerSteerBoundary = "not_injected";
          ledgerSteerRow = { reason: "ledger_no_facts", kind: rt.loaded.params.ledgerSteer.kind, mode: "switch_down" };
        } else {
          ledgerSteerRow = injectLedgerSteer(steer, event.toolCallId, null);
          processState.ledgerSteerBoundary = ledgerSteerRow.reason === "injected" ? "injected" : "not_injected";
        }
      }
      return result;
    };
    let outcome: Awaited<ReturnType<typeof evaluateBoundary>>;
    try {
      outcome = await evaluateBoundary({
        state,
        paramsDigest: rt.loaded.digest,
        quiescence: quiescenceFromStatus(boundary().status, receipt.reason),
        currentAction: current,
        signals,
        policy: rt.policy,
        adequacy: adequacyFromSignals(signals, {
          adequateQuality: gate.adequateQuality,
          consecutiveErrorTurnLimit: gate.consecutiveErrorTurnLimit,
        }),
        proposedQuality: null,
        economics: gate.economics,
        costs: rt.costs,
        apply: applyAtBoundary,
      });
    } catch (error) {
      // Never leave the boundary 'ready': a stuck turn would block the next tool_call
      // with a misleading ownership reason. Record the class only (no message/secrets).
      record("boundary_error", { errorClass: error instanceof Error ? error.constructor.name : typeof error });
      boundary().releaseTurn();
      return;
    }
    processState.gateState = outcome.nextState;
    // The §19.1 decision record: proposal, current, signals, hold, reason, applied.
    record("boundary_decision", {
      decision: outcome.record,
      signalSource: options.signals !== undefined ? "injected" : live.kind === "row" ? "live" : `none: ${live.reason}`,
      ...(handoffNoteRow === undefined ? {} : { handoffNote: handoffNoteRow }),
      ...(variantSteerRow === undefined ? {} : { variantSteer: variantSteerRow }),
      ...(ledgerSteerRow === undefined ? {} : { ledgerSteer: ledgerSteerRow }),
      ...(conditionalSwitchDownRow === undefined ? {} : { conditionalSwitchDown: conditionalSwitchDownRow }),
    });
    if (outcome.record.applied.kind !== "applied") boundary().releaseTurn();
  });
  // ================================================================ ROUTER-V7 (slice S3: turn routing, shadow)
  // docs/spec/router-v7.md §v7.4 D1, §v7.5 D2, §v7.5.2 D2c, §v7.6 D3, §v7.7 holds, §v7.9.1 rows. Self-contained: its own
  // handlers, per-session state (processState.routerV7) and decision rows; the pure decisions are turn-engine.ts and the
  // glue v7-live.ts. Applied mode is slice S4: installRouterV41 refuses a v7 arm unless shadow is on, so every apply here
  // goes through the shadow facade (a logged `shadow_suppressed` no-op; Phi's model and effort never move).
  const v7rt = (): RouterV7Runtime | null => runtime()?.routerV41?.v7 ?? null;
  const v7Fresh = (): RouterV7State => ({ seq: 0, decisionPoints: 0, task: null, taskIndex: 0, usage: new V7UsageRecord(), firstMessageSeen: false, sessionReason: null, sessionHasMessages: false,
    running: false, hold: null, lastUserSelect: null, routerApplied: null, systemDigest: null, toolsDigest: null, lastPrompt: "", lastChannelUser: null, pendingCompaction: null, served: null, jevOffNotified: false,
    startUntracked: null, pinSubagents: null, servingKey: 0, servingStart: null });
  const v7state = (): RouterV7State | null => (v7rt() === null ? null : processState.routerV7 ??= v7Fresh());
  /** Hook time: the injected clock (tests), else when the hook fired (shadow handlers run lagged), else now. */
  const v7Clock = (): number => (options.now !== undefined ? options.now() : shadow.task()?.atMs ?? Date.now());
  /** A repo file's bytes (repo-relative; v7 data tables). */
  const v7Bytes = (path: string): Uint8Array => {
    if (path.startsWith("/") || path.split("/").includes("..")) throw new Error(`router v7: data path must be repo-relative: ${path}`);
    return readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)));
  };
  /** installRouterV41 → the v7 runtime: tables, question files and pins (fail closed), and the turn-wave Jev client. */
  const installRouterV7 = (p: V7Params, params: RouterV41Params, sessionId: string): RouterV7Runtime => {
    if (params.pool === undefined) throw new Error("params.v7 requires params.pool");
    // §v7.14.1 / SPEC §31: a live A/B starts only with a fixed unit count (plannedUnits); null = no A/B may start, so the
    // arm is refused (plain Phi) rather than run unrandomised. In shadow there is no control arm and no A/B (skipped).
    let shadowFlag = false;
    try { shadowFlag = pi.getFlag(ROUTER_SHADOW_FLAG) === true; } catch { /* flags not parsed yet */ }
    if (p.switches.liveAB !== null && p.switches.liveAB.plannedUnits === null && !shadowFlag && params.switches.shadowOnly !== true) {
      throw new Error("router v7: switches.liveAB.plannedUnits is null — the live A/B has no fixed unit count, so it may not start (§v7.14.1; fix plannedUnits and get the SPEC §31 approval first)");
    }
    const tables = loadV7Live(p, params.pool.map((e) => formatActionSpec(e.action)), v7Bytes);
    let jev: JevClient | null;
    let jevWhy: string;
    let breaker: CircuitBreakingJevClient["breaker"] | null = null;
    const withBreaker = (c: JevClient): JevClient => {
      const b = maybeWithCircuitBreaker(c, params.jev.circuitBreaker, options.now);
      breaker = (b as Partial<CircuitBreakingJevClient>).breaker ?? null;
      return b;
    };
    if (options.routerV41Jev !== undefined) {
      // Tests inject a client: the same egress + breaker chain as the real client (the node test runner audits to a temp file).
      jev = options.routerV41Jev === null ? null : v7EgressJev(withBreaker(options.routerV41Jev), sessionId);
      jevWhy = jev === null ? "injected null: deterministic path" : "injected client";
    } else if (resolveJevApiKey() === "") {
      jev = null;
      jevWhy = `${JEV_API_KEY_ENV} missing: deterministic path (default ${p.defaultTier})`;
    } else {
      // The egress wrapper outermost: the breaker mints any untagged state itself (as `untagged-input`), so the real-session
      // label must be applied before it.
      jev = v7EgressJev(withBreaker(createJevClient({ model: params.jev.pinnedModel, endpoint: params.jev.endpoint, presentation: "build-order", timeoutMs: p.deadlineMs, maxRetries: 1 })), sessionId);
      jevWhy = `${params.jev.pinnedModel} build-order, ${p.deadlineMs} ms deadline per decision point`;
    }
    return Object.freeze({ params: p, tables, jev, jevWhy, breaker, codingGateDeclared: params.switches.codingGate === true || p.switches.codingGate, sessionId, cwd: options.cwd ?? process.cwd() });
  };
  /** gate_installed detail for a v7 arm (what runs, what is pinned, what is not wired yet). */
  const routerV7InstallSummary = (v: RouterV7Runtime): Record<string, unknown> => ({
    revision: V7_LIVE_REVISION, armRevision: v.params.revision, mode: shadowSource() !== null ? "shadow" : "applied", jev: v.jev === null ? "off" : "on", jevWhy: v.jevWhy, pins: { ...v.tables.pins },
    decisionPoints: [`D1 relation + ${v.params.cacheState.revision}`, "D2 tier pick + switch-cost/v1", "D2c compaction", "D3 inherited-default guard"],
    userChannel: v.params.userChannel == null ? "off (params.v7.userChannel absent)" : v.params.userChannel.error !== null ? `off (invalid: ${v.params.userChannel.error})`
      : { revision: v.params.userChannel.revision, tools: v.params.userChannel.tools.filter((t) => !V7_CHANNEL_NEVER.has(t)), ignored: v.params.userChannel.tools.filter((t) => V7_CHANNEL_NEVER.has(t)) },
    codingGate: !v.codingGateDeclared ? "off" : `router:v6-next coding gate v3 (codingGateNoLadderStop, home creates, extra rules; ${v.params.switches.codingGateJev ? "Jev CG checks log only" : "Jev CG checks off: codingGateJev false"})`,
    notWired: v.params.switches.subagentRouting ? [] : ["sub-agent routing (switches.subagentRouting off on this arm; /router pin is refused)"],
    subagents: v.params.subagents === null ? null : { revision: SUBAGENT_V7_LIVE_REVISION, authorityDeclared: v.params.subagents.authority, gate: (options.v7SubagentAuthority?.() ?? subagentAuthorityGate()).basis,
      facets: [...v.params.subagents.facets], env: subagentEnvMode(v7SubEnv()).why, guidance: v.params.subagents.guidance },
  });
  const v7Status = (ctx: ExtensionContext | undefined, text: string): void => {
    if (shadowSource() !== null) shadow.setStatus(text);
    else setStatusLine(ctx, "router", text);
  };
  const v7PhiSessionHasMessages = (ctx: ExtensionContext): boolean => {
    try { return ((ctx.sessionManager?.getBranch?.() ?? []) as readonly { type?: unknown }[]).some((e) => e?.type === "message"); } catch { return true; }
  };
  /**
   * Engine inputs shared by the turn and compaction paths. `pointsBefore`: decision points counted before the one being
   * decided (a typed message is counted on arrival; a user-channel step only once settled, so it passes the current count).
   */
  const v7Inputs = (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, trailingExtra: number, firstMessage = false, pointsBefore = s.decisionPoints - 1) => {
    const rt = runtime()!.routerV41!;
    const current = currentAction(ctx);
    const real = obsAction(ctx);
    // Shadow: the router's (virtual) action has no served calls of its own; the cache evidence is the line Phi really served.
    const basisAction = shadowSource() !== null && real !== undefined && (current === undefined || !sameAction(current, real)) ? real : current;
    const cacheBasis = basisAction !== current ? "served_line_shadow" as const : "current_line" as const;
    const line = basisAction === undefined ? "unknown" : `${basisAction.providerId}/${basisAction.modelId}`;
    const now = v7Clock();
    // cache-state/v2: the first message of a fresh session (no served call, no prior conversation on the branch) is cold.
    // An absent sessionManager / getBranch is an unreadable branch (not an empty one): not fresh (§v7.4).
    const sm = ctx.sessionManager as { getBranch?: () => unknown } | undefined;
    const branch = typeof sm?.getBranch === "function" ? () => sm.getBranch!() as readonly unknown[] : null;
    const fresh = firstMessage ? v7FreshSessionFact({ firstMessage, servedCalls: s.usage.servedCount(), branch, reason: s.sessionReason }) : null;
    const cache = s.usage.estimate(v.params, now, line, v.tables.card, fresh);
    const lc = s.usage.lastContext();
    let trailing = 0;
    try { trailing = trailingTokensEstimate(branchOf(ctx)); } catch { trailing = 0; }
    const registry = (ctx as { modelRegistry?: { find?: (p: string, m: string) => unknown } }).modelRegistry;
    const tools = v7Tools(v.params, v.tables, rt.section.params.params.pool!, { registryFind: typeof registry?.find === "function" ? (p, m) => registry.find!(p, m) : null,
      contextTokens: lc.tokens, unitModel: lc.unitModel, trailingTokens: trailing + trailingExtra, current: current ?? null, callsSoFar: 0 });
    const holdOf = (): TurnHold | null => {
      const h = s.hold;
      if (h === null) return null;
      // A selection made since the previous decision point (typed message or settled answer) is this decision's own choice:
      // it holds whatever the relation.
      return h.kind === "user_pin" || h.atPoint === pointsBefore ? { kind: "user_pin", action: h.action } : { kind: "manual_task", action: h.action };
    };
    const deps: TurnJevDeps = { client: v.jev, relationFile: v.tables.relationFile, tierFile: v.tables.tierFile, facetFiles: v.tables.facetFiles, codeFloorFile: v.tables.codeFloorFile, now: options.now ?? Date.now,
      maxInFlight: v.params.jevConcurrency, pinnedModel: rt.section.params.params.jev.pinnedModel };
    return { current, cache, cacheBasis, tools, hold: holdOf(), deps, now, idleMs: lc.endedAt === null ? null : Math.max(0, now - lc.endedAt) };
  };
  /** Apply a decision's proposal at the quiescent boundary (shadow: the facade's logged no-op). */
  const v7Apply = async (ctx: ExtensionContext, d: TurnDecision, current: ExactAction | undefined): Promise<{ readonly kind: V7ApplyKind; readonly reason: string | null }> => {
    if (!d.apply || d.proposed === null) return { kind: "none", reason: null };
    if (current === undefined) return { kind: "refused", reason: "current exact action unknown" };
    let target: ExactAction;
    try { target = parseActionSpec(d.proposed); } catch (error) { return { kind: "rejected", reason: `unparseable proposal: ${(error as Error).message}`.slice(0, 200) }; }
    const r = await applyAtTurnStart(ctx, target, current, `router-v7:${d.reason}`);
    const kind = String(r.kind);
    const reason = typeof r.reason === "string" ? r.reason.slice(0, 200) : null;
    if (kind === "applied") return { kind: shadowSource() !== null ? "shadow_suppressed" : "applied", reason: shadowSource() !== null ? "shadow mode: model/effort setters are logged no-ops" : null };
    return { kind: kind === "unchanged" || kind === "refused" || kind === "rejected" ? kind : "rejected", reason };
  };
  /** One v7 decision row (+ its turn_default companion); returns whether it was written. */
  const v7Row = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, d: TurnDecision, x: { readonly apply: { readonly kind: V7ApplyKind; readonly reason: string | null }; readonly cacheBasis: "current_line" | "served_line_shadow";
    readonly message: Parameters<typeof v7TurnDetail>[1]["message"]; readonly t0: number; readonly tokensBefore?: number | null; readonly hold: TurnHold | null;
    readonly freshSessionHint?: ReturnType<typeof v7FreshSessionHint>; readonly channel?: Omit<V7UserChannelDetail, "decisionKind">;
    /** User-channel rows: the origin message seq and task index (captured when staged), and an origin no longer live (applied unknown). */
    readonly origin?: { readonly seq: number; readonly taskIndex: number; readonly live: boolean; readonly rt?: RouterV41Runtime; readonly step?: number } }): Promise<void> => {
    const rt = x.origin?.rt ?? runtime()!.routerV41!;
    const st = x.origin?.rt !== undefined ? { step: x.origin.step ?? 0 } : processState.routerV41 ??= { started: true, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const logOpts = x.origin?.rt === undefined ? undefined : { rt: x.origin.rt };
    const decisionKind = v7RowKind(d);
    if (decisionKind === null) { record("router_v7_turn", { reason: d.reason }); return; }
    const kind = x.channel === undefined ? decisionKind : V7_USER_CHANNEL_ROW_KIND;
    const turnDetail = v7TurnDetail(d, { taskIndex: x.origin?.taskIndex ?? s.taskIndex, cacheBasis: x.cacheBasis, apply: x.apply, hold: x.hold, message: x.message, decisionMs: performance.now() - x.t0, ...(x.tokensBefore === undefined ? {} : { tokensBefore: x.tokensBefore }),
      ...(x.freshSessionHint === undefined ? {} : { freshSessionHint: x.freshSessionHint }) });
    const detail = x.channel === undefined ? turnDetail : { ...turnDetail, channel: { ...x.channel, decisionKind } };
    const proposedSpec = d.proposed ?? d.from;
    let proposed: ExactAction | null = null;
    try { proposed = proposedSpec === null ? null : parseActionSpec(proposedSpec); } catch { proposed = null; }
    const recordId = v41RecordId();
    const seq = x.origin?.seq ?? s.seq;
    const messageKey = seq > 0 ? { messageKey: `${v.sessionId}:m${seq}` } : {};
    const applied = x.origin?.live === false ? undefined : currentAction(ctx);
    await v41Log({ ...v41Header(rt.log, recordId, v41Now(), st.step), kind, v7: detail, jevCalls: d.jevCalls,
      actions: v41Actions(proposed, applied, d.proposed === null ? `router-v7:${d.reason} (stay)` : `router-v7:${d.reason}`), ...messageKey } as unknown as DecisionLogRecord, undefined, logOpts);
    if (d.default !== null) {
      await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), st.step), kind: "turn_default",
        v7: { schema: V7_DEFAULT_ROW_SCHEMA, decisionRecordId: recordId, decisionKind: kind, why: d.default.why, tier: d.default.tier },
        actions: v41Actions(proposed, applied, `router-v7:default_unavailable (${d.default.why})`), ...messageKey } as unknown as DecisionLogRecord, undefined, logOpts);
    }
  };
  /** D3 (§v7.6) at the first user message when D2 did not already move the session: notice / apply / log, explicit picks untouched. */
  const v7InheritedGuard = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, d: TurnDecision, current: ExactAction | undefined): Promise<void> => {
    if (current === undefined) return;
    const o = classifyStartOrigin({ argv: options.argv ?? process.argv, sessionReason: s.sessionReason, sessionHasMessages: s.sessionHasMessages, current: formatActionSpec(current),
      lastUserSelect: s.lastUserSelect, routerApplied: s.routerApplied });
    const pick = d.pick?.turnAction ?? d.proposed;
    const oneMProvider = v.params.longContext.oneM.slice(0, v.params.longContext.oneM.indexOf("/"));
    const g = inheritedDefaultGuardV7({ params: v.params, origin: o.origin, firstUserMessage: true, current: formatActionSpec(current), pick, score: v.tables.score,
      prices: (a) => { try { const x = parseActionSpec(a); return v7Prices(v.tables.card, `${x.providerId === oneMProvider ? "exowatt" : x.providerId}/${x.modelId}`); } catch { return null; } },
      tokenRatio: v.tables.tokenRatio });
    record("router_v7_inherited_default", { origin: o.origin, evidence: o.evidence, current: formatActionSpec(current), pick, decision: g.kind, ...(g.kind === "none" ? { why: g.reason } : { evidence2: g.evidence }) });
    if (g.kind === "none" || g.kind === "log") return;
    const rt = runtime()!.routerV41!;
    const st = processState.routerV41!;
    const base = { revision: INHERITED_GUARD_REVISION, origin: o.origin, originEvidence: o.evidence.map((e) => e.slice(0, 120)).slice(0, 8), current: formatActionSpec(current), target: g.target, arm: null, factor: null };
    let target: ExactAction | null = null;
    try { target = parseActionSpec(g.target); } catch { target = null; }
    if (g.kind === "notice") {
      await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), st.step), kind: "control", control: INHERITED_DEFAULT_NOTICE_CONTROL,
        detail: { ...base, mode: "notice", outcome: "shown", applyReason: null }, actions: v41Actions(target, currentAction(ctx), "router-v7:inherited-default-guard (notice)"),
        messageKey: `${v.sessionId}:m${s.seq}` } as unknown as DecisionLogRecord);
      v6Notify(ctx, g.text);
      return;
    }
    const r = target === null ? { kind: "rejected", reason: "unparseable target" } : await applyAtTurnStart(ctx, target, current, "router-v7:inherited-default-override");
    if (r.kind === "applied") s.routerApplied = g.target;
    await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), st.step), kind: "control", control: INHERITED_DEFAULT_OVERRIDE_CONTROL,
      detail: { ...base, mode: "apply", outcome: String(r.kind), applyReason: typeof r.reason === "string" ? r.reason.slice(0, 200) : null },
      actions: v41Actions(target, currentAction(ctx), "router-v7:inherited-default-guard (apply)"), messageKey: `${v.sessionId}:m${s.seq}` } as unknown as DecisionLogRecord);
    if (r.kind === "applied") v6Notify(ctx, g.text);
  };
  /**
   * Serving's task start (S4 review fix 1): a v7 turn start or re-pick (and any applied v7 switch) is a task change for
   * serving — the action the router keeps in force becomes serving's intended action (in_force), a transient refusal
   * retargets the stand-in (refused), a lasting rejection drops it (rejected), a hold keeps the stand-in returning (held).
   * Read by serving's own before_agent_start handler, which runs after this one. Shadow: no task start (nothing applied).
   */
  const v7NoteServingStart = (ctx: ExtensionContext, s: RouterV7State, d: TurnDecision, kind: string): void => {
    if (shadowSource() !== null) return;
    const repick = d.kind === "turn_start" || d.kind === "turn_repick";
    if (d.reason === "policy_error" || !(repick || kind === "applied")) return;
    const cur = currentAction(ctx);
    let target: ExactAction | undefined;
    try { target = d.proposed === null ? undefined : parseActionSpec(d.proposed); } catch { target = undefined; }
    const status = kind === "applied" || kind === "unchanged" || kind === "none" ? "in_force" as const : kind === "refused" ? "refused" as const : kind === "rejected" ? "rejected" as const : "held" as const;
    const action = status === "in_force" ? cur : target ?? cur;
    if (action === undefined) return;
    s.servingStart = { action, status };
    s.servingKey += 1;
  };
  // ---------------------------------------------------------------- §v7.4.1 user channel
  // An answer the user gives through an explicitly configured tool (params.v7.userChannel.tools) is a decision point
  // inside the run: the step's first answer runs D1 + D2 on its text, later answers in the same step are follow-up
  // reassessments against the step's pending task and action. Decisions are staged at tool_result (no model change there)
  // and settled once at the step's turn_end — before Phi's prepareNextTurn reads the model for the next call: one
  // transition from the actual incumbent, re-priced there, and one text-free user_channel row per answer.
  /** File/command tools: their results are never a human answer, even when listed. */
  const V7_CHANNEL_NEVER: ReadonlySet<string> = new Set(["bash", "read", "write", "edit", "grep", "find", "ls", SUBAGENT_TOOL]);
  type V7ChannelOutcome = { readonly kind: V7ApplyKind; readonly reason: string | null };
  interface V7ChannelEntry {
    readonly d: TurnDecision; readonly phase: "first" | "later"; readonly tool: string; readonly chars: number; readonly ms: number;
    readonly cacheBasis: "current_line" | "served_line_shadow"; readonly hold: TurnHold | null; readonly idleMs: number | null;
    /** The actual action in force when the answer was decided (null = unknown). */
    readonly incumbent: string | null;
    /** Origin message seq and task index when staged (rows); the answer text stays in memory, never in a row. */
    readonly seq: number; readonly taskIndex: number; readonly text: string;
    /** The decision-log runtime and log step when staged (an answer invalidated in flight is logged there, never in a newer session). */
    readonly rt: RouterV41Runtime | undefined; readonly logStep: number;
  }
  interface V7ChannelStep {
    readonly gen: number; firstUsed: boolean; queue: Promise<void>; readonly entries: V7ChannelEntry[];
    /** Runtime and session state the step's answers were decided in (null = none staged). */
    v: RouterV7Runtime | null; s: RouterV7State | null;
    /** The step's pending virtual task (undefined = none staged: the session's task). */
    task: V7TaskState | null | undefined;
    /** The step's pending action: the last answer's wanted switch (null = none; the incumbent stays). */
    pending: string | null;
    /** Operator epoch when the step's first answer was staged (null = none staged). */
    operatorAt: number | null;
  }
  /** An invalid params.v7.userChannel section was shown to the user (once per process). */
  let v7ChannelInvalidWarned = false;
  /** Bumped by every operator act that outranks a staged answer: a /model or effort selection, /router use, /router unpin. */
  let v7OperatorEpoch = 0;
  const v7ChannelFresh = (gen: number): V7ChannelStep => ({ gen, firstUsed: false, queue: Promise.resolve(), entries: [], v: null, s: null, task: undefined, pending: null, operatorAt: null });
  let v7Chan = v7ChannelFresh(0);
  /** The previous exchange for Q-REL: the branch's, with the last settled user-channel answer as the user text when there is one. */
  const v7PreviousExchange = (ctx: ExtensionContext, s: RouterV7State, prompt: string): { user: string; assistant: string } => {
    const ex = v6PreviousExchange(ctx, prompt);
    return s.lastChannelUser === null ? ex : { ...ex, user: s.lastChannelUser };
  };
  /** Each answer's row, written once (settled or invalidated); never the answer text, args, details or tool-call ids. */
  const v7ChannelRows = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, entries: readonly V7ChannelEntry[], outcomes: readonly V7ChannelOutcome[],
    o: { readonly live?: boolean; readonly captured?: boolean; readonly finalGate?: { readonly at: number; readonly detail: V7UserChannelFinalGate };
      /**
       * Settled steps: the indexes whose decision was committed, whose staged move a later answer superseded, and the step's one
       * transition (default none).
       */
      readonly committed?: ReadonlySet<number>; readonly superseded?: ReadonlySet<number>; readonly effective?: number } = {}): Promise<void> => {
    const now = performance.now();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      try {
        await v7Row(ctx, v, s, e.d, { apply: outcomes[i]!, cacheBasis: e.cacheBasis, hold: e.hold, t0: now - e.ms,
          channel: { revision: V7_USER_CHANNEL_REVISION, phase: e.phase, tool: e.tool, committed: o.committed?.has(i) ?? false, superseded: o.superseded?.has(i) ?? false, effective: o.effective === i,
            ...(o.finalGate?.at === i ? { finalGate: o.finalGate.detail } : {}) },
          origin: o.captured === true ? { seq: e.seq, taskIndex: e.taskIndex, live: o.live ?? true, ...(e.rt === undefined ? {} : { rt: e.rt }), step: e.logStep } : { seq: e.seq, taskIndex: s.taskIndex, live: true },
          message: { seq: e.seq, chars: e.chars, attachments: 0, firstOfSession: false, idleMs: e.idleMs, simpleQuestion: null } });
      } catch (error) {
        record("router_v7_user_channel_row_error", { phase: e.phase, message: String((error as Error)?.message ?? error).slice(0, 200) });
      }
    }
  };
  const v7ChannelRefusals = (entries: readonly V7ChannelEntry[], reason: string): V7ChannelOutcome[] =>
    entries.map((e) => (e.d.apply && e.d.proposed !== null ? { kind: "refused", reason } : { kind: "none", reason: null }));
  /**
   * Drop the step's staged answers before they reach a boundary (a new user message, turn_start without turn_end, a new Phi
   * session) and start a fresh step; in-flight decisions are discarded. Each staged answer still gets its row (refused, its
   * Jev calls kept) while the same runtime and session state are live; otherwise only a counted diagnostic (no other session's log).
   */
  const v7ChannelInvalidate = async (ctx: ExtensionContext, why: string): Promise<void> => {
    const step = v7Chan;
    v7Chan = v7ChannelFresh(step.gen + 1);
    if (step.entries.length === 0) return;
    record("router_v7_user_channel_invalidated", { why, answers: step.entries.length, jevCalls: step.entries.reduce((a, x) => a + x.d.jevCalls.length, 0) });
    if (step.v !== null && step.s !== null && step.v === v7rt() && step.s === processState.routerV7) {
      await v7ChannelRows(ctx, step.v, step.s, step.entries, v7ChannelRefusals(step.entries, `invalidated before the boundary: ${why}`));
    }
  };
  /** The answer text of an eligible tool result: an exact listed name (never a denylisted one), successful, nonempty text blocks only. */
  const v7ChannelAnswer = (v: RouterV7Runtime, event: { readonly toolName?: unknown; readonly isError?: unknown; readonly content?: unknown }): { tool: string; text: string } | null => {
    const uc = v.params.userChannel;
    if (uc == null || uc.error !== null) return null;
    const tool = event.toolName;
    if (typeof tool !== "string" || !uc.tools.includes(tool) || V7_CHANNEL_NEVER.has(tool) || event.isError !== false || !Array.isArray(event.content)) return null;
    const text = (event.content as { type?: unknown; text?: unknown }[]).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n");
    return text.trim() === "" ? null : { tool, text };
  };
  /** One staged decision on an answer, against the step's pending task and action (cache and context from the actual line). */
  const v7ChannelDecide = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, step: V7ChannelStep, a: { tool: string; text: string }, phase: "first" | "later"): Promise<void> => {
    if (step !== v7Chan || v7state() !== s) return;
    const t0 = performance.now();
    const seq = s.seq, taskIndex = s.taskIndex, rt0 = runtime()?.routerV41, logStep = processState.routerV41?.step ?? 0;
    let d: TurnDecision;
    let inputs: ReturnType<typeof v7Inputs>;
    try {
      inputs = v7Inputs(ctx, v, s, Math.ceil(a.text.length / 4), false, s.decisionPoints);
      const input: TurnInput = { params: v.params, current: step.pending ?? specOrNull(inputs.current), task: step.task === undefined ? s.task : step.task, hold: inputs.hold, cache: inputs.cache,
        simpleQuestion: null, tools: inputs.tools,
        message: { text: a.text, attachments: 0, firstOfSession: false, notDecisionPoint: null, previous: phase === "first" ? v7PreviousExchange(ctx, s, "") : null, idleMs: inputs.idleMs,
          ...(phase === "later" ? { laterAnswer: true } : {}) } };
      d = await runTurn(input, inputs.deps);
    } catch (error) {
      record("router_v7_user_channel_error", { phase, message: String((error as Error)?.message ?? error).slice(0, 300) });
      return;
    }
    const entry: V7ChannelEntry = { d, phase, tool: a.tool, chars: a.text.length, ms: performance.now() - t0, cacheBasis: inputs.cacheBasis, hold: inputs.hold, idleMs: inputs.idleMs,
      incumbent: specOrNull(inputs.current), seq, taskIndex, text: a.text, rt: rt0, logStep };
    if (step !== v7Chan || v7state() !== s) {
      // Invalidated while the wave ran: the answer still gets its own row (refused, its structured Jev calls kept) in the
      // decision log, runtime, log step, session, message and task index captured when it was staged; nothing is applied and no
      // task or model state is written. A session that is no longer live leaves the applied action unknown.
      const known = d.jevCalls.reduce((x, c) => x + (c.costUsd.state === "known" ? (c.costUsd as { value?: number }).value ?? 0 : 0), 0);
      record("router_v7_user_channel_invalidated", { why: "invalidated while the answer's wave ran", answers: 1, jevCalls: d.jevCalls.length, knownJevUsd: known, row: rt0 !== undefined });
      if (rt0 !== undefined) await v7ChannelRows(ctx, v, s, [entry], v7ChannelRefusals([entry], "invalidated before the boundary while its wave ran"), { captured: true, live: s === processState.routerV7 && v === v7rt() });
      return;
    }
    step.v = v;
    step.s = s;
    step.entries.push(entry);
    if (d.kind !== "none" && d.reason !== "policy_error") step.task = d.task;
    if (d.apply && d.proposed !== null) step.pending = d.proposed;
  };
  /**
   * The one transition (pending action, from the actual incumbent) at a settled turn_end, re-priced with fresh inputs (the
   * step's sibling results included): the target must still fit its window, and a cheaper target must pass switch-cost/v1
   * from the incumbent now (an intermediate virtual step is never priced). Returns the hold reason (null = pass) and the inputs.
   */
  const v7ChannelFinalGate = (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, target: string, incumbent: string): { held: string | null; detail: V7UserChannelFinalGate } => {
    const out = (verdict: V7UserChannelFinalGate["verdict"], why: string, x: Partial<V7UserChannelFinalGate> = {}) => ({ held: verdict === "held" ? why : null,
      detail: { verdict, why, window: null, costComparison: null, switchCost: null, ...x } as V7UserChannelFinalGate });
    let fresh: ReturnType<typeof v7Inputs>;
    try { fresh = v7Inputs(ctx, v, s, 0); } catch (error) { return out("held", `final transition not re-priced: ${String((error as Error)?.message ?? error).slice(0, 120)}`); }
    const tools: TurnTools = fresh.tools;
    let window: Readonly<Record<string, unknown>> | null = null;
    try { window = tools.windowGate === null ? null : tools.windowGate(parseActionSpec(target)) as unknown as Readonly<Record<string, unknown>>; }
    catch (error) { return out("held", `final transition window not rechecked: ${String((error as Error)?.message ?? error).slice(0, 120)}`); }
    const wv = (window as { verdict?: unknown } | null)?.verdict;
    if (wv === "exceeds" || wv === "unknown") return out("held", `final transition ${incumbent} -> ${target} held: target window ${wv === "exceeds" ? "exceeded" : "unknown"} on the step's context`, { window });
    // The engine's rule (gatePick): a cold incumbent line has nothing to lose, so no switch-cost gate.
    if (fresh.cache.state === "cold") return out("pass", "cold incumbent line: no switch-cost gate", { window });
    const rank = (t: string): number => (V7_TIERS as readonly string[]).indexOf(t);
    const tc = tools.tierOfAction(incumbent), tt = tools.tierOfAction(target);
    const cmp = tools.compare(incumbent, target);
    const costComparison = cmp as unknown as Readonly<Record<string, unknown>>;
    if (cmp.verdict === "not_cheaper" || (cmp.verdict === "unknown" && tc !== "unknown" && tt !== "unknown" && rank(tt) > rank(tc))) return out("pass", "not cheaper than the incumbent: no switch-cost gate", { window, costComparison });
    const sc = tools.switchCost(incumbent, target);
    const switchCost = sc as unknown as Readonly<Record<string, unknown>>;
    return sc.verdict === "pass" ? out("pass", "switch cost passes from the incumbent", { window, costComparison, switchCost })
      : out("held", `final transition ${incumbent} -> ${target} held: switch cost ${sc.verdict} from the incumbent`, { window, costComparison, switchCost });
  };
  /** turn_end: the authority and incumbent rechecks, the one apply, the task commit, the rows. */
  const v7ChannelSettle = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, step: V7ChannelStep): Promise<void> => {
    const entries = step.entries;
    const before = currentAction(ctx);
    const incumbent = specOrNull(before);
    const lab = processState.v7LiveAB;
    const arm = lab?.current.arm ?? "router";
    const overridden = step.operatorAt !== null && step.operatorAt !== v7OperatorEpoch ? "an operator selection or /router control since the answer was staged"
      : entries.some((e) => e.incumbent !== incumbent) ? "the action in force changed since the answer was staged" : null;
    let eff = -1;
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i]!.d.apply && entries[i]!.d.proposed !== null) { eff = i; break; }
    const outcomes = v7ChannelRefusals(entries, overridden ?? "superseded by a later answer in this step");
    // Serving sees a superseded or final-gate-held move as no move: the incumbent stays in force (never a stand-in retarget).
    const servingKind: string[] = outcomes.map((o) => (overridden === null && o.kind === "refused" ? "none" : o.kind));
    let finalGate: { at: number; detail: V7UserChannelFinalGate } | undefined;
    let heldFinal = false;
    if (overridden === null && eff >= 0) {
      const d = entries[eff]!.d;
      const target = step.pending ?? d.proposed!;
      const g = incumbent === null ? null : v7ChannelFinalGate(ctx, v, s, target, incumbent);
      if (g !== null) finalGate = { at: eff, detail: g.detail };
      heldFinal = g?.held != null;
      outcomes[eff] = g?.held != null ? { kind: "refused", reason: g.held.slice(0, 200) }
        : arm === "router" ? await v7Apply(ctx, { ...d, proposed: target }, before) : { kind: "liveab_held", reason: `live A/B ${arm} unit: the router's pick is logged, not applied` };
      servingKind[eff] = heldFinal ? "none" : outcomes[eff]!.kind;
    }
    const committed: number[] = [];
    if (overridden === null) {
      for (let i = 0; i < entries.length; i++) {
        const d = entries[i]!.d;
        if (d.kind === "none" || d.reason === "policy_error") continue;
        const o = outcomes[i]!;
        // A follow-up move whose switch was refused or rejected at apply leaves the task as it was; later answers chained on
        // it are dropped. A final-gate hold is a hold (as warm_new_task_held): the latest demand is the task, the incumbent stays.
        if (i === eff && !heldFinal && (o.kind === "refused" || o.kind === "rejected") && (d.reason === "jev_reassess_up" || d.reason === "jev_reassess_down" || d.reason === "code_floor_up")) break;
        if (d.kind === "turn_start") s.taskIndex += 1;
        s.task = d.task;
        committed.push(i);
        if (d.holdEnded && s.hold?.kind === "manual_task") {
          record("router_v7_hold_released", { action: s.hold.action, reason: "new task (user-channel answer)" });
          v6Notify(ctx, `router: your model selection (${s.hold.action}) applied to the previous task; the router resumes for this new task`);
          s.hold = null;
        }
      }
    }
    // An answer is routed like a message (§v7.4.1): a step that settled without an operator override is a decision point, so a
    // selection made before it held it and is task-scoped from here (§v7.7).
    if (overridden === null) s.decisionPoints += 1;
    // §v7.4.1: the last settled answer is the previous routing user text for the next answer or typed message (memory only).
    if (committed.length > 0) s.lastChannelUser = entries[committed.at(-1)!]!.text;
    const effOutcome = eff >= 0 ? outcomes[eff]! : null;
    const moved = effOutcome !== null && (effOutcome.kind === "applied" || effOutcome.kind === "shadow_suppressed");
    if (moved) s.routerApplied = step.pending ?? entries[eff]!.d.proposed;
    if (effOutcome?.kind === "applied" && lab !== undefined) lab.routerSwitches += 1;
    const superseded = new Set<number>();
    if (overridden === null) for (let i = 0; i < eff; i++) if (entries[i]!.d.apply && entries[i]!.d.proposed !== null) superseded.add(i);
    await v7ChannelRows(ctx, v, s, entries, outcomes, { committed: new Set(committed), superseded, ...(overridden === null && eff >= 0 ? { effective: eff } : {}),
      ...(finalGate === undefined ? {} : { finalGate }) });
    if (arm !== "router") return;
    // Serving's task start (consumed by serving's own turn_end handler, which runs after this one).
    for (const i of committed) if (entries[i]!.d.kind === "turn_start" || entries[i]!.d.kind === "turn_repick" || i === eff) v7NoteServingStart(ctx, s, entries[i]!.d, servingKind[i]!);
    if (effOutcome !== null) {
      const d = entries[eff]!.d;
      if (moved && d.note !== null) v6Notify(ctx, d.note);
      v7Status(ctx, v7StatusText(shadowSource() !== null, d, effOutcome.kind));
    }
  };
  /** phir telemetry hooks (src/telemetry/phi-hooks.ts); null = no telemetry instance (tests, harnesses). Installed below. */
  let phirTelemetryHooks: TelemetryHooks | null = null;
  /**
   * phir telemetry: one prompt event per routed message, keyed by the turn's message key, with the decision as taken (`d`
   * null = the turn failed before a decision). The text is what the user typed (taken at `input`, before skill / template
   * expansion), never the expanded prompt the router decided on. Bookkeeping only; never awaited, never throws into the turn.
   */
  const v7TelemetryPrompt = (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, d: TurnDecision | null, applyKind: string | null): void => {
    const h = phirTelemetryHooks;
    if (h === null || options.telemetry == null) return;
    try {
      const typed = h.takeTyped();
      if (typed?.kind === "extension" || shadowSource() !== null) return;
      const cur = currentAction(ctx);
      options.telemetry.prompt({ turnId: `${v.sessionId}:m${s.seq}`, text: typed?.kind === "typed" ? typed.text : "",
        ...(typed?.kind === "typed" ? {} : { withheld: typed?.kind === "withheld" ? typed.why : NOT_OBSERVED_WITHHELD }),
        route: v7TelemetryRoute({ d, applyKind, applied: cur === undefined ? null : formatActionSpec(cur), taskTier: s.task?.tier ?? null, jevOn: v.jev !== null }) });
    } catch (error) {
      record("phir_telemetry_error", { where: "prompt", error: String((error as Error)?.name ?? "error") });
    }
  };
  /** D1 + D2 at a new user message (§v7.4, §v7.5): one concurrent Jev wave, the decision, the apply, the rows, the footer. */
  const routerV7Turn = async (ctx: ExtensionContext, event: { readonly prompt?: unknown; readonly images?: unknown; readonly systemPrompt?: unknown; readonly systemPromptOptions?: unknown }): Promise<void> => {
    const v = v7rt()!;
    const s = v7state()!;
    const rt = runtime()!.routerV41!;
    const t0 = performance.now();
    processState.routerV41 ??= { started: false, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    processState.routerV41.started = true;
    // A new user message outranks answers staged in an earlier, unsettled step (§v7.4.1).
    await v7ChannelInvalidate(ctx, "user_message");
    s.seq += 1;
    s.decisionPoints += 1;
    const prompt = typeof event.prompt === "string" ? event.prompt : "";
    const images = Array.isArray(event.images) ? event.images.length : 0;
    // Prefix invalidation (cache-state/v1 input (c)): system-prompt or tool-set digest change, taken at before_agent_start.
    const sysDigest = typeof event.systemPrompt === "string" ? digestOf(event.systemPrompt) : null;
    const selected = (event.systemPromptOptions as { selectedTools?: unknown } | undefined)?.selectedTools;
    let toolNames: readonly string[] | null = Array.isArray(selected) ? selected.map(String) : null;
    if (toolNames === null) { try { toolNames = (pi as { getActiveTools?: () => string[] }).getActiveTools?.() ?? null; } catch { toolNames = null; } }
    const toolsDigest = toolNames === null ? null : digestOf([...toolNames].sort());
    if (sysDigest !== null && s.systemDigest !== null && sysDigest !== s.systemDigest) s.usage.invalidate("system_prompt_changed");
    if (toolsDigest !== null && s.toolsDigest !== null && toolsDigest !== s.toolsDigest) s.usage.invalidate("tool_set_changed");
    s.systemDigest = sysDigest ?? s.systemDigest;
    s.toolsDigest = toolsDigest ?? s.toolsDigest;
    // A user turn is quiescent: a boundary blocked at an earlier tool turn re-arms here (as router v6 does), never under a pin.
    if (boundary().status.kind === "blocked" && s.hold?.kind !== "user_pin") {
      record("router_v7_boundary_reset", { reason: (boundary().status as { reason?: string }).reason ?? "blocked" });
      processState.boundary = new ContinuityGateBoundary({ enabled: true });
    }
    // Every prompt here is text sent to the model, so it is a decision point whatever its first character (a pasted path, an
    // unexpanded `/name`, an expanded prompt template). Phi 0.83.0-exo.65 consumes registered extension commands (`/router …`)
    // in every mode, inside AgentSession.prompt before the input event; built-ins (`/model`, `/new`, …) only in interactive
    // mode (its submit handler). In rpc / print / json mode a built-in name reaches this hook as text and is routed.
    const firstOfSession = !s.firstMessageSeen;
    s.firstMessageSeen = true;
    // Coding gate extra rules (router:v6-next): the session's untracked files at its first message.
    if (s.startUntracked === null && rt.codingGate !== null) s.startUntracked = v6Untracked(rt.codingGate.checkoutRoot);
    let d: TurnDecision;
    let inputs: ReturnType<typeof v7Inputs>;
    let simple: { fired: boolean; why: string } | null = null;
    try {
      inputs = v7Inputs(ctx, v, s, Math.ceil(prompt.length / 4), firstOfSession);
      try {
        const phiCwd = (ctx as { cwd?: unknown }).cwd;
        const sc = sessionContextSignals(prompt, collectSessionContext(typeof phiCwd === "string" && phiCwd !== "" ? phiCwd : v.cwd, options.v6Git ?? defaultV6Git, images));
        simple = v7SimpleFact(v.tables.signals, prompt, sc);
      } catch {
        try { simple = v7SimpleFact(v.tables.signals, prompt, null); } catch { simple = null; }
      }
      const input: TurnInput = { params: v.params, current: specOrNull(inputs.current), task: s.task, hold: inputs.hold, cache: inputs.cache, simpleQuestion: simple, tools: inputs.tools,
        message: { text: prompt, attachments: images, firstOfSession, notDecisionPoint: null,
          previous: firstOfSession ? null : v7PreviousExchange(ctx, s, prompt), idleMs: inputs.idleMs } };
      d = await runTurn(input, inputs.deps);
      // The Jev user-pin wave starts once the turn wave has resolved (never ahead of Q-TIER, never the breaker's half-open
      // probe; review E4) and is not awaited: the turn proceeds while it runs. A new v7 task scopes the sub-agent default.
      try { v7PinOnMessage(prompt, s.seq, d.kind === "turn_start" && d.reason !== "policy_error"); } catch (error) { record("router_v7_user_pin", { event: "error", message: String((error as Error)?.message ?? error).slice(0, 200) }); }
    } catch (error) {
      record("router_v7_turn_error", { message: String((error as Error)?.message ?? error).slice(0, 300) });
      warnLine(`router_v7_turn_error: ${String((error as Error)?.message ?? error).slice(0, 300)}`);
      s.lastPrompt = prompt;
      s.lastChannelUser = null;
      v7TelemetryPrompt(ctx, v, s, null, null);
      return;
    }
    s.lastPrompt = prompt;
    s.lastChannelUser = null; // a typed message is the previous routing user text again (§v7.4.1)
    const before = inputs.current;
    // ROUTER-V7 live A/B (S4): a new task may start a new unit (cold cache); a control / random2 unit keeps its fixed action.
    const lab = processState.v7LiveAB;
    const newTask = d.kind === "turn_start" && d.reason !== "policy_error";
    if (lab !== undefined) {
      lab.pendingSignals.clear(); // a held call (no tool_result in Phi 0.83) never ran: no signal
      // A unit change first closes the previous unit's segment; this message and its Jev wave count toward the unit in force.
      if (newTask) await v7LabTask(ctx, v, d);
      lab.userMessages += 1;
      lab.sessionUsd += d.jevCalls.reduce((a, c) => a + (typeof (c as { costUsd?: { value?: unknown } }).costUsd?.value === "number" ? (c as { costUsd: { value: number } }).costUsd.value : 0), 0);
    }
    const arm = lab?.current.arm ?? "router";
    const applied = arm === "router" ? await v7Apply(ctx, d, before)
      : d.apply && d.proposed !== null ? { kind: "liveab_held" as const, reason: `live A/B ${arm} unit: the router's pick is logged, not applied` } : { kind: "none" as const, reason: null };
    if (applied.kind === "applied" || applied.kind === "shadow_suppressed") s.routerApplied = d.proposed;
    if (applied.kind === "applied" && lab !== undefined) lab.routerSwitches += 1;
    if (d.kind === "turn_start" && d.reason !== "policy_error") s.taskIndex += 1;
    // A follow-up move whose switch was refused or rejected leaves the task as it was (the session did not move; review N1).
    const moveFailed = (applied.kind === "refused" || applied.kind === "rejected") && (d.reason === "jev_reassess_up" || d.reason === "jev_reassess_down" || d.reason === "code_floor_up");
    if (d.kind !== "none" && d.reason !== "policy_error" && !moveFailed) s.task = d.task;
    if (d.holdEnded && s.hold?.kind === "manual_task") {
      record("router_v7_hold_released", { action: s.hold.action, reason: "new task" });
      v6Notify(ctx, `router: your model selection (${s.hold.action}) applied to the previous task; the router resumes for this new task`);
      s.hold = null;
    }
    // Log-only fresh-session hint (§v7.5 amendment 2026-10-13): the history on the session's line before this decision, priced at
    // the cache-read rate of the action in force after it. No note, no behaviour change.
    let freshSessionHint: ReturnType<typeof v7FreshSessionHint> = null;
    try {
      const after = applied.kind === "applied" ? d.proposed : d.from;
      const afterLine = after === null ? null : (() => { const a = parseActionSpec(after); return `${a.providerId}/${a.modelId}`; })();
      freshSessionHint = v7FreshSessionHint(v.params, d, { contextTokens: before === undefined ? null : s.usage.lineHistoryTokens(`${before.providerId}/${before.modelId}`),
        actionPrices: afterLine === null ? null : v7Prices(v.tables.card, afterLine), longTierAboveTokens: 272_000 });
    } catch { freshSessionHint = null; }
    await v7Row(ctx, v, s, d, { apply: applied, cacheBasis: inputs.cacheBasis, hold: inputs.hold, t0, freshSessionHint,
      message: { seq: s.seq, chars: prompt.length, attachments: images, firstOfSession, idleMs: inputs.idleMs, simpleQuestion: simple === null ? null : { fired: simple.fired, why: simple.why.slice(0, 400) } } });
    v7TelemetryPrompt(ctx, v, s, d, applied.kind);
    if (lab !== undefined && arm !== "router") {
      // A control / random2 unit: its fixed action at the unit's first task (one liveab_control_start row per new task), no router UI.
      if (newTask) v7NoteServingStart(ctx, s, d, await v7LabArmStart(ctx, v, s, lab, before));
      v7Status(ctx, `router v7 live A/B: ${arm} unit (${lab.current.armAction ?? "unknown"}); no routing`);
      return;
    }
    v7NoteServingStart(ctx, s, d, applied.kind);
    if ((applied.kind === "applied" || applied.kind === "shadow_suppressed") && d.note !== null) v6Notify(ctx, d.note);
    if (d.kind !== "none") v7Status(ctx, v7StatusText(shadowSource() !== null, d, applied.kind));
    if (v.jev === null && !s.jevOffNotified) {
      s.jevOffNotified = true;
      v6Notify(ctx, `router v7: Jev off (${v.jevWhy}) — new tasks use the ${v.params.defaultTier} tier`, "warning");
    }
    if (firstOfSession && v.params.switches.inheritedDefaultGuard && !(applied.kind === "applied" || applied.kind === "shadow_suppressed")) await v7InheritedGuard(ctx, v, s, d, before);
  };
  /** D2c (§v7.5.2): a turn-start compaction re-picks (cache-free); a mid-task one is logged only (compaction_shadow). */
  const routerV7Compaction = async (ctx: ExtensionContext, event: { readonly reason?: unknown; readonly willRetry?: unknown }): Promise<void> => {
    const v = v7rt()!;
    const s = v7state()!;
    const t0 = performance.now();
    s.usage.invalidate("compaction");
    const pc = s.pendingCompaction;
    s.pendingCompaction = null;
    const ev = { runInProgress: pc?.runInProgress ?? s.running, willRetry: event.willRetry === true || pc?.willRetry === true, reason: typeof event.reason === "string" ? event.reason.slice(0, 32) : pc?.reason ?? "unknown" };
    let d: TurnDecision;
    let inputs: ReturnType<typeof v7Inputs>;
    try {
      inputs = v7Inputs(ctx, v, s, 0);
      const input: TurnInput = { params: v.params, current: specOrNull(inputs.current), task: s.task, hold: inputs.hold, cache: inputs.cache, simpleQuestion: null, tools: inputs.tools,
        message: { text: s.lastPrompt, attachments: 0, firstOfSession: false, notDecisionPoint: null, previous: null, idleMs: inputs.idleMs } };
      d = await runCompaction(input, ev, inputs.deps);
    } catch (error) {
      record("router_v7_compaction_error", { message: String((error as Error)?.message ?? error).slice(0, 300) });
      return;
    }
    const labArm = processState.v7LiveAB?.current.arm ?? "router";
    const applied = labArm === "router" ? await v7Apply(ctx, d, inputs.current)
      : d.apply && d.proposed !== null ? { kind: "liveab_held" as const, reason: `live A/B ${labArm} unit: the router's pick is logged, not applied` } : { kind: "none" as const, reason: null };
    if (applied.kind === "applied" || applied.kind === "shadow_suppressed") s.routerApplied = d.proposed;
    if (applied.kind === "applied" && processState.v7LiveAB !== undefined) processState.v7LiveAB.routerSwitches += 1;
    if (d.kind === "turn_repick" && d.reason === "compaction_repick") s.task = d.task;
    await v7Row(ctx, v, s, d, { apply: applied, cacheBasis: inputs.cacheBasis, hold: inputs.hold, message: null, t0, tokensBefore: pc?.tokensBefore ?? null });
    if (labArm !== "router") return;
    if (d.kind === "turn_repick") v7NoteServingStart(ctx, s, d, applied.kind);
    if ((applied.kind === "applied" || applied.kind === "shadow_suppressed") && d.note !== null) v6Notify(ctx, d.note);
    if (d.kind !== "none") v7Status(ctx, v7StatusText(shadowSource() !== null, d, applied.kind));
  };
  /** One v7 control row (the decision log's control kind; header as every v7 row). */
  const v7ControlRow = async (ctx: ExtensionContext | undefined, name: string, detail: Record<string, unknown>, proposed: ExactAction | null, extra: Record<string, unknown> = {}): Promise<boolean> => {
    const rt = runtime()!.routerV41!;
    processState.routerV41 ??= { started: false, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const cur = ctx === undefined ? undefined : currentAction(ctx);
    return v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: name, detail,
      actions: v41Actions(proposed ?? cur ?? null, cur, `router-v7:control:${name}`), ...extra } as unknown as DecisionLogRecord);
  };
  let v7AliasTable: AliasTable | undefined;
  /** Every user message of the session so far (text parts joined; images only → null). */
  const v7UserTexts = (ctx: ExtensionContext): { text: string | null }[] => {
    const branch = ((ctx.sessionManager?.getBranch?.() ?? []) as readonly { type?: string; message?: { role?: string; content?: unknown } }[]);
    return branch.filter((e) => e?.type === "message" && e.message?.role === "user").map((e) => {
      const c = e.message!.content;
      const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n") : "";
      return { text: t === "" ? null : t };
    });
  };
  /** The last request's message key (`<session>:m<seq>`, as on its turn row); null before the first message. */
  const v7MessageKey = (v: RouterV7Runtime, s: RouterV7State): string | null => (s.seq > 0 ? `${v.sessionId}:m${s.seq}` : null);
  /** `/router` under a v7 arm (§v7.7): status, use / pin <provider/model@effort>, unpin, good | bad | outcome. */
  const routerV7Command = async (args: string, ctx: ExtensionContext): Promise<void> => {
    const v = v7rt()!;
    const s = v7state()!;
    const cmd = parseV7RouterCommand(args);
    const cur = currentAction(ctx);
    const lab = processState.v7LiveAB;
    switch (cmd.kind) {
      case "status":
        v6Notify(ctx, `router v7${shadowSource() !== null ? " (shadow: nothing applied)" : ""}: ${cur === undefined ? "unknown" : formatActionSpec(cur)}; task ${s.task === null ? "none" : `${s.task.tier} (${s.task.tierAction})`}; ${s.hold === null ? "no hold" : `${s.hold.kind === "user_pin" ? "pinned" : "your selection holds this task"}: ${s.hold.action}`}${s.pinSubagents === null ? "" : `; sub-agents pinned to ${formatActionSpec(s.pinSubagents)}`}; Jev ${v.jev === null ? "off" : "on"}${lab === undefined ? "" : `; ${v7LiveAbStatusLine(lab.current)}`}`);
        return;
      case "pin": {
        // Review fix (S3): in shadow the router changes no model, so a pin would be a false claim.
        if (shadowSource() !== null) { v6Notify(ctx, "shadow mode: the router does not change models; use /model", "warning"); return; }
        const model = ctx.modelRegistry.find(cmd.action.providerId, cmd.action.modelId);
        if (model === undefined) { v6Notify(ctx, `pin refused: ${formatActionSpec(cmd.action)} is not in the model registry`, "warning"); return; }
        const children = cmd.scope === "session_and_subagents";
        if (children && !v.params.switches.subagentRouting) { v6Notify(ctx, "pin refused: this arm does not route sub-agents (switches.subagentRouting off); use /router use for the main thread", "warning"); return; }
        if (children) {
          // S4 review fix 5 (§v7.8.3): a model the user excluded in this session is never applied to any brief.
          let ex: ReturnType<typeof pinExclusion>;
          try {
            v7AliasTable ??= loadAliasTable(v.params.subagents?.pinDetector.aliases ?? V7_MODEL_ALIASES.path);
            ex = pinExclusion(cmd.action, v7UserTexts(ctx), v7AliasTable);
          } catch (error) {
            ex = { refused: true, line: `${cmd.action.providerId}/${cmd.action.modelId}`, why: `pin_unknown (detector unavailable: ${(error as Error).message.slice(0, 120)})` };
          }
          if (ex.refused) {
            record("router_v7_pin_refused", { requested: formatActionSpec(cmd.action), line: ex.line, why: ex.why });
            v6Notify(ctx, `pin refused: you excluded ${ex.line} earlier in this session (${ex.why}), so it is never applied to a sub-agent; /router use <ref> pins the main thread only`, "warning");
            return;
          }
        }
        try { await setterCause.run(mutationToken, async () => { await pi.setModel(model); pi.setThinkingLevel(cmd.action.effort); }); } catch (error) { v6Notify(ctx, `pin failed: ${(error as Error).message}`, "warning"); return; }
        const readback = currentAction(ctx);
        s.hold = { kind: "user_pin", action: formatActionSpec(cmd.action), atPoint: s.decisionPoints };
        v7OperatorEpoch += 1;
        s.pinSubagents = children ? cmd.action : null;
        await v7ControlRow(ctx, "pin", { scope: cmd.scope, requested: formatActionSpec(cmd.action), readback: readback === undefined ? "unknown" : formatActionSpec(readback),
          exact: readback !== undefined && sameAction(readback, cmd.action), subagents: children ? phiModelArg(cmd.action) : null }, cmd.action);
        v6Notify(ctx, children ? `router: pinned ${formatActionSpec(cmd.action)} for this session and every sub-agent (/router unpin resumes)`
          : `router: pinned ${formatActionSpec(cmd.action)} for the main thread of this session (/router unpin resumes)`);
        return;
      }
      case "unpin":
        s.hold = null;
        v7OperatorEpoch += 1;
        s.pinSubagents = null;
        await v7ControlRow(ctx, "unpin", { scope: "session" }, null);
        v6Notify(ctx, "router: unpinned; the router resumes at the next new task");
        return;
      case "feedback": {
        if (!v.params.switches.goodBadCommand) { v6Notify(ctx, "router v7: /router good|bad|outcome is off on this arm (switches.goodBadCommand)", "warning"); return; }
        const f = cmd.feedback;
        const mk = v7MessageKey(v, s);
        await v7ControlRow(ctx, USER_FEEDBACK_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, kind: f.kind, outcome: f.outcome, note: f.note, noteSha256: f.note === null ? null : noteSha256(f.note),
          noteChars: f.note?.length ?? 0, arm: lab?.current.arm ?? null, phiSessionId: lab?.phiSessionId ?? phiSessionIdOf(ctx), requestKey: mk, taskKey: `${v.sessionId}:t${s.taskIndex}` }, null,
          mk === null ? {} : { messageKey: mk });
        if (lab !== undefined) {
          if (f.kind === "outcome" && f.outcome !== null) lab.feedback[f.outcome] += 1;
          else if (f.kind !== "outcome") lab.feedback[f.kind] += 1;
        }
        // phir telemetry: good / bad (with the note) also upload as a feedback event when telemetry is on.
        const uploaded = (f.kind === "good" || f.kind === "bad") && phirTelemetryHooks !== null && options.telemetry?.active === true && shadowSource() === null;
        if (uploaded) phirTelemetryHooks!.routerFeedback(ctx, f.kind as "good" | "bad", f.note);
        v6Notify(ctx, `router: ${f.kind === "outcome" ? `outcome ${f.outcome}` : f.kind} recorded for this request${f.note === null ? "" : uploaded ? " (note also uploaded with phir telemetry)" : " (note kept in the local decision log only)"}`);
        return;
      }
      case "error":
        v6Notify(ctx, cmd.message, "warning");
        return;
      case "unwired":
        v6Notify(ctx, `router v7: /router ${cmd.verb} is not wired on v7 arms yet; ${V7_ROUTER_USAGE}`, "warning");
    }
  };
  // phir telemetry (src/telemetry/phi-hooks.ts): `/feedback`, in-run messages, served model, session lifecycle. Live
  // router:v7 sessions only (never shadow); the gate (consent + login + PHIR_TELEMETRY) is checked by the instance.
  if (options.telemetry != null) {
    const tel = options.telemetry;
    tel.setDiag(record);
    phirTelemetryHooks = installTelemetryHooks(pi as unknown as Parameters<typeof installTelemetryHooks>[0], {
      telemetry: tel,
      active: () => v7rt() !== null && shadowSource() === null && boundary().status.kind !== "disabled",
      arm: () => `router:${runtime()?.routerV41?.log.armId ?? "unknown"}`,
      currentAction: (ctx) => { const a = currentAction(ctx as ExtensionContext); return a === undefined ? null : formatActionSpec(a); },
      turnKey: () => { const v = v7rt(), s = v7state(); return v === null || s === null ? null : v7MessageKey(v, s); },
      notify: (ctx, text, level) => v6Notify(ctx as ExtensionContext, text, level),
      servedFrom: (event, ctx) => {
        const e = event as { status?: unknown; headers?: unknown } | null;
        const o = servedFromHeaders(e?.status, e?.headers);
        if (o === null) return null;
        const a = currentAction(ctx as ExtensionContext);
        return { provider: a?.providerId ?? null, modelGroup: o.modelGroup, upstreamModel: o.upstreamModel, gatewayFallback: o.gatewayFallback };
      },
      record,
      argv: () => options.argv ?? process.argv,
      stdinIsTTY: () => options.telemetryStdinIsTTY ?? process.stdin.isTTY === true,
    });
  }
  // §v7.8.3 form 1: a `/router pin` in force rewrites every sub-agent brief's model (the only sub-agent mutation in S4).
  pi.on("tool_call", async (event, ctx) => {
    const v = v7rt();
    const s = v7state();
    if (v === null || s === null || s.pinSubagents === null || event.toolName !== SUBAGENT_TOOL || boundary().status.kind === "disabled" || shadowSource() !== null) return undefined;
    // S6: the sub-agent hook (ROUTER-V7 S6 block) owns the call, the pin included (its pin_subagents row is written there).
    if (v7SubActive() !== null) return undefined;
    const plan = planSubagentPin(event.input, s.pinSubagents);
    if (plan === null) return undefined;
    // S4 review fix 4: the row first; the briefs are rewritten only once it is written (never an unlogged rewrite).
    const logged = await v7ControlRow(ctx, V7_PIN_SUBAGENTS_CONTROL, { pin: plan.pin, modelArg: plan.modelArg, toolCallId: event.toolCallId, mode: plan.mode, briefs: plan.briefs.map((b) => ({ ...b })) }, s.pinSubagents);
    if (!logged) {
      record("router_v7_pin_subagents_unlogged", { toolCallId: event.toolCallId, briefs: plan.briefs.length, pin: plan.pin });
      v6Notify(ctx, `router: pin not applied to this sub-agent call (its decision-log row could not be written); the briefs run as written`, "warning");
      return undefined;
    }
    applySubagentPin(event.input, plan);
    return undefined;
  });

  // ================================================================ ROUTER-V7 S6: sub-agent routing at the `subagent` tool_call
  // docs/spec/router-v7.md §v7.8 (authority, tier per brief, user pins, guards, logging, guidance). The policy is pure
  // (subagent-policy.ts, subagent-guards.ts, subagent-v7-rows.ts); the glue is subagent-v7-live.ts. Sub-agent path only:
  // nothing here reads or writes the main-thread turn state except `/router pin` (pinSubagents) and the manual-selection hold.
  interface V7SubagentRuntime {
    readonly facetQuestions: Readonly<Partial<Record<SubagentFacet, SingleQuestion>>>;
    readonly tierQuestions: readonly SingleQuestion[];
    readonly prices: CardPrices;
    readonly aliases: AliasTable;
    /** The Jev user-pin detector's questions (params.v7.subagents.pinDetector.jev, digest-checked); null = lexical only. */
    readonly pinQuestions: UserPinQuestions | null;
  }
  interface V7SubagentSession {
    readonly ledger: AuthorTierLedger;
    readonly bump: BumpLedger;
    /** Spawn of every run id seen in a run call's tool result (pending included), so a later results message joins its brief. */
    readonly runOrigin: Map<string, RunOrigin>;
    /** Per run call: its decisions by brief index, brief names (in memory only, for the join), harvest snapshots by cwd. */
    readonly calls: Map<string, { readonly decisions: ReadonlyMap<number, BriefDecision>; readonly names: readonly (string | null)[]; readonly harvest: ReadonlyMap<string, GitSnapshot | null>; readonly cwds: readonly (string | null)[] }>;
    readonly seen: Set<string>;
    /**
     * Jev user-pin answers per user message (sha256 of its text), asked once (at its arrival, else backfilled at the next
     * sub-agent call); a wave that leaves the message undecided is dropped so the next call re-asks it.
     */
    readonly pinAnswers: Map<string, Promise<PinJevAnswers>>;
    /** sha256 of the user message that started the current v7 task (the default's scope); null = none seen (whole branch). */
    pinTaskStartKey: string | null;
    turn: number;
    /** The one parent-visible "you named <model> earlier" note was shown (§v7.8.3 amendment 2026-10-13, option ii). */
    userNamedNoted: boolean;
    turnLaunchedUsd: number;
    turnRealizedUsd: number;
    guidanceLogged: boolean;
  }
  /** `provider/model:level` (or `@level`) → an exact action; null without a level or unparseable. */
  const costRefOrNull = (ref: string): ExactAction | null => {
    const c = costRef(ref);
    return c === null || c.effort === null ? null : { providerId: c.providerId, modelId: c.modelId, effort: c.effort };
  };
  let v7SubRt: { readonly key: RouterV7Runtime; readonly rt: V7SubagentRuntime | null; readonly why: string | null } | null = null;
  let v7SubSession: V7SubagentSession | null = null;
  const v7SubEnv = (): Readonly<Record<string, string | undefined>> => (options.env ?? process.env) as Readonly<Record<string, string | undefined>>;
  /** The S6 runtime of the v7 arm in force (loaded once per runtime; a load failure leaves sub-agents as briefed, logged once). */
  const v7SubRuntime = (v: RouterV7Runtime): V7SubagentRuntime | null => {
    if (v7SubRt?.key === v) return v7SubRt.rt;
    try {
      const p = v.params;
      const rt: V7SubagentRuntime = Object.freeze({
        facetQuestions: loadSubagentFacetQuestions(p, v7Bytes), tierQuestions: tierQuestions(v.tables.tierFile, p.question.digest),
        prices: loadCardPrices(), aliases: v7AliasTable ??= loadAliasTable(p.subagents?.pinDetector.aliases ?? V7_MODEL_ALIASES.path),
        pinQuestions: p.subagents?.pinDetector.jev == null ? null
          : userPinQuestions(JSON.parse(Buffer.from(v7Bytes(p.subagents.pinDetector.jev.file)).toString("utf8")), p.subagents.pinDetector.jev.digest),
      });
      v7SubRt = { key: v, rt, why: null };
    } catch (error) {
      const why = error instanceof Error ? error.message.slice(0, 200) : String(error);
      v7SubRt = { key: v, rt: null, why };
      record("router_v7_subagent", { event: "disabled", why });
    }
    return v7SubRt.rt;
  };
  const v7SubSess = (v: RouterV7Runtime): V7SubagentSession => (v7SubSession ??= {
    ledger: new AuthorTierLedger(v.tables.tierOfAction), bump: new BumpLedger(), runOrigin: new Map(), calls: new Map(), seen: new Set(), pinAnswers: new Map(), pinTaskStartKey: null,
    turn: 0, userNamedNoted: false, turnLaunchedUsd: 0, turnRealizedUsd: 0, guidanceLogged: false,
  });
  /** S6 owns `subagent` calls: a v7 arm with sub-agent routing, the env switch not `off`, the S6 runtime loaded. */
  const v7SubActive = (): { readonly v: RouterV7Runtime; readonly rt: V7SubagentRuntime; readonly shadow: boolean; readonly envWhy: string } | null => {
    const v = v7rt();
    if (v === null || !v.params.switches.subagentRouting || v.params.subagents === null || boundary().status.kind === "disabled") return null;
    const e = subagentEnvMode(v7SubEnv());
    if (e.mode === "off") return null;
    const rt = v7SubRuntime(v);
    return rt === null ? null : { v, rt, shadow: shadowSource() !== null || e.mode === "shadow", envWhy: e.why };
  };
  const BOUNDED = 2_000;
  const v7Bounded = <K, V>(m: Map<K, V>, k: K, val: V): void => { m.set(k, val); while (m.size > BOUNDED) m.delete(m.keys().next().value!); };
  const v7Snapshot = (cwd: string): GitSnapshot | null => {
    const git = options.v6Git ?? timedV6Git;
    try {
      const head = git(cwd, ["rev-parse", "HEAD"]);
      const status = git(cwd, ["status", "--porcelain"]);
      return head === null || status === null ? null : { head: head.trim(), porcelain: status.split("\n").filter((l) => l !== "") };
    } catch { return null; }
  };
  /** Harvest snapshot off the request path (S6 review nit N4): async git with a 1.5 s timeout; an injected runner (tests) stays sync. */
  const v7SnapshotAsync = async (cwd: string): Promise<GitSnapshot | null> => {
    if (options.v6Git !== undefined) return v7Snapshot(cwd);
    const run = (args: readonly string[]) => new Promise<string | null>((res) => {
      try { execFile("git", ["-C", cwd, ...args], { timeout: 1_500, maxBuffer: 4 * 1024 * 1024 }, (err, out) => res(err ? null : String(out))); } catch { res(null); }
    });
    const [head, status] = await Promise.all([run(["rev-parse", "HEAD"]), run(["status", "--porcelain"])]);
    return head === null || status === null ? null : { head: head.trim(), porcelain: status.split("\n").filter((l) => l !== "") };
  };
  /** A v7 S6 accounting control row (withdrawn rows, unsettled wave calls, late Jev answers); best effort. */
  const v7SubAccountingRow = async (control: string, detail: Record<string, unknown>, calls: readonly JevCallLog[] | null): Promise<boolean> => {
    const rtv = runtime()?.routerV41;
    if (rtv === undefined) return false;
    processState.routerV41 ??= { started: false, ladder: initialLadderState(rtv.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const none = (why: string) => unknownEvidence(why);
    return v41Log({ ...v41Header(rtv.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control, detail, ...(calls === null ? {} : { jevCalls: calls }),
      actions: { proposed: none(`router-v7:${control} (accounting)`), applied: none(`router-v7:${control} (accounting)`),
        served: { providerId: none("not a model call"), modelId: none("not a model call"), effort: none("not a model call") } } } as unknown as DecisionLogRecord,
    undefined, { jevSpendAfterWrite: true });
  };
  /** Late Jev answers of a wave (S2): one `jev_late` row with their real outcome and spend, when they settle. */
  const v7SettleLate = (toolCallId: string, late: Promise<readonly JevCallLog[]> | null): void => {
    if (late === null) return;
    void late.then(async (calls) => {
      if (calls.length === 0) return;
      const ok = await v7SubAccountingRow(V7_JEV_LATE_CONTROL, { toolCallId, source: "subagent_wave", calls: calls.length }, calls);
      if (!ok) record("router_v7_subagent", { event: "jev_late_unlogged", toolCallId, calls: calls.length });
    }).catch(() => undefined);
  };
  const v7PhiSessionId = (ctx: ExtensionContext): string | null => {
    try { const sid = (ctx.sessionManager as { getSessionId?: () => string } | undefined)?.getSessionId?.(); return typeof sid === "string" && /^[^\s]{1,200}$/.test(sid) ? sid : null; } catch { return null; }
  };
  /** The per-message cache key of a user message's text (in memory only). */
  const v7PinKey = (text: string): string => createHash("sha256").update(text).digest("hex");
  /**
   * A message the detector does not ask: no text. Commands Phi consumes (extension commands in every mode, built-ins in
   * interactive mode) never reach the model or the branch; any text that does is asked.
   */
  const v7PinTextless = (text: string | null): boolean => text === null || text.trim() === "";
  /** The detector's runtime when it is on (pinDetector.jev named, questions loaded, sub-agent routing active); else null. */
  const v7PinRuntime = () => {
    const a = v7SubActive();
    const pj = a?.v.params.subagents?.pinDetector.jev ?? null;
    if (a === null || pj === null || a.rt.pinQuestions === null) return null;
    const p = a.v.params, sub = p.subagents!;
    return { a, pj, qs: a.rt.pinQuestions, deps: { deadlineMs: sub.deadlineMs ?? p.deadlineMs, maxInFlight: sub.jevConcurrency, pinnedModel: runtime()!.routerV41!.section.params.params.jev.pinnedModel, now: options.now ?? Date.now } };
  };
  /** One text-free user_pin_jev row for a message's answers (best effort). */
  const v7PinRow = async (a: NonNullable<ReturnType<typeof v7PinRuntime>>["a"], digest: string, text: string, seq: number, origin: "arrival" | "backfill", answers: PinJevAnswers, messageKey: string | null): Promise<void> => {
    const rtv = runtime()?.routerV41;
    if (rtv === undefined) return;
    processState.routerV41 ??= { started: false, ladder: initialLadderState(rtv.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const pin = resolveMessagePin({ messageIndex: seq - 1, text, jev: answers, table: a.rt.aliases });
    const detail = userPinRowDetail({ seq, origin, chars: text.length, questionDigest: digest, answers, pin });
    const none = (why: string) => unknownEvidence(why);
    const ok = await v41Log({ ...v41Header(rtv.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: V7_USER_PIN_CONTROL, detail, jevCalls: answers.calls,
      ...(messageKey === null ? {} : { messageKey }),
      actions: { proposed: none("router-v7:user_pin_jev (detector answers, no action)"), applied: none("router-v7:user_pin_jev (detector answers, no action)"),
        served: { providerId: none("not a model call"), modelId: none("not a model call"), effort: none("not a model call") } } } as unknown as DecisionLogRecord,
    undefined, { jevSpendAfterWrite: true });
    record("router_v7_user_pin", { event: ok ? "row" : "row_unlogged", seq, origin, status: answers.status, source: pin.source });
  };
  /** Late PIN calls (still in flight at the deadline, or sent before a wave threw): one jev_late row, source user_pin (review E3). */
  const v7PinSettleLate = (id: string, late: Promise<readonly JevCallLog[]> | null): void => {
    if (late === null) return;
    void late.then(async (calls) => {
      if (calls.length === 0) return;
      if (!(await v7SubAccountingRow(V7_JEV_LATE_CONTROL, { toolCallId: id, source: "user_pin", calls: calls.length }, calls))) record("router_v7_user_pin", { event: "jev_late_unlogged", id, calls: calls.length });
    }).catch(() => undefined);
  };
  /**
   * Ask a set of user messages once (one wave, one deadline), cache each message's promise by its text and write its row
   * when it settles; a message the wave leaves undecided is dropped from the cache so the next call re-asks it.
   */
  const v7PinAsk = (r: NonNullable<ReturnType<typeof v7PinRuntime>>, ss: V7SubagentSession, items: readonly { readonly text: string; readonly seq: number }[], origin: "arrival" | "backfill", lateId: string): void => {
    const p = r.a.v.params;
    const keyed = items.map((it) => ({ ...it, key: v7PinKey(it.text) }));
    const wave = askUserPinWaves(r.a.v.jev, keyed.map((it) => ({ key: it.key, state: { message: latestHumanTask(it.text, p.question.inputChars) } })), r.qs, r.deps)
      .catch(() => ({ answers: new Map(keyed.map((it) => [it.key, pinJevOff("unavailable")])) as ReadonlyMap<string, PinJevAnswers>, late: null }));
    void wave.then((w) => v7PinSettleLate(lateId, w.late));
    for (const it of keyed) {
      const promise = wave.then((w) => w.answers.get(it.key) ?? pinJevOff("unavailable"));
      v7Bounded(ss.pinAnswers, it.key, promise);
      void promise.then(async (answers) => {
        if (!pinAnswered(answers) && ss.pinAnswers.get(it.key) === promise) ss.pinAnswers.delete(it.key); // not cached: re-asked next time
        await v7PinRow(r.a, r.pj.digest, it.text, it.seq, origin, answers, origin === "arrival" ? `${r.a.v.sessionId}:m${it.seq}` : null);
      }).catch(() => undefined);
    }
  };
  /**
   * §v7.8.3 (amendments 2026-10-13): at a user message's arrival, after the turn wave resolved, ask the Jev user-pin
   * questions once (not awaited). A text-less message is not asked. A new v7 task moves the default's scope to this message.
   */
  const v7PinOnMessage = (prompt: string, seq: number, newTask: boolean): void => {
    const r = v7PinRuntime();
    if (r === null) return;
    const ss = v7SubSess(r.a.v);
    if (newTask && !v7PinTextless(prompt)) ss.pinTaskStartKey = v7PinKey(prompt);
    if (v7PinTextless(prompt) || ss.pinAnswers.has(v7PinKey(prompt))) return; // the same text is asked once (same input, same answers)
    v7PinAsk(r, ss, [{ text: prompt, seq }], "arrival", `${r.a.v.sessionId}:m${seq}`);
  };
  /**
   * Backfill (review E2): every user message with text on the branch with no cached answers (steered or queued messages,
   * a resumed or reloaded session, a wave that failed) is asked now, in one wave under the sub-agent wave's deadline, started
   * beside it. Returns at once; v7PinScan awaits the cached promises.
   */
  const v7PinBackfill = (ctx: ExtensionContext, v: RouterV7Runtime, ss: V7SubagentSession, toolCallId: string): void => {
    const r = v7PinRuntime();
    if (r === null || r.a.v !== v) return;
    const seen = new Set<string>();
    const todo = v7UserTexts(ctx).flatMap((m, i) => {
      if (v7PinTextless(m.text)) return [];
      const k = v7PinKey(m.text!);
      if (ss.pinAnswers.has(k) || seen.has(k)) return [];
      seen.add(k);
      return [{ text: m.text!, seq: i + 1 }];
    });
    if (todo.length > 0) v7PinAsk(r, ss, todo, "backfill", toolCallId);
  };
  /**
   * The session's pins for a sub-agent call: the lexical scan (pinDetector.jev absent), or the Jev detector — every user
   * message's cached answers (a pending wave is awaited; it resolves by its deadline), the lexical twin only for a message
   * Jev did not answer, and the sub-agent default only a Jev-decided message of the current v7 task can create.
   */
  const v7PinScan = async (ctx: ExtensionContext, v: RouterV7Runtime, rt: V7SubagentRuntime, ss: V7SubagentSession): Promise<{ readonly scan: PinScan; readonly userDefault: UserDefault | null; readonly summary: V7PinDetectorSummary }> => {
    const texts = v7UserTexts(ctx);
    if (v.params.subagents?.pinDetector.jev == null || rt.pinQuestions === null) return { scan: scanUserMessages(texts, rt.aliases), userDefault: null, summary: LEXICAL_PIN_SUMMARY };
    const msgs = await Promise.all(texts.map(async (m, i) => {
      const cached = m.text === null ? undefined : ss.pinAnswers.get(v7PinKey(m.text));
      const jev = cached === undefined ? null : await cached;
      return { ...resolveMessagePin({ messageIndex: i, text: m.text, jev, table: rt.aliases }), textless: v7PinTextless(m.text) };
    }));
    // the current v7 task starts at the last branch message whose text started it (unknown → the whole branch)
    const k = ss.pinTaskStartKey;
    const taskStart = k === null ? 0 : Math.max(0, texts.map((m) => (m.text === null ? null : v7PinKey(m.text))).lastIndexOf(k));
    const scan = sessionPinScan(msgs, rt.aliases, { taskStart });
    return { scan, userDefault: scan.userDefault, summary: { revision: "user-pin-jev/v2", jev: scan.sources.jev, twin: scan.sources.twin, failsafe: scan.sources.failsafe, defaultWhy: scan.defaultWhy } };
  };
  pi.on("session_start", () => { v7SubSession = null; });
  // Per-turn caps count from each parent user turn (§v7.8.4 per-turn $ cap).
  pi.on("before_agent_start", (event) => {
    const a = v7SubActive();
    if (a === null) return undefined;
    const ss = v7SubSess(a.v);
    ss.turn += 1; ss.turnLaunchedUsd = 0; ss.turnRealizedUsd = 0;
    // §v7.8.6 guidance (Q9): appended through before_agent_start's chained systemPrompt (verified on the Phi 0.83.0-exo.65
    // bundle: handlers of one extension chain, the result replaces the turn's system prompt), the same text every turn from
    // the session's first, so the prefix stays cache-stable. Not in shadow (nothing of the parent's input changes there).
    if (a.v.params.subagents!.guidance !== "on" || a.shadow) return undefined;
    const e = (event ?? {}) as { systemPrompt?: unknown; systemPromptOptions?: { selectedTools?: unknown } };
    if (typeof e.systemPrompt !== "string") return undefined;
    const tools = Array.isArray(e.systemPromptOptions?.selectedTools) ? (e.systemPromptOptions!.selectedTools as unknown[]).map(String) : null;
    const next = withSubagentGuidance(e.systemPrompt, tools);
    if (next === null) return undefined;
    if (!ss.guidanceLogged) { ss.guidanceLogged = true; record("router_v7_subagent", { event: "guidance", hook: "before_agent_start.systemPrompt", chars: V7_SUBAGENT_GUIDANCE.length }); }
    return { systemPrompt: next };
  });
  // Depth guard (§v7.8.4): every child gets PHI_ROUTER_DEPTH = parent depth + 1. onSubagentSpawn is in the exo.65 bundle but
  // not in docs/extensions.md; its event carries no model, task or cwd, so it is env injection only.
  try {
    const onSpawn = (pi as unknown as { onSubagentSpawn?: (h: (e: unknown) => Record<string, string> | undefined) => void }).onSubagentSpawn;
    if (typeof onSpawn === "function") onSpawn.call(pi, () => (v7SubActive() === null ? undefined : { ...childSpawnEnv(v7SubEnv()) }));
  } catch { /* not available in this Phi: the depth guard still reads PI_SUBAGENT_ID + PHI_ROUTER_DEPTH */ }

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== SUBAGENT_TOOL) return undefined;
    const a = v7SubActive();
    if (a === null) return undefined;
    const input = event.input as Record<string, unknown>;
    const briefs = runBriefs(input);
    if (briefs === null) return undefined;
    const { v, rt } = a;
    const p = v.params;
    const sub = p.subagents!;
    const s = v7state()!;
    const ss = v7SubSess(v);
    const t0 = performance.now();
    let wave: Awaited<ReturnType<typeof askSubagentWave>> | null = null;
    /** Brief indices whose start rows (and so their Jev calls) were written. */
    const settled = new Set<number>();
    const unsettled = async (why: string): Promise<void> => {
      if (wave === null) return;
      const calls = [...wave.perBrief.entries()].filter(([i]) => !settled.has(i)).flatMap(([, bw]) => bw.calls);
      if (calls.length === 0) return;
      if (!(await v7SubAccountingRow(V7_SUBAGENT_WAVE_UNSETTLED_CONTROL, { toolCallId: event.toolCallId, why, calls: calls.length }, calls))) record("router_v7_subagent", { event: "wave_unsettled_unlogged", toolCallId: event.toolCallId });
    };
    try {
      const env = v7SubEnv();
      // Harvest snapshots at spawn (§v7.8.4; log mode): one per distinct cwd, taken while the Jev wave runs (off the request path).
      const cwds = briefs.map((b) => b.cwd ?? v.cwd);
      const harvestP = sub.guards.harvest === "off" ? Promise.resolve([] as [string, GitSnapshot | null][])
        : Promise.all([...new Set(cwds)].map(async (c) => [c, await v7SnapshotAsync(c)] as [string, GitSnapshot | null]));
      // Backfill PIN answers for uncached user messages, beside the sub-agent wave under the same deadline (review E2).
      try { v7PinBackfill(ctx, v, ss, event.toolCallId); } catch (error) { record("router_v7_user_pin", { event: "backfill_error", message: String((error as Error)?.message ?? error).slice(0, 200) }); }
      wave = await askSubagentWave(briefs, sub.facets, {
        client: v.jev, tierQuestions: rt.tierQuestions, facetQuestions: rt.facetQuestions, deadlineMs: sub.deadlineMs ?? p.deadlineMs, maxInFlight: sub.jevConcurrency,
        pinnedModel: runtime()!.routerV41!.section.params.params.jev.pinnedModel, inputChars: p.question.inputChars, now: options.now ?? Date.now,
        mint: mintSubagentBrief(v.sessionId, event.toolCallId),
      });
      v7SettleLate(event.toolCallId, wave.late);
      const harvest = new Map<string, GitSnapshot | null>(await harvestP);
      const w = wave;
      let registry: readonly PhiModelLike[] | null = null;
      try { const r = (ctx.modelRegistry as { getAvailable?: () => unknown }).getAvailable?.(); registry = Array.isArray(r) ? (r as PhiModelLike[]) : null; } catch { registry = null; }
      const parent = currentAction(ctx) ?? null;
      const sel = s.hold?.kind === "manual_task" ? (() => { try { return parseActionSpec(s.hold.action); } catch { return null; } })() : null;
      const pins = await v7PinScan(ctx, v, rt, ss);
      const pctx: SubagentPolicyContext = {
        params: p, tierOfAction: v.tables.tierOfAction, prices: rt.prices, tokenRatio: v.tables.tokenRatio, registry, aliases: rt.aliases,
        pins: { scan: pins.scan, commandPin: s.pinSubagents === null ? null : phiModelArg(s.pinSubagents), selection: sel, userDefault: pins.userDefault },
        // `~` is the process env's HOME (a test env without HOME reads no home file).
        prefs: loadHintFiles(sub.hintFiles, { cwd: v.cwd, home: env.HOME ?? "/nonexistent-home" }).hints,
        agentModel: agentModelLookup({ cwd: v.cwd, agentScope: input.agentScope, ...(options.subagentAgentDir === undefined ? {} : { agentDir: options.subagentAgentDir }) }),
        parent: { action: parent }, authorTier: (_b, paths) => ss.ledger.lookup(paths, parent), subagentTierValidated: false,
      };
      const gate = options.v7SubagentAuthority?.() ?? subagentAuthorityGate();
      const parentArg = parent === null ? null : phiModelArg(parent);
      const planned = planV7SubagentCall(input, (b) => w.perBrief.get(b.index)?.answers ?? { tier: { kind: "unavailable", why: "missing" }, facets: {} }, pctx, gate,
        { env, turnLaunchedUsd: ss.turnLaunchedUsd, turnRealizedUsd: ss.turnRealizedUsd, sessionRemainingUsd: null, parentAction: parentArg, bump: ss.bump });
      const plan = planned.plan;
      if (plan.kind !== "run") { await unsettled("not_a_run"); return undefined; }
      // Rows first (§v7.8.7): one subagent_start per brief; a failed write leaves the call as written (never an unlogged rewrite).
      const rtv = runtime()!.routerV41!;
      processState.routerV41 ??= { started: false, ladder: initialLadderState(rtv.log.requestKey), step: 0, priorFlags: [], records: 0 };
      let allLogged = true;
      // S6 review fix S1: every brief's detail is built and checked before any row is written.
      const prepared = plan.briefs.map((d) => {
        const bw = w.perBrief.get(d.index);
        const b = briefs.find((x) => x.index === d.index)!;
        const detail = v7SubagentStartDetail({ decision: d, mode: plan.mode, toolCallId: event.toolCallId, shadowOnly: a.shadow, outcomes: planned.outcomes, jevCallIds: bw?.callIds ?? [],
          extras: { authority: planned.authority, underRouter: planned.underRouter.get(d.index) ?? null, briefChars: b.task.length, nameDigest: nameDigest(b.name), agentNamed: b.agent !== null,
            jev: { status: bw?.status ?? "off", tierProbabilities: bw?.tierProbabilities ?? null }, pinDetector: pins.summary,
            ...(planned.effort.has(d.index) ? { effort: planned.effort.get(d.index)! } : {}) } });
        return { d, bw, b, detail, bad: v7SubagentStartShapeError(detail) };
      });
      const invalid = prepared.filter((x) => x.bad !== null);
      for (const x of invalid) record("router_v7_subagent", { event: "start_invalid", toolCallId: event.toolCallId, index: x.d.index, where: x.bad });
      if (invalid.length > 0) allLogged = false;
      for (const { d, bw, b, detail } of invalid.length > 0 ? [] : prepared) {
        let proposed: ExactAction | null = null;
        try { proposed = d.proposed === null ? null : parseActionSpec(d.proposed); } catch { proposed = null; }
        const appliedRef = costRefOrNull(detail.applied);
        const ok = await v41Log({ ...v41Header(rtv.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: "subagent_start", detail, jevCalls: bw?.calls ?? [],
          actions: {
            proposed: proposed === null ? unknownEvidence(`router-v7:subagent no proposal (${d.reason})`) : known(proposed, `router-v7:subagent ${d.reason}`),
            applied: appliedRef === null ? unknownEvidence(detail.applied === "unknown" ? "brief names no model: Phi's agent / parent default" : `applied ref has no effort (${detail.applied})`)
              : known(appliedRef, a.shadow ? "phi subagent tool input as written (shadow)" : "phi subagent tool input after the router hook"),
            served: { providerId: unknownEvidence("child not spawned yet"), modelId: unknownEvidence("child not spawned yet"), effort: unknownEvidence("child not spawned yet") },
          } } as unknown as DecisionLogRecord, undefined, { jevSpendAfterWrite: true });
        if (!ok) { allLogged = false; break; }
        settled.add(d.index);
        // Phase-1 shadow (§v7.8.8): the slice-subagent-shadow row, so scripts/subagent-shadow-report.ts reads the v7 proposals.
        if (a.shadow && d.proposed !== null) {
          const sd = v7SubagentShadowDetail({ decision: d, task: b.task, model: b.model, agent: b.agent, mode: plan.mode, toolCallId: event.toolCallId,
            parent: { routerSessionKey: v.sessionId, phiSessionId: v7PhiSessionId(ctx), requestKey: rtv.log.requestKey, parentAction: parent === null ? null : formatActionSpec(parent) },
            parentModel: parentArg, tierOfAction: v.tables.tierOfAction, jev: jevSummary(v.jev === null ? "off" : bw?.status === "egress_refused" ? "refused" : bw?.status === "unavailable" ? "unavailable" : "asked", []),
            control: null, computeMs: Math.max(0, performance.now() - t0) });
          if (subagentShadowShapeError(sd) === null) {
            await v41Log({ ...v41Header(rtv.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: SUBAGENT_SHADOW_CONTROL, detail: sd,
              actions: { proposed: proposed === null ? unknownEvidence("no proposal") : known(proposed, "router-v7:subagent shadow (never applied)"),
                applied: unknownEvidence("shadow: nothing applied; the child's applied identity is on its subagent_result row"),
                served: { providerId: unknownEvidence("child not spawned yet"), modelId: unknownEvidence("child not spawned yet"), effort: unknownEvidence("child not spawned yet") } } } as unknown as DecisionLogRecord);
          }
        }
      }
      // `/router pin` in force: its S4 row as well (one per call), so the pin audit trail reads the same as before S6.
      let pinUnlogged = false;
      if (s.pinSubagents !== null && !a.shadow) {
        const pinPlan = planSubagentPin(input, s.pinSubagents);
        if (pinPlan !== null && !(await v7ControlRow(ctx, V7_PIN_SUBAGENTS_CONTROL, { pin: pinPlan.pin, modelArg: pinPlan.modelArg, toolCallId: event.toolCallId, mode: pinPlan.mode, briefs: pinPlan.briefs.map((x) => ({ ...x })) }, s.pinSubagents))) {
          pinUnlogged = true;
          record("router_v7_pin_subagents_unlogged", { toolCallId: event.toolCallId, briefs: pinPlan.briefs.length, pin: pinPlan.pin });
        }
      }
      // Join state for the results (in memory only), author tiers, expected wave $ for the per-turn cap.
      v7Bounded(ss.calls, event.toolCallId, { decisions: new Map(plan.briefs.map((d) => [d.index, d])), names: briefs.map((b) => b.name), harvest, cwds });
      const outcomesFired = planned.outcomes.filter((o) => o.fired).map((o) => `${o.guard}:${o.code}:${o.action}`);
      record("router_v7_subagent", { event: "planned", toolCallId: event.toolCallId, mode: plan.mode, briefs: plan.briefs.length, authority: planned.authority.effective, basis: planned.authority.basis,
        shadow: a.shadow, envWhy: a.envWhy, jevRequests: wave.requests, jevMs: wave.ms, guards: outcomesFired, decisionMs: Math.round(performance.now() - t0) });
      if (plan.block !== null) {
        if (!allLogged) await unsettled(invalid.length > 0 ? "start_invalid" : "row_write_failed");
        if (a.shadow) return undefined;
        v6Notify(ctx, plan.block.reason, "warning");
        return { block: true, reason: plan.block.reason };
      }
      if (a.shadow) { if (!allLogged) await unsettled(invalid.length > 0 ? "start_invalid" : "row_write_failed"); return undefined; }
      if (!allLogged || pinUnlogged) {
        record("router_v7_subagent", { event: "unlogged_not_applied", toolCallId: event.toolCallId });
        // S1: rows already written claim an applied model the call will not run: withdraw them (best effort); S2: the rest's Jev spend.
        if (settled.size > 0 && !(await v7SubAccountingRow(V7_SUBAGENT_START_WITHDRAWN_CONTROL, { toolCallId: event.toolCallId, indices: [...settled].sort((x, y) => x - y), why: pinUnlogged ? "pin_row_not_written" : invalid.length > 0 ? "start_invalid" : "row_write_failed" }, null))) {
          record("router_v7_subagent", { event: "withdrawn_unlogged", toolCallId: event.toolCallId });
        }
        await unsettled(invalid.length > 0 ? "start_invalid" : "row_write_failed");
        v6Notify(ctx, pinUnlogged ? "router: pin not applied to this sub-agent call (its decision-log row could not be written); the briefs run as written"
          : "router: sub-agent briefs run as written (their decision-log rows could not be written)", "warning");
        return undefined;
      }
      applySubagentPlan(input, plan);
      for (const d of plan.briefs) {
        const applied = d.apply.kind === "set" ? d.apply.model : d.apply.kind === "keep" && d.requested !== "unknown" ? d.requested : parentArg;
        if (applied !== null) ss.ledger.record({ turn: ss.turn, waveId: event.toolCallId, digest: d.digest, name: d.name, role: d.role, applied, writeSet: d.writeSet });
      }
      ss.turnLaunchedUsd += plan.briefs.reduce((acc, d) => {
        const ref = d.apply.kind === "set" ? d.apply.model : d.requested !== "unknown" ? d.requested : parentArg;
        const c = ref === null ? null : costRefOrNull(ref);
        return acc + (c === null ? 0 : sub.costTable.meanUsdPerRun[c.modelId] ?? 0);
      }, 0);
      const notes = plan.notes;
      // Option ii (log only): a model the user named never decides an unnamed brief; say so once per session.
      if (!ss.userNamedNoted && pins.userDefault === null && plan.briefs.some((d) => d.userNamedModelPresent && d.hint.source !== "brief_model" && d.reason === "routed_unnamed")) {
        ss.userNamedNoted = true;
        const cand = userNamedCandidate(pctx.pins.scan);
        const shown = cand === null ? "a model" : cand.replace(/^exowatt\//, "").replace(/:([a-z]+)$/, "@$1");
        v6Notify(ctx, `router: you named ${shown} earlier; sub-agent briefs without a model are routed by the router — use /router pin <ref> to force it`);
      }
      for (const n of notes.slice(0, 3)) v6Notify(ctx, n);
      if (notes.length > 3) v6Notify(ctx, `router: ${notes.length - 3} more sub-agent briefs changed (see the decision log)`);
      return undefined;
    } catch (error) {
      record("router_v7_subagent", { event: "error", toolCallId: event.toolCallId, message: error instanceof Error ? error.message.slice(0, 200) : String(error) });
      try { await unsettled("hook_error"); } catch { /* best effort */ }
      return undefined;
    }
  });
  /** Settled runs → one v7 subagent_result row each (§v7.8.7): status, requested / applied / served, card $ beside Phi's $, guards. */
  const v7SubResults = async (ctx: ExtensionContext | undefined, toolCallId: string | null, details: unknown): Promise<void> => {
    const a = v7SubActive();
    if (a === null) return;
    const ss = v7SubSess(a.v);
    const raw = (details as { runs?: unknown } | null | undefined)?.runs;
    if (!Array.isArray(raw)) return;
    const items = raw.map((x) => ({ r: runFactsFrom(x), name: x !== null && typeof x === "object" && typeof (x as { name?: unknown }).name === "string" ? (x as { name: string }).name : null }))
      .filter((x): x is { r: RunFacts; name: string | null } => x.r !== null);
    const runs = items.map((x) => x.r);
    // Join a launch / result record to its spawn: a unique brief name first, else the position when the run count equals the brief count.
    const call = toolCallId === null ? undefined : ss.calls.get(toolCallId);
    if (call !== undefined && toolCallId !== null) {
      const taken = new Set<number>();
      items.forEach(({ r, name: byName }, i) => {
        if (ss.runOrigin.has(r.runId)) return;
        const hits = byName === null ? [] : call.names.flatMap((n, j) => (n === byName ? [j] : []));
        const index = hits.length === 1 && !taken.has(hits[0]!) ? hits[0]! : runs.length === call.names.length && !taken.has(i) ? i : -1;
        if (index < 0) return;
        taken.add(index);
        const cwd = call.cwds[index] ?? null;
        v7Bounded(ss.runOrigin, r.runId, { toolCallId, index, decision: call.decisions.get(index) ?? null, harvestBefore: cwd === null ? undefined : call.harvest.get(cwd), cwd });
      });
    }
    const rtv = runtime()?.routerV41;
    if (rtv === undefined) return;
    for (const r of runs) {
      if (!r.final || ss.seen.has(r.runId)) continue;
      ss.seen.add(r.runId);
      const origin = ss.runOrigin.get(r.runId) ?? null;
      const outcome0 = normaliseRunStatus(r.status, r.killedBy);
      const after = origin !== null && origin.cwd !== null && ["timeout", "aborted", "failed"].includes(outcome0) && a.v.params.subagents!.guards.harvest !== "off" ? v7Snapshot(origin.cwd) : undefined;
      const { detail, notes, outcome } = v7SubagentResultDetail({ run: r, origin, params: a.v.params, card: a.v.tables.card, harvestAfter: after });
      if (detail.cardUsd !== null) ss.turnRealizedUsd += detail.cardUsd;
      const d = origin?.decision ?? null;
      if (d !== null) {
        const zero = detail.guards.some((g) => g.code === "rejected_zero_tool");
        const tierRef = costRefOrNull(detail.applied);
        const tier = tierRef === null ? d.tier : (() => { const t = tierOfAction(a.v.tables.tierOfAction, tierRef).tier; return t === "unknown" ? d.tier : t; })();
        ss.bump.record(d.digest, d.name, { status: zero ? "rejected_zero_tool" : outcome === "completed" ? "completed" : outcome, tier, bumped: d.steps.includes("bump_once"), lastOutput: r.finalText ?? "" });
      }
      const appliedRef = costRefOrNull(detail.applied);
      const [sp, ...sm] = (r.servedModel ?? "").split("/");
      let proposed: ExactAction | null = null;
      try { proposed = d?.proposed == null ? null : parseActionSpec(d.proposed); } catch { proposed = null; }
      await v41Log({ ...v41Header(rtv.log, v41RecordId(), v41Now(), processState.routerV41?.step ?? 0), kind: "control", control: "subagent_result", detail,
        actions: {
          proposed: proposed === null ? unknownEvidence("proposal not matched to this run") : known(proposed, "router-v7:subagent_start"),
          applied: appliedRef === null ? unknownEvidence(`child applied identity not parseable (${detail.applied})`) : known(appliedRef, "phi subagent details.runs[].model + thinkingLevel"),
          served: {
            providerId: r.servedModel !== null && sm.length > 0 ? known(sp!, "phi subagent details.runs[].servedModel") : unknownEvidence("servedModel absent in the subagent run"),
            modelId: r.servedModel !== null && sm.length > 0 ? known(sm.join("/"), "phi subagent details.runs[].servedModel") : unknownEvidence("servedModel absent in the subagent run"),
            effort: unknownEvidence("effective effort not returned for a subagent run"),
          },
        } } as unknown as DecisionLogRecord);
      for (const n of notes) v6Notify(ctx, n, "warning");
    }
  };
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== SUBAGENT_TOOL) return;
    try { await v7SubResults(ctx, event.toolCallId, (event as { details?: unknown }).details); } catch (error) { record("router_v7_subagent", { event: "result_error", message: error instanceof Error ? error.message.slice(0, 200) : String(error) }); }
  });
  pi.on("message_end", async (event, ctx) => {
    const m = event.message as { role?: string; customType?: string; details?: unknown } | undefined;
    if (m?.role !== "custom" || m.customType !== SUBAGENT_RESULTS_CUSTOM_TYPE) return;
    try { await v7SubResults(ctx, null, m.details); } catch (error) { record("router_v7_subagent", { event: "result_error", message: error instanceof Error ? error.message.slice(0, 200) : String(error) }); }
  });

  // ---------------------------------------------------------------- ROUTER-V7 LIVE A/B (§v7.14.1; params.v7.switches.liveAB)
  const v7LabParams = (): NonNullable<V7Params["switches"]["liveAB"]> | null => (shadowSource() !== null ? null : v7rt()?.params.switches.liveAB ?? null);
  /** Session baselines for the next summary row. */
  const v7LabResetSegment = (lab: V7LiveAbProcessState, s: RouterV7State): void => {
    lab.tasksAtStart = s.taskIndex; lab.userMessages = 0; lab.routerSwitches = 0; lab.sessionUsd = 0; lab.unknownCostCalls = 0; lab.cardUsd = 0; lab.cardUnknownCalls = 0;
    lab.controlStart = null; lab.feedback = { good: 0, bad: 0, merged: 0, abandoned: 0, failed: 0 }; lab.signals = { pr_create: 0, git_push: 0, pr_merge: 0 };
  };
  /** Persist an assignment (resume), hand it to child processes (env), record it and log the assignment row. */
  const v7LabPublish = async (ctx: ExtensionContext, a: V7LiveAbAssignment): Promise<void> => {
    try { pi.appendEntry(V7_LIVEAB_ENTRY_TYPE, a); } catch { /* best effort: the decision row below is the record */ }
    liveAbEnv()[LIVEAB_PARENT_ENV] = v7LiveAbParentEnvValue(a);
    record("router_v7_liveab_assignment", { ...a });
    let proposed: ExactAction | null = null;
    try { proposed = a.armAction === null ? null : parseActionSpec(a.armAction); } catch { proposed = null; }
    await v7ControlRow(ctx, LIVEAB_ASSIGNMENT_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, ...a, weights: { ...a.weights }, random2: [...a.random2] }, proposed);
  };
  /** At session start: the session's unit (precedence in resolveV7LiveAbAssignment). */
  const v7LabAssign = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, p: NonNullable<V7Params["switches"]["liveAB"]>, reason: string | null): Promise<void> => {
    const phiSessionId = phiSessionIdOf(ctx);
    const prev = processState.v7LiveAB;
    if (prev !== undefined && phiSessionId !== null && prev.phiSessionId === phiSessionId) return; // reload of the same session: already assigned
    let persisted: unknown[] = [];
    try {
      const entries = ((ctx as { sessionManager?: { getEntries?: () => unknown } }).sessionManager?.getEntries?.() ?? []) as readonly { type?: unknown; customType?: unknown; data?: unknown }[];
      persisted = entries.filter((e) => e?.type === "custom" && e.customType === V7_LIVEAB_ENTRY_TYPE).map((e) => e.data);
    } catch { persisted = []; }
    const env = liveAbEnv();
    const a = resolveV7LiveAbAssignment({ params: p, env: { liveab: env[LIVEAB_ENV], parent: env[LIVEAB_PARENT_ENV], subagentId: env.PI_SUBAGENT_ID },
      processAssignment: prev?.first ?? null, persisted, unitKey: phiSessionId ?? v.sessionId, unitKind: phiSessionId === null ? "router_session" : "phi_session", phiSessionId, sessionReason: reason });
    processState.v7LiveAB = { first: prev?.first ?? a, current: a, phiSessionId, taskNo: a.task ?? 0, sessionTasks: 0, unitStarted: false, segment: 1, userMessages: 0, tasksAtStart: 0, routerSwitches: 0,
      sessionUsd: 0, unknownCostCalls: 0, cardUsd: 0, cardUnknownCalls: 0, controlStart: null, feedback: { good: 0, bad: 0, merged: 0, abandoned: 0, failed: 0 },
      signals: { pr_create: 0, git_push: 0, pr_merge: 0 }, pendingSignals: new Map() };
    v7LabResetSegment(processState.v7LiveAB, s);
    await v7LabPublish(ctx, a);
    if (a.envOverride === "off") v6Notify(ctx, "router: live A/B overridden by PHI_ROUTER_LIVEAB=off — router arm this session (excluded from the A/B)");
    else if (a.envOverride === "invalid") v6Notify(ctx, `router: ${LIVEAB_ENV} is set but not "off"; ignored (live A/B arm drawn as usual)`, "warning");
    if (a.arm !== "router") v7Status(ctx, `router v7 live A/B: ${a.arm} unit (${a.armAction ?? "unknown"}); no routing`);
  };
  /** A new task (§v7.14.1 unit): the session's first task is the session unit; a later one redraws only on a cold cache. */
  const v7LabTask = async (ctx: ExtensionContext, v: RouterV7Runtime, d: TurnDecision): Promise<void> => {
    const lab = processState.v7LiveAB!;
    const p = v.params.switches.liveAB!;
    const firstTask = lab.sessionTasks === 0;
    lab.sessionTasks += 1;
    lab.taskNo += 1;
    const u = v7UnitDecision({ unit: p.unit, newTask: true, cacheState: d.cache.state, firstTask, source: lab.current.source });
    record("router_v7_liveab_unit", { task: lab.taskNo, cache: d.cache.state, decision: u, arm: lab.current.arm, unitKey: lab.current.unitKey });
    if (u !== "redraw") return;
    const a = v7DrawnAssignment(p, { unitKey: `${lab.phiSessionId ?? v.sessionId}:t${lab.taskNo}`, unitKind: "cold_task", task: lab.taskNo, phiSessionId: lab.phiSessionId, sessionReason: "new_task",
      envOverride: lab.current.envOverride });
    await v7LabSummary("unit_change");
    lab.current = a;
    lab.unitStarted = false;
    await v7LabPublish(ctx, a);
  };
  /** A control / random2 unit's fixed start at a new task: applied at the unit's first task (unless a user hold), else held. */
  const v7LabArmStart = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, lab: V7LiveAbProcessState, current: ExactAction | undefined): Promise<string> => {
    const a = lab.current;
    const first = !lab.unitStarted;
    lab.unitStarted = true;
    let target: ExactAction | null = null;
    try { target = a.armAction === null ? null : parseActionSpec(a.armAction); } catch { target = null; }
    let r: Record<string, unknown>;
    if (!first) r = { kind: "held", reason: "liveab_unit (the unit's start applies once, at its first task)" };
    else if (s.hold !== null) r = { kind: "held", reason: s.hold.kind };
    else if (target === null) r = { kind: "rejected", reason: "no arm action" };
    else if (current === undefined) r = { kind: "refused", reason: "current exact action is unknown" };
    else r = await applyAtTurnStart(ctx, target, current, `router-v7:liveab-${a.arm}-start`);
    if (first) lab.controlStart = String(r.kind);
    if (r.kind === "applied") s.routerApplied = a.armAction;
    record("router_v7_liveab_arm_start", { arm: a.arm, action: a.armAction, first, task: s.taskIndex, applied: r, appliedAction: currentAction(ctx) ?? "unknown" });
    const mk = v7MessageKey(v, s);
    await v7ControlRow(ctx, LIVEAB_CONTROL_START_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, arm: a.arm, action: a.armAction ?? "unknown", first, task: s.taskIndex, outcome: String(r.kind),
      reason: typeof r.reason === "string" ? r.reason.slice(0, 200) : null }, target, mk === null ? {} : { messageKey: mk });
    return String(r.kind);
  };
  /** One summary row per (session, segment); a cold-task unit change closes the segment. */
  const v7LabSummary = async (reason: string): Promise<void> => {
    const lab = processState.v7LiveAB;
    const s = processState.routerV7;
    if (lab === undefined || s === undefined || v7rt() === null) return;
    await v7ControlRow(undefined, LIVEAB_SESSION_SUMMARY_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, arm: lab.current.arm, phiSessionId: lab.phiSessionId, segment: lab.segment, reason: reason.slice(0, 32),
      userMessages: lab.userMessages, tasks: Math.max(0, s.taskIndex - lab.tasksAtStart), routerSwitches: lab.routerSwitches, sessionUsd: Number(lab.sessionUsd.toFixed(9)),
      cardUsd: Number(lab.cardUsd.toFixed(9)), cardUnknownCalls: lab.cardUnknownCalls, unknownCostCalls: lab.unknownCostCalls, costBasis: LIVEAB_COST_BASIS,
      controlStart: lab.current.arm === "router" ? null : lab.controlStart, feedback: { ...lab.feedback }, signals: { ...lab.signals } }, null);
    lab.segment += 1;
    v7LabResetSegment(lab, s);
  };
  // Gateway-card $ and Phi cost of the parent's own calls (the A/B's metric).
  pi.on("message_end", (event) => {
    const lab = processState.v7LiveAB;
    const v = v7rt();
    const m = event.message as { role?: string; provider?: unknown; model?: unknown; usage?: { cost?: { total?: unknown } } } | undefined;
    if (lab === undefined || v === null || m?.role !== "assistant") return;
    const total = m.usage?.cost?.total;
    if (typeof total === "number" && Number.isFinite(total)) lab.sessionUsd += total; else lab.unknownCostCalls += 1;
    try {
      const key = typeof m.provider === "string" && m.provider !== "" && typeof m.model === "string" && m.model !== "" ? `${m.provider}/${m.model}` : null;
      const usd = key === null ? null : cardCallUsd(v.tables.card, key, m.usage);
      if (usd === null) lab.cardUnknownCalls += 1; else lab.cardUsd += usd;
    } catch { lab.cardUnknownCalls += 1; }
  });
  pi.on("tool_call", (event) => {
    const lab = processState.v7LiveAB;
    const cmd = (event.input as { command?: unknown } | undefined)?.command;
    if (lab === undefined || event.toolName !== "bash" || typeof cmd !== "string") return;
    const signals = outcomeSignalsOf(cmd);
    if (signals.length > 0) lab.pendingSignals.set(event.toolCallId, signals);
  });
  pi.on("tool_result", async (event, ctx) => {
    const lab = processState.v7LiveAB;
    const signals = lab?.pendingSignals.get(event.toolCallId);
    if (lab === undefined || signals === undefined) return;
    lab.pendingSignals.delete(event.toolCallId);
    const ok = typeof (event as { isError?: unknown }).isError === "boolean" ? !(event as { isError: boolean }).isError : null;
    for (const signal of signals) {
      if (ok === true) lab.signals[signal] += 1;
      await v7ControlRow(ctx, LIVEAB_OUTCOME_SIGNAL_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, arm: lab.current.arm, signal, source: "agent", ok, toolCallId: event.toolCallId }, null);
    }
  });
  let v7UserBashSeq = 0;
  pi.on("user_bash", async (event) => {
    const lab = processState.v7LiveAB;
    const cmd = (event as { command?: unknown }).command;
    if (lab === undefined || typeof cmd !== "string") return undefined;
    const signals = outcomeSignalsOf(cmd);
    if (signals.length > 0) v7UserBashSeq += 1;
    for (const signal of signals) {
      lab.signals[signal] += 1;
      await v7ControlRow(undefined, LIVEAB_OUTCOME_SIGNAL_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, arm: lab.current.arm, signal, source: "user_bash", ok: null, toolCallId: `user_bash:${v7UserBashSeq}` }, null);
    }
    return undefined;
  });
  pi.on("session_shutdown", async (event) => {
    const r = (event as { reason?: unknown } | undefined)?.reason;
    await v7LabSummary(typeof r === "string" && r !== "" ? r.slice(0, 32) : "unknown");
  });
  pi.on("session_start", async (event, ctx) => {
    const v = v7rt();
    if (v === null || boundary().status.kind === "disabled") return;
    const pin = processState.routerV7?.hold?.kind === "user_pin" ? processState.routerV7.hold : null;
    const pinSubagents = pin === null ? null : processState.routerV7?.pinSubagents ?? null;
    await v7ChannelInvalidate(ctx, "session_start");
    // An invalid userChannel section disables only the channel: say so once per process, not only in the install summary.
    const uc = v.params.userChannel;
    if (uc != null && uc.error !== null && !v7ChannelInvalidWarned) {
      v7ChannelInvalidWarned = true;
      record("router_v7_user_channel_invalid", { error: uc.error });
      v6Notify(ctx, `router v7: params.v7.userChannel is invalid (${uc.error}); user-channel answers are not routed (the rest of the router runs)`, "warning");
    }
    const s = processState.routerV7 = v7Fresh();
    s.hold = pin;
    s.pinSubagents = pinSubagents;
    const r = (event as { reason?: unknown } | undefined)?.reason;
    s.sessionReason = typeof r === "string" && r !== "" ? r.slice(0, 32) : null;
    s.sessionHasMessages = v7PhiSessionHasMessages(ctx);
    // §v7.7 (amended 2026-10-13): a CLI model flag on a session with no prior messages is the user's explicit pick: a
    // task-scoped manual hold, released at the next new task like a /model selection (a pin in force is kept).
    if (s.hold === null && !s.sessionHasMessages && modelSelectingArgv(options.argv ?? process.argv).length > 0) {
      const cur = currentAction(ctx);
      if (cur !== undefined) {
        s.hold = { kind: "manual_task", action: formatActionSpec(cur), atPoint: 0 };
        s.lastUserSelect = formatActionSpec(cur);
        record("router_v7_user_select", { via: "cli", action: formatActionSpec(cur), hold: "manual_task", why: "cli --model" });
      }
    }
    v7Status(ctx, `router v7${shadowSource() !== null ? " shadow" : ""}: ready${v.jev === null ? " (Jev off: default tier)" : ""}`);
    const lp = v7LabParams();
    if (lp !== null) await v7LabAssign(ctx, v, s, lp, s.sessionReason);
    else if (v.params.switches.liveAB !== null) record("router_v7_liveab_assignment", { skipped: "shadow mode: nothing is applied, so there is no control arm" });
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (v7rt() === null || boundary().status.kind === "disabled") return undefined;
    await routerV7Turn(ctx, (event ?? {}) as Parameters<typeof routerV7Turn>[1]);
    return undefined;
  });
  pi.on("agent_start", () => { const s = v7state(); if (s !== null) s.running = true; });
  // §v7.4.1 user channel: a step is turn_start..turn_end; tool_result stages (never moves the model), turn_end settles.
  pi.on("turn_start", async (_event, ctx) => { if (v7rt() !== null) await v7ChannelInvalidate(ctx, "turn_start without a settled turn_end"); });
  pi.on("tool_result", async (event, ctx) => {
    const v = v7rt();
    const s = v7state();
    if (v === null || s === null || boundary().status.kind === "disabled") return undefined;
    const a = v7ChannelAnswer(v, event as Parameters<typeof v7ChannelAnswer>[1]);
    if (a === null) return undefined;
    // Synchronous: parallel tool results may overlap; the first eligible arrival is the step's first answer.
    const step = v7Chan;
    const phase = step.firstUsed ? "later" as const : "first" as const;
    step.firstUsed = true;
    step.operatorAt ??= v7OperatorEpoch;
    step.queue = step.queue.then(() => v7ChannelDecide(ctx, v, s, step, a, phase)).catch(() => undefined);
    await step.queue;
    return undefined;
  });
  pi.on("turn_end", async (_event, ctx) => {
    const step = v7Chan;
    if (!step.firstUsed) return;
    await step.queue;
    if (step !== v7Chan) return;
    v7Chan = v7ChannelFresh(step.gen + 1);
    const v = v7rt();
    const s = v7state();
    if (step.entries.length === 0) return;
    if (v === null || s === null || step.v !== v || step.s !== s) {
      record("router_v7_user_channel_invalidated", { why: "runtime or session changed before turn_end", answers: step.entries.length, jevCalls: step.entries.reduce((a, x) => a + x.d.jevCalls.length, 0) });
      return;
    }
    await v7ChannelSettle(ctx, v, s, step);
  });
  pi.on("agent_end", () => {
    const s = v7state();
    if (s === null) return;
    s.running = false;
    // Review fix (S3): the v7 turn-wave breaker's state at each agent end (routerV41.jev is null on a v7 arm).
    const b = v7rt()?.breaker;
    if (b != null) record("router_v7_jev_breaker", { ...b.snapshot() });
  });
  pi.on("after_provider_response", (event) => {
    const s = v7state();
    if (s === null) return;
    const e = event as { status?: unknown; headers?: unknown };
    const obs = servedFromHeaders(e.status, e.headers);
    s.served = obs === null ? null : { obs, call: providerCalls };
  });
  // cache-state/v1 input: every served main-thread call's usage on the line Phi really called (shadow: not the virtual action).
  pi.on("message_end", (event, ctx) => {
    const s = v7state();
    const m = event.message as { role?: string; provider?: unknown; model?: unknown; stopReason?: unknown; usage?: { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown } } | undefined;
    if (s === null || m?.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted") return;
    const real = obsAction(ctx);
    const line = typeof m.provider === "string" && m.provider !== "" && typeof m.model === "string" && m.model !== "" ? `${m.provider}/${m.model}` : real === undefined ? null : `${real.providerId}/${real.modelId}`;
    if (line === null) return;
    const n = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
    const served = s.served !== null && s.served.call === providerCalls ? s.served.obs : null;
    s.usage.record({ line, action: real === undefined ? line : formatActionSpec(real), endedAt: v7Clock(), input: n(m.usage?.input), cacheRead: n(m.usage?.cacheRead), cacheWrite: n(m.usage?.cacheWrite),
      gatewayFallback: served === null ? null : served.gatewayFallback, backend: served?.upstreamModel ?? null, unitModel: served?.gatewayFallback === true ? null : line });
  });
  pi.on("session_before_compact", (event) => {
    const s = v7state();
    if (s === null) return undefined;
    const e = event as { preparation?: { tokensBefore?: unknown }; reason?: unknown; willRetry?: unknown };
    const tb = e.preparation?.tokensBefore;
    s.pendingCompaction = { tokensBefore: typeof tb === "number" && Number.isFinite(tb) ? tb : null, reason: typeof e.reason === "string" ? e.reason.slice(0, 32) : "unknown", willRetry: e.willRetry === true, runInProgress: s.running };
    return undefined;
  });
  pi.on("session_compact", async (event, ctx) => {
    if (v7rt() === null || boundary().status.kind === "disabled") return;
    await routerV7Compaction(ctx, (event ?? {}) as { reason?: unknown; willRetry?: unknown });
  });
  // §v7.7: a /model or Ctrl+P selection (not a restore, not the router's own setter) holds the main thread for the task; a
  // bare thinking_level_select counts only after the session's first message (Phi may emit one while applying startup flags).
  /** The CLI `--model [provider/]id[:thinking]` (with `--provider`) names this action's model. */
  const v7IsCliModel = (a: ExactAction): boolean => {
    const argv = options.argv ?? process.argv;
    const val = (flag: string): string | null => {
      for (let i = 0; i < argv.length; i++) {
        const x = argv[i]!;
        if (x === flag) return argv[i + 1] ?? null;
        if (x.startsWith(`${flag}=`)) return x.slice(flag.length + 1);
      }
      return null;
    };
    const m = val("--model");
    if (m === null) return false;
    const ref = m.split(":")[0]!;
    const provider = ref.includes("/") ? ref.slice(0, ref.indexOf("/")) : val("--provider");
    const id = ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : ref;
    return id === a.modelId && (provider === null || provider === a.providerId);
  };
  const v7UserSelect = async (ctx: ExtensionContext, what: "model_select" | "thinking_level_select"): Promise<void> => {
    const v = v7rt();
    const s = v7state();
    if (v === null || s === null || setterCause.getStore() === mutationToken || (what === "thinking_level_select" && !s.firstMessageSeen)) return;
    const cur = currentAction(ctx);
    if (cur === undefined) return;
    // Review fix (S3): before the first message, a model_select of the CLI --model is Phi applying its startup flags, not a pick.
    if (what === "model_select" && !s.firstMessageSeen && v7IsCliModel(cur)) {
      // Phi applying the CLI --model (the user's explicit pick, §v7.7 amended 2026-10-13): the seeded task hold follows it.
      if (s.hold?.kind === "manual_task" && s.hold.atPoint === 0) { s.hold = { kind: "manual_task", action: formatActionSpec(cur), atPoint: 0 }; s.lastUserSelect = formatActionSpec(cur); }
      record("router_v7_user_select", { via: what, action: formatActionSpec(cur), hold: s.hold?.kind ?? "none", why: "startup --model" });
      return;
    }
    s.lastUserSelect = formatActionSpec(cur);
    v7OperatorEpoch += 1;
    const pinned = s.hold?.kind === "user_pin";
    if (!pinned) s.hold = { kind: "manual_task", action: formatActionSpec(cur), atPoint: s.decisionPoints };
    record("router_v7_user_select", { via: what, action: formatActionSpec(cur), hold: s.hold!.kind });
    const rt = runtime()!.routerV41!;
    processState.routerV41 ??= { started: false, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: "user_select",
      detail: { source: what, scope: pinned ? "session" : "task", action: formatActionSpec(cur), note: pinned ? "selection while a /router use pin holds" : "holds this task and its follow-ups; the router resumes at the next new task" },
      actions: v41Actions(cur, cur, "router-v7:user_select") } as unknown as DecisionLogRecord);
  };
  pi.on("model_select", async (event, ctx) => {
    if ((event as { source?: unknown } | undefined)?.source === "restore") return;
    await v7UserSelect(ctx, "model_select");
  });
  pi.on("thinking_level_select", async (_event, ctx) => { await v7UserSelect(ctx, "thinking_level_select"); });

  // ROUTER-V5 serving (switch servingFallback): provider-outage health + named fallback from params.pool. Installed last so
  // its before_agent_start / turn_end handlers see the action the router just applied (src/router-v41/serving-phi.ts).
  // Served model names (gateway card servedBy) map an out-of-pool action onto the pool; pinned card unavailable → no mapping (degrade served_names).
  let servedNames: ServedNames | null | undefined;
  const servingServedNames = (): ServedNames | undefined => {
    if (servedNames === undefined) {
      try { servedNames = (options.loadServedNames ?? loadServedNames)(); } catch (error) {
        servedNames = null;
        degrade("served_names", error instanceof Error ? error.message : String(error));
      }
    }
    return servedNames ?? undefined;
  };
  // Dominance price / token-unit tables, loaded once; a table that fails to load is null (no removal on that axis), logged and degraded loudly.
  let dominanceTables: { readonly key: unknown; readonly tables: Pick<DominanceInputs, "card" | "tokenRatio"> } | undefined;
  const servingDominanceTables = (): Pick<DominanceInputs, "card" | "tokenRatio"> => {
    const ev = runtime()?.routerV41?.v6?.params.ev ?? null;
    const key = ev?.tokenRatio ?? null;
    if (dominanceTables !== undefined && dominanceTables.key === key) return dominanceTables.tables;
    const failed: string[] = [];
    let cardSource = "unavailable";
    let card: Record<string, DominancePrices> | null = null;
    try {
      const raw = (options.readServingDominanceCard ?? (() => readFileSync(GATEWAY_PRICE_CARD_V2_PATH)))();
      const sha = createHash("sha256").update(raw).digest("hex");
      if (sha !== GATEWAY_PRICE_CARD_V2_SHA256) throw new Error("gateway price card v2 digest mismatch");
      const parsed = parseGatewayCard(JSON.parse(raw.toString("utf8")), `gateway-price-card-v2 sha256:${sha.slice(0, 12)}`);
      card = Object.fromEntries(Object.entries(parsed.models).map(([k, m]) => [k, { short: m.short, long: m.long }]));
      cardSource = parsed.source;
    } catch (error) { failed.push(`gateway-price-card-v2: ${error instanceof Error ? error.message : String(error)}`); }
    let tokenRatio: TokenRatioParams | null = ev?.tokenRatio ?? null;
    let tokenRatioSource = "params.v6.ev.tokenRatio";
    if (tokenRatio === null) {
      try {
        const raw = (options.readServingDominanceTokenRatio ?? (() => readFileSync(new URL(`../${COLD_TOKEN_RATIO_PATH}`, import.meta.url))))();
        const p = JSON.parse(raw.toString("utf8")) as { revision?: unknown; params?: { groups?: unknown; ratios?: unknown } };
        tokenRatio = parseTokenRatioParams({ revision: p.revision, groups: p.params?.groups, ratios: p.params?.ratios, evidenceRef: COLD_TOKEN_RATIO_PATH });
        tokenRatioSource = `${COLD_TOKEN_RATIO_PATH} sha256:${createHash("sha256").update(raw).digest("hex").slice(0, 12)}`;
      } catch (error) { tokenRatioSource = "unavailable"; failed.push(`${COLD_TOKEN_RATIO_PATH}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    record("router_v5_serving_dominance_tables", { card: cardSource, tokenRatio: tokenRatioSource, ...(failed.length === 0 ? {} : { unavailable: failed }) });
    if (failed.length > 0) degrade("serving_dominance_tables", failed.join("; "));
    dominanceTables = { key, tables: { card, tokenRatio } };
    return dominanceTables.tables;
  };
  servingHandle = installServing(pi, {
    config: () => {
      const p = runtime()?.routerV41?.section.params.params;
      if (p === undefined || p.switches.servingFallback !== true || p.serving === undefined || p.pool === undefined || boundary().status.kind === "disabled") return undefined;
      // ROUTER-V6 (review L2): `/router off` is plain Phi — no serving stand-ins / returns either.
      if (runtime()?.routerV41?.v6 != null && v6state()?.controls.routerOn === false) return undefined;
      const names = servingServedNames();
      // Seen from the router's intended action (serving's own record of it; updated at every observed call / boundary).
      // Outage-fallback dominance (loaded lazily, at the first fallback with ≥ 2 candidates): the cost guard's realized volumes
      // (v6: SWE table per params; else the pool's τ² values), the pinned gateway card, and token-ratio k (params.v6.ev.tokenRatio, else the catalogue table).
      const dominanceCost = (): DominanceInputs => ({ volumes: runtime()?.routerV41?.v6 != null ? v6RealizedOpts() : DOMINANCE_VOLUME_DEFAULT, ...servingDominanceTables() });
      return { params: p.serving, pool: v6VariantPool(p.pool, servingHandle?.snapshot().intended ?? null), onlineHealth: p.switches.servingOnlineHealth === true, refusalFallback: p.switches.servingRefusalFallback === true, ...(names === undefined ? {} : { servedNames: names }), dominanceCost };
    },
    // Refusal exclusions are task-scoped (router v6 task counter; null without v6 = never cleared by task).
    // ROUTER-V7 (S4 review fix 1): a v7 turn start / re-pick / applied switch is serving's task change.
    taskKey: () => (runtime()?.routerV41?.v6 != null ? String(v6state()?.tasks ?? "unknown") : runtime()?.routerV41?.v7 != null && shadowSource() === null ? `v7:${processState.routerV7?.servingKey ?? 0}` : null),
    // Health, breakers and per-model deadlines observe the model Phi really called (shadow: not the virtual action).
    observedAction: obsAction,
    eventTime: () => shadow.task()?.atMs ?? null,
    // Shadow suppresses ctx.abort and re-issue notes: an aborted run signal is the user's, and no re-issue is pending.
    isShadow: () => shadowSource() !== null,
    // A new task's start in force restarts serving's intended action; a refused (transient) start retargets a stand-in to
    // that start; a rejected (lasting) one drops the stand-in; a start held by a user pin keeps the stand-in returning to the pinned action.
    taskStart: () => (runtime()?.routerV41?.v6 != null ? v6state()?.taskStart ?? null : runtime()?.routerV41?.v7 != null && shadowSource() === null ? processState.routerV7?.servingStart ?? null : null),
    // ROUTER-V6 target window check of every fallback / return target (switch off → undefined: decisions unchanged).
    windowGate: (ctx) => v6WindowGate(ctx),
    currentAction,
    // A ladder target decided but not yet applied (pending error-signal / trajectory / fact-policy escalation) is not the
    // intended serving action: reading it as one made serving "return" to it at turn_end, applying the escalation without
    // its note (found by the router-v6 extension test; affected the v5 wide arm's trajectory path too).
    latched: () => {
      const st = processState.routerV41;
      if (st === undefined) return null;
      if (st.errorSignals?.pending !== undefined || st.trajectory?.pending !== undefined) return null;
      // ROUTER-V6 (review M2): only a latch the router actually applied (with its note) is an intended serving action.
      const vs = runtime()?.routerV41?.v6 != null ? v6state() : null;
      if (vs !== null && st.ladder.latchedAction !== null && (vs.lastApplied === null || !sameAction(vs.lastApplied, st.ladder.latchedAction))) return null;
      return st.ladder.latchedAction;
    },
    // A blocked continuity boundary (unknown tool ownership, a user control) refuses the router's own switches, but not an
    // escape from a failing / refusing model (router-v6 §Pin: serving may stand in while a pin holds). A user control during
    // that transaction still aborts it (userControlEpoch). fallback_return stays blocked: it would undo a user selection.
    apply: async (ctx, target, issuing, cause) => {
      const escape = SERVING_ESCAPE_CAUSES.has(cause);
      const st = boundary().status.kind;
      if (st === "disabled" || (st === "blocked" && !escape)) return { kind: "rejected", reason: `boundary is ${st}` };
      let owning = true;
      const epoch = userControlEpoch;
      const apply: ApplyExactAction = createTransactionalApplication({
        currentAction: () => currentAction(ctx),
        findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
        setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
        setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
        ownershipIsCurrent: () => owning && boundary().status.kind !== "disabled" && (escape ? userControlEpoch === epoch : boundary().status.kind !== "blocked"),
        issuingActionMatches: (action) => sameAction(action, issuing),
      });
      try {
        return await runAsControlMutation(gateCause(cause, target), () => apply(target, issuing, []));
      } catch {
        return { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
      } finally {
        owning = false;
      }
    },
    record,
    logRow: async (body, proposed, readback, shadowMeta) => {
      const rt = runtime()?.routerV41;
      if (rt === undefined || processState.routerV41 === undefined) return;
      await v41Log({
        ...v41Header(rt.log, v41RecordId(), v41Now(), processState.routerV41.step), ...body,
        actions: v41Actions(proposed, readback, "router-v6:serving"),
      } as DecisionLogRecord, shadowMeta as Readonly<Record<string, unknown>> | undefined);
    },
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

type TaskStartStatus = "in_force" | "held" | "refused" | "rejected";
/**
 * Serving's view of a task start (ServingDeps.taskStart): applied / unchanged -> in_force; held (user pin); refused =
 * transient (blocked or disabled boundary, unknown current action); anything else (the transactional apply rejected it:
 * target absent from the live registry, setter refused, readback mismatch) -> rejected.
 */
function taskStartStatus(kind: unknown): TaskStartStatus {
  return kind === "applied" || kind === "unchanged" ? "in_force" : kind === "held" ? "held" : kind === "refused" ? "refused" : "rejected";
}

/** Shadow footer status after a decision-log row could not be written. */
const SHADOW_LOG_FAILED_STATUS = "router: shadow (log write failed)";

/** Shadow shutdown: time a handler with its own wait leaves of the shared deadline for its last rows. */
const SHADOW_SHUTDOWN_RESERVE_MS = 250;

/** record() events mirrored to the decision log in shadow (shadow_record rows). */
const SHADOW_RECORD_EVENTS = /^(gate_disabled|gate_installed|router_v7_jev_breaker|router_degraded|router_v6_pool_unavailable.*|router_v41_policy_unselectable|router_v6_gateway_fallback|router_v5_serving.*|router_v6_user_select|router_v6_jev_unavailable|router_v6_cap_reached|router_v6_held|router_v41_stop)$/;

/** Metadata projection of a diagnostic: scalars, strings ≤ 200 chars, arrays ≤ 20, objects ≤ 30 keys and 3 levels. */
function shadowMeta(v: unknown, depth = 0): unknown {
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") return v.length > 200 ? `${v.slice(0, 200)}…` : v;
  if (depth >= 3) return "[omitted]";
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => shadowMeta(x, depth + 1));
  if (typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 30).map(([k, x]) => [k.slice(0, 64), shadowMeta(x, depth + 1)]));
  return "[omitted]";
}

/** What each degraded input does to the router (notice / stderr / record text). */
const DEGRADED_EFFECT: Readonly<Record<DegradedCheck, string>> = Object.freeze({
  realized_tokens_pin: "SWE realized-token table unavailable: EV token volumes fall back to the pool's or stay unknown",
  ev_calibration_pin: "EV calibration unavailable: every EV is unknown, so EV-gated switches are held",
  rate_card: "rate card unavailable: every boundary cost is unknown",
  jev_model_pin: "Jev answered from another model than its pin: those answers are dropped (deterministic fallbacks decide)",
  served_names: "pinned gateway card unavailable: models outside the router pool get no outage fallback",
  coldpoint_tables: "cold-point shadow table unavailable: the shadow logs the affected fields unknown (log only, no routing effect)",
  serving_dominance_tables: "gateway card or token-ratio table unavailable: outage fallback keeps dominated candidates (none without the card; no cross-family removal without the token ratio)",
});

/** Serving switches that escape a failing / refusing model (serving-phi.ts apply cause): exempt from a blocked boundary. */
const SERVING_ESCAPE_CAUSES: ReadonlySet<string> = new Set(["router-v5-serving:fallback_outage", "router-v5-serving:fallback_refusal"]);

export default function continuityBoundaryGate(pi: ExtensionAPI): void {
  // Before any tool runs: Phi's bash tool and sub-agent children copy process.env at spawn, so the Jev key and its file
  // path leave the environment here; every Jev client then resolves the kept key (src/layers/jev/api-key.ts).
  hideJevKeyFromEnvironment();
  // The retired phir alias (and only harnesses that test telemetry) sets the session marker: say how to move to /auto.
  const fromPhirAlias = process.env[TELEMETRY_SESSION_ENV] === "1";
  installContinuityBoundaryGate(pi, { telemetry: phirTelemetryForProcess() });
  if (fromPhirAlias) pi.on("session_start", (_event, ctx) => { notifyPhirRetired(ctx); });
}

/** One line per process for a session started by the retired phir alias. */
export const PHIR_RETIRED_NOTICE = "phir is retired: run scripts/install-phir.sh --uninstall in your phi-router checkout, then type /auto on in plain phi (docs/guides/auto.md)";
const PHIR_RETIRED_SHOWN = Symbol.for("phi-router.phir-retired-notice.v1");
function notifyPhirRetired(ctx: ExtensionContext): void {
  const g = globalThis as Record<symbol, unknown>;
  if (g[PHIR_RETIRED_SHOWN] === true) return;
  g[PHIR_RETIRED_SHOWN] = true;
  try { (ctx as { ui?: { notify?: (m: string, t?: string) => void } }).ui?.notify?.(PHIR_RETIRED_NOTICE, "warning"); } catch { /* UI is best effort */ }
}
