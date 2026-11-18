/**
 * Router telemetry account commands: login (device flow), status, logout, delete. Users reach them as `/auto telemetry …`
 * (extensions/router-auto.ts); scripts/phir-telemetry.ts is the same from a shell. The token is written only to the 0600
 * config file and never printed.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

import {
  normalizeUrl, readTelemetryConfig, TELEMETRY_DEFAULT_URL, TELEMETRY_URL_ENV, telemetryConfigPath, telemetryGate, telemetryStateDir,
  validCollectorUrl, writeTelemetryConfig, type TelemetryConfig,
} from "./config.ts";
import { defaultFetch, deleteMyData, devicePoll, deviceStart, getMe, logoutToken, type FetchLike } from "./http.ts";
import { Spool, type DeleteAttempt, type DeleteTarget } from "./spool.ts";
import { checkoutVersion } from "./telemetry.ts";

export const CLI_USAGE = `usage: phir-telemetry <command>
  login [--no-browser]   log in with your Exowatt browser session (device code); needed once per install
  status                 login, consent, unsent events, and your counts on the server
  logout                 revoke this install's token; uploads stop (unsent events stay local)
  delete [--yes]         delete every event you uploaded, and the unsent ones on this machine (requires login)`;

export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly fetch?: FetchLike;
  readonly openUrl?: (url: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** Reads one line from the terminal; undefined = not interactive. */
  readonly ask?: (question: string) => Promise<string>;
  readonly platform?: string;
  /** Pauses this process and begins (or resumes its own failed) deletion of `target` (/auto, before a delete). */
  readonly pauseUploads?: (target: DeleteTarget) => Promise<DeleteAttempt>;
}

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const openReal = (url: string): void => {
  try { const c = spawn("open", [url], { stdio: "ignore", detached: true }); c.on("error", () => undefined); c.unref(); } catch { /* print only */ }
};
const timeout = (ms: number): AbortSignal => AbortSignal.timeout(ms);

