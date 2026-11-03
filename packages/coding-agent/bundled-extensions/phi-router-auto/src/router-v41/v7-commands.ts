/**
 * Router v7 user controls (docs/spec/router-v7.md §v7.7, §v7.8.3 form 1; slice S4), pure part: the `/router` verbs a v7
 * arm serves and the sub-agent half of `/router pin` (every brief of a `subagent` run call takes the pinned model; nothing
 * else in the call changes). The extension applies the main-thread half and logs both.
 */
import type { ExactAction } from "../contracts/core.ts";
import { formatActionSpec, parseActionSpec } from "../catalogue/selectable.ts";
import { parseFeedbackCommand } from "./live-ab.ts";
import { parseSubagentCall, phiModelArg, type SubagentMode } from "./subagent-routing.ts";
import { baseLine, scanUserMessages, type AliasTable, type UserMessageText } from "./user-pin.ts";

export const V7_ROUTER_USAGE = "/router [status] | use <provider>/<model>@<effort> (main thread) | pin <provider>/<model>@<effort> (main thread and sub-agents) | unpin | good [note] | bad [note] | outcome merged|abandoned|failed";

export type V7RouterCommand =
  | { readonly kind: "status" }
  /** `use`: pins the main thread across tasks; `pin`: the main thread and every sub-agent brief (§v7.7). */
  | { readonly kind: "pin"; readonly scope: "session" | "session_and_subagents"; readonly action: ExactAction }
  | { readonly kind: "unpin" }
  | { readonly kind: "feedback"; readonly feedback: { readonly kind: "good" | "bad" | "outcome"; readonly outcome: "merged" | "abandoned" | "failed" | null; readonly note: string | null } }
  | { readonly kind: "unwired"; readonly verb: string }
  | { readonly kind: "error"; readonly message: string };

/** Verbs of v6's `/router` that a v7 arm does not serve (yet): off, on, cap, value. */
const UNWIRED = new Set(["off", "on", "cap", "value"]);

export function parseV7RouterCommand(args: string): V7RouterCommand {
  const [verb = "status", ...rest] = args.trim().split(/\s+/).filter((x) => x !== "");
  switch (verb) {
    case "status": return { kind: "status" };
    case "use": case "pin": {
      if (rest.length !== 1) return { kind: "error", message: `usage: ${V7_ROUTER_USAGE}` };
      try { return { kind: "pin", scope: verb === "pin" ? "session_and_subagents" : "session", action: parseActionSpec(rest[0]!) }; } catch (error) { return { kind: "error", message: `${verb}: ${(error as Error).message}` }; }
    }
    case "unpin": return { kind: "unpin" };
    case "good": case "bad": case "outcome": {
      const f = parseFeedbackCommand(args);
      return f.kind === "feedback" ? f : { kind: "error", message: f.message };
    }
    default: return UNWIRED.has(verb) ? { kind: "unwired", verb } : { kind: "error", message: `unknown subcommand ${verb}; ${V7_ROUTER_USAGE}` };
  }
}

export interface PinnedBrief { readonly index: number; readonly requested: string | null; readonly applied: string }
export interface SubagentPinPlan { readonly mode: SubagentMode; readonly briefs: readonly PinnedBrief[]; readonly modelArg: string; readonly pin: string }
/**
 * `/router pin` on a `subagent` tool_call input, planned without touching it: every brief's `model` would become the pin's
 * Phi `--model` argument (`provider/model:effort`). Null when the call is not a run (management action or invalid input).
 * The caller logs the plan first and only then applies it (applySubagentPin), so a rewrite is never unlogged.
 */
export function planSubagentPin(input: unknown, pin: ExactAction): SubagentPinPlan | null {
  const call = parseSubagentCall(input);
  if (call.kind !== "run") return null;
  const arg = phiModelArg(pin);
  const briefs = call.briefs.filter((b) => briefTarget(input as Record<string, unknown>, call.mode, b.index) !== null).map((b) => ({ index: b.index, requested: b.model, applied: arg }));
  return { mode: call.mode, briefs, modelArg: arg, pin: formatActionSpec(pin) };
}
/** Apply a logged pin plan: only the planned briefs' `model` fields change (tasks[], chain[], concurrency, background, names and agents untouched). */
export function applySubagentPin(input: unknown, plan: SubagentPinPlan): void {
  for (const b of plan.briefs) {
    const t = briefTarget(input as Record<string, unknown>, plan.mode, b.index);
    if (t !== null) t.model = plan.modelArg;
  }
}
function briefTarget(o: Record<string, unknown>, mode: SubagentMode, i: number): Record<string, unknown> | null {
  if (mode === "single") return o;
  const arr = o[mode === "parallel" ? "tasks" : "chain"];
  return Array.isArray(arr) && arr[i] !== null && typeof arr[i] === "object" ? (arr[i] as Record<string, unknown>) : null;
}

/**
 * §v7.8.3 negative pin (S4 review fix 5): a `/router pin` names a model line the user excluded in this session ("never use
 * opus", the latest statement per line), or one that a negated ambiguous mention may cover → refused, with the line. The
 * user-pin/v1 detector over every user message; an untokenisable message counts as unknown and refuses too (uncertainty
 * never produces an override).
 */
export function pinExclusion(pin: ExactAction, messages: readonly UserMessageText[], table: AliasTable): { readonly refused: false } | { readonly refused: true; readonly line: string; readonly why: string } {
  const scan = scanUserMessages(messages, table);
  const line = `${pin.providerId}/${pin.modelId}`;
  const base = baseLine(table, line);
  const ex = [...scan.excluded].find((l) => baseLine(table, l) === base);
  if (ex !== undefined) return { refused: true, line: ex, why: "user_excluded" };
  const amb = scan.ambiguous.find((a) => (a.negated || a.cause === "unresolved_negation") && a.lines.some((l) => baseLine(table, l) === base));
  if (amb !== undefined) return { refused: true, line, why: "user_excluded_ambiguous" };
  if (scan.unknown.length > 0) return { refused: true, line, why: "pin_unknown (a user message could not be read)" };
  return { refused: false };
}
