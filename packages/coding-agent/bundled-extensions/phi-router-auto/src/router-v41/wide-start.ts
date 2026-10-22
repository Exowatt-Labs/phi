/**
 * Router v6 tiers: start resolution. Given label (benchmark alias) → recognized type → the type's row (tier + row
 * default); type unknown but domain known → the domain row; nothing → the global row (starts-v2.json, declared).
 * Trait `min_tier` floors raise the tier; then the within-tier selection pipeline (wide-tiers.ts: hard trait filters →
 * serving health → measured preference with the move-off-default rule → row default → cheapest) picks the action.
 * No eligible member anywhere at or above the tier → the row default stays and the selection says `none` (the v6
 * long-context switch and Phi compaction govern). Pure.
 */

import type { Evidence, ExactAction } from "../contracts/core.ts";
import type { StartResolution } from "./types.ts";
import type { RepoKind } from "./session-context-signals.ts";
import type { TraitMap } from "./wide-recognition.ts";
import { selectTieredAction, traitRequirements, type MeasuredPreference, type Selection, type ServingHealth, type TraitRequirements } from "./wide-tiers.ts";
import { domainOf, wideTypeForLabel, type WideStartRow, type WideTypesBundle, type WideTypesParams } from "./wide-types.ts";

export interface WideStart {
  readonly resolution: Extract<StartResolution, { kind: "new_request" }>;
  /** Start-table key: the type, `domain:<id>` or `global`. The refit groups measured preferences by it. */
  readonly startKey: string;
  readonly domain: string | null;
  readonly row: WideStartRow;
  readonly requirements: TraitRequirements;
  readonly selection: Selection;
  /** The code-repo default chose the row (params.context.codeRepoDefault, code repo, no recognized type). */
  readonly codeRepoDefault: boolean;
}

/** Domain the code-repo default starts on (its domain row is the standard tier in starts-v2). */
export const CODE_REPO_DEFAULT_DOMAIN = "software" as const;

export interface WideStartInput {
  readonly type: string | null;
  readonly domain: string | null;
  readonly givenLabel: Evidence<string>;
  readonly traits: TraitMap;
  /** Estimated next-request tokens (context + prompt); null = unknown (window filter skipped, logged). */
  readonly estimatedTokens: number | null;
  readonly health?: ServingHealth;
  /** Batch-refit preferences per start key (paired gain over the row default, quality points). */
  readonly measured?: Readonly<Record<string, readonly MeasuredPreference[]>>;
  /** Session repo kind (session-context-signals.ts); absent/unknown = no code-repo default. */
  readonly repoKind?: RepoKind;
}

export function resolveWideStart(input: WideStartInput, bundle: WideTypesBundle, params: WideTypesParams): WideStart {
  const tx = bundle.taxonomy;
  const t = bundle.starts;
  const aliased = input.givenLabel.state === "known" ? wideTypeForLabel(tx, input.givenLabel.value) : null;
  const type = aliased ?? input.type;
  // Code-repo default (human-approved 2026-10-09): working in a code repository with no recognized type → software domain row.
  const codeRepoDefault = type === null && params.context?.codeRepoDefault === true && input.repoKind === "code_repo" && input.domain === null && t.domainDefaults[CODE_REPO_DEFAULT_DOMAIN] !== undefined;
  const domain = type !== null ? domainOf(tx, type) : codeRepoDefault ? CODE_REPO_DEFAULT_DOMAIN : input.domain;
  const typeSource = aliased !== null ? "given_label" as const : type !== null || domain !== null ? "recognition" as const : "none" as const;
  let row: WideStartRow;
  let via: Extract<StartResolution, { kind: "new_request" }>["via"];
  let startKey: string;
  if (type !== null) { row = t.entries[type]!; via = "declared_start"; startKey = type; }
  else if (domain !== null && t.domainDefaults[domain] !== undefined) { row = t.domainDefaults[domain]!; via = "domain_default"; startKey = `domain:${domain}`; }
  else { row = t.globalDefault; via = "global_default"; startKey = "global"; }
  const requirements = traitRequirements(bundle, input.traits, input.estimatedTokens);
  const rowTier = bundle.tiers.tiers.findIndex((x) => x.id === row.tier);
  const tierIndex = requirements.minTierIndex !== null && requirements.minTierIndex > rowTier ? requirements.minTierIndex : rowTier;
  const selection = selectTieredAction(bundle, {
    tierIndex, rowDefault: tierIndex === rowTier ? row.default : null, requirements: requirements.requirements,
    ...(input.health === undefined ? {} : { health: input.health }), current: null, preferCurrentModel: false,
    ...(input.measured?.[startKey] === undefined ? {} : { measured: input.measured[startKey] }), selection: params.selection,
  });
  const action: ExactAction = selection.chosen ?? row.default;
  return Object.freeze({
    resolution: Object.freeze({ kind: "new_request" as const, action, via: selection.via === "measured" ? "table" as const : via,
      reason: via === "declared_start" ? "e0prime_not_passed" as const : selection.via === "measured" ? null : "type_unknown" as const, typeUsed: type, typeSource }),
    startKey, domain, row, requirements, selection, codeRepoDefault,
  });
}
