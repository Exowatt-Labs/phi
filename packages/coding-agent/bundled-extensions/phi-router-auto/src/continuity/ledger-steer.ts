/**
 * LEDGER-STEER-V1: a deterministic, FACTUAL ledger rendered from settled tool
 * results and injected as a steer (custom role -> user for the LLM; excluded
 * from the official transcript exactly like HANDOFF-NOTE-V1).
 *
 * - At the gate-applied switch-down: one steer with every ledger record
 *   (user id, airline reservation ids, each order with status and items, and
 *   EVERY variant of each product read with availability, options, price and
 *   the count of available variants).
 * - Afterwards, in the cheap phase only: after a tool turn that settled at
 *   least one successful read, one steer with only the records that are new or
 *   changed since the last steer (batched: at most one steer per tool turn).
 *
 * Facts only: no coaching, no policy text, no instruction sentence (spec
 * docs/spec/continuity-and-caching.md §17.1 "short factual note").
 * Budget: <= LEDGER_STEER_MAX_TOKENS estimated tokens; over budget the render
 * degrades deterministically (unavailable variants -> a count; then older
 * products -> counts only; then trailing records are omitted and counted).
 * Evidence: docs/research/2026-10-06-policy-adherence-research.md (top-2,
 * LedgerAgent arXiv 2606.20529 adapted to a steer). Pure: no I/O.
 *
 * LEDGER-STEER-V2 (kind "ledger-v2"; v1 renders byte-identically): T78a found
 * v1 degraded products (counts only) while orders stayed verbose. v2 degrades
 * ORDERS first (drop item names/prices, then item ids only) and keeps EVERY
 * available variant of each product read; only after orders are minimal do
 * older products fall to counts, then trailing records are omitted.
 */

import type { Digest } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import type { ObservedToolResult } from "./handoff-note.ts";

export const LEDGER_STEER_CUSTOM_TYPE = "phi-router.ledger-steer.v1" as const;
export const LEDGER_STEER_KIND = "ledger-v1" as const;
export const LEDGER_STEER_KIND_V2 = "ledger-v2" as const;
export const LEDGER_STEER_KINDS = [LEDGER_STEER_KIND, LEDGER_STEER_KIND_V2] as const;
export type LedgerSteerKind = (typeof LEDGER_STEER_KINDS)[number];
export const LEDGER_STEER_MAX_TOKENS = 400;
/** Conservative token estimate (ids and digits tokenize densely): ceil(chars / 3). */
export const LEDGER_TOKEN_ESTIMATOR = "ceil(chars/3)" as const;

export function estimateLedgerTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

