/**
 * OWNER: real-Phi shadow mode. A facade over Phi's ExtensionAPI that lets the router compute and log every decision while
 * Phi runs exactly as without it. While `isShadow()` is true:
 *  - every hook handler runs DETACHED on one ordered queue: each queued task first yields (setImmediate), so Phi never
 *    waits for it (Jev calls, backoff waits, gate checks and the router's own synchronous work add no request latency) and
 *    its result is discarded (no tool hold, no prompt / system-prompt / message / tool-result rewrite); tool_call input and
 *    message_end message are handed over as copies, so in-place rewrites (subagent routing, serving's error rewrite) never
 *    reach Phi. Lagged handlers read Phi's session state as it is when they run (later than the hook); the action in force is
 *    snapshotted when the hook fires. message_update is forwarded at most once per message per 2 s (stall / TTFT only); the
 *    queue is capped (counted drops; session, selection, request-start and provider request / response hooks are never dropped). All session_shutdown
 *    handlers share one deadline (10 s) so the last rows land;
 *  - native setters are virtual: setModel / setThinkingLevel record the router's action and replay model_select /
 *    thinking_level_select to the router's own handlers (as Phi would), and the router's ctx.model / ctx.thinkingLevel /
 *    getThinkingLevel read that virtual action, so its ladder / pin / EV state stays coherent; Phi's real action never moves.
 *    A real model / thinking selection (the user) clears the virtual action;
 *  - sendMessage / sendUserMessage (notes, nudges, continuations, re-issues), ctx.abort, appendEntry, session-name / label /
 *    active-tool setters and the router's UI calls in hooks are dropped (one "router shadow" footer status is set instead).
 * Every suppressed apply call is reported to `onSuppressed` (metadata only). With `isShadow()` false the facade passes every
 * call, handler, event and ctx through untouched.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import type { ExactAction } from "../contracts/core.ts";
import { known, unknown as unknownEvidence } from "../contracts/core.ts";
import { COLDPOINT_SHADOW_CONTROL, COLDPOINT_SHADOW_INVALID_CONTROL } from "./coldpoint-shadow-types.ts";
import { SHADOW_QUEUE_STATS_CONTROL, SHADOW_RECORD_CONTROL, SHADOW_SCHEMA, SHADOW_SUPPRESSED_CONTROL, SHADOW_SUPPRESSED_SCHEMA, type ShadowSource, type ShadowStamp, type ShadowSuppressedCall, type ShadowSuppressedDetail } from "./shadow-types.ts";

type Handler = (event: any, ctx: any) => unknown;
type AnyApi = Record<string, any> & { on(event: string, handler: Handler): void };

export const SHADOW_STATUS_KEY = "phi-router-shadow";
export const SHADOW_STATUS_TEXT = "router: shadow (log only)";
export const SHADOW_COMMAND_PREFIX = "[router shadow: nothing applied] ";

export interface ShadowFacadeOptions {
  /** Evaluated per call: shadow is decided once params load (session_start) or by the launch flag. */
  readonly isShadow: () => boolean;
  /** One suppressed apply call (metadata only). Called inside the running task when there is one. */
  readonly onSuppressed: (detail: ShadowSuppressedDetail) => void;
  /** A queued handler that has not settled after this long no longer holds the queue (it keeps running). Default 15 s. */
  readonly taskTimeoutMs?: number;
  /** All session_shutdown handlers together wait at most this long for queued handlers. Default 10 s. */
  readonly drainTimeoutMs?: number;
  /** Queued handlers beyond this depth are dropped (counted), except session / selection / request-start hooks. Default 1000. */
  readonly maxQueueDepth?: number;
  /** message_update is forwarded once per message, then at most once per this many ms. Default 2000. */
  readonly messageUpdateEveryMs?: number;
  /**
   * Called once per session when the shared shutdown wait ends — drained or at its deadline — outside the queue, so it runs
   * even when queued handlers are stuck (Phi awaits it; keep it short).
   */
  readonly onShutdown?: (drained: boolean) => unknown;
  readonly now?: () => number;
}

