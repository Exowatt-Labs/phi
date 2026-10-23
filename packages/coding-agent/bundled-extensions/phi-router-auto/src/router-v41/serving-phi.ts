/**
 * OWNER: router-v5 `serving`. Phi wiring of the serving state machine (serving.ts). Installed by
 * extensions/experimental-continuation-gate.ts after its own handlers (`installServing(pi, deps)`), so its
 * before_agent_start / turn_end handlers see the action the router just applied.
 *
 * Hooks (verified on installed Phi 0.83.0-exo.38 and exo.65, docs/research/2026-10-09-serving-fallback.md):
 *  - message_end (assistant): classify the finished call; health update; on a failure decide retry_same /
 *    fallback_outage / all_unhealthy. A switch is applied there (the failed message ran no tool: quiescent) through the
 *    router's one transactional application path; a steer note is queued so the turn is re-issued whether or not
 *    Phi's own auto-retry applies (Phi's post-run step continues on a queued message; a retry re-polls steering). The
 *    note opts into host-abort discard so an RPC abort cannot leave a stale retry queued.
 *    all_unhealthy rewrites the error text with a clear message (the original error kept). An empty `stop` message or
 *    a deadline abort is rewritten to stopReason `error` so it leaves the context and the turn can be re-issued.
 *  - before_provider_request / message_update: per-call stall deadline (no stream progress → ctx.abort()). ctx.abort is
 *    AgentSession.abort in RPC and interactive mode alike (interactive first moves queued user messages back to the
 *    editor); the steer note (pi.sendMessage deliverAs steer → Phi's agent-level steering queue) is queued after the abort,
 *    at message_end. Its host-abort discard option removes it if the user aborts while the re-issue is pending. A retry / switch shows a notice.
 *    That abort also aborts ctx.signal (exo.65: agent.signal), so after a deadline retry_same queues its note before the
 *    wait and does not read that signal (not in shadow, where ctx.abort is suppressed).
 *  - agent_settled: a queued re-issue note with no provider call since is recorded as unsent; a retry_same row whose note
 *    was not queued says why (health.reissue).
 *  - turn_end and before_agent_start: quiescent boundaries for fallback_return and pre-call substitution.
 * Online health (switch servingOnlineHealth → config().onlineHealth, params.serving.online; serving-online.ts): each
 * finished call updates per-model failure and per-action latency posteriors (TTFT = before_provider_request → first
 * message_update; total = → message_end). They order fallback candidates inside a rank band, set the per-model stall
 * deadline, and can open a model breaker on a high P(fail). Decision rows carry the estimates used (`health.online`).
 * Optional snapshot: serving-online-store.ts (atomic write).
 * Phi's own error-fallback chain stays off (PI_ERROR_FALLBACK_CHAIN=off in the runners): this module names the
 * alternative from the ranked pool instead.
 * Refusals (switch servingRefusalFallback → config().refusalFallback; serving.ts decideOnRefusal): at message_end a
 * provider refusal takes `fallback_refusal` (applied + steer note, as an outage fallback) or `refusal_exhausted`. Phi
 * 0.83.0-exo.65 runs its own refusalFallback / errorFallback / auto-retry only after the run (AgentSession
 * _handlePostAgentRun), on the message as extensions left it, matching message.refusal or its refusal / retryable /
 * outage text patterns (docs/settings.md "Refusal Fallback"; test/fixtures/serving/phi-exo65-error-patterns.json). A
 * handled refusal is therefore rewritten to a neutral error text without `refusal` / `providerErrorMessage` (originals
 * kept under `routerServing`), so Phi cannot also walk its chain on it; an unhandled one is left for Phi.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { known, unknown, type Digest, type ExactAction } from "../contracts/core.ts";
import { classifyAssistantOutcome, classifyAssistantOutcomeRefusalAware, shortDetail, type ProviderRefusal, type ServingOutcome } from "./serving-errors.ts";
import {
  clearRefusals, commitDecision, decideAtBoundary, familyOf, decideOnFailure, decideOnRefusal, decideRefusedAtBoundary, formatAction, initialServingState, logicalAction, observeApplied, recordOutcome, servingNote,
  releaseProbe, retargetStandIn, startServingCall, startServingRequest, startServingTask, type DominanceCost, type ProbeMark, type ServedNames, type ServingCandidate, type ServingDecision, type ServingRefusal, type ServingState,
} from "./serving.ts";
import {
  bandScorer, estimateOnline, initialOnlineHealth, observeOnline, onlineDeadlineMs, onlineRowSnapshot, shouldOpenOnFailRate, type BandScorer, type OnlineHealth,
} from "./serving-online.ts";
import { defaultServingHealthPath, loadServingHealth, saveServingHealth } from "./serving-online-store.ts";
import { sameAction } from "../continuity/switch-policy.ts";
import type { ServingFailedAttempt, ServingHook, ServingJsonValue, ServingOnlineParams, ServingParams, ServingRecordBody } from "./serving-types.ts";

/**
 * Shadow-mode labels of a serving row (stamped into row.shadow; dropped outside shadow). issuingVirtual = the router's own
 * action before any apply. When the failed model is not the router's model: basis "observed_model" and counterfactual
 * "comparable" (a gateway-scope failure of the router's provider, or a refusal of its family, would have hit it too) or
 * "not_comparable" (a model-scoped failure of a model the router was not using). unchanged: the would-be target already
 * was the router's action (nothing applied, no switch).
 */
