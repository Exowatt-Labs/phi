#!/usr/bin/env node
/**
 * Report for router v7: reads the user's LOCAL decision log and writes an aggregates-only JSON plus a short human summary.
 * The user decides whether to send the file (docs/guides/auto.md). Read-only on the log, $0, no network. Users run it as
 * `/auto report` (extensions/router-auto.ts, writePhirReport); from a shell, with this file's path in the copy you run
 * (a phi-router checkout: scripts/phir-report.ts; Phi's built-in copy:
 * <phi>/packages/coding-agent/bundled-extensions/phi-router-auto/scripts/phir-report.ts):
 *
 *   node scripts/phir-report.ts [--log <decisions.jsonl>] [--out <report.json>]
 *   npm run phir-report -- [--log …] [--out …]     (phi-router checkout only; Phi has no such npm script)
 *
 * Defaults: --log ~/.local/state/phi-router/v7/decisions.jsonl, --out ~/.local/state/phi-router/v7/reports/
 * phir-report-<day>.json (mode 0600).
 *
 * Privacy contract: the output holds only counts, sums and percentiles. Every map key comes from a closed set (the
 * router's own code lists, the params arm labels, or catalogue model lines in eval/catalogue/tier-of-action-v1.json);
 * any other value is counted as `other`, including row kinds this script does not know. No message, brief or note text,
 * no brief names, paths, repository names, session / record / message ids, and no time finer than the day. The output is
 * checked against REPORT_ALLOWED_PATHS and each map's key set before it is written (fail closed).
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { COLDPOINT_SHADOW_CONTROL, COLDPOINT_SHADOW_INVALID_CONTROL } from "../src/router-v41/coldpoint-shadow-types.ts";
import { LIVEAB_CONTROLS } from "../src/router-v41/live-ab-types.ts";
import { SHADOW_QUEUE_STATS_CONTROL, SHADOW_RECORD_CONTROL, SHADOW_SUPPRESSED_CONTROL } from "../src/router-v41/shadow-types.ts";
import { SUBAGENT_SHADOW_ABANDONED_CONTROL, SUBAGENT_SHADOW_CONTROL } from "../src/router-v41/subagent-shadow-types.ts";
import { V7_AUTHORITY_BASES, V7_EFFORT_RUNG_CHECKS, V7_PIN_DEFAULT_WHYS, V7_PIN_DETECTOR_REVISIONS, V7_SUBAGENT_ACCOUNTING_CONTROLS, V7_SUBAGENT_BRIEF_REASONS, V7_SUBAGENT_START_SCHEMAS } from "../src/router-v41/subagent-v7-start-shape.ts";
import { V7_USER_PIN_CONTROL } from "../src/router-v41/user-pin-jev-row.ts";
import { DECISION_LOG_KINDS } from "../src/router-v41/types.ts";
import {
  V7_APPLY_KINDS, V7_CODING_GATE_NOT_WIRED_CONTROL, V7_EFFORT_ERRORS, V7_EFFORT_TURN_CHECKS, V7_EFFORT_TURN_SELECTORS, V7_EFFORT_TURN_SOURCES, V7_EFFORT_TURN_STAGES, V7_PIN_SUBAGENTS_CONTROL, V7_TURN_REASONS, V7_UNAVAILABLE_WHYS,
} from "../src/router-v41/v7-rows.ts";
import { V7_EFFORT_SELECTORS, V7_EFFORT_SUBAGENT_ROLES, V7_GUARDS, V7_ROLLBACK_CONTROL, V7_TIERS } from "../src/router-v41/v7-types.ts";

export const PHIR_REPORT_SCHEMA = "phir-report/v1" as const;

type Obj = Record<string, any>;
type Counts = Record<string, number>;
type KeySet = ReadonlySet<string>;
const set = (...xs: readonly (readonly string[])[]): KeySet => new Set(xs.flat());

// ---------------------------------------------------------------- closed sets

const TIER_FILE = fileURLToPath(new URL("../eval/catalogue/tier-of-action-v1.json", import.meta.url));
const PARAMS_DIR = fileURLToPath(new URL("../eval/tau2/continuity/", import.meta.url));
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** `line@effort` → tier, and the set of known `provider/model` lines (the only model names a report may carry). */
const TIER_OF: ReadonlyMap<string, string> = new Map(Object.entries(JSON.parse(readFileSync(TIER_FILE, "utf8")).entries as Record<string, string>));
const KNOWN_LINES: KeySet = new Set([...TIER_OF.keys()].map((k) => k.split("@")[0]!));
const FALLBACK = ["other", "none"] as const;

/** Router arm ids: the labels of the params files in eval/tau2/continuity (params-<label>.json). */
const ARM_IDS = set(readdirSync(PARAMS_DIR).flatMap((f) => { const m = /^params-([A-Za-z0-9._-]+)\.json$/.exec(f); return m === null ? [] : [m[1]!]; }), FALLBACK);
/** Row kinds: the decision-log kinds plus the sub-agent kinds §v7.9.1 names (logged as control rows today). */
const ROW_KINDS = set(DECISION_LOG_KINDS, ["subagent_start", "subagent_result", "subagent_guard", "subagent_shadow"], ["other"]);
/** Control row names (parse.ts record.control) plus subagent_guard. */
const CONTROLS = set(["pin", "unpin", "off", "on", "cap", "cap_reached", "user_select", "user_select_released", "held", "value", "subagent_start", "subagent_result", "subagent_guard",
  "gate_jev_dispatched", "gate_jev_abandoned", V7_ROLLBACK_CONTROL, V7_CODING_GATE_NOT_WIRED_CONTROL, V7_PIN_SUBAGENTS_CONTROL, SUBAGENT_SHADOW_CONTROL, SUBAGENT_SHADOW_ABANDONED_CONTROL,
  COLDPOINT_SHADOW_CONTROL, COLDPOINT_SHADOW_INVALID_CONTROL, SHADOW_SUPPRESSED_CONTROL, SHADOW_RECORD_CONTROL, SHADOW_QUEUE_STATS_CONTROL], LIVEAB_CONTROLS, V7_SUBAGENT_ACCOUNTING_CONTROLS, [V7_USER_PIN_CONTROL], ["other"]);
/** JevCallLog.outcome: ok, JevFailureKind (src/layers/jev/client.ts), and the router's own non-answers (types.ts). */
const JEV_OUTCOMES = set(["ok", "unauthorized", "invalid_request", "rate_limited", "overloaded", "http_error", "timeout", "network", "malformed_response", "circuit_open",
  "deadline", "model_mismatch", "egress_refused"], FALLBACK);
