/** Closed nominal rate-card contract shared by every Tau2 freeze/admission boundary. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { digestBytes, digestOf } from "../../contracts/digest.ts";
import { requireInstalledModelsJsonPath } from "../../observe/rate-card-provenance.ts";
import type { Digest } from "../../contracts/core.ts";

/** Historical development pair; kept exported so existing Sol/Luna callers are unchanged. */
export const TAU2_RATE_ACTIONS = ["exowatt/sol", "exowatt/luna"] as const;
/** Action catalogue priced for the current experiments (human decision 2026-10-05). */
export const TAU2_CATALOGUE_RATE_ACTIONS = ["exowatt/fable", "exowatt/opus", "exowatt/sonnet"] as const;
/**
 * Installed Phi model registry; the only local source of per-model nominal
 * prices. Resolved from `PHI_ROUTER_RATE_CARD`, else `~/.pi/agent/models.json`;
 * an absent file fails loudly with the path tried (see `rate-card-provenance.ts`).
 */
export { PHI_ROUTER_RATE_CARD_ENV, requireInstalledModelsJsonPath, resolveInstalledModelsJsonPath } from "../../observe/rate-card-provenance.ts";
export const TAU2_RATE_TIERS = ["short", "long"] as const;
export const TAU2_RATE_BUCKETS = ["input", "output", "cacheRead", "cacheWrite"] as const;
export const TAU2_NATIVE_LONG_THRESHOLD_TOKENS = 272_000;

export interface Tau2NominalRate {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}
export interface Tau2NominalModelRates { readonly short: Tau2NominalRate; readonly long: Tau2NominalRate }
export interface Tau2NominalEconomics {
  readonly currency: "USD";
  readonly unit: "per-million-tokens";
  readonly nativeEventLongTierThresholdTokens: number;
  readonly rates: Readonly<Record<string, Tau2NominalModelRates>>;
}

/** Provider token counts already normalized into disjoint buckets. */
export interface Tau2BucketTokens {
  readonly input: number | null;
  readonly output: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
}

export type Tau2BucketCost =
  | {
      readonly state: "known";
      readonly basis: "gross-nominal";
      readonly usd: number;
      readonly byBucket: Readonly<Record<(typeof TAU2_RATE_BUCKETS)[number], number>>;
    }
  | { readonly state: "unknown"; readonly missing: readonly (typeof TAU2_RATE_BUCKETS)[number][] };

/** Picks the tier by native-event token count; the threshold itself is the long tier. */
export function selectTau2Rate(economics: Tau2NominalEconomics, actionId: string, nativeEventTokens: number): Tau2NominalRate {
  if (!Number.isFinite(nativeEventTokens) || nativeEventTokens < 0) {
    throw new RangeError("nativeEventTokens must be finite and non-negative");
  }
  const action = economics.rates[actionId];
  if (action === undefined) throw new Error(`unknown Tau2 rate action: ${actionId}`);
  return nativeEventTokens >= economics.nativeEventLongTierThresholdTokens ? action.long : action.short;
}

/**
 * Gross nominal cost of disjoint buckets: each bucket is charged exactly once at
 * its own total category price. A bucket the provider did not expose leaves the
 * whole amount unknown rather than contributing 0. No credits or discounts.
 */
export function tau2BucketCostUsd(rate: Tau2NominalRate, tokens: Tau2BucketTokens): Tau2BucketCost {
  const missing: (typeof TAU2_RATE_BUCKETS)[number][] = [];
  const byBucket = {} as Record<(typeof TAU2_RATE_BUCKETS)[number], number>;
  let usd = 0;
  for (const bucket of TAU2_RATE_BUCKETS) {
    const count = tokens[bucket];
    if (count === null) {
      missing.push(bucket);
      continue;
    }
    if (!Number.isFinite(count) || count < 0) throw new RangeError(`Tau2 ${bucket} tokens must be finite and non-negative`);
    const amount = count * rate[bucket] / 1_000_000;
    byBucket[bucket] = amount;
    usd += amount;
  }
  if (missing.length > 0) return { state: "unknown", missing };
  return { state: "known", basis: "gross-nominal", usd, byBucket };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === expected.length && actual.every((key, index) => key === [...expected].sort()[index]);
}

