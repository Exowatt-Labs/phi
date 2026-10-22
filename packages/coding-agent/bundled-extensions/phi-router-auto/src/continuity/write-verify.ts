/**
 * COMBO-V3 transcript-aware write rules: pure, deterministic, gold-free checks of
 * one proposed assistant tool batch against the transcript that precedes it.
 *
 * Source: docs/research/2026-10-06-combo-v2-failure-mining.md §3 (offline fire
 * rates on 342 graded COMBO-V2 cells).
 *
 * - `write_after_human_request` (R_human): the batch contains a DB write
 *   (explicit list below; `transfer_to_human_agents` is not a write) and some
 *   USER message after the last successful DB-write result matches
 *   `/human|representative|supervisor|manager/i` (plain substring, as mined).
 *   Mined: 0/290 passing cells, catches task 10 ×4.
 * - `variant_not_in_confirmation` (R_confirm_mismatch): an
 *   exchange_delivered_order_items / modify_pending_order_items call has a
 *   `new_item_ids` entry whose id AND price both do not appear in the LAST
 *   assistant text before the issuing message (the confirmation the user saw).
 *   The price comes from the latest prior get_product_details /
 *   get_item_details result listing that id; with no known price only the id
 *   is checked. A price matches as `1822.82`, `1,822.82` (and `200` for whole
 *   prices) not adjacent to other digits; an id matches when not adjacent to
 *   other digits. Mined: 5/290 passing (1.7%), catches task 101 rep5.
 *   It does NOT catch task 60 (the write faithfully executes a single-option
 *   confirmation).
 *
 * Privacy: outputs are booleans and rule names only; ids/prices/text are
 * compared in memory and never returned.
 */

import type { ProposedToolCallBlock } from "./write-gate.ts";
import { firedWriteGateRules, proposedBatchSignal } from "./write-gate.ts";
import { writeGateRules, type WriteGateParams, type WriteGateRule } from "./gate-params.ts";

/** Explicit τ² DB-mutating tools (fc0055 tools.py `ToolType.WRITE`), by domain. */
export const TAU2_DB_WRITE_TOOLS = Object.freeze({
  retail: Object.freeze([
    "cancel_pending_order",
    "exchange_delivered_order_items",
    "modify_pending_order_address",
    "modify_pending_order_items",
    "modify_pending_order_payment",
    "modify_user_address",
    "return_delivered_order_items",
  ]),
  airline: Object.freeze([
    "book_reservation",
    "cancel_reservation",
    "send_certificate",
    "update_reservation_baggages",
    "update_reservation_flights",
    "update_reservation_passengers",
  ]),
});

/** Item-replacing writes (scope of `item_swap_write` and `variant_not_in_confirmation`). */
export const TAU2_ITEM_SWAP_WRITE_TOOLS = Object.freeze(["exchange_delivered_order_items", "modify_pending_order_items"]);

export function isDbWriteTool(name: string): boolean {
  return TAU2_DB_WRITE_TOOLS.retail.includes(name) || TAU2_DB_WRITE_TOOLS.airline.includes(name);
}

export const HUMAN_REQUEST_PATTERN = /human|representative|supervisor|manager/i;

export interface TranscriptEntry {
  readonly role: "user" | "assistant" | "toolResult";
  readonly text: string;
  readonly toolName?: string;
  readonly isError?: boolean;
}

/** The transcript strictly before the issuing assistant message, in order. */
export interface WriteVerifyContext {
  readonly entries: readonly TranscriptEntry[];
}

/** Booleans only: the transcript rules' verdicts for one batch. */
export interface ContextWriteSignal {
  readonly writeAfterHumanRequest: boolean;
  readonly variantNotInConfirmation: boolean;
  /** `unshown_variant_alternatives`; see `unshownVariantAlternatives` below. */
  readonly unshownVariantAlternatives: boolean;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => {
    const b = block as { type?: unknown; text?: unknown };
    return b?.type === "text" && typeof b.text === "string" ? [b.text] : [];
  }).join("\n");
}

function callIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const b = block as { type?: unknown; id?: unknown };
    return b?.type === "toolCall" && typeof b.id === "string" ? [b.id] : [];
  });
}