export interface ShadowTaskInfo {
  readonly hook: string;
  readonly lagMs: number;
  /** Phi's real action in force when the hook fired (snapshot). */
  readonly inForce: ExactAction | undefined;
  /** When the hook fired (the facade clock): timings measure from here, not from when the lagged handler runs. */
  readonly atMs: number;
}

export interface ShadowFacadeStats {
  readonly dispatched: number;
  readonly dropped: number;
  readonly droppedByHook: Readonly<Record<string, number>>;
  readonly throttled: number;
  readonly maxDepth: number;
  readonly timeouts: number;
  readonly errors: number;
  readonly maxLagMs: number;
  readonly suppressed: Readonly<Record<string, number>>;
  readonly droppedSilently: Readonly<Record<string, number>>;
}

export interface ShadowFacade {
  /** The ExtensionAPI the router installs on. */
  readonly pi: any;
  /** Phi's real action in force (latest hook ctx readback); undefined when unreadable. Never the virtual action. */
  inForce(): ExactAction | undefined;
  /** The real action for observation: the running task's snapshot when inside one, else the latest readback. */
  realAction(): ExactAction | undefined;
  /** The router's virtual action when it differs in any part from what Phi reports; null when none was set. */
  virtualAction(): ExactAction | null;
  /** Hook and queue lag of the detached handler running now; null outside one. */
  task(): ShadowTaskInfo | null;
  /** Resolves true once every queued handler has settled, false at the timeout. */
  drain(timeoutMs?: number): Promise<boolean>;
  /**
   * Shadow session_shutdown: ms left of the shared shutdown deadline (≥ 0) once the first session_shutdown hook fired; null
   * outside shadow or before shutdown. A handler with its own wait (e.g. draining async Jev checks) bounds it by this.
   */
  shutdownRemainingMs(): number | null;