const USER_ID_TOOLS = new Set(["find_user_id_by_email", "find_user_id_by_name_zip"]);
/** Read tools whose successful result can trigger a cheap-phase delta steer. */
const READ_TOOLS = new Set([
  ...USER_ID_TOOLS, "get_user_details", "get_order_details", "get_product_details", "list_all_product_types",
  "get_reservation_details", "search_direct_flight", "search_onestop_flight", "get_flight_status",
]);
const ID_PATTERN = /^[A-Za-z0-9_#\-]{1,64}$/;

export function isLedgerReadTool(toolName: string): boolean {
  return READ_TOOLS.has(toolName);
}

export interface LedgerVariant {
  readonly itemId: string;
  readonly options: readonly string[];
  readonly price: number | null;
  readonly available: boolean | null;
}

export type LedgerRecord =
  | { readonly key: "user"; readonly type: "user"; readonly userId: string }
  | { readonly key: "reservations"; readonly type: "reservations"; readonly ids: readonly string[] }
  | {
    readonly key: string; readonly type: "order"; readonly orderId: string; readonly status: string | null;
    readonly items: readonly { readonly name: string | null; readonly itemId: string; readonly productId: string | null; readonly options: readonly string[]; readonly price: number | null }[];
  }
  | {
    readonly key: string; readonly type: "product"; readonly productId: string; readonly name: string | null;
    readonly optionNames: readonly string[]; readonly variants: readonly LedgerVariant[];
  };

export interface LedgerState {
  /** Records in first-seen order (latest content wins per key). */
  readonly records: readonly LedgerRecord[];
  /** Per record key: the tool-call ids whose results supplied it. */
  readonly sources: ReadonlyMap<string, readonly string[]>;
}

function rec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parse(text: string): Record<string, unknown> | null {
  try { return rec(JSON.parse(text.trim())); } catch { return null; }
}

function optionValues(value: unknown): string[] {
  const o = rec(value);
  if (o === null) return [];
  return Object.values(o).filter((v) => typeof v === "string" || typeof v === "number").map(String);
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function orderRecord(o: Record<string, unknown>): LedgerRecord | null {
  if (typeof o.order_id !== "string" || !ID_PATTERN.test(o.order_id) || !Array.isArray(o.items)) return null;
  const items = [];
  for (const raw of o.items) {
    const it = rec(raw);
    if (it === null || typeof it.item_id !== "string" || it.item_id === "") continue;
    items.push(Object.freeze({
      name: typeof it.name === "string" ? it.name : null,
      itemId: it.item_id,
      productId: typeof it.product_id === "string" ? it.product_id : null,
      options: Object.freeze(optionValues(it.options)),
      price: num(it.price),
    }));
  }
  return Object.freeze({
    key: `order:${o.order_id}`, type: "order" as const, orderId: o.order_id,
    status: typeof o.status === "string" ? o.status : null, items: Object.freeze(items),
  });
}

function productRecord(o: Record<string, unknown>): LedgerRecord | null {
  if (typeof o.product_id !== "string" || o.product_id === "") return null;
  const variants = rec(o.variants);
  if (variants === null) return null;
  const optionNames: string[] = [];
  const out: LedgerVariant[] = [];
  for (const [key, raw] of Object.entries(variants)) {
    const v = rec(raw);
    if (v === null) continue;
    const opts = rec(v.options) ?? {};
    for (const k of Object.keys(opts)) if (!optionNames.includes(k)) optionNames.push(k);
    out.push(Object.freeze({
      itemId: typeof v.item_id === "string" && v.item_id !== "" ? v.item_id : key,
      options: Object.freeze(optionNames.map((n) => opts[n]).filter((x) => typeof x === "string" || typeof x === "number").map(String)),
      price: num(v.price),
      available: typeof v.available === "boolean" ? v.available : null,
    }));
  }
  return Object.freeze({
    key: `product:${o.product_id}`, type: "product" as const, productId: o.product_id,
    // Sorted by item id: JSON.parse reorders numeric-string keys < 2^32, so source order is not recoverable.
    name: typeof o.name === "string" ? o.name : null, optionNames: Object.freeze(optionNames),
    variants: Object.freeze(out.sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0))),
  });
}

/**
 * Ledger records from successful results, in first-seen key order; the latest
 * successful source replaces a record's content (an order re-read or returned
 * by a write shows its current status). Unparseable results contribute nothing.
 */
