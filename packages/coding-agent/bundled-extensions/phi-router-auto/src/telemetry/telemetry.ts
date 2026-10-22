/**
 * Router telemetry runtime: per-session prompt / feedback events into the local spool (spool.ts) and a background uploader
 * (router-telemetry contract v1). Guarantees:
 *  - never blocks a turn: prompt() / served() / turnEnd() / feedback() do bookkeeping only; redaction (redact.ts, bounded
 *    chunks, one per event-loop turn) and the file append run afterwards, in order; uploads run on unref'd timers; only
 *    shutdown() awaits the network, under a short cap, and not at all while uploads are backing off;
 *  - never throws into the caller (every entry point catches);
 *  - deletes an event only after a 200 that accepted it or counted it a duplicate; a `store_failed` rejection is retried
 *    (STORE_RETRIES attempts, then dropped with a counter); any other rejected or too-large event is held locally (never
 *    re-sent); network errors, 429 and 5xx keep everything and back off exponentially;
 *  - 401 / 403 stop uploads and new events with one notice, until a new login (the config is re-read at each event);
 *  - never logs prompt or feedback text, or the token.
 * Active only when telemetryGate (config.ts) is on: the session marker, a token, no PHIR_TELEMETRY=off, and on the flag path
 * (requireConsent) the phir installer's recorded consent.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { redactOptions as jevRedactOptions } from "../layers/jev/egress-hygiene.ts";
import type { RedactOptions } from "../layers/jev/redact.ts";
import {
  LEGACY_TELEMETRY_CONSENT, normalizeUrl, readTelemetryConfig, TELEMETRY_SESSION_ENV, telemetryConfigPath, telemetryGate, telemetryStateDir, type TelemetryConfig, type TelemetryGate,
} from "./config.ts";
import {
  batchLines, envelopeOf, FEEDBACK_MAX_CHARS, PROMPT_MAX_CHARS, type FeedbackEvent, type PromptEvent, type TelemetryAction, type TelemetryClientInfo, type TelemetryRoute,
} from "./events.ts";
import { defaultFetch, postEvents, type FetchLike } from "./http.ts";
import { redactTelemetryText, type TelemetryText } from "./redact.ts";
import { Spool, type Claimed } from "./spool.ts";

type Env = Readonly<Record<string, string | undefined>>;
export type TelemetryNotifier = (message: string, level: "info" | "warning") => void;

export interface PhirTelemetryOptions {
  readonly env?: Env;
  readonly configPath?: string;
  readonly stateDir?: string;
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  readonly uuid?: () => string;
  readonly pidAlive?: (pid: number) => boolean;
  /** Upload cadence while events are pending (default 60 s). */
  readonly intervalMs?: number;
  /** First upload after a session start (default 0). */
  readonly startDelayMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  /** Cap on the best-effort upload at shutdown (default 1.5 s). */
  readonly shutdownCapMs?: number;
  readonly requestTimeoutMs?: number;
  /** A prompt waits this long for its served model before it is spooled with served unknown (default 30 s). */
  readonly servedWaitMs?: number;
  readonly capBytes?: number;
  readonly phirVersion?: () => Promise<string>;
  /** Base redaction options (default: the Jev real-session options); the token is always added as a literal. */
  readonly redactOptions?: () => RedactOptions;
  readonly diag?: (event: string, data: Record<string, unknown>) => void;
  /** The session marker was present (PHIR_TELEMETRY_SESSION=1); default false: nothing is collected. */
  readonly marker?: boolean;
  /** Also require the phir installer's recorded consent (default true: the flag path). /auto sessions pass false. */
  readonly requireConsent?: boolean;
  /** Spool append primitive (tests); default fs/promises appendFile. */
  readonly appendFile?: (path: string, data: string) => Promise<void>;
}

/** Collector rejection reason that is retried (a transient store error), up to this many attempts in total. */
export const STORE_FAILED = "store_failed";
export const STORE_RETRIES = 5;

/** Gateway observation of the call that answered a prompt (served-identity.ts ServedObservation + the Phi provider called). */
export interface ServedNote {
  readonly provider: string | null;
  readonly modelGroup: string | null;
  readonly upstreamModel: string | null;
  readonly gatewayFallback: boolean | "unknown";
}