const ACTION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * Accept exactly short/long per action and exactly four finite, non-negative
 * numeric buckets. Missing, extra, and pending/sentinel rows fail.
 *
 * `required` defaults to the historical exact Sol+Luna pair, so every existing
 * caller keeps its closed two-model contract. Pass `"non-empty-catalogue"` for
 * the generalized contract (any non-empty set of `provider/model` rows) or an
 * explicit list to demand exactly that set.
 */
export function validateTau2NominalEconomics(
  value: unknown,
  required: readonly string[] | "non-empty-catalogue" = TAU2_RATE_ACTIONS,
): asserts value is Tau2NominalEconomics {
  const economics = record(value);
  if (economics !== undefined && Object.hasOwn(economics, "requestWideLongTierThresholdTokens")) {
    throw new Error("Tau2 nominal rate card has an ambiguous legacy threshold field");
  }
  if (economics === undefined || economics.currency !== "USD" || economics.unit !== "per-million-tokens"
    || economics.nativeEventLongTierThresholdTokens !== TAU2_NATIVE_LONG_THRESHOLD_TOKENS) {
    throw new Error("Tau2 economics must bind only nativeEventLongTierThresholdTokens=272000 in USD per-million-tokens");
  }
  const rates = record(economics.rates);
  if (rates === undefined) throw new Error("Tau2 rates must be an object");
  let actionIds: readonly string[];
  if (required === "non-empty-catalogue") {
    actionIds = Object.keys(rates);
    if (actionIds.length === 0) throw new Error("Tau2 rates must price at least one action");
    for (const actionId of actionIds) {
      if (!ACTION_ID.test(actionId)) throw new Error(`Tau2 rate key ${actionId} must be provider/model`);
    }
  } else {
    if (required.length === 0) throw new Error("Tau2 rates must price at least one action");
    if (!exactKeys(rates, required)) throw new Error(`Tau2 rates must contain exactly ${[...required].join(" and ")}`);
    actionIds = required;
  }
  for (const actionId of actionIds) {
    const action = record(rates[actionId]);
    if (action === undefined || !exactKeys(action, TAU2_RATE_TIERS)) throw new Error(`Tau2 rates for ${actionId} must contain exactly short and long`);
    for (const tierId of TAU2_RATE_TIERS) {
      const tier = record(action[tierId]);
      if (tier === undefined || !exactKeys(tier, TAU2_RATE_BUCKETS)) throw new Error(`Tau2 ${actionId}.${tierId} must contain exactly input/output/cacheRead/cacheWrite`);
      for (const bucket of TAU2_RATE_BUCKETS) {
        const price = tier[bucket];
        if (typeof price !== "number" || !Number.isFinite(price) || price < 0) throw new Error(`Tau2 rate ${actionId}.${tierId}.${bucket} must be finite and non-negative`);
      }
    }
  }
}

/** How the long tier of a loaded catalogue row was obtained; never silently imputed. */
export type Tau2LongTierBasis =
  | { readonly basis: "unreachable-equals-short"; readonly contextWindow: number }
  | { readonly basis: "explicit-multipliers"; readonly multipliers: Tau2NominalRate }
  /** The registry row carries a Phi-shape `cost.tiers` entry at the 272K threshold (e.g. the gateway card v2). */
  | { readonly basis: "registry-tier"; readonly thresholdTokens: number; readonly estimated: boolean }
  /** The registry row declares flat pricing across its whole window (`longTier.basis: "provider-flat"`). */
  | { readonly basis: "registry-flat"; readonly source: string };

export interface Tau2CatalogueRateCard {
  readonly kind: "installed-registry nominal estimate; not verified billing";
  /** Priced actions, in the order requested. */
  readonly actions: readonly string[];
  readonly economics: Tau2NominalEconomics;
  readonly longTier: Readonly<Record<string, Tau2LongTierBasis>>;
  /** Provenance of the registry this card was loaded from. */
  readonly source: {
    readonly path: string | null;
    readonly digest: Digest;
    readonly digestBasis: "file-bytes" | "canonical-json";
  };
}

