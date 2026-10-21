/**
 * §34.1 step classifier and phase labeller (docs/spec/post-switch-judgment.md).
 *
 * Pure and deterministic. Inputs are the transcript the live agent has seen
 * (user text, assistant text + tool calls, tool results) and a digest-bound
 * domain adapter. Events carry an allowlisted key set only; any other key
 * (task id, golden actions, scenario, grader/reward fields, ...) makes the
 * input invalid and every output `unknown`. Unknown never means "safe".
 */

import type { Digest } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";

export const STEP_PHASE_LABELLER_VERSION = "step-phase-v1" as const;

export type StepClass =
  | "read_call"
  | "write_call"
  | "transfer"
  | "decision_text"
  | "request_text"
  | "other_text"
  | "unknown";

export type PhaseValue = boolean | "unknown";

/** Fields that must never reach the labeller; declared `never` so literals carrying them do not typecheck. */
interface NoGraderFields {
  readonly taskId?: never;
  readonly task_id?: never;
  readonly goldenActions?: never;
  readonly golden_actions?: never;
  readonly scenario?: never;
  readonly reward?: never;
  readonly reward_info?: never;
  readonly grader?: never;
  readonly evaluation_criteria?: never;
}

export interface StepToolCall {
  readonly id?: string;
  readonly name: string;
  readonly arguments?: unknown;
}

export type StepEvent =
  | (NoGraderFields & { readonly kind: "user"; readonly text: string })
  | (NoGraderFields & { readonly kind: "assistant"; readonly text: string; readonly toolCalls: readonly StepToolCall[] })
  | (NoGraderFields & {
    readonly kind: "tool_result";
    readonly toolCallId?: string;
    /** Name of the issuing tool; `null` when it could not be resolved. */
    readonly toolName: string | null;
    /** `null` when the runtime did not report it. */
    readonly isError: boolean | null;
    readonly text: string;
  });

export interface VariantListingSpec {
  /** Read tool whose JSON result lists variants of one product. */
  readonly tool: string;
  /** Path to the variants container (object keyed by variant id, or array). */
  readonly variantsPath: readonly string[];
}

export interface DomainAdapterSpec {
  readonly id: string;
  readonly version: string;
  readonly readTools: readonly string[];
  readonly writeTools: readonly string[];
  readonly transferTools: readonly string[];
  /** Read tools whose successful result counts as an order-detail read (`post_first_order_read`). */
  readonly orderReadTools: readonly string[];
  readonly variantListing: readonly VariantListingSpec[];
  /** Argument field paths per state-changing tool (declared for downstream verifiers). */
  readonly argumentFieldPaths: Readonly<Record<string, readonly string[]>>;
}

export interface DomainAdapter extends DomainAdapterSpec {
  readonly digest: Digest;
}

export function makeDomainAdapter(spec: DomainAdapterSpec): DomainAdapter {
  return Object.freeze({ ...spec, digest: digestOf(spec) });
}

export interface StepPhases {
  /** A successful order-detail read result has been seen. */
  readonly post_first_order_read: PhaseValue;
  /** The current step is `decision_text` whose preceding read results list >= 2 variants of one product. */
  readonly option_presentation: PhaseValue;
  /** Some step so far (inclusive) satisfied `option_presentation`. */
  readonly post_option_presentation: PhaseValue;
  /** A state-changing tool has returned a non-error result. */
  readonly post_first_write: PhaseValue;
  /** Assistant text asked the user to confirm/proceed and no write call has been issued since. */
  readonly pending_write_intent: PhaseValue;
}

export interface StepLabel {
  readonly stepClass: StepClass;
  readonly phases: StepPhases;
  readonly labellerVersion: typeof STEP_PHASE_LABELLER_VERSION;
  readonly adapterDigest: Digest;
}

const ALLOWED_KEYS: Readonly<Record<StepEvent["kind"], ReadonlySet<string>>> = {
  user: new Set(["kind", "text"]),
  assistant: new Set(["kind", "text", "toolCalls"]),
  tool_result: new Set(["kind", "toolCallId", "toolName", "isError", "text"]),
};
const ALLOWED_CALL_KEYS: ReadonlySet<string> = new Set(["id", "name", "arguments"]);