interface Pending {
  readonly base: Omit<PromptEvent, "prompt_text" | "redaction" | "route">;
  readonly route: TelemetryRoute;
  readonly prepared: Promise<TelemetryText>;
  served: { readonly action: TelemetryAction | null; readonly extra: Record<string, unknown> } | undefined;
}

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
let versionMemo: Promise<string> | null = null;
/** Set by a Phi hub bundle entry (scripts/build-hub-bundle.ts) to the short sha it was built from: a bundle has no git. */
const BUNDLE_VERSION = Symbol.for("phi-router.bundle-version.v1");
/** The hub bundle's build sha, else the short git sha of this checkout, else "unknown"; computed once, off the turn path. */
export function checkoutVersion(): Promise<string> {
  const bundled = (): string => {
    const v = (globalThis as Record<symbol, unknown>)[BUNDLE_VERSION];
    return typeof v === "string" && /^[0-9a-f]{4,40}$/.test(v) ? v : "unknown";
  };
  return versionMemo ??= new Promise((resolve) => {
    if (bundled() !== "unknown") { resolve(bundled()); return; } // a bundle may sit inside an unrelated git tree (dotfiles)
    try {
      execFile("git", ["-C", REPO_ROOT, "rev-parse", "--short", "HEAD"], { timeout: 2_000 }, (err, out) => {
        const v = String(out ?? "").trim();
        resolve(err === null && /^[0-9a-f]{4,40}$/.test(v) ? v : bundled());
      });
    } catch { resolve(bundled()); }
  });
}

type SendResult = { remaining: string[]; held: string[]; stop: "none" | "transient" | "auth" | "malformed"; accepted: number; duplicates: number; rejected: number; batches: number; status: string };

export class PhirTelemetry {
  readonly spool: Spool;
  private readonly o: PhirTelemetryOptions;
  private readonly env: Env;
  private readonly configPath: string;
  private readonly f: FetchLike;
  private readonly now: () => number;
  private readonly uuid: () => string;
  private cfg: TelemetryConfig | null = null;
  private g: TelemetryGate = { active: false, why: "not loaded" };
  private arm = "unknown";
  private session: string | null = null;
  private lastTurn: string | null = null;
  private pending: Pending | null = null;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private notifier: TelemetryNotifier | null = null;
  private authStoppedToken: string | null = null;
  private authNoticed = false;
  private malformedStop = false;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private delay: number | null = null;
  private ticking: Promise<void> | null = null;
  private claimed: Claimed[] = [];
  private abort = new AbortController();
  /** Set when shutdown hit its cap: no upload pass starts until the next session start. */
  private closing = false;
  /** Event building (redaction, then append), in arrival order. */
  private chain: Promise<void> = Promise.resolve();
  /** Set while /auto telemetry delete runs: no event is spooled and no upload pass starts. */
  private paused = false;

  constructor(o: PhirTelemetryOptions = {}) {
    this.o = o;
    this.env = o.env ?? process.env;
    this.configPath = o.configPath ?? telemetryConfigPath(this.env);
    this.f = o.fetch ?? defaultFetch;
    this.now = o.now ?? Date.now;
    this.uuid = o.uuid ?? randomUUID;
    this.spool = new Spool({ dir: o.stateDir ?? telemetryStateDir(this.env), ...(o.capBytes === undefined ? {} : { capBytes: o.capBytes }),
      now: this.now, ...(o.pidAlive === undefined ? {} : { pidAlive: o.pidAlive }), ...(o.appendFile === undefined ? {} : { appendFile: o.appendFile }) });
  }

  private diag(event: string, data: Record<string, unknown> = {}): void {
    try { (this.diagFn ?? this.o.diag)?.(event, data); } catch { /* diagnostics are best effort */ }
  }
  private diagFn: ((event: string, data: Record<string, unknown>) => void) | null = null;
  /** Route diagnostics (counts and codes only) to the host's record (the process instance outlives an extension reload). */
  setDiag(fn: ((event: string, data: Record<string, unknown>) => void) | null): void { this.diagFn = fn; }

  get gate(): TelemetryGate { return this.g; }
  get active(): boolean { return this.g.active; }
  sessionId(): string | null { return this.session; }
  lastTurnId(): string | null { return this.lastTurn; }
  nextDelayMs(): number | null { return this.delay; }
  setNotifier(n: TelemetryNotifier | null): void { this.notifier = n; }