/** Phi session branch → context, stopping at the assistant message that declares `issuingToolCallId`. */
export function writeVerifyContextFromBranch(branch: readonly unknown[], issuingToolCallId: string): WriteVerifyContext {
  const entries: TranscriptEntry[] = [];
  for (const raw of branch) {
    const entry = raw as { type?: unknown; message?: { role?: unknown; content?: unknown; toolName?: unknown; isError?: unknown } };
    const m = entry?.message;
    if (entry?.type !== "message" || m === undefined) continue;
    if (m.role === "assistant") {
      if (callIds(m.content).includes(issuingToolCallId)) break;
      const text = textOf(m.content);
      if (text !== "") entries.push({ role: "assistant", text });
    } else if (m.role === "user") {
      entries.push({ role: "user", text: textOf(m.content) });
    } else if (m.role === "toolResult" && typeof m.toolName === "string") {
      entries.push({ role: "toolResult", text: textOf(m.content), toolName: m.toolName, isError: m.isError === true });
    }
  }
  return Object.freeze({ entries: Object.freeze(entries) });
}

/** τ² official `messages` (role user/assistant/tool) before index `beforeIndex` → context (offline replay). */
export function writeVerifyContextFromTau2Messages(messages: readonly unknown[], beforeIndex: number): WriteVerifyContext {
  const names = new Map<string, string>();
  const entries: TranscriptEntry[] = [];
  for (const raw of messages.slice(0, beforeIndex)) {
    const m = raw as { role?: unknown; content?: unknown; tool_calls?: unknown; id?: unknown; error?: unknown };
    if (m?.role === "assistant") {
      for (const call of Array.isArray(m.tool_calls) ? m.tool_calls as { id?: unknown; name?: unknown }[] : []) {
        if (typeof call?.id === "string" && typeof call.name === "string") names.set(call.id, call.name);
      }
      const text = typeof m.content === "string" ? m.content : "";
      if (text !== "") entries.push({ role: "assistant", text });
    } else if (m?.role === "user") {
      entries.push({ role: "user", text: typeof m.content === "string" ? m.content : "" });
    } else if (m?.role === "tool") {
      const toolName = typeof m.id === "string" ? names.get(m.id) : undefined;
      if (toolName !== undefined) entries.push({ role: "toolResult", text: typeof m.content === "string" ? m.content : "", toolName, isError: m.error === true });
    }
  }
  return Object.freeze({ entries: Object.freeze(entries) });
}

function writeCalls(message: { readonly content?: unknown }): ProposedToolCallBlock[] {
  const content = Array.isArray(message.content) ? message.content as ProposedToolCallBlock[] : [];
  return content.filter((b) => b?.type === "toolCall" && typeof b.name === "string" && isDbWriteTool(b.name));
}

function humanRequestedSinceLastWrite(context: WriteVerifyContext): boolean {
  let requested = false;
  for (const entry of context.entries) {
    if (entry.role === "toolResult" && entry.toolName !== undefined && isDbWriteTool(entry.toolName) && entry.isError !== true) requested = false;
    else if (entry.role === "user" && HUMAN_REQUEST_PATTERN.test(entry.text)) requested = true;
  }
  return requested;
}

/** Latest known price per item id from prior product/item-detail results. */
function knownPrices(context: WriteVerifyContext): Map<string, number> {
  const prices = new Map<string, number>();
  const take = (v: unknown) => {
    const r = v as { item_id?: unknown; price?: unknown };
    if (typeof r?.item_id === "string" && typeof r.price === "number" && Number.isFinite(r.price)) prices.set(r.item_id, r.price);
  };
  for (const entry of context.entries) {
    if (entry.role !== "toolResult" || entry.isError === true) continue;
    if (entry.toolName !== "get_product_details" && entry.toolName !== "get_item_details") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.text);
    } catch {
      continue;
    }
    const variants = (parsed as { variants?: unknown })?.variants;
    if (variants !== null && typeof variants === "object") for (const v of Object.values(variants as object)) take(v);
    take(parsed);
  }
  return prices;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasNumberToken = (text: string, token: string) => new RegExp(`(?<![\\d.,])${escapeRe(token)}(?![\\d]|[.,]\\d)`).test(text);

function priceForms(price: number): string[] {
  const fixed = price.toFixed(2);
  const [int, frac] = fixed.split(".");
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const forms = new Set([fixed, `${grouped}.${frac}`]);
  if (frac === "00") { forms.add(int!); forms.add(grouped); }
  return [...forms];
}