const GATE_VERDICTS = set(["pass", "flag"], FALLBACK);
const RELATIONS = set(["new_task", "follow_up"], ["other"]);
const RELATION_SOURCES = set(["jev", "cues", "first_turn", "later_answer"], ["other"]);
const CACHE_STATES = set(["warm", "cold", "unknown"], ["other"]);
const TIERS = set(V7_TIERS, FALLBACK);
const TIERS_IN_FORCE = set(V7_TIERS, ["unknown"]);
const TURN_REASONS = set(V7_TURN_REASONS, FALLBACK);
const APPLY_KINDS = set(V7_APPLY_KINDS, ["other"]);
const HOLD_KINDS = set(["user_pin", "manual_task"], ["other"]);
const ONE_TURN_REASONS = set(["simple_question", "quick_question_cap"], ["other"]);
const UNAVAILABLE_WHYS = set(V7_UNAVAILABLE_WHYS, ["other"]);
const SELECTION_SOURCES = set(["model_select", "thinking_level_select"], FALLBACK);
/** v7-rows.ts codeFloor (floor scope involves_code): value and source. */
const CODE_VALUES = set(["yes", "no"], ["other"]);
const CODE_SOURCES = set(["jev", "failsafe", "task"], ["other"]);
/** v7-rows.ts reassess (per-prompt reassessment) and freshSessionHint (log only). */
const REASSESS_DIRECTIONS = set(["up", "down", "same"], ["other"]);
const REASSESS_SOURCES = set(["newest", "context"], ["other"]);
const REASSESS_BASES = set(["current_action", "task"], ["other"]);
const YES_NO = set(["yes", "no"], ["other"]);
const CONTEXT_BUCKETS = set(["unknown", "lt30k", "30k-100k", "100k-200k", "200k+"], ["other"]);
const contextBucket = (v: unknown): string => (typeof v !== "number" || !Number.isFinite(v) ? (v === "unknown" ? "unknown" : "other")
  : v < 30_000 ? "lt30k" : v < 100_000 ? "30k-100k" : v < 200_000 ? "100k-200k" : "200k+");
/** user-pin-jev-row.ts user_pin_jev detail: source, status, origin. */
const PIN_ROW_SOURCES = set(["jev", "twin", "failsafe"], ["other"]);
const PIN_ROW_STATUSES = set(["ok", "partial", "unavailable", "off", "egress_refused"], ["other"]);
const PIN_ROW_ORIGINS = set(["arrival", "backfill"], FALLBACK);
const PIN_DETECTOR_REVISIONS = set(V7_PIN_DETECTOR_REVISIONS, ["other"]);
const PIN_DEFAULT_WHYS = set(V7_PIN_DEFAULT_WHYS, ["other"]);
const TURN_KINDS = ["turn_start", "turn_stay", "turn_repick", "compaction_shadow"] as const;
/** §v7.4.1 user_channel rows: a turn detail plus the closed channel block (phase, decisionKind); the tool name is not reported. */
const CHANNEL_PHASES = set(["first", "later"], ["other"]);
const CHANNEL_DECISION_KINDS = set(["turn_start", "turn_stay", "turn_repick"], ["other"]);
// Sub-agents (subagent-v7-start-shape.ts schemas v2/v3 and closed sets, subagent-guards.ts, user-pin.ts; v1 = the pre-S6 shape).
const SUBAGENT_START_SCHEMAS: readonly string[] = ["router_v7_subagent_start/v1", ...V7_SUBAGENT_START_SCHEMAS];
const ROLES = set(["explore", "implement", "review"], FALLBACK);
const BRIEF_REASONS = set(V7_SUBAGENT_BRIEF_REASONS, FALLBACK);
const USER_NAMED_TIERS = set(V7_TIERS, ["unknown"], FALLBACK);
const PIN_KINDS = ["none", "hint", "pinned_by_command", "pinned_by_user", "pinned_by_selection", "pin_unknown", "excluded"];
const PIN_CAUSES = ["untokenisable_size", "untokenisable_binary", "ambiguous_alias", "ambiguous_ref", "registry_unavailable"];
const PINS = set(PIN_KINDS, PIN_CAUSES.map((c) => `pin_unknown:${c}`), ["other"]);
const AUTHORITY_BASES = set(V7_AUTHORITY_BASES, ["other"]);
const AUTHORITIES = set(["router", "respect_brief"], FALLBACK);
const SUBAGENT_JEV_STATUSES = set(["ok", "partial", "unavailable", "off", "egress_refused"], FALLBACK);
const RUN_STATUSES = set(["completed", "failed", "timeout", "aborted", "cancelled", "error"], FALLBACK);
const GUARD_NAMES = set(V7_GUARDS, FALLBACK);
const GUARD_CODES = set(["guard_off", "depth_ok", "depth_unknown", "depth_exceeded", "cost_unknown", "wave_cap_ok", "wave_cap", "session_cap", "turn_cap", "turn_cap_ok",
  "deadline_ok", "deadline_default", "deadline_clamped", "harvest_unknown", "zero_tool_na", "zero_tool_unknown", "zero_tool_ok", "rejected_zero_tool", "zero_tool_exempt",
  "result_check_na", "result_check_ok", "unverified_result", "retry_same_tier", "bump_exhausted", "bump_once", "writer_overlap", "overlap_unknown", "overlap_none"], FALLBACK);
