/**
 * Router v7 runtime glue for the Phi extension (docs/spec/router-v7.md §v7.13 S3): the load-time tables (fail closed),
 * the engine's tool closures (card prices, token ratio, windows, registry, tierOfAction), the per-session usage record
 * behind cache-state/v1 and v2, the simple-question fact, the Jev egress wrapper, and the decision-row detail builder. No Phi
 * import: the extension passes registry lookups, clocks and usage in; everything here is testable without Phi.
 */

import { createHash } from "node:crypto";

import type { ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { formatActionSpec, parseActionSpec } from "../catalogue/selectable.ts";
import { supportedEfforts } from "../catalogue/snapshot.ts";
import type { PhiModelLike } from "../contracts/catalogue.ts";
import { GATEWAY_PRICE_CARD_V2_SHA256 } from "../eval/tau2/rate-card.ts";
import { isPublicBenchmarkState, tagJevInput, type JevClient, type PublicBenchmarkState } from "../layers/jev/client.ts";
import { estimateCacheState, type CacheStateResult, type FreshSessionFact, type PrefixInvalidation, type ServedCallUsage } from "./cache-state.ts";
import { parseGatewayCard, type ColdpointCard } from "./coldpoint-shadow.ts";
import type { PriceVector } from "./ev-switching.ts";
import { CODE_FLOOR_FACET, type MainFacet } from "./facets.ts";
import type { RealizedTokenTableV2 } from "./pool-cost.ts";
import type { SessionContextSignals } from "./session-context-signals.ts";
import { compareNoRaise, switchCostCheck, tokenRatioFromTable, type RemainingCallsTable } from "./switch-cost.ts";
import { targetWindowGate } from "./target-window.ts";
import { facetQuestion, relationQuestions, tierQuestions } from "./tier-choice.ts";
import type { TokenRatioParams } from "./token-ratio.ts";
import { loadV7Tables, poolRankingScores, type SimpleFact, type TurnDecision, type TurnReason, type TurnTools } from "./turn-engine.ts";
import type { ActionPool, JevCallLog } from "./types.ts";
import { V7_TURN_REASONS, V7_TURN_ROW_SCHEMA, type V7ApplyKind, type V7JevSummary, type V7TurnDetail, type V7TurnRowKind } from "./v7-rows.ts";
import type { TierOfActionTable } from "./v7.ts";
import { V7_SHARED_TABLES, type V7Params, type V7Tier } from "./v7-types.ts";
import { simpleQuestionCheck } from "./wide-recognition.ts";
import { parseSignalsV3, parseTaxonomyV2, type WideSignals } from "./wide-types.ts";

export const V7_LIVE_REVISION = "router-v7-live/v1" as const;

// Compile-time: the row contract's closed reason set equals the engine's TurnReason.
const _reasonsCover: readonly TurnReason[] = V7_TURN_REASONS;
type _ReasonsExact = TurnReason extends (typeof V7_TURN_REASONS)[number] ? true : never;
const _reasonsExact: _ReasonsExact = true;
void _reasonsCover; void _reasonsExact;

/**
 * Data the v7 wiring reads that params.v7 does not pin (pinned here, checked at load; a mismatch fails closed):
 * pool-ranking-v1 (D3 dominance, §v7.6), the gateway card v2 (prices, servedBy, windows), and the signals-v7 simple-question
 * and chit-chat rules with their taxonomy (§v7.5 simple-question rule, the router:v6-next pins).
 */
export const V7_LIVE_PINS = Object.freeze({
  poolRanking: Object.freeze({ path: "eval/catalogue/pool-ranking-v1.json", sha256: "f670513c8a17217b562f8c5e24dfa13164cca1f160055f0e6cddee9843de83fb" }),
  gatewayCard: Object.freeze({ path: "eval/catalogue/gateway-price-card-v2.json", sha256: GATEWAY_PRICE_CARD_V2_SHA256 }),
  signals: Object.freeze({ path: "eval/router-v41/wide-types/signals-v7.json", digest: "sha256:f06cbb1d48eaa90491513de3e697d56d33832bfc5b5aca7495911ba77333bf04" }),
  taxonomy: Object.freeze({ path: "eval/router-v41/wide-types/taxonomy-v2.json", digest: "sha256:ba8c7a54bffe75d33a981a7cd3217dc470d53c88ee172ce9c2248130263ad93a" }),
});

// ---------------------------------------------------------------- load (fail closed)

export interface V7LiveTables {
  readonly tierOfAction: TierOfActionTable;
  readonly remainingCalls: RemainingCallsTable | null;
  readonly relationFile: unknown;
  readonly tierFile: unknown;
  readonly facetFiles: Partial<Record<MainFacet, unknown>>;
  /** The involves_code question file (jevTierFloorScope involves_code), digest-checked; null under scope all. */
  readonly codeFloorFile: unknown;
  readonly tokenRatio: TokenRatioParams;
  readonly realized: RealizedTokenTableV2;
  readonly card: ColdpointCard;
  readonly score: (action: string) => number | null;
  readonly signals: WideSignals;
  /** What was loaded, for the install record. */
  readonly pins: Readonly<Record<string, string>>;
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/** Every v7 data input, digest-checked; any throw means the v7 arm runs plain Phi (gate_disabled). */
export function loadV7Live(p: V7Params, poolActions: readonly string[], bytes: (repoPath: string) => Uint8Array): V7LiveTables {
  const json = (path: string): unknown => JSON.parse(Buffer.from(bytes(path)).toString("utf8"));
  const pinned = (path: string, want: string): unknown => {
    const b = bytes(path);
    const got = sha256(b);
    if (got !== want) throw new Error(`${path}: sha256 ${got} != pinned ${want}`);
    return JSON.parse(Buffer.from(b).toString("utf8"));
  };
  const { tierOfAction, remainingCalls } = loadV7Tables(p, json, poolActions);
  const relationFile = json(p.relation.questionFile);
  relationQuestions(relationFile, p.relation.questionFileDigest);
  const tierFile = json(p.question.file);
  const tq = tierQuestions(tierFile, p.question.digest);
  if (tq.length !== p.question.rotations) throw new Error(`${p.question.file}: ${tq.length} Q-TIER rotations != params.v7.question.rotations ${p.question.rotations}`);
  const facetFiles: Partial<Record<MainFacet, unknown>> = {};
  for (const f of p.facets.main) {
    const file = p.facets.files[f];
    const digest = p.facets.digests[f];
    if (file === undefined || digest === undefined) throw new Error(`params.v7.facets: ${f} listed without a pinned question file`);
    facetFiles[f] = json(file);
    facetQuestion(facetFiles[f], digest, f);
  }
  const fs = p.jevTierFloorScope;
  let codeFloorFile: unknown = null;
  if (fs.scope === "involves_code") {
    codeFloorFile = json(fs.file!);
    facetQuestion(codeFloorFile, fs.digest!, CODE_FLOOR_FACET);
  }
  const tr = V7_SHARED_TABLES[p.switchCost.tokenRatio];
  const tokenRatio = tokenRatioFromTable(pinned(tr.path, tr.sha256));
  const rt = V7_SHARED_TABLES[p.switchCost.realizedTokens];
  const realized = pinned(rt.path, rt.sha256) as RealizedTokenTableV2;
  if (!Array.isArray((realized as { rows?: unknown }).rows) || typeof (realized as { minCalls?: unknown }).minCalls !== "number") throw new Error(`${rt.path}: not a realized-token v2 table`);
  const cardRaw = pinned(V7_LIVE_PINS.gatewayCard.path, V7_LIVE_PINS.gatewayCard.sha256);
  const card = parseGatewayCard(cardRaw, `gateway-price-card-v2 sha256:${V7_LIVE_PINS.gatewayCard.sha256.slice(0, 12)}`);
  const score = poolRankingScores(pinned(V7_LIVE_PINS.poolRanking.path, V7_LIVE_PINS.poolRanking.sha256));
  const taxRaw = json(V7_LIVE_PINS.taxonomy.path);
  if (digestOf(taxRaw as never) !== V7_LIVE_PINS.taxonomy.digest) throw new Error(`${V7_LIVE_PINS.taxonomy.path}: digest != pinned ${V7_LIVE_PINS.taxonomy.digest}`);
  const sigRaw = json(V7_LIVE_PINS.signals.path);
  if (digestOf(sigRaw as never) !== V7_LIVE_PINS.signals.digest) throw new Error(`${V7_LIVE_PINS.signals.path}: digest != pinned ${V7_LIVE_PINS.signals.digest}`);
  const signals = parseSignalsV3(sigRaw, parseTaxonomyV2(taxRaw));
  if (signals.simpleQuestion === undefined) throw new Error(`${V7_LIVE_PINS.signals.path}: no simpleQuestion section`);
  return Object.freeze({
    tierOfAction, remainingCalls, relationFile, tierFile, facetFiles: Object.freeze(facetFiles), codeFloorFile, tokenRatio, realized, card, score, signals,
    pins: Object.freeze({ tierOfAction: p.tiers.tierOfAction.digest, remainingCalls: remainingCalls?.digest ?? "none (fallback median)", tierQuestions: p.question.digest, relationQuestions: p.relation.questionFileDigest,
      tokenRatio: tr.sha256, realizedTokens: rt.sha256, gatewayCard: V7_LIVE_PINS.gatewayCard.sha256, poolRanking: V7_LIVE_PINS.poolRanking.sha256, signals: V7_LIVE_PINS.signals.digest,
      floorScope: fs.scope === "involves_code" ? `involves_code ${fs.digest}` : "all" }),
  });
}

// ---------------------------------------------------------------- engine tools

const lineOf = (a: ExactAction): string => `${a.providerId}/${a.modelId}`;
/** `exowatt-1m/<model>` prices, ranks and tiers as its base model (§v7.3). */
const baseLine = (oneMProvider: string, a: ExactAction): string => (a.providerId === oneMProvider ? `exowatt/${a.modelId}` : lineOf(a));

/**
 * Log-only fresh-session hint (§v7.5 amendment 2026-10-13, user decision "log first, no user-visible note"): on a new task
 * that is not the session's first message, what starting a fresh session would have saved. Null when params.v7.freshSessionHint
 * is off or the turn is not such a new task. Unknown inputs stay `unknown` (never 0); no behaviour depends on it.
 */
export interface V7FreshSessionHint {
  /** input + cacheRead + cacheWrite of the last served call on the session's line before this decision. */
  readonly contextTokens: number | "unknown";
  readonly minContextTokens: number;
  readonly wouldSuggest: boolean;
  /** contextTokens × the cache-read price of the action in force after the decision: what each later call stops paying. */
  readonly estSavingPerCallUsd: number | "unknown";
  /** The switch cost the new-task pick paid or was held for (switch-cost/v1), if computed. */
  readonly estSwitchCostAvoidedUsd: number | null;
  readonly relationSource: string;
  readonly pNewTask: number | null;
}
export function v7FreshSessionHint(p: V7Params, d: TurnDecision, x: { readonly contextTokens: number | null; readonly actionPrices: PriceVector | null; readonly longTierAboveTokens: number }): V7FreshSessionHint | null {
  if (p.freshSessionHint.mode !== "log" || d.relation === null || d.relation.value !== "new_task" || d.relation.source === "first_turn") return null;
  const ctx = x.contextTokens;
  const tier = ctx === null || x.actionPrices === null ? null : ctx > x.longTierAboveTokens ? x.actionPrices.long : x.actionPrices.short;
  const perCall = ctx === null || tier === null || typeof tier.cacheRead !== "number" ? null : (ctx * tier.cacheRead) / 1_000_000;
  return Object.freeze({
    contextTokens: ctx ?? "unknown", minContextTokens: p.freshSessionHint.minContextTokens, wouldSuggest: ctx !== null && ctx >= p.freshSessionHint.minContextTokens,
    estSavingPerCallUsd: perCall ?? "unknown", estSwitchCostAvoidedUsd: d.switchCost?.switchCostUsd ?? null, relationSource: d.relation.source, pNewTask: d.relation.pNewTask,
  });
}

/** Card prices of a model line (both tiers; a line without a long tier is unknown). */
export function v7Prices(card: ColdpointCard, line: string): PriceVector | null {
  const m = card.models[line];
  return m === undefined || m.long === null ? null : { short: { ...m.short }, long: { ...m.long } };
}

export interface V7LiveContext {
  /** Phi's model registry lookup (null = unavailable: every pool action counts as selectable, windows from the card). */
  readonly registryFind: ((provider: string, model: string) => unknown) | null;
  /** Prompt tokens of the session's last served call (input + cacheRead + cacheWrite), in `unitModel` tokens. */
  readonly contextTokens: number | null;
  readonly unitModel: string | null;
  /** chars / 4 ESTIMATE of the messages after the last usage, plus the new message. */
  readonly trailingTokens: number;
  readonly current: ExactAction | null;
  /** Calls already made in the current user turn (0 at a turn start). */
  readonly callsSoFar: number;
}

/** The engine's TurnTools over the pinned tables and the live registry / context. */
export function v7Tools(p: V7Params, t: V7LiveTables, pool: ActionPool, c: V7LiveContext): TurnTools {
  const oneMProvider = p.longContext.oneM.slice(0, p.longContext.oneM.indexOf("/"));
  const prices = (a: ExactAction): PriceVector | null => v7Prices(t.card, baseLine(oneMProvider, a));
  const tierOf = (a: ExactAction): V7Tier | "unknown" => t.tierOfAction.entries[formatActionSpec(a)] ?? t.tierOfAction.entries[`${baseLine(oneMProvider, a)}@${a.effort}`] ?? "unknown";
  const windowOf = (a: ExactAction): number | null => {
    try {
      const w = (c.registryFind?.(a.providerId, a.modelId) as { contextWindow?: unknown } | undefined)?.contextWindow;
      if (typeof w === "number" && Number.isFinite(w) && w > 0) return w;
    } catch { /* fall through to the card */ }
    return t.card.models[lineOf(a)]?.contextWindow ?? null;
  };
  const gate = targetWindowGate({ tokenRatio: t.tokenRatio, contextTokens: c.contextTokens, unitModel: c.unitModel, marginTokens: p.longContext.safetyMarginTokens,
    trailingTokens: c.trailingTokens, current: c.current, windowOf });
  return {
    compare: (from, to) => compareNoRaise(parseActionSpec(from), parseActionSpec(to), prices, t.tokenRatio, p.effortCollapse, tierOf),
    switchCost: (from, to) => {
      const f = parseActionSpec(from), g = parseActionSpec(to);
      return switchCostCheck({ from: f, to: g, contextTokens: c.contextTokens, contextUnitModel: c.unitModel, callsSoFar: c.callsSoFar,
        prices: { from: prices(f), to: prices(g), source: t.card.source }, tokenRatio: t.tokenRatio, pool, realized: t.realized, remainingCalls: t.remainingCalls,
        fallbackMedian: p.switchCost.remainingCalls.fallbackMedian, longTierAboveTokens: t.card.longTierAboveTokens });
    },
    windowGate: gate,
    windowOf: (a) => { try { return windowOf(parseActionSpec(a)); } catch { return null; } },
    selectable: (a) => {
      if (c.registryFind === null) return true;
      try { const x = parseActionSpec(a); return c.registryFind(x.providerId, x.modelId) !== undefined && c.registryFind(x.providerId, x.modelId) !== null; } catch { return false; }
    },
    tierOfAction: (a) => { try { return tierOf(parseActionSpec(a)); } catch { return "unknown"; } },
    // §v7.5.3: a ladder rung is used only when the live registry lists its model with the effort in supportedEfforts.
    effortSupported: (a) => {
      if (c.registryFind === null) return null;
      try {
        const x = parseActionSpec(a);
        const m = c.registryFind(x.providerId, x.modelId) as PhiModelLike | null | undefined;
        if (m === undefined || m === null) return false;
        if (typeof (m as { reasoning?: unknown }).reasoning !== "boolean") return null;
        return supportedEfforts(m).includes(x.effort);
      } catch { return null; }
    },
  };
}

// ---------------------------------------------------------------- usage record (cache-state/v1 input)

export interface V7RecordedCall extends ServedCallUsage {
  /** `<provider>/<model>` of the call (Phi's message, else the action in force). */
  readonly line: string;
  /** Model whose tokenizer counted the prompt (null when served through a gateway fallback route). */
  readonly unitModel: string | null;
}

/**
 * The session's served main-thread calls, per model line (the last two, with the prefix epoch they ran in) and the prefix
 * invalidations (compaction, system-prompt or tool-set change), as the cache-state estimator reads them (§v7.4).
 */
export class V7UsageRecord {
  private epoch = 0;
  private readonly byLine = new Map<string, { readonly call: V7RecordedCall; readonly epoch: number }[]>();
  private readonly invalidations: { readonly kind: PrefixInvalidation; readonly epoch: number }[] = [];
  private last: { readonly call: V7RecordedCall; readonly epoch: number } | null = null;

  record(call: V7RecordedCall): void {
    const list = this.byLine.get(call.line) ?? [];
    list.push({ call, epoch: this.epoch });
    while (list.length > 2) list.shift();
    this.byLine.set(call.line, list);
    this.last = { call, epoch: this.epoch };
  }

  invalidate(kind: PrefixInvalidation): void {
    this.epoch += 1;
    this.invalidations.push({ kind, epoch: this.epoch });
    while (this.invalidations.length > 32) this.invalidations.shift();
  }

  /** Invalidations since the session's last served call (every one when no call was served yet). */
  invalidationsSinceLastCall(): readonly PrefixInvalidation[] {
    const since = this.last?.epoch ?? -1;
    return this.invalidations.filter((i) => i.epoch > since).map((i) => i.kind);
  }

  /** The line's last call and the call before it on the same prefix (null across a prefix invalidation). */
  calls(line: string): { readonly lastCall: V7RecordedCall | null; readonly priorCall: V7RecordedCall | null } {
    const list = this.byLine.get(line) ?? [];
    const last = list.at(-1) ?? null;
    const prior = list.length >= 2 ? list[list.length - 2]! : null;
    return { lastCall: last?.call ?? null, priorCall: last !== null && prior !== null && prior.epoch === last.epoch ? prior.call : null };
  }

  /** Served main-thread calls recorded in this session (cache-state/v2 fresh-session input). */
  servedCount(): number {
    let n = 0;
    for (const l of this.byLine.values()) n += l.length;
    return this.last === null ? 0 : Math.max(1, n);
  }

  /** Prompt size and unit of the session's last served call (the context the next request carries). */
  lastContext(): { readonly tokens: number | null; readonly unitModel: string | null; readonly endedAt: number | null } {
    const c = this.last?.call;
    if (c === undefined) return { tokens: null, unitModel: null, endedAt: null };
    const parts = [c.input, c.cacheRead, c.cacheWrite];
    return { tokens: parts.every((x) => typeof x === "number") ? (parts as number[]).reduce((a, b) => a + b, 0) : null, unitModel: c.unitModel, endedAt: c.endedAt };
  }

  /** input + cacheRead + cacheWrite of the line's last served call (the prompt a fresh session would drop); null = unknown. */
  lineHistoryTokens(line: string): number | null {
    const c = this.calls(line).lastCall;
    return c === null || typeof c.input !== "number" || typeof c.cacheRead !== "number" || typeof c.cacheWrite !== "number" ? null : c.input + c.cacheRead + c.cacheWrite;
  }

  estimate(p: V7Params, now: number, line: string, card: ColdpointCard, session: FreshSessionFact | null = null): CacheStateResult {
    const { lastCall, priorCall } = this.calls(line);
    return estimateCacheState({ params: p.cacheState, now, modelLine: line, servedBy: card.models[line]?.servedBy ?? null, lastCall, priorCall, invalidationsSinceLastCall: this.invalidationsSinceLastCall(), session });
  }
}

/**
 * cache-state/v2 fresh-session fact at a user message: Phi's session branch counted for prior conversation (assistant and
 * tool-result messages, compaction and branch summaries; the user's own messages are not counted, so whether Phi has
 * appended the current prompt before before_agent_start does not matter). An unreadable branch → null (not fresh).
 */
export function v7FreshSessionFact(i: { readonly firstMessage: boolean; readonly servedCalls: number; readonly branch: (() => readonly unknown[]) | null; readonly reason: string | null }): FreshSessionFact {
  let prior: number | null;
  try {
    if (i.branch === null) throw new Error("no session branch API");
    const b: unknown = i.branch();
    if (!Array.isArray(b)) throw new Error("session branch is not an array");
    prior = b.filter((e) => {
      const x = e as { type?: unknown; message?: { role?: unknown } } | null;
      if (x === null || typeof x !== "object") return false;
      if (x.type === "compaction" || x.type === "branch_summary") return true;
      return x.type === "message" && (x.message?.role === "assistant" || x.message?.role === "toolResult");
    }).length;
  } catch { prior = null; }
  return { firstMessage: i.firstMessage, servedCallsInSession: i.servedCalls, priorConversationEntries: prior, reason: i.reason };
}

// ---------------------------------------------------------------- simple question (§v7.5 deterministic rule)

/** Signals v7: a chit-chat intent rule, else the simple-question check (code evidence from the session context when given). */
export function v7SimpleFact(signals: WideSignals, text: string, context: SessionContextSignals | null): SimpleFact {
  const t = text.trim();
  const chit = signals.rules.find((r) => r.type === "chitchat" && r.kind === "intent" && r.re.test(t));
  if (chit !== undefined) return { fired: true, why: `chit-chat (${signals.revision} rule ${chit.id})` };
  const sq = simpleQuestionCheck(signals.simpleQuestion!, t, context);
  return { fired: sq.fired, why: sq.why };
}

// ---------------------------------------------------------------- Jev egress (SPEC §5)

/**
 * Real-session content to Jev: every untagged state the engine builds is minted through the egress guard (redacted fail
 * closed, audited) under a real-session label, once per state object (the rotations of one question share it).
 */
export function v7EgressJev(client: JevClient, sessionId: string, mint: typeof tagJevInput = tagJevInput): JevClient {
  const minted = new WeakMap<object, PublicBenchmarkState>();
  let seq = 0;
  return {
    model: client.model, endpoint: client.endpoint,
    ask: (state, questions) => {
      if (isPublicBenchmarkState(state)) return client.ask(state, questions);
      const key = typeof state === "object" && state !== null ? state : null;
      let tagged = key === null ? undefined : minted.get(key);
      if (tagged === undefined) {
        seq += 1;
        tagged = mint({ state, label: "phi-real-session-turn", itemId: `${sessionId}:v7-turn#${seq}`, purpose: "v7_turn" });
        if (key !== null) minted.set(key, tagged);
      }
      return client.ask(tagged, questions);
    },
  };
}

// ---------------------------------------------------------------- rows

/** Nearest-rank percentile (q in (0, 1]). */
export function percentile(xs: readonly number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(q * s.length) - 1)]!;
}

