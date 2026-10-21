/**
 * VARIANT-STEER-V1: during the cheap phase (after the continuity gate's
 * switch-down, cheap action in force), when a retail `get_product_details`
 * result lists >= 2 AVAILABLE variants of a product the user has on an order,
 * other than the ordered item(s), and (when the user's text names option
 * values of this product) matching every option the user named, build ONE
 * factual steer: the eligible variants with their options and prices, and an
 * instruction to present all of them and let the user choose. Once per product
 * per cell. Injected through the same steer path as HANDOFF-NOTE-V1; never a
 * rewrite of model text. Pure: no I/O.
 * Evidence: docs/research/2026-10-06-combo-v2-failure-mining.md (task 60),
 * docs/research/2026-10-06-post-switch-judgment-research.md (candidate A).
 *
 * Stated-option filter is conservative (phase-10 review finding 1): an option
 * name is dropped from the filter (all available variants listed) when any
 * occurrence of one of its values is negated nearby or is directly followed by
 * the name of another ordered product ("blue shirt"). Any unparseable variant (non-record, non-number
 * price, non-boolean `available`) skips the steer (finding 6, fail-safe) so a
 * steer never says "present every one" over a silently shortened list.
 *
 * Airline branch (docs/research/2026-10-06-airline-transfer-check.md §3): a
 * `search_direct_flight` / `search_onestop_flight` result with >= 2 options
 * having seats in some cabin on every leg builds ONE steer listing each option
 * with leg times, cabins with seats and per-passenger prices (summed over legs),
 * and asks the agent to present all and let the user choose. Once per search
 * result (key: tool, route, digest of the parsed options). Same record shape:
 * `productId` carries the search key, `variantIds` the flight numbers.
 */

import type { Digest } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import type { ObservedToolResult } from "./handoff-note.ts";

/** `customType` of the `pi.sendMessage` custom message (role custom -> user for the LLM; excluded from the official transcript). */
export const VARIANT_STEER_CUSTOM_TYPE = "phi-router.variant-steer.v1" as const;
export const VARIANT_STEER_KIND = "enumerate-v1" as const;

const PRODUCT_TOOL = "get_product_details";
const ORDER_TOOL = "get_order_details";
/** τ² fc0055 airline flight-search READ tools (domain-adapters/airline.ts AIRLINE_FLIGHT_SEARCH_TOOLS). */
const FLIGHT_SEARCH_TOOLS: readonly string[] = ["search_direct_flight", "search_onestop_flight"];
/** Negation cue in the few words before a stated option value (review finding 1). */
const NEGATION = /\b(?:not|no|never|except|excluding|without|besides|instead of|other than|rather than|anything but)\b|n't\b/;
const NEGATION_WINDOW_WORDS = 4;

/** True for tool results that may carry a VARIANT-STEER-V1 decision (retail product details, airline flight searches). */
export function isVariantSteerSourceTool(toolName: string): boolean {
  return toolName === PRODUCT_TOOL || FLIGHT_SEARCH_TOOLS.includes(toolName);
}
/** Option values too generic to count as "stated" by a word match in user text. */
const GENERIC_VALUES = new Set(["yes", "no", "none", "n/a", "na", "standard", "other"]);

export interface VariantSteerVariant {
  readonly itemId: string;
  readonly options: Readonly<Record<string, string>>;
  readonly price: number;
}

export interface VariantSteer {
  readonly kind: typeof VARIANT_STEER_KIND;
  readonly productId: string;
  readonly productName: string | null;
  readonly content: string;
  /** `digestOf({kind, content})`. */
  readonly digest: Digest;
  readonly chars: number;
  readonly variantIds: readonly string[];
  /** Ordered item ids of this product (never listed as alternatives). */
  readonly orderedItemIds: readonly string[];
  /** Option values found in the user's text, by option name (empty: no filter applied). */
  readonly statedOptions: Readonly<Record<string, readonly string[]>>;
  readonly sourceToolCallId: string;
}

export interface VariantSteerContext {
  /** Text of every user message so far, in order. */
  readonly userTexts: readonly string[];
  /** Settled tool results so far (order reads supply the ordered item ids). */
  readonly toolResults: readonly ObservedToolResult[];
}

export type VariantSteerPhase = "cheap" | "frontier" | "unknown";

export type VariantSteerSkipReason =
  | "not_cheap_phase"
  | "not_product_details"
  | "tool_error"
  | "unparseable_result"
  | "unparseable_variant"
  | "product_already_steered"
  | "no_ordered_item_for_product"
  | "fewer_than_two_eligible_variants";

export type VariantSteerDecision =
  | { readonly kind: "steer"; readonly steer: VariantSteer }
  | { readonly kind: "skip"; readonly reason: VariantSteerSkipReason; readonly productId?: string; readonly eligible?: number };