const GUARD_ACTIONS = set(["none", "log", "note", "mutate", "block"], ["other"]);
/** Effort ladders (§v7.5.3): the turn row's and the v6 subagent_start row's effort block. */
const EFFORT_MODES = set(["log", "apply"], ["other"]);
const EFFORT_STAGES = set(V7_EFFORT_TURN_STAGES, ["other"]);
const EFFORT_TURN_SELECTORS = set(V7_EFFORT_TURN_SELECTORS, ["other"]);
const EFFORT_TURN_SOURCES = set(V7_EFFORT_TURN_SOURCES, ["other"]);
const EFFORT_TURN_CHECKS = set(V7_EFFORT_TURN_CHECKS, ["other"]);
const EFFORT_ROLES = set(V7_EFFORT_SUBAGENT_ROLES, ["other"]);
const EFFORT_SELECTORS = set(V7_EFFORT_SELECTORS, ["other"]);
const EFFORT_SUB_SOURCES = set(["jev", "twin"], ["other"]);
const EFFORT_SUB_CHECKS = set(V7_EFFORT_RUNG_CHECKS, ["other"]);
/** A ladder run that threw (turn and v6 sub-agent rows): `effort.error` codes. */
const EFFORT_ERROR_CODES = set(V7_EFFORT_ERRORS, ["other"]);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const inc = (m: Counts, k: string, n = 1): void => { m[k] = (m[k] ?? 0) + n; };
/** A closed-set value; `none` for null / absent (when the set has it), else `other`. */
function code(v: unknown, s: KeySet): string {
  if ((v === null || v === undefined) && s.has("none")) return "none";
  return typeof v === "string" && s.has(v) ? v : "other";
}
/** `provider/model` of a ref (`provider/model[@|:]effort`); only known lines, else `other`; `unknown` stays `unknown`. */
function line(v: unknown): string {
  if (v === null || v === undefined || v === "unknown") return "unknown";
  if (typeof v !== "string") return "other";
  const l = v.split(/[@:]/)[0]!;
  return KNOWN_LINES.has(l) ? l : "other";
}
/** `provider/model@effort` of a ref in either the router (`@`) or Phi (`:`) form; known lines and efforts only. */
function action(v: unknown): string {
  if (v === null || v === undefined || v === "unknown") return "unknown";
  if (typeof v !== "string") return "other";
  const m = /^([^@:\s]+)[@:]([a-z]+)$/.exec(v);
  if (m === null) return line(v);
  return KNOWN_LINES.has(m[1]!) && (EFFORTS as readonly string[]).includes(m[2]!) ? `${m[1]}@${m[2]}` : "other";
}
function actionOfTriple(e: unknown): string {
  if (!isObj(e) || e.state !== "known" || !isObj(e.value)) return "unknown";
  const { providerId, modelId, effort } = e.value;
  return typeof providerId === "string" && typeof modelId === "string" && typeof effort === "string" ? action(`${providerId}/${modelId}@${effort}`) : "unknown";
}
const tierOf = (a: string): string => TIER_OF.get(a.replace(/^exowatt-1m\//, "exowatt/")) ?? TIER_OF.get(a) ?? "unknown";
const usd = (x: number): number => Number(x.toFixed(6));
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** Nearest-rank percentile (null when empty). */
function pct(xs: readonly number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.max(0, Math.ceil(p * s.length) - 1)]!);
}
const pinKey = (v: unknown): string => {
  if (v === null || v === undefined) return "none";
  if (typeof v !== "string") return "other";
  if (PINS.has(v)) return v;
  const head = v.split(":")[0]!;
  return PINS.has(head) ? head : "other";
};
const guardKey = (g: Obj): string => `${code(g.guard, GUARD_NAMES)}:${code(g.code, GUARD_CODES)}:${code(g.action, GUARD_ACTIONS)}`;

export interface PhirReportOptions { readonly invalidLines: number; readonly generatedDay: string }