export function v7JevSummary(calls: readonly JevCallLog[], decisionMs: number): V7JevSummary {
  const lat = calls.map((c) => c.latencyMs).filter((x) => Number.isFinite(x) && x >= 0);
  const ok = calls.filter((c) => c.outcome === "ok").length;
  return { calls: calls.length, ok, unavailable: calls.length - ok, latencyMs: lat.length === 0 ? null : { p50: percentile(lat, 0.5), p95: percentile(lat, 0.95), max: Math.max(...lat) },
    decisionMs: Math.max(0, Math.round(decisionMs)) };
}

export function v7RowKind(d: TurnDecision): V7TurnRowKind | null {
  return d.kind === "none" ? null : d.kind;
}

const clip = (s: string, n = 400): string => (s.length > n ? s.slice(0, n) : s);

export interface V7RowContext {
  readonly taskIndex: number;
  readonly cacheBasis: "current_line" | "served_line_shadow";
  readonly apply: { readonly kind: V7ApplyKind; readonly reason: string | null };
  readonly hold: { readonly kind: "user_pin" | "manual_task"; readonly action: string } | null;
  readonly message: V7TurnDetail["message"];
  readonly decisionMs: number;
  readonly tokensBefore?: number | null;
  /** Log-only fresh-session hint (v7FreshSessionHint); absent/null = no block. */
  readonly freshSessionHint?: V7FreshSessionHint | null;
}