interface ParsedProduct {
  readonly productId: string;
  readonly name: string | null;
  readonly variants: readonly (VariantSteerVariant & { readonly available: boolean })[];
  /** Variants that could not be parsed strictly (the steer is skipped when > 0). */
  readonly malformedVariants: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseJson(text: string): Record<string, unknown> | null {
  try { return record(JSON.parse(text)); } catch { return null; }
}

export function parseProductDetails(text: string): ParsedProduct | null {
  const o = parseJson(text.trim());
  if (o === null || typeof o.product_id !== "string" || o.product_id === "") return null;
  const variants = record(o.variants);
  if (variants === null) return null;
  const out: (VariantSteerVariant & { available: boolean })[] = [];
  let malformedVariants = 0;
  for (const [key, raw] of Object.entries(variants)) {
    const v = record(raw);
    if (v === null || typeof v.price !== "number" || !Number.isFinite(v.price) || typeof v.available !== "boolean") {
      malformedVariants += 1;
      continue;
    }
    const itemId = typeof v.item_id === "string" && v.item_id !== "" ? v.item_id : key;
    const opts = record(v.options) ?? {};
    const options: Record<string, string> = {};
    for (const [k, val] of Object.entries(opts)) if (typeof val === "string" || typeof val === "number") options[k] = String(val);
    out.push({ itemId, options: Object.freeze(options), price: v.price, available: v.available });
  }
  return { productId: o.product_id, name: typeof o.name === "string" ? o.name : null, variants: out, malformedVariants };
}

/** Item ids of `productId` on any successfully read order, first-seen order. */
export function orderedItemIdsFor(productId: string, results: readonly ObservedToolResult[]): string[] {
  const ids: string[] = [];
  for (const r of results) {
    if (r.isError || r.toolName !== ORDER_TOOL) continue;
    const o = parseJson(r.text.trim());
    if (o === null || !Array.isArray(o.items)) continue;
    for (const raw of o.items) {
      const item = record(raw);
      if (item?.product_id === productId && typeof item.item_id === "string" && !ids.includes(item.item_id)) ids.push(item.item_id);
    }
  }
  return ids;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9']+/).filter((w) => w.length > 0);
}

function stem(word: string): string {
  return word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word;
}

/** True when one of the two words right after a stated value names another ordered product ("blue shirt" for a lamp). */
function attributedElsewhere(after: string, elsewhere: ReadonlySet<string>): boolean {
  return words(after).slice(0, 2).some((w) => elsewhere.has(stem(w)));
}

/** Names of products other than `productId` on any successfully read order. */
export function otherOrderedProductNames(productId: string, results: readonly ObservedToolResult[]): string[] {
  const names: string[] = [];
  for (const r of results) {
    if (r.isError || r.toolName !== ORDER_TOOL) continue;
    const o = parseJson(r.text.trim());
    if (o === null || !Array.isArray(o.items)) continue;
    for (const raw of o.items) {
      const item = record(raw);
      if (item !== null && item.product_id !== productId && typeof item.name === "string" && !names.includes(item.name)) names.push(item.name);
    }
  }
  return names;
}

/**
 * Option values of this product that the user asked for, by option name. A value
 * counts when it appears as a whole word in the user's text; an option name is
 * dropped entirely (no filter on it) when any occurrence of one of its values is
 * preceded within a few words by a negation cue, or is directly followed by a
 * word naming another ordered product (`otherProductNames`; ambiguous
 * attribution, e.g. "blue shirt" when a shirt is on an order).
 */
export function statedOptionValues(
  variants: readonly VariantSteerVariant[],
  userTexts: readonly string[],
  productName: string | null = null,
  otherProductNames: readonly string[] = [],
): Record<string, string[]> {
  const sentences = userTexts.join("\n").toLowerCase().split(/\n+|(?<=[.?!])\s+/).filter((x) => x.trim().length > 0);
  const own = new Set(words(productName ?? "").map(stem));
  const elsewhere = new Set(otherProductNames.flatMap(words).map(stem).filter((w) => w.length >= 3 && !own.has(w)));
  const stated: Record<string, string[]> = {};
  const dropped = new Set<string>();
  for (const v of variants) {
    for (const [name, value] of Object.entries(v.options)) {
      const lower = value.toLowerCase().trim();
      if (lower.length < 3 || GENERIC_VALUES.has(lower)) continue;
      if ((stated[name] ?? []).includes(lower)) continue;
      const re = new RegExp(`(?<![a-z0-9])${escapeRe(lower)}(?![a-z0-9])`, "g");
      let seen = false;
      for (const sentence of sentences) {
        for (const m of sentence.matchAll(re)) {
          seen = true;
          const before = sentence.slice(0, m.index).split(/\s+/).filter((w) => w.length > 0).slice(-NEGATION_WINDOW_WORDS).join(" ");
          if (NEGATION.test(before) || attributedElsewhere(sentence.slice(m.index + m[0].length), elsewhere)) dropped.add(name);
        }
      }
      if (seen) (stated[name] ??= []).push(lower);
    }
  }
  for (const name of dropped) delete stated[name];
  return stated;
}

function describe(v: VariantSteerVariant): string {
  const opts = Object.entries(v.options).map(([k, val]) => `${k} ${val}`).join(", ");
  return `- item ${v.itemId}: ${opts}; $${v.price.toFixed(2)}`;
}

/** The steer for one product-details result, or null when < 2 eligible variants or no ordered item of the product. */
export function buildVariantSteer(result: ObservedToolResult, context: VariantSteerContext): VariantSteer | null {
  const d = decideVariantSteer({ phase: "cheap", result, context, steeredProductIds: new Set() });
  return d.kind === "steer" ? d.steer : null;
}

export function decideVariantSteer(input: {
  readonly phase: VariantSteerPhase;
  readonly result: ObservedToolResult;
  readonly context: VariantSteerContext;
  readonly steeredProductIds: ReadonlySet<string>;
}): VariantSteerDecision {
  const { result, context } = input;
  if (FLIGHT_SEARCH_TOOLS.includes(result.toolName)) return decideFlightOptionSteer(input);
  if (result.toolName !== PRODUCT_TOOL) return { kind: "skip", reason: "not_product_details" };
  if (input.phase !== "cheap") return { kind: "skip", reason: "not_cheap_phase" };
  if (result.isError) return { kind: "skip", reason: "tool_error" };
  const product = parseProductDetails(result.text);
  if (product === null) return { kind: "skip", reason: "unparseable_result" };
  const productId = product.productId;
  if (product.malformedVariants > 0) return { kind: "skip", reason: "unparseable_variant", productId };
  if (input.steeredProductIds.has(productId)) return { kind: "skip", reason: "product_already_steered", productId };
  const ordered = orderedItemIdsFor(productId, context.toolResults);
  if (ordered.length === 0) return { kind: "skip", reason: "no_ordered_item_for_product", productId };
  const alternatives = product.variants.filter((v) => v.available && !ordered.includes(v.itemId));
  const stated = statedOptionValues(product.variants, context.userTexts, product.name, otherOrderedProductNames(productId, context.toolResults));
  const eligible = alternatives.filter((v) => Object.entries(stated)
    .every(([name, values]) => values.includes((v.options[name] ?? "").toLowerCase().trim())));
  if (eligible.length < 2) return { kind: "skip", reason: "fewer_than_two_eligible_variants", productId, eligible: eligible.length };
  const label = product.name === null ? `product ${productId}` : `${product.name} (product ${productId})`;
  const statedText = Object.entries(stated).map(([k, vals]) => `${k}: ${vals.join(" or ")}`).join("; ");
  const content = [
    `[Context note: get_product_details for ${label} lists ${eligible.length} available variants other than the ordered item ${ordered.join(", ")}${statedText === "" ? "" : ` that match the options the user mentioned (${statedText})`}:`,
    ...eligible.map(describe),
    "Before proposing a replacement, present every one of these variants to the user with its options and price, and let the user choose. Do not select or recommend one on the user's behalf. A replacement must differ from the item being replaced.]",
  ].join("\n");
  const steer: VariantSteer = Object.freeze({
    kind: VARIANT_STEER_KIND,
    productId,
    productName: product.name,
    content,
    digest: variantSteerDigest(content),
    chars: content.length,
    variantIds: Object.freeze(eligible.map((v) => v.itemId)),
    orderedItemIds: Object.freeze(ordered),
    statedOptions: Object.freeze(Object.fromEntries(Object.entries(stated).map(([k, v]) => [k, Object.freeze(v)]))),
    sourceToolCallId: result.toolCallId,
  });
  return { kind: "steer", steer };
}

export function variantSteerDigest(content: string): Digest {
  return digestOf({ kind: VARIANT_STEER_KIND, content });
}

/* ---------------- airline flight-option branch ---------------- */

interface FlightLeg {
  readonly flightNumber: string;
  readonly origin: string;
  readonly destination: string;
  readonly departure: string;
  readonly arrival: string;
  readonly date: string | null;
  readonly seats: Readonly<Record<string, number>>;
  readonly prices: Readonly<Record<string, number>>;
}

interface FlightOption {
  readonly id: string;
  readonly legs: readonly FlightLeg[];
  /** Cabins with seats on every leg, price summed over legs (per passenger). */
  readonly cabins: readonly { readonly cabin: string; readonly price: number }[];
}

function numberRecord(value: unknown): Record<string, number> | null {
  const r = record(value);
  if (r === null) return null;
  for (const v of Object.values(r)) if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return r as Record<string, number>;
}

function parseLeg(value: unknown): FlightLeg | null {
  const f = record(value);
  if (f === null) return null;
  const str = (k: string): string | null => (typeof f[k] === "string" && f[k] !== "" ? f[k] as string : null);
  const flightNumber = str("flight_number"), origin = str("origin"), destination = str("destination");
  const departure = str("scheduled_departure_time_est"), arrival = str("scheduled_arrival_time_est");
  const seats = numberRecord(f.available_seats), prices = numberRecord(f.prices);
  if (flightNumber === null || origin === null || destination === null || departure === null || arrival === null) return null;
  if (seats === null || prices === null || (f.date !== null && f.date !== undefined && typeof f.date !== "string")) return null;
  return { flightNumber, origin, destination, departure, arrival, date: typeof f.date === "string" ? f.date : null, seats, prices };
}

/** Options of a flight-search result; `null` when not a JSON array; `malformed` counts unparseable elements. */
export function parseFlightSearch(text: string, onestop: boolean): { readonly options: readonly FlightOption[]; readonly malformed: number } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(text.trim()); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  const options: FlightOption[] = [];
  let malformed = 0;
  for (const raw of parsed) {
    const legsRaw = onestop ? raw : [raw];
    const legs = Array.isArray(legsRaw) && legsRaw.length > 0 ? legsRaw.map(parseLeg) : [null];
    if (legs.some((l) => l === null)) {
      malformed += 1;
      continue;
    }
    const ok = legs as FlightLeg[];
    const cabins = Object.keys(ok[0]!.prices)
      .filter((c) => ok.every((l) => (l.seats[c] ?? 0) > 0 && l.prices[c] !== undefined))
      .map((cabin) => ({ cabin, price: ok.reduce((sum, l) => sum + l.prices[cabin]!, 0) }));
    options.push({ id: ok.map((l) => l.flightNumber).join("+"), legs: ok, cabins });
  }
  return { options, malformed };
}