export function phirReport(rows: readonly unknown[], o: PhirReportOptions): Obj {
  const rowsByKind: Counts = {}, armIds: Counts = {}, controls: Counts = {};
  let unknownRows = 0;
  const days = new Set<string>(), sessions = new Set<string>();
  const turns = { byKind: {} as Counts, byReason: {} as Counts, relation: {} as Counts, relationSource: {} as Counts, relationCorrections: 0, involvesCode: {} as Counts, codeFloorApplied: 0,
    codeWouldFloor: 0, reassessDirection: {} as Counts, reassessSource: {} as Counts, reassessBasis: {} as Counts, reassessDownEnabled: {} as Counts };
  const tiers = { raw: {} as Counts, resolved: {} as Counts, inForce: {} as Counts, quickQuestionCapWouldFloor: 0 };
  const freshSessionHint = { rows: 0, wouldSuggest: 0, contextTokens: {} as Counts, estSavingPerCallUsd: 0, estSavingUnknown: 0 };
  const userPinJev = { rows: 0, bySource: {} as Counts, byStatus: {} as Counts, byOrigin: {} as Counts };
  const actions = { proposed: {} as Counts, applyOutcomes: {} as Counts, switches: 0, switchesByReason: {} as Counts, switchedTo: {} as Counts, inForce: {} as Counts };
  const holds = { byKind: {} as Counts, userHoldTurns: 0 };
  const oneTurnCheap = { uses: 0, byReason: {} as Counts, returns: 0 };
  const lat: number[] = [], decisionMs: number[] = [];
  // jev_late calls whose known cost settles a deadline call counted unknown on its start row.
  let lateSettled = 0;
  const jev = { calls: 0, ok: 0, unavailable: 0, byRowKind: {} as Counts, decisionsAsked: 0, decisionsAllUnavailable: 0, defaultWhy: {} as Counts, defaultRows: 0, outcomes: {} as Counts, usd: 0, costUnknownCalls: 0 };
  const cache: Counts = {};
  const repicks = { cold: 0, compaction: 0, compactionShadow: 0 };
  let tasks = 0, userTurns = 0;
  const userChannel = { rows: 0, committed: 0, superseded: 0, effective: 0, byPhase: {} as Counts, byDecisionKind: {} as Counts };
  const sa = { starts: 0, shadowOnly: 0, byRole: {} as Counts, byTier: {} as Counts, byRoleTier: {} as Counts, requestedLine: {} as Counts, proposedAction: {} as Counts, appliedAction: {} as Counts,
    reasons: {} as Counts, overrides: 0, downgrades: 0, notesShown: 0, authorityBasis: {} as Counts, authorityEffective: {} as Counts, jevStatus: {} as Counts, pin: {} as Counts,
    userNamedModelPresent: 0, userNamedTier: {} as Counts, parentTier: {} as Counts,
    pinDetector: { revision: {} as Counts, messages: { jev: 0, twin: 0, failsafe: 0 }, defaultWhy: {} as Counts },
    guards: {} as Counts, guardRows: {} as Counts, shadowRows: 0,
    results: { runs: 0, byStatus: {} as Counts, cardUsd: 0, cardUnknownRuns: 0, phiUsd: 0, servedLine: {} as Counts }, pinSubagents: { calls: 0, briefs: 0 } };
  const effort = {
    turns: { rows: 0, byMode: {} as Counts, byStage: {} as Counts, bySelector: {} as Counts, bySource: {} as Counts, byCheck: {} as Counts, rung: {} as Counts, differs: 0, collapsed: 0, errors: {} as Counts },
    subagents: { rows: 0, byMode: {} as Counts, byRole: {} as Counts, bySelector: {} as Counts, bySource: {} as Counts, byCheck: {} as Counts, rung: {} as Counts, differs: 0, collapsed: 0, errors: {} as Counts },
  };
  const feedback = { good: 0, bad: 0, merged: 0, abandoned: 0, failed: 0, withNote: 0 };
  const userControls = { use: 0, pin: 0, unpin: 0, manualSelections: {} as Counts, selectionReleased: 0, rollbackV6next: 0 };
  const safety = { gateVerdicts: {} as Counts, holdRows: 0 };
  let summaries = 0, parentCard = 0, parentCardUnknown = 0, phiNominal = 0, subCardRuns = 0;

  const subagentStart = (d: Obj): void => {
    sa.starts += 1;
    if (d.shadowOnly === true) sa.shadowOnly += 1;
    const role = code(d.role, ROLES), tier = code(d.tier, TIERS);
    inc(sa.byRole, role); inc(sa.byTier, tier); inc(sa.byRoleTier, `${role}:${tier}`);
    inc(sa.requestedLine, line(d.requested));
    inc(sa.proposedAction, action(d.proposed));
    inc(sa.appliedAction, action(d.applied));
    const reason = code(d.reason, BRIEF_REASONS);
    inc(sa.reasons, reason);
    if (reason === "hint_overridden") {
      sa.overrides += 1;
      if (isObj(d.comparison) && d.comparison.strictlyCheaper === true) sa.downgrades += 1;
    }
    if (d.noteShown === true) sa.notesShown += 1;
    if (d.authorityBasis !== undefined) inc(sa.authorityBasis, code(d.authorityBasis, AUTHORITY_BASES));
    if (isObj(d.authority)) inc(sa.authorityEffective, code(d.authority.effective, AUTHORITIES));
    if (isObj(d.jev)) inc(sa.jevStatus, code(d.jev.status, SUBAGENT_JEV_STATUSES));
    // v3: the user named a model earlier in the session (log only in safe mode) and its tier.
    if (d.userNamedModelPresent === true) { sa.userNamedModelPresent += 1; inc(sa.userNamedTier, code(d.userNamedTier, USER_NAMED_TIERS)); }
    // v4: the pin detector's per-message sources and its sub-agent default; v5: the parent's tier an unwritten brief inherits.
    if (isObj(d.pinDetector)) {
      const pd = d.pinDetector;
      inc(sa.pinDetector.revision, code(pd.revision, PIN_DETECTOR_REVISIONS));
      for (const k of ["jev", "twin", "failsafe"] as const) { const n = num(pd[k]); if (n !== null) sa.pinDetector.messages[k] += n; }
      inc(sa.pinDetector.defaultWhy, pd.defaultWhy === null ? "none" : code(pd.defaultWhy, PIN_DEFAULT_WHYS));
    }
    if (d.parentTier !== undefined && d.parentTier !== null) inc(sa.parentTier, code(d.parentTier, USER_NAMED_TIERS));
    inc(sa.pin, pinKey(d.pin));
    if (Array.isArray(d.guards)) for (const g of d.guards) if (isObj(g)) inc(sa.guards, guardKey(g));
    // v6: the effort-ladder block (log: what the rung would have been; apply: what was written).
    if (isObj(d.effort)) {
      const e = d.effort, x = effort.subagents;
      x.rows += 1;
      inc(x.byMode, code(e.mode, EFFORT_MODES));
      if (e.error !== undefined) { inc(x.errors, code(e.error, EFFORT_ERROR_CODES)); return; }
      inc(x.byRole, code(e.role, EFFORT_ROLES)); inc(x.bySelector, code(e.selector, EFFORT_SELECTORS));
      inc(x.bySource, code(e.source, EFFORT_SUB_SOURCES)); inc(x.byCheck, code(e.check, EFFORT_SUB_CHECKS)); inc(x.rung, action(e.rung));
      if (e.differs === true) x.differs += 1;
      if (e.collapsed === true) x.collapsed += 1;
    }
  };
  const subagentResult = (d: Obj): void => {
    sa.results.runs += 1;
    inc(sa.results.byStatus, code(d.status, RUN_STATUSES));
    const card = num(d.cardUsd);
    if (card === null) sa.results.cardUnknownRuns += 1; else { sa.results.cardUsd += card; subCardRuns += 1; }
    const phi = num(d.costUsd);
    if (phi !== null) sa.results.phiUsd += phi;
    inc(sa.results.servedLine, line(d.served));
  };

  for (const r of rows) {
    if (!isObj(r)) { inc(rowsByKind, "other"); unknownRows += 1; continue; }
    const kind = code(r.kind, ROW_KINDS);
    inc(rowsByKind, kind);
    if (r.armId !== undefined) inc(armIds, code(r.armId, ARM_IDS));
    if (typeof r.at === "string" && DAY.test(r.at.slice(0, 10))) days.add(r.at.slice(0, 10));
    if (typeof r.requestKey === "string") sessions.add(r.requestKey);
    // Jev calls and their cost, from every row that carries its own calls (each row once; turn, gate, sub-agent rows alike).
    // A jev_late row repeats calls already on their start row (outcome deadline, cost unknown) with their real outcome and
    // cost: only its known cost is added; its calls and outcomes are not counted again (spec §v7.8.7 amendment b).
    if (Array.isArray(r.jevCalls) && kind === "control" && r.control === "jev_late") {
      for (const c of r.jevCalls) { const cost = isObj(c) && isObj(c.costUsd) && c.costUsd.state === "known" ? num(c.costUsd.value) : null; if (cost !== null) { jev.usd += cost; lateSettled += 1; } }
    } else if (Array.isArray(r.jevCalls)) {
      for (const c of r.jevCalls) {
        if (!isObj(c)) continue;
        jev.calls += 1;
        inc(jev.byRowKind, kind);
        const outcome = code(c.outcome, JEV_OUTCOMES);
        inc(jev.outcomes, outcome);
        if (outcome === "ok") jev.ok += 1; else jev.unavailable += 1;
        const cost = isObj(c.costUsd) && c.costUsd.state === "known" ? num(c.costUsd.value) : null;
        if (cost === null) jev.costUnknownCalls += 1; else jev.usd += cost;
        // Latency the user waits for: the turn decision waves only (gate checks run after the tool call returns).
        const l = num(c.latencyMs);
        if (outcome === "ok" && l !== null && ((TURN_KINDS as readonly string[]).includes(kind) || kind === "user_channel")) lat.push(l);
      }
    }
    if (kind === "other") { unknownRows += 1; continue; }
    if (kind.startsWith("subagent_")) {
      // §v7.9.1 sub-agent kinds, should a later slice log them as their own kinds.
      const d = isObj(r.detail) ? r.detail : isObj(r.v7) ? r.v7 : null;
      if (d === null) continue;
      if (kind === "subagent_start" && SUBAGENT_START_SCHEMAS.includes(d.schema)) subagentStart(d);
      else if (kind === "subagent_result") subagentResult(d);
      else if (kind === "subagent_guard") inc(sa.guardRows, guardKey(d));
      else if (kind === "subagent_shadow") sa.shadowRows += 1;
      continue;
    }

    const channel = kind === "user_channel";
    if (((TURN_KINDS as readonly string[]).includes(kind) || channel) && isObj(r.v7)) {
      const v = r.v7;
      inc(turns.byKind, kind);
      // A user_channel row is counted as its own kind; its decision kind drives the task / pick / re-pick counts.
      const dk = channel ? code(isObj(v.channel) ? v.channel.decisionKind : undefined, CHANNEL_DECISION_KINDS) : kind;
      // Only a committed answer started a task (invalidated, operator-overridden and unflagged rows never did). An apply outcome
      // is real on a committed answer or the step's effective transition (a follow-up move rejected at apply is not committed
      // but is a failed switch); a superseded staged move is not a refusal. Uncommitted rows still count in turns.byReason,
      // actions.proposed and holds.userHoldTurns: those decisions were made and their Jev calls spent.
      const committed = !channel || (isObj(v.channel) && v.channel.committed === true);
      const superseded = channel && isObj(v.channel) && v.channel.superseded === true;
      const effective = channel && isObj(v.channel) && v.channel.effective === true;
      if (channel) {
        userChannel.rows += 1;
        if (committed) userChannel.committed += 1;
        if (superseded) userChannel.superseded += 1;
        if (effective) userChannel.effective += 1;
        inc(userChannel.byPhase, code(isObj(v.channel) ? v.channel.phase : undefined, CHANNEL_PHASES)); inc(userChannel.byDecisionKind, dk);
      }
      const reason = code(v.reason, TURN_REASONS);
      inc(turns.byReason, reason);
      if (dk === "turn_start" && committed) tasks += 1;
      if (isObj(v.message) && !channel) userTurns += 1;
      if (isObj(v.relation)) {
        inc(turns.relation, code(v.relation.value, RELATIONS));
        inc(turns.relationSource, code(v.relation.source, RELATION_SOURCES));
        if (v.relation.correction === true) turns.relationCorrections += 1;
      }
      if (isObj(v.codeFloor)) {
        inc(turns.involvesCode, `${code(v.codeFloor.value, CODE_VALUES)}:${code(v.codeFloor.source, CODE_SOURCES)}`);
        if (v.codeFloor.floorApplied === true) turns.codeFloorApplied += 1;
        if (v.codeFloor.wouldFloor === true) turns.codeWouldFloor += 1;
      }
      if (isObj(v.reassess)) {
        inc(turns.reassessDirection, code(v.reassess.direction, REASSESS_DIRECTIONS));
        inc(turns.reassessSource, code(v.reassess.source, REASSESS_SOURCES));
        inc(turns.reassessBasis, code(v.reassess.basis, REASSESS_BASES));
        inc(turns.reassessDownEnabled, v.reassess.downEnabled === true ? "yes" : v.reassess.downEnabled === false ? "no" : "other");
      }
      if (isObj(v.freshSessionHint)) {
        const h = v.freshSessionHint;
        freshSessionHint.rows += 1;
        if (h.wouldSuggest === true) freshSessionHint.wouldSuggest += 1;
        inc(freshSessionHint.contextTokens, contextBucket(h.contextTokens));
        const s = num(h.estSavingPerCallUsd);
        if (s === null) freshSessionHint.estSavingUnknown += 1; else freshSessionHint.estSavingPerCallUsd += s;
      }
      if (isObj(v.effort)) {
        const e = v.effort, x = effort.turns;
        x.rows += 1;
        inc(x.byMode, code(e.mode, EFFORT_MODES));
        if (e.error !== undefined) inc(x.errors, code(e.error, EFFORT_ERROR_CODES));
        else {
          inc(x.byStage, code(e.stage, EFFORT_STAGES)); inc(x.bySelector, code(e.selector, EFFORT_TURN_SELECTORS));
          inc(x.bySource, code(e.source, EFFORT_TURN_SOURCES)); inc(x.byCheck, code(e.check, EFFORT_TURN_CHECKS));
          if (e.rung !== null && e.rung !== undefined) inc(x.rung, action(e.rung));
          if (e.differs === true) x.differs += 1;
          if (e.collapsed === true) x.collapsed += 1;
        }
      }
      if (isObj(v.cache)) inc(cache, code(v.cache.state, CACHE_STATES));
      if ((dk === "turn_start" || dk === "turn_repick") && isObj(v.pick)) {
        inc(tiers.raw, code(v.pick.rawTier, TIERS));
        inc(tiers.resolved, code(v.pick.resolvedTier, TIERS));
        if (Array.isArray(v.pick.flags) && v.pick.flags.includes("quick_question_cap_would_floor")) tiers.quickQuestionCapWouldFloor += 1;
      }
      if (dk === "turn_repick" && committed) { if (v.trigger === "compaction") repicks.compaction += 1; else repicks.cold += 1; }
      if (kind === "compaction_shadow") repicks.compactionShadow += 1;
      if (v.proposed !== null && v.proposed !== undefined) inc(actions.proposed, action(v.proposed));
      const apply = superseded || !(committed || effective) ? "none" : isObj(v.apply) ? code(v.apply.kind, APPLY_KINDS) : "other";
      if (apply !== "none") inc(actions.applyOutcomes, apply);
      if (apply === "applied") { actions.switches += 1; inc(actions.switchesByReason, reason); inc(actions.switchedTo, action(v.proposed)); }
      if (isObj(v.message) && !channel) {
        const inForce = actionOfTriple(r.actions?.applied);
        inc(actions.inForce, inForce);
        inc(tiers.inForce, tierOf(inForce));
      }
      if (isObj(v.hold)) inc(holds.byKind, code(v.hold.kind, HOLD_KINDS));
      if (reason === "user_hold") holds.userHoldTurns += 1;
      if (dk === "turn_start" && committed && isObj(v.task) && isObj(v.task.oneTurn)) { oneTurnCheap.uses += 1; inc(oneTurnCheap.byReason, code(v.task.oneTurn.reason, ONE_TURN_REASONS)); }
      if (reason === "one_turn_return") oneTurnCheap.returns += 1;
      if (isObj(v.default)) inc(jev.defaultWhy, code(v.default.why, UNAVAILABLE_WHYS));
      if (isObj(v.jev)) {
        const calls = num(v.jev.calls) ?? 0, ok = num(v.jev.ok) ?? 0;
        if (calls > 0) { jev.decisionsAsked += 1; if (ok === 0) jev.decisionsAllUnavailable += 1; const dm = num(v.jev.decisionMs); if (dm !== null) decisionMs.push(dm); }
      }
      continue;
    }
    if (kind === "turn_default") {
      inc(turns.byKind, kind);
      jev.defaultRows += 1;
      continue;
    }
    if (kind === "gate") { inc(safety.gateVerdicts, code(r.verdict?.kind, GATE_VERDICTS)); continue; }
    if (kind === "hold") { safety.holdRows += 1; continue; }
    if (kind !== "control") continue;

    const name = code(r.control, CONTROLS);
    inc(controls, name);
    const d: Obj = isObj(r.detail) ? r.detail : {};
    switch (name) {
      case "user_feedback":
        if (d.kind === "good" || d.kind === "bad") feedback[d.kind as "good"] += 1;
        else if (d.kind === "outcome" && ["merged", "abandoned", "failed"].includes(d.outcome)) feedback[d.outcome as "merged"] += 1;
        if (d.note !== null && d.note !== undefined) feedback.withNote += 1;
        break;
      case "pin": if (d.scope === "session_and_subagents") userControls.pin += 1; else userControls.use += 1; break;
      case "unpin": userControls.unpin += 1; break;
      case "user_select": inc(userControls.manualSelections, code(d.source, SELECTION_SOURCES)); break;
      case "user_select_released": userControls.selectionReleased += 1; break;
      case "rollback_v6next": userControls.rollbackV6next += 1; break;
      case "pin_subagents": sa.pinSubagents.calls += 1; sa.pinSubagents.briefs += Array.isArray(d.briefs) ? d.briefs.length : 0; break;
      case "subagent_start": if (SUBAGENT_START_SCHEMAS.includes(d.schema)) subagentStart(d); break;
      case "subagent_result": subagentResult(d); break;
      case "subagent_guard": inc(sa.guardRows, guardKey(d)); break;
      case "subagent_shadow": sa.shadowRows += 1; break;
      case "user_pin_jev":
        userPinJev.rows += 1;
        inc(userPinJev.bySource, code(d.source, PIN_ROW_SOURCES)); inc(userPinJev.byStatus, code(d.status, PIN_ROW_STATUSES)); inc(userPinJev.byOrigin, code(d.origin, PIN_ROW_ORIGINS));
        break;
      case "liveab_session_summary": {
        summaries += 1;
        const c = num(d.cardUsd), p = num(d.sessionUsd), u = num(d.cardUnknownCalls);
        if (c !== null) parentCard += c;
        if (p !== null) phiNominal += p;
        if (u !== null) parentCardUnknown += u;
        break;
      }
      default: break;
    }
  }

  const sortedDays = [...days].sort();
  sa.results.cardUsd = usd(sa.results.cardUsd);
  sa.results.phiUsd = usd(sa.results.phiUsd);
  return {
    schema: PHIR_REPORT_SCHEMA,
    generatedDay: o.generatedDay,
    log: { lines: rows.length + o.invalidLines, invalidLines: o.invalidLines, unknownRows, rowsByKind, armIds, controls },
    period: { firstDay: sortedDays[0] ?? null, lastDay: sortedDays.at(-1) ?? null, activeDays: sortedDays.length },
    sessions: { count: sessions.size, tasks, userTurns },
    turns, userChannel, tiers, actions, holds, oneTurnCheap,
    jev: { ...jev, usd: usd(jev.usd), latencyMs: { p50: pct(lat, 0.5), p95: pct(lat, 0.95), max: lat.length === 0 ? null : Math.round(Math.max(...lat)) },
      decisionMs: { p50: pct(decisionMs, 0.5), p95: pct(decisionMs, 0.95) } },
    cache, repicks,
    freshSessionHint: { ...freshSessionHint, estSavingPerCallUsd: usd(freshSessionHint.estSavingPerCallUsd) },
    userPinJev,
    subagents: sa,
    effort,
    feedback, userControls, safety,
    // Parent card $ is logged only in session summary rows (live A/B arms); without them it is unknown (null), not 0.
    cost: { parentCardUsd: summaries === 0 ? null : usd(parentCard), parentCardUnknownCalls: parentCardUnknown, phiNominalUsd: summaries === 0 ? null : usd(phiNominal),
      subagentCardUsd: subCardRuns === 0 ? null : sa.results.cardUsd, jevUsd: jev.costUnknownCalls > lateSettled ? null : usd(jev.usd) },
  };
}

