/**
 * Router v6 §v6.10.5: route Phi built-in `subagent` delegations. Each delegated task brief is its own routing unit:
 * deterministic wide-type recognition on the brief → visible traits → tiered start (wide-start.ts), the same pipeline as
 * a main-session new request. The extension applies the result by mutating the parent's `subagent` tool_call input
 * (`event.input` is mutable in Phi 0.83.0-exo.65; the child is spawned with `--model <provider/model:effort>`).
 * Verified on real Phi: docs/research/2026-10-09-subagent-routing.md. Pure: no Phi, no I/O.
 */

import type { ExactAction } from "../contracts/core.ts";
import { unknown } from "../contracts/core.ts";
import { formatActionSpec } from "../catalogue/selectable.ts";
import { detectTraits, recognizeWideSignals, type TraitMap } from "./wide-recognition.ts";
import { resolveWideStart, type WideStart } from "./wide-start.ts";
import type { ServingHealth } from "./wide-tiers.ts";
import type { WideTypesBundle, WideTypesParams } from "./wide-types.ts";

export const SUBAGENT_TOOL = "subagent" as const;

export type SubagentMode = "single" | "parallel" | "chain";

/** One delegated task as the parent model wrote it (Phi TaskItem / single-mode fields). */
export interface SubagentBrief {
  /** Index in `tasks`/`chain`; 0 in single mode. */
  readonly index: number;
  readonly task: string;
  readonly name: string | null;
  readonly agent: string | null;
  /** `model` the parent model (or a prior handler) already set, verbatim. */
  readonly model: string | null;
}

export type SubagentCall =
  | { readonly kind: "run"; readonly mode: SubagentMode; readonly briefs: readonly SubagentBrief[] }
  | { readonly kind: "manage"; readonly action: string }
  | { readonly kind: "invalid"; readonly reason: string };

/** Classify a `subagent` tool_call input. Mirrors Phi's precedence: tasks → parallel, chain → chain, task → single. */
export function parseSubagentCall(input: unknown): SubagentCall {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return { kind: "invalid", reason: "input is not an object" };
  const o = input as Record<string, unknown>;
  const action = o.action ?? "run";
  if (action !== "run") return { kind: "manage", action: String(action) };
  const brief = (x: unknown, index: number): SubagentBrief | null => {
    if (x === null || typeof x !== "object") return null;
    const r = x as Record<string, unknown>;
    if (typeof r.task !== "string") return null;
    const s = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : null);
    return Object.freeze({ index, task: r.task, name: s(r.name), agent: s(r.agent), model: s(r.model) });
  };
  const list = (xs: unknown, mode: SubagentMode): SubagentCall => {
    if (!Array.isArray(xs) || xs.length === 0) return { kind: "invalid", reason: `${mode}: empty or non-array` };
    const briefs = xs.map(brief);
    if (briefs.some((b) => b === null)) return { kind: "invalid", reason: `${mode}: a task item has no string task` };
    return { kind: "run", mode, briefs: Object.freeze(briefs as SubagentBrief[]) };
  };
  if (Array.isArray(o.tasks) && o.tasks.length > 0) return list(o.tasks, "parallel");
  if (Array.isArray(o.chain) && o.chain.length > 0) return list(o.chain, "chain");
  const single = brief(o, 0);
  return single === null ? { kind: "invalid", reason: "single: no string task" } : { kind: "run", mode: "single", briefs: [single] };
}

/**
 * How a brief that already names a model or agent is treated.
 * - `explicit model` (parent LLM wrote `model`): `respect` keeps it (logged as a pin-like hold); `override` routes.
 * - `named agent`: its definition may carry a `model` that Phi applies when `item.model` is absent. The hook passes
 *   `agentModel(name)`: a string = the definition pins a model (kept); null = no model (routed); undefined = unknown (kept,
 *   logged `unknown`, fail closed to Phi's behaviour).
 */
export interface SubagentRoutingPolicy {
  readonly explicitModel: "respect" | "override";
}
export const DEFAULT_SUBAGENT_POLICY: SubagentRoutingPolicy = Object.freeze({ explicitModel: "respect" });

export interface SubagentRouteInput {
  readonly bundle: WideTypesBundle;
  readonly params: WideTypesParams;
  readonly policy?: SubagentRoutingPolicy;
  readonly agentModel?: (name: string) => string | null | undefined;
  readonly health?: ServingHealth;
}

