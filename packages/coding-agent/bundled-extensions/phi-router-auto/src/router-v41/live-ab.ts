/**
 * OWNER: live A/B + user feedback + inherited-default guard (router v6; docs/spec/router-v6.md "Live A/B and the
 * inherited-default guard"). Pure helpers the extension wires: params parsing (fail closed), the seeded per-session draw,
 * assignment precedence, `/router good|bad|outcome` parsing, outcome signals from bash commands, start-origin
 * classification and the guard decision. Row shapes: live-ab-types.ts.
 */
import { createHash } from "node:crypto";

import { parseActionSpec } from "../catalogue/selectable.ts";
import {
  GUARD_MODES, INHERITED_GUARD_REVISION, LIVEAB_ARMS, LIVEAB_REVISION, LIVEAB_UNITS, USER_FEEDBACK_MAX_NOTE, USER_OUTCOMES, armForDraw,
  type InheritedDefaultGuardParams, type LiveAbArm, type LiveAbParams, type LiveAbSource, type OutcomeSignal, type StartOrigin, type UserFeedbackKind, type UserOutcome,
} from "./live-ab-types.ts";

export class LiveAbParamsError extends Error {}
const fail = (w: string, why: string): never => { throw new LiveAbParamsError(`${w}: ${why}`); };
function strict(v: unknown, w: string, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(w, "must be an object");
  const o = v as Record<string, unknown>;
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(w, `missing ${k}`);
  for (const k of Object.keys(o)) if (!keys.includes(k) && !optional.includes(k)) fail(w, `unknown key ${JSON.stringify(k)}`);
  return o;
}

export function parseLiveAbParams(raw: unknown, where = "params.v6.liveAB"): LiveAbParams {
  const o = strict(raw, where, ["revision", "pRouter", "controlAction", "seed"], ["unit", "coldAfterMs"]);
  if (o.revision !== LIVEAB_REVISION) fail(`${where}.revision`, `must be ${LIVEAB_REVISION}`);
  if (typeof o.pRouter !== "number" || !Number.isFinite(o.pRouter) || o.pRouter < 0 || o.pRouter > 1) fail(`${where}.pRouter`, "must be a number in [0, 1]");
  if (typeof o.controlAction !== "string") fail(`${where}.controlAction`, "must be provider/model@effort");
  try { parseActionSpec(o.controlAction as string); } catch (error) { fail(`${where}.controlAction`, (error as Error).message); }
  if (typeof o.seed !== "string" || o.seed === "" || o.seed.length > 200) fail(`${where}.seed`, "must be a non-empty string of at most 200 chars");
  if (o.unit !== undefined && !(LIVEAB_UNITS as readonly unknown[]).includes(o.unit)) fail(`${where}.unit`, `must be one of ${LIVEAB_UNITS.join(", ")} (absent = session)`);
  const cold = o.unit === "task_cold";
  if (cold && o.coldAfterMs === undefined) fail(`${where}.coldAfterMs`, "required with unit task_cold (idle time after which the prompt cache is taken as cold)");
  if (!cold && o.coldAfterMs !== undefined) fail(`${where}.coldAfterMs`, "only with unit task_cold");
  if (cold && (!Number.isInteger(o.coldAfterMs) || (o.coldAfterMs as number) < 60_000 || (o.coldAfterMs as number) > 86_400_000)) fail(`${where}.coldAfterMs`, "must be an integer in [60000, 86400000] ms");
  return Object.freeze({ revision: LIVEAB_REVISION, pRouter: o.pRouter as number, controlAction: o.controlAction as string, seed: o.seed as string,
    ...(o.unit === undefined ? {} : { unit: o.unit as NonNullable<LiveAbParams["unit"]> }), ...(cold ? { coldAfterMs: o.coldAfterMs as number } : {}) });
}

export function parseInheritedDefaultGuardParams(raw: unknown, where = "params.v6.inheritedDefaultGuard"): InheritedDefaultGuardParams {
  const o = strict(raw, where, ["revision", "mode", "expensiveModels"], ["factor"]);
  if (o.revision !== INHERITED_GUARD_REVISION) fail(`${where}.revision`, `must be ${INHERITED_GUARD_REVISION}`);
  if (!(GUARD_MODES as readonly unknown[]).includes(o.mode)) fail(`${where}.mode`, `must be one of ${GUARD_MODES.join(", ")}`);
  const m = o.expensiveModels;
  if (!Array.isArray(m) || m.length === 0 || m.some((x) => typeof x !== "string" || !/^[A-Za-z0-9._:-]+$/.test(x)) || new Set(m).size !== m.length) {
    fail(`${where}.expensiveModels`, "must be a non-empty list of distinct model ids");
  }
  let factor: InheritedDefaultGuardParams["factor"];
  if (o.factor !== undefined) {
    if (o.mode !== "notice") fail(`${where}.factor`, "the randomized notice factor is notice mode only");
    const f = strict(o.factor, `${where}.factor`, ["pShow", "seed"]);
    if (typeof f.pShow !== "number" || !Number.isFinite(f.pShow) || f.pShow < 0 || f.pShow > 1) fail(`${where}.factor.pShow`, "must be a number in [0, 1]");
    if (typeof f.seed !== "string" || f.seed === "" || f.seed.length > 200) fail(`${where}.factor.seed`, "must be a non-empty string of at most 200 chars");
    factor = Object.freeze({ pShow: f.pShow as number, seed: f.seed as string });
  }
  return Object.freeze({ revision: INHERITED_GUARD_REVISION, mode: o.mode as InheritedDefaultGuardParams["mode"], expensiveModels: Object.freeze([...(m as string[])]), ...(factor === undefined ? {} : { factor }) });
}