// ---------------------------------------------------------------- allow-list

const ACTION_KEY = (k: string): boolean => k === "unknown" || k === "other" || KNOWN_LINES.has(k)
  || (/^[^@]+@[a-z]+$/.test(k) && KNOWN_LINES.has(k.split("@")[0]!) && (EFFORTS as readonly string[]).includes(k.split("@")[1]!));
const LINE_KEY = (k: string): boolean => k === "unknown" || k === "other" || KNOWN_LINES.has(k);
const IN = (s: KeySet) => (k: string): boolean => s.has(k);
const PAIR = (a: KeySet, b: KeySet) => (k: string): boolean => { const p = k.split(":"); return p.length === 2 && a.has(p[0]!) && b.has(p[1]!); };
const GUARD_KEY = (k: string): boolean => { const p = k.split(":"); return p.length === 3 && GUARD_NAMES.has(p[0]!) && GUARD_CODES.has(p[1]!) && GUARD_ACTIONS.has(p[2]!); };

/** Every count map the report may contain, with the closed key set its keys must come from. */
export const REPORT_MAPS: Readonly<Record<string, (key: string) => boolean>> = Object.freeze({
  "log.rowsByKind": IN(ROW_KINDS), "log.armIds": IN(ARM_IDS), "log.controls": IN(CONTROLS),
  "turns.byKind": IN(ROW_KINDS), "turns.byReason": IN(TURN_REASONS), "turns.relation": IN(RELATIONS), "turns.relationSource": IN(RELATION_SOURCES), "turns.involvesCode": PAIR(CODE_VALUES, CODE_SOURCES),
  "tiers.raw": IN(TIERS), "tiers.resolved": IN(TIERS), "tiers.inForce": IN(TIERS_IN_FORCE),
  "actions.proposed": ACTION_KEY, "actions.applyOutcomes": IN(APPLY_KINDS), "actions.switchesByReason": IN(TURN_REASONS), "actions.switchedTo": ACTION_KEY, "actions.inForce": ACTION_KEY,
  "holds.byKind": IN(HOLD_KINDS), "oneTurnCheap.byReason": IN(ONE_TURN_REASONS),
  "userChannel.byPhase": IN(CHANNEL_PHASES), "userChannel.byDecisionKind": IN(CHANNEL_DECISION_KINDS),
  "jev.byRowKind": IN(ROW_KINDS), "jev.defaultWhy": IN(UNAVAILABLE_WHYS), "jev.outcomes": IN(JEV_OUTCOMES),
  cache: IN(CACHE_STATES),
  "subagents.byRole": IN(ROLES), "subagents.byTier": IN(TIERS), "subagents.byRoleTier": PAIR(ROLES, TIERS), "subagents.requestedLine": LINE_KEY,
  "subagents.proposedAction": ACTION_KEY, "subagents.appliedAction": ACTION_KEY, "subagents.reasons": IN(BRIEF_REASONS), "subagents.authorityBasis": IN(AUTHORITY_BASES),
  "subagents.authorityEffective": IN(AUTHORITIES), "subagents.jevStatus": IN(SUBAGENT_JEV_STATUSES), "subagents.userNamedTier": IN(USER_NAMED_TIERS), "subagents.parentTier": IN(USER_NAMED_TIERS),
  "subagents.pinDetector.revision": IN(PIN_DETECTOR_REVISIONS), "subagents.pinDetector.defaultWhy": IN(PIN_DEFAULT_WHYS), "subagents.pin": IN(PINS),
  "turns.reassessDirection": IN(REASSESS_DIRECTIONS), "turns.reassessSource": IN(REASSESS_SOURCES), "turns.reassessBasis": IN(REASSESS_BASES), "turns.reassessDownEnabled": IN(YES_NO),
  "freshSessionHint.contextTokens": IN(CONTEXT_BUCKETS),
  "userPinJev.bySource": IN(PIN_ROW_SOURCES), "userPinJev.byStatus": IN(PIN_ROW_STATUSES), "userPinJev.byOrigin": IN(PIN_ROW_ORIGINS), "subagents.guards": GUARD_KEY, "subagents.guardRows": GUARD_KEY,
  "subagents.results.byStatus": IN(RUN_STATUSES), "subagents.results.servedLine": LINE_KEY,
  "effort.turns.byMode": IN(EFFORT_MODES), "effort.turns.byStage": IN(EFFORT_STAGES), "effort.turns.bySelector": IN(EFFORT_TURN_SELECTORS), "effort.turns.bySource": IN(EFFORT_TURN_SOURCES),
  "effort.turns.byCheck": IN(EFFORT_TURN_CHECKS), "effort.turns.rung": ACTION_KEY, "effort.turns.errors": IN(EFFORT_ERROR_CODES), "effort.subagents.errors": IN(EFFORT_ERROR_CODES),
  "effort.subagents.byMode": IN(EFFORT_MODES), "effort.subagents.byRole": IN(EFFORT_ROLES), "effort.subagents.bySelector": IN(EFFORT_SELECTORS), "effort.subagents.bySource": IN(EFFORT_SUB_SOURCES),
  "effort.subagents.byCheck": IN(EFFORT_SUB_CHECKS), "effort.subagents.rung": ACTION_KEY,
  "userControls.manualSelections": IN(SELECTION_SOURCES), "safety.gateVerdicts": IN(GATE_VERDICTS),
});
/**
 * Every scalar field the report may contain. Leaves are numbers or null, except `schema` (the constant) and the day
 * fields (YYYY-MM-DD or null). Count maps are listed in REPORT_MAPS.
 */
