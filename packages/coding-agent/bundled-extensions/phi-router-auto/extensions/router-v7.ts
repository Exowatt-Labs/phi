/**
 * Router v7, standalone (docs/spec/router-v7.md): the one router Phi's built-in `/auto` ships (extensions/router-auto.ts
 * imports it). It hosts router v7 alone: the turn engine, user channel, sub-agent routing, live A/B and telemetry
 * (src/router-v7/hooks.ts), the coding gate at tool_call (src/router-v7/coding-gate-hook.ts) and serving fallback
 * (src/router-v7/serving-install.ts), on the continuity boundary that keeps a switch off a turn with tool calls in flight.
 *
 * It runs only a params.v7 arm in applied mode. It fails closed (gate_disabled, plain Phi) on any other params: no
 * params.v7, shadow mode, a τ² continuity section, params.writeJudge / params.syLatch, or params.v7.switches.codingGateJev
 * true. There is no rollback to an older router: `/auto off` is the way back to plain Phi.
 *
 * The research gate, extensions/experimental-continuation-gate.ts, hosts the same modules next to router v4.1/v5/v6 and the
 * τ² continuity controls for evaluation. For a v7 arm both hosts write the same session records and decision-log rows;
 * test/continuity/router-v7-entry-parity.test.ts checks that, and the v7 session tests run on both hosts
 * (test/fixtures/router-v7/v7-session.ts, ROUTER_V7_TEST_ENTRY).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { EffortLevel, ExactAction } from "../src/contracts/core.ts";
import { unknown as unknownEvidence } from "../src/contracts/core.ts";
import { ContinuityGateBoundary, createTransactionalApplication, type ApplyExactAction } from "../src/continuity/experimental-boundary.ts";
import { BOUNDARY_GATE_POLICY_ID } from "../src/continuity/boundary-gate-policy.ts";
import type { BoundaryCostSource } from "../src/continuity/boundary-gate.ts";
import { unknownCostSource } from "../src/continuity/gate-costs.ts";
import { PREFIX_WARM_REVISION, PriorServingRecorder, createPrefixWarmCostSource } from "../src/continuity/gate-costs-prefix-warm.ts";
import { checkContinuityParamsSelectable, parseContinuityGateParams, routerV41Section, type LoadedContinuityGateParams, type RouterV41Section } from "../src/continuity/gate-params.ts";
import { LiveSignalRecorder } from "../src/continuity/live-signals.ts";
import { sameAction } from "../src/continuity/switch-policy.ts";
import type { PhiModelLike } from "../src/contracts/catalogue.ts";
import { CONTROL_MUTATION_CAUSE_SCHEMA, runAsControlMutation } from "../src/engine/control-mutation-cause.ts";
import { formatActionSpec } from "../src/catalogue/selectable.ts";
import { hideJevKeyFromEnvironment } from "../src/layers/jev/api-key.ts";
import { hideOpenAIKeyFromEnvironment } from "../src/layers/openai/api-key.ts";
import { swebenchCellFromEnv } from "../src/layers/jev/client.ts";
import { createDecisionLogWriter, type DecisionLogWriter } from "../src/router-v41/decision-log.ts";
import { CODING_TOOL_SEMANTICS_PIN_ID, toolSemanticsPinFor } from "../src/router-v41/default-table.ts";
import { sameServed } from "../src/router-v41/effort-collapse.ts";
import { DEFAULT_ERROR_SIGNAL_PARAMS } from "../src/router-v41/error-signals.ts";
import { registerFeedbackCommand } from "../src/router-v41/feedback-command.ts";
import type { V41LogContext } from "../src/router-v41/live.ts";
import type { DecisionLogRecord, DegradedCheck } from "../src/router-v41/types.ts";
import { parseV7Params } from "../src/router-v41/v7.ts";
import { V7_ROLLBACK_ENV } from "../src/router-v41/v7-types.ts";
import { phirTelemetryForProcess } from "../src/telemetry/telemetry.ts";
import { timedV6Git } from "../src/router-v7/checkout-facts.ts";
import { createV7CodingGate, type V7GateProcessState } from "../src/router-v7/coding-gate-hook.ts";
import {
  DEGRADED_EFFECT, ENTRY_TYPE, GATE_FLAG, PARAMS_FLAG, ROUTER_V7_COMMAND_DESCRIPTION, ROUTER_V7_CONTROLS_INACTIVE, ROUTER_V41_DECISIONS_FLAG,
  branchOf, defaultLoadRateCard, defaultLoadRefusals, defaultReadParams, phiSessionIdOf, untrackedFiles, usageTotal, v6PreviousExchange,
} from "../src/router-v7/host-shared.ts";
import { installRouterV7Hooks } from "../src/router-v7/hooks.ts";
import { currentAction } from "../src/router-v7/phi-action.ts";
import { installRouterServing } from "../src/router-v7/serving-install.ts";
import type { RouterV7HostOptions, RouterV7HostRuntime, RouterV7ProcessState, RouterV7Runtime } from "../src/router-v7/state-types.ts";

export { GATE_FLAG, PARAMS_FLAG, ROUTER_V41_DECISIONS_FLAG } from "../src/router-v7/host-shared.ts";

/** Process-wide router state key (an extension instance is re-created at /new, /resume and /reload). */
export const ROUTER_V7_PROCESS_KEY = Symbol.for("phi-router.router-v7.process-v1");

