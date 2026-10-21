/**
 * Router v7 `subagent_start` detail contract (docs/spec/router-v7.md §v7.8.7; schema v2 since slice S6): the schema id, the
 * closed brief-reason set, the authority bases and the fail-closed shape check that parse.ts runs on every v7 subagent_start
 * row. A leaf (imports v7-types.ts only), so the decision-log parser does not pull in the sub-agent policy's import closure.
 */

import { V7_EFFORT_REVISION, V7_EFFORT_SELECTORS, V7_EFFORT_SUBAGENT_ROLES, V7_TIERS } from "./v7-types.ts";

/**
 * v5 (main-thread floor lift 2026-10-13): + parentTier — the parent's action tier when `applied` is `unknown` (the child
 * inherits a model the router did not write, possibly below the sub-agent floor), null otherwise.
 * v4 (Jev pin detector 2026-10-13): + `pinDetector` {revision, jev, twin, failsafe message counts, defaultWhy} and the reason
 * `pinned_by_user_default` (an unnamed brief that took the user's sub-agent model, created only by a Jev-decided message).
 * v3 (S6 review fixes 2026-10-13): + userNamedModelPresent and userNamedTier (log only; no reason applies a user-named model to
 * an unnamed brief — the short-lived pinned_by_user_default was withdrawn before any row was written). v2 (slice S6): + authority (declared / effective / basis), brief chars
 * and name digest, the router-authority counterfactual, Jev status. v2, v3 and v4 rows still validate.
 */
export const V7_SUBAGENT_START_SCHEMA = "router_v7_subagent_start/v5" as const;
/**
 * v6 (effort ladders 2026-10-15, §v7.5.3): v5 + `effort` — written only when params.v7.effort is present (log or apply), so
 * an arm without the section keeps writing v5 rows.
 */
export const V7_SUBAGENT_START_SCHEMA_V6 = "router_v7_subagent_start/v6" as const;
export const V7_SUBAGENT_START_SCHEMAS = ["router_v7_subagent_start/v2", "router_v7_subagent_start/v3", "router_v7_subagent_start/v4", V7_SUBAGENT_START_SCHEMA, V7_SUBAGENT_START_SCHEMA_V6] as const;
/** v6 effort.check (effort-ladder.ts RungCheck). */
export const V7_EFFORT_RUNG_CHECKS = ["ok", "rung_unsupported", "registry_unknown", "not_primary"] as const;
/** Why the Jev detector's sub-agent default does or does not apply (v4 `pinDetector.defaultWhy`; user-pin-jev.ts DefaultWhy). */
/** v4 pinDetector.revision: the lexical detector alone, or the Jev detector (v1 rows from the first smoke; v2 live). */
export const V7_PIN_DETECTOR_REVISIONS: readonly string[] = Object.freeze(["user-pin/v1", "user-pin-jev/v1", "user-pin-jev/v2"]);
export const V7_PIN_DEFAULT_WHYS = ["none", "applies", "withdrawn_by_later_message", "withdrawn_non_jev_message", "withdrawn_excluded", "several_models"] as const;
/** `not_applicable`: the arm declares respect_brief, so no gate is consulted (S6 review fix S4). */
export const V7_AUTHORITY_BASES = ["q11_pass", "user_override_2026-10-13", "none", "not_applicable"] as const;
/** Control rows of the S6 hook (S6 review fixes S1 / S2): a partial row write withdrawn, a wave's calls not on any row, late Jev answers. */
export const V7_SUBAGENT_START_WITHDRAWN_CONTROL = "subagent_start_withdrawn" as const;
export const V7_SUBAGENT_WAVE_UNSETTLED_CONTROL = "subagent_wave_unsettled" as const;
export const V7_JEV_LATE_CONTROL = "jev_late" as const;
export const V7_SUBAGENT_ACCOUNTING_CONTROLS = [V7_SUBAGENT_START_WITHDRAWN_CONTROL, V7_SUBAGENT_WAVE_UNSETTLED_CONTROL, V7_JEV_LATE_CONTROL] as const;
/** subagent-policy.ts BriefReason (closed set; subagent-v7-rows.ts checks the two agree at compile time). */
export const V7_SUBAGENT_BRIEF_REASONS = [
  "routed_unnamed", "hint_overridden", "hint_kept_cheaper", "no_raise_unknown", "same_as_hint", "review_not_downgraded", "reviewer_floor", "tier_floor_pre_validation",
  "held_explicit_model", "held_agent_model", "hint_unknown", "pinned_by_command", "pinned_by_user", "pinned_by_selection", "pin_unknown", "user_excluded",
  "user_excluded_no_alternative", "invalid_model_ref", "registry_unavailable", "no_valid_action", "pinned_by_user_default",
] as const;
type BriefReason = (typeof V7_SUBAGENT_BRIEF_REASONS)[number];
const REASONS: readonly string[] = V7_SUBAGENT_BRIEF_REASONS;
const ID = /^[^\s]{1,200}$/;