export function buildLedger(results: readonly ObservedToolResult[]): LedgerState {
  const byKey = new Map<string, LedgerRecord>();
  const sources = new Map<string, string[]>();
  const put = (record: LedgerRecord, toolCallId: string): void => {
    byKey.set(record.key, record);
    const s = sources.get(record.key) ?? [];
    if (!s.includes(toolCallId)) s.push(toolCallId);
    sources.set(record.key, s);
  };
  let detailsUser = false;
  for (const r of results) {
    if (r.isError) continue;
    if (USER_ID_TOOLS.has(r.toolName)) {
      const id = r.text.trim().replace(/^"(.*)"$/, "$1");
      if (ID_PATTERN.test(id) && !detailsUser) put({ key: "user", type: "user", userId: id }, r.toolCallId);
      continue;
    }
    const o = parse(r.text);
    if (o === null) continue;
    if (r.toolName === "get_user_details") {
      if (typeof o.user_id === "string" && ID_PATTERN.test(o.user_id)) { detailsUser = true; put({ key: "user", type: "user", userId: o.user_id }, r.toolCallId); }
      const reservations = Array.isArray(o.reservations) ? o.reservations.filter((x): x is string => typeof x === "string" && ID_PATTERN.test(x)) : [];
      if (reservations.length > 0) put({ key: "reservations", type: "reservations", ids: Object.freeze(reservations) }, r.toolCallId);
      // Retail order ids without details yet: an order record with no items/status (replaced once read).
      const orders = Array.isArray(o.orders) ? o.orders.filter((x): x is string => typeof x === "string" && ID_PATTERN.test(x)) : [];
      for (const id of orders) {
        if (!byKey.has(`order:${id}`)) put({ key: `order:${id}`, type: "order", orderId: id, status: null, items: Object.freeze([]) }, r.toolCallId);
      }
      continue;
    }
    if (r.toolName === "get_product_details") {
      const p = productRecord(o);
      if (p !== null) put(p, r.toolCallId);
      continue;
    }
    // get_order_details and every retail write that returns the order object.
    const ord = orderRecord(o);
    if (ord !== null) put(ord, r.toolCallId);
  }
  return Object.freeze({ records: Object.freeze([...byKey.values()]), sources });
}

export function ledgerRecordDigest(record: LedgerRecord): Digest {
  return digestOf(record);
}

function money(p: number | null): string {
  return p === null ? "price unknown" : `$${p}`;
}

/** Product render levels: full (every variant), available-only (+count of unavailable), count-only. */
type ProductLevel = 0 | 1 | 2;

function renderRecord(r: LedgerRecord, level: ProductLevel): string[] {
  switch (r.type) {
    case "user": return [`User id: ${r.userId}.`];
    case "reservations": return [`Reservation ids: ${r.ids.join(", ")}.`];
    case "order": {
      if (r.items.length === 0 && r.status === null) return [`Order ${r.orderId}: listed, not read.`];
      const items = r.items.map((i) => `${i.name ?? "item"} ${i.itemId}${i.productId === null ? "" : ` (product ${i.productId})`} ${i.options.join("/")} ${money(i.price)}`.replace(/\s+/g, " ").trim());
      return [`Order ${r.orderId} status ${r.status ?? "unknown"}: ${items.join("; ") || "no items"}.`];
    }
    case "product": {
      const avail = r.variants.filter((v) => v.available === true).length;
      const unknown = r.variants.filter((v) => v.available === null).length;
      const head = `Product ${r.name ?? "unnamed"} (${r.productId}): ${r.variants.length} variants, ${avail} available${unknown > 0 ? `, ${unknown} availability unknown` : ""}${r.optionNames.length > 0 ? ` [${r.optionNames.join("/")}]` : ""}`;
      if (level === 2) return [`${head}.`];
      const shown = level === 0 ? r.variants : r.variants.filter((v) => v.available !== false);
      const lines = [`${head}:`];
      for (const v of shown) {
        lines.push(`- ${v.itemId} ${v.options.join("/")} ${money(v.price)} ${v.available === true ? "available" : v.available === false ? "unavailable" : "availability unknown"}`.replace(/\s+/g, " "));
      }
      if (level === 1 && shown.length < r.variants.length) lines.push(`- (${r.variants.length - shown.length} unavailable variants not listed)`);
      return lines;
    }
  }
}

/**
 * v2 order render levels: full (as v1), compact (no item name/price), ids only.
 * v2 product level 1 (available-only) drops the redundant per-line "available" word.
 */
type OrderLevel = 0 | 1 | 2;

function renderRecordV2(r: LedgerRecord, order: OrderLevel, product: ProductLevel): string[] {
  if (r.type === "order" && order > 0 && !(r.items.length === 0 && r.status === null)) {
    const items = order === 1
      ? r.items.map((i) => `${i.itemId}${i.productId === null ? "" : ` (product ${i.productId})`} ${i.options.join("/")}`.replace(/\s+/g, " ").trim())
      : r.items.map((i) => i.itemId);
    return [`Order ${r.orderId} status ${r.status ?? "unknown"}: ${order === 2 ? "items " : ""}${items.join(order === 1 ? "; " : ", ") || "no items"}.`];
  }
  if (r.type === "product" && product === 1) {
    // Available-only listing without the per-line "available" word (the header carries the count).
    const [head, ...lines] = renderRecord(r, 1);
    return [head!, ...lines.map((l) => l.replace(/ available$/, ""))];
  }
  return renderRecord(r, r.type === "product" ? product : 0);
}