/** The router runtime of a v7 arm, resolved once per process at the first session_start. */
export interface RouterV7Router extends RouterV7HostRuntime {
  readonly typeLabel: string;
  readonly typeLabelSource: string;
  readonly v7: RouterV7Runtime;
}

/** Everything a session needs, resolved once at session_start. */
export interface RouterV7EntryRuntime {
  readonly loaded: LoadedContinuityGateParams;
  readonly costs: BoundaryCostSource;
  readonly costSourceNote: string;
  readonly recorder: LiveSignalRecorder;
  readonly priorServing: PriorServingRecorder;
  readonly routerV41: RouterV7Router;
}

export interface RouterV7EntryProcessState extends RouterV7ProcessState {
  runtime?: RouterV7EntryRuntime;
  writeGate?: V7GateProcessState;
}

export interface RouterV7EntryOptions extends RouterV7HostOptions {
  readonly processState?: RouterV7EntryProcessState;
  /** Injected boundary cost source (tests); default: the params' rate card. */
  readonly costs?: BoundaryCostSource;
  /** SWE cell environment (the coding gate's checkout root); default process.env. */
  readonly sweEnv?: NodeJS.ProcessEnv;
  /** Called at each session start: true once the router runs, false when it disabled itself (plain Phi). */
  readonly onRouterReady?: (running: boolean) => void;
}

export function createRouterV7ProcessState(): RouterV7EntryProcessState {
  return {};
}

function processRouterState(): RouterV7EntryProcessState {
  const g = globalThis as Record<symbol, unknown>;
  return (g[ROUTER_V7_PROCESS_KEY] ??= createRouterV7ProcessState()) as RouterV7EntryProcessState;
}

/** Params a v7 arm in this entry cannot run (fail closed before anything is installed). */
function refuseNonV7(raw: unknown, loaded: LoadedContinuityGateParams): RouterV41Section {
  const v41 = routerV41Section(loaded.params);
  if (v41?.params.params.v7 === undefined) throw new Error("the router v7 entry runs a params.v7 arm only (no params.routerV41.v7 in these params)");
  const routerParams = v41.params.params;
  if (routerParams.v6 !== undefined) throw new Error("the router v7 entry runs no params.v6 (research gate only)");
  const researchSwitches = ["jevGate", "jevRecognition", "jevStartTier", "jevTrajectory", "jevPrefinish", "jevObligationLedger", "jevDeescalate", "jevStepFacts", "returnAfterEscalation"];
  for (const key of researchSwitches) {
    if ((routerParams.switches as Record<string, unknown>)[key] === true) throw new Error(`the router v7 entry runs no routerV41.switches.${key} (research gate only)`);
  }
  const routerParamsRecord = routerParams as unknown as Record<string, unknown>;
  for (const key of ["deescalation", "stepFacts", "exploration"]) {
    if (routerParamsRecord[key] !== undefined) throw new Error(`the router v7 entry runs no routerV41.${key} section (research gate only)`);
  }
  const p = loaded.params;
  const sections = { randomMix: p.randomMix, switchDown: p.switchDown, ledgerSteer: p.ledgerSteer, variantSteer: p.variantSteer, writeGate: p.writeGate, argGrounding: p.argGrounding,
    writeJudge: (raw as { writeJudge?: unknown } | null)?.writeJudge, syLatch: (raw as { syLatch?: unknown } | null)?.syLatch };
  for (const [name, section] of Object.entries(sections)) if (section !== undefined) throw new Error(`the router v7 entry runs no params.${name} (research gate only)`);
  return v41;
}

