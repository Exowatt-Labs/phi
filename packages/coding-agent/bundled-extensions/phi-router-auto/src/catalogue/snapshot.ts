/** Live Phi catalogue snapshot construction (SPEC §10, §10.1). */
import {
  assertCatalogueIdentity,
  type CatalogueEntry,
  type CatalogueUnknownField,
  type CatalogueSnapshot,
  type PhiModelLike,
} from "../contracts/catalogue.ts";

export { CatalogueIdentityError } from "../contracts/catalogue.ts";
import { EFFORT_LEVELS, type EffortLevel, type EpochMs } from "../contracts/core.ts";
import { digestOf, canonicalJson } from "../contracts/digest.ts";
import { mintId } from "../contracts/identity.ts";

/**
 * Build the supported effort set using Phi's installed thinking-level rules.
 *
 * The implementation mirrors `getSupportedThinkingLevels` in
 * `node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/
 * pi-ai/dist/models.js:391-403`: non-reasoning models expose only `off`, null
 * mappings are excluded, ordinary missing mappings use provider defaults, and
 * `xhigh`/`max` require an explicit mapping. The source `Model` shape declares
 * these fields at
 * `node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/
 * pi-ai/dist/types.d.ts:647-658`. Phi's fallback clamp is verified at
 * `models.js:404-421`; this snapshot records the levels that clamp accepts,
 * without importing Phi at runtime.
 */
export function supportedEfforts(model: PhiModelLike): readonly EffortLevel[] {
  if (!model.reasoning) return ["off"];

  return EFFORT_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareEntries(left: CatalogueEntry, right: CatalogueEntry): number {
  const providerOrder = compareText(left.providerId, right.providerId);
  if (providerOrder !== 0) return providerOrder;
  const modelOrder = compareText(left.modelId, right.modelId);
  if (modelOrder !== 0) return modelOrder;
  return compareText(canonicalJson(left), canonicalJson(right));
}

/** Compatibility aliases; unknown provenance is required by the shared contracts. */
export type CatalogueEntryWithUnknownFields = CatalogueEntry;
export type CatalogueSnapshotWithUnknownFields = CatalogueSnapshot;

function unknownFields(model: PhiModelLike): CatalogueEntry["unknownFields"] {
  const fields: CatalogueUnknownField[] = [];
  if (model.api === undefined) fields.push("api");
  if (model.input === undefined) fields.push("inputModalities");
  if (model.contextWindow === undefined) fields.push("contextWindow");
  if (model.maxTokens === undefined) fields.push("maxOutputTokens");
  return fields;
}

/**
 * Build a deterministic, exact-identity catalogue snapshot from Phi-shaped
 * model records (SPEC §10, §10.1). `available` is the adapter's authoritative
 * availability observation; unavailable entries remain visible in the
 * snapshot and are excluded later when the action table is built.
 */
export function buildCatalogueSnapshot(
  models: readonly PhiModelLike[],
  available: (model: PhiModelLike) => boolean,
  now: EpochMs,
  source: string,
): CatalogueSnapshot {
  const uniqueEntries = new Map<string, CatalogueEntry>();
  for (const model of models) {
    assertCatalogueIdentity("providerId", model.provider);
    assertCatalogueIdentity("modelId", model.id);
    const entry: CatalogueEntry = {
      providerId: model.provider,
      modelId: model.id,
      displayName: model.name ?? null,
      api: model.api ?? null,
      reasoning: model.reasoning,
      supportedEfforts: [...supportedEfforts(model)],
      inputModalities: model.input === undefined ? [] : [...model.input],
      contextWindow: model.contextWindow ?? null,
      maxOutputTokens: model.maxTokens ?? null,
      available: available(model),
      unknownFields: unknownFields(model),
    };
    const bytes = canonicalJson(entry);
    if (!uniqueEntries.has(bytes)) uniqueEntries.set(bytes, entry);
  }
  const entries = [...uniqueEntries.values()].sort(compareEntries);

  return {
    catId: mintId("catalogue"),
    observedAt: now,
    source,
    entries,
    digest: digestOf(entries),
  };
}