export const REPORT_ALLOWED_PATHS: readonly string[] = Object.freeze([
  "schema", "generatedDay",
  "log.lines", "log.invalidLines", "log.unknownRows",
  "period.firstDay", "period.lastDay", "period.activeDays",
  "sessions.count", "sessions.tasks", "sessions.userTurns", "userChannel.rows", "userChannel.committed", "userChannel.superseded", "userChannel.effective",
  "turns.relationCorrections", "turns.codeFloorApplied", "turns.codeWouldFloor", "tiers.quickQuestionCapWouldFloor",
  "freshSessionHint.rows", "freshSessionHint.wouldSuggest", "freshSessionHint.estSavingPerCallUsd", "freshSessionHint.estSavingUnknown",
  "userPinJev.rows", "subagents.pinDetector.messages.jev", "subagents.pinDetector.messages.twin", "subagents.pinDetector.messages.failsafe",
  "actions.switches", "holds.userHoldTurns", "oneTurnCheap.uses", "oneTurnCheap.returns",
  "jev.calls", "jev.ok", "jev.unavailable", "jev.decisionsAsked", "jev.decisionsAllUnavailable", "jev.defaultRows", "jev.usd", "jev.costUnknownCalls",
  "jev.latencyMs.p50", "jev.latencyMs.p95", "jev.latencyMs.max", "jev.decisionMs.p50", "jev.decisionMs.p95",
  "repicks.cold", "repicks.compaction", "repicks.compactionShadow",
  "subagents.starts", "subagents.shadowOnly", "subagents.userNamedModelPresent", "subagents.overrides", "subagents.downgrades", "subagents.notesShown", "subagents.shadowRows",
  "subagents.results.runs", "subagents.results.cardUsd", "subagents.results.cardUnknownRuns", "subagents.results.phiUsd",
  "subagents.pinSubagents.calls", "subagents.pinSubagents.briefs",
  "feedback.good", "feedback.bad", "feedback.merged", "feedback.abandoned", "feedback.failed", "feedback.withNote",
  "userControls.use", "userControls.pin", "userControls.unpin", "userControls.selectionReleased", "userControls.rollbackV6next",
  "safety.holdRows",
  "effort.turns.rows", "effort.turns.differs", "effort.turns.collapsed", "effort.subagents.rows", "effort.subagents.differs", "effort.subagents.collapsed",
  "cost.parentCardUsd", "cost.parentCardUnknownCalls", "cost.phiNominalUsd", "cost.subagentCardUsd", "cost.jevUsd",
]);
const DAY_FIELDS = new Set(["generatedDay", "period.firstDay", "period.lastDay"]);
const EXACT = new Set(REPORT_ALLOWED_PATHS);
const MAP_PATHS = Object.keys(REPORT_MAPS);

