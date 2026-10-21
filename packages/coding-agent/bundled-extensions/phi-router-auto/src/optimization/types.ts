import type { ExactAction } from "../contracts/core.ts";

/** Numeric features extracted from an admitted routing view, never grader-only data. */
export type FeatureVector = Readonly<Record<string, number>>;
export interface OutcomeObservation {
  readonly groupId: string;
  readonly partition: "selection" | "calibration" | "confirmation";
  readonly action: ExactAction;
  readonly features: FeatureVector;
  readonly quality: number | null;
  readonly nominalUsd: number | null;
  readonly wallMs: number | null;
  readonly sourceDigest: string;
}
export interface ActionPrediction {
  readonly actId: string;
  readonly action: ExactAction;
  readonly qualityMean: number | null;
  readonly qualityLower: number | null;
  readonly nominalUsd: number | null;
  readonly support: number;
  readonly uncertainty: number | null;
  readonly reason: string;
}
export interface PredictionRequest {
  readonly features: FeatureVector;
  readonly actions: readonly { readonly actId: string; readonly action: ExactAction }[];
  readonly excludeGroupId?: string;
}
export function exactActionKey(action: ExactAction): string {
  return JSON.stringify([action.providerId, action.modelId, action.effort]);
}
