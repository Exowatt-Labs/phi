/**
 * Router serving install (switch servingFallback): provider-outage health, named fallback from params.pool, refusal
 * fallback and returns (src/router-v41/serving-phi.ts), with the router's task key / task start / latch and the
 * transactional apply. Moved from extensions/experimental-continuation-gate.ts so the standalone router v7 entry
 * (extensions/router-v7.ts) and the research gate install the same code. Install it last: its before_agent_start /
 * turn_end handlers must see the action the router just applied. The research gate passes `v6` (router v6 arms); the v7
 * entry passes none, which is what every v6 check here reads on a v7 arm.
 */
import type { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { createTransactionalApplication, type ApplyExactAction, type ContinuityGateBoundary } from "../continuity/experimental-boundary.ts";
import type { RouterV41Section } from "../continuity/gate-params.ts";
import { sameAction } from "../continuity/switch-policy.ts";
import type { EffortLevel, ExactAction } from "../contracts/core.ts";
import { runAsControlMutation, type ControlMutationCause } from "../engine/control-mutation-cause.ts";
import { GATEWAY_PRICE_CARD_V2_PATH, GATEWAY_PRICE_CARD_V2_SHA256 } from "../eval/tau2/rate-card.ts";
import { parseGatewayCard } from "../router-v41/coldpoint-shadow.ts";
import { v41Actions, v41Header, type V41LogContext } from "../router-v41/live.ts";
import { DOMINANCE_VOLUME_DEFAULT, type DominanceInputs, type DominancePrices, type ServedNames } from "../router-v41/serving.ts";
import { loadServedNames } from "../router-v41/serving-aliases.ts";
import { installServing, type ServingHandle, type ServingTaskStart } from "../router-v41/serving-phi.ts";
import { trailingTokensEstimate, type TargetWindowGate } from "../router-v41/target-window.ts";
import { v7Tools } from "../router-v41/v7-live.ts";
import { parseTokenRatioParams, type TokenRatioParams } from "../router-v41/token-ratio.ts";
import type { DecisionLogRecord, DegradedCheck } from "../router-v41/types.ts";
import { currentAction } from "./phi-action.ts";
import { usageTotal } from "./host-shared.ts";
import type { RouterV41RequestCore, RouterV7HostOptions, RouterV7Runtime, RouterV7State } from "./state-types.ts";

/** The cold-point token-ratio table (catalogue), used when the arm declares no params.v6.ev.tokenRatio. */
export const COLD_TOKEN_RATIO_PATH = "eval/catalogue/token-ratio-v1/token-ratio-v1.json";

/** Serving switches that escape a failing / refusing model (serving-phi.ts apply cause): exempt from a blocked boundary. */
export const SERVING_ESCAPE_CAUSES: ReadonlySet<string> = new Set(["router-v5-serving:fallback_outage", "router-v5-serving:fallback_refusal"]);

/** Router v6 serving hooks (the research gate's v6 arms); absent = no params.v6 behaviour, as on every v7 arm. */
export interface ServingV6Hooks {
  /** A params.v6 runtime is present this session. */
  readonly on: () => boolean;
  /** `/router off` (plain Phi: no serving stand-ins / returns). */
  readonly routerOff: () => boolean;
  /** The v6 task counter (refusal exclusions are task-scoped). */
  readonly taskKey: () => string;
  readonly taskStart: () => ServingTaskStart | null;
  /** The v6 session state's last applied action (only a latch the router applied is an intended serving action). */
  readonly appliedState: () => { readonly lastApplied: ExactAction | null } | null;
  readonly realizedVolumes: () => DominanceInputs["volumes"];
  readonly tokenRatio: () => TokenRatioParams | null;
  readonly variantPool: <T extends { readonly action: ExactAction }>(p: readonly T[], anchor: ExactAction | null) => readonly T[];
  readonly windowGate: (ctx: ExtensionContext) => TargetWindowGate | undefined;
}

export interface RouterServingDeps {
  readonly options: RouterV7HostOptions;
  readonly processState: {
    readonly routerV41?: RouterV41RequestCore & { readonly errorSignals?: { readonly pending?: unknown }; readonly trajectory?: { readonly pending?: unknown } };
    readonly routerV7?: Pick<RouterV7State, "servingKey" | "servingRefusalKey" | "servingStart" | "usage">;
  };
  readonly shadowSource: () => unknown;
  readonly shadow: { readonly task: () => { readonly atMs: number } | null };
  readonly setterCause: AsyncLocalStorage<symbol>;
  readonly mutationToken: symbol;
  readonly gateCause: (decisionId: string | null, target: ExactAction) => ControlMutationCause;
  readonly boundary: () => ContinuityGateBoundary;
  readonly runtime: () => { readonly routerV41?: { readonly section: RouterV41Section; readonly log: V41LogContext; readonly v7?: RouterV7Runtime | null } } | undefined;
  readonly record: (event: string, data?: Record<string, unknown>) => void;
  readonly degrade: (check: DegradedCheck, reason: string) => void;
  readonly v41Now: () => Date;
  readonly v41Log: (row: DecisionLogRecord, shadowExtra?: Readonly<Record<string, unknown>>) => Promise<boolean>;
  readonly v41RecordId: () => string;
  readonly obsAction: (ctx: ExtensionContext) => ExactAction | undefined;
  /** Bumped by every user model / thinking selection (aborts a serving escape in flight). */
  readonly userControlEpoch: () => number;
  readonly v6?: ServingV6Hooks;
}

export function installRouterServing(pi: ExtensionAPI, d: RouterServingDeps): ServingHandle {
  const { options, processState, shadowSource, shadow, setterCause, mutationToken, gateCause, boundary, runtime, record, degrade, v41Now, v41Log, v41RecordId, obsAction } = d;
  const v6on = (): boolean => d.v6 !== undefined && d.v6.on();
  let pendingPromptTokens = 0;
  let unservedPromptTokens = 0;
  pi.on("before_agent_start", (event) => { pendingPromptTokens = Math.ceil(event.prompt.length / 4); });
  const clearPendingPrompt = () => { pendingPromptTokens = 0; };
  const clearPromptEstimates = () => { pendingPromptTokens = 0; unservedPromptTokens = 0; };
  pi.on("message_end", (event) => {
    if (event.message.role === "user") {
      unservedPromptTokens = trailingTokensEstimate([{ type: "message", message: event.message }]);
      clearPendingPrompt();
    } else if (event.message.role === "assistant" && event.message.stopReason !== "error" && event.message.stopReason !== "aborted" && (usageTotal(event.message) ?? 0) > 0) {
      clearPromptEstimates();
    }
  });
  pi.on("before_provider_request", clearPendingPrompt);
  pi.on("agent_end", clearPendingPrompt);
  pi.on("agent_settled", clearPendingPrompt);
  pi.on("session_start", clearPromptEstimates);
  pi.on("session_shutdown", clearPromptEstimates);
  const v7WindowGate = (ctx: ExtensionContext): TargetWindowGate | undefined => {
    const live = runtime()?.routerV41;
    const v7 = live?.v7;
    const state = processState.routerV7;
    const pool = live?.section.params.params.pool;
    if (v7 == null || state === undefined || pool === undefined) return undefined;
    const context = state.usage.lastContext();
    let trailingTokens = 0;
    try {
      const branch = ctx.sessionManager?.getBranch?.();
      trailingTokens = branch === undefined ? unservedPromptTokens : trailingTokensEstimate(branch);
    } catch { trailingTokens = unservedPromptTokens; }
    trailingTokens += pendingPromptTokens;
    const registry = ctx.modelRegistry as { find?: (provider: string, model: string) => unknown } | undefined;
    return v7Tools(v7.params, v7.tables, pool, {
      registryFind: typeof registry?.find === "function" ? (provider, model) => registry.find!(provider, model) : null,
      contextTokens: context.tokens, unitModel: context.unitModel, trailingTokens, current: currentAction(ctx) ?? null, callsSoFar: 0,
    }).windowGate ?? undefined;
  };
  const variantPool = <T extends { readonly action: ExactAction }>(p: readonly T[], anchor: ExactAction | null): readonly T[] => (d.v6 === undefined ? p : d.v6.variantPool(p, anchor));
  let handle: ServingHandle | undefined;
  // ROUTER-V5 serving (switch servingFallback): provider-outage health + named fallback from params.pool. Installed last so
  // its before_agent_start / turn_end handlers see the action the router just applied (src/router-v41/serving-phi.ts).
  // Served model names (gateway card servedBy) map an out-of-pool action onto the pool; pinned card unavailable → no mapping (degrade served_names).
  let servedNames: ServedNames | null | undefined;
  const servingServedNames = (): ServedNames | undefined => {
    if (servedNames === undefined) {
      try { servedNames = (options.loadServedNames ?? loadServedNames)(); } catch (error) {
        servedNames = null;
        degrade("served_names", error instanceof Error ? error.message : String(error));
      }
    }
    return servedNames ?? undefined;
  };
  // Dominance price / token-unit tables, loaded once; a table that fails to load is null (no removal on that axis), logged and degraded loudly.
  let dominanceTables: { readonly key: unknown; readonly tables: Pick<DominanceInputs, "card" | "tokenRatio"> } | undefined;
  const servingDominanceTables = (): Pick<DominanceInputs, "card" | "tokenRatio"> => {
    const key = v6on() ? d.v6!.tokenRatio() : null;
    if (dominanceTables !== undefined && dominanceTables.key === key) return dominanceTables.tables;
    const failed: string[] = [];
    let cardSource = "unavailable";
    let card: Record<string, DominancePrices> | null = null;
    try {
      const raw = (options.readServingDominanceCard ?? (() => readFileSync(GATEWAY_PRICE_CARD_V2_PATH)))();
      const sha = createHash("sha256").update(raw).digest("hex");
      if (sha !== GATEWAY_PRICE_CARD_V2_SHA256) throw new Error("gateway price card v2 digest mismatch");
      const parsed = parseGatewayCard(JSON.parse(raw.toString("utf8")), `gateway-price-card-v2 sha256:${sha.slice(0, 12)}`);
      card = Object.fromEntries(Object.entries(parsed.models).map(([k, m]) => [k, { short: m.short, long: m.long }]));
      cardSource = parsed.source;
    } catch (error) { failed.push(`gateway-price-card-v2: ${error instanceof Error ? error.message : String(error)}`); }
    let tokenRatio: TokenRatioParams | null = key;
    let tokenRatioSource = "params.v6.ev.tokenRatio";
    if (tokenRatio === null) {
      try {
        const raw = (options.readServingDominanceTokenRatio ?? (() => readFileSync(new URL(`../../${COLD_TOKEN_RATIO_PATH}`, import.meta.url))))();
        const p = JSON.parse(raw.toString("utf8")) as { revision?: unknown; params?: { groups?: unknown; ratios?: unknown } };
        tokenRatio = parseTokenRatioParams({ revision: p.revision, groups: p.params?.groups, ratios: p.params?.ratios, evidenceRef: COLD_TOKEN_RATIO_PATH });
        tokenRatioSource = `${COLD_TOKEN_RATIO_PATH} sha256:${createHash("sha256").update(raw).digest("hex").slice(0, 12)}`;
      } catch (error) { tokenRatioSource = "unavailable"; failed.push(`${COLD_TOKEN_RATIO_PATH}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    record("router_v5_serving_dominance_tables", { card: cardSource, tokenRatio: tokenRatioSource, ...(failed.length === 0 ? {} : { unavailable: failed }) });
    if (failed.length > 0) degrade("serving_dominance_tables", failed.join("; "));
    dominanceTables = { key, tables: { card, tokenRatio } };
    return dominanceTables.tables;
  };
  handle = installServing(pi, {
    config: () => {
      const p = runtime()?.routerV41?.section.params.params;
      if (p === undefined || p.switches.servingFallback !== true || p.serving === undefined || p.pool === undefined || boundary().status.kind === "disabled") return undefined;
      // ROUTER-V6 (review L2): `/router off` is plain Phi — no serving stand-ins / returns either.
      if (v6on() && d.v6!.routerOff()) return undefined;
      const names = servingServedNames();
      // Seen from the router's intended action (serving's own record of it; updated at every observed call / boundary).
      // Outage-fallback dominance (loaded lazily, at the first fallback with ≥ 2 candidates): the cost guard's realized volumes
      // (v6: SWE table per params; else the pool's τ² values), the pinned gateway card, and token-ratio k (params.v6.ev.tokenRatio, else the catalogue table).
      const dominanceCost = (): DominanceInputs => ({ volumes: v6on() ? d.v6!.realizedVolumes() : DOMINANCE_VOLUME_DEFAULT, ...servingDominanceTables() });
      return { params: p.serving, pool: variantPool(p.pool, handle?.snapshot().intended ?? null), onlineHealth: p.switches.servingOnlineHealth === true, refusalFallback: p.switches.servingRefusalFallback === true, ...(names === undefined ? {} : { servedNames: names }), dominanceCost };
    },
    // Serving intent follows v7 starts, re-picks, and applied switches; refusal exclusions have the narrower real-task scope.
    taskKey: () => (v6on() ? d.v6!.taskKey() : runtime()?.routerV41?.v7 != null && shadowSource() === null ? `v7:${processState.routerV7?.servingKey ?? 0}` : null),
    refusalTaskKey: () => (v6on() ? d.v6!.taskKey() : runtime()?.routerV41?.v7 != null && shadowSource() === null ? `v7:${processState.routerV7?.servingRefusalKey ?? 0}` : null),
    // Health, breakers and per-model deadlines observe the model Phi really called (shadow: not the virtual action).
    observedAction: obsAction,
    eventTime: () => shadow.task()?.atMs ?? null,
    // Shadow suppresses ctx.abort and re-issue notes: an aborted run signal is the user's, and no re-issue is pending.
    isShadow: () => shadowSource() !== null,
    // A new task's start in force restarts serving's intended action; a refused (transient) start retargets a stand-in to
    // that start; a rejected (lasting) one drops the stand-in; a start held by a user pin keeps the stand-in returning to the pinned action.
    taskStart: () => (v6on() ? d.v6!.taskStart() : runtime()?.routerV41?.v7 != null && shadowSource() === null ? processState.routerV7?.servingStart ?? null : null),
    // V6 retains its configured gate; standalone v7 builds the same target gate as the turn engine from verified v7 tables.
    windowGate: (ctx) => (v6on() ? d.v6!.windowGate(ctx) : v7WindowGate(ctx)),
    currentAction,
    // A ladder target decided but not yet applied (pending error-signal / trajectory / fact-policy escalation) is not the
    // intended serving action: reading it as one made serving "return" to it at turn_end, applying the escalation without
    // its note (found by the router-v6 extension test; affected the v5 wide arm's trajectory path too).
    latched: () => {
      const st = processState.routerV41;
      if (st === undefined) return null;
      if (st.errorSignals?.pending !== undefined || st.trajectory?.pending !== undefined) return null;
      // ROUTER-V6 (review M2): only a latch the router actually applied (with its note) is an intended serving action.
      const vs = v6on() ? d.v6!.appliedState() : null;
      if (vs !== null && st.ladder.latchedAction !== null && (vs.lastApplied === null || !sameAction(vs.lastApplied, st.ladder.latchedAction))) return null;
      return st.ladder.latchedAction;
    },
    // A blocked continuity boundary (unknown tool ownership, a user control) refuses the router's own switches, but not an
    // escape from a failing / refusing model (router-v6 §Pin: serving may stand in while a pin holds). A user control during
    // that transaction still aborts it (userControlEpoch). fallback_return stays blocked: it would undo a user selection.
    apply: async (ctx, target, issuing, cause) => {
      const escape = SERVING_ESCAPE_CAUSES.has(cause);
      const st = boundary().status.kind;
      if (st === "disabled" || (st === "blocked" && !escape)) return { kind: "rejected", reason: `boundary is ${st}` };
      let owning = true;
      const epoch = d.userControlEpoch();
      const apply: ApplyExactAction = createTransactionalApplication({
        currentAction: () => currentAction(ctx),
        findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
        setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
        setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
        ownershipIsCurrent: () => owning && boundary().status.kind !== "disabled" && (escape ? d.userControlEpoch() === epoch : boundary().status.kind !== "blocked"),
        issuingActionMatches: (action) => sameAction(action, issuing),
      });
      try {
        return await runAsControlMutation(gateCause(cause, target), () => apply(target, issuing, []));
      } catch {
        return { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
      } finally {
        owning = false;
      }
    },
    record,
    logRow: async (body, proposed, readback, shadowMeta) => {
      const rt = runtime()?.routerV41;
      if (rt === undefined || processState.routerV41 === undefined) return;
      await v41Log({
        ...v41Header(rt.log, v41RecordId(), v41Now(), processState.routerV41.step), ...body,
        actions: v41Actions(proposed, readback, "router-v6:serving"),
      } as DecisionLogRecord, shadowMeta as Readonly<Record<string, unknown>> | undefined);
    },
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return handle;
}
