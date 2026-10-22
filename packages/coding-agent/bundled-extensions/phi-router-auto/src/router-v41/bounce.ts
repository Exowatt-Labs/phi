/**
 * OWNER: ladder+handoff builder (bounce challenger, Task 20). Text returned to the SAME model as the tool result of a
 * held batch when `stepLadder` returns `bounce`. Deterministic, bounded, and never echoes argument values (only the
 * tool name, the argument path, and the rule's own located alternative / next action).
 *
 * Call site (extension `escalateHeldBatch`): on `decision.kind === "bounce"` do NOT execute the held batch, do NOT
 * switch, and return `buildBounceRejection(verdict, heldCalls)` as the tool result for the located call (and an
 * equivalent "not executed" result for any other held call id, so every held tool call gets a result).
 */

import type { GateVerdict } from "./types.ts";

export const BOUNCE_MAX_CHARS = 600;
const FIELD_MAX = 200;

export interface BounceHeldCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments?: unknown;
}

function clean(s: string, max = FIELD_MAX): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export function buildBounceRejection(verdict: GateVerdict, heldCalls: readonly BounceHeldCall[]): string {
  if (verdict.kind !== "flag") throw new Error("buildBounceRejection: verdict must be a flag");
  const l = verdict.locatedReason;
  if (l === undefined) throw new Error("buildBounceRejection: verdict has no located reason");
  const call = heldCalls.find((c) => c.toolCallId === l.toolCallId);
  const tool = call === undefined ? "the proposed call" : `the ${clean(call.toolName, 80)} call`;
  const parts = [
    `This call was NOT executed: rule ${clean(l.checkId, 60)} rejected ${tool} at argument "${clean(l.argPath, 80)}".`,
  ];
  if (l.allowedAlternative !== undefined && l.allowedAlternative.trim() !== "") parts.push(`Allowed instead: ${clean(l.allowedAlternative)}.`);
  if (l.nextRequiredAction !== undefined && l.nextRequiredAction.trim() !== "") parts.push(`Next required action: ${clean(l.nextRequiredAction)}.`);
  parts.push("Revise and retry once; repeating the same call will be escalated.");
  const text = parts.join(" ");
  return text.length > BOUNCE_MAX_CHARS ? `${text.slice(0, BOUNCE_MAX_CHARS - 1)}…` : text;
}