export interface Tau2CatalogueRateOptions {
  /** `provider/model` ids to price. Defaults to the current action catalogue. */
  readonly actions?: readonly string[];
  /**
   * Per-bucket multipliers for the long tier. Required only for models whose
   * context window can actually reach `nativeEventLongTierThresholdTokens`;
   * for any other model the long tier is unreachable and mirrors the short tier.
   */
  readonly longTierMultipliers?: Tau2NominalRate;
}

function readRegistry(source: unknown): { readonly value: unknown; readonly source: Tau2CatalogueRateCard["source"] } {
  if (typeof source === "string") {
    if (source.trim() === "") throw new Error("Tau2 catalogue rates need a non-empty models.json path");
    let bytes: Buffer;
    try { bytes = readFileSync(source); }
    catch (error) { throw new Error(`Tau2 catalogue rates cannot read models.json path ${source}: ${error instanceof Error ? error.message : "unreadable"}`); }
    let parsed: unknown;
    try { parsed = JSON.parse(bytes.toString("utf8")); }
    catch { throw new Error(`Tau2 catalogue rates cannot parse models.json at ${source}`); }
    return { value: parsed, source: { path: source, digest: digestBytes(bytes), digestBasis: "file-bytes" } };
  }
  if (record(source) === undefined) throw new Error("Tau2 catalogue rates need a models.json path or parsed registry object");
  return { value: source, source: { path: null, digest: digestOf(source), digestBasis: "canonical-json" } };
}

function registryRate(registry: unknown, actionId: string): { readonly rate: Tau2NominalRate; readonly contextWindow: number | null; readonly long: RegistryLong } {
  if (!ACTION_ID.test(actionId)) throw new Error(`Tau2 catalogue action ${actionId} must be provider/model`);
  const slash = actionId.indexOf("/");
  const providerId = actionId.slice(0, slash);
  const modelId = actionId.slice(slash + 1);

  const providers = record(record(registry)?.providers);
  const provider = providers === undefined ? undefined : record(providers[providerId]);
  if (provider === undefined) throw new Error(`Tau2 catalogue rates: unknown catalogue provider ${providerId}`);
  const models = provider.models;
  if (!Array.isArray(models)) throw new Error(`Tau2 catalogue rates: provider ${providerId} lists no models`);

  const model = models.map((entry) => record(entry)).find((entry) => entry?.id === modelId);
  if (model === undefined) throw new Error(`Tau2 catalogue rates: unknown catalogue model ${actionId}`);
  const cost = record(model.cost);
  if (cost === undefined) throw new Error(`Tau2 catalogue rates: ${actionId} has no cost row in the registry`);
  const hasTiers = Object.hasOwn(cost, "tiers");
  if (!exactKeys(cost, hasTiers ? [...TAU2_RATE_BUCKETS, "tiers"] : TAU2_RATE_BUCKETS)) throw new Error(`Tau2 catalogue rates: ${actionId} must price exactly input/output/cacheRead/cacheWrite`);
  for (const bucket of TAU2_RATE_BUCKETS) {
    const price = cost[bucket];
    if (typeof price !== "number" || !Number.isFinite(price) || price < 0) {
      throw new Error(`Tau2 catalogue rate ${actionId}.${bucket} must be finite and non-negative`);
    }
  }
  const contextWindow = typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) ? model.contextWindow : null;
  let long: RegistryLong = null;
  if (hasTiers) {
    const tiers = cost.tiers;
    if (!Array.isArray(tiers) || tiers.length !== 1) throw new Error(`Tau2 catalogue rates: ${actionId} cost.tiers must be exactly one tier`);
    const tier = record(tiers[0]);
    if (tier === undefined || !exactKeys(tier, ["inputTokensAbove", ...TAU2_RATE_BUCKETS])) throw new Error(`Tau2 catalogue rates: ${actionId} tier must have inputTokensAbove and input/output/cacheRead/cacheWrite`);
    if (tier.inputTokensAbove !== TAU2_NATIVE_LONG_THRESHOLD_TOKENS) throw new Error(`Tau2 catalogue rates: ${actionId} tier threshold must be ${TAU2_NATIVE_LONG_THRESHOLD_TOKENS}`);
    for (const bucket of TAU2_RATE_BUCKETS) {
      const price = tier[bucket];
      if (typeof price !== "number" || !Number.isFinite(price) || price < 0) throw new Error(`Tau2 catalogue rate ${actionId}.tier.${bucket} must be finite and non-negative`);
    }
    const declared = record(model.longTier);
    long = { kind: "tier", rate: Object.freeze({ input: tier.input as number, output: tier.output as number, cacheRead: tier.cacheRead as number, cacheWrite: tier.cacheWrite as number }),
      estimated: declared?.estimated === true };
  } else {
    const declared = record(model.longTier);
    if (declared?.basis === "provider-flat") {
      if (typeof declared.source !== "string" || declared.source === "") throw new Error(`Tau2 catalogue rates: ${actionId} provider-flat long tier needs a source`);
      long = { kind: "flat", source: declared.source };
    }
  }
  return {
    rate: Object.freeze({
      input: cost.input as number, output: cost.output as number,
      cacheRead: cost.cacheRead as number, cacheWrite: cost.cacheWrite as number,
    }),
    contextWindow,
    long,
  };
}