  /** Replace the shadow footer status (e.g. router off) on Phi's real UI. */
  setStatus(text: string): void;
  stats(): ShadowFacadeStats;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function copy<T>(v: T): T {
  try { return structuredClone(v); } catch { /* not cloneable */ }
  try { return JSON.parse(JSON.stringify(v)) as T; } catch { return v; }
}
const snapshot = (v: unknown): string | null => { try { return JSON.stringify(v) ?? null; } catch { return null; } };

/** Fields handed over as copies per event (the documented in-place apply paths). */
const COPIED: Readonly<Record<string, string>> = { tool_call: "input", message_end: "message", before_provider_headers: "headers" };
const MUTATION_CALL: Readonly<Record<string, ShadowSuppressedCall>> = { tool_call: "tool_input_mutation", message_end: "message_mutation", before_provider_headers: "hook_result" };

const detail = (call: ShadowSuppressedCall, hook: string | null, extra: Partial<Omit<ShadowSuppressedDetail, "schema" | "call" | "hook">> = {}): ShadowSuppressedDetail => ({
  schema: SHADOW_SUPPRESSED_SCHEMA, call, hook, target: extra.target ?? null, customType: extra.customType ?? null, deliverAs: extra.deliverAs ?? null,
  triggerTurn: extra.triggerTurn ?? null, resultKeys: extra.resultKeys ?? null,
});
/** Never dropped by the queue cap: session, selection and request-start hooks, and the provider request / response pair
 *  (served identity counts requests to pair each response's headers with its own call). */
const NEVER_DROPPED: ReadonlySet<string> = new Set(["session_start", "session_shutdown", "model_select", "thinking_level_select", "before_agent_start", "input", "before_provider_request", "after_provider_response"]);
const readAction = (ctx: any): ExactAction | undefined => {
  try {
    const m = ctx?.model as { provider?: unknown; id?: unknown } | undefined;
    const e = ctx?.thinkingLevel as unknown;
    return typeof m?.provider === "string" && typeof m.id === "string" && typeof e === "string" ? { providerId: m.provider, modelId: m.id, effort: e as ExactAction["effort"] } : undefined;
  } catch { return undefined; }
};
const keysOf = (r: unknown): string[] | null => (isObj(r) ? Object.keys(r).slice(0, 16).map((k) => k.slice(0, 64) || "?") : null);

export function createShadowFacade(real: AnyApi, options: ShadowFacadeOptions): ShadowFacade {
  const now = options.now ?? Date.now;
  const taskTimeoutMs = options.taskTimeoutMs ?? 15_000;
  const drainTimeoutMs = options.drainTimeoutMs ?? 10_000;
  const maxQueueDepth = options.maxQueueDepth ?? 1000;
  const updateEveryMs = options.messageUpdateEveryMs ?? 2000;
  const als = new AsyncLocalStorage<ShadowTaskInfo>();
  const own = new Map<string, Handler[]>();
  const counts = { dispatched: 0, dropped: 0, throttled: 0, maxDepth: 0, timeouts: 0, errors: 0, maxLagMs: 0 };
  const droppedByHook: Record<string, number> = {};
  let depth = 0;
  let shutdownDeadline: number | null = null;
  let lastUpdate: { message: unknown; atMs: number } | null = null;
  const suppressedCounts: Record<string, number> = {};
  const dropped: Record<string, number> = {};
  let virtualModel: unknown;
  let virtualEffort: string | undefined;
  let lastCtx: any;
  let statusShown = false;
  let tail: Promise<void> = Promise.resolve();

  const suppress = (d: ShadowSuppressedDetail): void => {
    suppressedCounts[d.call] = (suppressedCounts[d.call] ?? 0) + 1;
    try { options.onSuppressed(d); } catch { /* reporting never affects Phi */ }
  };
  const drop = (name: string): void => { dropped[name] = (dropped[name] ?? 0) + 1; };
  const hookName = (): string | null => als.getStore()?.hook ?? null;

  const enqueue = (task: () => unknown): void => {
    depth += 1;
    if (depth > counts.maxDepth) counts.maxDepth = depth;
    const run = async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Yield first: Phi's own continuation of this event (the provider request, the tool run) goes ahead of the router.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const settled = (async () => { await task(); })().catch(() => { counts.errors += 1; }).finally(() => { depth -= 1; });
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => { counts.timeouts += 1; resolve(); }, taskTimeoutMs);
        (timer as { unref?: () => void }).unref?.();
      });
      await Promise.race([settled, timeout]);
      if (timer !== undefined) clearTimeout(timer);
    };
    tail = tail.then(run, run);
  };

  const drain = async (timeoutMs = drainTimeoutMs): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = tail.then(() => true);
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); (timer as { unref?: () => void }).unref?.(); });
    const r = await Promise.race([done, late]);
    if (timer !== undefined) clearTimeout(timer);
    return r;
  };

  /**
   * One deadline for every session_shutdown handler of this session (set by the first). Phi awaits its handlers one by one
   * (the installed runner's emit), so each wrapped router handler waits until the queue, its own task included, is
   * quiescent or the shared deadline passes; after the last registered one, onShutdown runs once with the overall outcome
   * (so its row is the session's last).
   */
  let shutdownCalls = 0;
  let shutdownDrained = true;
  let shutdownReported: Promise<void> | null = null;
  const drainQuiescent = async (deadline: number): Promise<boolean> => {
    for (;;) {
      const before = tail;
      if (!(await drain(Math.max(0, deadline - now())))) return false;
      if (tail === before) return true;
      if (now() >= deadline) return false;
    }
  };
  const shutdownWait = async (): Promise<void> => {
    shutdownDeadline ??= now() + drainTimeoutMs;
    const deadline = shutdownDeadline;
    shutdownCalls += 1;
    const last = shutdownCalls >= (own.get("session_shutdown")?.length ?? 0);
    if (!(await drainQuiescent(deadline))) shutdownDrained = false;
    if (!last) return;
    shutdownReported ??= (async () => {
      try { await options.onShutdown?.(shutdownDrained); } catch { /* reporting never affects Phi */ }
    })();
    return shutdownReported;
  };

  const ui = new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : () => { drop(`ui.${String(p)}`); return undefined; }) });
  const hookCtx = (ctx: any): any => {
    if (!isObj(ctx)) return ctx;
    return new Proxy(ctx, {
      get(target, p) {
        if (p === "model") return virtualModel !== undefined ? virtualModel : Reflect.get(target, p, target);
        if (p === "thinkingLevel") return virtualEffort !== undefined ? virtualEffort : Reflect.get(target, p, target);
        if (p === "ui") return ui;
        if (p === "abort") return () => suppress(detail("abort", hookName()));
        if (p === "shutdown" || p === "compact") return () => drop(`ctx.${p}`);
        const v = Reflect.get(target, p, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  };
  /** A ctx that behaves as the real one until shadow switches on, then as the shadow hook ctx (checked per access). */
  const lazyCtx = (ctx: any): any => {
    if (!isObj(ctx)) return ctx;
    const sh = hookCtx(ctx);
    return new Proxy(ctx, { get: (target, p) => {
      if (options.isShadow()) return Reflect.get(sh, p, target);
      if (p === "ui") {
        const realUi = (target as { ui?: unknown }).ui;
        if (!isObj(realUi)) return realUi;
        return new Proxy(realUi, { get: (u, q) => {
          const v = Reflect.get(u, q, u);
          return typeof v !== "function" ? v : (...args: unknown[]) => (options.isShadow() ? (drop(`ui.${String(q)}`), undefined) : (v as (...a: unknown[]) => unknown).apply(u, args));
        } });
      }
      const v = Reflect.get(target, p, target);
      return typeof v === "function" ? v.bind(target) : v;
    } });
  };
  /** Commands are user-invoked: their notices show (prefixed), setters stay virtual, footer status is not changed. */
  const commandCtx = (ctx: any): any => {
    if (!isObj(ctx)) return ctx;
    const realUi = (ctx as { ui?: Record<string, unknown> }).ui;
    const cmdUi = new Proxy({}, {
      get: (_t, p) => {
        if (p === "then") return undefined;
        if (p === "notify") return (m: unknown, kind?: unknown) => (realUi?.notify as ((m: unknown, k?: unknown) => void) | undefined)?.(`${SHADOW_COMMAND_PREFIX}${String(m)}`, kind);
        return () => { drop(`ui.${String(p)}`); return undefined; };
      },
    });
    const base = hookCtx(ctx);
    return new Proxy(ctx, { get: (target, p) => (p === "ui" ? cmdUi : Reflect.get(base, p, target)) });
  };

  const showStatus = (ctx: any): void => {
    if (statusShown) return;
    statusShown = true;
    try { ctx?.ui?.setStatus?.(SHADOW_STATUS_KEY, SHADOW_STATUS_TEXT); } catch { /* best effort */ }
  };

  /** Phi's real selection (the user, or a session restore) replaces any virtual action, in queue order. */
  const resetVirtual = (): void => { if (options.isShadow()) enqueue(() => { virtualModel = undefined; virtualEffort = undefined; }); };
  real.on("model_select", resetVirtual);
  // A new message streams from scratch: its first message_update is always forwarded (TTFT).
  const newMessage = (): void => { lastUpdate = null; };
  real.on("message_start", newMessage);
  real.on("message_end", newMessage);
  real.on("thinking_level_select", resetVirtual);

  const replay = async (event: string, payload: unknown): Promise<void> => {
    const ctx = hookCtx(lastCtx);
    for (const h of own.get(event) ?? []) {
      try { await h(payload, ctx); } catch { counts.errors += 1; }
    }
  };

  const copies = new WeakMap<object, { event: Record<string, unknown>; snap: string | null }>();
  const shadowEvent = (name: string, event: unknown): { event: unknown; entry: { event: Record<string, unknown>; snap: string | null } | null } => {
    const field = COPIED[name];
    if (field === undefined || !isObj(event) || !Object.hasOwn(event, field)) return { event, entry: null };
    let entry = copies.get(event);
    if (entry === undefined) {
      const ev = { ...event, [field]: copy(event[field]) };
      entry = { event: ev, snap: snapshot(ev[field]) };
      copies.set(event, entry);
    }
    return { event: entry.event, entry };
  };

  const on = (event: string, handler: Handler): void => {
    own.set(event, [...(own.get(event) ?? []), handler]);
    real.on(event, (e: unknown, ctx: unknown) => {
      if (!options.isShadow()) {
        // session_start decides shadow (params load inside the router's own handler): its ctx turns UI, abort and the
        // action readback into the shadow forms from the moment shadow switches on.
        if (event !== "session_start") return handler(e, ctx);
        lastCtx = ctx;
        statusShown = false;
        const r = handler(e, lazyCtx(ctx));
        if (options.isShadow()) showStatus(ctx);
        return r;
      }
      lastCtx = ctx;
      if (event === "session_start") { statusShown = false; shutdownDeadline = null; shutdownCalls = 0; shutdownDrained = true; shutdownReported = null; }
      showStatus(ctx);
      const at = now();
      if (event === "message_update") {
        // Phi hands each update a fresh partial message: throttle by time since the message started streaming.
        if (lastUpdate !== null && at - lastUpdate.atMs < updateEveryMs) { counts.throttled += 1; return undefined; }
        lastUpdate = { message: null, atMs: at };
      }
      if (depth >= maxQueueDepth && !NEVER_DROPPED.has(event)) {
        counts.dropped += 1;
        droppedByHook[event] = (droppedByHook[event] ?? 0) + 1;
        return event === "session_shutdown" ? shutdownWait() : undefined;
      }
      counts.dispatched += 1;
      const snap = readAction(ctx);
      const { event: ev, entry } = shadowEvent(event, e);
      const sctx = hookCtx(ctx);
      enqueue(async () => {
        const lagMs = Math.max(0, now() - at);
        if (lagMs > counts.maxLagMs) counts.maxLagMs = lagMs;
        await als.run({ hook: event, lagMs, inForce: snap, atMs: at }, async () => {
          const r = await handler(ev, sctx);
          if (entry !== null) {
            const field = COPIED[event]!;
            const after = snapshot(entry.event[field]);
            if (after !== entry.snap) { entry.snap = after; suppress(detail(MUTATION_CALL[event]!, event)); }
          }
          if (r !== undefined && r !== null) {
            const block = event === "tool_call" && isObj(r) && r.block === true;
            suppress(detail(block ? "tool_call_block" : "hook_result", event, { resultKeys: keysOf(r) }));
          }
        });
      });
      if (event === "session_shutdown") return shutdownWait();
      return undefined;
    });
  };

  const virtualSetModel = async (model: unknown): Promise<boolean> => {
    const m = model as { provider?: string; id?: string } | undefined;
    suppress(detail("set_model", hookName(), { target: m?.provider !== undefined && m.id !== undefined ? `${m.provider}/${m.id}`.slice(0, 200) : null }));
    const previousModel = virtualModel !== undefined ? virtualModel : (() => { try { return lastCtx?.model; } catch { return undefined; } })();
    virtualModel = model;
    await replay("model_select", { type: "model_select", model, previousModel, source: "set" });
    return true;
  };
  const virtualSetThinking = (level: unknown): void => {
    suppress(detail("set_thinking_level", hookName(), { target: typeof level === "string" ? level.slice(0, 200) : null }));
    const previousLevel = virtualEffort ?? (() => { try { return lastCtx?.thinkingLevel; } catch { return undefined; } })();
    virtualEffort = typeof level === "string" ? level : virtualEffort;
    void replay("thinking_level_select", { type: "thinking_level_select", level, previousLevel });
  };

  const facadePi = new Proxy(real, {
    get(target, p) {
      if (p === "on") return on;
      if (p === "registerCommand" && typeof target.registerCommand === "function") {
        return (name: string, opts: Record<string, unknown>) => target.registerCommand(name, {
          ...opts,
          handler: (args: unknown, ctx: unknown) => (opts.handler as Handler)(args, options.isShadow() ? commandCtx(ctx) : ctx),
        });
      }
      const shadow = options.isShadow();
      if (shadow) {
        switch (p) {
          case "setModel": return virtualSetModel;
          case "setThinkingLevel": return virtualSetThinking;
          case "getThinkingLevel": return () => virtualEffort ?? target.getThinkingLevel();
          case "sendMessage": return (message: unknown, o?: unknown) => {
            const m = isObj(message) ? message : {};
            const oo = isObj(o) ? o : {};
            suppress(detail("send_message", hookName(), { customType: typeof m.customType === "string" ? m.customType.slice(0, 200) : null,
              deliverAs: typeof oo.deliverAs === "string" ? oo.deliverAs.slice(0, 32) : null, triggerTurn: typeof oo.triggerTurn === "boolean" ? oo.triggerTurn : null }));
            return Promise.resolve();
          };
          case "sendUserMessage": return (_content: unknown, o?: unknown) => {
            const oo = isObj(o) ? o : {};
            suppress(detail("send_user_message", hookName(), { deliverAs: typeof oo.deliverAs === "string" ? oo.deliverAs.slice(0, 32) : null }));
            return Promise.resolve();
          };
          case "appendEntry": case "setSessionName": case "setLabel": case "setActiveTools":
            return () => drop(String(p));
          default: break;
        }
      }
      const v = Reflect.get(target, p, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });

  return {
    pi: facadePi,
    inForce: () => readAction(lastCtx),
    realAction: () => { const t = als.getStore(); return t !== undefined ? t.inForce : readAction(lastCtx); },
    virtualAction: () => {
      if (virtualModel === undefined && virtualEffort === undefined) return null;
      const real = als.getStore()?.inForce ?? readAction(lastCtx);
      const m = (virtualModel ?? (real === undefined ? undefined : { provider: real.providerId, id: real.modelId })) as { provider?: unknown; id?: unknown } | undefined;
      const e = virtualEffort ?? real?.effort;
      return typeof m?.provider === "string" && typeof m.id === "string" && typeof e === "string" ? { providerId: m.provider, modelId: m.id, effort: e as ExactAction["effort"] } : null;
    },
    task: () => als.getStore() ?? null,
    drain,
    shutdownRemainingMs: () => (options.isShadow() && shutdownDeadline !== null ? Math.max(0, shutdownDeadline - now()) : null),
    setStatus: (text: string) => { statusShown = true; try { lastCtx?.ui?.setStatus?.(SHADOW_STATUS_KEY, text); } catch { /* best effort */ } },
    stats: () => ({ ...counts, droppedByHook: { ...droppedByHook }, suppressed: { ...suppressedCounts }, droppedSilently: { ...dropped } }),
  };
}

/**
 * The shadow stamp of one decision row: `row.shadow` (schema, applied false, source, hook, queue lag, the router's own
 * applied evidence) and `actions.applied` = the action Phi kept in force (readback; unknown when unreadable). Rows the
 * shadow writes itself (shadow_suppressed) and cold-point rows keep their action triple.
 */
export function stampShadow<R extends { readonly kind: string }>(row: R, s: { readonly source: ShadowSource; readonly task: ShadowTaskInfo | null; readonly inForce: ExactAction | undefined; readonly virtual: ExactAction | null; readonly extra?: Readonly<Record<string, unknown>> | undefined }): R & { readonly shadow: ShadowStamp } {
  const ctl = (row as { control?: unknown }).control;
  const ownTriple = row.kind === "control" && (ctl === SHADOW_SUPPRESSED_CONTROL || ctl === SHADOW_RECORD_CONTROL || ctl === SHADOW_QUEUE_STATS_CONTROL || ctl === COLDPOINT_SHADOW_CONTROL || ctl === COLDPOINT_SHADOW_INVALID_CONTROL);
  const acts = (row as { actions?: { applied?: unknown } }).actions;
  const same = (a: ExactAction, b: ExactAction) => a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort;
  const diverged = s.virtual !== null && (s.inForce === undefined || !same(s.virtual, s.inForce));
  // Serving-row labels (serving-phi.ts ServingShadowMeta): only the declared keys, only on serving rows.
  const e = row.kind === "serving" && s.extra !== undefined ? s.extra : {};
  const labels = Object.fromEntries((["issuingVirtual", "basis", "counterfactual", "unchanged"] as const).filter((k) => e[k] !== undefined).map((k) => [k, e[k]]));
  const base = { schema: SHADOW_SCHEMA, applied: false as const, source: s.source, hook: s.task?.hook ?? null, lagMs: s.task?.lagMs ?? null,
    diverged, virtual: diverged ? s.virtual : null, ...labels };
  if (acts === undefined || ownTriple) return { ...row, shadow: { ...base, routerApplied: null } };
  const applied = s.inForce !== undefined
    ? known(s.inForce, "shadow: the router applied nothing; Phi readback of the action in force")
    : unknownEvidence("shadow: the router applied nothing; the action in force was unreadable");
  return { ...row, actions: { ...acts, applied }, shadow: { ...base, routerApplied: acts.applied ?? null } };
}