export type SubagentHold = "explicit_model" | "agent_model" | "agent_model_unknown";

export interface SubagentRouteDecision {
  readonly index: number;
  readonly name: string | null;
  /** Router proposal for this brief (always computed, also when held). */
  readonly proposed: ExactAction;
  readonly proposedSpec: string;
  /** Phi `--model` argument for the proposal: `provider/model:effort` (Phi thinking levels = our effort levels). */
  readonly modelArg: string;
  /** Null = the proposal is applied to the tool input; otherwise why the input is left as Phi would run it. */
  readonly hold: SubagentHold | null;
  /** What the child is requested to run, as far as the parent knows before spawn. */
  readonly requested: string;
  readonly start: WideStart;
  readonly traits: TraitMap;
  readonly recognitionEvidence: string;
}

export const phiModelArg = (a: ExactAction): string => `${a.providerId}/${a.modelId}:${a.effort}`;

/**
 * Start decision for one delegated brief. The child runs with `--no-session`, so its first request is the brief alone:
 * context tokens are 0 before it (the child system prompt is not counted; the window filter margin covers it), no
 * images (the subagent tool carries none), no repo signal (the parent's last command is not the child's).
 */
export function routeSubagentBrief(brief: SubagentBrief, input: SubagentRouteInput): SubagentRouteDecision {
  const { bundle, params } = input;
  const policy = input.policy ?? DEFAULT_SUBAGENT_POLICY;
  const sig = recognizeWideSignals(bundle, { firstUserTurn: brief.task });
  const traits = detectTraits(bundle, { text: brief.task, imageCount: 0, contextTokens: 0, type: sig.type });
  const start = resolveWideStart({
    type: sig.type, domain: sig.domain, givenLabel: unknown("subagent brief: no benchmark label"), traits,
    estimatedTokens: Math.ceil(brief.task.length / 3.5), ...(input.health === undefined ? {} : { health: input.health }),
    measured: bundle.preferences,
  }, bundle, params);
  const proposed = start.resolution.action;
  let hold: SubagentHold | null = null;
  let requested = phiModelArg(proposed);
  if (brief.model !== null && policy.explicitModel === "respect") { hold = "explicit_model"; requested = brief.model; }
  else if (brief.model === null && brief.agent !== null) {
    const am = input.agentModel?.(brief.agent);
    if (am === undefined) { hold = "agent_model_unknown"; requested = "unknown"; }
    else if (am !== null) { hold = "agent_model"; requested = am; }
  }
  return Object.freeze({
    index: brief.index, name: brief.name, proposed, proposedSpec: formatActionSpec(proposed), modelArg: phiModelArg(proposed),
    hold, requested, start, traits, recognitionEvidence: sig.evidence,
  });
}

export interface SubagentRoutingResult {
  readonly call: SubagentCall;
  readonly decisions: readonly SubagentRouteDecision[];
}

export function routeSubagentCall(toolInput: unknown, input: SubagentRouteInput): SubagentRoutingResult {
  const call = parseSubagentCall(toolInput);
  if (call.kind !== "run") return { call, decisions: [] };
  return { call, decisions: Object.freeze(call.briefs.map((b) => routeSubagentBrief(b, input))) };
}

/**
 * Write the applied decisions into the (mutable) Phi tool_call input. Only `model` fields of unheld briefs change;
 * returns the number of briefs whose model was set. Call only in applied/automatic mode; shadow logs `decisions` only.
 */
export function applySubagentRouting(toolInput: Record<string, unknown>, result: SubagentRoutingResult): number {
  if (result.call.kind !== "run") return 0;
  const target = (i: number): Record<string, unknown> | null => {
    if (result.call.kind !== "run") return null;
    if (result.call.mode === "single") return toolInput;
    const arr = toolInput[result.call.mode === "parallel" ? "tasks" : "chain"];
    return Array.isArray(arr) && arr[i] !== null && typeof arr[i] === "object" ? (arr[i] as Record<string, unknown>) : null;
  };
  let n = 0;
  for (const d of result.decisions) {
    if (d.hold !== null) continue;
    const t = target(d.index);
    if (t === null) continue;
    t.model = d.modelArg;
    n++;
  }
  return n;
}