type RegistryLong =
  | { readonly kind: "tier"; readonly rate: Tau2NominalRate; readonly estimated: boolean }
  | { readonly kind: "flat"; readonly source: string }
  | null;

/**
 * Load per-model nominal rates for any model in the installed Phi registry,
 * keyed by `provider/model`. Unknown providers/models, missing cost rows, and
 * partial price rows are explicit errors — never a 0 or imputed price. The
 * registry digest is recorded on the returned card so a priced result can be
 * attributed to the exact registry bytes it came from.
 */
export function loadCatalogueRates(
  source: string | unknown = undefined,
  options: Tau2CatalogueRateOptions = {},
): Tau2CatalogueRateCard {
  if (source === undefined) source = requireInstalledModelsJsonPath();
  const actions = options.actions ?? TAU2_CATALOGUE_RATE_ACTIONS;
  if (actions.length === 0) throw new Error("Tau2 catalogue rates need at least one action");
  const unique = new Set(actions);
  if (unique.size !== actions.length) throw new Error("Tau2 catalogue rates must not repeat an action");

  const multipliers = options.longTierMultipliers;
  if (multipliers !== undefined) {
    for (const bucket of TAU2_RATE_BUCKETS) {
      const factor = multipliers[bucket];
      if (typeof factor !== "number" || !Number.isFinite(factor) || factor < 1) {
        throw new Error(`Tau2 long-tier multiplier for ${bucket} must be finite and >= 1`);
      }
    }
  }

  const registry = readRegistry(source === GATEWAY_PRICE_CARD_V2_REF ? verifiedGatewayCardV2Path() : source);
  const rates: Record<string, Tau2NominalModelRates> = {};
  const longTier: Record<string, Tau2LongTierBasis> = {};
  for (const actionId of actions) {
    const { rate, contextWindow, long } = registryRate(registry.value, actionId);
    if (long?.kind === "tier") {
      rates[actionId] = Object.freeze({ short: rate, long: long.rate });
      longTier[actionId] = Object.freeze({ basis: "registry-tier", thresholdTokens: TAU2_NATIVE_LONG_THRESHOLD_TOKENS, estimated: long.estimated });
      continue;
    }
    if (long?.kind === "flat") {
      rates[actionId] = Object.freeze({ short: rate, long: rate });
      longTier[actionId] = Object.freeze({ basis: "registry-flat", source: long.source });
      continue;
    }
    const reachable = contextWindow === null || contextWindow >= TAU2_NATIVE_LONG_THRESHOLD_TOKENS;
    if (!reachable) {
      rates[actionId] = Object.freeze({ short: rate, long: rate });
      longTier[actionId] = Object.freeze({ basis: "unreachable-equals-short", contextWindow: contextWindow as number });
      continue;
    }
    if (multipliers === undefined) {
      throw new Error(
        `Tau2 catalogue rates: ${actionId} can reach the ${TAU2_NATIVE_LONG_THRESHOLD_TOKENS}-token long tier but its long-tier rate is unknown; pass explicit longTierMultipliers`,
      );
    }
    rates[actionId] = Object.freeze({
      short: rate,
      long: Object.freeze({
        input: rate.input * multipliers.input, output: rate.output * multipliers.output,
        cacheRead: rate.cacheRead * multipliers.cacheRead, cacheWrite: rate.cacheWrite * multipliers.cacheWrite,
      }),
    });
    longTier[actionId] = Object.freeze({ basis: "explicit-multipliers", multipliers: Object.freeze({ ...multipliers }) });
  }

  const economics: Tau2NominalEconomics = Object.freeze({
    currency: "USD", unit: "per-million-tokens",
    nativeEventLongTierThresholdTokens: TAU2_NATIVE_LONG_THRESHOLD_TOKENS,
    rates: Object.freeze(rates),
  });
  validateTau2NominalEconomics(economics, [...actions]);
  return Object.freeze({
    kind: "installed-registry nominal estimate; not verified billing",
    actions: Object.freeze([...actions]),
    economics,
    longTier: Object.freeze(longTier),
    source: Object.freeze(registry.source),
  });
}

