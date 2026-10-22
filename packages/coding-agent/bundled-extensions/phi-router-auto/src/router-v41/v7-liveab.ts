/**
 * Router v7 live A/B (docs/spec/router-v7.md §v7.14.1; params.v7.switches.liveAB), pure part: the seeded three-arm draw
 * on a unit (weights router / control / random2), the random2 coin, assignment precedence (as the v6 live A/B:
 * PHI_ROUTER_LIVEAB=off > the resumed session's own entry > this process > a child's parent > the draw) and the cold-task
 * unit rule. The extension wires it (ROUTER-V7 block); rows: live-ab-types.ts (revision live-ab-v7/v1).
 */
import { liveAbDraw } from "./live-ab.ts";
import { LIVEAB_V7_ARMS, LIVEAB_V7_ROW_REVISION, v7ArmForDraw, v7Propensity, type LiveAbSource, type LiveAbV7Arm } from "./live-ab-types.ts";
import type { V7LiveAbParams } from "./v7-types.ts";

export { v7ArmForDraw, v7Propensity };

/** Phi session custom entry carrying the v7 assignment (resume / fork keep the arm; the v6 entry type is separate). */
export const V7_LIVEAB_ENTRY_TYPE = "phi-router-liveab-v7" as const;

export interface V7LiveAbAssignment {
  readonly arm: LiveAbV7Arm;
  readonly source: LiveAbSource;
  /** The key the draw was made on: the Phi session (or router session), or `<session>:t<n>` for a cold-task unit. */
  readonly unitKey: string;
  readonly unitKind: "phi_session" | "router_session" | "cold_task";
  /** Task number of a cold-task unit in its Phi session (null for a session unit). */
  readonly task: number | null;
  readonly phiSessionId: string | null;
  readonly sessionReason: string | null;
  readonly seed: string;
  readonly weights: V7LiveAbParams["weights"];
  /** The draw that decided the arm (env override: the draw it overrode); null when a parent's draw is unknown. */
  readonly draw: number | null;
  readonly propensity: number;
  /** The fixed action of a control / random2 unit; null in the router arm. */
  readonly armAction: string | null;
  /** The random2 coin (random2 arm only). */
  readonly random2Draw: number | null;
  readonly controlAction: string;
  readonly random2: readonly [string, string];
  readonly plannedUnits: number;
  readonly excludedFromAnalysis: boolean;
  readonly envOverride: "off" | "invalid" | null;
  readonly parent: { readonly phiSessionId: string | null; readonly arm: LiveAbV7Arm; readonly unitKey: string | null } | null;
}

/** random2's seeded coin on a unit: random2[0] iff its draw (sha256(seed/random2 NUL unitKey)) < 0.5. */
export function v7Random2Pick(p: V7LiveAbParams, unitKey: string): { readonly action: string; readonly draw: number } {
  const draw = liveAbDraw(`${p.seed}/random2`, unitKey);
  return { action: draw < 0.5 ? p.random2[0] : p.random2[1], draw };
}

const armActionOf = (p: V7LiveAbParams, arm: LiveAbV7Arm, unitKey: string): { armAction: string | null; random2Draw: number | null } => {
  if (arm === "router") return { armAction: null, random2Draw: null };
  if (arm === "control") return { armAction: p.control.action, random2Draw: null };
  const r = v7Random2Pick(p, unitKey);
  return { armAction: r.action, random2Draw: r.draw };
};

const sameExperiment = (a: Partial<V7LiveAbAssignment>, p: V7LiveAbParams): boolean =>
  a.seed === p.seed && a.controlAction === p.control.action && JSON.stringify(a.random2) === JSON.stringify(p.random2)
  && a.weights !== undefined && a.weights !== null && LIVEAB_V7_ARMS.every((k) => a.weights![k] === p.weights[k]);