  /** Re-read the config and the env switch (session start); a changed token clears an auth stop. */
  refresh(): TelemetryGate {
    try {
      this.cfg = readTelemetryConfig(this.configPath);
      this.g = telemetryGate(this.env, this.cfg, this.o.marker === true, this.o.requireConsent !== false);
      if (this.authStoppedToken !== null && this.cfg?.token !== this.authStoppedToken) { this.authStoppedToken = null; this.authNoticed = false; }
    } catch {
      this.g = { active: false, why: "telemetry config unreadable" };
    }
    return this.g;
  }

  /** A new Phi session: new session id, the previous session's pending prompt spooled, an upload soon. */
  sessionStart(arm: string): void {
    try {
      this.finalize();
      this.refresh();
      this.closing = false;
      this.arm = arm;
      this.session = this.uuid();
      this.lastTurn = null;
      this.diag("telemetry_session", { active: this.g.active, why: this.g.why });
      if (this.g.active && this.authStoppedToken === null && !this.malformedStop) this.schedule(this.o.startDelayMs ?? 0);
    } catch { /* never reaches Phi */ }
  }

  /** Re-read the config (a logout or a new login in another shell) and say whether an event may be spooled now. */
  private canSpool(): boolean {
    this.refresh();
    return !this.paused && this.g.active && this.session !== null && this.authStoppedToken === null;
  }

  /**
   * A message the user typed that reached the model (or was delivered into a running agent): `text` is the typed text;
   * `withheld` replaces it with a marker (the typed text was not observable). Redaction runs after the hook returns.
   */
  prompt(p: { readonly turnId: string; readonly text: string; readonly route: TelemetryRoute; readonly withheld?: string }): void {
    try {
      if (!this.canSpool()) return;
      this.finalize();
      const text = typeof p.text === "string" ? p.text : "";
      const prepared: Promise<TelemetryText> = p.withheld !== undefined
        ? Promise.resolve({ text: p.withheld, redaction: { applied: false, replacements: 0 }, truncated: 0, withheld: true })
        : new Promise<void>((r) => setImmediate(r)).then(() => this.redact(text, PROMPT_MAX_CHARS));
      prepared.catch(() => undefined);
      const pending: Pending = { base: { kind: "prompt", event_id: this.uuid(), ts: new Date(this.now()).toISOString(), session_id: this.session!, turn_id: p.turnId },
        route: p.route, prepared, served: undefined };
      this.pending = pending;
      this.lastTurn = p.turnId;
      const t = setTimeout(() => { if (this.pending === pending) this.finalize(); }, this.o.servedWaitMs ?? 30_000);
      t.unref?.();
      this.pendingTimer = t;
    } catch { /* never reaches Phi */ }
  }

  /** The first provider response of the pending prompt's turn (gateway headers); null = no routing header. */
  served(s: ServedNote | null): void {
    try {
      const p = this.pending;
      if (p === null || p.served !== undefined) return;
      p.served = s === null || s.modelGroup === null ? { action: null, extra: {} }
        : { action: { provider: s.provider ?? "unknown", model: s.modelGroup, effort: "unknown" }, extra: { served_upstream: s.upstreamModel, gateway_fallback: s.gatewayFallback } };
      this.finalize();
    } catch { /* never reaches Phi */ }
  }

  /** The agent run ended: a prompt still waiting for its served model is spooled as is. */
  turnEnd(): void {
    try { this.finalize(); } catch { /* never reaches Phi */ }
  }

  /** A /rf or /router good|bad: one event tied to the last prompt of this session (redacted and spooled in order). */
  feedback(f: { readonly rating: "good" | "bad" | null; readonly text: string }): { readonly sent: boolean; readonly why: string } {
    try {
      if (!this.canSpool()) return { sent: false, why: this.authStoppedToken !== null ? "the collector rejected this login; run /auto telemetry login" : this.g.why };
      this.finalize();
      const base = { kind: "feedback" as const, event_id: this.uuid(), ts: new Date(this.now()).toISOString(), session_id: this.session!, turn_id: this.lastTurn,
        rating: f.rating === "good" || f.rating === "bad" ? f.rating : null };
      const text = typeof f.text === "string" ? f.text : "";
      this.enqueue(async () => {
        const r = await this.redact(text, FEEDBACK_MAX_CHARS);
        const e: FeedbackEvent = { ...base, text: r.text };
        this.append(e);
      });
      return { sent: true, why: "on" };
    } catch {
      return { sent: false, why: "internal error" };
    }
  }

  private enqueue(job: () => Promise<void>): void {
    this.chain = this.chain.then(job).catch(() => this.diag("telemetry_event_error", {}));
  }