/** Seeded draw in [0, 1): the first 52 bits of sha256(seed NUL unitKey) / 2^52. */
export function liveAbDraw(seed: string, unitKey: string): number {
  return Number.parseInt(createHash("sha256").update(`${seed}\u0000${unitKey}`).digest("hex").slice(0, 13), 16) / 2 ** 52;
}

/** A session's assignment (the `liveab_assignment` row detail minus its revision; also the persisted session entry). */
export interface LiveAbAssignment {
  readonly arm: LiveAbArm;
  readonly source: LiveAbSource;
  /** The key the draw was made on (the first Phi session of the process, or the router session when Phi gives no id). */
  readonly unitKey: string;
  readonly unitKind: "phi_session" | "router_session" | "task";
  readonly phiSessionId: string | null;
  readonly sessionReason: string | null;
  readonly seed: string;
  readonly pRouter: number;
  /** The draw that decided the arm (env override: the draw it overrode); null when the parent's draw is unknown. */
  readonly draw: number | null;
  readonly controlAction: string;
  readonly excludedFromAnalysis: boolean;
  readonly envOverride: "off" | "invalid" | null;
  readonly parent: { readonly phiSessionId: string | null; readonly arm: LiveAbArm; readonly unitKey: string | null } | null;
}

export interface LiveAbResolveInput {
  readonly params: LiveAbParams;
  /** PHI_ROUTER_LIVEAB, PHI_ROUTER_LIVEAB_PARENT and PI_SUBAGENT_ID as read from the environment. */
  readonly env: { readonly liveab?: string | undefined; readonly parent?: string | undefined; readonly subagentId?: string | undefined };
  /** This process's assignment (a later Phi session in the same process keeps it). */
  readonly processAssignment: LiveAbAssignment | null;
  /** Assignments persisted in this Phi session's entries (resume / fork), oldest first. */
  readonly persisted: readonly unknown[];
  readonly unitKey: string;
  readonly unitKind: "phi_session" | "router_session";
  readonly phiSessionId: string | null;
  readonly sessionReason: string | null;
}

const sameExperiment = (a: { seed?: unknown; pRouter?: unknown; controlAction?: unknown }, p: LiveAbParams): boolean =>
  a.seed === p.seed && a.pRouter === p.pRouter && a.controlAction === p.controlAction;

function persistedArm(entries: readonly unknown[], p: LiveAbParams): { arm: LiveAbArm; draw: number | null; unitKey: string; unitKind: LiveAbAssignment["unitKind"]; parent: LiveAbAssignment["parent"] } | null {
  for (const e of [...entries].reverse()) {
    const x = e as Partial<LiveAbAssignment> | null;
    if (x === null || typeof x !== "object" || !(LIVEAB_ARMS as readonly unknown[]).includes(x.arm) || !sameExperiment(x, p) || typeof x.unitKey !== "string") continue;
    if (x.source === "env_override") continue; // an override never decides another session's arm
    return { arm: x.arm as LiveAbArm, draw: typeof x.draw === "number" ? x.draw : null, unitKey: x.unitKey, unitKind: x.unitKind === "router_session" || x.unitKind === "task" ? x.unitKind : "phi_session", parent: x.parent ?? null };
  }
  return null;
}

function parentArm(raw: string | undefined, p: LiveAbParams): { arm: LiveAbArm; phiSessionId: string | null; unitKey: string | null; draw: number | null } | null {
  if (raw === undefined || raw === "") return null;
  try {
    const x = JSON.parse(raw) as { revision?: unknown; arm?: unknown; phiSessionId?: unknown; unitKey?: unknown; seed?: unknown; draw?: unknown };
    if (x.revision !== LIVEAB_REVISION || !(LIVEAB_ARMS as readonly unknown[]).includes(x.arm) || x.seed !== p.seed) return null;
    return { arm: x.arm as LiveAbArm, phiSessionId: typeof x.phiSessionId === "string" ? x.phiSessionId : null, unitKey: typeof x.unitKey === "string" && x.unitKey !== "" ? x.unitKey : null, draw: typeof x.draw === "number" && x.draw >= 0 && x.draw < 1 ? x.draw : null };
  } catch {
    return null;
  }
}

