/**
 * Sub-agent shadow routing (params.v6.subagentShadow): what the router would pick for one delegated brief next to the pick
 * actually requested (the dispatch skill's explicit model, a named agent's model, or the parent's model), as a text-free
 * `subagent_shadow` record. Never applied. Pure: no Phi, no I/O; Jev recognition is passed in already resolved.
 */

import type { ExactAction } from "../contracts/core.ts";
import { formatActionSpec } from "../catalogue/selectable.ts";
import type { JevCallLog } from "./types.ts";
import { routeSubagentBrief, type SubagentBrief, type SubagentMode, type SubagentRouteDecision } from "./subagent-routing.ts";
import type { TraitMap, WideRecognition } from "./wide-recognition.ts";
import { resolveWideStart, type WideStart } from "./wide-start.ts";
import type { WideTypesBundle, WideTypesParams } from "./wide-types.ts";
import { unknown } from "../contracts/core.ts";
import {
  SUBAGENT_SHADOW_REVISION, SUBAGENT_SHADOW_SCHEMA, type SubagentBriefFeatures, type SubagentJevStatus, type SubagentPick, type SubagentRelation,
  type SubagentShadowDetail, type SubagentSkillSource,
} from "./subagent-shadow-types.ts";

export const EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Phi `--model` argument as written (`provider/model:level`, `provider/model`, `model:level`, `model`; `@level` also read) → identities;
 * a missing provider or level stays null (Phi resolves them at spawn; the run record reports what it applied).
 */
export function parseSkillModel(spec: string): Omit<SubagentPick, "tier"> {
  const s = spec.trim();
  const slash = s.indexOf("/");
  const providerId = slash > 0 ? s.slice(0, slash) : null;
  let rest = slash > 0 ? s.slice(slash + 1) : s;
  let effort: string | null = null;
  const sep = Math.max(rest.lastIndexOf(":"), rest.lastIndexOf("@"));
  if (sep > 0 && (EFFORT_ORDER as readonly string[]).includes(rest.slice(sep + 1))) { effort = rest.slice(sep + 1); rest = rest.slice(0, sep); }
  const modelId = rest === "" || /\s/.test(rest) ? null : rest;
  return { spec: /\s/.test(s) || s === "" ? null : s.slice(0, 200), providerId, modelId, effort };
}

/** Tier of an action in the bundle; with effort unknown, the model's tier only when all its members share one tier. */
export function tierOf(bundle: WideTypesBundle, providerId: string | null, modelId: string | null, effort: string | null): string | null {
  if (providerId === null || modelId === null) return null;
  const hits = bundle.tiers.tiers.filter((t) => t.members.some((m) => m.action.providerId === providerId && m.action.modelId === modelId && (effort === null || m.action.effort === effort)));
  return hits.length === 1 ? hits[0]!.id : null;
}

const rel = (a: number, b: number): SubagentRelation => (a < 0 || b < 0 ? "unknown" : a === b ? "same" : b > a ? "router_higher" : "router_lower");

/** Skill pick vs router pick: exact / same model (null when the skill's identity is incomplete), effort and tier relations. */
export function comparePicks(bundle: WideTypesBundle, skill: SubagentPick, router: ExactAction): SubagentShadowDetail["agreement"] {
  const sameModel = skill.providerId === null || skill.modelId === null ? (skill.modelId === null ? null : skill.modelId === router.modelId ? null : false)
    : skill.providerId === router.providerId && skill.modelId === router.modelId;
  const exact = sameModel === null ? null : !sameModel ? false : skill.effort === null ? null : skill.effort === router.effort;
  const order = bundle.tiers.tiers.map((t) => t.id);
  const routerTier = tierOf(bundle, router.providerId, router.modelId, router.effort);
  return Object.freeze({
    exact, sameModel,
    effort: skill.effort === null ? "unknown" : rel(EFFORT_ORDER.indexOf(skill.effort as never), EFFORT_ORDER.indexOf(router.effort as never)),
    tier: skill.tier === null || routerTier === null ? "unknown" : rel(order.indexOf(skill.tier), order.indexOf(routerTier)),
  });
}

/** Counts and flags only; nothing of the brief's wording is kept. */
export function briefFeatures(text: string, traits: TraitMap): SubagentBriefFeatures {
  const count = (re: RegExp) => (text.match(re) ?? []).length;
  return Object.freeze({
    chars: text.length, lines: text === "" ? 0 : text.split("\n").length, estTokens: Math.ceil(text.length / 3.5),
    codeBlocks: Math.floor(count(/```/g) / 2), pathTokens: count(/(?:^|[\s`'"(])(?:~|\.{1,2})?\/?[\w.-]+(?:\/[\w.-]+)+/g),
    urls: count(/https?:\/\/[^\s)]+/g), bulletLines: count(/^[ \t]*(?:[-*•]|\d+[.)])[ \t]+/gm),
    hasErrorTrace: /Traceback \(most recent call last\)|\b\w*(?:Error|Exception):|\bFAILED\b|\bpanic:/.test(text),
    traits: Object.freeze(Object.fromEntries(Object.entries(traits).map(([k, v]) => [k, Object.freeze({ value: v.value, source: v.source })]))),
  });
}