export interface ServingShadowMeta {
  readonly issuingVirtual: ExactAction;
  readonly basis?: "observed_model";
  readonly counterfactual?: "comparable" | "not_comparable";
  readonly unchanged?: true;
}
import type { TargetWindowGate } from "./target-window.ts";

export type ServingApplyResult = { readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string };

/** The router's start decision for the current task, as serving needs it at a task change (ServingDeps.taskStart). */
export interface ServingTaskStart {
  readonly action: ExactAction;
  readonly status: "in_force" | "held" | "refused" | "rejected";
}

export interface ServingDeps {
  /**
   * Serving config, or undefined when the switch is off / the router is not installed (handlers are no-ops). `dominanceCost`:
   * inputs of the outage-fallback dominance filter (volumes, gateway card, token ratio; absent → nothing is removed).
   */
  readonly config: () => { readonly params: ServingParams; readonly pool: readonly ServingCandidate[]; readonly onlineHealth?: boolean; readonly refusalFallback?: boolean; readonly servedNames?: ServedNames; readonly dominanceCost?: DominanceCost } | undefined;
  readonly currentAction: (ctx: ExtensionContext) => ExactAction | undefined;
  /**
   * The action Phi really called (shadow mode: differs from the router's currentAction after a would-be switch); feeds ONLY
   * health, breakers, online estimates and per-model deadlines. Decisions and the transactional apply keep currentAction.
   * Default currentAction.
   */
  readonly observedAction?: (ctx: ExtensionContext) => ExactAction | undefined;
  /** When the hook that is being handled fired (shadow mode: handlers run later); null/absent → now. Times TTFT / total. */
  readonly eventTime?: () => number | null;
  /** The router's transactional application (createTransactionalApplication under the router's mutation cause). */
  readonly apply: (ctx: ExtensionContext, target: ExactAction, issuing: ExactAction, cause: string) => Promise<ServingApplyResult>;
  /** LadderState.latchedAction of the request (null before any ladder switch). */
  readonly latched: () => ExactAction | null;
  /** Session event row (extension `record`). */
  readonly record: (type: string, data: Record<string, unknown>) => void;
  /**
   * Decision-log row (validated by the caller's writer). `readback` = applied action read back after the decision. No served
   * identity is passed: a message_end / deadline row carries the failed call in `body.failedAttempt`, and no call has served
   * on the read-back action at any serving hook yet. `shadowMeta` = shadow-mode labels (dropped outside shadow).
   */
  readonly logRow: (body: ServingRecordBody, proposed: ExactAction | null, readback: ExactAction | undefined, shadowMeta?: ServingShadowMeta) => Promise<void>;
  readonly now?: () => number;
  /** Wait before a same-model retry; resolves early when `signal` aborts. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Online-health snapshot path (default serving-online-store.ts defaultServingHealthPath()); null = never read or write. */
  readonly healthPath?: string | null;
  /** Current serving-intent key: a change at before_agent_start retargets/reset serving's intended action. */
  readonly taskKey?: () => string | null;
  /** Refusal scope key: changes only on a real new task/re-pick; absent defaults to taskKey for existing hosts. */
  readonly refusalTaskKey?: () => string | null;
  /**
   * At a task-key change, the router's start for the new task: `in_force` (applied or already current) → serving's
   * intended action restarts at the applied action (startServingTask); `refused` (transient: blocked boundary, unknown
   * current action) → a stand-in stands in for the resolved start (retargetStandIn); `rejected` (lasting: the target is
   * absent from the live registry or the setter refused it) → the stand-in is dropped, the applied action is intended (a
   * return to that start would be rejected at every boundary); `held` (a user pin) or absent → a stand-in keeps returning
   * to the action it stands in for.
   */
  readonly taskStart?: () => ServingTaskStart | null;
  /**
   * Target window check of every fallback / return target (params.v6.switches.targetContextCheck; target-window.ts), built
   * per decision from the live context; undefined (absent or switch off) = no check, decisions unchanged.
   */
  readonly windowGate?: (ctx: ExtensionContext) => TargetWindowGate | undefined;
  /**
   * Real-Phi shadow mode (shadow-facade.ts): ctx.abort and sendMessage are suppressed, so an aborted run signal is the user's
   * and no re-issue is ever sent. Absent = not shadow.
   */
  readonly isShadow?: () => boolean;
}

export interface ServingHandle {
  /** The action router modules (ladder, error signals, prefinish) reason about: the intended action while a stand-in is applied. */
  logical(current: ExactAction): ExactAction;
  logical(current: ExactAction | undefined): ExactAction | undefined;
  snapshot(): ServingState;
  /** Online health estimates (initial state when the switch is off). */
  online(): OnlineHealth;
  /**
   * The last finished assistant message was a provider refusal (switch servingRefusalFallback; strict detection,
   * serving-errors.ts detectProviderRefusal). Read at agent_settled by the outcome-proxy wiring; false with the switch off.
   */
  lastAssistantRefusal(): boolean;
}

interface AssistantLike {
  readonly role?: unknown;
  readonly stopReason?: unknown;
  readonly errorMessage?: unknown;
  readonly content?: unknown;
  readonly usage?: unknown;
  readonly responseModel?: unknown;
  readonly providerErrorMessage?: unknown;
  readonly refusal?: unknown;
}

