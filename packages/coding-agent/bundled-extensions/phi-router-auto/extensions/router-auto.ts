/**
 * `/auto`: router v7 for plain Phi, per user (the only user path since phir was retired, 2026-10-20). This file is the
 * package entry (package.json pi.extensions). It registers /auto and nothing else until the user has turned it on
 * (src/auto/state.ts); the router itself (router-v7.ts, router v7 alone) is imported only then. The flag path
 * (benchmark harnesses, an old phir alias) always wins: with the gate flag on the command line this file only registers
 * /auto. Telemetry is always on in /auto sessions (user decision 2026-10-20); it collects once the user is logged in.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  autoConfigPath, autoDecision, AUTO_SCHEMA, checkJevKeyFile, currentJevConsent, jevConsentCurrent, readAutoState, writeAutoState,
  type AutoDecision, type AutoState,
} from "../src/auto/state.ts";
import { hideJevKeyFromEnvironment, JEV_KEY_ENV_NAME, JEV_KEY_FILE_ENV, resolveJevApiKey, revokeJevKeyForProcess } from "../src/layers/jev/api-key.ts";
import { JEV_DISCLOSURE, JEV_DISCLOSURE_VERSION } from "../src/layers/jev/disclosure.ts";
import { runCli, type CliIo } from "../src/telemetry/cli.ts";
import { readTelemetryConfig, telemetryConfigPath, telemetryGate, telemetryStateDir, TELEMETRY_SESSION_ENV } from "../src/telemetry/config.ts";
import { Spool, type DeleteTarget } from "../src/telemetry/spool.ts";
import { phirTelemetryForProcess, type PhirTelemetry } from "../src/telemetry/telemetry.ts";
import { EFFORT_LEVELS } from "../src/contracts/core.ts";
import type { RouterV7OperatorControls } from "../src/router-v7/state-types.ts";

/** The router's flag names (router-v7.ts GATE_FLAG, PARAMS_FLAG, ROUTER_V41_DECISIONS_FLAG; a test pins them). */
export const AUTO_GATE_FLAGS = Object.freeze({
  gate: "router-continuity-boundary-gate",
  params: "router-continuity-params",
  decisions: "router-v41-decisions-jsonl",
});
export const AUTO_PARAMS_PATH = fileURLToPath(new URL("../eval/tau2/continuity/params-v7.json", import.meta.url));
export const AUTO_DECISIONS_PATH = join(homedir(), ".local", "state", "phi-router", "v7", "decisions.jsonl");
/** Phi reads both at each failure (SettingsManager), so setting them at load keeps Phi's own reroute from moving the model. */
export const AUTO_FALLBACK_ENV = Object.freeze({ PI_ERROR_FALLBACK_CHAIN: "off", PI_REFUSAL_FALLBACK_CHAIN: "off" });
/** router-v7.ts ROUTER_V7_PROCESS_KEY (not imported: the router loads only when /auto is on; a test pins it). */
export const AUTO_ROUTER_PROCESS_KEY = Symbol.for("phi-router.router-v7.process-v1");
const TELEMETRY_HOLDER = Symbol.for("phi-router.telemetry.v1");
const AUTO_PROCESS_KEY = Symbol.for("phi-router.auto.process-v1");

const USAGE = "/auto on | off | status | key [<path to env file> | none] | telemetry status|login|delete | report";
/** Said before `/auto on` asks for the typed yes: telemetry needs no agreement, but it is never silent. */
export const AUTO_TELEMETRY_NOTICE = "Telemetry is always on with /auto: what you type (redacted the same way), the router's pick and the model that answered, and /rf and /router good|bad notes upload to router-telemetry.apps.exowatt.com, an internal Exowatt app on the VPN. Nothing is collected until you log in (started for you below). /auto telemetry status|login|delete manage it.";

