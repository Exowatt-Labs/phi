/**
 * Process-global cause marker for native control mutations made by a router-owned
 * component other than the routing cascade (today: the continuity gate).
 *
 * Phi emits `model_select` (awaited) and `thinking_level_select` (non-awaited, but
 * started synchronously) inside the async context of `pi.setModel` /
 * `pi.setThinkingLevel` (docs/research/2026-10-05-phi-hook-verification.md items 2, 55).
 * A writer wraps its setter call in `runAsControlMutation(cause, fn)`; an observer
 * reads `currentControlMutationCause()` synchronously at handler entry. Separate
 * extension module graphs share one store through `Symbol.for` on `globalThis`.
 *
 * Contract: docs/spec/continuity-and-caching.md §17.2. A missing, malformed or
 * mismatching marker is an operator change (fail closed, §12).
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { EFFORT_LEVELS, type ExactAction } from "../contracts/core.ts";

export const CONTROL_MUTATION_CAUSE_SCHEMA = "phi-router-control-mutation-cause/v1";
export const CONTROL_MUTATION_CAUSE_KEY: unique symbol = Symbol.for("phi-router.control-mutation-cause.v1") as never;

export interface ControlMutationCause {
  readonly schema: typeof CONTROL_MUTATION_CAUSE_SCHEMA;
  readonly owner: "continuity_gate";
  /** Writer's policy id, e.g. `continuity-boundary-gate-v1`. */
  readonly policyId: string;
  /** Writer's decision/boundary row id, or null when it has none. */
  readonly decisionId: string | null;
  /** The exact action the writer is applying; events must match it. */
  readonly target: ExactAction;
}

type Store = AsyncLocalStorage<unknown>;
const globals = globalThis as typeof globalThis & { [CONTROL_MUTATION_CAUSE_KEY]?: Store };

function store(): Store {
  globals[CONTROL_MUTATION_CAUSE_KEY] ??= new AsyncLocalStorage<unknown>();
  return globals[CONTROL_MUTATION_CAUSE_KEY];
}

/** Run a native control setter attributed to `cause`. */
export function runAsControlMutation<T>(cause: ControlMutationCause, fn: () => T): T {
  if (parseControlMutationCause(cause) === null) throw new Error("invalid control mutation cause");
  return store().run(Object.freeze({ ...cause, target: Object.freeze({ ...cause.target }) }), fn);
}

/** The validated cause of the mutation in the current async context, or null. Read synchronously at handler entry. */
export function currentControlMutationCause(): ControlMutationCause | null {
  return parseControlMutationCause(store().getStore());
}

const EFFORTS: ReadonlySet<string> = new Set(EFFORT_LEVELS);

export function parseControlMutationCause(value: unknown): ControlMutationCause | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const t = v.target as Record<string, unknown> | null | undefined;
  if (v.schema !== CONTROL_MUTATION_CAUSE_SCHEMA || v.owner !== "continuity_gate") return null;
  if (typeof v.policyId !== "string" || v.policyId === "") return null;
  if (v.decisionId !== null && typeof v.decisionId !== "string") return null;
  if (typeof t !== "object" || t === null || typeof t.providerId !== "string" || typeof t.modelId !== "string"
    || typeof t.effort !== "string" || !EFFORTS.has(t.effort)) return null;
  return value as ControlMutationCause;
}

/** Whether a native control event is exactly the cause's own mutation (model or effort half). */
export function controlEventMatchesCause(
  kind: "model_select" | "thinking_level_select", event: unknown, cause: ControlMutationCause,
): boolean {
  const e = event as { model?: { provider?: unknown; id?: unknown }; level?: unknown; thinkingLevel?: unknown } | undefined;
  if (kind === "model_select") return e?.model?.provider === cause.target.providerId && e.model.id === cause.target.modelId;
  return (e?.level ?? e?.thinkingLevel) === cause.target.effort;
}
