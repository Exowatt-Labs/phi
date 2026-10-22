/**
 * CHECKED-EXEC-V1: deterministic checked execution of one proposed write batch against the commitment
 * frontier rendered from the transcript before it. Pure: no I/O, no model calls.
 *
 * Adapted from CFRC (arXiv 2609.13800v4) §3.4: a plan is admitted only if it covers every open obligation
 * (O_t), every effect is admissible (S_t, preserving K_t) and every argument is grounded (E_t). Without a
 * replica or an LLM obligation extractor only the deterministic subset is reproduced:
 *   (a) obligation: `human_transfer_owed` (a human request not discharged by a transfer or a later write;
 *       the cfrc-handoff "Still owed" rule) and `confirmed_items_uncovered` (the last assistant text names
 *       >= 2 item ids of the written order and the batch's item-level writes on that order cover fewer);
 *   (b) effect: `identity_swap`, `cross_product_swap`, `unavailable_variant`, `status_inadmissible`
 *       (from order/variant reads and write receipts; unknown facts abstain);
 *   (c) grounding: `ungrounded_argument` via T79a `checkArgGrounding(..., "near_variant_v2")`.
 * Batches without a τ² DB write are never checked. Violations carry clause/code/tool/argPath only, never
 * argument values. Evidence: docs/research/2026-10-06-checked-execution.md.
 */

import { checkArgGrounding } from "./arg-grounding.ts";
import type { StepEvent } from "./step-phase.ts";
import { HUMAN_REQUEST_PATTERN, isDbWriteTool, type TranscriptEntry, type WriteVerifyContext } from "./write-verify.ts";

/** Write-gate rule label for a checked-execution hold. */
export const CHECKED_EXECUTION_RULE_LABEL = "checked_execution" as const;

export type CheckedExecutionClause = "obligation" | "effect" | "grounding";
export type CheckedExecutionCode =
  | "human_transfer_owed"
  | "confirmed_items_uncovered"
  | "identity_swap"
  | "cross_product_swap"
  | "unavailable_variant"
  | "status_inadmissible"
  | "ungrounded_argument";

export interface CheckedExecutionViolation {
  readonly clause: CheckedExecutionClause;
  readonly code: CheckedExecutionCode;
  /** Write tool the violation is attributed to (`null` for batch-level obligations). */
  readonly toolName: string | null;
  readonly argPath: string | null;
}

export interface CheckedExecutionResult {
  readonly writeCount: number;
  readonly violations: readonly CheckedExecutionViolation[];
  readonly reject: boolean;
}

export type FrontierObligation =
  | { readonly kind: "human_transfer" }
  | { readonly kind: "confirmed_items"; readonly orderId: string; readonly itemIds: readonly string[] };

export interface FrontierOrder {
  readonly status: string | null;
  /** item id -> product id (null when the read did not carry one). */
  readonly items: ReadonlyMap<string, string | null>;
}

export interface CommitmentFrontier {
  /** K_t: successful DB-write / transfer receipts (tool names only). */
  readonly realized: readonly { readonly toolName: string; readonly toolCallId: string | null }[];
  /** E_t: latest order facts by order id. */
  readonly orders: ReadonlyMap<string, FrontierOrder>;
  /** E_t: variant facts by item id. */
  readonly variants: ReadonlyMap<string, { readonly productId: string | null; readonly available: boolean | null }>;
  /** O_t: the deterministic subset (human request owed; confirmed item ids per order). */
  readonly obligations: readonly FrontierObligation[];
  /** The last non-empty assistant text (the confirmation the user saw). */
  readonly lastAssistantText: string;
}

const TRANSFER_TOOL = "transfer_to_human_agents";

function parseObj(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function argsObj(a: unknown): Record<string, unknown> {
  if (typeof a === "string") return parseObj(a) ?? {};
  return typeof a === "object" && a !== null && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
}

const idOf = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim()
  : typeof v === "number" && Number.isFinite(v) ? String(v) : null);
const idList = (v: unknown): string[] => (Array.isArray(v) ? v.map(idOf).filter((x): x is string => x !== null) : []);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const namesId = (text: string, id: string) => new RegExp(`(?<![A-Za-z0-9])${escapeRe(id)}(?![A-Za-z0-9])`).test(text);

/** Build the deterministic commitment frontier over a session prefix. Only successful results contribute. */
export function buildCommitmentFrontier(history: readonly StepEvent[]): CommitmentFrontier {
  const realized: { toolName: string; toolCallId: string | null }[] = [];
  const orders = new Map<string, FrontierOrder>();
  const variants = new Map<string, { productId: string | null; available: boolean | null }>();
  let humanOwed = false;
  let lastAssistantText = "";
  for (const ev of history) {
    if (ev.kind === "assistant") {
      if (ev.text.trim() !== "") lastAssistantText = ev.text;
      continue;
    }
    if (ev.kind === "user") {
      if (HUMAN_REQUEST_PATTERN.test(ev.text)) humanOwed = true;
      continue;
    }
    if (ev.isError === true || ev.toolName === null) continue;
    const name = ev.toolName;
    if (name === TRANSFER_TOOL || isDbWriteTool(name)) {
      realized.push({ toolName: name, toolCallId: ev.toolCallId ?? null });
      humanOwed = false;
    }
    const o = parseObj(ev.text.trim());
    if (o === null) continue;
    const oid = idOf(o.order_id);
    if (oid !== null && Array.isArray(o.items)) {
      const items = new Map<string, string | null>();
      for (const it of o.items as unknown[]) {
        const r = argsObj(it);
        const iid = idOf(r.item_id);
        if (iid !== null) items.set(iid, idOf(r.product_id));
      }
      orders.set(oid, { status: typeof o.status === "string" ? o.status : null, items });
    }
    if (o.variants !== null && typeof o.variants === "object") {
      const pid = idOf(o.product_id);
      for (const v of Object.values(o.variants as Record<string, unknown>)) {
        const r = argsObj(v);
        const iid = idOf(r.item_id);
        if (iid !== null) variants.set(iid, { productId: pid, available: typeof r.available === "boolean" ? r.available : null });
      }
    }
  }
  const obligations: FrontierObligation[] = [];
  if (humanOwed) obligations.push({ kind: "human_transfer" });
  for (const [orderId, order] of orders) {
    const named = [...order.items.keys()].filter((id) => namesId(lastAssistantText, id));
    if (named.length >= 2) obligations.push({ kind: "confirmed_items", orderId, itemIds: named });
  }
  return { realized, orders, variants, obligations, lastAssistantText };
}