export type LedgerSteerMode = "switch_down" | "delta";

export interface LedgerSteer {
  readonly kind: LedgerSteerKind;
  readonly mode: LedgerSteerMode;
  readonly content: string;
  /** `digestOf({kind, content})`. */
  readonly digest: Digest;
  readonly chars: number;
  readonly estTokens: number;
  /** Keys of the records in this steer (rendered or omitted for budget). */
  readonly recordKeys: readonly string[];
  /** Per key: the record digest steered (the next delta skips unchanged keys). */
  readonly recordDigests: Readonly<Record<string, Digest>>;
  /** Keys dropped for the token budget (still counted as steered: not retried). */
  readonly omittedKeys: readonly string[];
  /**
   * ledger-v1: 0 full, 1 available-only, 2 older products count-only, 3 all products count-only.
   * ledger-v2: 0 full, 1 orders compact, 2 + products available-only, 3 + orders ids-only,
   * 4 + older products count-only, 5 all products count-only (+ omission).
   */
  readonly degradeLevel: number;
  readonly sourceToolCallIds: readonly string[];
}

const HEADERS: Record<LedgerSteerMode, string> = {
  switch_down: "[Ledger: facts from earlier tool results in this conversation]",
  delta: "[Ledger update: new or changed facts from the latest tool results]",
};

export function ledgerSteerDigest(content: string, kind: LedgerSteerKind = LEDGER_STEER_KIND): Digest {
  return digestOf({ kind, content });
}

function render(mode: LedgerSteerMode, records: readonly LedgerRecord[], maxTokens: number): { content: string; level: number; omitted: string[] } {
  const products = records.filter((r) => r.type === "product").map((r) => r.key);
  const attempt = (levelOf: (r: LedgerRecord) => ProductLevel): string =>
    [HEADERS[mode], ...records.flatMap((r) => renderRecord(r, levelOf(r)))].join("\n");
  const fits = (s: string): boolean => estimateLedgerTokens(s) <= maxTokens;
  for (const level of [0, 1] as const) {
    const s = attempt(() => level);
    if (fits(s)) return { content: s, level, omitted: [] };
  }
  // Level 2: the most recently read products keep the available-only listing while it fits.
  for (let keep = products.length - 1; keep >= 1; keep--) {
    const kept = new Set(products.slice(products.length - keep));
    const s = attempt((r) => (kept.has(r.key) ? 1 : 2));
    if (fits(s)) return { content: s, level: 2, omitted: [] };
  }
  const lines = [HEADERS[mode]];
  const omitted: string[] = [];
  for (const r of records) {
    const next = [...lines, ...renderRecord(r, 2)];
    if (omitted.length === 0 && fits([...next, "(1 more record omitted)"].join("\n"))) lines.push(...renderRecord(r, 2));
    else omitted.push(r.key);
  }
  if (omitted.length > 0) lines.push(`(${omitted.length} more record${omitted.length === 1 ? "" : "s"} omitted)`);
  return { content: lines.join("\n"), level: 3, omitted };
}

