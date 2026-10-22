/**
 * HANDOFF-NOTE-V1: one short FACTUAL note injected as a tail (user-role)
 * message at the continuity gate's switch-down boundary (spec
 * docs/spec/continuity-and-caching.md §17.1: "short factual note"; no
 * narrative that the earlier model failed, no coaching). Built only from facts
 * already present in this cell's tool results: the authenticated user id, the
 * order ids (retail) and the reservation ids (airline) that `get_user_details`
 * listed. Pure: no I/O. Evidence: docs/research/2026-10-06-switch-handoff-note.md.
 */

import type { Digest } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";

/** `customType` of the `pi.sendMessage` custom message (Phi converts role custom -> user for the LLM). */
export const HANDOFF_NOTE_CUSTOM_TYPE = "phi-router.handoff-note.v1" as const;
export const HANDOFF_NOTE_KIND = "factual-v1" as const;

/** One settled tool result as the gate observed it (text content only). */
export interface ObservedToolResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly text: string;
}

export interface HandoffFacts {
  readonly userId: string | null;
  readonly orderIds: readonly string[];
  readonly reservationIds: readonly string[];
}

export type HandoffFactName = "user_id" | "order_ids" | "reservation_ids";

export interface HandoffNote {
  readonly kind: typeof HANDOFF_NOTE_KIND;
  readonly content: string;
  /** `digestOf({kind, content})`. */
  readonly digest: Digest;
  readonly chars: number;
  readonly factsUsed: readonly HandoffFactName[];
  /** Tool-call ids whose results supplied the facts (provenance). */
  readonly sourceToolCallIds: readonly string[];
}

const USER_ID_TOOLS = new Set(["find_user_id_by_email", "find_user_id_by_name_zip"]);
const ID_PATTERN = /^[A-Za-z0-9_#\-]{1,64}$/;

/** Text of a Phi tool-result `content` array (text blocks only, in order). */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: string; text: string } => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text).join("");
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === "string" && ID_PATTERN.test(id));
}

function pushUnique(into: string[], ids: readonly string[]): void {
  for (const id of ids) if (!into.includes(id)) into.push(id);
}

/**
 * Facts from successful results only. User id: `get_user_details.user_id`
 * (retail and airline) else a `find_user_id_*` result string (retail); the
 * latest successful source wins. Order/reservation ids: the `orders` /
 * `reservations` arrays of successful `get_user_details` results, deduplicated
 * in first-seen order. Unparseable results contribute nothing.
 */
export function extractHandoffFacts(results: readonly ObservedToolResult[]): HandoffFacts & { readonly sourceToolCallIds: readonly string[] } {
  let userId: string | null = null;
  let detailsUserId: string | null = null;
  const orderIds: string[] = [];
  const reservationIds: string[] = [];
  const sources: string[] = [];
  for (const r of results) {
    if (r.isError) continue;
    const text = r.text.trim();
    if (USER_ID_TOOLS.has(r.toolName)) {
      const id = text.replace(/^"(.*)"$/, "$1");
      if (ID_PATTERN.test(id)) { userId = id; pushUnique(sources, [r.toolCallId]); }
      continue;
    }
    if (r.toolName !== "get_user_details") continue;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { continue; }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const o = parsed as Record<string, unknown>;
    let used = false;
    if (typeof o.user_id === "string" && ID_PATTERN.test(o.user_id)) { detailsUserId = o.user_id; used = true; }
    const orders = idList(o.orders);
    const reservations = idList(o.reservations);
    if (orders.length > 0) { pushUnique(orderIds, orders); used = true; }
    if (reservations.length > 0) { pushUnique(reservationIds, reservations); used = true; }
    if (used) pushUnique(sources, [r.toolCallId]);
  }
  return Object.freeze({
    userId: detailsUserId ?? userId,
    orderIds: Object.freeze(orderIds),
    reservationIds: Object.freeze(reservationIds),
    sourceToolCallIds: Object.freeze(sources),
  });
}

/** The factual-v1 note, or null when no fact is available (`handoff_note_no_facts`). */
export function buildFactualHandoffNote(results: readonly ObservedToolResult[]): HandoffNote | null {
  const facts = extractHandoffFacts(results);
  const lines: string[] = [];
  const factsUsed: HandoffFactName[] = [];
  if (facts.userId !== null) { lines.push(`Authenticated user id: ${facts.userId}.`); factsUsed.push("user_id"); }
  if (facts.orderIds.length > 0) { lines.push(`Order ids listed by get_user_details: ${facts.orderIds.join(", ")}.`); factsUsed.push("order_ids"); }
  if (facts.reservationIds.length > 0) {
    lines.push(`Reservation ids listed by get_user_details: ${facts.reservationIds.join(", ")}.`);
    factsUsed.push("reservation_ids");
  }
  if (lines.length === 0) return null;
  const content = ["[Context note: facts from earlier tool results in this conversation]", ...lines].join("\n");
  return Object.freeze({
    kind: HANDOFF_NOTE_KIND,
    content,
    digest: handoffNoteDigest(content),
    chars: content.length,
    factsUsed: Object.freeze(factsUsed),
    sourceToolCallIds: facts.sourceToolCallIds,
  });
}

export function handoffNoteDigest(content: string): Digest {
  return digestOf({ kind: HANDOFF_NOTE_KIND, content });
}