/**
 * Precedence: PHI_ROUTER_LIVEAB=off (router, excluded) > the resumed session's persisted assignment > this process's
 * assignment > a child process's parent (PI_SUBAGENT_ID + PHI_ROUTER_LIVEAB_PARENT) > the seeded draw on the unit.
 */
export function resolveLiveAbAssignment(i: LiveAbResolveInput): LiveAbAssignment {
  const p = i.params;
  const envValue = i.env.liveab?.trim();
  const envOverride: LiveAbAssignment["envOverride"] = envValue === undefined || envValue === "" ? null : envValue.toLowerCase() === "off" ? "off" : "invalid";
  const base = { phiSessionId: i.phiSessionId, sessionReason: i.sessionReason, seed: p.seed, pRouter: p.pRouter, controlAction: p.controlAction };
  const ownDraw = liveAbDraw(p.seed, i.unitKey);
  if (envOverride === "off") {
    return Object.freeze({ ...base, arm: "router", source: "env_override", unitKey: i.unitKey, unitKind: i.unitKind, draw: ownDraw, excludedFromAnalysis: true, envOverride, parent: null });
  }
  const keep = (src: LiveAbSource, x: { arm: LiveAbArm; draw: number | null; unitKey: string; unitKind: LiveAbAssignment["unitKind"]; parent: LiveAbAssignment["parent"] }): LiveAbAssignment =>
    Object.freeze({ ...base, arm: x.arm, source: src, unitKey: x.unitKey, unitKind: x.unitKind, draw: x.draw, excludedFromAnalysis: false, envOverride, parent: x.parent });
  // A resumed / forked session's own persisted arm wins over this process's arm (review 2026-10-12).
  const stored = persistedArm(i.persisted, p);
  if (stored !== null) return keep("session_entry", stored);
  const proc = i.processAssignment;
  if (proc !== null && sameExperiment(proc, p) && proc.source !== "env_override") return keep("process_sticky", proc);
  const parent = i.env.subagentId !== undefined && i.env.subagentId !== "" ? parentArm(i.env.parent, p) : null;
  if (parent !== null) return keep("parent_session", { arm: parent.arm, draw: parent.draw, unitKey: i.unitKey, unitKind: i.unitKind, parent: { phiSessionId: parent.phiSessionId, arm: parent.arm, unitKey: parent.unitKey } });
  return Object.freeze({ ...base, arm: armForDraw(ownDraw, p.pRouter), source: "drawn", unitKey: i.unitKey, unitKind: i.unitKind, draw: ownDraw, excludedFromAnalysis: false, envOverride, parent: null });
}

/** The value a child Phi process reads from PHI_ROUTER_LIVEAB_PARENT. */
export function liveAbParentEnvValue(a: LiveAbAssignment): string {
  // unitKey: the unit a child folds into — the parent's own, or (for a grandchild) the unit its parent folded into.
  return JSON.stringify({ revision: LIVEAB_REVISION, arm: a.arm, phiSessionId: a.phiSessionId, unitKey: a.parent?.unitKey ?? a.unitKey, seed: a.seed, draw: a.draw });
}

export function liveAbStatusLine(a: LiveAbAssignment): string {
  const how = a.source === "env_override" ? "PHI_ROUTER_LIVEAB=off, excluded from analysis"
    : a.source === "drawn" ? `drawn ${a.draw?.toFixed(4)} vs p(router) ${a.pRouter}, seed ${a.seed}` : a.source.replace("_", " ");
  return `live A/B: ${a.arm} arm (${how}); control = ${a.controlAction}${a.arm === "control" ? ": no routing this session (safety gate and serving fallback stay on)" : ""}`;
}

export const LIVEAB_COMMAND_USAGE = "good [note] | bad [note] | outcome merged|abandoned|failed";
export type FeedbackCommand =
  | { readonly kind: "feedback"; readonly feedback: { readonly kind: UserFeedbackKind; readonly outcome: UserOutcome | null; readonly note: string | null } }
  | { readonly kind: "error"; readonly message: string };

/** `/router good [note]`, `/router bad [note]`, `/router outcome merged|abandoned|failed` (args after `/router`). */
export function parseFeedbackCommand(args: string): FeedbackCommand {
  const m = /^\s*(good|bad|outcome)\b([\s\S]*)$/.exec(args);
  if (m === null) return { kind: "error", message: `usage: /router ${LIVEAB_COMMAND_USAGE}` };
  const rest = m[2]!.trim();
  if (m[1] === "outcome") {
    return (USER_OUTCOMES as readonly string[]).includes(rest) ? { kind: "feedback", feedback: { kind: "outcome", outcome: rest as UserOutcome, note: null } }
      : { kind: "error", message: `usage: /router outcome merged|abandoned|failed` };
  }
  if (rest.length > USER_FEEDBACK_MAX_NOTE) return { kind: "error", message: `note longer than ${USER_FEEDBACK_MAX_NOTE} characters` };
  return { kind: "feedback", feedback: { kind: m[1] as "good" | "bad", outcome: null, note: rest === "" ? null : rest } };
}

