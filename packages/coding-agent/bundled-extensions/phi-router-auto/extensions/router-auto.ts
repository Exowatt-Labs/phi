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
  autoConfigPath, autoDecision, AUTO_SCHEMA, checkOpenAIKeyFile, readAutoState, writeAutoState,
  type AutoDecision, type AutoState,
} from "../src/auto/state.ts";
import { hideOpenAIKeyFromEnvironment, OPENAI_KEY_ENV as JEV_KEY_ENV_NAME, OPENAI_KEY_FILE_ENV as JEV_KEY_FILE_ENV, openAIKeyRejected, resolveOpenAIApiKey, revokeOpenAIAuthentication } from "../src/layers/openai/api-key.ts";
import { openAIClassifierConfig } from "../src/layers/openai/client.ts";
import { hideJevKeyFromEnvironment } from "../src/layers/jev/api-key.ts";
const OPENAI_NOTICE = "OpenAI classifier destination is company-approved: direct Responses, exact gpt-5.4-mini-2026-03-17 default, strict categorical indicators, store:false, no tools/retries/redirects. The existing live v7 message/context/brief projection is redacted; short/plain-word secrets may evade redaction. Company OpenAI retention terms apply. Dedicated OPENAI_API_KEY file only; no TypeSafe or ambient worker-key reuse. No key means deterministic routing, never Jev fallback. Telemetry policy is independent.";
import { runCli, type CliIo } from "../src/telemetry/cli.ts";
import { readTelemetryConfig, telemetryConfigPath, telemetryGate, telemetryStateDir, TELEMETRY_SESSION_ENV } from "../src/telemetry/config.ts";
import { Spool, type DeleteTarget } from "../src/telemetry/spool.ts";
import { phirTelemetryForProcess, type PhirTelemetry } from "../src/telemetry/telemetry.ts";
import { operatorControlsOf } from "../src/router-v7/operator-controls.ts";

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

const USAGE = "/auto on | off | status [details] | key [<path to env file> | none] | telemetry status|login|delete | report";
/** The full telemetry notice, shown by `/auto status`; `/auto on` gives the plain one-sentence version. */
export const AUTO_TELEMETRY_NOTICE = "Telemetry is always on with /auto: what you type (redacted the same way), the router's pick and the model that answered, and /rf and /router good|bad notes upload to router-telemetry.apps.exowatt.com, an internal Exowatt app on the VPN. Nothing is collected until you log in: /auto on starts the login, and /auto telemetry login starts it again. /auto telemetry status|login|delete manage it.";

/** Process-wide /auto facts (an extension instance is re-created at /new, /resume and /reload). */
interface AutoProcess {
  /** The decision of the latest extension load in this process. */
  decision: AutoDecision | null;
  readiness?: "pending" | "running" | "disabled";
  /** Fallback env values before /auto set them (restored when a later load is not active). */
  savedFallbackEnv: Record<string, string | undefined> | null;
  /**
   * The saved key file when /auto first started the router in this process (absent: not started yet). The router's classifier
   * clients and the kept key live for the process, so a later key file change cannot be swapped in.
   */
  keyFileAtStart?: string | null;
  /** Set once the key file changed after that start: OpenAI auth is off for the rest of the process; literal redaction knowledge remains. */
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
  /** Resolves and hides the OpenAI classifier key (tests); default hideOpenAIKeyFromEnvironment on `env`. */
  readonly hideKey?: (env: Record<string, string | undefined>) => void;
  /** Turns OpenAI classifier off for the rest of the process (tests); default revokeOpenAIAuthentication. */
  readonly revokeKey?: () => void;
  /** Resolves the kept OpenAI classifier key (tests); default resolveOpenAIApiKey. */
  readonly resolveJevKey?: () => string;
  /** Whether the running router installed a classifier client (tests); default installedClassifier. null: unreadable. */
  readonly classifierInstalled?: () => boolean | null;
  /** Whether OpenAI answered 401 for the held key (tests); default openAIKeyRejected. */
  readonly keyRejected?: () => boolean;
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