  private redact(text: string, max: number): Promise<TelemetryText> {
    const base = this.o.redactOptions?.() ?? jevRedactOptions(this.env);
    const token = this.cfg?.token;
    return redactTelemetryText(text, max, { ...base, literals: [...(base.literals ?? []), ...(token === undefined ? [] : [token])] });
  }

  /** Spool the pending prompt (served as observed, else null), after its redaction, in order. */
  private finalize(): void {
    const p = this.pending;
    if (p === null) return;
    this.pending = null;
    if (this.pendingTimer !== null) { clearTimeout(this.pendingTimer); this.pendingTimer = null; }
    const served = p.served;
    this.enqueue(async () => {
      const r = await p.prepared;
      const route: TelemetryRoute = { ...p.route, served: served?.action ?? null, ...(served?.extra ?? {}) };
      const e: PromptEvent = { ...p.base, prompt_text: r.text, redaction: r.redaction, route };
      this.append(e);
      if (r.withheld) this.diag("telemetry_withheld", { kind: "prompt" });
    });
  }

  private append(e: object): void {
    this.spool.append(e);
    if (this.timer === null && this.authStoppedToken === null && !this.malformedStop) this.schedule(this.o.intervalMs ?? 60_000);
  }

  private schedule(ms: number | null): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    this.delay = ms;
    if (ms === null) return;
    const t = setTimeout(() => { this.timer = null; this.delay = null; void this.tick(); }, ms);
    t.unref?.();
    this.timer = t;
  }

  /** Spool the pending prompt and wait until every event is built and appended. */
  async flush(): Promise<void> {
    try { this.finalize(); } catch { /* best effort */ }
    await this.chain;
    await this.spool.flush();
  }

  /** One upload pass (single flight). */
  tick(): Promise<void> {
    if (this.ticking !== null) return this.ticking;
    if (this.paused) return Promise.resolve();
    const t = this.runTick().catch((e: unknown) => {
      this.diag("telemetry_tick_error", { error: String((e as Error)?.name ?? "error") });
      this.failures += 1;
      this.schedule(this.backoff());
    }).finally(() => { this.ticking = null; });
    this.ticking = t;
    return t;
  }

  private backoff(): number {
    const base = this.o.backoffBaseMs ?? 30_000, max = this.o.backoffMaxMs ?? 30 * 60_000;
    return Math.min(max, base * 2 ** Math.max(0, this.failures - 1));
  }

  private async runTick(): Promise<void> {
    const cfg = this.cfg;
    if (!this.g.active || cfg === null || cfg.token === undefined || cfg.url === undefined || cfg.install_id === undefined) { this.schedule(null); return; }
    if (this.authStoppedToken !== null || this.malformedStop || this.closing) { this.schedule(null); return; }
    await this.spool.seal();
    await this.spool.adoptOrphans();
    await this.spool.enforceCap();
    const claimed = await this.spool.claim();
    this.claimed = claimed;
    const client: TelemetryClientInfo = { phir_version: await (this.o.phirVersion ?? checkoutVersion)().catch(() => "unknown"), arm: this.arm, install_id: cfg.install_id, disclosure: this.o.requireConsent === false ? "none" : LEGACY_TELEMETRY_CONSENT.disclosure };
    let stop: SendResult["stop"] = "none";
    const tot = { accepted: 0, duplicates: 0, rejected: 0, held: 0, batches: 0, status: "none" };
    // Claims settled this tick; any other (hold or finish threw, e.g. a full disk) goes back as ready in `finally`, since
    // claim() takes only ready files and adoptOrphans() skips this live process's work files.
    const settled = new Set<(typeof claimed)[number]>();
    try {
      for (const c of claimed) {
        if (stop !== "none" || this.paused) { await this.spool.release(c); settled.add(c); continue; }
        const r = await this.send(normalizeUrl(cfg.url), cfg.token, client, c.lines);
        await this.spool.hold(r.held);
        await this.spool.finish(c, r.remaining);
        settled.add(c);
        stop = r.stop;
        tot.accepted += r.accepted; tot.duplicates += r.duplicates; tot.rejected += r.rejected; tot.held += r.held.length; tot.batches += r.batches; tot.status = r.status;
      }
    } finally {
      for (const c of claimed) if (!settled.has(c)) await this.spool.release(c).catch(() => undefined);
      this.claimed = [];
    }
    if (tot.batches > 0) {
      this.diag("telemetry_upload", { ...tot, stop });
      await this.spool.bumpStats({ lastUpload: { at: new Date(this.now()).toISOString(), result: stop === "none" ? "ok" : stop, accepted: tot.accepted, duplicates: tot.duplicates, rejected: tot.rejected } }).catch(() => undefined);
    }
    if (stop === "auth") {
      this.authStoppedToken = cfg.token;
      this.schedule(null);
      if (!this.authNoticed) {
        this.authNoticed = true;
        this.notify(`router telemetry: the collector rejected this login (${tot.status}); uploads are paused and events stay on this machine. Run /auto telemetry login, then start a new session (/new).`, "warning");
      }
      return;
    }
    if (stop === "malformed") { this.malformedStop = true; this.schedule(null); return; }
    if (stop === "transient") { this.failures += 1; this.schedule(this.backoff()); return; }
    this.failures = 0;
    const more = this.spool.unsealed > 0 || (await this.spool.pending()).events > 0;
    this.schedule(more ? this.o.intervalMs ?? 60_000 : null);
  }

  private notify(m: string, level: "info" | "warning"): void {
    try { this.notifier?.(m, level); } catch { /* UI best effort */ }
  }

  private async post(base: string, token: string, body: string) {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    const shared = this.abort.signal;
    if (shared.aborted) ctl.abort(); else shared.addEventListener("abort", onAbort, { once: true });
    const t = setTimeout(() => ctl.abort(), this.o.requestTimeoutMs ?? 15_000);
    t.unref?.();
    try { return await postEvents(this.f, base, token, body, ctl.signal); } finally { clearTimeout(t); shared.removeEventListener("abort", onAbort); }
  }

  /**
   * Send one claimed file's lines in batches; returns what remains to retry and what is held locally. A spool line may carry
   * `_attempts` (store_failed retries so far); it is never sent.
   */
  private async send(base: string, token: string, client: TelemetryClientInfo, lines: readonly string[]): Promise<SendResult> {
    const out: SendResult = { remaining: [], held: [], stop: "none", accepted: 0, duplicates: 0, rejected: 0, batches: 0, status: "none" };
    const spoolLine = new Map<string, { line: string; attempts: number; id: string }>();
    const wire: string[] = [];
    for (const line of lines) {
      let ev: Record<string, unknown>;
      try { ev = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      const attempts = typeof ev._attempts === "number" ? ev._attempts : 0;
      delete ev._attempts;
      const w = JSON.stringify(ev);
      spoolLine.set(w, { line, attempts, id: String(ev.event_id) });
      wire.push(w);
    }
    const back = (ws: readonly string[]): string[] => ws.map((w) => spoolLine.get(w)?.line ?? w);
    const { batches, oversize } = batchLines(client, wire);
    out.held.push(...back(oversize));
    const queue: string[][] = [...batches];
    let storeDropped = 0;
    while (queue.length > 0) {
      const batch = queue.shift()!;
      if (out.stop !== "none" || this.paused) { out.remaining.push(...back(batch)); continue; }
      out.batches += 1;
      const r = await this.post(base, token, envelopeOf(client, batch));
      if (r.kind === "ok") {
        out.status = "HTTP 200";
        const why = new Map(r.rejected.map((x) => [x.event_id, x.reason] as const));
        const rejected = batch.filter((w) => why.has(spoolLine.get(w)?.id ?? ""));
        if (r.accepted + r.duplicates + rejected.length !== batch.length) {
          this.diag("telemetry_count_mismatch", { sent: batch.length, accepted: r.accepted, duplicates: r.duplicates, rejected: r.rejected.length });
          out.remaining.push(...back(batch));
          out.stop = "transient";
          continue;
        }
        for (const w of rejected) {
          const m = spoolLine.get(w)!;
          if (why.get(m.id) !== STORE_FAILED) { out.held.push(m.line); continue; }
          if (m.attempts + 1 >= STORE_RETRIES) { storeDropped += 1; continue; }
          out.remaining.push(JSON.stringify({ ...(JSON.parse(w) as object), _attempts: m.attempts + 1 }));
        }
        out.accepted += r.accepted; out.duplicates += r.duplicates; out.rejected += rejected.length;
        if (r.rejected.length > 0) this.diag("telemetry_rejected", { reasons: [...new Set(r.rejected.map((x) => x.reason))].slice(0, 5) });
      } else if (r.kind === "too_large") {
        out.status = "HTTP 413";
        if (batch.length === 1) { out.held.push(...back(batch)); continue; }
        const h = Math.floor(batch.length / 2);
        queue.unshift(batch.slice(0, h), batch.slice(h));
      } else {
        out.remaining.push(...back(batch));
        out.stop = r.kind === "auth" ? "auth" : r.kind === "malformed" ? "malformed" : "transient";
        out.status = r.kind === "transient" ? (r.status === null ? r.why : `HTTP ${r.status}`) : `HTTP ${r.status}`;
        if (r.kind === "malformed") this.diag("telemetry_malformed", { status: r.status });
      }
    }
    if (storeDropped > 0) {
      this.diag("telemetry_store_failed_dropped", { events: storeDropped });
      await this.spool.bumpStats({ storeFailedDropped: storeDropped }).catch(() => undefined);
    }
    return out;
  }

  /**
   * Shutdown: spool the pending prompt and wait until every queued event is on disk (local appends, never capped, so Phi
   * exiting next cannot lose them); then one best-effort upload pass, abandoned at the cap (events stay in the spool).
   */
  async shutdown(): Promise<void> {
    try {
      await this.flush();
      if (!this.g.active) { this.schedule(null); return; }
      // Backing off (offline, VPN off, collector down): exit at once; the events wait in the spool.
      if (this.failures > 0) { this.diag("telemetry_shutdown", { result: "skipped_backoff" }); this.schedule(null); return; }
      const capMs = this.o.shutdownCapMs ?? 1_500;
      let capTimer: ReturnType<typeof setTimeout> | null = null;
      const cap = new Promise<"cap">((r) => { capTimer = setTimeout(() => r("cap"), capMs); });
      const work = (async () => {
        if (this.ticking !== null) await this.ticking;
        await this.tick();
        return "done" as const;
      })().catch(() => "done" as const);
      const won = await Promise.race([work, cap]);
      if (capTimer !== null) clearTimeout(capTimer);
      if (won === "cap") {
        this.closing = true;
        this.abort.abort();
        this.abort = new AbortController();
        for (const c of this.claimed) this.spool.releaseSync(c);
        this.diag("telemetry_shutdown", { result: "cap" });
      } else {
        this.diag("telemetry_shutdown", { result: "done" });
      }
      this.schedule(null);
    } catch { /* never reaches Phi */ }
  }

  /**
   * Before /auto telemetry delete clears the spool and deletes the server copy: drop the prompt not yet spooled, stop new
   * events and upload passes, and wait for queued appends and for an upload pass in flight (it stops after its current
   * request), so nothing deleted is written back afterwards. Both stay stopped until the returned resume runs.
   */
  async pauseForDelete(): Promise<() => void> {
    this.paused = true;
    this.schedule(null);
    this.pending = null;
    if (this.pendingTimer !== null) { clearTimeout(this.pendingTimer); this.pendingTimer = null; }
    await this.chain;
    await this.spool.flush();
    if (this.ticking !== null) await this.ticking;
    return () => { this.paused = false; };
  }

  /** Stop timers (tests; the process exits anyway since every timer is unref'd). */
  dispose(): void {
    this.schedule(null);
    if (this.pendingTimer !== null) { clearTimeout(this.pendingTimer); this.pendingTimer = null; }
  }
}

export function createPhirTelemetry(o: PhirTelemetryOptions = {}): PhirTelemetry {
  return new PhirTelemetry(o);
}

/** One instance per process (survives an extension /reload, which re-evaluates the module). */
const HOLDER = Symbol.for("phi-router.telemetry.v1");
/**
 * The process instance. The phir marker (PHIR_TELEMETRY_SESSION=1) is read when it is first created and deleted from the
 * environment on every call, before any tool runs (Phi's bash tool and sub-agents copy process.env at spawn).
 */
export function phirTelemetryForProcess(env: Record<string, string | undefined> = process.env, o: { readonly requireConsent?: boolean } = {}): PhirTelemetry {
  const marker = env[TELEMETRY_SESSION_ENV] === "1";
  delete env[TELEMETRY_SESSION_ENV];
  const g = globalThis as Record<symbol, unknown>;
  const cur = g[HOLDER];
  if (cur instanceof Object && typeof (cur as PhirTelemetry).prompt === "function") return cur as PhirTelemetry;
  const t = createPhirTelemetry({ marker, ...(o.requireConsent === undefined ? {} : { requireConsent: o.requireConsent }) });
  g[HOLDER] = t;
  return t;
}
