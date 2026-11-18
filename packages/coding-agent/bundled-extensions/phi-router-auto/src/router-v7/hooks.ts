/**
 * Router v7 turn routing hooks (docs/spec/router-v7.md): the D1-D3 turn decisions, compaction, holds and pins, the user
 * channel, sub-agent routing, live A/B and telemetry handlers, and the `/router` command body. Moved verbatim from
 * extensions/experimental-continuation-gate.ts so the standalone /auto entry (extensions/router-v7.ts) and the research
 * gate install the same code; each host passes its closure state as `RouterV7HookDeps`.
 */
import type { AsyncLocalStorage } from "node:async_hooks";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { RouterV7Runtime, RouterV7State, V7LiveAbProcessState } from "./state-types.ts";
import { operatorControlsOf } from "./operator-controls.ts";
import { V7UsageRecord, V7_LIVE_REVISION, loadV7Live, specOrNull, v7EgressJev, v7FreshSessionFact, v7FreshSessionHint, v7Prices, v7RowKind, v7SimpleFact, v7StatusText, v7SwitchNote, v7Tools, v7TurnDetail } from "../router-v41/v7-live.ts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { V7_TIERS, V7_USER_CHANNEL_REVISION, type V7Params } from "../router-v41/v7-types.ts";
import type { DecisionLogRecord, JevCallLog, RouterV41Params } from "../router-v41/types.ts";
import { formatActionSpec, parseActionSpec } from "../catalogue/selectable.ts";
import { supportedEfforts } from "../catalogue/snapshot.ts";
import { type JevClient } from "../layers/jev/client.ts";
import { maybeWithCircuitBreaker, type CircuitBreakingJevClient } from "../layers/jev/circuit-breaker.ts";
import { createOpenAIClassifier, openAIClassifierConfig } from "../layers/openai/client.ts";
import { resolveOpenAIApiKey } from "../layers/openai/api-key.ts";
import { SUBAGENT_V7_LIVE_REVISION, askSubagentWave, loadSubagentFacetQuestions, mintSubagentBrief, nameDigest, normaliseRunStatus, planV7SubagentCall, runBriefs, runFactsFrom, subagentEnvMode, type RunFacts, type RunOrigin, v7SubagentResultDetail, withSubagentGuidance } from "../router-v41/subagent-v7-live.ts";
import { subagentAuthorityGate } from "../router-v41/v7-authority-gate.ts";
import { currentAction } from "./phi-action.ts";
import { sameAction } from "../continuity/switch-policy.ts";
import { trailingTokensEstimate } from "../router-v41/target-window.ts";
import { inheritedDefaultGuardV7, latestHumanTask, runCompaction, runTurn, type TurnDecision, type TurnHold, type TurnInput, type TurnJevDeps, type TurnTools, type V7TaskState } from "../router-v41/turn-engine.ts";
import { known, type ExactAction, unknown as unknownEvidence } from "../contracts/core.ts";
import { V7_DEFAULT_ROW_SCHEMA, V7_PIN_SUBAGENTS_CONTROL, V7_USER_CHANNEL_ROW_KIND, type V7ApplyKind, type V7UserChannelDetail, type V7UserChannelFinalGate } from "../router-v41/v7-rows.ts";
import { initialLadderState } from "../router-v41/ladder.ts";
import { v41Actions, v41Header } from "../router-v41/live.ts";
import { classifyStartOrigin, modelSelectingArgv, outcomeSignalsOf } from "../router-v41/live-ab.ts";
import { INHERITED_DEFAULT_NOTICE_CONTROL, INHERITED_DEFAULT_OVERRIDE_CONTROL, INHERITED_GUARD_REVISION, LIVEAB_ASSIGNMENT_CONTROL, LIVEAB_CONTROL_START_CONTROL, LIVEAB_COST_BASIS, LIVEAB_ENV, LIVEAB_OUTCOME_SIGNAL_CONTROL, LIVEAB_PARENT_ENV, LIVEAB_SESSION_SUMMARY_CONTROL, LIVEAB_V7_ROW_REVISION, USER_FEEDBACK_CONTROL, noteSha256 } from "../router-v41/live-ab-types.ts";
import { SUBAGENT_TOOL, phiModelArg } from "../router-v41/subagent-routing.ts";
import { NOT_OBSERVED_WITHHELD, installTelemetryHooks, type TelemetryHooks, v7TelemetryRoute } from "../telemetry/phi-hooks.ts";
import { digestOf } from "../contracts/digest.ts";
import { ContinuityGateBoundary } from "../continuity/experimental-boundary.ts";
import { collectSessionContext, sessionContextSignals } from "../router-v41/session-context-signals.ts";
import { defaultV6Git, timedV6Git } from "./checkout-facts.ts";
import { V7_MODEL_ALIASES, loadAliasTable, scanUserMessages, type AliasTable, type PinScan } from "../router-v41/user-pin.ts";
import { V7_ROUTER_USAGE, applySubagentPin, parseV7RouterCommand, pinExclusion, planSubagentPin } from "../router-v41/v7-commands.ts";
import { V7_LIVEAB_ENTRY_TYPE, resolveV7LiveAbAssignment, type V7LiveAbAssignment, v7DrawnAssignment, v7LiveAbParentEnvValue, v7LiveAbStatusLine, v7UnitDecision } from "../router-v41/v7-liveab.ts";
import { servedFromHeaders } from "../router-v41/served-identity.ts";
import { V7_SUBAGENT_GUIDANCE, applySubagentPlan, type BriefDecision, type SubagentFacet, type SubagentPolicyContext, userNamedCandidate } from "../router-v41/subagent-policy.ts";
import { tierQuestions, type SingleQuestion } from "../router-v41/tier-choice.ts";
import { costRef, loadCardPrices, type CardPrices } from "../router-v41/no-raise.ts";
import { type UserPinQuestions, userPinQuestions } from "../router-v41/user-pin-jev-questions.ts";
import { AuthorTierLedger, BumpLedger, childSpawnEnv, type GitSnapshot } from "../router-v41/subagent-guards.ts";
import { V7_USER_PIN_CONTROL, askUserPinWaves, pinAnswered, pinJevOff, resolveMessagePin, sessionPinScan, type PinJevAnswers, type UserDefault, userPinRowDetail } from "../router-v41/user-pin-jev.ts";
import { execFile } from "node:child_process";
import { LEXICAL_PIN_SUMMARY, V7_JEV_LATE_CONTROL, V7_SUBAGENT_START_WITHDRAWN_CONTROL, V7_SUBAGENT_WAVE_UNSETTLED_CONTROL, type V7PinDetectorSummary, v7SubagentShadowDetail, v7SubagentStartDetail, v7SubagentStartShapeError } from "../router-v41/subagent-v7-rows.ts";
import { createHash } from "node:crypto";
import type { PhiModelLike } from "../contracts/catalogue.ts";
import { loadHintFiles } from "../router-v41/subagent-hints.ts";
import { SUBAGENT_RESULTS_CUSTOM_TYPE, agentModelLookup } from "../router-v41/subagent-live.ts";
import { jevSummary } from "../router-v41/subagent-shadow.ts";
import { SUBAGENT_SHADOW_CONTROL, subagentShadowShapeError } from "../router-v41/subagent-shadow-types.ts";
import { tierOfAction } from "../router-v41/tier-of-action.ts";
import { cardCallUsd } from "../router-v41/coldpoint-shadow.ts";
import type { RouterV7HostOptions, RouterV7HostRuntime, RouterV7ProcessState } from "./state-types.ts";
import type { ShadowFacade } from "../router-v41/shadow-facade.ts";
import type { ShadowSource } from "../router-v41/shadow-types.ts";

export interface RouterV7HookDeps<RT extends RouterV7HostRuntime> {
  readonly options: RouterV7HostOptions;
  readonly processState: RouterV7ProcessState;
  /** The `--router-shadow-only` flag (false where it is not registered: the standalone entry). */
  readonly shadowFlag: () => boolean;
  /** Real-Phi shadow mode source; null = applied mode. */
  readonly shadowSource: () => ShadowSource | null;
  readonly shadow: Pick<ShadowFacade, "task" | "setStatus">;
  readonly setterCause: AsyncLocalStorage<symbol>;
  readonly mutationToken: symbol;
  readonly boundary: () => ContinuityGateBoundary;
  readonly runtime: () => { readonly routerV41?: RT } | undefined;
  readonly record: (event: string, data?: Record<string, unknown>) => void;
  readonly v41Now: () => Date;
  readonly v41Log: (row: DecisionLogRecord, shadowExtra?: Readonly<Record<string, unknown>>, opts?: { readonly jevSpendAfterWrite?: boolean; readonly rt?: RT }) => Promise<boolean>;
  readonly obsAction: (ctx: ExtensionContext) => ExactAction | undefined;
  readonly warnLine: (text: string) => void;
  /** Provider calls seen in this process (a served observation belongs to the call it was read at). */
  readonly providerCalls: () => number;
  readonly v6Notify: (ctx: ExtensionContext | undefined, text: string, kind?: "info" | "warning") => void;
  readonly v41RecordId: () => string;
  readonly setStatusLine: (ctx: ExtensionContext | undefined, key: string, text: string) => void;
  readonly applyAtTurnStart: (ctx: ExtensionContext, target: ExactAction, current: ExactAction, cause: string) => Promise<Record<string, unknown>>;
  readonly v6PreviousExchange: (ctx: ExtensionContext, prompt: string) => { user: string; assistant: string };
  readonly v6Untracked: (root: string) => readonly string[] | null;
  readonly branchOf: (ctx: ExtensionContext) => readonly unknown[];
  readonly phiSessionIdOf: (ctx: ExtensionContext) => string | null;
  readonly liveAbEnv: () => Record<string, string | undefined>;
}

/** What the host's other handlers call into (session_start install, the coding gate's state, `/router`). */
export interface RouterV7Hooks {
  readonly v7rt: () => RouterV7Runtime | null;
  readonly v7state: () => RouterV7State | null;
  readonly installRouterV7: (p: V7Params, params: RouterV41Params, sessionId: string) => RouterV7Runtime;
  readonly routerV7InstallSummary: (v: RouterV7Runtime) => Record<string, unknown>;
  readonly routerV7Command: (args: string, ctx: ExtensionContext) => Promise<void>;
}