export interface V7LiveAbResolveInput {
  readonly params: V7LiveAbParams;
  /** PHI_ROUTER_LIVEAB, PHI_ROUTER_LIVEAB_PARENT and PI_SUBAGENT_ID as read from the environment. */
  readonly env: { readonly liveab?: string | undefined; readonly parent?: string | undefined; readonly subagentId?: string | undefined };
  /** This process's first assignment (a later Phi session in the same process keeps it). */
  readonly processAssignment: V7LiveAbAssignment | null;
  /** Assignments persisted in this Phi session's entries (resume / fork), oldest first. */
  readonly persisted: readonly unknown[];
  readonly unitKey: string;
  readonly unitKind: "phi_session" | "router_session";
  readonly phiSessionId: string | null;
  readonly sessionReason: string | null;
}

/** A new unit's assignment on the seeded draw (the arm's action follows from the arm). */
export function v7DrawnAssignment(p: V7LiveAbParams, x: { unitKey: string; unitKind: V7LiveAbAssignment["unitKind"]; task: number | null; phiSessionId: string | null; sessionReason: string | null;
  envOverride?: V7LiveAbAssignment["envOverride"] }): V7LiveAbAssignment {
  const draw = liveAbDraw(p.seed, x.unitKey);
  const arm = v7ArmForDraw(draw, p.weights);
  return Object.freeze({ arm, source: "drawn" as const, unitKey: x.unitKey, unitKind: x.unitKind, task: x.task, phiSessionId: x.phiSessionId, sessionReason: x.sessionReason, seed: p.seed,
    weights: p.weights, draw, propensity: v7Propensity(arm, p.weights), ...armActionOf(p, arm, x.unitKey), controlAction: p.control.action, random2: p.random2,
    plannedUnits: p.plannedUnits ?? 0, excludedFromAnalysis: false, envOverride: x.envOverride ?? null, parent: null });
}

function persistedV7(entries: readonly unknown[], p: V7LiveAbParams): V7LiveAbAssignment | null {
  for (const e of [...entries].reverse()) {
    const x = e as Partial<V7LiveAbAssignment> | null;
    if (x === null || typeof x !== "object" || !(LIVEAB_V7_ARMS as readonly unknown[]).includes(x.arm) || !sameExperiment(x, p) || typeof x.unitKey !== "string") continue;
    if (x.source === "env_override") continue; // an override never decides another session's arm
    return x as V7LiveAbAssignment;
  }
  return null;
}

function parentV7(raw: string | undefined, p: V7LiveAbParams): { arm: LiveAbV7Arm; phiSessionId: string | null; unitKey: string | null; draw: number | null; armAction: string | null; random2Draw: number | null } | null {
  if (raw === undefined || raw === "") return null;
  try {
    const x = JSON.parse(raw) as Record<string, unknown>;
    if (x.revision !== LIVEAB_V7_ROW_REVISION || !(LIVEAB_V7_ARMS as readonly unknown[]).includes(x.arm) || x.seed !== p.seed) return null;
    const arm = x.arm as LiveAbV7Arm;
    const r2 = typeof x.random2Draw === "number" && x.random2Draw >= 0 && x.random2Draw < 1 ? x.random2Draw : null;
    if (arm === "random2" && r2 === null) return null;
    return { arm, phiSessionId: typeof x.phiSessionId === "string" ? x.phiSessionId : null, unitKey: typeof x.unitKey === "string" && x.unitKey !== "" ? x.unitKey : null,
      draw: typeof x.draw === "number" && x.draw >= 0 && x.draw < 1 ? x.draw : null,
      armAction: arm === "router" ? null : arm === "control" ? p.control.action : (r2! < 0.5 ? p.random2[0] : p.random2[1]), random2Draw: arm === "random2" ? r2 : null };
  } catch {
    return null;
  }
}