// ---------------------------------------------------------------------------
// Versioned price cards (gateway card v2, 2026-10-09). Additive: loadCatalogueRates keeps every earlier
// registry's behaviour; a registry without cost.tiers/longTier loads exactly as before.

/** Price-card versions a runner or router may price from. */
export const PRICE_CARD_VERSIONS = ["gateway-v2", "installed-models-json"] as const;
export type PriceCardVersion = (typeof PRICE_CARD_VERSIONS)[number];
/** Runner default for new runs. Old runs reproduce with `PHI_ROUTER_PRICE_CARD=installed-models-json`. */
export const DEFAULT_RUNNER_PRICE_CARD: PriceCardVersion = "gateway-v2";
/** LiteLLM gateway /v1/model/info card (eval/catalogue/price-card-v2/gateway-card.ts); bytes pinned below. */
export const GATEWAY_PRICE_CARD_V2_PATH = fileURLToPath(new URL("../../../eval/catalogue/gateway-price-card-v2.json", import.meta.url));
export const GATEWAY_PRICE_CARD_V2_SHA256 = "4cd3d52d97dcb256012a789e5f1ba9815a0ee6ae6b26772a5f9b91992b4f35f7";
/**
 * Location-free reference to the pinned v2 card, accepted wherever a models.json path is (e.g. params
 * gate.cost.modelsJsonPath), so a router params file can select v2 without an absolute path or a schema change.
 */
export const GATEWAY_PRICE_CARD_V2_REF = "price-card:gateway-v2";

/** The pinned v2 card path after verifying its bytes against GATEWAY_PRICE_CARD_V2_SHA256 (throws on a mismatch). */
export function verifiedGatewayCardV2Path(): string {
  const got = createHash("sha256").update(readFileSync(GATEWAY_PRICE_CARD_V2_PATH)).digest("hex");
  if (got !== GATEWAY_PRICE_CARD_V2_SHA256) throw new Error(`gateway price card v2 digest mismatch (${got})`);
  return GATEWAY_PRICE_CARD_V2_PATH;
}

/**
 * Load a versioned price card. `gateway-v2` verifies the pinned bytes before parsing; `installed-models-json` is the
 * pre-v2 behaviour (Phi's models.json, or any registry path/object passed as `modelsJsonPath`).
 */