function variantMissingFromConfirmation(message: { readonly content?: unknown }, context: WriteVerifyContext): boolean {
  const swaps = writeCalls(message).filter((c) => TAU2_ITEM_SWAP_WRITE_TOOLS.includes(c.name!));
  if (swaps.length === 0) return false;
  const lastAssistant = [...context.entries].reverse().find((e) => e.role === "assistant")?.text ?? "";
  const prices = knownPrices(context);
  for (const call of swaps) {
    const args = call.arguments as { new_item_ids?: unknown } | null;
    const ids = Array.isArray(args?.new_item_ids) ? args!.new_item_ids as unknown[] : [];
    for (const raw of ids) {
      const id = typeof raw === "number" && Number.isFinite(raw) ? String(raw) : typeof raw === "string" ? raw.trim() : "";
      if (id === "") continue;
      if (hasNumberToken(lastAssistant, id)) continue;
      const price = prices.get(id);
      if (price !== undefined && priceForms(price).some((form) => hasNumberToken(lastAssistant, form))) continue;
      return true;
    }
  }
  return false;
}

interface ProductVariant { readonly item_id: string; readonly options: Readonly<Record<string, unknown>>; readonly available: boolean; readonly price: number }

/** Optional conjunct on `unshown_variant_alternatives` (`writeGate.unshownVariantAlternatives`). */
export interface UnshownVariantAlternativesOptions {
  /** A(K) from docs/research/2026-10-06-ambiguity-trigger.md; absent = unconditioned rule. */
  readonly minUserStatedMatches?: number;
}

/** A(K) tie-break lexicon, fixed in docs/research/2026-10-06-ambiguity-trigger.md (pre-registered). */
export const AMBIGUITY_TIE_BREAK_PATTERN =
  /cheapest|least expensive|lowest[- ]price|lowest[- ]priced|most expensive|priciest|highest[- ]price|highest[- ]priced|longest|largest|biggest|smallest|lightest|heaviest|best|same (specs|options|features|configuration|settings)|everything else (the )?same|other (options|features|specs) (the )?same|keep (the )?(other|rest)/;

/** Item ids of the user's current items: every item of a successful get_order_details result. */
function orderItemIds(context: WriteVerifyContext): Set<string> {
  const ids = new Set<string>();
  for (const entry of context.entries) {
    if (entry.role !== "toolResult" || entry.isError === true || entry.toolName !== "get_order_details") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.text);
    } catch {
      continue;
    }
    const items = (parsed as { items?: unknown })?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const id = (item as { item_id?: unknown })?.item_id;
      if (typeof id === "string") ids.add(id);
    }
  }
  return ids;
}

/**
 * A(K): >= K eligible variants (available, not a current order item) carry a
 * user-stated value on every option key the user stated (whole-token,
 * case-insensitive, over all prior user turns; >= 1 key must be stated), and
 * no tie-break word appears in user text.
 */
function ambiguousUserStatement(variants: Iterable<ProductVariant>, context: WriteVerifyContext, k: number): boolean {
  const userText = context.entries.filter((e) => e.role === "user").map((e) => e.text).join("\n").toLowerCase();
  if (AMBIGUITY_TIE_BREAK_PATTERN.test(userText)) return false;
  const all = [...variants];
  const stated = new Map<string, Set<string>>();
  for (const v of all) {
    for (const [key, raw] of Object.entries(v.options)) {
      if (typeof raw !== "string" && typeof raw !== "number") continue;
      const value = String(raw).toLowerCase();
      if (value === "" || stated.get(key)?.has(value)) continue;
      if (new RegExp(`(?<![a-z0-9])${escapeRe(value)}(?![a-z0-9])`).test(userText)) {
        if (!stated.has(key)) stated.set(key, new Set());
        stated.get(key)!.add(value);
      }
    }
  }
  if (stated.size === 0) return false;
  const owned = orderItemIds(context);
  const matches = all.filter((v) => v.available && !owned.has(v.item_id)
    && [...stated].every(([key, values]) => values.has(String(v.options[key] ?? "").toLowerCase())));
  return matches.length >= k;
}

/**
 * `unshown_variant_alternatives` (docs/research/2026-10-06-task60-mining.md):
 * for an item-swap pair (item_ids[k] -> new_item_ids[k]) whose old and new
 * variants are both in the latest successful get_product_details result
 * listing the new id, the "requested change" is the options where they differ.
 * Fires when >= 2 OTHER available variants share the new variant's value on
 * every changed option and none of them (id or price) appears in assistant
 * text after that result. Unknown variants abstain. With
 * `minUserStatedMatches` K, a pair fires only when A(K) also holds on that lookup.
 */