  registerAutoCommand(pi, { env, now, proc, configPath, cli: options.telemetryCli ?? runCli, resolveJevKey: options.resolveJevKey ?? resolveOpenAIApiKey,
    classifierInstalled: options.classifierInstalled ?? installedClassifier,
    keyRejected: options.keyRejected ?? openAIKeyRejected, writeReport: options.writeReport ?? defaultWriteReport });

  if (!decision.active) {
    // A later load in the same process after /auto off: give Phi its own fallback chains back.
    fallbackRestore(env, proc);
    return;
  }
  const state = decision.state;
  // OpenAI classifier key: only the key file /auto recorded (an exported key never shadows it); the key and the path leave the
  // environment before any tool runs. The router's classifier clients and the kept key live for the whole process, so a key
  // file removed, added or changed after the router started here turns OpenAI classifier off for the rest of the process instead of
  // continuing with the old key (a restart applies the new one). Deleting or emptying the recorded file counts as removing it:
  // the key is held in memory, so without this a user stopping OpenAI that way would keep sending until a restart.
  if (proc.keyFileAtStart === undefined) proc.keyFileAtStart = state.openaiKeyFile;
  else if (proc.keyRevoked !== true && (proc.keyFileAtStart !== state.openaiKeyFile
    || (state.openaiKeyFile !== null && !checkOpenAIKeyFile(state.openaiKeyFile).ok))) {
    (options.revokeKey ?? revokeOpenAIAuthentication)();
    proc.keyRevoked = true;
  }
  if (proc.keyRevoked === true) { delete env[JEV_KEY_ENV_NAME]; delete env[JEV_KEY_FILE_ENV]; }
  else if (state.openaiKeyFile !== null) { env[JEV_KEY_ENV_NAME] = ""; env[JEV_KEY_FILE_ENV] = state.openaiKeyFile; }
  else if (env[JEV_KEY_ENV_NAME] !== undefined || env[JEV_KEY_FILE_ENV] !== undefined) { env[JEV_KEY_ENV_NAME] = ""; env[JEV_KEY_FILE_ENV] = ""; }
  if (env[JEV_KEY_ENV_NAME] !== undefined || env[JEV_KEY_FILE_ENV] !== undefined) (options.hideKey ?? ((e) => { hideOpenAIKeyFromEnvironment(e); }))(env);
  // /auto never uses a TypeSafe key, but one exported in a shell rc would otherwise reach every tool and sub-agent.
  hideJevKeyFromEnvironment(env);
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
  readonly classifierInstalled: () => boolean | null;
  readonly keyRejected: () => boolean;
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
    schema: AUTO_SCHEMA, enabled: prior?.enabled ?? false, jevConsent: prior?.jevConsent ?? null, jevKeyFile: prior?.jevKeyFile ?? null, openaiKeyFile: prior?.openaiKeyFile ?? null,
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
  notify(ctx, "Signing you in with your Exowatt Google account (needs the VPN). Approve the code in your browser.");
  void deps.cli(["login"], cliIo(deps, ctx)).catch(() => notify(ctx, "Sign-in didn't finish. Type /auto telemetry login to try again.", "warning"));
}

async function askKeyFile(ctx: ExtensionContext): Promise<string | null> {
  const raw = await ctx.ui.input("Path to a file with your OPENAI_API_KEY= line (leave empty to skip)", "~/.config/phi-router/openai.env");
  return raw === undefined || raw.trim() === "" ? null : raw;
}