/** The row's `v7` body: metadata only (the task's opening and the message text are never logged). */
export function v7TurnDetail(d: TurnDecision, x: V7RowContext): V7TurnDetail {
  const pick = d.pick === null ? null : {
    pickReason: d.pick.pickReason, probabilities: d.pick.probabilities, rawTier: d.pick.rawTier, runnerUp: d.pick.runnerUp, margin: d.pick.margin,
    taskTier: d.pick.taskTier, taskAction: d.pick.taskAction, resolvedTier: d.pick.resolvedTier, turnAction: d.pick.turnAction, oneTurn: d.pick.oneTurn,
    facets: Object.fromEntries(Object.entries(d.pick.facets).map(([k, f]) => [k, { value: f!.value, source: f!.source, noul: f!.noul, jev: f!.jev, twin: f!.twin }])),
    flags: [...d.pick.flags], windowChecks: d.pick.windowChecks.map((w) => ({ target: w.target, verdict: w.verdict, window: w.window, reason: clip(w.reason, 300) })),
  };
  const t = d.task;
  return {
    schema: V7_TURN_ROW_SCHEMA, engine: d.revision, reason: d.reason, trigger: d.trigger,
    task: t === null ? null : { index: x.taskIndex, tier: t.tier, tierAction: t.tierAction, oneTurn: t.oneTurn === null ? null : { action: t.oneTurn.action, reason: t.oneTurn.reason } },
    relation: d.relation === null ? null : { value: d.relation.value, source: d.relation.source, pNewTask: d.relation.pNewTask, correction: d.relation.correction, why: clip(d.relation.why) },
    cache: { revision: d.cache.revision, state: d.cache.state, rule: d.cache.rule, evidence: { ...d.cache.evidence }, basis: x.cacheBasis },
    pick, from: d.from, proposed: d.proposed, wantApply: d.apply, apply: d.apply ? x.apply : { kind: "none", reason: null },
    costComparison: d.costComparison === null ? null : { ...d.costComparison }, switchCost: d.switchCost === null ? null : JSON.parse(JSON.stringify(d.switchCost)),
    hold: x.hold, holdEnded: d.holdEnded, default: d.default === null ? null : { why: d.default.why, tier: d.default.tier }, note: d.note === null ? null : clip(d.note),
    warnings: d.warnings.slice(0, 16).map((w) => clip(w)),
    compaction: d.compaction === undefined ? null : { runInProgress: d.compaction.runInProgress, willRetry: d.compaction.willRetry, reason: clip(d.compaction.reason, 32), mode: d.compaction.mode, tokensBefore: x.tokensBefore ?? null },
    jev: v7JevSummary(d.jevCalls, x.decisionMs), message: x.message,
    ...(d.codeFloor === null ? {} : { codeFloor: { ...d.codeFloor, jevWhy: d.codeFloor.jevWhy === null ? null : clip(d.codeFloor.jevWhy, 200) } }),
    ...(d.reassess === undefined ? {} : { reassess: { ...d.reassess, probabilities: d.reassess.probabilities === null ? null : { ...d.reassess.probabilities },
      contextProbabilities: d.reassess.contextProbabilities === null ? null : { ...d.reassess.contextProbabilities } } }),
    ...(x.freshSessionHint === undefined || x.freshSessionHint === null ? {} : { freshSessionHint: { ...x.freshSessionHint } }),
    ...(d.effort === undefined ? {} : { effort: "error" in d.effort ? { ...d.effort }
      : { ...d.effort, ladder: d.effort.ladder === null ? null : [...d.effort.ladder], baseline: { ...d.effort.baseline } } }),
    ...(d.error === undefined ? {} : { error: clip(d.error, 300) }),
  };
}