/**
 * Install router v7. No gate flag means fully disabled: no observation, no proposal, no application, and no entries. With
 * the flag set but params missing, invalid or not a v7 arm, the router records why and stays disabled (plain Phi).
 */
export function installRouterV7(pi: ExtensionAPI, options: RouterV7EntryOptions = {}): void {
  const processState = options.processState ?? processRouterState();
  const setterCause = new AsyncLocalStorage<symbol>();
  const mutationToken = Symbol("router-v7-mutation");
  // Applied mode only: shadow params are refused at install, so every setter runs and every row is unstamped.
  const shadowSource = (): null => null;
  const shadow = { task: () => null, setStatus: (_text: string) => undefined };

  pi.registerFlag(GATE_FLAG, { description: "Enable router v7 (requires --router-continuity-params)", type: "boolean", default: false });
  pi.registerFlag(PARAMS_FLAG, { description: "Router v7 params JSON path (a params.v7 arm)", type: "string" });
  pi.registerFlag(ROUTER_V41_DECISIONS_FLAG, { description: "Router v7 decision-log JSONL path", type: "string" });

  const gateCause = (decisionId: string | null, target: ExactAction) => ({
    schema: CONTROL_MUTATION_CAUSE_SCHEMA, owner: "continuity_gate", policyId: BOUNDARY_GATE_POLICY_ID, decisionId, target,
  } as const);
  const boundary = (): ContinuityGateBoundary => processState.boundary ?? new ContinuityGateBoundary({ enabled: false });
  const runtime = (): RouterV7EntryRuntime | undefined => processState.runtime;
  const record = (event: string, data: Record<string, unknown> = {}): void => {
    pi.appendEntry(ENTRY_TYPE, { policyId: BOUNDARY_GATE_POLICY_ID, paramsDigest: runtime()?.loaded.digest ?? null, event, status: boundary().status, ...data });
  };
  const warnLine = (text: string): void => {
    try { process.stderr.write("[phi-router] WARNING " + text + "\n"); } catch { /* best effort */ }
  };
  const v6Notify = (ctx: ExtensionContext | undefined, text: string, kind: "info" | "warning" = "info"): void => {
    try { (ctx as { ui?: { notify?: (m: string, t?: string) => void } } | undefined)?.ui?.notify?.(text, kind); } catch { /* best effort */ }
  };
  const setStatusLine = (ctx: ExtensionContext | undefined, key: string, text: string): void => {
    try { (ctx as { ui?: { setStatus?: (k: string, t: string | undefined) => void } } | undefined)?.ui?.setStatus?.(key, text); } catch { /* UI is best effort */ }
  };
  const v41Now = (): Date => new Date((options.now ?? Date.now)());
  const v41RecordId = (): string => {
    const st = processState.routerV41!;
    st.records += 1;
    return `${runtime()!.routerV41.log.requestKey}:${st.records}`;
  };
  /**
   * A router input that failed but leaves the router running degraded: once per check, a session record, one stderr line
   * and a UI notice; every later decision row carries `degraded`.
   */
  const degradations = new Map<DegradedCheck, string>();
  let notifyCtx: ExtensionContext | undefined;
  const degrade = (check: DegradedCheck, reason: string, ctx?: ExtensionContext): void => {
    if (degradations.has(check)) return;
    const why = reason.slice(0, 300);
    degradations.set(check, why);
    record("router_degraded", { check, reason: why, effect: DEGRADED_EFFECT[check] });
    warnLine(`router_degraded ${check}: ${why} (${DEGRADED_EFFECT[check]})`);
    v6Notify(ctx ?? notifyCtx, `router: ${DEGRADED_EFFECT[check]} — ${why}`, "warning");
  };
  /** Append one decision row; a write failure is recorded, never silently dropped. Returns whether it was written. */
  const v41Log = async (row: DecisionLogRecord, _shadowExtra?: Readonly<Record<string, unknown>>, opts?: { readonly rt?: RouterV7Router }): Promise<boolean> => {
    const rt = opts?.rt ?? runtime()?.routerV41;
    if (rt === undefined) return false;
    const calls = (row as { jevCalls?: readonly { outcome?: string; returnedModel?: string | null; pinnedModel?: string }[] }).jevCalls;
    // Every Jev consumer drops a model_mismatch answer (decision-log.ts jevCallLog); the paid call is made loud here, once.
    const mismatch = calls?.find((c) => c.outcome === "model_mismatch");
    if (mismatch !== undefined) degrade("jev_model_pin", `Jev returned ${mismatch.returnedModel ?? "unknown"} != pinned ${mismatch.pinnedModel ?? "unknown"}`);
    const stamped: DecisionLogRecord = degradations.size === 0 ? row : { ...row, degraded: [...degradations].map(([check, reason]) => ({ check, reason })) };
    try {
      await rt.writer.append(stamped);
      return true;
    } catch (error) {
      record("router_v41_decision_log_failed", { kind: row.kind, recordId: row.recordId, errorClass: error instanceof Error ? error.constructor.name : typeof error,
        message: error instanceof Error ? error.message.slice(0, 200) : String(error) });
      return false;
    }
  };
  /** Provider requests seen in this process (a served observation belongs to the call it was read at). */
  let providerCalls = 0;
  /** Operator model / thinking selections (a serving transaction aborts when it moves). */
  let userControlEpoch = 0;
  const untracked = (root: string): readonly string[] | null => untrackedFiles(root, options.v6Git ?? timedV6Git);
  const liveAbEnv = (): Record<string, string | undefined> => (options.env ?? process.env) as Record<string, string | undefined>;

  /** Apply the turn's pick at a quiescent turn start (transactional: readback checked, ownership kept until it lands). */
  const applyAtTurnStart = async (ctx: ExtensionContext, target: ExactAction, current: ExactAction, cause: string): Promise<Record<string, unknown>> => {
    if (sameAction(current, target)) return { kind: "unchanged", reason: "already_current" };
    if (sameServed(null, current, target)) return { kind: "unchanged", reason: "effort_collapsed (same served configuration)" };
    if (boundary().status.kind === "blocked" || boundary().status.kind === "disabled") return { kind: "refused", reason: `boundary is ${boundary().status.kind}` };
    let owning = true;
    const apply: ApplyExactAction = createTransactionalApplication({
      currentAction: () => currentAction(ctx),
      findModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
      setModel: (model) => setterCause.run(mutationToken, () => pi.setModel(model)),
      setEffort: (effort: EffortLevel) => setterCause.run(mutationToken, () => pi.setThinkingLevel(effort)),
      ownershipIsCurrent: () => owning && boundary().status.kind !== "blocked" && boundary().status.kind !== "disabled",
      issuingActionMatches: (action) => sameAction(action, current),
    });
    try {
      const r = await runAsControlMutation(gateCause(cause, target), () => apply(target, current, []));
      return r.kind === "applied" ? { kind: "applied", from: current } : { kind: "rejected", reason: r.reason };
    } catch {
      return { kind: "rejected", reason: "native exact-action mutation failed with an exception" };
    } finally {
      owning = false;
    }
  };

  /** The v7 arm's router runtime; every precondition fails closed (throws → gate_disabled with the reason). */
  const installRouter = (section: RouterV41Section): RouterV7Router => {
    const params = section.params.params;
    const v7Params = parseV7Params(params.v7);
    if (v7Params.switches.shadowOnly) throw new Error("params.v7.switches.shadowOnly: shadow mode runs in the research gate only (the router v7 entry is applied)");
    if (v7Params.switches.codingGateJev) throw new Error("params.v7.switches.codingGateJev: the gate's Jev checks run in the research gate only (router v7 ships them off)");
    const pin = toolSemanticsPinFor(params.toolSemantics.id);
    if (pin === null || params.toolSemantics.digest !== pin.digest) {
      throw new Error(`params.routerV41 toolSemantics ${params.toolSemantics.id} ${params.toolSemantics.digest} != installed ${pin === null ? "(unknown pin id)" : `${pin.id} ${pin.digest}`}`);
    }
    if (pin.id !== CODING_TOOL_SEMANTICS_PIN_ID) throw new Error(`params.routerV41 coding type (real session) requires toolSemantics ${CODING_TOOL_SEMANTICS_PIN_ID}`);
    if (params.gate.checks.length > 0) throw new Error("params.routerV41 gate checks need a τ² domain adapter (coding arms run without a commit gate)");
    const decisions = pi.getFlag(ROUTER_V41_DECISIONS_FLAG);
    if (typeof decisions !== "string" || decisions.trim() === "") throw new Error(`params.routerV41 requires --${ROUTER_V41_DECISIONS_FLAG}`);
    let codingGate: RouterV7Router["codingGate"] = null;
    if (params.switches.codingGate === true) {
      if (params.codingGate === undefined) throw new Error("params.routerV41 codingGate requires params.codingGate");
      let checkoutRoot = options.cwd ?? process.cwd();
      try {
        checkoutRoot = swebenchCellFromEnv(options.sweEnv ?? process.env).workspace;
      } catch {
        // Not inside a SWE cell: the agent's cwd is the checkout.
      }
      codingGate = Object.freeze({ checkoutRoot, jev: "disabled" as const });
    }
    const sessionKey = `session-${randomUUID()}`;
    return Object.freeze({
      section, typeLabel: "none", typeLabelSource: "receipt binding domain",
      log: { armId: params.armId, paramsDigest: section.params.digest, cellId: unknownEvidence("no receipt binding (coding workload)"), requestKey: `${sessionKey}:request` } satisfies V41LogContext,
      writer: (options.createRouterV41DecisionLog ?? createDecisionLogWriter)(decisions) as DecisionLogWriter,
      codingGate, v7: installRouterV7Turns(v7Params, params, sessionKey),
    });
  };

  pi.on("session_start", (_event, ctx) => {
    const requested = pi.getFlag(GATE_FLAG) === true;
    notifyCtx = ctx;
    // A new session in the same process (/new, /resume): degradations persist, so say so again.
    for (const [check, why] of degradations) v6Notify(ctx, `router: ${DEGRADED_EFFECT[check]} — ${why} (still degraded)`, "warning");
    if (!requested) {
      processState.boundary ??= new ContinuityGateBoundary({ enabled: false });
      return;
    }
    // The research gate's PHI_ROUTER_V7 rollback does not exist here: report both the retired value and invalid values.
    const v7Setting = (options.env ?? process.env)[V7_ROLLBACK_ENV];
    if (v7Setting !== undefined) {
      if (v7Setting === "off") {
        record("router_v7_off_ignored", { env: `${V7_ROLLBACK_ENV}=off`, note: "no rollback in /auto: router v7 runs; /auto off is the way back to plain Phi" });
        warnLine(`${V7_ROLLBACK_ENV}=off is ignored: /auto runs router v7 only (no rollback); use /auto off for plain Phi`);
        v6Notify(ctx, `router: ${V7_ROLLBACK_ENV}=off is ignored — /auto runs router v7 only; use /auto off for plain Phi`, "warning");
      } else {
        const shown = JSON.stringify(v7Setting.slice(0, 80)) + (v7Setting.length > 80 ? "…" : "");
        record("router_v7_env_invalid", { env: V7_ROLLBACK_ENV, valueSet: true });
        warnLine(`${V7_ROLLBACK_ENV}=${shown} is invalid and ignored: /auto runs router v7 only; use /auto off for plain Phi`);
        v6Notify(ctx, `router: ${V7_ROLLBACK_ENV}=${shown} is invalid and ignored — /auto runs router v7 only; use /auto off for plain Phi`, "warning");
      }
    }
    if (processState.runtime === undefined) {
      const path = pi.getFlag(PARAMS_FLAG);
      let loaded: LoadedContinuityGateParams;
      let router: RouterV7Router;
      try {
        if (typeof path !== "string" || path.trim() === "") throw new Error(`--${PARAMS_FLAG} <params.json> is required`);
        const rawParams = (options.readParams ?? defaultReadParams)(path);
        loaded = parseContinuityGateParams(rawParams);
        const v41 = refuseNonV7(rawParams, loaded);
        // Every switch endpoint must be selectable in the live catalogue and not a provider refusal (typed code, no clamp).
        const registry = (ctx as { modelRegistry?: { find?: (p: string, m: string) => unknown } } | undefined)?.modelRegistry;
        const findModel = typeof registry?.find === "function"
          ? (p: string, m: string) => registry.find!(p, m) as PhiModelLike | undefined
          : (p: string, m: string): PhiModelLike => ({ provider: p, id: m }) as unknown as PhiModelLike;
        let notSelectable = checkContinuityParamsSelectable(loaded.params, { findModel, refusals: (options.loadRefusals ?? defaultLoadRefusals)() });
        // §v7.3: a params.pool entry the live registry cannot select is DROPPED with a loud warning (an unselectable tier
        // action is clamped per decision, router_v7_tier_unavailable); every other endpoint still fails closed.
        const poolDropped: { action: string; code: string; message: string }[] = [];
        const pool = v41.params.params.pool;
        if (pool !== undefined) {
          const poolRole = /^routerV41\.pool\[(\d+)\]$/;
          for (const p of notSelectable) {
            const m = poolRole.exec(p.role);
            if (m !== null) poolDropped.push({ action: formatActionSpec(pool[Number(m[1])]!.action), code: p.code, message: p.message });
          }
          notSelectable = notSelectable.filter((p) => !poolRole.test(p.role));
        }
        // A v7 arm never consults the COMBO-V2 policy section (frontier / cheap action): an unselectable role there warns.
        const policyRole = /^policy\.(frontierAction|cheapAction)$/;
        const ignored = notSelectable.filter((p) => policyRole.test(p.role));
        if (ignored.length > 0) {
          notSelectable = notSelectable.filter((p) => !policyRole.test(p.role));
          const roles = ignored.map((p) => p.role);
          record("router_v41_policy_unselectable", { roles, messages: ignored.map((p) => p.message), note: "COMBO-V2 policy section is not consulted by a routerV41 arm; router stays on" });
          warnLine(`router_v41_policy_unselectable: ${ignored.map((p) => p.message).join("; ")} (not consulted by this router arm; router stays on)`);
          v6Notify(ctx, `router: ${roles.join(", ")} not selectable in this Phi's model registry — not consulted by this router arm (router stays on)`, "warning");
        }
        if (notSelectable.length > 0) throw new Error(`action_not_selectable: ${notSelectable.map((p) => p.message).join("; ")}`);
        if (poolDropped.length > 0) {
          const out = new Set(poolDropped.map((d) => d.action));
          const kept = pool!.filter((e) => !out.has(formatActionSpec(e.action)));
          if (kept.length === 0) throw new Error("router v6: every params.pool entry is unavailable in the live Phi registry");
          const filtered: RouterV41Section = Object.freeze({ ...v41, params: Object.freeze({ ...v41.params, params: Object.freeze({ ...v41.params.params, pool: Object.freeze(kept) }) }) });
          record("router_v6_pool_unavailable", { dropped: poolDropped, kept: kept.map((e) => formatActionSpec(e.action)), paramsDigest: v41.params.digest,
            note: "pool entries the live Phi registry cannot select were dropped; the router runs on the rest (add them to the Phi models overlay to restore)" });
          warnLine(`router_v6_pool_unavailable: dropped ${[...out].join(", ")} (not selectable in the live Phi registry); router continues on ${kept.length} pool entries`);
          router = installRouter(filtered);
          v6Notify(ctx, `router v7: ${[...out].join(", ")} not selectable in this Phi's model registry — dropped from the router pool (router stays on with ${kept.length} entries)`, "warning");
        } else router = installRouter(v41);
      } catch (error) {
        processState.boundary ??= new ContinuityGateBoundary({ enabled: false });
        const reason = `params unavailable: ${error instanceof Error ? error.message : String(error)}`;
        record("gate_disabled", { reason });
        // Loud (the router is off for the whole session: plain Phi on its current model).
        warnLine(`gate_disabled: ${reason.slice(0, 500)}`);
        v6Notify(ctx, `router disabled for this session (plain Phi) — ${reason.slice(0, 300)}`, "warning");
        // Persistent footer (the load is retried, and this re-set, at every session start: /new re-announces it).
        setStatusLine(ctx, "router", `router: off (plain Phi) — ${reason.replace(/^params unavailable: /, "").slice(0, 80)}`);
        options.onRouterReady?.(false);
        return;
      }
      const recorder = new LiveSignalRecorder(`continuity-gate:${randomUUID()}`);
      const priorServing = new PriorServingRecorder();
      let costs: BoundaryCostSource;
      let costSourceNote: string;
      if (options.costs !== undefined) {
        costs = options.costs;
        costSourceNote = "injected";
      } else {
        try {
          const card = (options.loadRateCard ?? defaultLoadRateCard)(loaded);
          const prefixWarm = loaded.params.gate.cost.prefixWarm;
          costs = createPrefixWarmCostSource(card, loaded.params.gate.cost, prefixWarm, () => recorder.contextTokens(), priorServing.lookup);
          costSourceNote = `rate card ${card.source.digest} (${card.kind})${prefixWarm === undefined ? "" : `; ${PREFIX_WARM_REVISION} declared ${JSON.stringify(prefixWarm)}`}`;
        } catch (error) {
          costSourceNote = `unknown: rate card unavailable: ${error instanceof Error ? error.message : String(error)}`;
          costs = unknownCostSource(costSourceNote);
          degrade("rate_card", error instanceof Error ? error.message : String(error), ctx);
        }
      }
      processState.runtime = { loaded, costs, costSourceNote, recorder, priorServing, routerV41: router };
    }
    if (processState.boundary?.status.kind === "disabled") processState.boundary = new ContinuityGateBoundary({ enabled: true });
    else processState.boundary ??= new ContinuityGateBoundary({ enabled: true });
    options.onRouterReady?.(true);
    const rt = processState.runtime;
    const v = rt.routerV41;
    const params = v.section.params.params;
    record("gate_installed", {
      minimumDwellCalls: rt.loaded.minimumDwellCalls,
      dwellSource: "derived: policy.holdToolTurns + 1",
      switchPolicyId: rt.loaded.params.policy.policyId,
      economics: rt.loaded.params.gate.economics,
      costSource: rt.costSourceNote,
      receiptBinding: "absent: settlement unknown, boundary will block",
      routerV41: {
        armId: v.log.armId, paramsDigest: v.log.paramsDigest, startsDigest: v.section.starts.digest, typeLabel: v.typeLabel, typeLabelSource: v.typeLabelSource,
        adapterId: v.codingGate === null ? "none (coding path: no commit gate)" : "none (coding path: coding commit gate)",
        toolSemanticsDigest: null, toolSemanticsPin: params.toolSemantics,
        recognition: { environment: "on", jev: "off" },
        errorSignals: params.switches.errorSignals === true ? { enabledWorkloads: DEFAULT_ERROR_SIGNAL_PARAMS.enabledWorkloads } : "off",
        sweJev: {
          startTier: params.switches.jevStartTier === true ? "on" : "off",
          trajectory: params.switches.jevTrajectory === true ? "on" : "off",
          prefinish: params.switches.jevPrefinish === true ? "on" : "off",
          obligationLedger: params.switches.jevObligationLedger === true ? "on" : "off",
          codingGate: v.codingGate === null ? "off" : "disabled",
          circuitBreaker: params.jev.circuitBreaker ?? "off",
          ...(params.swe === undefined ? {} : { swe: params.swe }),
        },
        decisionLog: v.writer.path,
        ...(params.perf === undefined ? {} : { perf: params.perf }),
        jev: "off",
        v7: routerV7InstallSummary(v.v7),
        switchPolicy: "not consulted", errorFallback: "off (Phi error-fallback chain not used by this gate)",
      },
    });
  });

  // Continuity boundary: tool declarations, starts and settled results (a switch waits for a quiescent turn).
  const observeCompletedAssistant = (message: { readonly role: string; readonly usage?: unknown; readonly content?: readonly { readonly type?: string; readonly id?: string }[] }, ctx: ExtensionContext): void => {
    if (message.role !== "assistant") return;
    const rt = runtime();
    if (rt === undefined || boundary().status.kind === "disabled") return;
    const action = currentAction(ctx);
    const toolCallIds = (message.content ?? []).filter((block) => block.type === "toolCall" && typeof block.id === "string").map((block) => block.id!);
    rt.recorder.observeAssistantMessage(toolCallIds, action, usageTotal(message));
    rt.priorServing.observe(action, message.usage, Date.now());
    if (boundary().status.kind !== "armed" || action === undefined) return;
    boundary().observeAssistantMessage(toolCallIds, action);
    if (toolCallIds.length > 0) record("assistant_tool_declarations", { toolCallIds, issuingAction: action });
  };
  pi.on("message_end", (event, ctx) => observeCompletedAssistant(event.message as unknown as Parameters<typeof observeCompletedAssistant>[0], ctx));
  pi.on("before_provider_request", () => { providerCalls += 1; return undefined; });

  const codingGate = createV7CodingGate({
    options, processState, router: () => runtime()?.routerV41, boundary, record, v41Log, v41RecordId, v41Now,
    v7state: () => v7state(), untracked, branchOf,
  });
  pi.on("tool_call", async (event, ctx) => {
    const rt = runtime();
    if (rt === undefined || boundary().status.kind === "disabled") return;
    const held = await codingGate.atToolCall(event, ctx);
    if (held !== undefined) return held;
    rt.recorder.observeToolCall(event.toolCallId, event.toolName, event.input);
    boundary().observeToolStart(event.toolCallId);
  });
  // Fallback: a held batch whose calls were not all preflighted (e.g. a call failed validation before tool_call).
  pi.on("turn_end", () => {
    const batch = processState.writeGate?.batch;
    if (batch !== undefined && batch.decision === "block" && !batch.escalated) codingGate.resolveHeld(batch, "turn_end_fallback");
  });
  pi.on("session_compact", () => runtime()?.recorder.observeCompaction());

  pi.on("model_select", (_event, _ctx) => {
    if (setterCause.getStore() === mutationToken) return;
    userControlEpoch += 1;
    boundary().observeUserControlChange();
  });
  pi.on("thinking_level_select", () => {
    if (setterCause.getStore() === mutationToken) return;
    userControlEpoch += 1;
    boundary().observeUserControlChange();
  });

  // `/router-feedback` stays registered (the command list matches the research gate); router v7 takes feedback as
  // `/router good|bad`, so it is never enabled here.
  registerFeedbackCommand(pi as unknown as Parameters<typeof registerFeedbackCommand>[0], {
    enabled: () => false,
    header: () => { const rt = runtime()?.routerV41; return rt === undefined ? null : { armId: rt.log.armId, paramsDigest: rt.log.paramsDigest }; },
    sessionId: () => null,
    decisionLogPath: () => runtime()?.routerV41.writer.path ?? null,
    append: async (row) => { const rt = runtime()?.routerV41; if (rt === undefined) throw new Error("router not active"); await rt.writer.append(row); },
    keys: () => null,
  });
  if (typeof (pi as { registerCommand?: unknown }).registerCommand === "function") {
    pi.registerCommand("router", {
      description: ROUTER_V7_COMMAND_DESCRIPTION,
      handler: async (args: string, ctx: ExtensionContext) => {
        if (v7rt() !== null) { await routerV7Command(typeof args === "string" ? args : "", ctx); return; }
        v6Notify(ctx, ROUTER_V7_CONTROLS_INACTIVE, "warning");
      },
    });
  }

  pi.on("tool_result", async (event) => {
    const rt = runtime();
    if (rt === undefined || boundary().status.kind === "disabled") return;
    if (processState.writeGate?.heldCallIds.has(event.toolCallId)) {
      // Phi 0.83 emits no tool_result for a blocked call; if one arrives it is not a write.
      record("tool_result_observed", { toolCallId: event.toolCallId, settlementState: "not_executed", receiptReason: "held by the pre-commit write gate; never executed", quiescent: false });
      return;
    }
    rt.recorder.observeToolResult(event.toolCallId, event.isError, event.content);
    if (!boundary().ownsToolCall(event.toolCallId)) return;
    // Coding workload (declared assumption): Phi emits tool_result after the local tool finished executing; there is no
    // external settlement receipt and no held call, so the result itself settles the call.
    const receipt = { settlementState: "execution-settled" as const, reason: "coding workload: Phi tool_result after local tool execution (no external receipt)" };
    const quiescentNow = boundary().observeToolResult(event.toolCallId, receipt.settlementState);
    record("tool_result_observed", { toolCallId: event.toolCallId, settlementState: receipt.settlementState, receiptReason: receipt.reason, quiescent: quiescentNow });
    if (!quiescentNow) return;
    rt.recorder.closeSettledTurn();
    record("boundary_skipped", { reason: "routerV41: the continuity switch policy is not consulted; only the v4.1 start and ladder switch" });
    boundary().releaseTurn();
  });

  // The turn routing hooks (src/router-v7/hooks.ts), installed after the boundary handlers above.
  const { v7rt, v7state, installRouterV7: installRouterV7Turns, routerV7InstallSummary, routerV7Command } = installRouterV7Hooks<RouterV7Router>(pi, {
    shadowFlag: () => false,
    options, processState, shadowSource, shadow, setterCause, mutationToken, boundary, runtime, record, v41Now, v41Log, obsAction: currentAction, warnLine,
    providerCalls: () => providerCalls, v6Notify, v41RecordId, setStatusLine, applyAtTurnStart, v6PreviousExchange, v6Untracked: untracked, branchOf, phiSessionIdOf, liveAbEnv,
  });
  // Serving fallback (src/router-v7/serving-install.ts). Installed last: its handlers see the action the router applied.
  installRouterServing(pi, {
    options, processState, shadowSource, shadow, setterCause, mutationToken, gateCause, boundary, runtime, record, degrade, v41Now, v41Log, v41RecordId,
    obsAction: currentAction, userControlEpoch: () => userControlEpoch,
  });
}

export default function routerV7(pi: ExtensionAPI): void {
  // Before any tool runs: Phi's bash tool and sub-agent children copy process.env at spawn, so the OpenAI key and its file
  // path leave the environment here (the classifier resolves the kept key), and so does an unused exported TypeSafe key.
  hideOpenAIKeyFromEnvironment();
  hideJevKeyFromEnvironment();
  installRouterV7(pi, { telemetry: phirTelemetryForProcess() });
}