function setKey(deps: CommandDeps, ctx: ExtensionContext, prior: AutoState | null, raw: string): AutoState | null {
  const c = checkOpenAIKeyFile(raw);
  if (!c.ok) { notify(ctx, `/auto key: ${c.why}; key file not changed`, "warning"); return null; }
  if (c.warning !== null) notify(ctx, `/auto key: warning: ${c.warning}`, "warning");
  const s = save(deps, prior, { openaiKeyFile: c.path });
  notify(ctx, deps.proc.keyFileAtStart === undefined
    ? "Key file saved. Phi uses it from your next session (type /new)."
    : deps.proc.keyRevoked !== true && deps.proc.keyFileAtStart === c.path && deps.resolveJevKey() !== ""
      ? "Key file saved. Your current key stays in use; if you changed the key inside the file, restart Phi to use the new one."
      : deps.proc.keyRevoked !== true && deps.resolveJevKey() !== ""
        ? "Key file saved. Your current key stays in use until your next session; restart Phi to use the new one."
        : "Key file saved. Auto uses simpler built-in rules until you restart Phi.");
  return s;
}

/** `/auto on` and bare `/auto` speak to non-technical users; OPENAI_NOTICE and AUTO_TELEMETRY_NOTICE stay in `/auto status`. */
const PLAIN_DATA_NOTICE = "With /auto on, Phi picks the model for each task.";
const PLAIN_NO_KEY = "No OpenAI key yet, so Phi picks models with simpler built-in rules. Add one with /auto key <path>.";

async function autoOn(deps: CommandDeps, ctx: ExtensionContext): Promise<void> {
  const prior = stateOrNull(deps.configPath);
  notify(ctx, PLAIN_DATA_NOTICE);
  let state = save(deps, prior, { enabled: true });
  if (state.openaiKeyFile === null && ctx.hasUI) {
    const raw = await askKeyFile(ctx);
    if (raw !== null) state = setKey(deps, ctx, state, raw) ?? state;
  }
  if (state.openaiKeyFile === null) notify(ctx, PLAIN_NO_KEY, "warning");
  if (!loggedIn(deps)) startTelemetryLogin(deps, ctx);
  notify(ctx, deps.proc.decision?.active === true ? "/auto is on." : "/auto is on. It starts in your next session: type /new.");
}

/** Bare `/auto` and `/auto status`: whether it is on, and only what the user can act on. */
function plainLines(deps: CommandDeps): string[] {
  const r = readAutoState(deps.configPath);
  const s = r.kind === "ok" ? r.state : null;
  const d = deps.proc.decision;
  const external = d !== null && !d.active && (d.reason === "flag_path" || d.reason === "subagent_child");
  const lines: string[] = [];
  if (r.kind === "invalid") lines.push("Auto model picking can't read its settings. Type /auto on to set it up again.");
  else if (external) lines.push("Auto model picking is set by the command that started Phi.");
  else if (s?.enabled !== true) lines.push(d?.active === true ? "Auto model picking turns off in your next session (type /new)." : "Auto model picking is off. Type /auto on to turn it on.");
  else if (d?.active !== true) lines.push("Auto model picking is on and starts in your next session (type /new).");
  else if (deps.proc.readiness === "running") lines.push("Auto model picking is on. Phi picks the model for each task.");
  else if (deps.proc.readiness === "pending") lines.push("Auto model picking is starting.");
  else lines.push("Auto model picking is on, but couldn't start in this session.");
  if (s?.enabled === true && !external && !(d?.active === true && deps.proc.readiness === "disabled")) {
    // What this session sends is the running router's held key, not the saved setting: `/auto key none` or a deleted key file
    // stops it only from the next session, and the router's classifier is built once per process, so a key added, changed or
    // restored after it started needs a restart (installRouterAuto).
    const saved = s.openaiKeyFile !== null && checkOpenAIKeyFile(s.openaiKeyFile).ok;
    const running = d?.active === true && deps.proc.readiness === "running";
    const live = running && deps.proc.keyRevoked !== true && deps.resolveJevKey() !== "" && deps.classifierInstalled() !== false;
    const changed = deps.proc.keyRevoked === true || (deps.proc.keyFileAtStart !== undefined && deps.proc.keyFileAtStart !== s.openaiKeyFile);
    const offByChoice = deps.env.PHI_ROUTER_CLASSIFIER === "off";
    if (live && !saved) lines.push("Your OpenAI key is still in use until your next session (type /new).");
    // A restart would read the same rejected key, so the remedy is a different key.
    else if (!live && saved && !changed && deps.keyRejected()) lines.push("OpenAI didn't accept your key. Check it, then type /auto key <path> and restart Phi.");
    else if (live && changed) lines.push("Your current OpenAI key stays in use; restart Phi to switch to the new one.");
    else if (!saved) lines.push(deps.proc.keyRevoked === true ? "No OpenAI key. Add one with /auto key <path>, then restart Phi." : PLAIN_NO_KEY);
    else if (changed || (running && !live && !offByChoice)) lines.push(`${running ? "Phi is using simpler built-in rules. " : ""}Restart Phi to use your saved OpenAI key.`);
    else if (running && !live) lines.push("Phi is using simpler built-in rules in this session.");
  }
  return lines;
}