const PLAIN_TIER: Readonly<Record<string, string>> = { cheap: "quick task", balanced: "everyday task", strong: "hard task" };
/** `exowatt/opus@medium` → `opus`: users see the model, not provider or effort. */
const plainModel = (spec: string): string => spec.slice(spec.indexOf("/") + 1).split("@")[0]!;

/**
 * Footer text of the v7 status line. Applied sessions get plain words for non-technical users (`Auto: opus · hard task`);
 * shadow keeps the operator detail (what the router would run, and why).
 */
export function v7StatusText(shadow: boolean, d: TurnDecision, applied: V7ApplyKind | null): string {
  if (shadow || applied === "shadow_suppressed") return v7OperatorStatusText(shadow, d, applied);
  const kind = d.task?.oneTurn != null ? "question" : PLAIN_TIER[d.task?.tier ?? ""];
  if (d.reason === "user_hold") return d.from === null ? "Auto: paused (you picked the model)" : `Auto: paused (you picked ${plainModel(d.from)})`;
  // A switch that did not happen keeps the action in force; the proposal (and its tier) is not shown as active.
  const held = !d.apply || applied === "rejected" || applied === "refused" || applied === "liveab_held";
  const model = held ? d.from : d.proposed ?? d.from;
  if (model === null) return "Auto: on";
  return held && d.apply ? `Auto: ${plainModel(model)}` : `Auto: ${plainModel(model)}${kind === undefined ? "" : ` · ${kind}`}`;
}

