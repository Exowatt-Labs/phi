/**
 * Live catalogue snapshot and exact action table (SPEC §10, §10.1).
 *
 * Types below are the shared boundary other modules import. Functions are
 * implemented in this file by the catalogue slice owner.
 */
import type { Digest, EffortLevel, EpochMs, ExactAction } from "./core.ts";

/**
 * The subset of a Phi `Model` the router reads. Identities are preserved
 * verbatim; nothing here is rewritten or aliased (SPEC §10).
 * Mirrors `Model<Api>` from @earendil-works/pi-ai 0.83.0 (id, provider,
 * reasoning, thinkingLevelMap, input, contextWindow, maxTokens).
 */
export interface PhiModelLike {
  readonly provider: string;
  readonly id: string;
  readonly name?: string;
  readonly api?: string;
  readonly reasoning: boolean;
  /** Missing keys use provider defaults; `null` marks a level unsupported. */
  readonly thinkingLevelMap?: Partial<Record<EffortLevel, string | null>>;
  readonly input?: readonly ("text" | "image")[];
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  /** Per-million-token nominal rates from Phi's installed registry; Phi prices `message.usage.cost` from these. */
  readonly cost?: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
}

/** One caller-visible model as observed from Phi at `observedAt`. */
export type CatalogueUnknownField = "api" | "inputModalities" | "contextWindow" | "maxOutputTokens";
export type CatalogueIdentityField = "providerId" | "modelId";

/** Typed rejection for provider/model identities with no meaningful characters. */
export class CatalogueIdentityError extends Error {
  readonly code = "invalid_catalogue_identity";
  readonly field: CatalogueIdentityField;

  constructor(field: CatalogueIdentityField) {
    super(`invalid catalogue ${field}: identity must be a non-empty string with a non-whitespace/control character`);
    this.name = "CatalogueIdentityError";
    this.field = field;
  }
}

/**
 * Validate native identity structure without normalizing or aliasing it.
 * Strings containing any meaningful character remain valid, including IDs with
 * punctuation, spaces, or provider-specific delimiters.
 */
export function assertCatalogueIdentity(
  field: CatalogueIdentityField,
  value: unknown,
): asserts value is string {
  if (typeof value !== "string" || !/[^\p{White_Space}\p{C}]/u.test(value)) {
    throw new CatalogueIdentityError(field);
  }
}

export interface CatalogueEntry {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName: string | null;
  readonly api: string | null;
  readonly reasoning: boolean;
  /** Exact effort labels Phi will accept for this model, in canonical order. */
  readonly supportedEfforts: readonly EffortLevel[];
  readonly inputModalities: readonly ("text" | "image")[];
  readonly contextWindow: number | null;
  readonly maxOutputTokens: number | null;
  /** Capability fields absent from Phi; placeholder values remain explicitly unknown. */
  readonly unknownFields: readonly CatalogueUnknownField[];
  /** Whether Phi reports credentials/availability for this model at snapshot time. */
  readonly available: boolean;
}

export interface CatalogueSnapshot {
  /** Router-owned `cat_` ID. */
  readonly catId: string;
  readonly observedAt: EpochMs;
  /** Where the entries came from, e.g. `phi:modelRegistry.getAvailable@0.83.0-exo.38`. */
  readonly source: string;
  readonly entries: readonly CatalogueEntry[];
  /** Digest over entries in canonical form. */
  readonly digest: Digest;
}

/** One legal exact triple with its stable opaque `act_` ID (SPEC §10). */
export interface ActionTableEntry {
  readonly actId: string;
  readonly action: ExactAction;
  /** Immutable capability binding used by eligibility and stale checks (SPEC §10, §12). */
  readonly capabilities: {
    readonly contextWindow: number | null;
    readonly maxOutputTokens: number | null;
    readonly inputModalities: readonly ("text" | "image")[];
    readonly api: string | null;
    readonly available: boolean;
    /** Capability fields absent from Phi; placeholder values remain explicitly unknown. */
    readonly unknownFields: readonly CatalogueUnknownField[];
  };
  /** Index in the stable ordered table. */
  readonly ordinal: number;
}

export interface ActionTable {
  readonly catId: string;
  readonly entries: readonly ActionTableEntry[];
  /**
   * Digest binding order, exact identity, capabilities, and supported effort
   * (SPEC §10). Two tables with the same digest are the same choice problem.
   */
  readonly digest: Digest;
}