/** Fail-closed shape check of a v7 subagent_start detail (exact keys, closed reason set, identifier-like refs). Null when valid. */
export function v7SubagentStartShapeError(raw: unknown): string | null {
  const keys = ["schema", "childKey", "index", "mode", "shadowOnly", "role", "tier", "tierSource", "rung", "steps", "facets", "requested", "hint", "proposed", "applied",
    "wouldApply", "reason", "pin", "comparison", "guards", "noteShown", "jevCallIds", "served", "authority", "authorityBasis", "underRouter", "briefChars", "nameDigest", "agentNamed", "jev",
    "userNamedModelPresent", "userNamedTier", "pinDetector", "parentTier"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "not an object";
  const o = raw as Record<string, unknown>;
  const v2 = o.schema === V7_SUBAGENT_START_SCHEMAS[0];
  const v3 = o.schema === V7_SUBAGENT_START_SCHEMAS[1];
  const v6 = o.schema === V7_SUBAGENT_START_SCHEMA_V6;
  const v5 = o.schema === V7_SUBAGENT_START_SCHEMA || v6;
  if (v6) keys.push("effort");
  if (!v5) keys.splice(-1, 1);
  if (v2) keys.splice(-3, 3);
  if (v3) keys.splice(-1, 1);
  if ((v2 || v3) && o.reason === "pinned_by_user_default") return "reason";
  for (const k of Object.keys(o)) if (!keys.includes(k)) return `unknown key ${k}`;
  for (const k of keys) if (!Object.hasOwn(o, k)) return `missing ${k}`;
  if (!(V7_SUBAGENT_START_SCHEMAS as readonly unknown[]).includes(o.schema)) return "schema";
  if (typeof o.childKey !== "string" || !/^[^\s#]{1,200}#\d+$/.test(o.childKey)) return "childKey";
  if (!Number.isInteger(o.index)) return "index";
  if (!["single", "parallel", "chain"].includes(o.mode as string)) return "mode";
  if (typeof o.shadowOnly !== "boolean" || typeof o.noteShown !== "boolean") return "flags";
  if (!["explore", "implement", "review"].includes(o.role as string)) return "role";
  if (!(V7_TIERS as readonly unknown[]).includes(o.tier)) return "tier";
  if (!REASONS.includes(o.reason as BriefReason)) return "reason";
  for (const k of ["requested", "applied", "wouldApply", "pin", "tierSource", "rung"]) if (typeof o[k] !== "string" || !ID.test(o[k] as string)) return k;
  if (o.proposed !== null && (typeof o.proposed !== "string" || !ID.test(o.proposed))) return "proposed";
  if (!Array.isArray(o.steps) || !o.steps.every((s) => typeof s === "string" && ID.test(s))) return "steps";
  if (!Array.isArray(o.jevCallIds) || !o.jevCallIds.every((s) => typeof s === "string" && ID.test(s))) return "jevCallIds";
  const s = o.served as Record<string, unknown> | null;
  if (s?.model !== "unknown" || s?.effort !== "unknown" || Object.keys(s).length !== 2) return "served";
  if (!(V7_AUTHORITY_BASES as readonly unknown[]).includes(o.authorityBasis)) return "authorityBasis";
  const a = o.authority as Record<string, unknown> | null;
  if (a === null || typeof a !== "object" || a.basis !== o.authorityBasis || !["router", "respect_brief"].includes(a.declared as string) || !["router", "respect_brief"].includes(a.effective as string)
    || (a.gateWhy !== null && typeof a.gateWhy !== "string") || Object.keys(a).length !== 4) return "authority";
  if (o.underRouter !== null) {
    const u = o.underRouter as Record<string, unknown>;
    if (typeof u !== "object" || !REASONS.includes(u.reason as BriefReason) || typeof u.wouldApply !== "string" || !ID.test(u.wouldApply) || Object.keys(u).length !== 2) return "underRouter";
  }
  if (!Number.isInteger(o.briefChars) || (o.briefChars as number) < 0) return "briefChars";
  if (o.nameDigest !== null && (typeof o.nameDigest !== "string" || !/^sha256:[0-9a-f]{16}$/.test(o.nameDigest))) return "nameDigest";
  if (typeof o.agentNamed !== "boolean") return "agentNamed";
  if (!v2 && typeof o.userNamedModelPresent !== "boolean") return "userNamedModelPresent";
  if (!v2 && o.userNamedTier !== null && !([...V7_TIERS, "unknown"] as readonly unknown[]).includes(o.userNamedTier)) return "userNamedTier";
  if (!v2 && !v3) {
    const p = o.pinDetector as Record<string, unknown> | null;
    if (p === null || typeof p !== "object" || Array.isArray(p) || Object.keys(p).length !== 5 || !V7_PIN_DETECTOR_REVISIONS.includes(p.revision as string)
      || !["jev", "twin", "failsafe"].every((k) => Number.isInteger(p[k]) && (p[k] as number) >= 0)
      || (p.defaultWhy !== null && !(V7_PIN_DEFAULT_WHYS as readonly unknown[]).includes(p.defaultWhy))) return "pinDetector";
    // the lexical detector alone has no per-message sources and no default
    if (p.revision === "user-pin/v1" && (p.jev !== 0 || p.twin !== 0 || p.failsafe !== 0 || p.defaultWhy !== null)) return "pinDetector";
    // only the Jev detector creates a sub-agent default
    if (o.reason === "pinned_by_user_default" && (p.revision === "user-pin/v1" || p.defaultWhy !== "applies")) return "pinDetector";
  }
  if (v5 && (o.applied === "unknown" ? !([...V7_TIERS, "unknown"] as readonly unknown[]).includes(o.parentTier) : o.parentTier !== null)) return "parentTier";
  const j = o.jev as Record<string, unknown> | null;
  if (j === null || typeof j !== "object" || !["ok", "partial", "unavailable", "off", "egress_refused"].includes(j.status as string) || Object.keys(j).length !== 2) return "jev";
  if (v6) { const why = effortShapeError(o.effort); if (why !== null) return `effort.${why}`; }
  return null;
}

/** v6 `effort` block (§v7.5.3 Rows): identifiers, closed sets and the ladder's own invariants (rung on the ladder, collapsed = one rung). */
function effortShapeError(raw: unknown): string | null {
  const keys = ["revision", "mode", "role", "selector", "source", "ladder", "anchor", "rung", "collapsed", "check", "wouldApply", "reason", "baseline", "differs"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "not an object";
  const e = raw as Record<string, unknown>;
  if (Object.hasOwn(e, "error")) {
    // the extra (logging) runs threw: a closed code only, the plan is untouched
    if (Object.keys(e).length !== 3 || e.revision !== V7_EFFORT_REVISION || (e.mode !== "log" && e.mode !== "apply") || e.error !== "ladder_error") return "error";
    return null;
  }
  for (const k of Object.keys(e)) if (!keys.includes(k)) return `unknown key ${k}`;
  for (const k of keys) if (!Object.hasOwn(e, k)) return `missing ${k}`;
  if (e.revision !== V7_EFFORT_REVISION) return "revision";
  if (e.mode !== "log" && e.mode !== "apply") return "mode";
  if (!(V7_EFFORT_SUBAGENT_ROLES as readonly unknown[]).includes(e.role)) return "role";
  if (!(V7_EFFORT_SELECTORS as readonly unknown[]).includes(e.selector)) return "selector";
  if (e.source !== "jev" && e.source !== "twin") return "source";
  if (!Array.isArray(e.ladder) || e.ladder.length === 0 || !e.ladder.every((x) => typeof x === "string" && ID.test(x))) return "ladder";
  if (typeof e.anchor !== "string" || !e.ladder.includes(e.anchor)) return "anchor";
  if (typeof e.rung !== "string" || !e.ladder.includes(e.rung)) return "rung";
  if (typeof e.collapsed !== "boolean" || (e.collapsed && e.ladder.length !== 1)) return "collapsed";
  if (!(V7_EFFORT_RUNG_CHECKS as readonly unknown[]).includes(e.check) || (e.check !== "ok" && e.rung !== e.anchor)) return "check";
  if (typeof e.wouldApply !== "string" || !ID.test(e.wouldApply)) return "wouldApply";
  if (!REASONS.includes(e.reason as BriefReason)) return "reason";
  const b = e.baseline as Record<string, unknown> | null;
  if (b === null || typeof b !== "object" || Object.keys(b).length !== 2 || typeof b.wouldApply !== "string" || !ID.test(b.wouldApply) || !REASONS.includes(b.reason as BriefReason)) return "baseline";
  if (typeof e.differs !== "boolean" || e.differs !== (e.wouldApply !== b.wouldApply)) return "differs";
  return null;
}


/**
 * Fail-closed shape check of the S6 accounting control rows (exact keys; identifiers only, no text):
 * `subagent_start_withdrawn` {toolCallId, indices, why} — start rows written for a call whose remaining rows failed, so
 * the call ran as written and those rows' applied claims are void; `subagent_wave_unsettled` {toolCallId, why, calls} —
 * Jev calls of a wave that ride no start row; `jev_late` {toolCallId, source, calls} — answers that arrived after the
 * wave deadline (their spend). The calls themselves ride the row's `jevCalls` (count = `calls`).
 */
export function v7SubagentAccountingShapeError(control: string, raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "not an object";
  const o = raw as Record<string, unknown>;
  const keys = control === V7_SUBAGENT_START_WITHDRAWN_CONTROL ? ["toolCallId", "indices", "why"] : control === V7_SUBAGENT_WAVE_UNSETTLED_CONTROL ? ["toolCallId", "why", "calls"]
    : control === V7_JEV_LATE_CONTROL ? ["toolCallId", "source", "calls"] : null;
  if (keys === null) return "control";
  if (Object.keys(o).length !== keys.length || !keys.every((k) => Object.hasOwn(o, k))) return "keys";
  if (typeof o.toolCallId !== "string" || !ID.test(o.toolCallId)) return "toolCallId";
  if (Object.hasOwn(o, "indices") && (!Array.isArray(o.indices) || !o.indices.every((i) => Number.isInteger(i) && (i as number) >= 0))) return "indices";
  if (Object.hasOwn(o, "why") && (typeof o.why !== "string" || !/^[a-z_]{1,64}$/.test(o.why))) return "why";
  if (Object.hasOwn(o, "source") && o.source !== "subagent_wave" && o.source !== "user_pin") return "source";
  if (Object.hasOwn(o, "calls") && (!Number.isInteger(o.calls) || (o.calls as number) < 0)) return "calls";
  return null;
}