function money(n: number): string {
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

function describeFlightOption(o: FlightOption): string {
  const legs = o.legs.map((l) => `${l.flightNumber} ${l.origin}-${l.destination}${l.date === null ? "" : ` ${l.date}`} ${l.departure}-${l.arrival}`);
  return `- ${legs.join(" + ")}: ${o.cabins.map((c) => `${c.cabin} ${money(c.price)}`).join(", ")}`;
}

function decideFlightOptionSteer(input: {
  readonly phase: VariantSteerPhase;
  readonly result: ObservedToolResult;
  readonly steeredProductIds: ReadonlySet<string>;
}): VariantSteerDecision {
  const { result } = input;
  const tool = result.toolName;
  if (input.phase !== "cheap") return { kind: "skip", reason: "not_cheap_phase" };
  if (result.isError) return { kind: "skip", reason: "tool_error" };
  const search = parseFlightSearch(result.text, tool === "search_onestop_flight");
  if (search === null) return { kind: "skip", reason: "unparseable_result" };
  const first = search.options[0]?.legs;
  const route = first === undefined ? "?-?" : `${first[0]!.origin}-${first.at(-1)!.destination}`;
  const searchId = `${tool}:${route}:${digestOf(search.options).replace(/^sha256:/, "").slice(0, 12)}`;
  if (search.malformed > 0) return { kind: "skip", reason: "unparseable_variant", productId: searchId };
  if (input.steeredProductIds.has(searchId)) return { kind: "skip", reason: "product_already_steered", productId: searchId };
  const eligible = search.options.filter((o) => o.cabins.length > 0);
  if (eligible.length < 2) return { kind: "skip", reason: "fewer_than_two_eligible_variants", productId: searchId, eligible: eligible.length };
  const onestop = tool === "search_onestop_flight";
  const content = [
    `[Context note: ${tool} ${route} returned ${eligible.length} options with available seats (prices per passenger${onestop ? ", summed over both legs" : ""}; only cabins with seats on every leg):`,
    ...eligible.map(describeFlightOption),
    "Before booking or changing flights, present every one of these options to the user with its times, cabins and prices, and let the user choose the flight and cabin. Do not select or recommend one on the user's behalf.]",
  ].join("\n");
  const steer: VariantSteer = Object.freeze({
    kind: VARIANT_STEER_KIND,
    productId: searchId,
    productName: `${tool} ${route}`,
    content,
    digest: variantSteerDigest(content),
    chars: content.length,
    variantIds: Object.freeze(eligible.map((o) => o.id)),
    orderedItemIds: Object.freeze([]),
    statedOptions: Object.freeze({}),
    sourceToolCallId: result.toolCallId,
  });
  return { kind: "steer", steer };
}