export function installRouterV7Hooks<RT extends RouterV7HostRuntime>(pi: ExtensionAPI, d: RouterV7HookDeps<RT>): RouterV7Hooks {
  const { options, processState, shadowSource, shadow, setterCause, mutationToken, boundary, runtime, record, v41Now, v41Log, obsAction, warnLine,
    v6Notify, v41RecordId, setStatusLine, applyAtTurnStart, v6PreviousExchange, v6Untracked, branchOf, phiSessionIdOf, liveAbEnv } = d;
  // ================================================================ ROUTER-V7 (slice S3: turn routing, shadow)
  // docs/spec/router-v7.md §v7.4 D1, §v7.5 D2, §v7.5.2 D2c, §v7.6 D3, §v7.7 holds, §v7.9.1 rows. Self-contained: its own
  // handlers, per-session state (processState.routerV7) and decision rows; the pure decisions are turn-engine.ts and the
  // glue v7-live.ts. Applied mode is slice S4: installRouterV41 refuses a v7 arm unless shadow is on, so every apply here
  // goes through the shadow facade (a logged `shadow_suppressed` no-op; Phi's model and effort never move).
  const v7rt = (): RouterV7Runtime | null => runtime()?.routerV41?.v7 ?? null;
  const v7Fresh = (): RouterV7State => ({ seq: 0, decisionPoints: 0, task: null, taskIndex: 0, usage: new V7UsageRecord(), firstMessageSeen: false, sessionReason: null, sessionHasMessages: false,
    running: false, hold: null, lastUserSelect: null, routerApplied: null, systemDigest: null, toolsDigest: null, lastPrompt: "", lastChannelUser: null, pendingCompaction: null, served: null, jevOffNotified: false,
    startUntracked: null, pinSubagents: null, servingKey: 0, servingRefusalKey: 0, servingStart: null });
  const v7state = (): RouterV7State | null => (v7rt() === null ? null : processState.routerV7 ??= v7Fresh());
  /** Hook time: the injected clock (tests), else when the hook fired (shadow handlers run lagged), else now. */
  const v7Clock = (): number => (options.now !== undefined ? options.now() : shadow.task()?.atMs ?? Date.now());
  /** A repo file's bytes (repo-relative; v7 data tables). */
  const v7Bytes = (path: string): Uint8Array => {
    if (path.startsWith("/") || path.split("/").includes("..")) throw new Error(`router v7: data path must be repo-relative: ${path}`);
    return readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)));
  };
  /** installRouterV41 → the v7 runtime: tables, question files and pins (fail closed), and the turn-wave Jev client. */
  const installRouterV7 = (p: V7Params, params: RouterV41Params, sessionId: string): RouterV7Runtime => {
    if (params.pool === undefined) throw new Error("params.v7 requires params.pool");
    // §v7.14.1 / SPEC §31: a live A/B starts only with a fixed unit count (plannedUnits); null = no A/B may start, so the
    // arm is refused (plain Phi) rather than run unrandomised. In shadow there is no control arm and no A/B (skipped).
    const shadowFlag = d.shadowFlag();
    if (p.switches.liveAB !== null && p.switches.liveAB.plannedUnits === null && !shadowFlag && params.switches.shadowOnly !== true) {
      throw new Error("router v7: switches.liveAB.plannedUnits is null — the live A/B has no fixed unit count, so it may not start (§v7.14.1; fix plannedUnits and get the SPEC §31 approval first)");
    }
    const tables = loadV7Live(p, params.pool.map((e) => formatActionSpec(e.action)), v7Bytes);
    let jev: JevClient | null;
    let jevWhy: string;
    let breaker: CircuitBreakingJevClient["breaker"] | null = null;
    const withBreaker = (c: JevClient): JevClient => {
      const b = maybeWithCircuitBreaker(c, params.jev.circuitBreaker, options.now);
      breaker = (b as Partial<CircuitBreakingJevClient>).breaker ?? null;
      return b;
    };
    const config = openAIClassifierConfig(options.routerV7OpenAI === undefined ? process.env : { PHI_ROUTER_OPENAI_MODEL: options.routerV7OpenAI.model });
    const legacyInjected = options.routerV7OpenAI === undefined && options.routerV41Jev !== undefined;
    const classifier = Object.freeze({ provider: legacyInjected ? "legacy-injected" as const : "openai" as const,
      model: legacyInjected ? params.jev.pinnedModel : config.model,
      answerSemantics: legacyInjected ? "provider_distribution" as const : "decision_indicator" as const });
    if (options.routerV7OpenAI !== undefined) {
      jev = options.routerV7OpenAI.client === null ? null : v7EgressJev(withBreaker(options.routerV7OpenAI.client), sessionId);
      jevWhy = jev === null ? "injected OpenAI null: deterministic path" : `injected OpenAI client; expected ${config.model}`;
    } else if (legacyInjected) {
      jev = options.routerV41Jev == null ? null : v7EgressJev(withBreaker(options.routerV41Jev), sessionId);
      jevWhy = jev === null ? "injected null: deterministic path" : "injected legacy client";
    } else if (process.env.PHI_ROUTER_CLASSIFIER === "off" || resolveOpenAIApiKey() === "") {
      jev = null;
      jevWhy = `${process.env.PHI_ROUTER_CLASSIFIER === "off" ? "classifier off" : "dedicated OpenAI classifier key missing"}: deterministic path (default ${p.defaultTier}); no Jev fallback`;
    } else {
      // Egress wrapper outermost: preserve the real-session label before the breaker mints any input.
      jev = v7EgressJev(withBreaker(createOpenAIClassifier({ model: config.model, timeoutMs: p.deadlineMs })), sessionId);
      jevWhy = `OpenAI ${config.model} decision indicators, ${p.deadlineMs} ms deadline per decision point`;
    }
    return Object.freeze({ classifier, params: p, tables, jev, jevWhy, breaker, codingGateDeclared: params.switches.codingGate === true || p.switches.codingGate, sessionId, cwd: options.cwd ?? process.cwd() });
  };
  /** gate_installed detail for a v7 arm (what runs, what is pinned, what is not wired yet). */
  const routerV7InstallSummary = (v: RouterV7Runtime): Record<string, unknown> => ({
    revision: V7_LIVE_REVISION, armRevision: v.params.revision, classifier: v.classifier, mode: shadowSource() !== null ? "shadow" : "applied", jev: v.jev === null ? "off" : "on", jevWhy: v.jevWhy, pins: { ...v.tables.pins },
    decisionPoints: [`D1 relation + ${v.params.cacheState.revision}`, "D2 tier pick + switch-cost/v1", "D2c compaction", "D3 inherited-default guard"],
    userChannel: v.params.userChannel == null ? "off (params.v7.userChannel absent)" : v.params.userChannel.error !== null ? `off (invalid: ${v.params.userChannel.error})`
      : { revision: v.params.userChannel.revision, tools: v.params.userChannel.tools.filter((t) => !V7_CHANNEL_NEVER.has(t)), ignored: v.params.userChannel.tools.filter((t) => V7_CHANNEL_NEVER.has(t)) },
    codingGate: !v.codingGateDeclared ? "off" : `router:v6-next coding gate v3 (codingGateNoLadderStop, home creates, extra rules; ${v.params.switches.codingGateJev ? "Jev CG checks log only" : "Jev CG checks off: codingGateJev false"})`,
    notWired: v.params.switches.subagentRouting ? [] : ["sub-agent routing (switches.subagentRouting off on this arm; /router pin is refused)"],
    subagents: v.params.subagents === null ? null : { revision: SUBAGENT_V7_LIVE_REVISION, authorityDeclared: v.params.subagents.authority, gate: (options.v7SubagentAuthority?.() ?? subagentAuthorityGate()).basis,
      facets: [...v.params.subagents.facets], env: subagentEnvMode(v7SubEnv()).why, guidance: v.params.subagents.guidance },
  });
  /** The runtime is built once per process, so a client survives /auto revoking its key at a later session; it then sends nothing. */
  const v7ClassifierLive = (v: RouterV7Runtime): boolean =>
    v.jev !== null && (v.classifier.provider !== "openai" || (options.openAIAuthAvailable ?? (() => resolveOpenAIApiKey() !== ""))());
  const v7Status = (ctx: ExtensionContext | undefined, text: string): void => {
    if (shadowSource() !== null) shadow.setStatus(text);
    else setStatusLine(ctx, "router", text);
  };
  const v7PhiSessionHasMessages = (ctx: ExtensionContext): boolean => {
    try { return ((ctx.sessionManager?.getBranch?.() ?? []) as readonly { type?: unknown }[]).some((e) => e?.type === "message"); } catch { return true; }
  };
  /**
   * Engine inputs shared by the turn and compaction paths. `pointsBefore`: decision points counted before the one being
   * decided (a typed message is counted on arrival; a user-channel step only once settled, so it passes the current count).
   */
  const v7Inputs = (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, trailingExtra: number, firstMessage = false, pointsBefore = s.decisionPoints - 1) => {
    const rt = runtime()!.routerV41!;
    const current = currentAction(ctx);
    const real = obsAction(ctx);
    // Shadow: the router's (virtual) action has no served calls of its own; the cache evidence is the line Phi really served.
    const basisAction = shadowSource() !== null && real !== undefined && (current === undefined || !sameAction(current, real)) ? real : current;
    const cacheBasis = basisAction !== current ? "served_line_shadow" as const : "current_line" as const;
    const line = basisAction === undefined ? "unknown" : `${basisAction.providerId}/${basisAction.modelId}`;
    const now = v7Clock();
    // cache-state/v2: the first message of a fresh session (no served call, no prior conversation on the branch) is cold.
    // An absent sessionManager / getBranch is an unreadable branch (not an empty one): not fresh (§v7.4).
    const sm = ctx.sessionManager as { getBranch?: () => unknown } | undefined;
    const branch = typeof sm?.getBranch === "function" ? () => sm.getBranch!() as readonly unknown[] : null;
    const fresh = firstMessage ? v7FreshSessionFact({ firstMessage, servedCalls: s.usage.servedCount(), branch, reason: s.sessionReason }) : null;
    const cache = s.usage.estimate(v.params, now, line, v.tables.card, fresh);
    const lc = s.usage.lastContext();
    let trailing = 0;
    try { trailing = trailingTokensEstimate(branchOf(ctx)); } catch { trailing = 0; }
    const registry = (ctx as { modelRegistry?: { find?: (p: string, m: string) => unknown } }).modelRegistry;
    const tools = v7Tools(v.params, v.tables, rt.section.params.params.pool!, { registryFind: typeof registry?.find === "function" ? (p, m) => registry.find!(p, m) : null,
      contextTokens: lc.tokens, unitModel: lc.unitModel, trailingTokens: trailing + trailingExtra, current: current ?? null, callsSoFar: 0 });
    const holdOf = (): TurnHold | null => {
      const h = s.hold;
      if (h === null) return null;
      // A selection made since the previous decision point (typed message or settled answer) is this decision's own choice:
      // it holds whatever the relation.
      return h.kind === "user_pin" || h.atPoint === pointsBefore ? { kind: "user_pin", action: h.action } : { kind: "manual_task", action: h.action };
    };
    const deps: TurnJevDeps = { client: v.jev, relationFile: v.tables.relationFile, tierFile: v.tables.tierFile, facetFiles: v.tables.facetFiles, codeFloorFile: v.tables.codeFloorFile, now: options.now ?? Date.now,
      maxInFlight: v.params.jevConcurrency, pinnedModel: v.classifier.model };
    return { current, cache, cacheBasis, tools, hold: holdOf(), deps, now, idleMs: lc.endedAt === null ? null : Math.max(0, now - lc.endedAt) };
  };
  /** Apply a decision's proposal at the quiescent boundary (shadow: the facade's logged no-op). */
  const v7Apply = async (ctx: ExtensionContext, d: TurnDecision, current: ExactAction | undefined): Promise<{ readonly kind: V7ApplyKind; readonly reason: string | null }> => {
    if (!d.apply || d.proposed === null) return { kind: "none", reason: null };
    if (current === undefined) return { kind: "refused", reason: "current exact action unknown" };
    let target: ExactAction;
    try { target = parseActionSpec(d.proposed); } catch (error) { return { kind: "rejected", reason: `unparseable proposal: ${(error as Error).message}`.slice(0, 200) }; }
    const r = await applyAtTurnStart(ctx, target, current, `router-v7:${d.reason}`);
    const kind = String(r.kind);
    const reason = typeof r.reason === "string" ? r.reason.slice(0, 200) : null;
    if (kind === "applied") return { kind: shadowSource() !== null ? "shadow_suppressed" : "applied", reason: shadowSource() !== null ? "shadow mode: model/effort setters are logged no-ops" : null };
    return { kind: kind === "unchanged" || kind === "refused" || kind === "rejected" ? kind : "rejected", reason };
  };
  /** One v7 decision row (+ its turn_default companion); returns whether it was written. */
  const v7Row = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, d: TurnDecision, x: { readonly apply: { readonly kind: V7ApplyKind; readonly reason: string | null }; readonly cacheBasis: "current_line" | "served_line_shadow";
    readonly message: Parameters<typeof v7TurnDetail>[1]["message"]; readonly t0: number; readonly tokensBefore?: number | null; readonly hold: TurnHold | null;
    readonly freshSessionHint?: ReturnType<typeof v7FreshSessionHint>; readonly channel?: Omit<V7UserChannelDetail, "decisionKind">;
    /** User-channel rows: the origin message seq and task index (captured when staged), and an origin no longer live (applied unknown). */
    readonly origin?: { readonly seq: number; readonly taskIndex: number; readonly live: boolean; readonly rt?: RT; readonly step?: number } }): Promise<void> => {
    const rt = x.origin?.rt ?? runtime()!.routerV41!;
    const st = x.origin?.rt !== undefined ? { step: x.origin.step ?? 0 } : processState.routerV41 ??= { started: true, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const logOpts = x.origin?.rt === undefined ? undefined : { rt: x.origin.rt };
    const decisionKind = v7RowKind(d);
    if (decisionKind === null) { record("router_v7_turn", { reason: d.reason }); return; }
    const kind = x.channel === undefined ? decisionKind : V7_USER_CHANNEL_ROW_KIND;
    const turnDetail = v7TurnDetail(d, { taskIndex: x.origin?.taskIndex ?? s.taskIndex, cacheBasis: x.cacheBasis, apply: x.apply, hold: x.hold, message: x.message, decisionMs: performance.now() - x.t0, ...(x.tokensBefore === undefined ? {} : { tokensBefore: x.tokensBefore }),
      ...(x.freshSessionHint === undefined ? {} : { freshSessionHint: x.freshSessionHint }) });
    const detail = x.channel === undefined ? turnDetail : { ...turnDetail, channel: { ...x.channel, decisionKind } };
    const proposedSpec = d.proposed ?? d.from;
    let proposed: ExactAction | null = null;
    try { proposed = proposedSpec === null ? null : parseActionSpec(proposedSpec); } catch { proposed = null; }
    const recordId = v41RecordId();
    const seq = x.origin?.seq ?? s.seq;
    const messageKey = seq > 0 ? { messageKey: `${v.sessionId}:m${seq}` } : {};
    const applied = x.origin?.live === false ? undefined : currentAction(ctx);
    await v41Log({ ...v41Header(rt.log, recordId, v41Now(), st.step), kind, v7: detail, jevCalls: d.jevCalls,
      actions: v41Actions(proposed, applied, d.proposed === null ? `router-v7:${d.reason} (stay)` : `router-v7:${d.reason}`), ...messageKey } as unknown as DecisionLogRecord, undefined, logOpts);
    if (d.default !== null) {
      await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), st.step), kind: "turn_default",
        v7: { schema: V7_DEFAULT_ROW_SCHEMA, decisionRecordId: recordId, decisionKind: kind, why: d.default.why, tier: d.default.tier },
        actions: v41Actions(proposed, applied, `router-v7:default_unavailable (${d.default.why})`), ...messageKey } as unknown as DecisionLogRecord, undefined, logOpts);
    }
  };
  /** D3 (§v7.6) at the first user message when D2 did not already move the session: notice / apply / log, explicit picks untouched. */
  const v7InheritedGuard = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, d: TurnDecision, current: ExactAction | undefined): Promise<void> => {
    if (current === undefined) return;
    const o = classifyStartOrigin({ argv: options.argv ?? process.argv, sessionReason: s.sessionReason, sessionHasMessages: s.sessionHasMessages, current: formatActionSpec(current),
      lastUserSelect: s.lastUserSelect, routerApplied: s.routerApplied });
    const pick = d.pick?.turnAction ?? d.proposed;
    const oneMProvider = v.params.longContext.oneM.slice(0, v.params.longContext.oneM.indexOf("/"));
    const g = inheritedDefaultGuardV7({ params: v.params, origin: o.origin, firstUserMessage: true, current: formatActionSpec(current), pick, score: v.tables.score,
      prices: (a) => { try { const x = parseActionSpec(a); return v7Prices(v.tables.card, `${x.providerId === oneMProvider ? "exowatt" : x.providerId}/${x.modelId}`); } catch { return null; } },
      tokenRatio: v.tables.tokenRatio });
    record("router_v7_inherited_default", { origin: o.origin, evidence: o.evidence, current: formatActionSpec(current), pick, decision: g.kind, ...(g.kind === "none" ? { why: g.reason } : { evidence2: g.evidence }) });
    if (g.kind === "none" || g.kind === "log") return;
    const rt = runtime()!.routerV41!;
    const st = processState.routerV41!;
    const base = { revision: INHERITED_GUARD_REVISION, origin: o.origin, originEvidence: o.evidence.map((e) => e.slice(0, 120)).slice(0, 8), current: formatActionSpec(current), target: g.target, arm: null, factor: null };
    let target: ExactAction | null = null;
    try { target = parseActionSpec(g.target); } catch { target = null; }
    if (g.kind === "notice") {
      await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), st.step), kind: "control", control: INHERITED_DEFAULT_NOTICE_CONTROL,
        detail: { ...base, mode: "notice", outcome: "shown", applyReason: null }, actions: v41Actions(target, currentAction(ctx), "router-v7:inherited-default-guard (notice)"),
        messageKey: `${v.sessionId}:m${s.seq}` } as unknown as DecisionLogRecord);
      v6Notify(ctx, g.text);
      return;
    }
    const r = target === null ? { kind: "rejected", reason: "unparseable target" } : await applyAtTurnStart(ctx, target, current, "router-v7:inherited-default-override");
    if (r.kind === "applied") s.routerApplied = g.target;
    await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), st.step), kind: "control", control: INHERITED_DEFAULT_OVERRIDE_CONTROL,
      detail: { ...base, mode: "apply", outcome: String(r.kind), applyReason: typeof r.reason === "string" ? r.reason.slice(0, 200) : null },
      actions: v41Actions(target, currentAction(ctx), "router-v7:inherited-default-guard (apply)"), messageKey: `${v.sessionId}:m${s.seq}` } as unknown as DecisionLogRecord);
    if (r.kind === "applied") v6Notify(ctx, g.text);
  };
  /**
   * Serving's task start (S4 review fix 1): a v7 turn start or re-pick (and any applied v7 switch) is a task change for
   * serving — the action the router keeps in force becomes serving's intended action (in_force), a transient refusal
   * retargets the stand-in (refused), a lasting rejection drops it (rejected), a hold keeps the stand-in returning (held).
   * Read by serving's own before_agent_start handler, which runs after this one. Shadow: no task start (nothing applied).
   */
  const v7NoteServingStart = (ctx: ExtensionContext, s: RouterV7State, d: TurnDecision, kind: string): void => {
    if (shadowSource() !== null) return;
    const repick = d.kind === "turn_start" || d.kind === "turn_repick";
    if (d.reason === "policy_error" || !(repick || kind === "applied")) return;
    const cur = currentAction(ctx);
    let target: ExactAction | undefined;
    try { target = d.proposed === null ? undefined : parseActionSpec(d.proposed); } catch { target = undefined; }
    const status = kind === "applied" || kind === "unchanged" || kind === "none" ? "in_force" as const : kind === "refused" ? "refused" as const : kind === "rejected" ? "rejected" as const : "held" as const;
    const action = status === "in_force" ? cur : target ?? cur;
    if (action === undefined) return;
    s.servingStart = { action, status };
    s.servingKey += 1;
    if (repick) s.servingRefusalKey += 1;
  };
  // ---------------------------------------------------------------- §v7.4.1 user channel
  // An answer the user gives through an explicitly configured tool (params.v7.userChannel.tools) is a decision point
  // inside the run: the step's first answer runs D1 + D2 on its text, later answers in the same step are follow-up
  // reassessments against the step's pending task and action. Decisions are staged at tool_result (no model change there)
  // and settled once at the step's turn_end — before Phi's prepareNextTurn reads the model for the next call: one
  // transition from the actual incumbent, re-priced there, and one text-free user_channel row per answer.
  /** File/command tools: their results are never a human answer, even when listed. */
  const V7_CHANNEL_NEVER: ReadonlySet<string> = new Set(["bash", "read", "write", "edit", "grep", "find", "ls", SUBAGENT_TOOL]);
  type V7ChannelOutcome = { readonly kind: V7ApplyKind; readonly reason: string | null };
  interface V7ChannelEntry {
    readonly d: TurnDecision; readonly phase: "first" | "later"; readonly tool: string; readonly chars: number; readonly ms: number;
    readonly cacheBasis: "current_line" | "served_line_shadow"; readonly hold: TurnHold | null; readonly idleMs: number | null;
    /** The actual action in force when the answer was decided (null = unknown). */
    readonly incumbent: string | null;
    /** Origin message seq and task index when staged (rows); the answer text stays in memory, never in a row. */
    readonly seq: number; readonly taskIndex: number; readonly text: string;
    /** The decision-log runtime and log step when staged (an answer invalidated in flight is logged there, never in a newer session). */
    readonly rt: RT | undefined; readonly logStep: number;
  }
  interface V7ChannelStep {
    readonly gen: number; firstUsed: boolean; queue: Promise<void>; readonly entries: V7ChannelEntry[];
    /** Runtime and session state the step's answers were decided in (null = none staged). */
    v: RouterV7Runtime | null; s: RouterV7State | null;
    /** The step's pending virtual task (undefined = none staged: the session's task). */
    task: V7TaskState | null | undefined;
    /** The step's pending action: the last answer's wanted switch (null = none; the incumbent stays). */
    pending: string | null;
    /** Operator epoch when the step's first answer was staged (null = none staged). */
    operatorAt: number | null;
  }
  /** An invalid params.v7.userChannel section was shown to the user (once per process). */
  let v7ChannelInvalidWarned = false;
  /** Bumped by every operator act that outranks a staged answer: a /model or effort selection, /router use, /router unpin. */
  let v7OperatorEpoch = 0;
  const v7ChannelFresh = (gen: number): V7ChannelStep => ({ gen, firstUsed: false, queue: Promise.resolve(), entries: [], v: null, s: null, task: undefined, pending: null, operatorAt: null });
  let v7Chan = v7ChannelFresh(0);
  /** The previous exchange for Q-REL: the branch's, with the last settled user-channel answer as the user text when there is one. */
  const v7PreviousExchange = (ctx: ExtensionContext, s: RouterV7State, prompt: string): { user: string; assistant: string } => {
    const ex = v6PreviousExchange(ctx, prompt);
    return s.lastChannelUser === null ? ex : { ...ex, user: s.lastChannelUser };
  };
  /** Each answer's row, written once (settled or invalidated); never the answer text, args, details or tool-call ids. */
  const v7ChannelRows = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, entries: readonly V7ChannelEntry[], outcomes: readonly V7ChannelOutcome[],
    o: { readonly live?: boolean; readonly captured?: boolean; readonly finalGate?: { readonly at: number; readonly detail: V7UserChannelFinalGate };
      /**
       * Settled steps: the indexes whose decision was committed, whose staged move a later answer superseded, and the step's one
       * transition (default none).
       */
      readonly committed?: ReadonlySet<number>; readonly superseded?: ReadonlySet<number>; readonly effective?: number } = {}): Promise<void> => {
    const now = performance.now();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      try {
        await v7Row(ctx, v, s, e.d, { apply: outcomes[i]!, cacheBasis: e.cacheBasis, hold: e.hold, t0: now - e.ms,
          channel: { revision: V7_USER_CHANNEL_REVISION, phase: e.phase, tool: e.tool, committed: o.committed?.has(i) ?? false, superseded: o.superseded?.has(i) ?? false, effective: o.effective === i,
            ...(o.finalGate?.at === i ? { finalGate: o.finalGate.detail } : {}) },
          origin: o.captured === true ? { seq: e.seq, taskIndex: e.taskIndex, live: o.live ?? true, ...(e.rt === undefined ? {} : { rt: e.rt }), step: e.logStep } : { seq: e.seq, taskIndex: s.taskIndex, live: true },
          message: { seq: e.seq, chars: e.chars, attachments: 0, firstOfSession: false, idleMs: e.idleMs, simpleQuestion: null } });
      } catch (error) {
        record("router_v7_user_channel_row_error", { phase: e.phase, message: String((error as Error)?.message ?? error).slice(0, 200) });
      }
    }
  };
  const v7ChannelRefusals = (entries: readonly V7ChannelEntry[], reason: string): V7ChannelOutcome[] =>
    entries.map((e) => (e.d.apply && e.d.proposed !== null ? { kind: "refused", reason } : { kind: "none", reason: null }));
  /**
   * Drop the step's staged answers before they reach a boundary (a new user message, turn_start without turn_end, a new Phi
   * session) and start a fresh step; in-flight decisions are discarded. Each staged answer still gets its row (refused, its
   * Jev calls kept) while the same runtime and session state are live; otherwise only a counted diagnostic (no other session's log).
   */
  const v7ChannelInvalidate = async (ctx: ExtensionContext, why: string): Promise<void> => {
    const step = v7Chan;
    v7Chan = v7ChannelFresh(step.gen + 1);
    if (step.entries.length === 0) return;
    record("router_v7_user_channel_invalidated", { why, answers: step.entries.length, jevCalls: step.entries.reduce((a, x) => a + x.d.jevCalls.length, 0) });
    if (step.v !== null && step.s !== null && step.v === v7rt() && step.s === processState.routerV7) {
      await v7ChannelRows(ctx, step.v, step.s, step.entries, v7ChannelRefusals(step.entries, `invalidated before the boundary: ${why}`));
    }
  };
  /** The answer text of an eligible tool result: an exact listed name (never a denylisted one), successful, nonempty text blocks only. */
  const v7ChannelAnswer = (v: RouterV7Runtime, event: { readonly toolName?: unknown; readonly isError?: unknown; readonly content?: unknown }): { tool: string; text: string } | null => {
    const uc = v.params.userChannel;
    if (uc == null || uc.error !== null) return null;
    const tool = event.toolName;
    if (typeof tool !== "string" || !uc.tools.includes(tool) || V7_CHANNEL_NEVER.has(tool) || event.isError !== false || !Array.isArray(event.content)) return null;
    const text = (event.content as { type?: unknown; text?: unknown }[]).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n");
    return text.trim() === "" ? null : { tool, text };
  };
  /** One staged decision on an answer, against the step's pending task and action (cache and context from the actual line). */
  const v7ChannelDecide = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, step: V7ChannelStep, a: { tool: string; text: string }, phase: "first" | "later"): Promise<void> => {
    if (step !== v7Chan || v7state() !== s) return;
    const t0 = performance.now();
    const seq = s.seq, taskIndex = s.taskIndex, rt0 = runtime()?.routerV41, logStep = processState.routerV41?.step ?? 0;
    let d: TurnDecision;
    let inputs: ReturnType<typeof v7Inputs>;
    try {
      inputs = v7Inputs(ctx, v, s, Math.ceil(a.text.length / 4), false, s.decisionPoints);
      const input: TurnInput = { params: v.params, current: step.pending ?? specOrNull(inputs.current), task: step.task === undefined ? s.task : step.task, hold: inputs.hold, cache: inputs.cache,
        simpleQuestion: null, tools: inputs.tools,
        message: { text: a.text, attachments: 0, firstOfSession: false, notDecisionPoint: null, previous: phase === "first" ? v7PreviousExchange(ctx, s, "") : null, idleMs: inputs.idleMs,
          ...(phase === "later" ? { laterAnswer: true } : {}) } };
      d = await runTurn(input, inputs.deps);
    } catch (error) {
      record("router_v7_user_channel_error", { phase, message: String((error as Error)?.message ?? error).slice(0, 300) });
      return;
    }
    const entry: V7ChannelEntry = { d, phase, tool: a.tool, chars: a.text.length, ms: performance.now() - t0, cacheBasis: inputs.cacheBasis, hold: inputs.hold, idleMs: inputs.idleMs,
      incumbent: specOrNull(inputs.current), seq, taskIndex, text: a.text, rt: rt0, logStep };
    if (step !== v7Chan || v7state() !== s) {
      // Invalidated while the wave ran: the answer still gets its own row (refused, its structured Jev calls kept) in the
      // decision log, runtime, log step, session, message and task index captured when it was staged; nothing is applied and no
      // task or model state is written. A session that is no longer live leaves the applied action unknown.
      const known = d.jevCalls.reduce((x, c) => x + (c.costUsd.state === "known" ? (c.costUsd as { value?: number }).value ?? 0 : 0), 0);
      record("router_v7_user_channel_invalidated", { why: "invalidated while the answer's wave ran", answers: 1, jevCalls: d.jevCalls.length, knownJevUsd: known, row: rt0 !== undefined });
      if (rt0 !== undefined) await v7ChannelRows(ctx, v, s, [entry], v7ChannelRefusals([entry], "invalidated before the boundary while its wave ran"), { captured: true, live: s === processState.routerV7 && v === v7rt() });
      return;
    }
    step.v = v;
    step.s = s;
    step.entries.push(entry);
    if (d.kind !== "none" && d.reason !== "policy_error") step.task = d.task;
    if (d.apply && d.proposed !== null) step.pending = d.proposed;
  };
  /**
   * The one transition (pending action, from the actual incumbent) at a settled turn_end, re-priced with fresh inputs (the
   * step's sibling results included): the target must still fit its window, and a cheaper target must pass switch-cost/v1
   * from the incumbent now (an intermediate virtual step is never priced). Returns the hold reason (null = pass) and the inputs.
   */
  const v7ChannelFinalGate = (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, target: string, incumbent: string): { held: string | null; detail: V7UserChannelFinalGate } => {
    const out = (verdict: V7UserChannelFinalGate["verdict"], why: string, x: Partial<V7UserChannelFinalGate> = {}) => ({ held: verdict === "held" ? why : null,
      detail: { verdict, why, window: null, costComparison: null, switchCost: null, ...x } as V7UserChannelFinalGate });
    let fresh: ReturnType<typeof v7Inputs>;
    try { fresh = v7Inputs(ctx, v, s, 0); } catch (error) { return out("held", `final transition not re-priced: ${String((error as Error)?.message ?? error).slice(0, 120)}`); }
    const tools: TurnTools = fresh.tools;
    let window: Readonly<Record<string, unknown>> | null = null;
    try { window = tools.windowGate === null ? null : tools.windowGate(parseActionSpec(target)) as unknown as Readonly<Record<string, unknown>>; }
    catch (error) { return out("held", `final transition window not rechecked: ${String((error as Error)?.message ?? error).slice(0, 120)}`); }
    const wv = (window as { verdict?: unknown } | null)?.verdict;
    if (wv === "exceeds" || wv === "unknown") return out("held", `final transition ${incumbent} -> ${target} held: target window ${wv === "exceeds" ? "exceeded" : "unknown"} on the step's context`, { window });
    // The engine's rule (gatePick): a cold incumbent line has nothing to lose, so no switch-cost gate.
    if (fresh.cache.state === "cold") return out("pass", "cold incumbent line: no switch-cost gate", { window });
    const rank = (t: string): number => (V7_TIERS as readonly string[]).indexOf(t);
    const tc = tools.tierOfAction(incumbent), tt = tools.tierOfAction(target);
    const cmp = tools.compare(incumbent, target);
    const costComparison = cmp as unknown as Readonly<Record<string, unknown>>;
    if (cmp.verdict === "not_cheaper" || (cmp.verdict === "unknown" && tc !== "unknown" && tt !== "unknown" && rank(tt) > rank(tc))) return out("pass", "not cheaper than the incumbent: no switch-cost gate", { window, costComparison });
    const sc = tools.switchCost(incumbent, target);
    const switchCost = sc as unknown as Readonly<Record<string, unknown>>;
    return sc.verdict === "pass" ? out("pass", "switch cost passes from the incumbent", { window, costComparison, switchCost })
      : out("held", `final transition ${incumbent} -> ${target} held: switch cost ${sc.verdict} from the incumbent`, { window, costComparison, switchCost });
  };
  /** turn_end: the authority and incumbent rechecks, the one apply, the task commit, the rows. */
  const v7ChannelSettle = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, step: V7ChannelStep): Promise<void> => {
    const entries = step.entries;
    const before = currentAction(ctx);
    const incumbent = specOrNull(before);
    const lab = processState.v7LiveAB;
    const arm = lab?.current.arm ?? "router";
    const overridden = step.operatorAt !== null && step.operatorAt !== v7OperatorEpoch ? "an operator selection or /router control since the answer was staged"
      : entries.some((e) => e.incumbent !== incumbent) ? "the action in force changed since the answer was staged" : null;
    let eff = -1;
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i]!.d.apply && entries[i]!.d.proposed !== null) { eff = i; break; }
    const outcomes = v7ChannelRefusals(entries, overridden ?? "superseded by a later answer in this step");
    // Serving sees a superseded or final-gate-held move as no move: the incumbent stays in force (never a stand-in retarget).
    const servingKind: string[] = outcomes.map((o) => (overridden === null && o.kind === "refused" ? "none" : o.kind));
    let finalGate: { at: number; detail: V7UserChannelFinalGate } | undefined;
    let heldFinal = false;
    if (overridden === null && eff >= 0) {
      const d = entries[eff]!.d;
      const target = step.pending ?? d.proposed!;
      const g = incumbent === null ? null : v7ChannelFinalGate(ctx, v, s, target, incumbent);
      if (g !== null) finalGate = { at: eff, detail: g.detail };
      heldFinal = g?.held != null;
      outcomes[eff] = g?.held != null ? { kind: "refused", reason: g.held.slice(0, 200) }
        : arm === "router" ? await v7Apply(ctx, { ...d, proposed: target }, before) : { kind: "liveab_held", reason: `live A/B ${arm} unit: the router's pick is logged, not applied` };
      servingKind[eff] = heldFinal ? "none" : outcomes[eff]!.kind;
    }
    const committed: number[] = [];
    if (overridden === null) {
      for (let i = 0; i < entries.length; i++) {
        const d = entries[i]!.d;
        if (d.kind === "none" || d.reason === "policy_error") continue;
        const o = outcomes[i]!;
        // A follow-up move whose switch was refused or rejected at apply leaves the task as it was; later answers chained on
        // it are dropped. A final-gate hold is a hold (as warm_new_task_held): the latest demand is the task, the incumbent stays.
        if (i === eff && !heldFinal && (o.kind === "refused" || o.kind === "rejected") && (d.reason === "jev_reassess_up" || d.reason === "jev_reassess_down" || d.reason === "code_floor_up")) break;
        if (d.kind === "turn_start") s.taskIndex += 1;
        s.task = d.task;
        committed.push(i);
        if (d.holdEnded && s.hold?.kind === "manual_task") {
          record("router_v7_hold_released", { action: s.hold.action, reason: "new task (user-channel answer)" });
          v6Notify(ctx, `router: your model selection (${s.hold.action}) applied to the previous task; the router resumes for this new task`);
          s.hold = null;
        }
      }
    }
    // An answer is routed like a message (§v7.4.1): a step that settled without an operator override is a decision point, so a
    // selection made before it held it and is task-scoped from here (§v7.7).
    if (overridden === null) s.decisionPoints += 1;
    // §v7.4.1: the last settled answer is the previous routing user text for the next answer or typed message (memory only).
    if (committed.length > 0) s.lastChannelUser = entries[committed.at(-1)!]!.text;
    const effOutcome = eff >= 0 ? outcomes[eff]! : null;
    const moved = effOutcome !== null && (effOutcome.kind === "applied" || effOutcome.kind === "shadow_suppressed");
    if (moved) s.routerApplied = step.pending ?? entries[eff]!.d.proposed;
    if (effOutcome?.kind === "applied" && lab !== undefined) lab.routerSwitches += 1;
    const superseded = new Set<number>();
    if (overridden === null) for (let i = 0; i < eff; i++) if (entries[i]!.d.apply && entries[i]!.d.proposed !== null) superseded.add(i);
    await v7ChannelRows(ctx, v, s, entries, outcomes, { committed: new Set(committed), superseded, ...(overridden === null && eff >= 0 ? { effective: eff } : {}),
      ...(finalGate === undefined ? {} : { finalGate }) });
    if (arm !== "router") return;
    // Serving's task start (consumed by serving's own turn_end handler, which runs after this one).
    for (const i of committed) if (entries[i]!.d.kind === "turn_start" || entries[i]!.d.kind === "turn_repick" || i === eff) v7NoteServingStart(ctx, s, entries[i]!.d, servingKind[i]!);
    if (effOutcome !== null) {
      const d = entries[eff]!.d;
      if (moved && d.note !== null) v6Notify(ctx, v7SwitchNote(shadowSource() !== null, d)!);
      v7Status(ctx, v7StatusText(shadowSource() !== null, d, effOutcome.kind));
    }
  };
  /** phir telemetry hooks (src/telemetry/phi-hooks.ts); null = no telemetry instance (tests, harnesses). Installed below. */
  let phirTelemetryHooks: TelemetryHooks | null = null;
  /**
   * phir telemetry: one prompt event per routed message, keyed by the turn's message key, with the decision as taken (`d`
   * null = the turn failed before a decision). The text is what the user typed (taken at `input`, before skill / template
   * expansion), never the expanded prompt the router decided on. Bookkeeping only; never awaited, never throws into the turn.
   */
  const v7TelemetryPrompt = (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, d: TurnDecision | null, applyKind: string | null): void => {
    const h = phirTelemetryHooks;
    if (h === null || options.telemetry == null) return;
    try {
      const typed = h.takeTyped();
      if (typed?.kind === "extension" || shadowSource() !== null) return;
      const cur = currentAction(ctx);
      options.telemetry.prompt({ turnId: `${v.sessionId}:m${s.seq}`, text: typed?.kind === "typed" ? typed.text : "",
        ...(typed?.kind === "typed" ? {} : { withheld: typed?.kind === "withheld" ? typed.why : NOT_OBSERVED_WITHHELD }),
        route: v7TelemetryRoute({ d, applyKind, applied: cur === undefined ? null : formatActionSpec(cur), taskTier: s.task?.tier ?? null, jevOn: v.jev !== null }) });
    } catch (error) {
      record("phir_telemetry_error", { where: "prompt", error: String((error as Error)?.name ?? "error") });
    }
  };
  /** D1 + D2 at a new user message (§v7.4, §v7.5): one concurrent Jev wave, the decision, the apply, the rows, the footer. */
  const routerV7Turn = async (ctx: ExtensionContext, event: { readonly prompt?: unknown; readonly images?: unknown; readonly systemPrompt?: unknown; readonly systemPromptOptions?: unknown }): Promise<void> => {
    const v = v7rt()!;
    const s = v7state()!;
    const rt = runtime()!.routerV41!;
    const t0 = performance.now();
    processState.routerV41 ??= { started: false, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    processState.routerV41.started = true;
    // A new user message outranks answers staged in an earlier, unsettled step (§v7.4.1).
    await v7ChannelInvalidate(ctx, "user_message");
    s.seq += 1;
    s.decisionPoints += 1;
    const prompt = typeof event.prompt === "string" ? event.prompt : "";
    const images = Array.isArray(event.images) ? event.images.length : 0;
    // Prefix invalidation (cache-state/v1 input (c)): system-prompt or tool-set digest change, taken at before_agent_start.
    const sysDigest = typeof event.systemPrompt === "string" ? digestOf(event.systemPrompt) : null;
    const selected = (event.systemPromptOptions as { selectedTools?: unknown } | undefined)?.selectedTools;
    let toolNames: readonly string[] | null = Array.isArray(selected) ? selected.map(String) : null;
    if (toolNames === null) { try { toolNames = (pi as { getActiveTools?: () => string[] }).getActiveTools?.() ?? null; } catch { toolNames = null; } }
    const toolsDigest = toolNames === null ? null : digestOf([...toolNames].sort());
    if (sysDigest !== null && s.systemDigest !== null && sysDigest !== s.systemDigest) s.usage.invalidate("system_prompt_changed");
    if (toolsDigest !== null && s.toolsDigest !== null && toolsDigest !== s.toolsDigest) s.usage.invalidate("tool_set_changed");
    s.systemDigest = sysDigest ?? s.systemDigest;
    s.toolsDigest = toolsDigest ?? s.toolsDigest;
    // A user turn is quiescent: a boundary blocked at an earlier tool turn re-arms here (as router v6 does), never under a pin.
    if (boundary().status.kind === "blocked" && s.hold?.kind !== "user_pin") {
      record("router_v7_boundary_reset", { reason: (boundary().status as { reason?: string }).reason ?? "blocked" });
      processState.boundary = new ContinuityGateBoundary({ enabled: true });
    }
    // Every prompt here is text sent to the model, so it is a decision point whatever its first character (a pasted path, an
    // unexpanded `/name`, an expanded prompt template). Phi 0.83.0-exo.65 consumes registered extension commands (`/router …`)
    // in every mode, inside AgentSession.prompt before the input event; built-ins (`/model`, `/new`, …) only in interactive
    // mode (its submit handler). In rpc / print / json mode a built-in name reaches this hook as text and is routed.
    const firstOfSession = !s.firstMessageSeen;
    s.firstMessageSeen = true;
    // Coding gate extra rules (router:v6-next): the session's untracked files at its first message.
    if (s.startUntracked === null && rt.codingGate !== null) s.startUntracked = v6Untracked(rt.codingGate.checkoutRoot);
    let d: TurnDecision;
    let inputs: ReturnType<typeof v7Inputs>;
    let simple: { fired: boolean; why: string } | null = null;
    try {
      inputs = v7Inputs(ctx, v, s, Math.ceil(prompt.length / 4), firstOfSession);
      try {
        const phiCwd = (ctx as { cwd?: unknown }).cwd;
        const sc = sessionContextSignals(prompt, collectSessionContext(typeof phiCwd === "string" && phiCwd !== "" ? phiCwd : v.cwd, options.v6Git ?? defaultV6Git, images));
        simple = v7SimpleFact(v.tables.signals, prompt, sc);
      } catch {
        try { simple = v7SimpleFact(v.tables.signals, prompt, null); } catch { simple = null; }
      }
      const input: TurnInput = { params: v.params, current: specOrNull(inputs.current), task: s.task, hold: inputs.hold, cache: inputs.cache, simpleQuestion: simple, tools: inputs.tools,
        message: { text: prompt, attachments: images, firstOfSession, notDecisionPoint: null,
          previous: firstOfSession ? null : v7PreviousExchange(ctx, s, prompt), idleMs: inputs.idleMs } };
      d = await runTurn(input, inputs.deps);
      // The Jev user-pin wave starts once the turn wave has resolved (never ahead of Q-TIER, never the breaker's half-open
      // probe; review E4) and is not awaited: the turn proceeds while it runs. A new v7 task scopes the sub-agent default.
      try { v7PinOnMessage(prompt, s.seq, d.kind === "turn_start" && d.reason !== "policy_error"); } catch (error) { record("router_v7_user_pin", { event: "error", message: String((error as Error)?.message ?? error).slice(0, 200) }); }
    } catch (error) {
      record("router_v7_turn_error", { message: String((error as Error)?.message ?? error).slice(0, 300) });
      warnLine(`router_v7_turn_error: ${String((error as Error)?.message ?? error).slice(0, 300)}`);
      s.lastPrompt = prompt;
      s.lastChannelUser = null;
      v7TelemetryPrompt(ctx, v, s, null, null);
      return;
    }
    s.lastPrompt = prompt;
    s.lastChannelUser = null; // a typed message is the previous routing user text again (§v7.4.1)
    const before = inputs.current;
    // ROUTER-V7 live A/B (S4): a new task may start a new unit (cold cache); a control / random2 unit keeps its fixed action.
    const lab = processState.v7LiveAB;
    const newTask = d.kind === "turn_start" && d.reason !== "policy_error";
    if (lab !== undefined) {
      lab.pendingSignals.clear(); // a held call (no tool_result in Phi 0.83) never ran: no signal
      // A unit change first closes the previous unit's segment; this message and its Jev wave count toward the unit in force.
      if (newTask) await v7LabTask(ctx, v, d);
      lab.userMessages += 1;
      lab.sessionUsd += d.jevCalls.reduce((a, c) => a + (typeof (c as { costUsd?: { value?: unknown } }).costUsd?.value === "number" ? (c as { costUsd: { value: number } }).costUsd.value : 0), 0);
    }
    const arm = lab?.current.arm ?? "router";
    const applied = arm === "router" ? await v7Apply(ctx, d, before)
      : d.apply && d.proposed !== null ? { kind: "liveab_held" as const, reason: `live A/B ${arm} unit: the router's pick is logged, not applied` } : { kind: "none" as const, reason: null };
    if (applied.kind === "applied" || applied.kind === "shadow_suppressed") s.routerApplied = d.proposed;
    if (applied.kind === "applied" && lab !== undefined) lab.routerSwitches += 1;
    if (d.kind === "turn_start" && d.reason !== "policy_error") s.taskIndex += 1;
    // A follow-up move whose switch was refused or rejected leaves the task as it was (the session did not move; review N1).
    const moveFailed = (applied.kind === "refused" || applied.kind === "rejected") && (d.reason === "jev_reassess_up" || d.reason === "jev_reassess_down" || d.reason === "code_floor_up");
    if (d.kind !== "none" && d.reason !== "policy_error" && !moveFailed) s.task = d.task;
    if (d.holdEnded && s.hold?.kind === "manual_task") {
      record("router_v7_hold_released", { action: s.hold.action, reason: "new task" });
      v6Notify(ctx, `router: your model selection (${s.hold.action}) applied to the previous task; the router resumes for this new task`);
      s.hold = null;
    }
    // Log-only fresh-session hint (§v7.5 amendment 2026-10-13): the history on the session's line before this decision, priced at
    // the cache-read rate of the action in force after it. No note, no behaviour change.
    let freshSessionHint: ReturnType<typeof v7FreshSessionHint> = null;
    try {
      const after = applied.kind === "applied" ? d.proposed : d.from;
      const afterLine = after === null ? null : (() => { const a = parseActionSpec(after); return `${a.providerId}/${a.modelId}`; })();
      freshSessionHint = v7FreshSessionHint(v.params, d, { contextTokens: before === undefined ? null : s.usage.lineHistoryTokens(`${before.providerId}/${before.modelId}`),
        actionPrices: afterLine === null ? null : v7Prices(v.tables.card, afterLine), longTierAboveTokens: 272_000 });
    } catch { freshSessionHint = null; }
    await v7Row(ctx, v, s, d, { apply: applied, cacheBasis: inputs.cacheBasis, hold: inputs.hold, t0, freshSessionHint,
      message: { seq: s.seq, chars: prompt.length, attachments: images, firstOfSession, idleMs: inputs.idleMs, simpleQuestion: simple === null ? null : { fired: simple.fired, why: simple.why.slice(0, 400) } } });
    v7TelemetryPrompt(ctx, v, s, d, applied.kind);
    if (lab !== undefined && arm !== "router") {
      // A control / random2 unit: its fixed action at the unit's first task (one liveab_control_start row per new task), no router UI.
      if (newTask) v7NoteServingStart(ctx, s, d, await v7LabArmStart(ctx, v, s, lab, before));
      v7Status(ctx, `router v7 live A/B: ${arm} unit (${lab.current.armAction ?? "unknown"}); no routing`);
      return;
    }
    v7NoteServingStart(ctx, s, d, applied.kind);
    if ((applied.kind === "applied" || applied.kind === "shadow_suppressed") && d.note !== null) v6Notify(ctx, v7SwitchNote(shadowSource() !== null || applied.kind === "shadow_suppressed", d)!);
    if (d.kind !== "none") v7Status(ctx, v7StatusText(shadowSource() !== null, d, applied.kind));
    if (!v7ClassifierLive(v) && !s.jevOffNotified) {
      s.jevOffNotified = true;
      v6Notify(ctx, shadowSource() !== null
        ? `router v7: ${v.classifier.provider === "openai" ? "OpenAI classifier" : "Jev"} off (${v.jevWhy}) — new tasks use the ${v.params.defaultTier} tier`
        // The router cannot see the saved key or a revocation, so /auto (extensions/router-auto.ts) names the remedy.
        : "Auto is picking models with simpler built-in rules in this session. Type /auto to see why.", "warning");
    }
    if (firstOfSession && v.params.switches.inheritedDefaultGuard && !(applied.kind === "applied" || applied.kind === "shadow_suppressed")) await v7InheritedGuard(ctx, v, s, d, before);
  };
  /** D2c (§v7.5.2): a turn-start compaction re-picks (cache-free); a mid-task one is logged only (compaction_shadow). */
  const routerV7Compaction = async (ctx: ExtensionContext, event: { readonly reason?: unknown; readonly willRetry?: unknown }): Promise<void> => {
    const v = v7rt()!;
    const s = v7state()!;
    const t0 = performance.now();
    s.usage.invalidate("compaction");
    const pc = s.pendingCompaction;
    s.pendingCompaction = null;
    const ev = { runInProgress: pc?.runInProgress ?? s.running, willRetry: event.willRetry === true || pc?.willRetry === true, reason: typeof event.reason === "string" ? event.reason.slice(0, 32) : pc?.reason ?? "unknown" };
    let d: TurnDecision;
    let inputs: ReturnType<typeof v7Inputs>;
    try {
      inputs = v7Inputs(ctx, v, s, 0);
      const input: TurnInput = { params: v.params, current: specOrNull(inputs.current), task: s.task, hold: inputs.hold, cache: inputs.cache, simpleQuestion: null, tools: inputs.tools,
        message: { text: s.lastPrompt, attachments: 0, firstOfSession: false, notDecisionPoint: null, previous: null, idleMs: inputs.idleMs } };
      d = await runCompaction(input, ev, inputs.deps);
    } catch (error) {
      record("router_v7_compaction_error", { message: String((error as Error)?.message ?? error).slice(0, 300) });
      return;
    }
    const labArm = processState.v7LiveAB?.current.arm ?? "router";
    const applied = labArm === "router" ? await v7Apply(ctx, d, inputs.current)
      : d.apply && d.proposed !== null ? { kind: "liveab_held" as const, reason: `live A/B ${labArm} unit: the router's pick is logged, not applied` } : { kind: "none" as const, reason: null };
    if (applied.kind === "applied" || applied.kind === "shadow_suppressed") s.routerApplied = d.proposed;
    if (applied.kind === "applied" && processState.v7LiveAB !== undefined) processState.v7LiveAB.routerSwitches += 1;
    if (d.kind === "turn_repick" && d.reason === "compaction_repick") s.task = d.task;
    await v7Row(ctx, v, s, d, { apply: applied, cacheBasis: inputs.cacheBasis, hold: inputs.hold, message: null, t0, tokensBefore: pc?.tokensBefore ?? null });
    if (labArm !== "router") return;
    if (d.kind === "turn_repick") v7NoteServingStart(ctx, s, d, applied.kind);
    if ((applied.kind === "applied" || applied.kind === "shadow_suppressed") && d.note !== null) v6Notify(ctx, v7SwitchNote(shadowSource() !== null || applied.kind === "shadow_suppressed", d)!);
    if (d.kind !== "none") v7Status(ctx, v7StatusText(shadowSource() !== null, d, applied.kind));
  };
  /** One v7 control row (the decision log's control kind; header as every v7 row). */
  const v7ControlRow = async (ctx: ExtensionContext | undefined, name: string, detail: Record<string, unknown>, proposed: ExactAction | null, extra: Record<string, unknown> = {}): Promise<boolean> => {
    const rt = runtime()!.routerV41!;
    processState.routerV41 ??= { started: false, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const cur = ctx === undefined ? undefined : currentAction(ctx);
    return v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: name, detail,
      actions: v41Actions(proposed ?? cur ?? null, cur, `router-v7:control:${name}`), ...extra } as unknown as DecisionLogRecord);
  };
  let v7AliasTable: AliasTable | undefined;
  /** Every user message of the session so far (text parts joined; images only → null). */
  const v7UserTexts = (ctx: ExtensionContext): { text: string | null }[] => {
    const branch = ((ctx.sessionManager?.getBranch?.() ?? []) as readonly { type?: string; message?: { role?: string; content?: unknown } }[]);
    return branch.filter((e) => e?.type === "message" && e.message?.role === "user").map((e) => {
      const c = e.message!.content;
      const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n") : "";
      return { text: t === "" ? null : t };
    });
  };
  /** The last request's message key (`<session>:m<seq>`, as on its turn row); null before the first message. */
  const v7MessageKey = (v: RouterV7Runtime, s: RouterV7State): string | null => (s.seq > 0 ? `${v.sessionId}:m${s.seq}` : null);
  const v7PinModeRefusal = (v: RouterV7Runtime, children: boolean): string | null => {
    if (shadowSource() !== null) return "shadow mode: the router does not change models; use /model";
    if (children && !v.params.switches.subagentRouting) return "this arm does not route sub-agents (switches.subagentRouting off); use /router use for the main thread";
    return null;
  };
  /** `/router` under a v7 arm (§v7.7): status, use / pin <provider/model@effort>, unpin, good | bad | outcome. */
  const routerV7Command = async (args: string, ctx: ExtensionContext): Promise<void> => {
    const v = v7rt()!;
    const s = v7state()!;
    const cmd = parseV7RouterCommand(args);
    const cur = currentAction(ctx);
    const lab = processState.v7LiveAB;
    switch (cmd.kind) {
      case "status":
        v6Notify(ctx, `router v7${shadowSource() !== null ? " (shadow: nothing applied)" : ""}: ${cur === undefined ? "unknown" : formatActionSpec(cur)}; task ${s.task === null ? "none" : `${s.task.tier} (${s.task.tierAction})`}; ${s.hold === null ? "no hold" : `${s.hold.kind === "user_pin" ? "pinned" : "your selection holds this task"}: ${s.hold.action}`}${s.pinSubagents === null ? "" : `; sub-agents pinned to ${formatActionSpec(s.pinSubagents)}`}; Jev ${v.jev === null ? "off" : "on"}${lab === undefined ? "" : `; ${v7LiveAbStatusLine(lab.current)}`}`);
        return;
      case "pin": {
        const children = cmd.scope === "session_and_subagents";
        const refused = v7PinModeRefusal(v, children);
        if (refused !== null) { v6Notify(ctx, `pin refused: ${refused}`, "warning"); return; }
        const model = ctx.modelRegistry.find(cmd.action.providerId, cmd.action.modelId);
        if (model === undefined) { v6Notify(ctx, `pin refused: ${formatActionSpec(cmd.action)} is not in the model registry`, "warning"); return; }
        if (typeof model.reasoning !== "boolean" || !supportedEfforts(model as PhiModelLike).includes(cmd.action.effort)) {
          const supported = typeof model.reasoning === "boolean" ? supportedEfforts(model as PhiModelLike).join(", ") : "unknown";
          v6Notify(ctx, `pin refused: ${formatActionSpec(cmd.action)} has unsupported effort in the model registry (supported: ${supported})`, "warning");
          return;
        }
        if (children) {
          // S4 review fix 5 (§v7.8.3): a model the user excluded in this session is never applied to any brief.
          let ex: ReturnType<typeof pinExclusion>;
          try {
            v7AliasTable ??= loadAliasTable(v.params.subagents?.pinDetector.aliases ?? V7_MODEL_ALIASES.path);
            ex = pinExclusion(cmd.action, v7UserTexts(ctx), v7AliasTable);
          } catch (error) {
            ex = { refused: true, line: `${cmd.action.providerId}/${cmd.action.modelId}`, why: `pin_unknown (detector unavailable: ${(error as Error).message.slice(0, 120)})` };
          }
          if (ex.refused) {
            record("router_v7_pin_refused", { requested: formatActionSpec(cmd.action), line: ex.line, why: ex.why });
            v6Notify(ctx, `pin refused: you excluded ${ex.line} earlier in this session (${ex.why}), so it is never applied to a sub-agent; /router use <ref> pins the main thread only`, "warning");
            return;
          }
        }
        try { await setterCause.run(mutationToken, async () => { await pi.setModel(model); pi.setThinkingLevel(cmd.action.effort); }); } catch (error) { v6Notify(ctx, `pin failed: ${(error as Error).message}`, "warning"); return; }
        const readback = currentAction(ctx);
        s.hold = { kind: "user_pin", action: formatActionSpec(cmd.action), atPoint: s.decisionPoints };
        v7OperatorEpoch += 1;
        s.pinSubagents = children ? cmd.action : null;
        await v7ControlRow(ctx, "pin", { scope: cmd.scope, requested: formatActionSpec(cmd.action), readback: readback === undefined ? "unknown" : formatActionSpec(readback),
          exact: readback !== undefined && sameAction(readback, cmd.action), subagents: children ? phiModelArg(cmd.action) : null }, cmd.action);
        v6Notify(ctx, children ? `router: pinned ${formatActionSpec(cmd.action)} for this session and every sub-agent (/router unpin resumes)`
          : `router: pinned ${formatActionSpec(cmd.action)} for the main thread of this session (/router unpin resumes)`);
        return;
      }
      case "unpin":
        s.hold = null;
        v7OperatorEpoch += 1;
        s.pinSubagents = null;
        await v7ControlRow(ctx, "unpin", { scope: "session" }, null);
        v6Notify(ctx, "router: unpinned; the router resumes at the next new task");
        return;
      case "feedback": {
        if (!v.params.switches.goodBadCommand) { v6Notify(ctx, "router v7: /router good|bad|outcome is off on this arm (switches.goodBadCommand)", "warning"); return; }
        const f = cmd.feedback;
        const mk = v7MessageKey(v, s);
        await v7ControlRow(ctx, USER_FEEDBACK_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, kind: f.kind, outcome: f.outcome, note: f.note, noteSha256: f.note === null ? null : noteSha256(f.note),
          noteChars: f.note?.length ?? 0, arm: lab?.current.arm ?? null, phiSessionId: lab?.phiSessionId ?? phiSessionIdOf(ctx), requestKey: mk, taskKey: `${v.sessionId}:t${s.taskIndex}` }, null,
          mk === null ? {} : { messageKey: mk });
        if (lab !== undefined) {
          if (f.kind === "outcome" && f.outcome !== null) lab.feedback[f.outcome] += 1;
          else if (f.kind !== "outcome") lab.feedback[f.kind] += 1;
        }
        // phir telemetry: good / bad (with the note) also upload as a feedback event when telemetry is on.
        const uploaded = (f.kind === "good" || f.kind === "bad") && phirTelemetryHooks !== null && options.telemetry?.active === true && shadowSource() === null;
        if (uploaded) phirTelemetryHooks!.routerFeedback(ctx, f.kind as "good" | "bad", f.note);
        v6Notify(ctx, `router: ${f.kind === "outcome" ? `outcome ${f.outcome}` : f.kind} recorded for this request${f.note === null ? "" : uploaded ? " (note also uploaded with phir telemetry)" : " (note kept in the local decision log only)"}`);
        return;
      }
      case "error":
        v6Notify(ctx, cmd.message, "warning");
        return;
      case "unwired":
        v6Notify(ctx, `router v7: /router ${cmd.verb} is not wired on v7 arms yet; ${V7_ROUTER_USAGE}`, "warning");
    }
  };
  // phir telemetry (src/telemetry/phi-hooks.ts): `/feedback`, in-run messages, served model, session lifecycle. Live
  // router:v7 sessions only (never shadow); the gate (consent + login + PHIR_TELEMETRY) is checked by the instance.
  if (options.telemetry != null) {
    const tel = options.telemetry;
    tel.setDiag(record);
    phirTelemetryHooks = installTelemetryHooks(pi as unknown as Parameters<typeof installTelemetryHooks>[0], {
      telemetry: tel,
      active: () => v7rt() !== null && shadowSource() === null && boundary().status.kind !== "disabled",
      arm: () => `router:${runtime()?.routerV41?.log.armId ?? "unknown"}`,
      currentAction: (ctx) => { const a = currentAction(ctx as ExtensionContext); return a === undefined ? null : formatActionSpec(a); },
      turnKey: () => { const v = v7rt(), s = v7state(); return v === null || s === null ? null : v7MessageKey(v, s); },
      notify: (ctx, text, level) => v6Notify(ctx as ExtensionContext, text, level),
      servedFrom: (event, ctx) => {
        const e = event as { status?: unknown; headers?: unknown } | null;
        const o = servedFromHeaders(e?.status, e?.headers);
        if (o === null) return null;
        const a = currentAction(ctx as ExtensionContext);
        return { provider: a?.providerId ?? null, modelGroup: o.modelGroup, upstreamModel: o.upstreamModel, gatewayFallback: o.gatewayFallback };
      },
      record,
      argv: () => options.argv ?? process.argv,
      stdinIsTTY: () => options.telemetryStdinIsTTY ?? process.stdin.isTTY === true,
    });
  }
  // §v7.8.3 form 1: a `/router pin` in force rewrites every sub-agent brief's model (the only sub-agent mutation in S4).
  pi.on("tool_call", async (event, ctx) => {
    const v = v7rt();
    const s = v7state();
    if (v === null || s === null || s.pinSubagents === null || event.toolName !== SUBAGENT_TOOL || boundary().status.kind === "disabled" || v7PinModeRefusal(v, true) !== null) return undefined;
    // S6: the sub-agent hook (ROUTER-V7 S6 block) owns the call, the pin included (its pin_subagents row is written there).
    if (v7SubActive() !== null) return undefined;
    const plan = planSubagentPin(event.input, s.pinSubagents);
    if (plan === null) return undefined;
    // S4 review fix 4: the row first; the briefs are rewritten only once it is written (never an unlogged rewrite).
    const logged = await v7ControlRow(ctx, V7_PIN_SUBAGENTS_CONTROL, { pin: plan.pin, modelArg: plan.modelArg, toolCallId: event.toolCallId, mode: plan.mode, briefs: plan.briefs.map((b) => ({ ...b })) }, s.pinSubagents);
    if (!logged) {
      record("router_v7_pin_subagents_unlogged", { toolCallId: event.toolCallId, briefs: plan.briefs.length, pin: plan.pin });
      v6Notify(ctx, `router: pin not applied to this sub-agent call (its decision-log row could not be written); the briefs run as written`, "warning");
      return undefined;
    }
    applySubagentPin(event.input, plan);
    return undefined;
  });

  // ================================================================ ROUTER-V7 S6: sub-agent routing at the `subagent` tool_call
  // docs/spec/router-v7.md §v7.8 (authority, tier per brief, user pins, guards, logging, guidance). The policy is pure
  // (subagent-policy.ts, subagent-guards.ts, subagent-v7-rows.ts); the glue is subagent-v7-live.ts. Sub-agent path only:
  // nothing here reads or writes the main-thread turn state except `/router pin` (pinSubagents) and the manual-selection hold.
  interface V7SubagentRuntime {
    readonly facetQuestions: Readonly<Partial<Record<SubagentFacet, SingleQuestion>>>;
    readonly tierQuestions: readonly SingleQuestion[];
    readonly prices: CardPrices;
    readonly aliases: AliasTable;
    /** The Jev user-pin detector's questions (params.v7.subagents.pinDetector.jev, digest-checked); null = lexical only. */
    readonly pinQuestions: UserPinQuestions | null;
  }
  interface V7SubagentSession {
    readonly ledger: AuthorTierLedger;
    readonly bump: BumpLedger;
    /** Spawn of every run id seen in a run call's tool result (pending included), so a later results message joins its brief. */
    readonly runOrigin: Map<string, RunOrigin>;
    /** Per run call: its decisions by brief index, brief names (in memory only, for the join), harvest snapshots by cwd. */
    readonly calls: Map<string, { readonly decisions: ReadonlyMap<number, BriefDecision>; readonly names: readonly (string | null)[]; readonly harvest: ReadonlyMap<string, GitSnapshot | null>; readonly cwds: readonly (string | null)[] }>;
    readonly seen: Set<string>;
    /**
     * Jev user-pin answers per user message (sha256 of its text), asked once (at its arrival, else backfilled at the next
     * sub-agent call); a wave that leaves the message undecided is dropped so the next call re-asks it.
     */
    readonly pinAnswers: Map<string, Promise<PinJevAnswers>>;
    /** sha256 of the user message that started the current v7 task (the default's scope); null = none seen (whole branch). */
    pinTaskStartKey: string | null;
    turn: number;
    /** The one parent-visible "you named <model> earlier" note was shown (§v7.8.3 amendment 2026-10-13, option ii). */
    userNamedNoted: boolean;
    turnLaunchedUsd: number;
    turnRealizedUsd: number;
    guidanceLogged: boolean;
  }
  /** `provider/model:level` (or `@level`) → an exact action; null without a level or unparseable. */
  const costRefOrNull = (ref: string): ExactAction | null => {
    const c = costRef(ref);
    return c === null || c.effort === null ? null : { providerId: c.providerId, modelId: c.modelId, effort: c.effort };
  };
  let v7SubRt: { readonly key: RouterV7Runtime; readonly rt: V7SubagentRuntime | null; readonly why: string | null } | null = null;
  let v7SubSession: V7SubagentSession | null = null;
  const v7SubEnv = (): Readonly<Record<string, string | undefined>> => (options.env ?? process.env) as Readonly<Record<string, string | undefined>>;
  /** The S6 runtime of the v7 arm in force (loaded once per runtime; a load failure leaves sub-agents as briefed, logged once). */
  const v7SubRuntime = (v: RouterV7Runtime): V7SubagentRuntime | null => {
    if (v7SubRt?.key === v) return v7SubRt.rt;
    try {
      const p = v.params;
      const rt: V7SubagentRuntime = Object.freeze({
        facetQuestions: loadSubagentFacetQuestions(p, v7Bytes), tierQuestions: tierQuestions(v.tables.tierFile, p.question.digest),
        prices: loadCardPrices(), aliases: v7AliasTable ??= loadAliasTable(p.subagents?.pinDetector.aliases ?? V7_MODEL_ALIASES.path),
        pinQuestions: p.subagents?.pinDetector.jev == null ? null
          : userPinQuestions(JSON.parse(Buffer.from(v7Bytes(p.subagents.pinDetector.jev.file)).toString("utf8")), p.subagents.pinDetector.jev.digest),
      });
      v7SubRt = { key: v, rt, why: null };
    } catch (error) {
      const why = error instanceof Error ? error.message.slice(0, 200) : String(error);
      v7SubRt = { key: v, rt: null, why };
      record("router_v7_subagent", { event: "disabled", why });
    }
    return v7SubRt.rt;
  };
  const v7SubSess = (v: RouterV7Runtime): V7SubagentSession => (v7SubSession ??= {
    ledger: new AuthorTierLedger(v.tables.tierOfAction), bump: new BumpLedger(), runOrigin: new Map(), calls: new Map(), seen: new Set(), pinAnswers: new Map(), pinTaskStartKey: null,
    turn: 0, userNamedNoted: false, turnLaunchedUsd: 0, turnRealizedUsd: 0, guidanceLogged: false,
  });
  /** S6 owns `subagent` calls: a v7 arm with sub-agent routing, the env switch not `off`, the S6 runtime loaded. */
  const v7SubActive = (): { readonly v: RouterV7Runtime; readonly rt: V7SubagentRuntime; readonly shadow: boolean; readonly envWhy: string } | null => {
    const v = v7rt();
    if (v === null || !v.params.switches.subagentRouting || v.params.subagents === null || boundary().status.kind === "disabled") return null;
    const e = subagentEnvMode(v7SubEnv());
    if (e.mode === "off") return null;
    const rt = v7SubRuntime(v);
    return rt === null ? null : { v, rt, shadow: shadowSource() !== null || e.mode === "shadow", envWhy: e.why };
  };
  const BOUNDED = 2_000;
  const v7Bounded = <K, V>(m: Map<K, V>, k: K, val: V): void => { m.set(k, val); while (m.size > BOUNDED) m.delete(m.keys().next().value!); };
  const v7Snapshot = (cwd: string): GitSnapshot | null => {
    const git = options.v6Git ?? timedV6Git;
    try {
      const head = git(cwd, ["rev-parse", "HEAD"]);
      const status = git(cwd, ["status", "--porcelain"]);
      return head === null || status === null ? null : { head: head.trim(), porcelain: status.split("\n").filter((l) => l !== "") };
    } catch { return null; }
  };
  /** Harvest snapshot off the request path (S6 review nit N4): async git with a 1.5 s timeout; an injected runner (tests) stays sync. */
  const v7SnapshotAsync = async (cwd: string): Promise<GitSnapshot | null> => {
    if (options.v6Git !== undefined) return v7Snapshot(cwd);
    const run = (args: readonly string[]) => new Promise<string | null>((res) => {
      try { execFile("git", ["-C", cwd, ...args], { timeout: 1_500, maxBuffer: 4 * 1024 * 1024 }, (err, out) => res(err ? null : String(out))); } catch { res(null); }
    });
    const [head, status] = await Promise.all([run(["rev-parse", "HEAD"]), run(["status", "--porcelain"])]);
    return head === null || status === null ? null : { head: head.trim(), porcelain: status.split("\n").filter((l) => l !== "") };
  };
  /** A v7 S6 accounting control row (withdrawn rows, unsettled wave calls, late Jev answers); best effort. */
  const v7SubAccountingRow = async (control: string, detail: Record<string, unknown>, calls: readonly JevCallLog[] | null): Promise<boolean> => {
    const rtv = runtime()?.routerV41;
    if (rtv === undefined) return false;
    processState.routerV41 ??= { started: false, ladder: initialLadderState(rtv.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const none = (why: string) => unknownEvidence(why);
    return v41Log({ ...v41Header(rtv.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control, detail, ...(calls === null ? {} : { jevCalls: calls }),
      actions: { proposed: none(`router-v7:${control} (accounting)`), applied: none(`router-v7:${control} (accounting)`),
        served: { providerId: none("not a model call"), modelId: none("not a model call"), effort: none("not a model call") } } } as unknown as DecisionLogRecord,
    undefined, { jevSpendAfterWrite: true });
  };
  /** Late Jev answers of a wave (S2): one `jev_late` row with their real outcome and spend, when they settle. */
  const v7SettleLate = (toolCallId: string, late: Promise<readonly JevCallLog[]> | null): void => {
    if (late === null) return;
    void late.then(async (calls) => {
      if (calls.length === 0) return;
      const ok = await v7SubAccountingRow(V7_JEV_LATE_CONTROL, { toolCallId, source: "subagent_wave", calls: calls.length }, calls);
      if (!ok) record("router_v7_subagent", { event: "jev_late_unlogged", toolCallId, calls: calls.length });
    }).catch(() => undefined);
  };
  const v7PhiSessionId = (ctx: ExtensionContext): string | null => {
    try { const sid = (ctx.sessionManager as { getSessionId?: () => string } | undefined)?.getSessionId?.(); return typeof sid === "string" && /^[^\s]{1,200}$/.test(sid) ? sid : null; } catch { return null; }
  };
  /** The per-message cache key of a user message's text (in memory only). */
  const v7PinKey = (text: string): string => createHash("sha256").update(text).digest("hex");
  /**
   * A message the detector does not ask: no text. Commands Phi consumes (extension commands in every mode, built-ins in
   * interactive mode) never reach the model or the branch; any text that does is asked.
   */
  const v7PinTextless = (text: string | null): boolean => text === null || text.trim() === "";
  /** The detector's runtime when it is on (pinDetector.jev named, questions loaded, sub-agent routing active); else null. */
  const v7PinRuntime = () => {
    const a = v7SubActive();
    const pj = a?.v.params.subagents?.pinDetector.jev ?? null;
    if (a === null || pj === null || a.rt.pinQuestions === null) return null;
    const p = a.v.params, sub = p.subagents!;
    return { a, pj, qs: a.rt.pinQuestions, deps: { deadlineMs: sub.deadlineMs ?? p.deadlineMs, maxInFlight: sub.jevConcurrency, pinnedModel: a.v.classifier.model, now: options.now ?? Date.now } };
  };
  /** One text-free user_pin_jev row for a message's answers (best effort). */
  const v7PinRow = async (a: NonNullable<ReturnType<typeof v7PinRuntime>>["a"], digest: string, text: string, seq: number, origin: "arrival" | "backfill", answers: PinJevAnswers, messageKey: string | null): Promise<void> => {
    const rtv = runtime()?.routerV41;
    if (rtv === undefined) return;
    processState.routerV41 ??= { started: false, ladder: initialLadderState(rtv.log.requestKey), step: 0, priorFlags: [], records: 0 };
    const pin = resolveMessagePin({ messageIndex: seq - 1, text, jev: answers, table: a.rt.aliases });
    const detail = userPinRowDetail({ seq, origin, chars: text.length, questionDigest: digest, answers, pin });
    const none = (why: string) => unknownEvidence(why);
    const ok = await v41Log({ ...v41Header(rtv.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: V7_USER_PIN_CONTROL, detail, jevCalls: answers.calls,
      ...(messageKey === null ? {} : { messageKey }),
      actions: { proposed: none("router-v7:user_pin_jev (detector answers, no action)"), applied: none("router-v7:user_pin_jev (detector answers, no action)"),
        served: { providerId: none("not a model call"), modelId: none("not a model call"), effort: none("not a model call") } } } as unknown as DecisionLogRecord,
    undefined, { jevSpendAfterWrite: true });
    record("router_v7_user_pin", { event: ok ? "row" : "row_unlogged", seq, origin, status: answers.status, source: pin.source });
  };
  /** Late PIN calls (still in flight at the deadline, or sent before a wave threw): one jev_late row, source user_pin (review E3). */
  const v7PinSettleLate = (id: string, late: Promise<readonly JevCallLog[]> | null): void => {
    if (late === null) return;
    void late.then(async (calls) => {
      if (calls.length === 0) return;
      if (!(await v7SubAccountingRow(V7_JEV_LATE_CONTROL, { toolCallId: id, source: "user_pin", calls: calls.length }, calls))) record("router_v7_user_pin", { event: "jev_late_unlogged", id, calls: calls.length });
    }).catch(() => undefined);
  };
  /**
   * Ask a set of user messages once (one wave, one deadline), cache each message's promise by its text and write its row
   * when it settles; a message the wave leaves undecided is dropped from the cache so the next call re-asks it.
   */
  const v7PinAsk = (r: NonNullable<ReturnType<typeof v7PinRuntime>>, ss: V7SubagentSession, items: readonly { readonly text: string; readonly seq: number }[], origin: "arrival" | "backfill", lateId: string): void => {
    const p = r.a.v.params;
    const keyed = items.map((it) => ({ ...it, key: v7PinKey(it.text) }));
    const wave = askUserPinWaves(r.a.v.jev, keyed.map((it) => ({ key: it.key, state: { message: latestHumanTask(it.text, p.question.inputChars) } })), r.qs, r.deps)
      .catch(() => ({ answers: new Map(keyed.map((it) => [it.key, pinJevOff("unavailable")])) as ReadonlyMap<string, PinJevAnswers>, late: null }));
    void wave.then((w) => v7PinSettleLate(lateId, w.late));
    for (const it of keyed) {
      const promise = wave.then((w) => w.answers.get(it.key) ?? pinJevOff("unavailable"));
      v7Bounded(ss.pinAnswers, it.key, promise);
      void promise.then(async (answers) => {
        if (!pinAnswered(answers) && ss.pinAnswers.get(it.key) === promise) ss.pinAnswers.delete(it.key); // not cached: re-asked next time
        await v7PinRow(r.a, r.pj.digest, it.text, it.seq, origin, answers, origin === "arrival" ? `${r.a.v.sessionId}:m${it.seq}` : null);
      }).catch(() => undefined);
    }
  };
  /**
   * §v7.8.3 (amendments 2026-10-13): at a user message's arrival, after the turn wave resolved, ask the Jev user-pin
   * questions once (not awaited). A text-less message is not asked. A new v7 task moves the default's scope to this message.
   */
  const v7PinOnMessage = (prompt: string, seq: number, newTask: boolean): void => {
    const r = v7PinRuntime();
    if (r === null) return;
    const ss = v7SubSess(r.a.v);
    if (newTask && !v7PinTextless(prompt)) ss.pinTaskStartKey = v7PinKey(prompt);
    if (v7PinTextless(prompt) || ss.pinAnswers.has(v7PinKey(prompt))) return; // the same text is asked once (same input, same answers)
    v7PinAsk(r, ss, [{ text: prompt, seq }], "arrival", `${r.a.v.sessionId}:m${seq}`);
  };
  /**
   * Backfill (review E2): every user message with text on the branch with no cached answers (steered or queued messages,
   * a resumed or reloaded session, a wave that failed) is asked now, in one wave under the sub-agent wave's deadline, started
   * beside it. Returns at once; v7PinScan awaits the cached promises.
   */
  const v7PinBackfill = (ctx: ExtensionContext, v: RouterV7Runtime, ss: V7SubagentSession, toolCallId: string): void => {
    const r = v7PinRuntime();
    if (r === null || r.a.v !== v) return;
    const seen = new Set<string>();
    const todo = v7UserTexts(ctx).flatMap((m, i) => {
      if (v7PinTextless(m.text)) return [];
      const k = v7PinKey(m.text!);
      if (ss.pinAnswers.has(k) || seen.has(k)) return [];
      seen.add(k);
      return [{ text: m.text!, seq: i + 1 }];
    });
    if (todo.length > 0) v7PinAsk(r, ss, todo, "backfill", toolCallId);
  };
  /**
   * The session's pins for a sub-agent call: the lexical scan (pinDetector.jev absent), or the Jev detector — every user
   * message's cached answers (a pending wave is awaited; it resolves by its deadline), the lexical twin only for a message
   * Jev did not answer, and the sub-agent default only a Jev-decided message of the current v7 task can create.
   */
  const v7PinScan = async (ctx: ExtensionContext, v: RouterV7Runtime, rt: V7SubagentRuntime, ss: V7SubagentSession): Promise<{ readonly scan: PinScan; readonly userDefault: UserDefault | null; readonly summary: V7PinDetectorSummary }> => {
    const texts = v7UserTexts(ctx);
    if (v.params.subagents?.pinDetector.jev == null || rt.pinQuestions === null) return { scan: scanUserMessages(texts, rt.aliases), userDefault: null, summary: LEXICAL_PIN_SUMMARY };
    const msgs = await Promise.all(texts.map(async (m, i) => {
      const cached = m.text === null ? undefined : ss.pinAnswers.get(v7PinKey(m.text));
      const jev = cached === undefined ? null : await cached;
      return { ...resolveMessagePin({ messageIndex: i, text: m.text, jev, table: rt.aliases }), textless: v7PinTextless(m.text) };
    }));
    // the current v7 task starts at the last branch message whose text started it (unknown → the whole branch)
    const k = ss.pinTaskStartKey;
    const taskStart = k === null ? 0 : Math.max(0, texts.map((m) => (m.text === null ? null : v7PinKey(m.text))).lastIndexOf(k));
    const scan = sessionPinScan(msgs, rt.aliases, { taskStart });
    return { scan, userDefault: scan.userDefault, summary: { revision: "user-pin-jev/v2", jev: scan.sources.jev, twin: scan.sources.twin, failsafe: scan.sources.failsafe, defaultWhy: scan.defaultWhy } };
  };
  pi.on("session_start", () => { v7SubSession = null; });
  // Per-turn caps count from each parent user turn (§v7.8.4 per-turn $ cap).
  pi.on("before_agent_start", (event) => {
    const a = v7SubActive();
    if (a === null) return undefined;
    const ss = v7SubSess(a.v);
    ss.turn += 1; ss.turnLaunchedUsd = 0; ss.turnRealizedUsd = 0;
    // §v7.8.6 guidance (Q9): appended through before_agent_start's chained systemPrompt (verified on the Phi 0.83.0-exo.65
    // bundle: handlers of one extension chain, the result replaces the turn's system prompt), the same text every turn from
    // the session's first, so the prefix stays cache-stable. Not in shadow (nothing of the parent's input changes there).
    if (a.v.params.subagents!.guidance !== "on" || a.shadow) return undefined;
    const e = (event ?? {}) as { systemPrompt?: unknown; systemPromptOptions?: { selectedTools?: unknown } };
    if (typeof e.systemPrompt !== "string") return undefined;
    const tools = Array.isArray(e.systemPromptOptions?.selectedTools) ? (e.systemPromptOptions!.selectedTools as unknown[]).map(String) : null;
    const next = withSubagentGuidance(e.systemPrompt, tools);
    if (next === null) return undefined;
    if (!ss.guidanceLogged) { ss.guidanceLogged = true; record("router_v7_subagent", { event: "guidance", hook: "before_agent_start.systemPrompt", chars: V7_SUBAGENT_GUIDANCE.length }); }
    return { systemPrompt: next };
  });
  // Depth guard (§v7.8.4): every child gets PHI_ROUTER_DEPTH = parent depth + 1. onSubagentSpawn is in the exo.65 bundle but
  // not in docs/extensions.md; its event carries no model, task or cwd, so it is env injection only.
  try {
    const onSpawn = (pi as unknown as { onSubagentSpawn?: (h: (e: unknown) => Record<string, string> | undefined) => void }).onSubagentSpawn;
    if (typeof onSpawn === "function") onSpawn.call(pi, () => (v7SubActive() === null ? undefined : { ...childSpawnEnv(v7SubEnv()) }));
  } catch { /* not available in this Phi: the depth guard still reads PI_SUBAGENT_ID + PHI_ROUTER_DEPTH */ }

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== SUBAGENT_TOOL) return undefined;
    const a = v7SubActive();
    if (a === null) return undefined;
    const input = event.input as Record<string, unknown>;
    const briefs = runBriefs(input);
    if (briefs === null) return undefined;
    const { v, rt } = a;
    const p = v.params;
    const sub = p.subagents!;
    const s = v7state()!;
    const ss = v7SubSess(v);
    const t0 = performance.now();
    let wave: Awaited<ReturnType<typeof askSubagentWave>> | null = null;
    /** Brief indices whose start rows (and so their Jev calls) were written. */
    const settled = new Set<number>();
    const unsettled = async (why: string): Promise<void> => {
      if (wave === null) return;
      const calls = [...wave.perBrief.entries()].filter(([i]) => !settled.has(i)).flatMap(([, bw]) => bw.calls);
      if (calls.length === 0) return;
      if (!(await v7SubAccountingRow(V7_SUBAGENT_WAVE_UNSETTLED_CONTROL, { toolCallId: event.toolCallId, why, calls: calls.length }, calls))) record("router_v7_subagent", { event: "wave_unsettled_unlogged", toolCallId: event.toolCallId });
    };
    try {
      const env = v7SubEnv();
      // Harvest snapshots at spawn (§v7.8.4; log mode): one per distinct cwd, taken while the Jev wave runs (off the request path).
      const cwds = briefs.map((b) => b.cwd ?? v.cwd);
      const harvestP = sub.guards.harvest === "off" ? Promise.resolve([] as [string, GitSnapshot | null][])
        : Promise.all([...new Set(cwds)].map(async (c) => [c, await v7SnapshotAsync(c)] as [string, GitSnapshot | null]));
      // Backfill PIN answers for uncached user messages, beside the sub-agent wave under the same deadline (review E2).
      try { v7PinBackfill(ctx, v, ss, event.toolCallId); } catch (error) { record("router_v7_user_pin", { event: "backfill_error", message: String((error as Error)?.message ?? error).slice(0, 200) }); }
      wave = await askSubagentWave(briefs, sub.facets, {
        client: v.jev, tierQuestions: rt.tierQuestions, facetQuestions: rt.facetQuestions, deadlineMs: sub.deadlineMs ?? p.deadlineMs, maxInFlight: sub.jevConcurrency,
        pinnedModel: v.classifier.model, inputChars: p.question.inputChars, now: options.now ?? Date.now,
        mint: mintSubagentBrief(v.sessionId, event.toolCallId),
      });
      v7SettleLate(event.toolCallId, wave.late);
      const harvest = new Map<string, GitSnapshot | null>(await harvestP);
      const w = wave;
      let registry: readonly PhiModelLike[] | null = null;
      try { const r = (ctx.modelRegistry as { getAvailable?: () => unknown }).getAvailable?.(); registry = Array.isArray(r) ? (r as PhiModelLike[]) : null; } catch { registry = null; }
      const parent = currentAction(ctx) ?? null;
      const sel = s.hold?.kind === "manual_task" ? (() => { try { return parseActionSpec(s.hold.action); } catch { return null; } })() : null;
      const pins = await v7PinScan(ctx, v, rt, ss);
      const pctx: SubagentPolicyContext = {
        params: p, tierOfAction: v.tables.tierOfAction, prices: rt.prices, tokenRatio: v.tables.tokenRatio, registry, aliases: rt.aliases,
        pins: { scan: pins.scan, commandPin: s.pinSubagents === null ? null : phiModelArg(s.pinSubagents), selection: sel, userDefault: pins.userDefault },
        // `~` is the process env's HOME (a test env without HOME reads no home file).
        prefs: loadHintFiles(sub.hintFiles, { cwd: v.cwd, home: env.HOME ?? "/nonexistent-home" }).hints,
        agentModel: agentModelLookup({ cwd: v.cwd, agentScope: input.agentScope, ...(options.subagentAgentDir === undefined ? {} : { agentDir: options.subagentAgentDir }) }),
        parent: { action: parent }, authorTier: (_b, paths) => ss.ledger.lookup(paths, parent), subagentTierValidated: false,
      };
      const gate = options.v7SubagentAuthority?.() ?? subagentAuthorityGate();
      const parentArg = parent === null ? null : phiModelArg(parent);
      const planned = planV7SubagentCall(input, (b) => w.perBrief.get(b.index)?.answers ?? { tier: { kind: "unavailable", why: "missing" }, facets: {} }, pctx, gate,
        { env, turnLaunchedUsd: ss.turnLaunchedUsd, turnRealizedUsd: ss.turnRealizedUsd, sessionRemainingUsd: null, parentAction: parentArg, bump: ss.bump });
      const plan = planned.plan;
      if (plan.kind !== "run") { await unsettled("not_a_run"); return undefined; }
      // Rows first (§v7.8.7): one subagent_start per brief; a failed write leaves the call as written (never an unlogged rewrite).
      const rtv = runtime()!.routerV41!;
      processState.routerV41 ??= { started: false, ladder: initialLadderState(rtv.log.requestKey), step: 0, priorFlags: [], records: 0 };
      let allLogged = true;
      // S6 review fix S1: every brief's detail is built and checked before any row is written.
      const prepared = plan.briefs.map((d) => {
        const bw = w.perBrief.get(d.index);
        const b = briefs.find((x) => x.index === d.index)!;
        const detail = v7SubagentStartDetail({ decision: d, mode: plan.mode, toolCallId: event.toolCallId, shadowOnly: a.shadow, outcomes: planned.outcomes, jevCallIds: bw?.callIds ?? [],
          extras: { authority: planned.authority, underRouter: planned.underRouter.get(d.index) ?? null, briefChars: b.task.length, nameDigest: nameDigest(b.name), agentNamed: b.agent !== null,
            jev: { status: bw?.status ?? "off", tierProbabilities: bw?.tierProbabilities ?? null }, pinDetector: pins.summary,
            ...(planned.effort.has(d.index) ? { effort: planned.effort.get(d.index)! } : {}) } });
        return { d, bw, b, detail, bad: v7SubagentStartShapeError(detail) };
      });
      const invalid = prepared.filter((x) => x.bad !== null);
      for (const x of invalid) record("router_v7_subagent", { event: "start_invalid", toolCallId: event.toolCallId, index: x.d.index, where: x.bad });
      if (invalid.length > 0) allLogged = false;
      for (const { d, bw, b, detail } of invalid.length > 0 ? [] : prepared) {
        let proposed: ExactAction | null = null;
        try { proposed = d.proposed === null ? null : parseActionSpec(d.proposed); } catch { proposed = null; }
        const appliedRef = costRefOrNull(detail.applied);
        const ok = await v41Log({ ...v41Header(rtv.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: "subagent_start", detail, jevCalls: bw?.calls ?? [],
          actions: {
            proposed: proposed === null ? unknownEvidence(`router-v7:subagent no proposal (${d.reason})`) : known(proposed, `router-v7:subagent ${d.reason}`),
            applied: appliedRef === null ? unknownEvidence(detail.applied === "unknown" ? "brief names no model: Phi's agent / parent default" : `applied ref has no effort (${detail.applied})`)
              : known(appliedRef, a.shadow ? "phi subagent tool input as written (shadow)" : "phi subagent tool input after the router hook"),
            served: { providerId: unknownEvidence("child not spawned yet"), modelId: unknownEvidence("child not spawned yet"), effort: unknownEvidence("child not spawned yet") },
          } } as unknown as DecisionLogRecord, undefined, { jevSpendAfterWrite: true });
        if (!ok) { allLogged = false; break; }
        settled.add(d.index);
        // Phase-1 shadow (§v7.8.8): the slice-subagent-shadow row, so scripts/subagent-shadow-report.ts reads the v7 proposals.
        if (a.shadow && d.proposed !== null) {
          const sd = v7SubagentShadowDetail({ decision: d, task: b.task, model: b.model, agent: b.agent, mode: plan.mode, toolCallId: event.toolCallId,
            parent: { routerSessionKey: v.sessionId, phiSessionId: v7PhiSessionId(ctx), requestKey: rtv.log.requestKey, parentAction: parent === null ? null : formatActionSpec(parent) },
            parentModel: parentArg, tierOfAction: v.tables.tierOfAction, jev: jevSummary(v.jev === null ? "off" : bw?.status === "egress_refused" ? "refused" : bw?.status === "unavailable" ? "unavailable" : "asked", []),
            control: null, computeMs: Math.max(0, performance.now() - t0) });
          if (subagentShadowShapeError(sd) === null) {
            await v41Log({ ...v41Header(rtv.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: SUBAGENT_SHADOW_CONTROL, detail: sd,
              actions: { proposed: proposed === null ? unknownEvidence("no proposal") : known(proposed, "router-v7:subagent shadow (never applied)"),
                applied: unknownEvidence("shadow: nothing applied; the child's applied identity is on its subagent_result row"),
                served: { providerId: unknownEvidence("child not spawned yet"), modelId: unknownEvidence("child not spawned yet"), effort: unknownEvidence("child not spawned yet") } } } as unknown as DecisionLogRecord);
          }
        }
      }
      // `/router pin` in force: its S4 row as well (one per call), so the pin audit trail reads the same as before S6.
      let pinUnlogged = false;
      if (s.pinSubagents !== null && !a.shadow) {
        const pinPlan = planSubagentPin(input, s.pinSubagents);
        if (pinPlan !== null && !(await v7ControlRow(ctx, V7_PIN_SUBAGENTS_CONTROL, { pin: pinPlan.pin, modelArg: pinPlan.modelArg, toolCallId: event.toolCallId, mode: pinPlan.mode, briefs: pinPlan.briefs.map((x) => ({ ...x })) }, s.pinSubagents))) {
          pinUnlogged = true;
          record("router_v7_pin_subagents_unlogged", { toolCallId: event.toolCallId, briefs: pinPlan.briefs.length, pin: pinPlan.pin });
        }
      }
      // Join state for the results (in memory only), author tiers, expected wave $ for the per-turn cap.
      v7Bounded(ss.calls, event.toolCallId, { decisions: new Map(plan.briefs.map((d) => [d.index, d])), names: briefs.map((b) => b.name), harvest, cwds });
      const outcomesFired = planned.outcomes.filter((o) => o.fired).map((o) => `${o.guard}:${o.code}:${o.action}`);
      record("router_v7_subagent", { event: "planned", toolCallId: event.toolCallId, mode: plan.mode, briefs: plan.briefs.length, authority: planned.authority.effective, basis: planned.authority.basis,
        shadow: a.shadow, envWhy: a.envWhy, jevRequests: wave.requests, jevMs: wave.ms, guards: outcomesFired, decisionMs: Math.round(performance.now() - t0) });
      if (plan.block !== null) {
        if (!allLogged) await unsettled(invalid.length > 0 ? "start_invalid" : "row_write_failed");
        if (a.shadow) return undefined;
        v6Notify(ctx, plan.block.reason, "warning");
        return { block: true, reason: plan.block.reason };
      }
      if (a.shadow) { if (!allLogged) await unsettled(invalid.length > 0 ? "start_invalid" : "row_write_failed"); return undefined; }
      if (!allLogged || pinUnlogged) {
        record("router_v7_subagent", { event: "unlogged_not_applied", toolCallId: event.toolCallId });
        // S1: rows already written claim an applied model the call will not run: withdraw them (best effort); S2: the rest's Jev spend.
        if (settled.size > 0 && !(await v7SubAccountingRow(V7_SUBAGENT_START_WITHDRAWN_CONTROL, { toolCallId: event.toolCallId, indices: [...settled].sort((x, y) => x - y), why: pinUnlogged ? "pin_row_not_written" : invalid.length > 0 ? "start_invalid" : "row_write_failed" }, null))) {
          record("router_v7_subagent", { event: "withdrawn_unlogged", toolCallId: event.toolCallId });
        }
        await unsettled(invalid.length > 0 ? "start_invalid" : "row_write_failed");
        v6Notify(ctx, pinUnlogged ? "router: pin not applied to this sub-agent call (its decision-log row could not be written); the briefs run as written"
          : "router: sub-agent briefs run as written (their decision-log rows could not be written)", "warning");
        return undefined;
      }
      applySubagentPlan(input, plan);
      for (const d of plan.briefs) {
        const applied = d.apply.kind === "set" ? d.apply.model : d.apply.kind === "keep" && d.requested !== "unknown" ? d.requested : parentArg;
        if (applied !== null) ss.ledger.record({ turn: ss.turn, waveId: event.toolCallId, digest: d.digest, name: d.name, role: d.role, applied, writeSet: d.writeSet });
      }
      ss.turnLaunchedUsd += plan.briefs.reduce((acc, d) => {
        const ref = d.apply.kind === "set" ? d.apply.model : d.requested !== "unknown" ? d.requested : parentArg;
        const c = ref === null ? null : costRefOrNull(ref);
        return acc + (c === null ? 0 : sub.costTable.meanUsdPerRun[c.modelId] ?? 0);
      }, 0);
      const notes = plan.notes;
      // Option ii (log only): a model the user named never decides an unnamed brief; say so once per session.
      if (!ss.userNamedNoted && pins.userDefault === null && plan.briefs.some((d) => d.userNamedModelPresent && d.hint.source !== "brief_model" && d.reason === "routed_unnamed")) {
        ss.userNamedNoted = true;
        const cand = userNamedCandidate(pctx.pins.scan);
        const shown = cand === null ? "a model" : cand.replace(/^exowatt\//, "").replace(/:([a-z]+)$/, "@$1");
        v6Notify(ctx, `router: you named ${shown} earlier; sub-agent briefs without a model are routed by the router — use /router pin <ref> to force it`);
      }
      for (const n of notes.slice(0, 3)) v6Notify(ctx, n);
      if (notes.length > 3) v6Notify(ctx, `router: ${notes.length - 3} more sub-agent briefs changed (see the decision log)`);
      return undefined;
    } catch (error) {
      record("router_v7_subagent", { event: "error", toolCallId: event.toolCallId, message: error instanceof Error ? error.message.slice(0, 200) : String(error) });
      try { await unsettled("hook_error"); } catch { /* best effort */ }
      return undefined;
    }
  });
  /** Settled runs → one v7 subagent_result row each (§v7.8.7): status, requested / applied / served, card $ beside Phi's $, guards. */
  const v7SubResults = async (ctx: ExtensionContext | undefined, toolCallId: string | null, details: unknown): Promise<void> => {
    const a = v7SubActive();
    if (a === null) return;
    const ss = v7SubSess(a.v);
    const raw = (details as { runs?: unknown } | null | undefined)?.runs;
    if (!Array.isArray(raw)) return;
    const items = raw.map((x) => ({ r: runFactsFrom(x), name: x !== null && typeof x === "object" && typeof (x as { name?: unknown }).name === "string" ? (x as { name: string }).name : null }))
      .filter((x): x is { r: RunFacts; name: string | null } => x.r !== null);
    const runs = items.map((x) => x.r);
    // Join a launch / result record to its spawn: a unique brief name first, else the position when the run count equals the brief count.
    const call = toolCallId === null ? undefined : ss.calls.get(toolCallId);
    if (call !== undefined && toolCallId !== null) {
      const taken = new Set<number>();
      items.forEach(({ r, name: byName }, i) => {
        if (ss.runOrigin.has(r.runId)) return;
        const hits = byName === null ? [] : call.names.flatMap((n, j) => (n === byName ? [j] : []));
        const index = hits.length === 1 && !taken.has(hits[0]!) ? hits[0]! : runs.length === call.names.length && !taken.has(i) ? i : -1;
        if (index < 0) return;
        taken.add(index);
        const cwd = call.cwds[index] ?? null;
        v7Bounded(ss.runOrigin, r.runId, { toolCallId, index, decision: call.decisions.get(index) ?? null, harvestBefore: cwd === null ? undefined : call.harvest.get(cwd), cwd });
      });
    }
    const rtv = runtime()?.routerV41;
    if (rtv === undefined) return;
    for (const r of runs) {
      if (!r.final || ss.seen.has(r.runId)) continue;
      ss.seen.add(r.runId);
      const origin = ss.runOrigin.get(r.runId) ?? null;
      const outcome0 = normaliseRunStatus(r.status, r.killedBy);
      const after = origin !== null && origin.cwd !== null && ["timeout", "aborted", "failed"].includes(outcome0) && a.v.params.subagents!.guards.harvest !== "off" ? v7Snapshot(origin.cwd) : undefined;
      const { detail, notes, outcome } = v7SubagentResultDetail({ run: r, origin, params: a.v.params, card: a.v.tables.card, harvestAfter: after });
      if (detail.cardUsd !== null) ss.turnRealizedUsd += detail.cardUsd;
      const d = origin?.decision ?? null;
      if (d !== null) {
        const zero = detail.guards.some((g) => g.code === "rejected_zero_tool");
        const tierRef = costRefOrNull(detail.applied);
        const tier = tierRef === null ? d.tier : (() => { const t = tierOfAction(a.v.tables.tierOfAction, tierRef).tier; return t === "unknown" ? d.tier : t; })();
        ss.bump.record(d.digest, d.name, { status: zero ? "rejected_zero_tool" : outcome === "completed" ? "completed" : outcome, tier, bumped: d.steps.includes("bump_once"), lastOutput: r.finalText ?? "" });
      }
      const appliedRef = costRefOrNull(detail.applied);
      const [sp, ...sm] = (r.servedModel ?? "").split("/");
      let proposed: ExactAction | null = null;
      try { proposed = d?.proposed == null ? null : parseActionSpec(d.proposed); } catch { proposed = null; }
      await v41Log({ ...v41Header(rtv.log, v41RecordId(), v41Now(), processState.routerV41?.step ?? 0), kind: "control", control: "subagent_result", detail,
        actions: {
          proposed: proposed === null ? unknownEvidence("proposal not matched to this run") : known(proposed, "router-v7:subagent_start"),
          applied: appliedRef === null ? unknownEvidence(`child applied identity not parseable (${detail.applied})`) : known(appliedRef, "phi subagent details.runs[].model + thinkingLevel"),
          served: {
            providerId: r.servedModel !== null && sm.length > 0 ? known(sp!, "phi subagent details.runs[].servedModel") : unknownEvidence("servedModel absent in the subagent run"),
            modelId: r.servedModel !== null && sm.length > 0 ? known(sm.join("/"), "phi subagent details.runs[].servedModel") : unknownEvidence("servedModel absent in the subagent run"),
            effort: unknownEvidence("effective effort not returned for a subagent run"),
          },
        } } as unknown as DecisionLogRecord);
      for (const n of notes) v6Notify(ctx, n, "warning");
    }
  };
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== SUBAGENT_TOOL) return;
    try { await v7SubResults(ctx, event.toolCallId, (event as { details?: unknown }).details); } catch (error) { record("router_v7_subagent", { event: "result_error", message: error instanceof Error ? error.message.slice(0, 200) : String(error) }); }
  });
  pi.on("message_end", async (event, ctx) => {
    const m = event.message as { role?: string; customType?: string; details?: unknown } | undefined;
    if (m?.role !== "custom" || m.customType !== SUBAGENT_RESULTS_CUSTOM_TYPE) return;
    try { await v7SubResults(ctx, null, m.details); } catch (error) { record("router_v7_subagent", { event: "result_error", message: error instanceof Error ? error.message.slice(0, 200) : String(error) }); }
  });

  // ---------------------------------------------------------------- ROUTER-V7 LIVE A/B (§v7.14.1; params.v7.switches.liveAB)
  const v7LabParams = (): NonNullable<V7Params["switches"]["liveAB"]> | null => (shadowSource() !== null ? null : v7rt()?.params.switches.liveAB ?? null);
  /** Session baselines for the next summary row. */
  const v7LabResetSegment = (lab: V7LiveAbProcessState, s: RouterV7State): void => {
    lab.tasksAtStart = s.taskIndex; lab.userMessages = 0; lab.routerSwitches = 0; lab.sessionUsd = 0; lab.unknownCostCalls = 0; lab.cardUsd = 0; lab.cardUnknownCalls = 0;
    lab.controlStart = null; lab.feedback = { good: 0, bad: 0, merged: 0, abandoned: 0, failed: 0 }; lab.signals = { pr_create: 0, git_push: 0, pr_merge: 0 };
  };
  /** Persist an assignment (resume), hand it to child processes (env), record it and log the assignment row. */
  const v7LabPublish = async (ctx: ExtensionContext, a: V7LiveAbAssignment): Promise<void> => {
    try { pi.appendEntry(V7_LIVEAB_ENTRY_TYPE, a); } catch { /* best effort: the decision row below is the record */ }
    liveAbEnv()[LIVEAB_PARENT_ENV] = v7LiveAbParentEnvValue(a);
    record("router_v7_liveab_assignment", { ...a });
    let proposed: ExactAction | null = null;
    try { proposed = a.armAction === null ? null : parseActionSpec(a.armAction); } catch { proposed = null; }
    await v7ControlRow(ctx, LIVEAB_ASSIGNMENT_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, ...a, weights: { ...a.weights }, random2: [...a.random2] }, proposed);
  };
  /** At session start: the session's unit (precedence in resolveV7LiveAbAssignment). */
  const v7LabAssign = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, p: NonNullable<V7Params["switches"]["liveAB"]>, reason: string | null): Promise<void> => {
    const phiSessionId = phiSessionIdOf(ctx);
    const prev = processState.v7LiveAB;
    if (prev !== undefined && phiSessionId !== null && prev.phiSessionId === phiSessionId) return; // reload of the same session: already assigned
    let persisted: unknown[] = [];
    try {
      const entries = ((ctx as { sessionManager?: { getEntries?: () => unknown } }).sessionManager?.getEntries?.() ?? []) as readonly { type?: unknown; customType?: unknown; data?: unknown }[];
      persisted = entries.filter((e) => e?.type === "custom" && e.customType === V7_LIVEAB_ENTRY_TYPE).map((e) => e.data);
    } catch { persisted = []; }
    const env = liveAbEnv();
    const a = resolveV7LiveAbAssignment({ params: p, env: { liveab: env[LIVEAB_ENV], parent: env[LIVEAB_PARENT_ENV], subagentId: env.PI_SUBAGENT_ID },
      processAssignment: prev?.first ?? null, persisted, unitKey: phiSessionId ?? v.sessionId, unitKind: phiSessionId === null ? "router_session" : "phi_session", phiSessionId, sessionReason: reason });
    processState.v7LiveAB = { first: prev?.first ?? a, current: a, phiSessionId, taskNo: a.task ?? 0, sessionTasks: 0, unitStarted: false, segment: 1, userMessages: 0, tasksAtStart: 0, routerSwitches: 0,
      sessionUsd: 0, unknownCostCalls: 0, cardUsd: 0, cardUnknownCalls: 0, controlStart: null, feedback: { good: 0, bad: 0, merged: 0, abandoned: 0, failed: 0 },
      signals: { pr_create: 0, git_push: 0, pr_merge: 0 }, pendingSignals: new Map() };
    v7LabResetSegment(processState.v7LiveAB, s);
    await v7LabPublish(ctx, a);
    if (a.envOverride === "off") v6Notify(ctx, "router: live A/B overridden by PHI_ROUTER_LIVEAB=off — router arm this session (excluded from the A/B)");
    else if (a.envOverride === "invalid") v6Notify(ctx, `router: ${LIVEAB_ENV} is set but not "off"; ignored (live A/B arm drawn as usual)`, "warning");
    if (a.arm !== "router") v7Status(ctx, `router v7 live A/B: ${a.arm} unit (${a.armAction ?? "unknown"}); no routing`);
  };
  /** A new task (§v7.14.1 unit): the session's first task is the session unit; a later one redraws only on a cold cache. */
  const v7LabTask = async (ctx: ExtensionContext, v: RouterV7Runtime, d: TurnDecision): Promise<void> => {
    const lab = processState.v7LiveAB!;
    const p = v.params.switches.liveAB!;
    const firstTask = lab.sessionTasks === 0;
    lab.sessionTasks += 1;
    lab.taskNo += 1;
    const u = v7UnitDecision({ unit: p.unit, newTask: true, cacheState: d.cache.state, firstTask, source: lab.current.source });
    record("router_v7_liveab_unit", { task: lab.taskNo, cache: d.cache.state, decision: u, arm: lab.current.arm, unitKey: lab.current.unitKey });
    if (u !== "redraw") return;
    const a = v7DrawnAssignment(p, { unitKey: `${lab.phiSessionId ?? v.sessionId}:t${lab.taskNo}`, unitKind: "cold_task", task: lab.taskNo, phiSessionId: lab.phiSessionId, sessionReason: "new_task",
      envOverride: lab.current.envOverride });
    await v7LabSummary("unit_change");
    lab.current = a;
    lab.unitStarted = false;
    await v7LabPublish(ctx, a);
  };
  /** A control / random2 unit's fixed start at a new task: applied at the unit's first task (unless a user hold), else held. */
  const v7LabArmStart = async (ctx: ExtensionContext, v: RouterV7Runtime, s: RouterV7State, lab: V7LiveAbProcessState, current: ExactAction | undefined): Promise<string> => {
    const a = lab.current;
    const first = !lab.unitStarted;
    lab.unitStarted = true;
    let target: ExactAction | null = null;
    try { target = a.armAction === null ? null : parseActionSpec(a.armAction); } catch { target = null; }
    let r: Record<string, unknown>;
    if (!first) r = { kind: "held", reason: "liveab_unit (the unit's start applies once, at its first task)" };
    else if (s.hold !== null) r = { kind: "held", reason: s.hold.kind };
    else if (target === null) r = { kind: "rejected", reason: "no arm action" };
    else if (current === undefined) r = { kind: "refused", reason: "current exact action is unknown" };
    else r = await applyAtTurnStart(ctx, target, current, `router-v7:liveab-${a.arm}-start`);
    if (first) lab.controlStart = String(r.kind);
    if (r.kind === "applied") s.routerApplied = a.armAction;
    record("router_v7_liveab_arm_start", { arm: a.arm, action: a.armAction, first, task: s.taskIndex, applied: r, appliedAction: currentAction(ctx) ?? "unknown" });
    const mk = v7MessageKey(v, s);
    await v7ControlRow(ctx, LIVEAB_CONTROL_START_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, arm: a.arm, action: a.armAction ?? "unknown", first, task: s.taskIndex, outcome: String(r.kind),
      reason: typeof r.reason === "string" ? r.reason.slice(0, 200) : null }, target, mk === null ? {} : { messageKey: mk });
    return String(r.kind);
  };
  /** One summary row per (session, segment); a cold-task unit change closes the segment. */
  const v7LabSummary = async (reason: string): Promise<void> => {
    const lab = processState.v7LiveAB;
    const s = processState.routerV7;
    if (lab === undefined || s === undefined || v7rt() === null) return;
    await v7ControlRow(undefined, LIVEAB_SESSION_SUMMARY_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, arm: lab.current.arm, phiSessionId: lab.phiSessionId, segment: lab.segment, reason: reason.slice(0, 32),
      userMessages: lab.userMessages, tasks: Math.max(0, s.taskIndex - lab.tasksAtStart), routerSwitches: lab.routerSwitches, sessionUsd: Number(lab.sessionUsd.toFixed(9)),
      cardUsd: Number(lab.cardUsd.toFixed(9)), cardUnknownCalls: lab.cardUnknownCalls, unknownCostCalls: lab.unknownCostCalls, costBasis: LIVEAB_COST_BASIS,
      controlStart: lab.current.arm === "router" ? null : lab.controlStart, feedback: { ...lab.feedback }, signals: { ...lab.signals } }, null);
    lab.segment += 1;
    v7LabResetSegment(lab, s);
  };
  // Gateway-card $ and Phi cost of the parent's own calls (the A/B's metric).
  pi.on("message_end", (event) => {
    const lab = processState.v7LiveAB;
    const v = v7rt();
    const m = event.message as { role?: string; provider?: unknown; model?: unknown; usage?: { cost?: { total?: unknown } } } | undefined;
    if (lab === undefined || v === null || m?.role !== "assistant") return;
    const total = m.usage?.cost?.total;
    if (typeof total === "number" && Number.isFinite(total)) lab.sessionUsd += total; else lab.unknownCostCalls += 1;
    try {
      const key = typeof m.provider === "string" && m.provider !== "" && typeof m.model === "string" && m.model !== "" ? `${m.provider}/${m.model}` : null;
      const usd = key === null ? null : cardCallUsd(v.tables.card, key, m.usage);
      if (usd === null) lab.cardUnknownCalls += 1; else lab.cardUsd += usd;
    } catch { lab.cardUnknownCalls += 1; }
  });
  pi.on("tool_call", (event) => {
    const lab = processState.v7LiveAB;
    const cmd = (event.input as { command?: unknown } | undefined)?.command;
    if (lab === undefined || event.toolName !== "bash" || typeof cmd !== "string") return;
    const signals = outcomeSignalsOf(cmd);
    if (signals.length > 0) lab.pendingSignals.set(event.toolCallId, signals);
  });
  pi.on("tool_result", async (event, ctx) => {
    const lab = processState.v7LiveAB;
    const signals = lab?.pendingSignals.get(event.toolCallId);
    if (lab === undefined || signals === undefined) return;
    lab.pendingSignals.delete(event.toolCallId);
    const ok = typeof (event as { isError?: unknown }).isError === "boolean" ? !(event as { isError: boolean }).isError : null;
    for (const signal of signals) {
      if (ok === true) lab.signals[signal] += 1;
      await v7ControlRow(ctx, LIVEAB_OUTCOME_SIGNAL_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, arm: lab.current.arm, signal, source: "agent", ok, toolCallId: event.toolCallId }, null);
    }
  });
  let v7UserBashSeq = 0;
  pi.on("user_bash", async (event) => {
    const lab = processState.v7LiveAB;
    const cmd = (event as { command?: unknown }).command;
    if (lab === undefined || typeof cmd !== "string") return undefined;
    const signals = outcomeSignalsOf(cmd);
    if (signals.length > 0) v7UserBashSeq += 1;
    for (const signal of signals) {
      lab.signals[signal] += 1;
      await v7ControlRow(undefined, LIVEAB_OUTCOME_SIGNAL_CONTROL, { revision: LIVEAB_V7_ROW_REVISION, arm: lab.current.arm, signal, source: "user_bash", ok: null, toolCallId: `user_bash:${v7UserBashSeq}` }, null);
    }
    return undefined;
  });
  pi.on("session_shutdown", async (event) => {
    const r = (event as { reason?: unknown } | undefined)?.reason;
    await v7LabSummary(typeof r === "string" && r !== "" ? r.slice(0, 32) : "unknown");
  });
  pi.on("session_start", async (event, ctx) => {
    const v = v7rt();
    if (v === null || boundary().status.kind === "disabled") return;
    const controls = operatorControlsOf(processState);
    delete processState.routerV7OperatorControls;
    await v7ChannelInvalidate(ctx, "session_start");
    // An invalid userChannel section disables only the channel: say so once per process, not only in the install summary.
    const uc = v.params.userChannel;
    if (uc != null && uc.error !== null && !v7ChannelInvalidWarned) {
      v7ChannelInvalidWarned = true;
      record("router_v7_user_channel_invalid", { error: uc.error });
      v6Notify(ctx, `router v7: params.v7.userChannel is invalid (${uc.error}); user-channel answers are not routed (the rest of the router runs)`, "warning");
    }
    const s = processState.routerV7 = v7Fresh();
    s.hold = controls?.hold ?? null;
    s.pinSubagents = controls?.pinSubagents ?? null;
    if (s.pinSubagents !== null) {
      const why = v7PinModeRefusal(v, true);
      if (why !== null) {
        const pin = formatActionSpec(s.pinSubagents);
        s.pinSubagents = null;
        record("router_v7_pin_subagents_dropped", { pin, why });
        v6Notify(ctx, `router: carried sub-agent pin ${pin} dropped (${why}); the main-thread pin remains`, "warning");
      }
    }
    const r = (event as { reason?: unknown } | undefined)?.reason;
    s.sessionReason = typeof r === "string" && r !== "" ? r.slice(0, 32) : null;
    s.sessionHasMessages = v7PhiSessionHasMessages(ctx);
    // §v7.7 (amended 2026-10-13): a CLI model flag on a session with no prior messages is the user's explicit pick: a
    // task-scoped manual hold, released at the next new task like a /model selection (a pin in force is kept).
    if (s.hold === null && !s.sessionHasMessages && modelSelectingArgv(options.argv ?? process.argv).length > 0) {
      const cur = currentAction(ctx);
      if (cur !== undefined) {
        s.hold = { kind: "manual_task", action: formatActionSpec(cur), atPoint: 0 };
        s.lastUserSelect = formatActionSpec(cur);
        record("router_v7_user_select", { via: "cli", action: formatActionSpec(cur), hold: "manual_task", why: "cli --model" });
      }
    }
    v7Status(ctx, shadowSource() !== null
      ? `router v7 shadow: ready${v.jev === null ? ` (${v.classifier.provider === "openai" ? "OpenAI classifier" : "Jev"} off: default tier)` : ""}`
      : `Auto: on${v7ClassifierLive(v) ? "" : " (basic mode)"}`);
    const lp = v7LabParams();
    if (lp !== null) await v7LabAssign(ctx, v, s, lp, s.sessionReason);
    else if (v.params.switches.liveAB !== null) record("router_v7_liveab_assignment", { skipped: "shadow mode: nothing is applied, so there is no control arm" });
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (v7rt() === null || boundary().status.kind === "disabled") return undefined;
    await routerV7Turn(ctx, (event ?? {}) as Parameters<typeof routerV7Turn>[1]);
    return undefined;
  });
  pi.on("agent_start", () => { const s = v7state(); if (s !== null) s.running = true; });
  // §v7.4.1 user channel: a step is turn_start..turn_end; tool_result stages (never moves the model), turn_end settles.
  pi.on("turn_start", async (_event, ctx) => { if (v7rt() !== null) await v7ChannelInvalidate(ctx, "turn_start without a settled turn_end"); });
  pi.on("tool_result", async (event, ctx) => {
    const v = v7rt();
    const s = v7state();
    if (v === null || s === null || boundary().status.kind === "disabled") return undefined;
    const a = v7ChannelAnswer(v, event as Parameters<typeof v7ChannelAnswer>[1]);
    if (a === null) return undefined;
    // Synchronous: parallel tool results may overlap; the first eligible arrival is the step's first answer.
    const step = v7Chan;
    const phase = step.firstUsed ? "later" as const : "first" as const;
    step.firstUsed = true;
    step.operatorAt ??= v7OperatorEpoch;
    step.queue = step.queue.then(() => v7ChannelDecide(ctx, v, s, step, a, phase)).catch(() => undefined);
    await step.queue;
    return undefined;
  });
  pi.on("turn_end", async (_event, ctx) => {
    const step = v7Chan;
    if (!step.firstUsed) return;
    await step.queue;
    if (step !== v7Chan) return;
    v7Chan = v7ChannelFresh(step.gen + 1);
    const v = v7rt();
    const s = v7state();
    if (step.entries.length === 0) return;
    if (v === null || s === null || step.v !== v || step.s !== s) {
      record("router_v7_user_channel_invalidated", { why: "runtime or session changed before turn_end", answers: step.entries.length, jevCalls: step.entries.reduce((a, x) => a + x.d.jevCalls.length, 0) });
      return;
    }
    await v7ChannelSettle(ctx, v, s, step);
  });
  pi.on("agent_end", () => {
    const s = v7state();
    if (s === null) return;
    s.running = false;
    // Review fix (S3): the v7 turn-wave breaker's state at each agent end (routerV41.jev is null on a v7 arm).
    const b = v7rt()?.breaker;
    if (b != null) record("router_v7_jev_breaker", { ...b.snapshot() });
  });
  pi.on("after_provider_response", (event) => {
    const s = v7state();
    if (s === null) return;
    const e = event as { status?: unknown; headers?: unknown };
    const obs = servedFromHeaders(e.status, e.headers);
    s.served = obs === null ? null : { obs, call: d.providerCalls() };
  });
  // cache-state/v1 input: every served main-thread call's usage on the line Phi really called (shadow: not the virtual action).
  pi.on("message_end", (event, ctx) => {
    const s = v7state();
    const m = event.message as { role?: string; provider?: unknown; model?: unknown; stopReason?: unknown; usage?: { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown } } | undefined;
    if (s === null || m?.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted") return;
    const real = obsAction(ctx);
    const line = typeof m.provider === "string" && m.provider !== "" && typeof m.model === "string" && m.model !== "" ? `${m.provider}/${m.model}` : real === undefined ? null : `${real.providerId}/${real.modelId}`;
    if (line === null) return;
    const n = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
    const served = s.served !== null && s.served.call === d.providerCalls() ? s.served.obs : null;
    s.usage.record({ line, action: real === undefined ? line : formatActionSpec(real), endedAt: v7Clock(), input: n(m.usage?.input), cacheRead: n(m.usage?.cacheRead), cacheWrite: n(m.usage?.cacheWrite),
      gatewayFallback: served === null ? null : served.gatewayFallback, backend: served?.upstreamModel ?? null, unitModel: served?.gatewayFallback === true ? null : line });
  });
  pi.on("session_before_compact", (event) => {
    const s = v7state();
    if (s === null) return undefined;
    const e = event as { preparation?: { tokensBefore?: unknown }; reason?: unknown; willRetry?: unknown };
    const tb = e.preparation?.tokensBefore;
    s.pendingCompaction = { tokensBefore: typeof tb === "number" && Number.isFinite(tb) ? tb : null, reason: typeof e.reason === "string" ? e.reason.slice(0, 32) : "unknown", willRetry: e.willRetry === true, runInProgress: s.running };
    return undefined;
  });
  pi.on("session_compact", async (event, ctx) => {
    if (v7rt() === null || boundary().status.kind === "disabled") return;
    await routerV7Compaction(ctx, (event ?? {}) as { reason?: unknown; willRetry?: unknown });
  });
  // §v7.7: a /model or Ctrl+P selection (not a restore, not the router's own setter) holds the main thread for the task; a
  // bare thinking_level_select counts only after the session's first message (Phi may emit one while applying startup flags).
  /** The CLI `--model [provider/]id[:thinking]` (with `--provider`) names this action's model. */
  const v7IsCliModel = (a: ExactAction): boolean => {
    const argv = options.argv ?? process.argv;
    const val = (flag: string): string | null => {
      for (let i = 0; i < argv.length; i++) {
        const x = argv[i]!;
        if (x === flag) return argv[i + 1] ?? null;
        if (x.startsWith(`${flag}=`)) return x.slice(flag.length + 1);
      }
      return null;
    };
    const m = val("--model");
    if (m === null) return false;
    const ref = m.split(":")[0]!;
    const provider = ref.includes("/") ? ref.slice(0, ref.indexOf("/")) : val("--provider");
    const id = ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : ref;
    return id === a.modelId && (provider === null || provider === a.providerId);
  };
  const v7UserSelect = async (ctx: ExtensionContext, what: "model_select" | "thinking_level_select"): Promise<void> => {
    const v = v7rt();
    const s = v7state();
    if (v === null || s === null || setterCause.getStore() === mutationToken || (what === "thinking_level_select" && !s.firstMessageSeen)) return;
    const cur = currentAction(ctx);
    if (cur === undefined) return;
    // Review fix (S3): before the first message, a model_select of the CLI --model is Phi applying its startup flags, not a pick.
    if (what === "model_select" && !s.firstMessageSeen && v7IsCliModel(cur)) {
      // Phi applying the CLI --model (the user's explicit pick, §v7.7 amended 2026-10-13): the seeded task hold follows it.
      if (s.hold?.kind === "manual_task" && s.hold.atPoint === 0) { s.hold = { kind: "manual_task", action: formatActionSpec(cur), atPoint: 0 }; s.lastUserSelect = formatActionSpec(cur); }
      record("router_v7_user_select", { via: what, action: formatActionSpec(cur), hold: s.hold?.kind ?? "none", why: "startup --model" });
      return;
    }
    s.lastUserSelect = formatActionSpec(cur);
    v7OperatorEpoch += 1;
    const pinned = s.hold?.kind === "user_pin";
    if (!pinned) s.hold = { kind: "manual_task", action: formatActionSpec(cur), atPoint: s.decisionPoints };
    record("router_v7_user_select", { via: what, action: formatActionSpec(cur), hold: s.hold!.kind });
    const rt = runtime()!.routerV41!;
    processState.routerV41 ??= { started: false, ladder: initialLadderState(rt.log.requestKey), step: 0, priorFlags: [], records: 0 };
    await v41Log({ ...v41Header(rt.log, v41RecordId(), v41Now(), processState.routerV41.step), kind: "control", control: "user_select",
      detail: { source: what, scope: pinned ? "session" : "task", action: formatActionSpec(cur), note: pinned ? "selection while a /router use pin holds" : "holds this task and its follow-ups; the router resumes at the next new task" },
      actions: v41Actions(cur, cur, "router-v7:user_select") } as unknown as DecisionLogRecord);
  };
  pi.on("model_select", async (event, ctx) => {
    if ((event as { source?: unknown } | undefined)?.source === "restore") return;
    await v7UserSelect(ctx, "model_select");
  });
  pi.on("thinking_level_select", async (_event, ctx) => { await v7UserSelect(ctx, "thinking_level_select"); });
  return { v7rt, v7state, installRouterV7, routerV7InstallSummary, routerV7Command };
}