const plainStatus = (deps: CommandDeps): string => [...plainLines(deps), "Details: /auto status"].join("\n");

/**
 * `/auto status`: the plain summary, the saved key and sign-in (kept after /auto off), and how /auto shares messages.
 * The sharing line states the policy, not this session's egress: plainLines already reports a key that is rejected,
 * changed or not in use. `/auto status details` keeps the operator detail.
 */
const PLAIN_SHARING = "With /auto on, your messages, with secrets removed where Phi can spot them, go to OpenAI to pick the model, and to Exowatt to improve it once you sign in. Don't paste passwords.";
function plainStatusDetail(deps: CommandDeps): string {
  const s = stateOrNull(deps.configPath);
  const on = s?.enabled === true;
  return [...plainLines(deps),
    ...(s?.openaiKeyFile != null && checkOpenAIKeyFile(s.openaiKeyFile).ok ? ["OpenAI key: saved."] : []),
    loggedIn(deps) ? "Signed in to Exowatt." : `Not signed in to Exowatt.${on ? " Type /auto on to sign in." : ""}`,
    PLAIN_SHARING, on ? "Turn off: /auto off" : null].filter((x) => x !== null).join("\n");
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

/**
 * The running router's own answer, not key availability: hooks.ts installs no client when PHI_ROUTER_CLASSIFIER=off even with
 * a key held. Reads router-v7.ts process state (`runtime.routerV41.v7.jev`).
 */
function installedClassifier(): boolean | null {
  const router = (globalThis as Record<symbol, unknown>)[AUTO_ROUTER_PROCESS_KEY] as { runtime?: { routerV41?: { v7?: { jev?: unknown } | null } } } | undefined;
  const v7 = router?.runtime?.routerV41?.v7;
  return v7 === undefined || v7 === null || v7.jev === undefined ? null : v7.jev !== null;
}

/** One bad environment value must not blank the rest of /auto status. */
function classifierLine(env: Record<string, string | undefined>): string {
  try { return `OpenAI ${openAIClassifierConfig(env).model}; company-approved destination; legacy Jev key/consent retained but never reused`; }
  catch (e) { return `invalid configuration (${String((e as Error)?.message ?? e).slice(0, 200)})`; }
}

function statusLines(deps: CommandDeps): string[] {
  const r = readAutoState(deps.configPath);
  const s = r.kind === "ok" ? r.state : null;
  const d = deps.proc.decision;
  const saved = r.kind === "absent" ? "not set up" : r.kind === "invalid" ? `invalid (${r.why})` : s!.enabled ? "on" : "off";
  const now = d?.active === true ? deps.proc.readiness === "running" ? "router v7 running (loaded by /auto)"
    : deps.proc.readiness === "pending" ? "router v7 starting (readiness pending)" : "router v7 not running (disabled; plain Phi)" : d === null ? "unknown"
    : d.reason === "flag_path" || d.reason === "subagent_child" ? d.why : "router v7 not running (/auto was not on when this session started)";
  const pending = s?.enabled === true && d?.active !== true && d?.reason !== "flag_path" && d?.reason !== "subagent_child"
    ? " — pending: turns on at the next session start (/new or restart)"
    : s !== null && !s.enabled && d?.active === true ? " — pending: turns off at the next session start (/new or restart)" : "";
  const router = (globalThis as Record<symbol, unknown>)[AUTO_ROUTER_PROCESS_KEY] as { runtime?: { loaded?: { digest?: unknown } } } | undefined;
  const digest = router?.runtime?.loaded?.digest;
  const keyFile = s?.openaiKeyFile ?? null;
  const keyPresent = keyFile !== null && checkOpenAIKeyFile(keyFile).ok;
  const jevNow = d?.active !== true ? ""
    : deps.proc.keyRevoked === true ? "OpenAI classifier off for the rest of this Phi process (the key file changed after router v7 started); restart Phi to use the saved key"
    : deps.keyRejected() ? "OpenAI classifier off for the rest of this Phi process (OpenAI rejected the key: HTTP 401); check the key, /auto key <path>, then restart Phi"
    : deps.proc.readiness !== "running" ? "OpenAI classifier off in this session (router is not running)"
    : deps.resolveJevKey() === "" || deps.classifierInstalled() === false ? "OpenAI classifier off in this session (deterministic path)"
    : deps.classifierInstalled() === null ? "OpenAI classifier unknown in this session (router runtime unreadable)" : "OpenAI classifier on in this session";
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
    `OpenAI classifier key: ${keyPresent ? "yes" : "no"}${keyFile !== null && !keyPresent ? " (the recorded key file is missing or has no key; /auto key <path>)" : ""}${jevNow === "" ? "" : `; ${jevNow}`}`,
    `classifier: ${classifierLine(deps.env)}`,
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
          case undefined: notify(ctx, plainStatus(deps)); return;
          case "status": notify(ctx, arg === "details" ? [...statusLines(deps), "", OPENAI_NOTICE, AUTO_TELEMETRY_NOTICE].join("\n") : plainStatusDetail(deps)); return;
          case "on": await autoOn(deps, ctx); return;
          case "off": {
            save(deps, stateOrNull(deps.configPath), { enabled: false });
            notify(ctx, "/auto is off from your next session (type /new). Your key and sign-in are kept.");
            return;
          }
          case "key": {
            const prior = stateOrNull(deps.configPath);
            if (arg === "none") {
              if (prior?.openaiKeyFile == null) { notify(ctx, "No key was set."); return; }
              save(deps, prior, { openaiKeyFile: null });
              notify(ctx, "Key removed (the file itself is untouched). If this session was using it, it stays in use until your next session (type /new); after that Phi picks models with simpler built-in rules.");
              return; }
            const raw = arg !== undefined ? [arg, ...rest].join(" ") : ctx.hasUI ? await askKeyFile(ctx) : null;
            if (raw === null) { notify(ctx, "Give the path to a file with your OPENAI_API_KEY= line: /auto key <path>", "warning"); return; }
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
// v2: the classifier replacement changed what the runtime cache holds, so a Jev-era cache (written under v1) is never
// adopted even at the same owner URL and build. Operator controls are carried over; cached clients are not.
const AUTO_RUNTIME_OWNER_KEY = Symbol.for("phi-router.auto.runtime-owner-v2");
export function claimAutoOwner(url: string, g: Record<symbol, unknown> = globalThis as Record<symbol, unknown>): boolean {
  g[AUTO_OWNER_KEY] ??= url;
  return g[AUTO_OWNER_KEY] === url;
}
export function releaseAutoOwner(url: string, g: Record<symbol, unknown> = globalThis as Record<symbol, unknown>): void {
  if (g[AUTO_OWNER_KEY] !== url) return;
  delete g[AUTO_OWNER_KEY];
  delete g[AUTO_BUILD_KEY];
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