/** Process-wide /auto facts (an extension instance is re-created at /new, /resume and /reload). */
interface AutoProcess {
  /** The decision of the latest extension load in this process. */
  decision: AutoDecision | null;
  readiness?: "pending" | "running" | "disabled";
  /** Fallback env values before /auto set them (restored when a later load is not active). */
  savedFallbackEnv: Record<string, string | undefined> | null;
  /**
   * The saved key file when /auto first started the router in this process (absent: not started yet). The router's Jev
   * clients and the kept key live for the process, so a later key file change cannot be swapped in.
   */
  keyFileAtStart?: string | null;
  /** Set once the key file changed after that start: Jev is off for the rest of the process (src/layers/jev/api-key.ts). */
  keyRevoked?: boolean;
}

export interface RouterAutoOptions {
  readonly env?: Record<string, string | undefined>;
  readonly argv?: readonly string[];
  readonly now?: () => number;
  /**
   * Installs the router on the flag facade (tests); default: lazy import of router-v7.ts. The router
   * calls `onRouterReady` at each session start: true once the router runs, false when it disabled itself (plain Phi).
   */
  readonly installGate?: (pi: ExtensionAPI, telemetry: PhirTelemetry | null, onRouterReady: (running: boolean) => void) => Promise<void> | void;
  /** The telemetry account commands (tests); default src/telemetry/cli.ts runCli. */
  readonly telemetryCli?: (args: readonly string[], io: CliIo) => Promise<number>;
  /** Telemetry instance for this process (tests); default phirTelemetryForProcess. */
  readonly telemetryForProcess?: (env: Record<string, string | undefined>, o: { readonly requireConsent: boolean }) => PhirTelemetry;
  /** Resolves and hides the Jev key (tests); default hideJevKeyFromEnvironment on `env`. */
  readonly hideKey?: (env: Record<string, string | undefined>) => void;
  /** Turns Jev off for the rest of the process (tests); default revokeJevKeyForProcess. */
  readonly revokeKey?: () => void;
  /** Resolves the kept Jev key (tests); default resolveJevApiKey. */
  readonly resolveJevKey?: () => string;
  /** Writes the local report (tests); default scripts/phir-report.ts writePhirReport (imported on use). */
  readonly writeReport?: () => Promise<{ readonly summary: string; readonly out: string }>;
  readonly processState?: AutoProcess;
}

const processAuto = (): AutoProcess => {
  const g = globalThis as Record<symbol, unknown>;
  return (g[AUTO_PROCESS_KEY] ??= { decision: null, savedFallbackEnv: null }) as AutoProcess;
};