export async function runCli(args: readonly string[], io: CliIo): Promise<number> {
  const f = io.fetch ?? defaultFetch;
  const configPath = telemetryConfigPath(io.env);
  const cfg = (): TelemetryConfig => readTelemetryConfig(configPath) ?? {};
  const [cmd, ...rest] = args;
  try {
    switch (cmd) {
      case "login": return await login(rest, io, f, configPath, cfg());
      case "status": return await status(io, f, configPath);
      case "logout": {
        const c = cfg();
        if (c.token === undefined) { io.out("phir-telemetry: not logged in"); return 0; }
        if (validCollectorUrl(c.url)) {
          const r = await logoutToken(f, normalizeUrl(c.url), c.token, timeout(5_000));
          io.out(r.kind === "ok" ? "phir-telemetry: token revoked on the server" : `phir-telemetry: could not revoke the token on the server (${r.kind === "auth" ? `HTTP ${r.status}` : r.why}); removed locally`);
        }
        const { token: _t, email: _e, ...keep } = c;
        writeTelemetryConfig(configPath, keep);
        io.out("phir-telemetry: logged out; uploads stop. Unsent events stay in the local spool; to delete them and your server copy, run phir-telemetry login, then phir-telemetry delete.");
        return 0;
      }
      case "delete": return await del(rest, io, f, configPath, cfg());
      case undefined: case "-h": case "--help": case "help": io.out(CLI_USAGE); return cmd === undefined ? 2 : 0;
      default: io.err(`phir-telemetry: unknown command ${cmd}\n${CLI_USAGE}`); return 2;
    }
  } catch (e) {
    io.err(`phir-telemetry: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
    return 1;
  }
}

async function login(rest: readonly string[], io: CliIo, f: FetchLike, configPath: string, c: TelemetryConfig): Promise<number> {
  const override = io.env[TELEMETRY_URL_ENV];
  const url = normalizeUrl(override !== undefined && override.trim() !== "" ? override.trim() : c.url ?? TELEMETRY_DEFAULT_URL);
  if (!validCollectorUrl(url)) { io.err(`phir-telemetry: invalid collector URL ${url} (https, or http on localhost)`); return 1; }
  const installId = c.install_id ?? randomUUID();
  const s = await deviceStart(f, url, await checkoutVersion(), installId, timeout(15_000));
  if (s.kind === "error") { io.err(`phir-telemetry: login failed: ${s.why}`); return 1; }
  io.out(`phir-telemetry: open ${s.verificationUrl}`);
  io.out(`phir-telemetry: check that it shows the code ${s.userCode}, then approve (expires in ${Math.round(s.expiresIn / 60)} min)`);
  if (!rest.includes("--no-browser") && (io.platform ?? process.platform) === "darwin") (io.openUrl ?? openReal)(s.verificationUrl);
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? sleepReal;
  const deadline = now() + s.expiresIn * 1_000;
  let interval = s.interval * 1_000;
  let errors = 0;
  while (now() < deadline) {
    await sleep(interval);
    const p = await devicePoll(f, url, s.deviceCode, timeout(15_000));
    if (p.kind === "pending") { errors = 0; continue; }
    if (p.kind === "slow_down") { interval += 2_000; continue; }
    if (p.kind === "error") { if (++errors >= 10) { io.err(`phir-telemetry: login failed: ${p.why}`); return 1; } continue; }
    if (p.kind === "expired") { io.err("phir-telemetry: the code expired (or was already used); run phir-telemetry login again"); return 1; }
    if (p.kind === "denied") { io.err("phir-telemetry: login denied in the browser"); return 1; }
    const latest = readTelemetryConfig(configPath) ?? c;
    const { email: _old, ...base } = latest;
    // The token is bound to the install id sent at device start: store exactly that one with it.
    writeTelemetryConfig(configPath, { ...base, url, token: p.token, install_id: installId, ...(p.email === null ? {} : { email: p.email }) });
    io.out(`phir-telemetry: logged in${p.email === null ? "" : ` as ${p.email}`}; token saved to ${configPath} (mode 0600)`);
    return 0;
  }
  io.err("phir-telemetry: the code expired before it was approved; run phir-telemetry login again");
  return 1;
}

async function status(io: CliIo, f: FetchLike, configPath: string): Promise<number> {
  const c = readTelemetryConfig(configPath);
  const g = telemetryGate(io.env, c, true, false); // as it applies inside an /auto session (always on once logged in)
  const spool = new Spool({ dir: telemetryStateDir(io.env) });
  const coordination = spool.coordinationStatus();
  io.out(`router telemetry: ${coordination.kind === "blocked" ? `blocked (${coordination.why})` : g.active ? "on (in /auto sessions)" : `off (${g.why})`}`);
  io.out(`  collector: ${c?.url ?? TELEMETRY_DEFAULT_URL}`);
  io.out(`  login: ${c?.token === undefined ? "not logged in" : `logged in${c.email === undefined ? "" : ` as ${c.email}`}`}`);
  const p = await spool.pending();
  const st = await spool.readStats();
  io.out(`  this machine: ${p.events} events waiting, ${p.held} held (not sent), ${st.droppedEvents} dropped at the spool cap; spool ${telemetryStateDir(io.env)}`);
  if (st.lastUpload !== null) io.out(`  last upload: ${st.lastUpload.at} ${st.lastUpload.result} (accepted ${st.lastUpload.accepted}, duplicates ${st.lastUpload.duplicates}, rejected ${st.lastUpload.rejected})`);
  if (c?.token !== undefined && validCollectorUrl(c.url)) {
    const r = await getMe(f, normalizeUrl(c.url), c.token, timeout(5_000));
    if (r.kind === "ok") io.out(`  on the server: ${String(r.body.prompts ?? "?")} prompts, ${String(r.body.feedback ?? "?")} feedback (first ${String(r.body.first ?? "-")}, last ${String(r.body.last ?? "-")})`);
    else io.out(`  on the server: ${r.kind === "auth" ? `login rejected (HTTP ${r.status}); run phir-telemetry login` : `unreachable (${r.why}); on the VPN?`}`);
  }
  return 0;
}

async function del(rest: readonly string[], io: CliIo, f: FetchLike, configPath: string, c: TelemetryConfig): Promise<number> {
  if (!rest.includes("--yes")) {
    if (io.ask === undefined) { io.err("phir-telemetry: delete needs --yes when not run on a terminal"); return 2; }
    const a = (await io.ask("phir-telemetry: delete every event you uploaded and the unsent ones on this machine? type delete to confirm: ")).trim();
    if (a !== "delete") { io.out("phir-telemetry: nothing deleted"); return 1; }
  }
  if (c.token === undefined || c.url === undefined || !validCollectorUrl(c.url)) {
    io.err("phir-telemetry: not logged in, so nothing was deleted (unsent events stay on this machine); run phir-telemetry login, then phir-telemetry delete");
    return 1;
  }
  const url = normalizeUrl(c.url);
  const target: DeleteTarget = { url, installId: c.install_id ?? null, tokenDigest: createHash("sha256").update(c.token).digest("hex") };
  // The shared barrier excludes uploads/appends from every process using this state directory.
  const attempt = io.pauseUploads === undefined ? await shellAttempt(io) : await io.pauseUploads(target);
  const retry = attempt.retryable
    ? "run phir-telemetry delete again in this Phi process to retry"
    : "this deletion cannot be retried from a new process (recovery is not implemented), so telemetry stays blocked on this machine";
  let failure = "local spool clear failed";
  try {
    const local = await new Spool({ dir: telemetryStateDir(io.env) }).clear();
    io.out(`phir-telemetry: deleted ${local} unsent events on this machine`);
    failure = "server delete was not confirmed";
    const r = await deleteMyData(f, url, c.token, timeout(15_000));
    if (r.kind !== "ok") {
      failure = r.kind === "auth" ? `server delete rejected the login, HTTP ${r.status}` : `server delete failed, ${r.why}`;
      const credential = r.kind === "auth" && attempt.retryable ? "completion requires the original login token; replacement-token recovery is not implemented; " : "";
      io.err(`phir-telemetry: server delete failed (${r.kind === "auth" ? `HTTP ${r.status}` : r.why}); the deletion barrier is retained; ${credential}${retry}`);
      return 1;
    }
    io.out(`phir-telemetry: deleted ${String(r.body.deleted ?? "?")} events on the server`);
    await attempt.complete();
    return 0;
  } finally { attempt.fail(failure); }
}

/** A shell process owns its deletion only until it exits, so a failed attempt is not retryable. */
async function shellAttempt(io: CliIo): Promise<DeleteAttempt> {
  const tx = await new Spool({ dir: telemetryStateDir(io.env) }).beginDelete();
  return { retryable: false, complete: () => tx.release(), fail: () => undefined };
}