function unshownVariantAlternatives(message: { readonly content?: unknown }, context: WriteVerifyContext, options: UnshownVariantAlternativesOptions = {}): boolean {
  const swaps = writeCalls(message).filter((c) => TAU2_ITEM_SWAP_WRITE_TOOLS.includes(c.name!));
  if (swaps.length === 0) return false;
  const lookups: { index: number; variants: Map<string, ProductVariant> }[] = [];
  context.entries.forEach((entry, index) => {
    if (entry.role !== "toolResult" || entry.isError === true || entry.toolName !== "get_product_details") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.text);
    } catch {
      return;
    }
    const raw = (parsed as { variants?: unknown })?.variants;
    if (raw === null || typeof raw !== "object") return;
    const variants = new Map<string, ProductVariant>();
    for (const v of Object.values(raw as object)) {
      const r = v as Partial<ProductVariant>;
      if (typeof r?.item_id === "string" && r.options !== null && typeof r.options === "object" && typeof r.price === "number" && Number.isFinite(r.price)) {
        variants.set(r.item_id, { item_id: r.item_id, options: r.options, available: r.available === true, price: r.price });
      }
    }
    lookups.push({ index, variants });
  });
  const idOf = (raw: unknown) => typeof raw === "number" && Number.isFinite(raw) ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  for (const call of swaps) {
    const args = call.arguments as { item_ids?: unknown; new_item_ids?: unknown } | null;
    const olds = Array.isArray(args?.item_ids) ? args!.item_ids as unknown[] : [];
    const news = Array.isArray(args?.new_item_ids) ? args!.new_item_ids as unknown[] : [];
    for (let k = 0; k < news.length; k++) {
      const newId = idOf(news[k]);
      const oldId = idOf(olds[k]);
      const lookup = [...lookups].reverse().find((l) => l.variants.has(newId));
      const nv = lookup?.variants.get(newId);
      const ov = lookup?.variants.get(oldId);
      if (lookup === undefined || nv === undefined || ov === undefined) continue;
      const changed = Object.keys(nv.options).filter((key) => nv.options[key] !== ov.options[key]);
      const alternatives = [...lookup.variants.values()].filter((v) => v.available && v.item_id !== newId && v.item_id !== oldId
        && changed.every((key) => v.options[key] === nv.options[key]));
      if (alternatives.length < 2) continue;
      const shownText = context.entries.slice(lookup.index + 1).filter((e) => e.role === "assistant").map((e) => e.text).join("\n");
      const shown = alternatives.some((v) => hasNumberToken(shownText, v.item_id) || priceForms(v.price).some((form) => hasNumberToken(shownText, form)));
      if (shown) continue;
      const minMatches = options.minUserStatedMatches;
      if (minMatches === undefined || ambiguousUserStatement(lookup.variants.values(), context, minMatches)) return true;
    }
  }
  return false;
}

/** The transcript rules' verdicts for one proposed batch. */
export function contextWriteSignal(
  message: { readonly content?: unknown },
  context: WriteVerifyContext,
  unshownOptions: UnshownVariantAlternativesOptions = {},
): ContextWriteSignal {
  const hasWrite = writeCalls(message).length > 0;
  return Object.freeze({
    writeAfterHumanRequest: hasWrite && humanRequestedSinceLastWrite(context),
    variantNotInConfirmation: variantMissingFromConfirmation(message, context),
    unshownVariantAlternatives: unshownVariantAlternatives(message, context, unshownOptions),
  });
}

export interface OfflineWriteRuleResult {
  readonly rules: readonly WriteGateRule[];
  readonly firedRules: readonly WriteGateRule[];
  readonly writeCount: number;
  readonly context: ContextWriteSignal;
}

/**
 * Replay the declared write-gate rules over one retained batch and its
 * preceding transcript. Ignores enabled/frontier/budget short-circuits (those
 * are runtime state; see `decideWriteGate`). Booleans and rule names only.
 */
export function evaluateWriteRulesOffline(
  batch: { readonly content?: unknown },
  context: WriteVerifyContext,
  params: Pick<WriteGateParams, "rule" | "rules" | "unshownVariantAlternatives">,
): OfflineWriteRuleResult {
  const signal = proposedBatchSignal(batch);
  const ctx = contextWriteSignal(batch, context, params.unshownVariantAlternatives ?? {});
  const rules = writeGateRules(params);
  return Object.freeze({ rules, firedRules: firedWriteGateRules(signal, rules, ctx), writeCount: signal.writeCount, context: ctx });
}