/**
 * Error text of a refusal the router handled. Static, and matches none of Phi exo.65's refusal / retryable / outage /
 * quota patterns (tested), so Phi's post-run neither retries nor walks its own fallback chains on it; the queued steer
 * note continues the run on the new action.
 */
export const REFUSAL_HANDLED_TEXT = "router serving: the provider declined this request (content policy); the router moved the session to another model family (fallback_refusal) and continues there";

/** The failed / refused call of a message_end row: its issuing action and the provider-reported model, if any. */
export function failedAttemptOf(issuing: ExactAction, msg: { readonly responseModel?: unknown }): ServingFailedAttempt {
  return {
    action: issuing,
    servedBy: typeof msg.responseModel === "string" && msg.responseModel !== ""
      ? known(msg.responseModel, "assistant message responseModel (provider-reported)") : unknown("no responseModel on the failed message"),
  };
}

const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted === true) { resolve(); return; }
  const done = () => { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); };
  const t = setTimeout(done, ms);
  (t as { unref?: () => void }).unref?.();
  signal?.addEventListener("abort", done, { once: true });
});

export function installServing(pi: ExtensionAPI, deps: ServingDeps): ServingHandle {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  let state = initialServingState();
  let deadline: { timer: ReturnType<typeof setTimeout> | undefined; fired: boolean; action: ExactAction | undefined; observed?: ExactAction | undefined; ms: number | null } = { timer: undefined, fired: false, action: undefined, ms: null };
  const eventNow = (): number => deps.eventTime?.() ?? now();
  let online: OnlineHealth = initialOnlineHealth();
  let onlineLoaded = false;
  let call: { startMs: number; firstProgressMs: number | undefined } | undefined;
  let lastRefusal = false;
  /** Half-open probe the current call marked (startServingCall); settled at message_end, released when it has no outcome. */
  let probing: { readonly action: ExactAction; readonly mark: ProbeMark } | null = null;
  const settleProbe = (outcome: ServingOutcome | null) => {
    if (probing === null) return;
    if (outcome === null || outcome.kind === "not_serving") state = releaseProbe(state, probing.action, probing.mark);
    probing = null;
  };
  /** A queued re-issue note whose call has not started yet (cleared at before_provider_request; reported at agent_settled). */
  let pendingReissue: { readonly reason: string; readonly noteDigest: Digest } | null = null;
  let taskKey: string | null | undefined;
  let refusalTaskKey: string | null | undefined;
  /** Boundary refusal rows that did not switch (refusal_exhausted / a rejected fallback_refusal) are logged once per key. */
  let lastBoundaryRefusalKey: string | null = null;
  /** A return held by the target window check is recorded once per (intended, verdict). */
  let lastReturnWindowKey: string | null = null;
  /** Rejected fallback_return attempts (from > to) already logged in this task: retried, logged once until applied. */
  const rejectedReturns = new Set<string>();
  const clearTaskRefusals = (reason: string) => {
    const next = clearRefusals(state);
    if (next === state) return;
    deps.record("router_v5_serving_refusals_cleared", { reason, refusedFamilies: [...(state.refusedFamilies ?? [])], refusedModels: [...(state.refusedModels ?? [])] });
    state = next;
    lastBoundaryRefusalKey = null;
  };
  const healthPath = deps.healthPath === undefined ? defaultServingHealthPath() : deps.healthPath;

  /** params.serving.online when the switch is on (loads the snapshot once). */
  const onlineParams = (cfg: ReturnType<ServingDeps["config"]>): ServingOnlineParams | undefined => {
    const p = cfg?.onlineHealth === true ? cfg.params.online : undefined;
    if (p !== undefined && !onlineLoaded) {
      onlineLoaded = true;
      if (p.persist && healthPath !== null) {
        const r = loadServingHealth(healthPath);
        if (r.kind === "loaded") online = r.health;
        deps.record("router_v5_serving_health_loaded", { kind: r.kind, ...(r.kind === "invalid" ? { reason: r.reason } : {}) });
      }
    }
    return p;
  };
  const persist = (p: ServingOnlineParams) => {
    if (!p.persist || healthPath === null) return;
    try { saveServingHealth(healthPath, online, now()); } catch (error) {
      deps.record("router_v5_serving_health_save_failed", { reason: error instanceof Error ? error.message : String(error) });
    }
  };
  /** Scorer for one decision + the row snapshot it produces; advances the Thompson stream when a draw was used. */
  const scorerFor = (p: ServingOnlineParams | undefined, from: ExactAction) => {
    if (p === undefined) return { scorer: undefined as BandScorer | undefined, row: () => ({}) as Record<string, ServingJsonValue> };
    const draw = online.draws;
    const b = bandScorer(online, now(), p);
    const fromEst = estimateOnline(online, from, now(), p);
    return {
      scorer: b.scorer as BandScorer | undefined,
      row: (): Record<string, ServingJsonValue> => {
        online = b.next();
        return { online: onlineRowSnapshot(p, b.scored, { from: fromEst, deadlineMs: onlineDeadlineMs(online, from, now(), p), ...(p.order === "thompson" ? { draw } : {}) }) };
      },
    };
  };
  const deadlineFor = (cfg: NonNullable<ReturnType<ServingDeps["config"]>>, action: ExactAction | undefined): number | null => {
    const p = onlineParams(cfg);
    const learned = p === undefined || action === undefined ? null : onlineDeadlineMs(online, action, now(), p);
    return learned ?? cfg.params.callDeadlineMs;
  };

  const clearDeadline = () => {
    if (deadline.timer !== undefined) clearTimeout(deadline.timer);
    deadline.timer = undefined;
  };
  const armDeadline = (ctx: ExtensionContext, ms: number) => {
    clearDeadline();
    deadline.timer = setTimeout(() => {
      deadline.timer = undefined;
      deadline.fired = true;
      deps.record("router_v5_serving_deadline", { action: deadline.action ?? "unknown", callDeadlineMs: ms });
      try { ctx.abort(); } catch { /* no active run */ }
    }, ms);
    (deadline.timer as { unref?: () => void }).unref?.();
  };

  const body = (hook: ServingHook, d: ServingDecision, noteDigest: Digest | null, appliedOk: boolean, extraHealth: Record<string, ServingJsonValue> = {}, failedAttempt?: ServingFailedAttempt): ServingRecordBody => {
    const failure = "failure" in d && d.failure !== null ? { kind: d.failure.failure, scope: d.failure.scope, detail: d.failure.detail } : null;
    const intended = d.reason === "fallback_outage" || d.reason === "all_unhealthy" || d.reason === "fallback_refusal" || d.reason === "refusal_exhausted" ? d.intended
      : d.reason === "fallback_return" ? d.to : logicalAction(state, d.from);
    return {
      kind: "serving", hook, reason: d.reason, failure, intended, from: d.from,
      to: d.reason === "all_unhealthy" || d.reason === "refusal_exhausted" ? null : d.to,
      crossFamily: d.reason === "fallback_outage" ? d.crossFamily : d.reason === "fallback_refusal",
      attempt: d.reason === "retry_same" ? d.attempt : null,
      backoffMs: d.reason === "retry_same" ? d.backoffMs : null,
      health: { ...d.health, applied: appliedOk, ...(d.reason === "fallback_return" ? { probe: d.probe } : {}), ...extraHealth },
      noteDigest,
      ...(failedAttempt === undefined ? {} : { failedAttempt }),
    };
  };

  /** Apply a switching decision; commit the state only when applied. */
  /** `issuing` = the action the apply transaction checks against (the router's own; d.from unless shadow mode diverged). */
  const applySwitch = async (ctx: ExtensionContext, hook: ServingHook, d: Extract<ServingDecision, { reason: "fallback_outage" | "fallback_return" | "fallback_refusal" }>, issuing: ExactAction = d.from): Promise<ServingApplyResult> => {
    let result: ServingApplyResult;
    try {
      result = await deps.apply(ctx, d.to, issuing, `router-v5-serving:${d.reason}`);
    } catch (error) {
      result = { kind: "rejected", reason: `serving apply threw: ${error instanceof Error ? error.message : String(error)}` };
    }
    const cfg = deps.config()!;
    state = commitDecision(state, d, result.kind === "applied", now(), cfg.params);
    return result;
  };

  const queueNote = (d: Extract<ServingDecision, { reason: "retry_same" | "fallback_outage" | "fallback_refusal" }>): Digest | null => {
    const note = servingNote(d);
    try {
      // The paired Phi-core API adds this option; the installed package type in this worktree has not caught up yet.
      const sendServingNote = pi.sendMessage as unknown as (message: { customType: string; content: string; display: false }, options: { deliverAs: "steer"; discardOnHostAbort?: boolean }) => unknown;
      void Promise.resolve(sendServingNote({ customType: note.customType, content: note.content, display: false }, { deliverAs: "steer", discardOnHostAbort: true }))
        .catch(() => deps.record("router_v5_serving_note_send_failed", { digest: note.digest }));
    } catch {
      deps.record("router_v5_serving_note_send_failed", { digest: note.digest });
      return null;
    }
    if (deps.isShadow?.() !== true) pendingReissue = { reason: d.reason, noteDigest: note.digest };
    return note.digest;
  };

  const boundary = async (ctx: ExtensionContext, hook: ServingHook): Promise<void> => {
    const cfg = deps.config();
    const current = deps.currentAction(ctx);
    if (cfg === undefined || current === undefined) return;
    state = observeApplied(state, current, deps.latched());
    const sc = scorerFor(onlineParams(cfg), current);
    const gate = deps.windowGate?.(ctx);
    const d: ServingDecision | null = (cfg.refusalFallback === true ? decideRefusedAtBoundary(state, current, now(), cfg.pool, cfg.params, sc.scorer, gate) : null)
      ?? decideAtBoundary(state, current, now(), cfg.pool, cfg.params, sc.scorer, cfg.servedNames, gate, cfg.dominanceCost);
    if (d === null) {
      // Only when the window check is the cause: the same boundary without the gate would return. One row per (intended, verdict).
      if (gate !== undefined && state.intended !== null && decideAtBoundary(state, current, now(), cfg.pool, cfg.params, sc.scorer, cfg.servedNames)?.reason === "fallback_return") {
        const w = gate(state.intended);
        const key = `${formatAction(state.intended)}:${w.verdict}`;
        if (w.verdict !== "fits" && key !== lastReturnWindowKey) {
          lastReturnWindowKey = key;
          deps.record("router_v5_serving_return_held", { hook, from: current, to: state.intended, reason: w.verdict === "exceeds" ? "target_window_exceeded" : "target_window_unknown", targetWindow: { ...w } });
        }
      }
      return;
    }
    const extra = sc.row();
    const refusalKey = d.reason === "fallback_refusal" || d.reason === "refusal_exhausted"
      ? JSON.stringify([d.reason, formatAction(current), state.refusedFamilies ?? [], state.refusedModels ?? []]) : null;
    if (d.reason === "fallback_outage" || d.reason === "fallback_return" || d.reason === "fallback_refusal") {
      const r = await applySwitch(ctx, hook, d);
      const readback = deps.currentAction(ctx);
      if (d.reason === "fallback_return") {
        const returnKey = `${formatAction(d.from)}>${formatAction(d.to)}`;
        if (r.kind === "applied") rejectedReturns.clear();
        else if (rejectedReturns.has(returnKey)) return; // already logged in this task
        else rejectedReturns.add(returnKey);
      }
      if (d.reason === "fallback_refusal") {
        if (r.kind !== "applied" && refusalKey === lastBoundaryRefusalKey) return; // already logged for this state
        lastBoundaryRefusalKey = r.kind === "applied" ? null : refusalKey;
        try {
          if (ctx.hasUI) ctx.ui.notify(`router: ${formatAction(d.from)} declined this task's content earlier — ${r.kind === "applied" ? `using ${formatAction(d.to)} instead` : "could not switch"}`, "warning");
        } catch { /* no UI */ }
      }
      deps.record("router_v5_serving", { hook, reason: d.reason, from: d.from, to: d.to, applied: r, appliedReadback: readback ?? "unknown", served: "unknown" });
      await deps.logRow(body(hook, d, null, r.kind === "applied", extra), d.to, readback, { issuingVirtual: current });
      return;
    }
    // all_unhealthy / refusal_exhausted before the call: nothing to switch to; the call goes ahead (probe of last resort).
    if (refusalKey !== null) {
      if (refusalKey === lastBoundaryRefusalKey) return;
      lastBoundaryRefusalKey = refusalKey;
    }
    deps.record("router_v5_serving", { hook, reason: d.reason, from: d.from, message: d.reason === "all_unhealthy" || d.reason === "refusal_exhausted" ? d.message : "" });
    await deps.logRow(body(hook, d, null, false, extra), null, current, { issuingVirtual: current });
  };

  /**
   * A router task start (deps.taskKey changed): the router's action in force becomes serving's intended action. Consumed at
   * before_agent_start and, for a router switch applied at a step's turn_end (v7 user channel, §v7.4.1), at that turn_end
   * before the serving boundary — so the stand-in never returns to the previous intended action.
   */
  const consumeTaskStart = (ctx: ExtensionContext, hook: "before_agent_start" | "turn_end"): void => {
    const key = deps.taskKey?.() ?? null;
    const refusalKey = deps.refusalTaskKey === undefined ? key : deps.refusalTaskKey();
    if (refusalTaskKey !== undefined && refusalKey !== refusalTaskKey) clearTaskRefusals("new_task");
    if (taskKey !== undefined && key !== taskKey) {
      rejectedReturns.clear();
      const start = deps.taskStart?.() ?? null;
      if (start !== null && start.status !== "held") {
        const prev = state;
        state = start.status === "refused" ? retargetStandIn(state, start.action) : startServingTask(state, deps.currentAction(ctx));
        if (prev.substitute !== null) {
          deps.record("router_v5_serving_task_reset", { reason: "new_task", hook, start: start.status, intended: prev.intended, substitute: prev.substitute, nowIntended: state.intended, nowSubstitute: state.substitute });
        }
      }
    }
    taskKey = key;
    refusalTaskKey = refusalKey;
  };

  pi.on("before_agent_start", async (_event, ctx) => {
    if (deps.config() === undefined) return undefined;
    state = startServingRequest(state);
    consumeTaskStart(ctx, "before_agent_start");
    await boundary(ctx, "before_agent_start");
    return undefined;
  });

  pi.on("session_compact", () => {
    if (deps.config() === undefined) return;
    clearTaskRefusals("compaction");
  });

  pi.on("turn_end", async (event, ctx) => {
    const msg = (event as { message?: AssistantLike }).message;
    if (deps.config() === undefined) return;
    // Only a key that has been seen at a request start is compared (taskKey undefined before the first one).
    if (taskKey !== undefined) consumeTaskStart(ctx, "turn_end");
    if (msg?.stopReason === "error" || msg?.stopReason === "aborted") return;
    await boundary(ctx, "turn_end");
  });

  // A re-issue note is only a request to Phi: the row says it was queued; a run that settles without a further provider call
  // is recorded here, so no log implies a call that never happened.
  pi.on("agent_settled", () => {
    settleProbe(null); // a probe call that never reached message_end
    if (pendingReissue === null) return;
    deps.record("router_v5_serving_reissue_unsent", { ...pendingReissue, why: "the run settled with no further provider call" });
    pendingReissue = null;
  });

  pi.on("before_provider_request", (_event, ctx) => {
    pendingReissue = null;
    const cfg = deps.config();
    if (cfg === undefined) return undefined;
    call = { startMs: eventNow(), firstProgressMs: undefined };
    const action = deps.currentAction(ctx);
    const observed = (deps.observedAction ?? deps.currentAction)(ctx);
    const ms = deadlineFor(cfg, observed);
    deadline = { timer: undefined, fired: false, action, observed, ms };
    // Health belongs to the model Phi really calls: its cooled-down breakers become this call's half-open probe.
    settleProbe(null);
    const probed = observed ?? action;
    if (probed !== undefined) {
      const started = startServingCall(state, probed, now(), cfg.params);
      state = started.state;
      probing = started.probe === null ? null : { action: probed, mark: started.probe };
    }
    if (ms !== null) armDeadline(ctx, ms);
    return undefined;
  });

  pi.on("message_update", (_event, ctx) => {
    const cfg = deps.config();
    if (cfg === undefined) return;
    if (call !== undefined && call.firstProgressMs === undefined) call.firstProgressMs = eventNow();
    if (deadline.ms === null || deadline.timer === undefined) return;
    armDeadline(ctx, deadline.ms); // stall deadline: stream progress resets it
  });

  /** A provider refusal with the switch on (health untouched: recordOutcome / observeOnline ignore not-serving outcomes). */
  const onRefusal = async (ctx: ExtensionContext, original: Record<string, unknown>, msg: AssistantLike, issuing: ExactAction, outcome: ServingRefusal, refusal: ProviderRefusal, op: ServingOnlineParams | undefined, applyIssuing: ExactAction = issuing) => {
    const cfg = deps.config()!;
    const sc = scorerFor(op, issuing);
    const d0 = decideOnRefusal(state, issuing, outcome, now(), cfg.pool, cfg.params, sc.scorer, refusal.scope, deps.windowGate?.(ctx));
    // Shadow divergence: the refused model is not the router's; the router's own intended action stays the return target.
    const differs = issuing.providerId !== applyIssuing.providerId || issuing.modelId !== applyIssuing.modelId;
    const d = differs ? { ...d0, intended: logicalAction(state, applyIssuing) } : d0;
    const sameFamily = familyOf(cfg.pool, issuing) !== null && familyOf(cfg.pool, issuing) === familyOf(cfg.pool, applyIssuing);
    const meta: ServingShadowMeta = { issuingVirtual: applyIssuing,
      ...(differs ? { basis: "observed_model" as const, counterfactual: refusal.scope !== "model" && sameFamily ? "comparable" as const : "not_comparable" as const } : {}) };
    const extra = sc.row();
    const failed = failedAttemptOf(issuing, msg);
    const servedFailedCall = failed.servedBy.state === "known" ? failed.servedBy.value : "unknown";
    const errorText = typeof msg.errorMessage === "string" ? msg.errorMessage : "";
    if (d.reason === "refusal_exhausted") {
      state = commitDecision(state, d, true, now(), cfg.params);
      deps.record("router_v5_serving", { hook: "message_end", reason: d.reason, why: d.why, from: d.from, refusedFamily: d.refusedFamily, form: refusal.form, scope: refusal.scope, detail: outcome.detail, message: d.message });
      try { if (ctx.hasUI) ctx.ui.notify(d.message, "error"); } catch { /* no UI */ }
      await deps.logRow(body("message_end", d, null, false, extra, failed), null, deps.currentAction(ctx), meta);
      // Fails closed: no switch; the router's reason first, the provider text kept (Phi's own refusalFallback may still act).
      return { message: { ...original, stopReason: "error", errorMessage: `${d.message}\n${shortDetail(errorText, 500)}` } as never };
    }
    if (d.reason !== "fallback_refusal") return undefined;
    if (sameAction(d.to, applyIssuing)) {
      // The would-be target already is the router's action: nothing to apply, no switch.
      state = commitDecision(state, d, false, now(), cfg.params);
      deps.record("router_v5_serving", { hook: "message_end", reason: d.reason, from: d.from, to: d.to, intended: d.intended, applied: { kind: "unchanged", reason: "target equals the router's action" } });
      await deps.logRow(body("message_end", d, null, false, extra, failed), d.to, deps.currentAction(ctx), { ...meta, unchanged: true });
      return undefined;
    }
    const applied = await applySwitch(ctx, "message_end", d, applyIssuing);
    const noteDigest = applied.kind === "applied" ? queueNote(d) : null;
    try {
      if (ctx.hasUI) ctx.ui.notify(`router: model ${formatAction(issuing)} was declined by the provider (refusal) — ${applied.kind === "applied" ? `switching to ${formatAction(d.to)} for the rest of this task…` : "could not switch"}`, "warning");
    } catch { /* no UI */ }
    const readback = deps.currentAction(ctx);
    deps.record("router_v5_serving", {
      hook: "message_end", reason: d.reason, from: d.from, to: d.to, intended: d.intended, refusedFamily: d.refusedFamily, form: refusal.form, scope: d.scope, excludedFamilies: [...d.excludedFamilies], excludedModels: [...d.excludedModels], detail: outcome.detail,
      applied, appliedReadback: readback ?? "unknown", servedFailedCall, noteDigest,
    });
    await deps.logRow(body("message_end", d, noteDigest, applied.kind === "applied", extra, failed), d.to, readback, meta);
    if (applied.kind !== "applied") return undefined;
    const { refusal: refusalField, providerErrorMessage, ...rest } = original;
    return {
      message: {
        ...rest, stopReason: "error", errorMessage: REFUSAL_HANDLED_TEXT,
        routerServing: { reason: d.reason, form: refusal.form, scope: d.scope, from: formatAction(d.from), to: formatAction(d.to), originalErrorMessage: errorText, originalProviderErrorMessage: providerErrorMessage ?? null, ...(refusalField === undefined ? {} : { refusal: refusalField }) },
      } as never,
    };
  };

  pi.on("message_end", async (event, ctx) => {
    const msg = event.message as unknown as AssistantLike;
    if (msg?.role !== "assistant") return undefined;
    clearDeadline();
    lastRefusal = false;
    const cfg = deps.config();
    if (cfg === undefined) return undefined;
    // Issuing = the router's action (decisions, the transactional apply); observed = what Phi really called (health only).
    const issuing = deadline.action ?? deps.currentAction(ctx);
    const observed = deadline.observed ?? (deps.observedAction ?? deps.currentAction)(ctx) ?? issuing;
    const deadlineFired = deadline.fired;
    const deadlineMs = deadline.ms ?? cfg.params.callDeadlineMs;
    deadline = { timer: undefined, fired: false, action: undefined, ms: null };
    const timing = call === undefined ? {} : { ttftMs: call.firstProgressMs === undefined ? undefined : call.firstProgressMs - call.startMs, totalMs: eventNow() - call.startMs };
    call = undefined;
    if (issuing === undefined) return undefined;
    state = observeApplied(state, issuing, deps.latched());
    // Switch servingRefusalFallback: strict refusal detection (anchored forms or Phi's `refusal` field, never a transport /
    // 5xx / timeout text); the off path keeps classifyAssistantOutcome unchanged.
    const aware = cfg.refusalFallback === true && !(deadlineFired && msg.stopReason === "aborted") ? classifyAssistantOutcomeRefusalAware(msg) : null;
    lastRefusal = aware?.refusal != null;
    const outcome: ServingOutcome = deadlineFired && msg.stopReason === "aborted"
      ? { kind: "failure", failure: "deadline", scope: "model", detail: `no stream progress within ${deadlineMs} ms` }
      : aware !== null ? aware.outcome : classifyAssistantOutcome(msg);
    const op = onlineParams(cfg);
    let forceOpen = false;
    if (op !== undefined && observed !== undefined) {
      online = observeOnline(online, observed, outcome, timing, now(), op);
      forceOpen = shouldOpenOnFailRate(online, observed, outcome, now(), op);
      if (outcome.kind !== "not_serving") persist(op);
    }
    // The failure (health, the fallback decision) belongs to the model Phi really called; the switch is applied against the
    // router's own action (shadow mode: the virtual one), so the transaction never sees two views of the model.
    const failedOn = observed ?? issuing;
    settleProbe(outcome);
    state = recordOutcome(state, failedOn, outcome, now(), cfg.params, { forceOpen });
    if (aware?.refusal != null && outcome.kind === "not_serving") {
      return onRefusal(ctx, event.message as unknown as Record<string, unknown>, msg, failedOn, outcome, aware.refusal, op, issuing);
    }
    if (outcome.kind !== "failure") {
      if (outcome.kind === "not_serving" && msg.stopReason === "error") deps.record("router_v5_serving_ignored", { reason: outcome.reason, detail: outcome.detail });
      return undefined;
    }
    const sc = scorerFor(op, failedOn);
    const d0 = decideOnFailure(state, failedOn, outcome, now(), cfg.pool, cfg.params, sc.scorer, cfg.servedNames, deps.windowGate?.(ctx), cfg.dominanceCost);
    // Shadow divergence (Phi called another model than the router's): the decision is about the failed model, but its
    // return target (intended) is the router's own pre-fallback action, never the user's model; the row says how
    // comparable the failure is for the router's model.
    const differs = failedOn.providerId !== issuing.providerId || failedOn.modelId !== issuing.modelId;
    const d = differs && (d0.reason === "fallback_outage" || d0.reason === "all_unhealthy") ? { ...d0, intended: logicalAction(state, issuing) } : d0;
    const meta: ServingShadowMeta = { issuingVirtual: issuing,
      ...(differs ? { basis: "observed_model" as const, counterfactual: outcome.scope === "gateway" && failedOn.providerId === issuing.providerId ? "comparable" as const : "not_comparable" as const } : {}) };
    const extra: Record<string, ServingJsonValue> = { ...sc.row(), ...(forceOpen ? { breakerOpenedBy: "online_fail_rate" } : {}) };
    // The failed call ran on the model Phi really called (shadow: the observed action, not the router's virtual one).
    const failed = failedAttemptOf(failedOn, msg);
    // Rewrite empty / deadline-aborted messages as errors: errored assistant messages are dropped from the next request's
    // context by Phi, and the aborted stop reason would otherwise end the run without a re-issue.
    const errorText = outcome.failure === "deadline" ? `router serving deadline: ${outcome.detail} (timed out)`
      : outcome.failure === "empty_response" ? "router serving: empty response from the provider" : typeof msg.errorMessage === "string" ? msg.errorMessage : "";
    const rewrite = (text: string) => ({ message: { ...(event.message as object), stopReason: "error", errorMessage: text } as typeof event.message });
    if (d.reason === "all_unhealthy") {
      state = commitDecision(state, d, true, now(), cfg.params);
      deps.record("router_v5_serving", { hook: "message_end", reason: d.reason, why: d.why, from: d.from, failure: outcome.failure, scope: outcome.scope, gatewayDown: d.gatewayDown, message: d.message });
      try { if (ctx.hasUI) ctx.ui.notify(d.message, "error"); } catch { /* no UI */ }
      await deps.logRow(body(deadlineFired ? "deadline" : "message_end", d, null, false, extra, failed), null, deps.currentAction(ctx), meta);
      return rewrite(`${d.message}\n${shortDetail(errorText, 500)}`);
    }
    // Visible notice (real-session stall 2026-10-09: a silent hang looked like a dead session), shown before any wait.
    const what = deadlineFired ? `stalled (no output for ${Math.round((deadlineMs ?? 0) / 1000)} s)` : `failed (${outcome.failure})`;
    const notify = (next: string) => { try { if (ctx.hasUI) ctx.ui.notify(`router: model ${formatAction(failedOn)} ${what} — ${next}`, "warning"); } catch { /* no UI */ } };
    let applied: ServingApplyResult = { kind: "applied" };
    let waitAborted = false;
    let unchanged = false;
    /** Set when the note was queued before the wait (deadline path). */
    let earlyNote: { readonly digest: Digest | null } | undefined;
    if (d.reason === "fallback_outage" && sameAction(d.to, issuing)) {
      // The would-be stand-in already is the router's action: nothing to apply, no switch, no re-issue note.
      unchanged = true;
      applied = { kind: "rejected", reason: "unchanged: target equals the router's action" };
    } else if (d.reason === "retry_same") {
      state = commitDecision(state, d, true, now(), cfg.params);
      notify(d.backoffMs >= 1000 ? `retrying in ${Math.round(d.backoffMs / 1000)} s…` : "retrying…");
      // The wait ends early on the run's abort signal (Esc); an aborted wait queues no re-issue note.
      const runSignal = (ctx as { signal?: AbortSignal }).signal;
      if (deadlineFired && runSignal?.aborted === true && deps.isShadow?.() !== true) {
        // After a deadline the run signal was already aborted by the deadline's own ctx.abort() (Phi exo.65: ctx.signal =
        // agent.signal), so it says nothing about Esc (isort-2491 p1-nudge-paired-v1: the retry was never sent). The note is
        // queued before the wait (message_end is awaited, so the wait still delays the re-issue). A later host abort cannot
        // be inferred from that already-aborted signal, so the note uses discardOnHostAbort: true; Phi drops it on TUI/RPC
        // abort and agent_settled records the re-issue as unsent. (Shadow: ctx.abort is suppressed, so an aborted signal is
        // the user's and takes the Esc path below.)
        earlyNote = { digest: queueNote(d) };
        if (d.backoffMs > 0) await sleep(d.backoffMs);
      } else {
        if (d.backoffMs > 0) await sleep(d.backoffMs, runSignal);
        waitAborted = runSignal?.aborted === true;
      }
    } else {
      applied = await applySwitch(ctx, "message_end", d as Extract<ServingDecision, { reason: "fallback_outage" }>, issuing);
      notify(applied.kind !== "applied" ? "could not switch; Phi may retry" : `switching to ${formatAction((d as { to: ExactAction }).to)}…`);
    }
    const noteDigest = earlyNote !== undefined ? earlyNote.digest : applied.kind === "applied" && !waitAborted && !unchanged ? queueNote(d as Extract<ServingDecision, { reason: "retry_same" | "fallback_outage" }>) : null;
    // A retry_same row never claims a re-issue that was not queued: it says why (absent when the note was queued).
    const notSent: Record<string, ServingJsonValue> = d.reason === "retry_same" && noteDigest === null
      ? { reissue: { sent: false, reason: waitAborted ? "wait_aborted" : "note_send_failed" } } : {};
    const readback = deps.currentAction(ctx);
    deps.record("router_v5_serving", {
      hook: deadlineFired ? "deadline" : "message_end", reason: d.reason, from: d.from, to: d.reason === "retry_same" || d.reason === "fallback_outage" ? d.to : null,
      failure: outcome.failure, scope: outcome.scope, detail: outcome.detail, applied: unchanged ? { kind: "unchanged", reason: "target equals the router's action" } : applied, appliedReadback: readback ?? "unknown", servedFailedCall: failed.servedBy.state === "known" ? failed.servedBy.value : "unknown", noteDigest,
      ...(d.reason === "retry_same" ? { attempt: d.attempt, backoffMs: d.backoffMs, ...(waitAborted ? { waitAborted: true } : {}), ...notSent } : {}),
      ...(d.reason === "fallback_outage" ? { intended: d.intended, crossFamily: d.crossFamily } : {}),
    });
    await deps.logRow(body(deadlineFired ? "deadline" : "message_end", d, noteDigest, applied.kind === "applied", { ...extra, ...notSent }, failed),
      d.reason === "retry_same" || d.reason === "fallback_outage" ? d.to : null, readback, unchanged ? { ...meta, unchanged: true } : meta);
    if (msg.stopReason !== "error") return rewrite(errorText);
    return undefined;
  });

  return {
    logical: ((current: ExactAction | undefined) => logicalAction(state, current)) as ServingHandle["logical"],
    snapshot: () => state,
    online: () => online,
    lastAssistantRefusal: () => lastRefusal,
  };
}

export { formatAction };
