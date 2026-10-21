/**
 * Cross-cutting primitives shared by every contract module.
 * Keep this file tiny: only types that several modules must agree on.
 * Contract authority: SPEC.md §3, §7, §10, §21 (unknown values remain unknown).
 */

/** Effort labels are Phi thinking levels; they are provider controls, not comparable compute. */
export type EffortLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORT_LEVELS: readonly EffortLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Exact live action. Provider ID is part of semantic selection (SPEC §3, §10). */
export interface ExactAction {
  readonly providerId: string;
  readonly modelId: string;
  readonly effort: EffortLevel;
}

/** A content digest. IDs identify records; digests are separate fields (SPEC §7). */
export type Digest = `sha256:${string}`;

/**
 * Evidence-bearing value. Unknown values stay unknown with a reason;
 * `not_applicable` is only for relationships that genuinely do not exist (SPEC §7, §21).
 */
export type Known<T> = { readonly state: "known"; readonly value: T; readonly source: string };
export type Unknown = { readonly state: "unknown"; readonly reason: string };
export type NotApplicable = { readonly state: "not_applicable"; readonly reason: string };
export type Evidence<T> = Known<T> | Unknown | NotApplicable;

export function known<T>(value: T, source: string): Known<T> {
  return { state: "known", value, source };
}
export function unknown(reason: string): Unknown {
  return { state: "unknown", reason };
}
export function notApplicable(reason: string): NotApplicable {
  return { state: "not_applicable", reason };
}
export function isKnown<T>(e: Evidence<T>): e is Known<T> {
  return e.state === "known";
}

/** Coverage of an observation dimension within a declared scope (SPEC §21). */
export type Coverage = "complete" | "partial" | "unknown";

/** Router operating modes (SPEC §12). New installations default to shadow. */
export type RouterMode = "off" | "shadow" | "automatic";

/** Milliseconds since the Unix epoch, from the observer's clock. */
export type EpochMs = number;