/** Precedence as the v6 live A/B (live-ab.ts resolveLiveAbAssignment), on the v7 arms. */
export function resolveV7LiveAbAssignment(i: V7LiveAbResolveInput): V7LiveAbAssignment {
  const p = i.params;
  const envValue = i.env.liveab?.trim();
  const envOverride: V7LiveAbAssignment["envOverride"] = envValue === undefined || envValue === "" ? null : envValue.toLowerCase() === "off" ? "off" : "invalid";
  const own = v7DrawnAssignment(p, { unitKey: i.unitKey, unitKind: i.unitKind, task: null, phiSessionId: i.phiSessionId, sessionReason: i.sessionReason, envOverride });
  if (envOverride === "off") {
    return Object.freeze({ ...own, arm: "router" as const, source: "env_override" as const, propensity: v7Propensity("router", p.weights), armAction: null, random2Draw: null, excludedFromAnalysis: true });
  }
  const keep = (src: LiveAbSource, x: V7LiveAbAssignment): V7LiveAbAssignment =>
    Object.freeze({ ...x, source: src, phiSessionId: i.phiSessionId, sessionReason: i.sessionReason, envOverride, plannedUnits: p.plannedUnits ?? 0, excludedFromAnalysis: false });
  const stored = persistedV7(i.persisted, p);
  if (stored !== null) return keep("session_entry", stored);
  const proc = i.processAssignment;
  if (proc !== null && sameExperiment(proc, p) && proc.source !== "env_override") return keep("process_sticky", proc);
  const parent = i.env.subagentId !== undefined && i.env.subagentId !== "" ? parentV7(i.env.parent, p) : null;
  if (parent !== null) {
    return Object.freeze({ ...own, arm: parent.arm, source: "parent_session" as const, draw: parent.draw, propensity: v7Propensity(parent.arm, p.weights), armAction: parent.armAction, random2Draw: parent.random2Draw,
      parent: { phiSessionId: parent.phiSessionId, arm: parent.arm, unitKey: parent.unitKey } });
  }
  return own;
}

/** The value a child Phi process reads from PHI_ROUTER_LIVEAB_PARENT (v7 revision: a v6 router ignores it). */
export function v7LiveAbParentEnvValue(a: V7LiveAbAssignment): string {
  return JSON.stringify({ revision: LIVEAB_V7_ROW_REVISION, arm: a.arm, phiSessionId: a.phiSessionId, unitKey: a.parent?.unitKey ?? a.unitKey, seed: a.seed, draw: a.draw, random2Draw: a.random2Draw });
}

export type V7UnitDecision = "none" | "session_unit" | "redraw" | "inherited_arm";
/**
 * §v7.14.1 unit: a cold-start task. The session's first task belongs to the session-start unit; a later new task is a new
 * unit only when its cache state is `cold` (warm or unknown → inherited_arm, so randomising never breaks a warm cache);
 * a child process (parent_session) and an override never redraw; under `phi_session` tasks never redraw.
 */
export function v7UnitDecision(i: { readonly unit: V7LiveAbParams["unit"]; readonly newTask: boolean; readonly cacheState: "warm" | "cold" | "unknown"; readonly firstTask: boolean; readonly source: LiveAbSource }): V7UnitDecision {
  if (!i.newTask) return "none";
  if (i.firstTask) return "session_unit";
  if (i.unit !== "cold_task" || i.source === "parent_session" || i.source === "env_override") return "inherited_arm";
  return i.cacheState === "cold" ? "redraw" : "inherited_arm";
}

export function v7LiveAbStatusLine(a: V7LiveAbAssignment): string {
  const how = a.source === "env_override" ? "PHI_ROUTER_LIVEAB=off, excluded from analysis" : a.source === "drawn" ? `drawn ${a.draw?.toFixed(4)}, seed ${a.seed}` : a.source.replace("_", " ");
  return `live A/B: ${a.arm} arm${a.armAction === null ? "" : ` (${a.armAction})`} — ${how}${a.arm === "router" ? "" : "; no routing in this unit (safety gate and serving fallback stay on)"}`;
}