const SIGNAL_RULES: readonly [OutcomeSignal, RegExp][] = [
  ["pr_create", /(?:^|[;&|(\s])gh\s+pr\s+create\b/],
  ["git_push", /(?:^|[;&|(\s])git(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+push\b/],
  ["pr_merge", /(?:^|[;&|(\s])gh\s+pr\s+merge\b/],
];
/** Outcome proxies in one bash command (log only). */
export function outcomeSignalsOf(command: string): OutcomeSignal[] {
  return SIGNAL_RULES.filter(([, re]) => re.test(command)).map(([s]) => s);
}

/** CLI flags that choose the session's model (Phi main: --model / --provider; --models scopes and picks the first). */
export function modelSelectingArgv(argv: readonly string[]): string[] {
  const found = new Set<string>();
  for (const a of argv) {
    const m = /^--(model|provider|models)(?:=.*)?$/.exec(a);
    if (m !== null) found.add(`--${m[1]}`);
  }
  return [...found];
}

export interface StartOriginInput {
  readonly argv: readonly string[];
  /** session_start reason (startup | new | resume | fork | reload); null when Phi did not say. */
  readonly sessionReason: string | null;
  /** The session branch already holds messages (a restored session's model comes from its own history). */
  readonly sessionHasMessages: boolean;
  readonly current: string;
  /** The last model / effort the user selected in this process (not the router's own setter), as provider/model@effort. */
  readonly lastUserSelect: string | null;
  /** The router's last applied action in this process. */
  readonly routerApplied: string | null;
}

/**
 * Where the model in force at session start came from. Phi records no origin: a restored session's model and a reload
 * are `unknown`; a CLI model flag or a selection the router saw is `explicit`; the router's own last apply is
 * `router_proposed`; a fresh session with none of these took settings.defaultModel (the last pick anywhere) = `inherited`.
 */
export function classifyStartOrigin(i: StartOriginInput): { readonly origin: StartOrigin; readonly evidence: readonly string[] } {
  const flags = modelSelectingArgv(i.argv);
  if (flags.length > 0) return { origin: "explicit", evidence: [`cli flag ${flags.join(" ")}`] };
  if (i.lastUserSelect !== null && i.lastUserSelect === i.current) return { origin: "explicit", evidence: [`user selection ${i.lastUserSelect} earlier in this process`] };
  if (i.routerApplied !== null && i.routerApplied === i.current) return { origin: "router_proposed", evidence: [`router applied ${i.routerApplied}`] };
  if (i.sessionHasMessages) return { origin: "unknown", evidence: [`restored session (${i.sessionReason ?? "reason unknown"}): its model's origin is not recorded`] };
  if (i.sessionReason === "startup" || i.sessionReason === "new") return { origin: "inherited", evidence: [`fresh session (${i.sessionReason}), no CLI model flag, no selection: settings default`] };
  return { origin: "unknown", evidence: [`session_start reason ${i.sessionReason ?? "absent"}`] };
}

export function isExpensiveSpec(spec: string, p: InheritedDefaultGuardParams): boolean {
  try { return p.expensiveModels.includes(parseActionSpec(spec).modelId); } catch { return false; }
}

export type GuardDecision = { readonly kind: "none"; readonly reason: string } | { readonly kind: "notice"; readonly downgraded: boolean } | { readonly kind: "apply" };

/** Notice (default) or apply on an inherited expensive start; an unknown origin only ever gets a notice. */
export function guardDecision(i: { readonly params: InheritedDefaultGuardParams; readonly origin: StartOrigin; readonly current: string; readonly target: string | null }): GuardDecision {
  if (i.origin === "explicit" || i.origin === "router_proposed") return { kind: "none", reason: `${i.origin} start` };
  if (!isExpensiveSpec(i.current, i.params)) return { kind: "none", reason: "not in the expensive set" };
  if (i.target === null) return { kind: "none", reason: "no router start choice" };
  if (i.target === i.current) return { kind: "none", reason: "already the router's start choice" };
  if (isExpensiveSpec(i.target, i.params)) return { kind: "none", reason: "the router's start choice is itself in the expensive set" };
  if (i.origin === "unknown") return { kind: "notice", downgraded: i.params.mode === "apply" };
  return i.params.mode === "apply" ? { kind: "apply" } : { kind: "notice", downgraded: false };
}
