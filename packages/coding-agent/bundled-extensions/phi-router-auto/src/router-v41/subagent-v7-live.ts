/**
 * Router v7 slice S6 glue for the `subagent` tool_call hook (docs/spec/router-v7.md §v7.8): the sub-agent facet question
 * files (§v7.8.2 step 3, exact spec text), the per-wave Jev requests (Q-TIER rotations + the listed facets per brief, one
 * question per request, every brief of the call under one deadline, at most `subagents.jevConcurrency` in flight), the
 * effective authority under the Q11 gate, the plan + guards, the rollback env switch, the settled-run row detail and the
 * guidance paragraph. Pure except the facet-file read (bytes passed in) and Jev (the client passed in).
 */

import { createHash } from "node:crypto";

import type { JevCallResult, JevClient, JevStateValue, PublicBenchmarkState } from "../layers/jev/client.ts";
import { jevCallLog } from "./decision-log.ts";
import { tagJevInput } from "../layers/jev/client.ts";
import { cardCallUsd, type ColdpointCard } from "./coldpoint-shadow.ts";
import { harvestDelta, resultCheckGuard, zeroToolGuard, type GitSnapshot, type GuardOutcome } from "./subagent-guards.ts";
import {
  parseV7SubagentCall, planSubagentToolCall, V7_SUBAGENT_GUIDANCE,
  type BriefDecision, type BriefJevAnswers, type FacetAnswerIn, type SubagentFacet, type SubagentPlan, type SubagentPolicyContext, type V7Brief,
} from "./subagent-policy.ts";
import { guardSubagentPlan, type DispatchGuardInputs, type IndexedOutcome } from "./subagent-v7-rows.ts";
import { argmaxTier, askWave, averageRotations, facetQuestion, type SingleQuestion, type WaveRequest } from "./tier-choice.ts";
import type { JevCallLog } from "./types.ts";
import type { AuthorityBasis, AuthorityGate } from "./v7-authority-gate.ts";
import { V7_SUBAGENT_FACETS, type V7Authority, type V7EffortRouting, type V7Params, type V7Tier } from "./v7-types.ts";

export const SUBAGENT_V7_LIVE_REVISION = "router-v7-subagent-live/v1" as const;

// ---------------------------------------------------------------- facet question files (§v7.8.2 step 3)

/** Exact question text of each sub-agent facet (§v7.8.2 table). */
export const SUBAGENT_FACET_QUESTIONS: Readonly<Record<SubagentFacet, string>> = Object.freeze({
  writes_code: "Does this task require the worker to create, edit, delete or move files, or to change the state of a system, rather than only reading, searching, running read-only commands and reporting?",
  review_or_verify: "Is the worker asked to judge, review, audit, test, reproduce or verify existing work and report findings, rather than to produce or change the work itself?",
  edits_beyond_named_paths: "Will the worker likely change files other than the files and directories this task names explicitly?",
  needs_tests: "Does completing this task require running tests, a build, or another executable check before the result can be trusted?",
});
/** The question files params.v7.subagents.facetFiles names (built and --check'ed by scripts/build-router-v41-arms.ts). */
export const SUBAGENT_FACET_FILES: Readonly<Record<SubagentFacet, string>> = Object.freeze({
  writes_code: "eval/jev/facets/writes-code-v1.json", review_or_verify: "eval/jev/facets/review-verify-v1.json",
  edits_beyond_named_paths: "eval/jev/facets/edits-beyond-v1.json", needs_tests: "eval/jev/facets/needs-tests-v1.json",
});

/** A sub-agent facet's question file (the main-thread facet schema: group "facet", one noul question, state = {message}). */
export function buildSubagentFacetQuestionFile(facet: SubagentFacet): Record<string, unknown> {
  return {
    schema: "phi-router/jev-checker-questions/v1", id: `jev-subagent-facet-${facet.replace(/_/g, "-")}-v1`,
    note: `Router v7 sub-agent facet ${facet} (docs/spec/router-v7.md §v7.8.2 step 3; exact text of the spec). One noul question per request, state = {message} (the brief's task text, first params.v7.question.inputChars characters); asked only when listed in params.v7.subagents.facets. Digest = sha256 over canonical JSON (keys sorted, \`digest\` removed).`,
    questions: [{ id: `FACET_${facet}`, group: "facet", state: "message", jev: { type: "noul", instructions: SUBAGENT_FACET_QUESTIONS[facet] } }],
  };
}