/** LEDGER-STEER-V2 ladder: orders degrade before products; every available variant kept through level 4. */
function renderV2(mode: LedgerSteerMode, records: readonly LedgerRecord[], maxTokens: number): { content: string; level: number; omitted: string[] } {
  const products = records.filter((r) => r.type === "product").map((r) => r.key);
  const attempt = (order: OrderLevel, productOf: (r: LedgerRecord) => ProductLevel): string =>
    [HEADERS[mode], ...records.flatMap((r) => renderRecordV2(r, order, productOf(r)))].join("\n");
  const fits = (s: string): boolean => estimateLedgerTokens(s) <= maxTokens;
  const ladder: readonly [OrderLevel, ProductLevel][] = [[0, 0], [1, 0], [1, 1], [2, 1]];
  for (const [i, [order, product]] of ladder.entries()) {
    const s = attempt(order, () => product);
    if (fits(s)) return { content: s, level: i, omitted: [] };
  }
  // Level 4: the most recently read products keep every available variant while it fits.
  for (let keep = products.length - 1; keep >= 1; keep--) {
    const kept = new Set(products.slice(products.length - keep));
    const s = attempt(2, (r) => (kept.has(r.key) ? 1 : 2));
    if (fits(s)) return { content: s, level: 4, omitted: [] };
  }
  const lines = [HEADERS[mode]];
  const omitted: string[] = [];
  for (const r of records) {
    const next = [...lines, ...renderRecordV2(r, 2, 2)];
    if (omitted.length === 0 && fits([...next, "(1 more record omitted)"].join("\n"))) lines.push(...renderRecordV2(r, 2, 2));
    else omitted.push(r.key);
  }
  if (omitted.length > 0) lines.push(`(${omitted.length} more record${omitted.length === 1 ? "" : "s"} omitted)`);
  return { content: lines.join("\n"), level: 5, omitted };
}

/**
 * The steer over `records` that are new or changed relative to `steered`
 * (key -> record digest already steered). Switch-down passes an empty map.
 * Null when nothing is new.
 */
export function buildLedgerSteer(input: {
  readonly mode: LedgerSteerMode;
  readonly results: readonly ObservedToolResult[];
  readonly steered: ReadonlyMap<string, Digest>;
  readonly maxTokens?: number;
  /** Render kind; default ledger-v1 (byte-identical to the original steer). */
  readonly kind?: LedgerSteerKind;
}): LedgerSteer | null {
  const kind = input.kind ?? LEDGER_STEER_KIND;
  const ledger = buildLedger(input.results);
  const fresh = ledger.records.filter((r) => input.steered.get(r.key) !== ledgerRecordDigest(r));
  if (fresh.length === 0) return null;
  const { content, level, omitted } = (kind === LEDGER_STEER_KIND_V2 ? renderV2 : render)(input.mode, fresh, input.maxTokens ?? LEDGER_STEER_MAX_TOKENS);
  const recordDigests: Record<string, Digest> = {};
  const sources: string[] = [];
  for (const r of fresh) {
    recordDigests[r.key] = ledgerRecordDigest(r);
    for (const id of ledger.sources.get(r.key) ?? []) if (!sources.includes(id)) sources.push(id);
  }
  return Object.freeze({
    kind, mode: input.mode, content, digest: ledgerSteerDigest(content, kind), chars: content.length,
    estTokens: estimateLedgerTokens(content), recordKeys: Object.freeze(fresh.map((r) => r.key)),
    recordDigests: Object.freeze(recordDigests), omittedKeys: Object.freeze(omitted), degradeLevel: level,
    sourceToolCallIds: Object.freeze(sources),
  });
}

/**
 * Batch rule for the cheap-phase delta: the issuing tool turn is complete
 * (every call of the issuing assistant message has a settled or held result),
 * it settled at least one successful read, and no delta was steered for it yet.
 */
export function ledgerDeltaTurnReady(input: {
  readonly turnToolCallIds: readonly string[];
  readonly settled: readonly ObservedToolResult[];
  readonly heldCallIds: ReadonlySet<string>;
}): { readonly ready: true } | { readonly ready: false; readonly reason: "turn_incomplete" | "no_successful_read_in_turn" } {
  const byId = new Map(input.settled.map((r) => [r.toolCallId, r]));
  if (!input.turnToolCallIds.every((id) => byId.has(id) || input.heldCallIds.has(id))) return { ready: false, reason: "turn_incomplete" };
  const read = input.turnToolCallIds.some((id) => {
    const r = byId.get(id);
    return r !== undefined && !r.isError && isLedgerReadTool(r.toolName);
  });
  return read ? { ready: true } : { ready: false, reason: "no_successful_read_in_turn" };
}
