export const STAGE_BASELINE_REVISION = "switchyard-stage-transparent/v1" as const;

export type ErrorClassification =
  | "model_action_failure"
  | "retryable_provider_failure"
  | "tool_protocol_failure"
  | "environment_dependency"
  | "evaluator_failure"
  | "unknown";

export interface RawExecutionError {
  /** Explicit producer classification; this function does not infer origin from message text. */
  readonly origin: "model" | "provider" | "tool" | "protocol" | "environment" | "dependency" | "evaluator" | "unknown";
  readonly retryable: boolean | null;
}

export interface ClassifiedExecutionError {
  readonly classification: ErrorClassification;
  readonly retryable: boolean | null;
  readonly attributionSupportsModelInadequacy: boolean;
}

export function classifyExecutionError(error: RawExecutionError): ClassifiedExecutionError {
  switch (error.origin) {
    case "model":
      return { classification: "model_action_failure", retryable: error.retryable, attributionSupportsModelInadequacy: true };
    case "provider":
      return error.retryable === true
        ? { classification: "retryable_provider_failure", retryable: true, attributionSupportsModelInadequacy: false }
        : { classification: "unknown", retryable: error.retryable, attributionSupportsModelInadequacy: false };
    case "tool":
    case "protocol":
      return { classification: "tool_protocol_failure", retryable: error.retryable, attributionSupportsModelInadequacy: false };
    case "environment":
    case "dependency":
      return { classification: "environment_dependency", retryable: error.retryable, attributionSupportsModelInadequacy: false };
    case "evaluator":
      return { classification: "evaluator_failure", retryable: error.retryable, attributionSupportsModelInadequacy: false };
    case "unknown":
      return { classification: "unknown", retryable: error.retryable, attributionSupportsModelInadequacy: false };
  }
}

export interface StageDimensions {
  readonly severity: number;
  readonly spinning: number;
  readonly exploring: number;
  readonly productionIntensity: number;
}

export interface StageInput {
  readonly agentId: string | null;
  readonly dimensions: StageDimensions;
  readonly errors: readonly RawExecutionError[];
  readonly repeatedFailures: number;
  readonly compaction: boolean;
  readonly cleanPassingTest: boolean;
  readonly hasToolSignals: boolean;
}

export interface StageHoldState {
  readonly agentId: string | null;
  readonly remaining: number;
}

export function emptyStageHold(): StageHoldState {
  return { agentId: null, remaining: 0 };
}

export interface StageConfig {
  readonly ambiguityHalfWidth: number;
  readonly capableHoldInvocations: number;
}

export interface StageHeuristic {
  readonly revision: typeof STAGE_BASELINE_REVISION;
  readonly dimensions: StageDimensions;
  readonly signedScore: number;
  /** Historical display transform only; deliberately not named probability. */
  readonly displayValue: number;
  readonly confidence: number;
  readonly calibratedProbability: false;
  readonly ambiguityBand: readonly [number, number];
  readonly hardRuleFlag: 1 | null;
  readonly classifiedErrors: readonly ClassifiedExecutionError[];
}

export interface StageDecision {
  readonly decision: "efficient" | "capable" | "abstain";
  readonly source: "dimensions" | "override" | "hold" | "no_signal";
  readonly reason: string;
  readonly nextHold: StageHoldState;
  readonly heuristic: StageHeuristic;
  readonly inputEcho: StageInput;
}

function validateUnit(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new RangeError(`${name} must be in [0, 1]`);
}

function score(dimensions: StageDimensions): number {
  return Math.tanh(5 * 0.10 * (
    dimensions.severity / 0.7
    + dimensions.spinning
    + dimensions.exploring
    - dimensions.productionIntensity
  ));
}

function holdFor(agentId: string | null, remaining: number): StageHoldState {
  return { agentId, remaining };
}

export function decideStage(input: StageInput, priorHold: StageHoldState, config: StageConfig): StageDecision {
  validateUnit("severity", input.dimensions.severity);
  validateUnit("spinning", input.dimensions.spinning);
  validateUnit("exploring", input.dimensions.exploring);
  validateUnit("productionIntensity", input.dimensions.productionIntensity);
  if (!Number.isInteger(input.repeatedFailures) || input.repeatedFailures < 0) throw new RangeError("repeatedFailures must be a non-negative integer");
  if (!Number.isFinite(config.ambiguityHalfWidth) || config.ambiguityHalfWidth < 0 || config.ambiguityHalfWidth >= 0.5) throw new RangeError("ambiguityHalfWidth must be in [0, 0.5)");
  if (!Number.isInteger(config.capableHoldInvocations) || config.capableHoldInvocations < 0) throw new RangeError("capableHoldInvocations must be a non-negative integer");

  const classifiedErrors = input.errors.map(classifyExecutionError);
  const signedScore = score(input.dimensions);
  const displayValue = (signedScore + 1) / 2;
  const band = [0.5 - config.ambiguityHalfWidth, 0.5 + config.ambiguityHalfWidth] as const;
  const modelAttributedFailure = classifiedErrors.some((error) => error.attributionSupportsModelInadequacy);
  const capableOverride = input.compaction
    || (modelAttributedFailure && (input.repeatedFailures >= 2 || input.dimensions.severity >= 0.9));
  const heuristic: StageHeuristic = {
    revision: STAGE_BASELINE_REVISION,
    dimensions: input.dimensions,
    signedScore,
    displayValue,
    confidence: Math.abs(signedScore),
    calibratedProbability: false,
    ambiguityBand: band,
    hardRuleFlag: capableOverride ? 1 : null,
    classifiedErrors,
  };

  let hold = input.cleanPassingTest ? emptyStageHold() : priorHold;
  if (!input.hasToolSignals) {
    return { decision: "abstain", source: "no_signal", reason: "no tool signal; hold not consumed", nextHold: hold, heuristic, inputEcho: input };
  }
  if (capableOverride) {
    hold = holdFor(input.agentId, config.capableHoldInvocations);
    return { decision: "capable", source: "override", reason: input.compaction ? "compaction Stage override" : "model-attributed repeated/critical failure Stage override", nextHold: hold, heuristic, inputEcho: input };
  }

  // A fresh capable dimensions decision resets the bounded hold. Otherwise an
  // existing capable hold suppresses a reversal until consumed or released.
  if (displayValue > band[1]) {
    return { decision: "capable", source: "dimensions", reason: "Stage display transform above ambiguity band", nextHold: holdFor(input.agentId, config.capableHoldInvocations), heuristic, inputEcho: input };
  }
  const holdMatches = hold.remaining > 0 && (hold.agentId === null || input.agentId === hold.agentId);
  if (holdMatches) {
    return { decision: "capable", source: "hold", reason: "bounded capable hold consumed by tool-signal invocation", nextHold: holdFor(hold.agentId, hold.remaining - 1), heuristic, inputEcho: input };
  }

  if (displayValue < band[0]) {
    return { decision: "efficient", source: "dimensions", reason: "Stage display transform below ambiguity band", nextHold: emptyStageHold(), heuristic, inputEcho: input };
  }
  return { decision: "abstain", source: "dimensions", reason: "Stage display transform inside or equal to ambiguity band", nextHold: emptyStageHold(), heuristic, inputEcho: input };
}