export interface ShadowRoute {
  readonly proposed: ExactAction;
  readonly start: WideStart;
  readonly traits: TraitMap;
  readonly recognition: "signals" | "jev";
  readonly signalsVia: string;
  readonly type: string | null;
  readonly domain: string | null;
  /** The deterministic sub-agent route (subagent-routing.ts), always computed: equals the subagent_start proposal. */
  readonly deterministic: SubagentRouteDecision;
}

/**
 * The router's pick for one brief: Jev's recognition when it answered (`recognition.jevStatus === "asked"`), else the
 * deterministic sub-agent route. Same start pipeline either way (resolveWideStart on the brief alone, no session context).
 */
export function shadowRouteBrief(brief: SubagentBrief, input: { readonly bundle: WideTypesBundle; readonly params: WideTypesParams; readonly recognition?: WideRecognition | null }): ShadowRoute {
  const det = routeSubagentBrief({ ...brief, model: null, agent: null }, { bundle: input.bundle, params: input.params });
  const signalsVia = /^[^:]+/.exec(det.recognitionEvidence)?.[0] ?? "signals";
  const rec = input.recognition ?? null;
  if (rec === null || rec.jevStatus !== "asked") {
    return Object.freeze({ proposed: det.proposed, start: det.start, traits: det.traits, recognition: "signals" as const, signalsVia,
      type: det.start.resolution.typeUsed ?? null, domain: det.start.domain, deterministic: det });
  }
  const start = resolveWideStart({ type: rec.decision.type, domain: rec.decision.domain, givenLabel: unknown("subagent brief: no benchmark label"), traits: rec.traits,
    estimatedTokens: Math.ceil(brief.task.length / 3.5), measured: input.bundle.preferences }, input.bundle, input.params);
  return Object.freeze({ proposed: start.resolution.action, start, traits: rec.traits, recognition: "jev" as const, signalsVia,
    type: start.resolution.typeUsed ?? null, domain: start.domain, deterministic: det });
}

export interface JevSummary { readonly status: SubagentJevStatus; readonly calls: number; readonly outcomes: readonly string[]; readonly costUsd: number; readonly unknownCostCalls: number; readonly latencyMs: number | null }

/** Per call: known costs summed, unknown ones counted (the total is never nulled). */
export function jevSummary(status: SubagentJevStatus, calls: readonly JevCallLog[]): JevSummary {
  return Object.freeze({
    status, calls: calls.length, outcomes: Object.freeze(calls.map((c) => c.outcome)),
    costUsd: calls.reduce((a, c) => a + (c.costUsd.state === "known" ? c.costUsd.value : 0), 0),
    unknownCostCalls: calls.filter((c) => c.costUsd.state !== "known").length,
    latencyMs: calls.length === 0 ? null : calls.reduce((a, c) => a + c.latencyMs, 0),
  });
}

export interface SubagentShadowInput {
  readonly bundle: WideTypesBundle;
  readonly brief: SubagentBrief;
  readonly mode: SubagentMode;
  readonly toolCallId: string;
  readonly parent: SubagentShadowDetail["parent"];
  /** Requested pick: explicit model / agent model / unknown agent / the parent's current action. */
  readonly skill: { readonly source: SubagentSkillSource; readonly spec: string | null };
  readonly route: ShadowRoute;
  readonly jev: JevSummary;
  readonly control: string | null;
  readonly computeMs: number;
}

export function buildSubagentShadowDetail(i: SubagentShadowInput): SubagentShadowDetail {
  const parsed = i.skill.spec === null ? { spec: null, providerId: null, modelId: null, effort: null } : parseSkillModel(i.skill.spec);
  const skill: SubagentPick = { ...parsed, tier: tierOf(i.bundle, parsed.providerId, parsed.modelId, parsed.effort) };
  const r = i.route;
  const a = r.proposed;
  const sel = r.start.selection;
  return Object.freeze({
    schema: SUBAGENT_SHADOW_SCHEMA, revision: SUBAGENT_SHADOW_REVISION, applied: false as const,
    parent: Object.freeze({ ...i.parent }),
    child: Object.freeze({ toolCallId: i.toolCallId, index: i.brief.index, mode: i.mode, childKey: `${i.toolCallId}#${i.brief.index}`, agentNamed: i.brief.agent !== null }),
    skill: Object.freeze({ ...skill, source: i.skill.source }),
    router: Object.freeze({
      spec: formatActionSpec(a), providerId: a.providerId, modelId: a.modelId, effort: a.effort, tier: tierOf(i.bundle, a.providerId, a.modelId, a.effort),
      startKey: r.start.startKey, via: r.start.resolution.via ?? "unknown", type: r.type, domain: r.domain, recognition: r.recognition, signalsVia: r.signalsVia,
      reason: `${r.recognition} ${r.start.resolution.via ?? "unknown"} ${r.start.startKey} → tier ${sel.tier} (${sel.via})${r.start.requirements.minTierBy !== null ? ` floor ${String(r.start.requirements.minTierBy)}` : ""}`.slice(0, 300),
    }),
    agreement: comparePicks(i.bundle, skill, a),
    features: briefFeatures(i.brief.task, r.traits),
    jev: Object.freeze({ ...i.jev, outcomes: [...i.jev.outcomes] }),
    control: i.control,
    computeMs: i.computeMs,
  });
}