/** The listed sub-agent facets' questions, digest-checked against params (fail closed: a throw disables sub-agent routing). */
export function loadSubagentFacetQuestions(p: V7Params, bytes: (repoPath: string) => Uint8Array): Readonly<Partial<Record<SubagentFacet, SingleQuestion>>> {
  const sub = p.subagents;
  if (sub === null) return {};
  const out: Partial<Record<SubagentFacet, SingleQuestion>> = {};
  for (const f of sub.facets) {
    const file = sub.facetFiles[f];
    const digest = p.facets.digests[f];
    if (file === undefined || digest === undefined) throw new Error(`params.v7.subagents.facets: ${f} listed without a pinned question file`);
    out[f] = facetQuestion(JSON.parse(Buffer.from(bytes(file)).toString("utf8")), digest, f);
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------- the Jev wave of one subagent call

/** A noul answer above this reads `yes`; exactly at it, the facet takes its fail-safe side (every sub-agent facet: yes). */
export const SUBAGENT_FACET_YES_ABOVE = 0.5;

export interface SubagentWaveDeps {
  /** null = Jev off / no key: every brief takes its deterministic twins and the default tier. */
  readonly client: JevClient | null;
  readonly tierQuestions: readonly SingleQuestion[];
  readonly facetQuestions: Readonly<Partial<Record<SubagentFacet, SingleQuestion>>>;
  readonly deadlineMs: number;
  readonly maxInFlight: number;
  readonly pinnedModel: string;
  readonly inputChars: number;
  readonly now: () => number;
  /** Mint one brief's state through the egress guard (redacted fail closed, audited); throws = egress refused. */
  readonly mint: (brief: V7Brief, state: JevStateValue) => PublicBenchmarkState;
}

export type BriefJevStatus = "ok" | "partial" | "unavailable" | "off" | "egress_refused";
export interface BriefWave {
  readonly answers: BriefJevAnswers;
  readonly status: BriefJevStatus;
  /** Request keys sent for this brief (the row's jevCallIds), in send order. */
  readonly callIds: readonly string[];
  readonly calls: readonly JevCallLog[];
  readonly tierProbabilities: Readonly<Record<string, number>> | null;
  readonly facetNoul: Readonly<Partial<Record<SubagentFacet, number>>>;
}
export interface SubagentWave {
  readonly perBrief: ReadonlyMap<number, BriefWave>; readonly calls: readonly JevCallLog[]; readonly ms: number; readonly requests: number;
  /**
   * Requests still in flight at the deadline (S6 review fix S2): their real outcome and spend, once they settle (or at the
   * settle cap). The Jev client takes no AbortSignal, so a late answer is still paid for; the hook writes it as a
   * `jev_late` row. null = nothing was in flight at the deadline.
   */
  readonly late: Promise<readonly JevCallLog[]> | null;
}
/** How long the hook waits for late answers before it stops accounting them (they are then unknown-cost on the start rows). */
export const SUBAGENT_LATE_SETTLE_MS = 30_000;

const unavailableAll = (asked: readonly SubagentFacet[], why: string): BriefJevAnswers =>
  ({ tier: { kind: "unavailable", why }, facets: Object.fromEntries(asked.map((f) => [f, { kind: "unavailable", why } as FacetAnswerIn])) });

/**
 * One wave per `subagent` call: per brief, one request per Q-TIER rotation and per asked facet (§v7.5.1 rule 2), every
 * request of the call concurrent under one deadline, at most `maxInFlight` at a time. Send order puts each brief's first
 * rotation and its review / writer facets first, so a deadline cut leaves every brief its most consequential answers.
 */
export async function askSubagentWave(briefs: readonly V7Brief[], asked: readonly SubagentFacet[], deps: SubagentWaveDeps): Promise<SubagentWave> {
  const t0 = deps.now();
  const perBrief = new Map<number, BriefWave>();
  const off = (status: BriefJevStatus, why: string) => {
    for (const b of briefs) perBrief.set(b.index, { answers: unavailableAll(asked, why), status, callIds: [], calls: [], tierProbabilities: null, facetNoul: {} });
  };
  if (deps.client === null) { off("off", "off"); return { perBrief, calls: [], ms: 0, requests: 0, late: null }; }
  const states = new Map<number, PublicBenchmarkState>();
  for (const b of briefs) {
    try { states.set(b.index, deps.mint(b, { message: b.task.slice(0, deps.inputChars) })); } catch { /* egress refused: this brief takes its twins */ }
  }
  const facetOrder = (["review_or_verify", "writes_code", "edits_beyond_named_paths", "needs_tests"] as const).filter((f) => asked.includes(f) && deps.facetQuestions[f] !== undefined);
  const rounds: { key: string; index: number; q: SingleQuestion; purpose: WaveRequest["purpose"] }[][] = [[], [], []];
  for (const b of briefs) {
    if (!states.has(b.index)) continue;
    deps.tierQuestions.forEach((q, r) => rounds[r === 0 ? 0 : 2]!.push({ key: `b${b.index}:tier:${q.id}`, index: b.index, q, purpose: "subagent_tier" }));
    facetOrder.forEach((f, i) => rounds[i < 2 ? 1 : 2]!.push({ key: `b${b.index}:facet:${f}`, index: b.index, q: deps.facetQuestions[f]!, purpose: "subagent_facet" }));
  }
  const reqs = rounds.flat();
  // Keep each request's promise (askWave drops an answer that lands after the deadline) so late spend can be settled.
  const inner = deps.client;
  const sent: { readonly state: unknown; readonly id: string; readonly promise: Promise<JevCallResult> }[] = [];
  const tracking: JevClient = { model: inner.model, endpoint: inner.endpoint, ask: (st, set) => { const promise = inner.ask(st, set); sent.push({ state: st, id: Object.keys(set)[0]!, promise }); return promise; } };
  const outs = await askWave(tracking, reqs.map((r) => ({ key: r.key, purpose: r.purpose, question: r.q, state: states.get(r.index)! })),
    { deadlineMs: deps.deadlineMs, now: deps.now, maxInFlight: Math.max(1, deps.maxInFlight), pinnedModel: deps.pinnedModel });
  const lateOnes = outs.flatMap((o, i) => {
    if (o.failure !== "deadline") return [];
    const r = reqs[i]!;
    const e = sent.find((x) => x.state === states.get(r.index) && x.id === r.q.id);
    return e === undefined ? [] : [{ purpose: r.purpose, promise: e.promise }];
  });
  const late = lateOnes.length === 0 ? null : Promise.race([
    Promise.all(lateOnes.map((x) => x.promise.then((res) => jevCallLog(x.purpose, deps.pinnedModel, res), () => null))).then((xs) => xs.filter((c): c is JevCallLog => c !== null)),
    new Promise<readonly JevCallLog[]>((res) => { const t = setTimeout(() => res([]), SUBAGENT_LATE_SETTLE_MS); (t as { unref?: () => void }).unref?.(); }),
  ]);
  const calls: JevCallLog[] = [];
  for (const b of briefs) {
    if (!states.has(b.index)) {
      perBrief.set(b.index, { answers: unavailableAll(asked, "egress_refused"), status: "egress_refused", callIds: [], calls: [], tierProbabilities: null, facetNoul: {} });
      continue;
    }
    const mine = outs.filter((o) => o.key.startsWith(`b${b.index}:`));
    const tierOuts = mine.filter((o) => o.key.startsWith(`b${b.index}:tier:`));
    const okTier = tierOuts.filter((o) => o.status === "ok");
    const avg = averageRotations(okTier.map((o) => o.answers?.[o.key.slice(o.key.lastIndexOf(":") + 1)]), deps.tierQuestions[0]?.options ?? []);
    const tier = avg.probabilities === null
      ? { kind: "unavailable" as const, why: tierOuts.length === 0 ? "not_asked" : okTier.length === 0 ? (tierOuts[0]?.failure ?? "error") : "invalid_reply" }
      : { kind: "answer" as const, tier: argmaxTier(avg.probabilities).tier as V7Tier };
    const facets: Partial<Record<SubagentFacet, FacetAnswerIn>> = {};
    const facetNoul: Partial<Record<SubagentFacet, number>> = {};
    for (const f of asked) {
      const o = mine.find((x) => x.key === `b${b.index}:facet:${f}`);
      const a = o?.answers?.[`FACET_${f}`];
      if (o?.status === "ok" && a?.type === "noul" && Number.isFinite(a.noul) && a.noul >= 0 && a.noul <= 1) {
        facetNoul[f] = a.noul;
        facets[f] = { kind: "answer", value: a.noul >= SUBAGENT_FACET_YES_ABOVE ? "yes" : "no" };
      } else facets[f] = { kind: "unavailable", why: o === undefined ? "not_asked" : o.status === "ok" ? "invalid_reply" : (o.failure ?? "error") };
    }
    const bc = mine.map((o) => o.call).filter((c): c is JevCallLog => c !== null);
    calls.push(...bc);
    const answered = (tier.kind === "answer" ? 1 : 0) + Object.values(facets).filter((x) => x?.kind === "answer").length;
    const status: BriefJevStatus = answered === 0 ? "unavailable" : answered === 1 + asked.length ? "ok" : "partial";
    perBrief.set(b.index, { answers: { tier, facets }, status, callIds: mine.filter((o) => o.sentAtMs !== null).map((o) => o.key), calls: bc, tierProbabilities: avg.probabilities, facetNoul });
  }
  return { perBrief, calls, ms: Math.max(0, deps.now() - t0), requests: reqs.length, late };
}

/** The real egress mint for a brief (label phi-real-session-subagent-brief; the text is redacted fail closed and audited). */
export const mintSubagentBrief = (sessionId: string, toolCallId: string) => (b: V7Brief, state: JevStateValue): PublicBenchmarkState =>
  tagJevInput({ state, label: "phi-real-session-subagent-brief", itemId: `${sessionId}:v7-subagent:${toolCallId}#${b.index}`, purpose: "v7_subagent" });

// ---------------------------------------------------------------- authority, plan and guards

/**
 * Effective authority (§v7.8.1, §v7.8.3): `router` only when params declare it AND the Q11 gate allows it; else
 * `respect_brief` (named models kept, unnamed briefs and invalid refs routed, the proposal logged for every brief).
 */
export function effectiveAuthority(declared: V7Authority, gate: AuthorityGate): { readonly effective: V7Authority; readonly basis: AuthorityBasis | "not_applicable"; readonly gateWhy: string | null } {
  if (declared === "respect_brief") return { effective: "respect_brief", basis: "not_applicable", gateWhy: null };
  return gate.allowed ? { effective: "router", basis: gate.basis, gateWhy: null } : { effective: "respect_brief", basis: "none", gateWhy: gate.why };
}

export interface V7SubagentCallPlan {
  readonly plan: SubagentPlan;
  readonly outcomes: readonly IndexedOutcome[];
  readonly authority: { readonly declared: V7Authority; readonly effective: V7Authority; readonly basis: AuthorityBasis | "not_applicable"; readonly gateWhy: string | null };
  /** Under a refused gate: what full `router` authority would have applied per brief (index → decision), else empty. */
  readonly underRouter: ReadonlyMap<number, BriefDecision>;
  /**
   * Effort ladders (§v7.5.3; params.v7.effort log or apply, else empty): per brief, the decision with the ladder applied
   * (in `log` mode a counterfactual, never applied) and the baseline with the tier action only, both before the guards.
   */
  readonly effort: ReadonlyMap<number, BriefEffortPlan>;
}
export type BriefEffortPlan =
  | { readonly mode: Exclude<V7EffortRouting, "off">; readonly ladder: BriefDecision; readonly baseline: BriefDecision }
  /** The extra (logging) runs threw: the plan is untouched, every brief's row says so with a closed code. */
  | { readonly mode: Exclude<V7EffortRouting, "off">; readonly error: "ladder_error" };

/** Plan one `subagent` call under the effective authority, then the dispatch guards (depth first). */
export function planV7SubagentCall(input: unknown, jevFor: (b: V7Brief) => BriefJevAnswers, c: SubagentPolicyContext, gate: AuthorityGate, g: DispatchGuardInputs): V7SubagentCallPlan {
  const sub = c.params.subagents;
  if (sub === null) throw new TypeError("params.v7.subagents is required for sub-agent routing");
  const a = effectiveAuthority(sub.authority, gate);
  const withAuthority = (x: V7Authority): SubagentPolicyContext => (x === sub.authority ? c : { ...c, params: { ...c.params, subagents: { ...sub, authority: x } } });
  const e = c.params.effort;
  const mode = e === null ? "off" as const : e.effortRouting;
  const at = (x: SubagentPolicyContext, m: V7EffortRouting): SubagentPolicyContext => (e === null ? x : { ...x, params: { ...x.params, effort: { ...e, effortRouting: m } } });
  let ctx = withAuthority(a.effective);
  // §v7.5.3 apply: a crash in the ladder falls back to the tier-action plan (effort routing off), never to a failed call.
  let effortCrashed = false, raw: SubagentPlan;
  try { raw = planSubagentToolCall(input, jevFor, ctx); } catch (error) {
    if (mode !== "apply") throw error;
    effortCrashed = true;
    ctx = at(ctx, "off");
    raw = planSubagentToolCall(input, jevFor, ctx);
  }
  const guarded = guardSubagentPlan(raw, ctx, g);
  const underRouter = new Map<number, BriefDecision>();
  if (a.effective !== sub.authority) {
    const r = planSubagentToolCall(input, jevFor, effortCrashed ? at(withAuthority(sub.authority), "off") : withAuthority(sub.authority));
    if (r.kind === "run") for (const d of r.briefs) underRouter.set(d.index, d);
  }
  const effort = new Map<number, BriefEffortPlan>();
  if (e !== null && mode !== "off") {
    // The two extra runs only feed the rows: an error in them never changes the plan (isolated, a closed code per brief).
    try {
      if (effortCrashed) throw new Error("ladder crashed");
      const lad = planSubagentToolCall(input, jevFor, at(ctx, "apply"));
      const base = planSubagentToolCall(input, jevFor, at(ctx, "off"));
      if (lad.kind === "run" && base.kind === "run") {
        for (const d of lad.briefs) {
          const b = base.briefs.find((x) => x.index === d.index);
          if (b !== undefined) effort.set(d.index, Object.freeze({ mode, ladder: d, baseline: b }));
        }
      }
    } catch {
      effort.clear();
      if (guarded.plan.kind === "run") for (const d of guarded.plan.briefs) effort.set(d.index, Object.freeze({ mode, error: "ladder_error" as const }));
    }
  }
  return { plan: guarded.plan, outcomes: guarded.outcomes, authority: { declared: sub.authority, ...a }, underRouter, effort };
}

/** The briefs of a run call (for the Jev wave), or null for a management / invalid call. */
export function runBriefs(input: unknown): readonly V7Brief[] | null {
  const call = parseV7SubagentCall(input);
  return call.kind === "run" ? call.briefs : null;
}

// ---------------------------------------------------------------- rollback switch

/** Process env switch for sub-agent routing alone: `off` = briefs run as written (S4 `/router pin` only); `shadow` = logged, never mutated or blocked. */
export const SUBAGENT_V7_ENV = "PHI_ROUTER_V7_SUBAGENTS" as const;
export type SubagentEnvMode = { readonly mode: "on" | "off" | "shadow"; readonly why: string };
export function subagentEnvMode(env: Readonly<Record<string, string | undefined>>): SubagentEnvMode {
  const v = (env[SUBAGENT_V7_ENV] ?? "").trim().toLowerCase();
  if (v === "") return { mode: "on", why: "default" };
  if (v === "off" || v === "0" || v === "false") return { mode: "off", why: `${SUBAGENT_V7_ENV}=${v}` };
  if (v === "shadow") return { mode: "shadow", why: `${SUBAGENT_V7_ENV}=shadow` };
  if (v === "on") return { mode: "on", why: `${SUBAGENT_V7_ENV}=on` };
  // An unrecognised value never widens what the router may do: log only.
  return { mode: "shadow", why: `${SUBAGENT_V7_ENV} has an unrecognised value: shadow (nothing mutated)` };
}

// ---------------------------------------------------------------- guidance (§v7.8.6)

/** The system prompt with the guidance paragraph appended (once; only when the `subagent` tool is active). */
export function withSubagentGuidance(systemPrompt: string, activeTools: readonly string[] | null): string | null {
  if (activeTools !== null && !activeTools.includes("subagent")) return null;
  if (systemPrompt.includes(V7_SUBAGENT_GUIDANCE)) return null;
  return `${systemPrompt}\n\n${V7_SUBAGENT_GUIDANCE}`;
}

// ---------------------------------------------------------------- settled runs (§v7.8.7 subagent_result)

export const V7_SUBAGENT_RESULT_SCHEMA = "router_v7_subagent_result/v1" as const;

/** Phi run status → the spec's result vocabulary (Phi 0.83.0-exo.65 runner: done | failed | aborted; a budget kill is failed + killedBy). */
export function normaliseRunStatus(status: string | null, killedBy: string | null): "completed" | "failed" | "timeout" | "aborted" | "unknown" {
  if (status === "done" || status === "completed") return "completed";
  if (status === "aborted") return "aborted";
  if (status === "failed") return killedBy === "budget" ? "timeout" : "failed";
  if (status === "timeout") return "timeout";
  return "unknown";
}

export interface RunFacts {
  readonly runId: string;
  readonly status: string | null;
  readonly killedBy: string | null;
  readonly model: string | null;
  readonly thinkingLevel: string | null;
  readonly servedModel: string | null;
  readonly usage: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly turns: number | null } | null;
  readonly phiCostUsd: number | null;
  readonly toolCalls: number | null;
  readonly finalText: string | null;
  readonly final: boolean;
}

const PENDING = new Set(["running", "queued", "pending", "starting", "launched"]);
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
/** One `details.runs[]` record (text kept in memory only for the result check; never logged). */
export function runFactsFrom(r: unknown): RunFacts | null {
  if (r === null || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  const runId = typeof o.runId === "string" ? o.runId : typeof o.id === "string" ? o.id : null;
  if (runId === null) return null;
  const status = typeof o.status === "string" ? o.status : null;
  const u = o.usage as Record<string, unknown> | undefined;
  const b = [num(u?.input), num(u?.output), num(u?.cacheRead), num(u?.cacheWrite)];
  return Object.freeze({
    runId, status, killedBy: typeof o.killedBy === "string" ? o.killedBy : null,
    model: typeof o.model === "string" && o.model.includes("/") ? o.model : null, thinkingLevel: typeof o.thinkingLevel === "string" ? o.thinkingLevel : null,
    servedModel: typeof o.servedModel === "string" && o.servedModel !== "" ? o.servedModel : null,
    usage: b.every((x) => x !== null) ? Object.freeze({ input: b[0]!, output: b[1]!, cacheRead: b[2]!, cacheWrite: b[3]!, turns: num(u?.turns) }) : null,
    phiCostUsd: num(u?.cost), toolCalls: num(u?.toolCalls), finalText: typeof o.finalText === "string" ? o.finalText : null,
    final: status !== null && !PENDING.has(status),
  });
}

export interface RunOrigin { readonly toolCallId: string; readonly index: number; readonly decision: BriefDecision | null; readonly harvestBefore: GitSnapshot | null | undefined; readonly cwd: string | null }

export interface V7SubagentResultDetail {
  readonly schema: typeof V7_SUBAGENT_RESULT_SCHEMA;
  readonly childKey: string | null;
  readonly briefIndex: number | null;
  readonly runId: string;
  readonly join: "run_origin" | "unjoined";
  readonly status: string | null;
  readonly outcome: ReturnType<typeof normaliseRunStatus>;
  /** As requested by the brief / Phi (`provider/model:level`; `unknown` parts kept). */
  readonly applied: string;
  readonly thinkingLevel: string | null;
  readonly served: { readonly model: string; readonly effort: "unknown" };
  readonly usage: RunFacts["usage"];
  /** Gateway-card $ of the child's usage on the applied model (the card's request-wide tier for one-turn children, short otherwise). */
  readonly cardUsd: number | null;
  readonly cardTier: "request_wide" | "short" | null;
  readonly cardModel: string | null;
  /** Phi's own cost figure beside it (not the budget basis). */
  readonly costUsd: number | null;
  readonly toolCalls: number | null;
  readonly finalTextChars: number | null;
  readonly guards: readonly { readonly guard: string; readonly mode: string; readonly code: string; readonly action: string }[];
  /** The checkout delta on a timeout / aborted / failed run (status-line counts only; always unattributed). */
  readonly harvest: HarvestRow;
}
export type HarvestRow =
  | { readonly kind: "unknown"; readonly code: "harvest_unknown" }
  | { readonly kind: "delta"; readonly headChanged: boolean; readonly headBefore: string; readonly headAfter: string; readonly added: number; readonly removed: number; readonly unattributed: true }
  | { readonly kind: "not_applicable" } | { readonly kind: "off" };

/** The text-free v7 subagent_result detail and the parent notes its guards raise. */
export function v7SubagentResultDetail(i: {
  readonly run: RunFacts; readonly origin: RunOrigin | null; readonly params: V7Params; readonly card: ColdpointCard | null; readonly harvestAfter: GitSnapshot | null | undefined;
}): { readonly detail: V7SubagentResultDetail; readonly notes: readonly string[]; readonly outcome: ReturnType<typeof normaliseRunStatus> } {
  const { run, origin } = i;
  const sub = i.params.subagents!;
  const outcome = normaliseRunStatus(run.status, run.killedBy);
  const d = origin?.decision ?? null;
  const tier = run.usage === null ? null : run.usage.turns === 1 ? "request_wide" as const : "short" as const;
  let cardUsd: number | null = null;
  try { cardUsd = run.usage === null || run.model === null ? null : cardCallUsd(i.card, run.model, run.usage, tier!); } catch { cardUsd = null; }
  const guards: GuardOutcome[] = [];
  if (d !== null) {
    guards.push(zeroToolGuard({ status: outcome, toolCalls: run.toolCalls, features: d.features }, sub.guards.zeroTool));
    guards.push(resultCheckGuard({ status: outcome, needsTests: d.facets.needs_tests.value, finalText: run.finalText }, sub.guards.resultCheck));
  }
  const delta = sub.guards.harvest === "off" || origin === null || !["timeout", "aborted", "failed"].includes(outcome) ? null : harvestDelta(origin.harvestBefore ?? null, i.harvestAfter ?? null);
  const harvest: HarvestRow = sub.guards.harvest === "off" ? { kind: "off" } : delta === null ? { kind: "not_applicable" } : delta.kind === "unknown" ? delta
    : { kind: "delta", headChanged: delta.headChanged, headBefore: delta.headBefore, headAfter: delta.headAfter, added: delta.added.length, removed: delta.removed.length, unattributed: true };
  const who = d !== null && d.name !== null ? `sub-agent "${d.name}"` : origin !== null ? `sub-agent #${origin.index}` : "a sub-agent";
  const notes = guards.filter((g) => g.action === "note").map((g) => (g.code === "rejected_zero_tool"
    ? `router: ${who} returned a result without using any tool; treat it as unverified`
    : `router: ${who} result names no test or check outcome; treat it as unverified`));
  if (harvest.kind === "delta" && (harvest.added > 0 || harvest.removed > 0 || harvest.headChanged)) {
    notes.push(`router: ${who} ended ${outcome}; the checkout changed while it ran (${harvest.added} new / ${harvest.removed} cleared status lines${harvest.headChanged ? ", HEAD moved" : ""}; unattributed — other writers may share it)`);
  }
  const detail: V7SubagentResultDetail = Object.freeze({
    schema: V7_SUBAGENT_RESULT_SCHEMA, childKey: origin === null ? null : `${origin.toolCallId}#${origin.index}`, briefIndex: origin?.index ?? null, runId: run.runId,
    join: origin === null ? "unjoined" as const : "run_origin" as const, status: run.status, outcome,
    applied: `${run.model ?? "unknown"}:${run.thinkingLevel ?? "unknown"}`, thinkingLevel: run.thinkingLevel,
    served: { model: run.servedModel ?? "unknown", effort: "unknown" as const }, usage: run.usage, cardUsd, cardTier: cardUsd === null ? null : tier, cardModel: run.model,
    costUsd: run.phiCostUsd, toolCalls: run.toolCalls, finalTextChars: run.finalText === null ? null : run.finalText.length,
    guards: guards.map((g) => ({ guard: g.guard, mode: g.mode, code: g.code, action: g.action })),
    harvest,
  });
  return { detail, notes, outcome };
}

/** sha256 prefix of a brief name (the row never carries the name itself). */
export const nameDigest = (name: string | null): string | null => (name === null ? null : `sha256:${createHash("sha256").update(name).digest("hex").slice(0, 16)}`);

export { V7_SUBAGENT_FACETS };