/** `pi` with the three router flags answered from /auto (other router flags unset); flag registration is skipped. */
function flagFacade(pi: ExtensionAPI): ExtensionAPI {
  const flags: Record<string, unknown> = { [AUTO_GATE_FLAGS.gate]: true, [AUTO_GATE_FLAGS.params]: AUTO_PARAMS_PATH, [AUTO_GATE_FLAGS.decisions]: AUTO_DECISIONS_PATH };
  return new Proxy(pi, {
    get(target, prop) {
      if (prop === "getFlag") return (name: string) => (Object.hasOwn(flags, name) ? flags[name] : undefined);
      if (prop === "registerFlag") return () => undefined;
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

const defaultInstallGate = async (pi: ExtensionAPI, telemetry: PhirTelemetry | null, onRouterReady: (running: boolean) => void): Promise<void> => {
  const router = await import("./router-v7.ts");
  router.installRouterV7(pi, { telemetry, onRouterReady });
};

/** Phi's fallback chains off (saving the user's values once); Phi reads them at each failure, so this may come late. */
function fallbackOff(env: Record<string, string | undefined>, proc: AutoProcess): void {
  if (proc.savedFallbackEnv === null) proc.savedFallbackEnv = Object.fromEntries(Object.keys(AUTO_FALLBACK_ENV).map((k) => [k, env[k]]));
  Object.assign(env, AUTO_FALLBACK_ENV);
}

/** The user's own fallback chains back (no-op when /auto never changed them). */
function fallbackRestore(env: Record<string, string | undefined>, proc: AutoProcess): void {
  if (proc.savedFallbackEnv === null) return;
  for (const [k, v] of Object.entries(proc.savedFallbackEnv)) { if (v === undefined) delete env[k]; else env[k] = v; }
  proc.savedFallbackEnv = null;
}

const defaultWriteReport = async (): Promise<{ readonly summary: string; readonly out: string }> => {
  const report = await import("../scripts/phir-report.ts");
  return report.writePhirReport();
};

export async function installRouterAuto(pi: ExtensionAPI, options: RouterAutoOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const proc = options.processState ?? processAuto();
  const configPath = autoConfigPath(env);
  const decision = autoDecision({ argv: options.argv ?? process.argv, env, read: readAutoState(configPath) });
  proc.decision = decision;
  proc.readiness = decision.active ? "pending" : "disabled";

  registerAutoCommand(pi, { env, now, proc, configPath, cli: options.telemetryCli ?? runCli, resolveJevKey: options.resolveJevKey ?? resolveJevApiKey,
    writeReport: options.writeReport ?? defaultWriteReport });

  if (!decision.active) {
    // A later load in the same process after /auto off: give Phi its own fallback chains back.
    fallbackRestore(env, proc);
    return;
  }
  const state = decision.state;
  // Jev key: only the key file /auto recorded (an exported key never shadows it); the key and the path leave the
  // environment before any tool runs. The router's Jev clients and the kept key live for the whole process, so a key
  // file removed, added or changed after the router started here turns Jev off for the rest of the process instead of
  // continuing with the old key (a restart applies the new one).
  if (proc.keyFileAtStart === undefined) proc.keyFileAtStart = state.jevKeyFile;
  else if (proc.keyFileAtStart !== state.jevKeyFile && proc.keyRevoked !== true) {
    (options.revokeKey ?? revokeJevKeyForProcess)();
    proc.keyRevoked = true;
  }
  if (proc.keyRevoked === true) { delete env[JEV_KEY_ENV_NAME]; delete env[JEV_KEY_FILE_ENV]; }
  else if (state.jevKeyFile !== null) { env[JEV_KEY_ENV_NAME] = ""; env[JEV_KEY_FILE_ENV] = state.jevKeyFile; }
  else if (env[JEV_KEY_ENV_NAME] !== undefined || env[JEV_KEY_FILE_ENV] !== undefined) { env[JEV_KEY_ENV_NAME] = ""; env[JEV_KEY_FILE_ENV] = ""; }
  if (env[JEV_KEY_ENV_NAME] !== undefined || env[JEV_KEY_FILE_ENV] !== undefined) (options.hideKey ?? ((e) => { hideJevKeyFromEnvironment(e); }))(env);
  // Telemetry: always a telemetry session, with no consent record needed (it still collects only once logged in).
  const telemetry = (options.telemetryForProcess ?? phirTelemetryForProcess)({ [TELEMETRY_SESSION_ENV]: "1" }, { requireConsent: false });
  // Phi's fallback chains go off only while the router runs: the gate reports each session start, and a session it
  // disabled (params or catalogue unusable: plain Phi) keeps the user's own chains.
  const onRouterReady = (running: boolean): void => {
    proc.readiness = running ? "running" : "disabled";
    if (running) fallbackOff(env, proc); else fallbackRestore(env, proc);
  };
  await (options.installGate ?? defaultInstallGate)(flagFacade(pi), telemetry, onRouterReady);
}

interface CommandDeps {
  readonly env: Record<string, string | undefined>;
  readonly now: () => number;
  readonly proc: AutoProcess;
  readonly configPath: string;
  readonly cli: (args: readonly string[], io: CliIo) => Promise<number>;
  readonly resolveJevKey: () => string;
  readonly writeReport: () => Promise<{ readonly summary: string; readonly out: string }>;
}

const notify = (ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info"): void => {
  try { ctx.ui.notify(text, level); } catch { /* UI is best effort */ }
};

function stateOrNull(configPath: string): AutoState | null {
  const r = readAutoState(configPath);
  return r.kind === "ok" ? r.state : null;
}

function save(deps: CommandDeps, prior: AutoState | null, patch: Partial<Omit<AutoState, "schema" | "updatedAt">>): AutoState {
  const next: AutoState = {
    schema: AUTO_SCHEMA, enabled: prior?.enabled ?? false, jevConsent: prior?.jevConsent ?? null, jevKeyFile: prior?.jevKeyFile ?? null,
    updatedAt: new Date(deps.now()).toISOString(), ...patch,
  };
  writeAutoState(deps.configPath, next);
  return next;
}

/** The account commands' lines as Phi notices, with /auto names for their remedies (they never print the token). */
const cliText = (l: string): string => l.replace(/^phir-telemetry: /, "/auto telemetry: ").replace(/phir-telemetry (login|delete|logout)/g, "/auto telemetry $1");
const cliIo = (deps: CommandDeps, ctx: ExtensionContext, ask?: CliIo["ask"]): CliIo => ({
  env: deps.env, out: (l) => notify(ctx, cliText(l)), err: (l) => notify(ctx, cliText(l), "warning"), ...(ask === undefined ? {} : { ask }),
});

const loggedIn = (deps: CommandDeps): boolean => readTelemetryConfig(telemetryConfigPath(deps.env))?.token !== undefined;

/** Device-flow login in the background (it waits for the browser approval); its lines arrive as notices. */
function startTelemetryLogin(deps: CommandDeps, ctx: ExtensionContext): void {
  notify(ctx, "/auto telemetry: logging in to the internal collector (Exowatt Google login, VPN); approve the code in your browser");
  void deps.cli(["login"], cliIo(deps, ctx)).catch(() => notify(ctx, "/auto telemetry: login did not complete; nothing is collected until you run /auto telemetry login", "warning"));
}

async function askKeyFile(ctx: ExtensionContext): Promise<string | null> {
  const raw = await ctx.ui.input("Path to an env file with your own TYPESAFE_API_KEY= line (empty: no Jev, deterministic routing)", "~/.config/typesafe/env");
  return raw === undefined || raw.trim() === "" ? null : raw;
}

function setKey(deps: CommandDeps, ctx: ExtensionContext, prior: AutoState | null, raw: string): AutoState | null {
  const c = checkJevKeyFile(raw);
  if (!c.ok) { notify(ctx, `/auto key: ${c.why}; key file not changed`, "warning"); return null; }
  if (c.warning !== null) notify(ctx, `/auto key: warning: ${c.warning}`, "warning");
  const s = save(deps, prior, { jevKeyFile: c.path });
  notify(ctx, deps.proc.keyFileAtStart === undefined
    ? "/auto key: key file recorded (the key itself is never shown or copied); it is used from the next session start (/new or restart)"
    : deps.proc.keyRevoked !== true && deps.proc.keyFileAtStart === c.path && deps.resolveJevKey() !== ""
      ? "/auto key: key file recorded (the key itself is never shown or copied); the path is unchanged, so the current Jev key stays in use (a new key in that file is read after you restart Phi)"
      : deps.proc.keyRevoked !== true && deps.resolveJevKey() !== ""
        ? "/auto key: key file recorded (the key itself is never shown or copied); the current Jev key stays in use until the next session start (/new); if /auto sees a changed key-file path then, Jev stays off in this Phi process; restart Phi to use the saved key"
        : "/auto key: key file recorded (the key itself is never shown or copied); Jev is off in this Phi process, so restart Phi to use the saved key");
  return s;
}

async function autoOn(deps: CommandDeps, ctx: ExtensionContext): Promise<void> {
  const prior = stateOrNull(deps.configPath);
  const needJev = !jevConsentCurrent(prior?.jevConsent);
  if (needJev) {
    if (!ctx.hasUI) { notify(ctx, "/auto on needs the interactive Phi terminal to show the Jev disclosure and ask you to agree; nothing changed", "error"); return; }
    notify(ctx, JEV_DISCLOSURE);
    notify(ctx, AUTO_TELEMETRY_NOTICE);
    const answer = await ctx.ui.input(`Type yes to agree to the Jev disclosure ${JEV_DISCLOSURE_VERSION} above and turn on router v7`, "yes");
    if ((answer ?? "").trim().toLowerCase() !== "yes") { notify(ctx, "/auto: not agreed; nothing changed (router v7 stays off)"); return; }
  }
  let state = save(deps, prior, { enabled: true, ...(needJev ? { jevConsent: currentJevConsent(new Date(deps.now())) } : {}) });
  if (state.jevKeyFile === null && ctx.hasUI) {
    const raw = await askKeyFile(ctx);
    if (raw !== null) state = setKey(deps, ctx, state, raw) ?? state;
  }
  if (state.jevKeyFile === null) notify(ctx, "/auto: no Jev key file, so the router uses its deterministic path (no Jev); add one with /auto key <path>", "warning");
  if (!loggedIn(deps)) startTelemetryLogin(deps, ctx);
  notify(ctx, `/auto: on. Router v7 starts at the next session start: run /new (or restart Phi). ${deps.proc.decision?.active === true ? "(already running in this session)" : ""}`.trim());
}

async function telemetryCommand(deps: CommandDeps, ctx: ExtensionContext, arg: string | undefined): Promise<void> {
  if (arg === undefined || arg === "status") { await deps.cli(["status"], cliIo(deps, ctx)); return; }
  if (arg === "login") { startTelemetryLogin(deps, ctx); return; }
  if (arg === "delete") {
    if (!ctx.hasUI) { notify(ctx, "/auto telemetry delete needs the interactive Phi terminal to confirm; nothing deleted", "error"); return; }
    const ask = async (q: string): Promise<string> => (await ctx.ui.input(q.replace(/^phir-telemetry: /, ""), "delete")) ?? "";
    // This process's telemetry (when /auto started it) is paused and drained first, so an upload in flight cannot write
    // deleted events back.
    const holder = (globalThis as Record<symbol, unknown>)[TELEMETRY_HOLDER] as PhirTelemetry | undefined;
    const pauseUploads = typeof holder?.pauseForDelete === "function" ? (target: DeleteTarget) => holder.pauseForDelete(target) : undefined;
    await deps.cli(["delete"], { ...cliIo(deps, ctx, ask), ...(pauseUploads === undefined ? {} : { pauseUploads }) });
    return;
  }
  notify(ctx, `usage: ${USAGE}`, "warning");
}

function statusLines(deps: CommandDeps): string[] {
  const r = readAutoState(deps.configPath);
  const s = r.kind === "ok" ? r.state : null;
  const d = deps.proc.decision;
  const saved = r.kind === "absent" ? "not set up" : r.kind === "invalid" ? `invalid (${r.why})` : s!.enabled ? "on" : "off";
  const now = d?.active === true ? deps.proc.readiness === "running" ? "router v7 running (loaded by /auto)"
    : deps.proc.readiness === "pending" ? "router v7 starting (readiness pending)" : "router v7 not running (disabled; plain Phi)" : d === null ? "unknown"
    : d.reason === "flag_path" || d.reason === "subagent_child" ? d.why : "router v7 not running (/auto was not on when this session started)";
  const pending = s?.enabled === true && d?.active !== true && d?.reason !== "flag_path" && d?.reason !== "subagent_child" && jevConsentCurrent(s.jevConsent)
    ? " — pending: turns on at the next session start (/new or restart)"
    : s !== null && !s.enabled && d?.active === true ? " — pending: turns off at the next session start (/new or restart)" : "";
  const router = (globalThis as Record<symbol, unknown>)[AUTO_ROUTER_PROCESS_KEY] as { runtime?: { loaded?: { digest?: unknown } } } | undefined;
  const digest = router?.runtime?.loaded?.digest;
  const keyFile = s?.jevKeyFile ?? null;
  const keyPresent = keyFile !== null && checkJevKeyFile(keyFile).ok;
  const jevNow = d?.active !== true ? ""
    : deps.proc.keyRevoked === true ? "Jev off for the rest of this Phi process (the key file changed after router v7 started); restart Phi to use the saved key"
    : deps.proc.readiness !== "running" ? "Jev off in this session (router is not running)"
    : deps.resolveJevKey() !== "" ? "Jev on in this session" : "Jev off in this session (deterministic path)";
  const gate = telemetryGate(deps.env, readTelemetryConfig(telemetryConfigPath(deps.env)), true, false);
  const holder = (globalThis as Record<symbol, unknown>)[TELEMETRY_HOLDER] as PhirTelemetry | undefined;
  const runtimeGate = holder?.gate;
  const coordination = gate.active ? new Spool({ dir: telemetryStateDir(deps.env) }).coordinationStatus() : null;
  const telemetry = coordination?.kind === "blocked" ? `blocked; not collecting (${coordination.why})` : d?.active === true
    ? (holder?.active === true ? "on, collecting in this session" : `on, not collecting in this session (${runtimeGate?.active === false ? runtimeGate.why : gate.active ? "logged in after it started; from /new" : gate.why})`)
    : d?.reason === "flag_path" ? "flag path: collects only with the agreement the retired phir installer recorded"
    : `on in /auto sessions (${gate.active ? "logged in" : gate.why}); not collecting here (router v7 is not running)`;
  return [
    `/auto: ${saved}${pending}`,
    `this session: ${now}${typeof digest === "string" && d?.active === true ? ` (params ${digest.slice(0, 19)}; /router shows the model, tier and pins)` : ""}`,
    `owner: ${String((globalThis as Record<symbol, unknown>)[AUTO_OWNER_KEY] ?? "unknown")}; build: ${String((globalThis as Record<symbol, unknown>)[AUTO_BUILD_KEY] ?? "unknown")}`,
    `Jev key: ${keyPresent ? "yes" : "no"}${keyFile !== null && !keyPresent ? " (the recorded key file is missing or has no key; /auto key <path>)" : ""}${jevNow === "" ? "" : `; ${jevNow}`}`,
    `Jev egress agreement: ${jevConsentCurrent(s?.jevConsent) ? `disclosure ${JEV_DISCLOSURE_VERSION} (${s!.jevConsent!.at})` : "none for the current disclosure"}`,
    `telemetry: ${telemetry}`,
    `Phi fallback chains: ${d?.active === true && deps.proc.savedFallbackEnv !== null ? "off in this session (PI_ERROR_FALLBACK_CHAIN=off, PI_REFUSAL_FALLBACK_CHAIN=off, set by /auto)" : "Phi defaults"}`,
  ];
}

function registerAutoCommand(pi: ExtensionAPI, deps: CommandDeps): void {
  pi.registerCommand("auto", {
    description: `Router v7 for plain Phi: ${USAGE}`,
    handler: async (args: string, ctx: ExtensionContext) => {
      const [sub, arg, ...rest] = (typeof args === "string" ? args : "").trim().split(/\s+/).filter((x) => x !== "");
      try {
        switch (sub) {
          case undefined: case "status": notify(ctx, statusLines(deps).join("\n")); return;
          case "on": await autoOn(deps, ctx); return;
          case "off": {
            save(deps, stateOrNull(deps.configPath), { enabled: false });
            notify(ctx, "/auto: off. Plain Phi from the next session start (/new or restart); your key file path and telemetry login are kept");
            return;
          }
          case "key": {
            const prior = stateOrNull(deps.configPath);
            if (arg === "none") { save(deps, prior, { jevKeyFile: null }); notify(ctx, "/auto key: removed; Jev off from the next session start (the file itself is untouched)"); return; }
            const raw = arg !== undefined ? [arg, ...rest].join(" ") : ctx.hasUI ? await askKeyFile(ctx) : null;
            if (raw === null) { notify(ctx, "/auto key: give the path to an env file with a TYPESAFE_API_KEY= line: /auto key <path>", "warning"); return; }
            setKey(deps, ctx, prior, raw);
            return;
          }
          case "telemetry": await telemetryCommand(deps, ctx, arg); return;
          case "report": {
            const { summary, out } = await deps.writeReport();
            notify(ctx, `${summary}\n\nwrote ${out}\nIt holds counts only (no message text, names, paths or ids). Look it over before you share it.`);
            return;
          }
          default: notify(ctx, `usage: ${USAGE}`, "warning");
        }
      } catch (e) {
        notify(ctx, `/auto: ${String((e as Error)?.message ?? e).slice(0, 300)}`, "error");
      }
    },
  });
}

/**
 * The first /auto copy loaded in a load pass owns it (by file URL); a second copy (hub bundle, a package, Phi's built-in
 * copy) stays inert. The owner releases it at session shutdown (/new, /resume, /fork, /reload, quit: Phi re-runs every
 * extension factory after it), so the next pass's first copy owns /auto and a copy removed at /reload leaves no stale claim.
 */
const AUTO_OWNER_KEY = Symbol.for("phi-router.auto.owner-v1");
const AUTO_BUILD_KEY = Symbol.for("phi-router.bundle-version.v1");
const AUTO_RUNTIME_OWNER_KEY = Symbol.for("phi-router.auto.runtime-owner-v1");
export function claimAutoOwner(url: string, g: Record<symbol, unknown> = globalThis as Record<symbol, unknown>): boolean {
  g[AUTO_OWNER_KEY] ??= url;
  return g[AUTO_OWNER_KEY] === url;
}
export function releaseAutoOwner(url: string, g: Record<symbol, unknown> = globalThis as Record<symbol, unknown>): void {
  if (g[AUTO_OWNER_KEY] !== url) return;
  delete g[AUTO_OWNER_KEY];
  delete g[AUTO_BUILD_KEY];
}

function operatorControlsOf(value: unknown): RouterV7OperatorControls | null {
  if (typeof value !== "object" || value === null) return null;
  const state = "routerV7" in value ? value.routerV7 : "routerV7OperatorControls" in value ? value.routerV7OperatorControls : null;
  if (typeof state !== "object" || state === null || !("hold" in state)) return null;
  const hold = state.hold;
  if (typeof hold !== "object" || hold === null || !("kind" in hold) || hold.kind !== "user_pin"
    || !("action" in hold) || typeof hold.action !== "string" || hold.action === ""
    || !("atPoint" in hold) || typeof hold.atPoint !== "number" || !Number.isSafeInteger(hold.atPoint) || hold.atPoint < 0) return null;
  const pin = "pinSubagents" in state ? state.pinSubagents : null;
  let pinSubagents: RouterV7OperatorControls["pinSubagents"] = null;
  if (typeof pin === "object" && pin !== null && "providerId" in pin && typeof pin.providerId === "string" && pin.providerId !== ""
    && "modelId" in pin && typeof pin.modelId === "string" && pin.modelId !== "" && "effort" in pin) {
    const effort = EFFORT_LEVELS.find((effort) => effort === pin.effort);
    if (effort !== undefined) pinSubagents = { providerId: pin.providerId, modelId: pin.modelId, effort };
  }
  return { hold: { kind: "user_pin", action: hold.action, atPoint: hold.atPoint }, pinSubagents };
}

/** The extension body for the copy at `url` (the default export passes import.meta.url; tests pass the rest). */
export async function loadRouterAutoAs(pi: ExtensionAPI, url: string, o: { readonly g?: Record<symbol, unknown>; readonly install?: (pi: ExtensionAPI) => Promise<void>; readonly version?: string } = {}): Promise<void> {
  const g = o.g ?? (globalThis as Record<symbol, unknown>);
  if (!claimAutoOwner(url, g)) {
    process.stderr.write(`[phi-router] /auto is loaded twice; ${url} stays inert (${String(g[AUTO_OWNER_KEY])} owns it)\n`);
    return;
  }
  if (o.version !== undefined && /^[0-9a-f]{4,40}$/.test(o.version)) g[AUTO_BUILD_KEY] = o.version;
  else delete g[AUTO_BUILD_KEY];
  const runtimeOwner = JSON.stringify([url, g[AUTO_BUILD_KEY] ?? null]);
  if (g[AUTO_RUNTIME_OWNER_KEY] !== runtimeOwner) {
    const controls = operatorControlsOf(g[AUTO_ROUTER_PROCESS_KEY]);
    if (controls === null) delete g[AUTO_ROUTER_PROCESS_KEY];
    else g[AUTO_ROUTER_PROCESS_KEY] = { routerV7OperatorControls: controls };
    g[AUTO_RUNTIME_OWNER_KEY] = runtimeOwner;
  }
  try {
    await (o.install ?? ((p: ExtensionAPI) => installRouterAuto(p)))(pi);
    pi.on("session_shutdown", () => { releaseAutoOwner(url, g); });
  } catch (error) {
    releaseAutoOwner(url, g);
    throw error;
  }
}

export default async function routerAuto(pi: ExtensionAPI): Promise<void> {
  await loadRouterAutoAs(pi, import.meta.url);
}