export function loadPriceCard(
  version: PriceCardVersion,
  options: Tau2CatalogueRateOptions & { readonly modelsJsonPath?: string | unknown } = {},
): Tau2CatalogueRateCard {
  const { modelsJsonPath, ...rest } = options;
  if (version === "gateway-v2") {
    return loadCatalogueRates(GATEWAY_PRICE_CARD_V2_REF, rest);
  }
  if (version === "installed-models-json") return loadCatalogueRates(modelsJsonPath ?? undefined, rest);
  throw new Error(`unknown price card version ${String(version)}`);
}

/**
 * Request-wide tier (Phi models.md / LiteLLM *_above_272k_tokens): when input + cacheRead + cacheWrite strictly
 * exceeds the threshold, every bucket of the whole request (output included) is priced at the long rate.
 */
export function requestWideRate(economics: Tau2NominalEconomics, actionId: string, usage: Tau2BucketTokens): Tau2NominalRate {
  const action = economics.rates[actionId];
  if (action === undefined) throw new Error(`unknown Tau2 rate action: ${actionId}`);
  const prompt = [usage.input, usage.cacheRead, usage.cacheWrite];
  if (prompt.some((n) => n === null || !Number.isFinite(n) || (n as number) < 0)) throw new RangeError("request-wide tier needs known input/cacheRead/cacheWrite");
  const total = (usage.input as number) + (usage.cacheRead as number) + (usage.cacheWrite as number);
  return total > economics.nativeEventLongTierThresholdTokens ? action.long : action.short;
}

export type RunnerRateCardCost =
  | { readonly usd: number; readonly basis: "nominal-rate-card-not-billing"; readonly registryDigest: Digest; readonly priceCard: PriceCardVersion; readonly tier: "short" | "long" }
  | { readonly usd: "unknown"; readonly reason: string; readonly priceCard?: string };

/**
 * Shared per-call runner pricing (filecase/SWE/AppWorld/BFCL cells). `gateway-v2` prices from the pinned gateway
 * card with the request-wide rule; `installed-models-json` reproduces the pre-v2 behaviour exactly (the cell's
 * models.json, selectTau2Rate). Any missing piece stays "unknown", never 0.
 */
export function runnerRateCardCost(
  rateCards: Map<string, Tau2CatalogueRateCard | { readonly error: string }>,
  modelsJsonPath: string | unknown,
  providerId: unknown,
  modelId: unknown,
  usage: (Tau2BucketTokens & { readonly input: number; readonly cacheRead: number; readonly cacheWrite: number }) | null,
  version: string = DEFAULT_RUNNER_PRICE_CARD,
): RunnerRateCardCost {
  const actionId = typeof providerId === "string" && typeof modelId === "string" ? `${providerId}/${modelId}` : null;
  if (actionId === null || usage === null) return { usd: "unknown", reason: actionId === null ? "unattributed-action" : "usage-unknown" };
  if (!(PRICE_CARD_VERSIONS as readonly string[]).includes(version)) return { usd: "unknown", reason: `unknown price card version ${version}`, priceCard: version };
  const v = version as PriceCardVersion;
  const key = `${v}\u0000${actionId}`;
  if (!rateCards.has(key)) {
    try { rateCards.set(key, loadPriceCard(v, { modelsJsonPath, actions: [actionId] })); }
    catch (error) { rateCards.set(key, { error: error instanceof Error ? error.message : String(error) }); }
  }
  const card = rateCards.get(key)!;
  if ("error" in card) return { usd: "unknown", reason: card.error, priceCard: v };
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  const rate = v === "gateway-v2" ? requestWideRate(card.economics, actionId, usage) : selectTau2Rate(card.economics, actionId, prompt);
  const cost = tau2BucketCostUsd(rate, usage);
  if (cost.state !== "known") return { usd: "unknown", reason: `missing ${cost.missing.join(",")}`, priceCard: v };
  const isLong = v === "gateway-v2" ? prompt > TAU2_NATIVE_LONG_THRESHOLD_TOKENS : prompt >= TAU2_NATIVE_LONG_THRESHOLD_TOKENS;
  return { usd: cost.usd, basis: "nominal-rate-card-not-billing", registryDigest: card.source.digest, priceCard: v, tier: isLong ? "long" : "short" };
}