/**
 * The notice shown when a switch is applied. Applied sessions get plain words (never silent: the user can still pin);
 * shadow keeps the engine's operator note.
 */
export function v7SwitchNote(shadow: boolean, d: TurnDecision): string | null {
  if (d.note === null || shadow || d.proposed === null) return d.note;
  const model = plainModel(d.proposed);
  if (d.reason === "one_turn_return") return `Auto switched back to ${model} for this task.`;
  if (d.task?.oneTurn != null) return `Auto is using ${model} for this question.`;
  const kind = PLAIN_TIER[d.task?.tier ?? ""];
  return `Auto switched to ${model} for this ${kind ?? "task"}. To choose a model yourself, type /router use <model>.`;
}

function v7OperatorStatusText(shadow: boolean, d: TurnDecision, applied: V7ApplyKind | null): string {
  const tier = d.task?.oneTurn != null ? `${d.task.oneTurn.reason === "simple_question" ? "question" : "quick question"}` : d.task?.tier ?? "unknown";
  const action = d.proposed ?? d.from ?? "unknown";
  const short = action.slice(action.indexOf("/") + 1);
  const head = shadow ? "router v7 shadow" : "router v7";
  if (d.reason === "user_hold") return `${head}: held by your selection (${d.from === null ? "unknown" : d.from.slice(d.from.indexOf("/") + 1)})`;
  if (!d.apply) return `${head}: ${tier} — stays on ${d.from === null ? "unknown" : d.from.slice(d.from.indexOf("/") + 1)} (${d.reason})`;
  // A switch that did not happen keeps the action in force; the proposal (and its tier) is not shown as active.
  if (applied === "rejected" || applied === "refused" || applied === "liveab_held") return `${head}: stays on ${d.from === null ? "unknown" : d.from.slice(d.from.indexOf("/") + 1)} (${d.reason}; switch ${applied})`;
  return shadow || applied === "shadow_suppressed" ? `${head}: would use ${short} (${tier}); nothing applied` : `${head}: ${short} (${tier})`;
}

/** The action spec of `a`, or null. */
export const specOrNull = (a: ExactAction | undefined | null): string | null => (a === undefined || a === null ? null : formatActionSpec(a));
