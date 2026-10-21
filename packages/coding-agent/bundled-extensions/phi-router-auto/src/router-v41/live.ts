/**
 * OWNER: default-table+params+arms builder (integration). Pure helpers the Phi extension
 * (extensions/experimental-continuation-gate.ts) uses to feed the v4.1 gate from the live session branch:
 * the held batch and decision-log row headers/action triples (the Jev state comes from the gate's
 * `live` input via tagTau2LiveTrajectory).
 * No I/O; served identity is never filled from proposed/applied (SPEC §3, §21).
 */

import { known, unknown, type Digest, type Evidence, type ExactAction } from "../contracts/core.ts";
import type { HeldCall } from "./gate.ts";
import { DECISION_LOG_SCHEMA, type ActionTriple, type DecisionLogHeader } from "./types.ts";

interface BlockLike { readonly type?: unknown; readonly id?: unknown; readonly name?: unknown; readonly arguments?: unknown; readonly text?: unknown }

/** Every toolCall block of the issuing assistant message, in order (the whole batch; the gate holds all or none). */
export function heldBatchFromMessage(message: { readonly content?: unknown }): HeldCall[] {
  const blocks = Array.isArray(message.content) ? (message.content as BlockLike[]) : [];
  return blocks.filter((b) => b?.type === "toolCall" && typeof b.id === "string" && typeof b.name === "string")
    .map((b) => ({ toolCallId: b.id as string, toolName: b.name as string, arguments: b.arguments ?? {} }));
}

export interface V41LogContext {
  readonly armId: string;
  readonly paramsDigest: Digest;
  readonly cellId: Evidence<string>;
  readonly requestKey: string;
}

export function v41Header(ctx: V41LogContext, recordId: string, at: Date, stepIndex: number): Omit<DecisionLogHeader, never> {
  return { schema: DECISION_LOG_SCHEMA, recordId, at: at.toISOString(), armId: ctx.armId, paramsDigest: ctx.paramsDigest, cellId: ctx.cellId, requestKey: ctx.requestKey, stepIndex };
}

/** Proposed/applied from the router's own decision and Phi readback; served is never observed at hook time. */
export function v41Actions(proposed: ExactAction | null, appliedReadback: ExactAction | undefined, proposedSource: string): ActionTriple {
  return {
    proposed: proposed === null ? unknown("no proposal") : known(proposed, proposedSource),
    applied: appliedReadback === undefined ? unknown("current exact action unknown at readback") : known(appliedReadback, "phi:ctx.model/ctx.thinkingLevel readback"),
    served: {
      providerId: unknown("served identity not observable at the hook"),
      modelId: unknown("served identity not observable at the hook"),
      effort: unknown("effective effort not returned at the hook"),
    },
  };
}