/** StepEvents -> the write-verify transcript shape (for the reused grounding check). */
function contextOf(history: readonly StepEvent[]): WriteVerifyContext {
  const entries: TranscriptEntry[] = [];
  for (const ev of history) {
    if (ev.kind === "user") entries.push({ role: "user", text: ev.text });
    else if (ev.kind === "assistant") { if (ev.text !== "") entries.push({ role: "assistant", text: ev.text }); }
    else if (ev.toolName !== null) entries.push({ role: "toolResult", text: ev.text, toolName: ev.toolName, isError: ev.isError === true });
  }
  return { entries };
}

function statusAdmits(tool: string, status: string): boolean {
  if (tool === "exchange_delivered_order_items" || tool === "return_delivered_order_items") return status === "delivered";
  // fc0055 retail tools.py: cancel and modify-items require exactly "pending"; address/payment `"pending" in status`.
  if (tool === "cancel_pending_order" || tool === "modify_pending_order_items") return status === "pending";
  if (tool.startsWith("modify_pending_order_")) return status.includes("pending");
  return true;
}

interface CallBlock { readonly type?: unknown; readonly id?: unknown; readonly name?: unknown; readonly arguments?: unknown }

/** Check one proposed batch (Phi assistant content: `toolCall` blocks) against the frontier of `history`. */
export function checkExecution(batch: { readonly content?: unknown }, history: readonly StepEvent[]): CheckedExecutionResult {
  const writes = (Array.isArray(batch.content) ? batch.content as CallBlock[] : [])
    .filter((b) => b?.type === "toolCall" && typeof b.name === "string" && isDbWriteTool(b.name));
  if (writes.length === 0) return Object.freeze({ writeCount: 0, violations: Object.freeze([]), reject: false });
  const f = buildCommitmentFrontier(history);
  const out: CheckedExecutionViolation[] = [];
  const add = (clause: CheckedExecutionClause, code: CheckedExecutionCode, toolName: string | null, argPath: string | null) => {
    if (!out.some((v) => v.code === code && v.toolName === toolName && v.argPath === argPath)) out.push(Object.freeze({ clause, code, toolName, argPath }));
  };

  // (a) obligations
  if (f.obligations.some((o) => o.kind === "human_transfer")) add("obligation", "human_transfer_owed", null, null);
  const covered = new Map<string, Set<string>>();
  for (const w of writes) {
    const a = argsObj(w.arguments);
    const oid = idOf(a.order_id);
    if (oid === null || !Array.isArray(a.item_ids)) continue;
    const s = covered.get(oid) ?? new Set<string>();
    for (const id of idList(a.item_ids)) s.add(id);
    covered.set(oid, s);
  }
  for (const o of f.obligations) {
    if (o.kind !== "confirmed_items") continue;
    const s = covered.get(o.orderId);
    if (s !== undefined && o.itemIds.some((id) => !s.has(id))) add("obligation", "confirmed_items_uncovered", null, "item_ids");
  }

  // (b) effects
  for (const w of writes) {
    const tool = w.name as string;
    const a = argsObj(w.arguments);
    const oid = idOf(a.order_id);
    const order = oid === null ? undefined : f.orders.get(oid);
    if (order?.status != null && !statusAdmits(tool, order.status)) add("effect", "status_inadmissible", tool, "order_id");
    const olds = idList(a.item_ids);
    const fresh = idList(a.new_item_ids);
    if (fresh.length === 0) continue;
    if (fresh.some((id) => olds.includes(id))) add("effect", "identity_swap", tool, "new_item_ids");
    fresh.forEach((id, i) => {
      const v = f.variants.get(id);
      if (v?.available === false) add("effect", "unavailable_variant", tool, `new_item_ids[${i}]`);
      const old = olds[i];
      const oldPid = old === undefined ? null : order?.items.get(old) ?? null;
      if (v?.productId != null && oldPid !== null && v.productId !== oldPid) add("effect", "cross_product_swap", tool, `new_item_ids[${i}]`);
    });
  }

  // (c) grounding
  const grounding = checkArgGrounding({ content: writes }, contextOf(history), "near_variant_v2");
  for (const g of grounding.findings) add("grounding", "ungrounded_argument", g.toolName, g.argPath);

  return Object.freeze({ writeCount: writes.length, violations: Object.freeze(out), reject: out.length > 0 });
}

/** Distinct violation codes in first-seen order. */
export function checkedExecutionViolationCodes(r: CheckedExecutionResult): CheckedExecutionCode[] {
  return [...new Set(r.violations.map((v) => v.code))];
}
