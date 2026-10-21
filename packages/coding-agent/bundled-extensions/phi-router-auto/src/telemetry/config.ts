/**
 * Router telemetry configuration: the collector URL, the device token and login email (written by the device-flow login,
 * `/auto telemetry login`), the random install id, and, from the retired phir installer, a recorded consent. One JSON file,
 * mode 0600 in a 0700 directory. The token never enters any environment: only this file holds it.
 *
 * The runtime gate (telemetryGate) is on with the session marker, a token, a valid URL, an install id and no
 * `PHIR_TELEMETRY=off`. /auto sessions need no consent record (telemetry is always on there, user decision 2026-10-20);
 * the flag path (the retired phir alias, harnesses) still needs the consent the phir installer recorded, so a tester who
 * declined is never collected. PHIR_TELEMETRY_CONFIG / PHIR_TELEMETRY_STATE_DIR / PHIR_TELEMETRY_URL relocate the file,
 * the spool and the login URL for tests and local smokes.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const TELEMETRY_DEFAULT_URL = "https://router-telemetry.apps.exowatt.com";
export const TELEMETRY_SCHEMA = "phir-telemetry/v1";
/** `off` / `0` / `false` / `no` / `disabled`: no spool, no upload for this process. */
export const TELEMETRY_OFF_ENV = "PHIR_TELEMETRY";
export const TELEMETRY_CONFIG_ENV = "PHIR_TELEMETRY_CONFIG";
export const TELEMETRY_STATE_ENV = "PHIR_TELEMETRY_STATE_DIR";
/** Login only: the collector to log in to; the URL is then stored in the config. */
export const TELEMETRY_URL_ENV = "PHIR_TELEMETRY_URL";
/**
 * Set to `1` by the retired `phir` alias (and by smokes and harnesses that test telemetry); /auto passes it to the router
 * itself. A Phi session without it never collects. The extension reads it once per process and deletes it from the
 * environment before any tool runs.
 */
export const TELEMETRY_SESSION_ENV = "PHIR_TELEMETRY_SESSION";

type Env = Readonly<Record<string, string | undefined>>;

export interface TelemetryConsent { readonly disclosure: string; readonly sha256: string; readonly at: string }
export interface TelemetryConfig {
  readonly url?: string;
  readonly token?: string;
  readonly email?: string;
  readonly install_id?: string;
  readonly consent?: TelemetryConsent;
}

const expandHome = (p: string): string => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

export function telemetryConfigPath(env: Env = process.env): string {
  const o = env[TELEMETRY_CONFIG_ENV];
  return o !== undefined && o.trim() !== "" ? expandHome(o.trim()) : join(homedir(), ".config", "phi-router", "telemetry.json");
}

export function telemetryStateDir(env: Env = process.env): string {
  const o = env[TELEMETRY_STATE_ENV];
  return o !== undefined && o.trim() !== "" ? expandHome(o.trim()) : join(homedir(), ".local", "state", "phi-router", "telemetry");
}

export function telemetryOff(env: Env = process.env): boolean {
  return ["off", "0", "false", "no", "disabled"].includes((env[TELEMETRY_OFF_ENV] ?? "").trim().toLowerCase());
}

/** https anywhere; plain http only to the loopback host (local fake collectors). */
export function validCollectorUrl(url: unknown): url is string {
  if (typeof url !== "string" || url.length > 300) return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
}

export const normalizeUrl = (url: string): string => url.replace(/\/+$/, "");

/** A uuid v4 (lowercase or uppercase hex): the only install id form the collector accepts. */
export const isInstallId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length > 0 && v.length <= max && !/[\s\u0000-\u001f]/.test(v) ? v : undefined);

/** The config file, or null when absent, unreadable or not a JSON object. Fields with a wrong type are dropped. */
export function readTelemetryConfig(path: string): TelemetryConfig | null {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const c = o.consent as Record<string, unknown> | null | undefined;
  const consent = c !== null && typeof c === "object" && typeof c.disclosure === "string" && typeof c.sha256 === "string" && typeof c.at === "string"
    ? { disclosure: c.disclosure, sha256: c.sha256, at: c.at } : undefined;
  const url = str(o.url, 300), token = str(o.token, 200), email = typeof o.email === "string" && o.email.length <= 320 ? o.email : undefined,
    install_id = isInstallId(o.install_id) ? o.install_id : undefined;
  return {
    ...(url === undefined ? {} : { url }), ...(token === undefined ? {} : { token }), ...(email === undefined ? {} : { email }),
    ...(install_id === undefined ? {} : { install_id }), ...(consent === undefined ? {} : { consent }),
  };
}

/** Atomic write, mode 0600, directory 0700 (created when missing). */
export function writeTelemetryConfig(path: string, cfg: TelemetryConfig): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** The consent the retired phir installer recorded: telemetry disclosure v4, sha256 prefix of its exact text (now removed). */
export const LEGACY_TELEMETRY_CONSENT = Object.freeze({ disclosure: "v4", sha256: "0898e1d2099e" });

/** A recorded agreement to the last telemetry disclosure (v4) the phir installer showed. */
export function legacyConsent(cfg: TelemetryConfig | null): boolean {
  return cfg?.consent?.disclosure === LEGACY_TELEMETRY_CONSENT.disclosure && cfg.consent.sha256 === LEGACY_TELEMETRY_CONSENT.sha256;
}

export interface TelemetryGate { readonly active: boolean; readonly why: string }

/**
 * Whether this process may spool and upload (never reads the network). `marker`: the session marker was set;
 * `requireConsent`: the flag path (the retired phir alias, harnesses) also needs the phir installer's recorded consent.
 */
export function telemetryGate(env: Env, cfg: TelemetryConfig | null, marker: boolean, requireConsent = true): TelemetryGate {
  if (telemetryOff(env)) return { active: false, why: `${TELEMETRY_OFF_ENV}=off` };
  if (!marker) return { active: false, why: `not a router telemetry session (no ${TELEMETRY_SESSION_ENV}=1)` };
  if (cfg === null) return { active: false, why: "not logged in (run /auto telemetry login)" };
  if (requireConsent && !legacyConsent(cfg)) return { active: false, why: "no telemetry agreement recorded by the phir installer (phir is retired; use /auto)" };
  if (cfg.token === undefined) return { active: false, why: "not logged in (run /auto telemetry login)" };
  if (!validCollectorUrl(cfg.url)) return { active: false, why: "no valid collector URL in the telemetry config (run /auto telemetry login)" };
  if (cfg.install_id === undefined) return { active: false, why: "no install id in the telemetry config (run /auto telemetry login)" };
  return { active: true, why: "on" };
}