/** Paths in a report that are not allow-listed, map keys outside their closed set, or leaves of the wrong type; [] when clean. */
export function allowListViolations(report: unknown): string[] {
  const bad: string[] = [];
  const leafOk = (path: string, v: unknown): boolean => {
    if (path === "schema") return v === PHIR_REPORT_SCHEMA;
    if (DAY_FIELDS.has(path)) return v === null || (typeof v === "string" && DAY.test(v));
    return v === null || (typeof v === "number" && Number.isFinite(v));
  };
  const walk = (v: unknown, path: string): void => {
    const keyOk = REPORT_MAPS[path];
    if (keyOk !== undefined) {
      if (!isObj(v)) { bad.push(path); return; }
      for (const [k, x] of Object.entries(v)) if (!keyOk(k) || typeof x !== "number" || !Number.isFinite(x)) bad.push(`${path}.${k}`);
      return;
    }
    if (EXACT.has(path)) { if (!leafOk(path, v)) bad.push(path); return; }
    if (isObj(v) && [...EXACT, ...MAP_PATHS].some((p) => path === "" || p.startsWith(`${path}.`))) {
      for (const [k, x] of Object.entries(v)) walk(x, path === "" ? k : `${path}.${k}`);
      return;
    }
    bad.push(path === "" ? "(root)" : path);
  };
  walk(report, "");
  return bad;
}