/** Structural guard: allowlisted keys only, well-typed fields. */
export function isAdmissibleHistory(history: readonly StepEvent[]): boolean {
  for (const event of history as readonly unknown[]) {
    if (typeof event !== "object" || event === null) return false;
    const e = event as Record<string, unknown>;
    const allowed = ALLOWED_KEYS[e.kind as StepEvent["kind"]];
    if (allowed === undefined) return false;
    for (const key of Object.keys(e)) if (!allowed.has(key)) return false;
    if (typeof e.text !== "string") return false;
    if (e.kind === "assistant") {
      if (!Array.isArray(e.toolCalls)) return false;
      for (const call of e.toolCalls as unknown[]) {
        if (typeof call !== "object" || call === null) return false;
        for (const key of Object.keys(call)) if (!ALLOWED_CALL_KEYS.has(key)) return false;
        if (typeof (call as { name?: unknown }).name !== "string") return false;
      }
    }
  }
  return true;
}

type ToolRole = "read" | "write" | "transfer" | "unknown";

function toolRole(name: string | null, adapter: DomainAdapter): ToolRole {
  if (name === null) return "unknown";
  if (adapter.writeTools.includes(name)) return "write";
  if (adapter.transferTools.includes(name)) return "transfer";
  if (adapter.readTools.includes(name)) return "read";
  return "unknown";
}

const PLEASANTRY = /anything else|how (can|may) i (help|assist)|help you with today/i;
const PLEASE_REQUEST = /\bplease (provide|confirm|share|let me know|specify|choose|select|tell)\b/i;
const CONFIRM_WORD = /\b(confirm|proceed|go ahead)\b/i;
const YES_NO = /\byes\s*\/\s*no\b/i;