// ---------------------------------------------------------------- human summary

const top = (m: Counts, n = 4): string => {
  const e = Object.entries(m).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return e.length === 0 ? "none" : e.slice(0, n).map(([k, v]) => `${k} ${v}`).join(", ");
};
const money = (x: number | null): string => (x === null ? "unknown" : `$${x.toFixed(2)}`);

export function summaryText(r: Obj): string {
  const j = r.jev, s = r.subagents, f = r.feedback, u = r.userControls;
  const avail = j.calls === 0 ? "no calls" : `${((100 * j.ok) / j.calls).toFixed(1)}% ok of ${j.calls} calls (${top(j.byRowKind)})`;
  return [
    `phir report (${r.schema}) — ${r.period.firstDay ?? "no rows"}${r.period.lastDay !== r.period.firstDay ? ` to ${r.period.lastDay}` : ""}, ${r.period.activeDays} active day(s)`,
    `sessions ${r.sessions.count}, tasks ${r.sessions.tasks}, user turns ${r.sessions.userTurns}; relation: ${top(r.turns.relation)}`,
    `Jev tier (raw): ${top(r.tiers.raw)}; after floors: ${top(r.tiers.resolved)}; model in force: ${top(r.tiers.inForce)}`,
    `model switches ${r.actions.switches} (${top(r.actions.switchesByReason)}); holds: ${top(r.holds.byKind)}; one-turn cheap ${r.oneTurnCheap.uses}`,
    `Jev: ${avail}; turn latency p50 ${j.latencyMs.p50 ?? "-"} ms, p95 ${j.latencyMs.p95 ?? "-"} ms; defaults used ${j.defaultRows}`,
    `cache: ${top(r.cache)}`,
    `sub-agents: ${s.starts} briefs routed (${top(s.byRole)}); overrides ${s.overrides}, downgrades ${s.downgrades}; results ${s.results.runs} (${top(s.results.byStatus)})`,
    `feedback: good ${f.good}, bad ${f.bad}, outcome merged ${f.merged} / abandoned ${f.abandoned} / failed ${f.failed}`,
    `your controls: /router use ${u.use}, pin ${u.pin}, unpin ${u.unpin}, /model or Ctrl+P ${Object.values(u.manualSelections as Counts).reduce((a, b) => a + b, 0)}, PHI_ROUTER_V7=off ${u.rollbackV6next}`,
    `card $: main thread ${money(r.cost.parentCardUsd)}, sub-agents ${money(r.cost.subagentCardUsd)}, classifier ${r.cost.jevUsd === null ? `$unknown (${r.jev.costUnknownCalls} calls without a price)` : `$${r.cost.jevUsd.toFixed(4)}`}`,
    `rows ${r.log.lines} (${r.log.invalidLines} unreadable, ${r.log.unknownRows} of unknown kind)`,
  ].join("\n");
}

// ---------------------------------------------------------------- CLI

function args(argv: readonly string[]): { log?: string; out?: string } {
  const o: { log?: string; out?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") { console.log("usage: node scripts/phir-report.ts [--log <decisions.jsonl>] [--out <report.json>]"); process.exit(0); }
    const m = /^--(log|out)(?:=(.*))?$/.exec(a);
    if (m === null) throw new Error(`unknown argument: ${a}`);
    const val = m[2] ?? argv[++i];
    if (val === undefined || val === "") throw new Error(`--${m[1]} needs a value`);
    o[m[1] as "log" | "out"] = val;
  }
  return o;
}
const expand = (p: string): string => resolve(p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

/** Read the log, build and check the report, write it (0600); returns the summary text and the output path. */
export function writePhirReport(a: { log?: string; out?: string } = {}): { readonly summary: string; readonly out: string } {
  const state = join(homedir(), ".local/state/phi-router/v7");
  const log = a.log === undefined ? join(state, "decisions.jsonl") : expand(a.log);
  if (!existsSync(log)) throw new Error(`decision log not found: ${log} (run router v7 first: /auto on, or pass --log)`);
  const rows: unknown[] = [];
  let invalid = 0;
  for (const l of readFileSync(log, "utf8").split("\n")) {
    if (l.trim() === "") continue;
    try { rows.push(JSON.parse(l)); } catch { invalid += 1; }
  }
  const day = new Date().toISOString().slice(0, 10);
  const report = phirReport(rows, { invalidLines: invalid, generatedDay: day });
  const bad = allowListViolations(report);
  if (bad.length > 0) throw new Error(`report refused (fields outside the allow-list): ${bad.join(", ")}`);
  const out = a.out === undefined ? join(state, "reports", `phir-report-${day}.json`) : expand(a.out);
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  chmodSync(out, 0o600);
  return { summary: summaryText(report), out };
}

function main(argv: readonly string[]): void {
  const { summary, out } = writePhirReport(args(argv));
  console.log(summary);
  console.log(`\nwrote ${out}`);
  console.log("It holds counts only (no message text, names, paths or ids). Look it over, then send the file to Andrew over internal channels.");
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(`phir-report: ${(error as Error).message}`); process.exit(1); }
}