function sentences(text: string): string[] {
  return text.split(/\n+|(?<=[.?!])\s+/).map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Heuristic (request-v1): the text asks the user for information or a choice; closing pleasantries excluded. */
export function textAsksUser(text: string): boolean {
  return sentences(text).some((s) => (s.includes("?") && !PLEASANTRY.test(s)) || PLEASE_REQUEST.test(s));
}

/** Heuristic (confirm-v1): the text asks the user to confirm or approve proceeding. */
export function textAsksConfirmation(text: string): boolean {
  return sentences(text).some((s) => YES_NO.test(s) || (CONFIRM_WORD.test(s) && (s.includes("?") || /\bplease confirm\b/i.test(s))));
}

function classifyAt(history: readonly StepEvent[], adapter: DomainAdapter): StepClass {
  const step = history.at(-1);
  if (step === undefined || step.kind !== "assistant") return "unknown";
  if (step.toolCalls.length > 0) {
    const roles = step.toolCalls.map((c) => toolRole(c.name, adapter));
    if (roles.includes("unknown")) return "unknown";
    if (roles.includes("write")) return "write_call";
    if (roles.includes("transfer")) return "transfer";
    return "read_call";
  }
  if (step.text.trim().length === 0) return "unknown";
  const prev = history.at(-2);
  if (prev?.kind === "tool_result") {
    const role = toolRole(prev.toolName, adapter);
    if (role === "unknown") return "unknown";
    if (role === "read") return "decision_text";
  }
  return textAsksUser(step.text) ? "request_text" : "other_text";
}

/** §34.1 class of the last event (the step) given everything before it. */
export function classifyStep(history: readonly StepEvent[], adapter: DomainAdapter): StepClass {
  if (!isAdmissibleHistory(history)) return "unknown";
  return classifyAt(history, adapter);
}

function getPath(value: unknown, path: readonly string[]): unknown {
  let cur = value;
  for (const key of path) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Variant count of a listing result; `null` when unparseable. */
function variantCount(text: string, spec: VariantListingSpec): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const variants = getPath(parsed, spec.variantsPath);
  if (Array.isArray(variants)) return variants.length;
  if (typeof variants === "object" && variants !== null) return Object.keys(variants).length;
  return null;
}

function optionPresentationAt(history: readonly StepEvent[], adapter: DomainAdapter): PhaseValue {
  const cls = classifyAt(history, adapter);
  if (cls === "unknown") return "unknown";
  if (cls !== "decision_text") return false;
  let sawUnparseable = false;
  // Results issued since the previous assistant step (one possibly parallel batch).
  for (let i = history.length - 2; i >= 0; i -= 1) {
    const e = history[i]!;
    if (e.kind !== "tool_result") break;
    const spec = adapter.variantListing.find((v) => v.tool === e.toolName);
    if (spec === undefined) continue;
    if (e.isError === null) {
      sawUnparseable = true;
      continue;
    }
    if (e.isError) continue;
    const n = variantCount(e.text, spec);
    if (n === null) sawUnparseable = true;
    else if (n >= 2) return true;
  }
  return sawUnparseable ? "unknown" : false;
}

/** True once a matching non-error result is seen; `unknown` if not seen and any result/call is unresolved. */
function seenResult(history: readonly StepEvent[], adapter: DomainAdapter, tools: readonly string[]): PhaseValue {
  let unresolved = false;
  for (const e of history) {
    if (e.kind === "tool_result") {
      if (toolRole(e.toolName, adapter) === "unknown" || e.isError === null) {
        unresolved = true;
        continue;
      }
      if (e.toolName !== null && tools.includes(e.toolName) && !e.isError) return true;
    } else if (e.kind === "assistant" && e.toolCalls.some((c) => toolRole(c.name, adapter) === "unknown")) {
      unresolved = true;
    }
  }
  return unresolved ? "unknown" : false;
}

function pendingWriteIntent(history: readonly StepEvent[], adapter: DomainAdapter): PhaseValue {
  let state: PhaseValue = false;
  for (let i = 0; i < history.length; i += 1) {
    const e = history[i]!;
    if (e.kind !== "assistant") continue;
    if (e.toolCalls.length > 0) {
      const cls = classifyAt(history.slice(0, i + 1), adapter);
      if (cls === "write_call") state = false;
      else if (cls === "unknown") state = "unknown";
      continue;
    }
    if (textAsksConfirmation(e.text)) state = true;
  }
  return state;
}

function postOptionPresentation(history: readonly StepEvent[], adapter: DomainAdapter): PhaseValue {
  let unknown = false;
  for (let i = 0; i < history.length; i += 1) {
    if (history[i]!.kind !== "assistant") continue;
    const v = optionPresentationAt(history.slice(0, i + 1), adapter);
    if (v === true) return true;
    if (v === "unknown") unknown = true;
  }
  return unknown ? "unknown" : false;
}

const ALL_UNKNOWN: StepPhases = Object.freeze({
  post_first_order_read: "unknown",
  option_presentation: "unknown",
  post_option_presentation: "unknown",
  post_first_write: "unknown",
  pending_write_intent: "unknown",
});

/** §34.1 phase predicates over the history (the current step is its last event). */
export function phasesOf(history: readonly StepEvent[], adapter: DomainAdapter): StepPhases {
  if (!isAdmissibleHistory(history)) return ALL_UNKNOWN;
  return {
    post_first_order_read: seenResult(history, adapter, adapter.orderReadTools),
    option_presentation: optionPresentationAt(history, adapter),
    post_option_presentation: postOptionPresentation(history, adapter),
    post_first_write: seenResult(history, adapter, adapter.writeTools),
    pending_write_intent: pendingWriteIntent(history, adapter),
  };
}

export function labelStep(history: readonly StepEvent[], adapter: DomainAdapter): StepLabel {
  return {
    stepClass: classifyStep(history, adapter),
    phases: phasesOf(history, adapter),
    labellerVersion: STEP_PHASE_LABELLER_VERSION,
    adapterDigest: adapter.digest,
  };
}
