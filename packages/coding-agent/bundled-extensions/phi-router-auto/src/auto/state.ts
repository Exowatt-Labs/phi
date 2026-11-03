/**
 * `/auto` (extensions/router-auto.ts): the per-user switch that turns router v7 on in plain Phi sessions, persisted in
 * ~/.config/phi-router/auto.json (mode 0600, directory 0700). It holds the on/off choice, dedicated OpenAI key path, and preserved legacy Jev agreement
 * (disclosure version + sha256 prefix) and the legacy TypeSafe path (never reused for OpenAI) (never the key). Telemetry has no
 * setting: it is always on in /auto sessions (user decision 2026-10-20). Parsing is fail closed: an unknown key or a wrong
 * type makes the file invalid and the router stays off.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { keyFromEnvFile } from "../layers/jev/api-key.ts";
import { keyFromEnvFile as openAIKeyFromEnvFile } from "../layers/openai/api-key.ts";
import { JEV_DISCLOSURE_VERSION, jevDisclosureSha } from "../layers/jev/disclosure.ts";

export const AUTO_SCHEMA = "phi-router-auto/v2";
const LEGACY_SCHEMA = "phi-router-auto/v1";
/** Relocates auto.json (tests and local smokes only). */
export const AUTO_CONFIG_ENV = "PHI_ROUTER_AUTO_CONFIG";
/** The CLI flag that marks the router research path; when present, /auto never installs a second router. */
export const AUTO_GATE_FLAG_ARG = "--router-continuity-boundary-gate";
const GATE_EXTENSION_FILE = "experimental-continuation-gate.ts";
const ROUTER_V7_EXTENSION_FILE = "router-v7.ts";

type Env = Readonly<Record<string, string | undefined>>;

export interface AutoConsent { readonly disclosure: string; readonly sha256: string; readonly at: string }
export interface AutoState {
  readonly schema: typeof AUTO_SCHEMA;
  readonly enabled: boolean;
  readonly openaiKeyFile: string | null;
  readonly jevConsent: AutoConsent | null;
  readonly jevKeyFile: string | null;
  readonly updatedAt: string;
}
export type AutoRead =
  | { readonly kind: "absent" }
  | { readonly kind: "ok"; readonly state: AutoState }
  | { readonly kind: "invalid"; readonly why: string };

const expandHome = (p: string): string => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

export function autoConfigPath(env: Env = process.env): string {
  const o = env[AUTO_CONFIG_ENV];
  return o !== undefined && o.trim() !== "" ? expandHome(o.trim()) : join(homedir(), ".config", "phi-router", "auto.json");
}

const LEGACY_KEYS = ["enabled", "jevConsent", "jevKeyFile", "schema", "updatedAt"].join(",");
const STATE_KEYS = ["enabled", "jevConsent", "jevKeyFile", "openaiKeyFile", "schema", "updatedAt"].join(",");
const CONSENT_KEYS = ["at", "disclosure", "sha256"].join(",");
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function parseConsent(v: unknown): AutoConsent | null | undefined {
  if (v === null) return null;
  if (!isObject(v) || Object.keys(v).sort().join(",") !== CONSENT_KEYS) return undefined;
  const { disclosure, sha256, at } = v;
  if (typeof disclosure !== "string" || typeof sha256 !== "string" || !/^[0-9a-f]{12}$/.test(sha256) || typeof at !== "string") return undefined;
  return { disclosure, sha256, at };
}

/** Parse auto.json text, fail closed (exact key set, exact types, absolute key file path). */
export function parseAutoState(text: string): AutoRead {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { kind: "invalid", why: "not JSON" }; }
  if (!isObject(raw)) return { kind: "invalid", why: "not a JSON object" };
  if (Object.keys(raw).sort().join(",") !== (raw.schema === LEGACY_SCHEMA ? LEGACY_KEYS : STATE_KEYS)) return { kind: "invalid", why: `keys must be exactly ${STATE_KEYS}` };
  if (raw.schema !== AUTO_SCHEMA && raw.schema !== LEGACY_SCHEMA) return { kind: "invalid", why: `schema is not ${AUTO_SCHEMA}` };
  if (typeof raw.enabled !== "boolean") return { kind: "invalid", why: "enabled must be a boolean" };
  if (typeof raw.updatedAt !== "string") return { kind: "invalid", why: "updatedAt must be a string" };
  const jevConsent = parseConsent(raw.jevConsent);
  if (jevConsent === undefined) return { kind: "invalid", why: "jevConsent must be null or {disclosure, sha256 (12 hex), at}" };
  const k = raw.jevKeyFile;
  if (k !== null && (typeof k !== "string" || !isAbsolute(k) || k.length > 4096 || /[\u0000-\u001f]/.test(k))) return { kind: "invalid", why: "jevKeyFile must be null or an absolute path" };
  const openai = raw.schema === LEGACY_SCHEMA ? null : raw.openaiKeyFile;
  if (openai !== null && (typeof openai !== "string" || !isAbsolute(openai) || openai.length > 4096 || /[\u0000-\u001f]/.test(openai))) return { kind: "invalid", why: "openaiKeyFile must be null or an absolute path" };
  // Preserve enabled state and legacy records, but never reinterpret a Jev file/consent as OpenAI auth/approval.
  return { kind: "ok", state: { schema: AUTO_SCHEMA, enabled: raw.enabled, openaiKeyFile: openai, jevConsent, jevKeyFile: k, updatedAt: raw.updatedAt } };
}

export function readAutoState(path: string): AutoRead {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? { kind: "absent" } : { kind: "invalid", why: "unreadable" };
  }
  return parseAutoState(text);
}

/** Atomic write, mode 0600, directory 0700 (created when missing). */
export function writeAutoState(path: string, state: AutoState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** The Jev egress agreement in auto.json is for the current disclosure text (version and sha256 prefix both match). */
export function jevConsentCurrent(c: AutoConsent | null | undefined): boolean {
  return c != null && c.disclosure === JEV_DISCLOSURE_VERSION && c.sha256 === jevDisclosureSha();
}

export const currentJevConsent = (now: Date): AutoConsent => ({ disclosure: JEV_DISCLOSURE_VERSION, sha256: jevDisclosureSha(), at: now.toISOString() });

export type KeyFileCheck = { readonly ok: true; readonly path: string; readonly warning: string | null } | { readonly ok: false; readonly why: string };

/**
 * The installer's key-file rules: a regular file with a TYPESAFE_API_KEY= line (parsed with api-key.ts keyFromEnvFile),
 * warned about when group- or world-readable. Returns the absolute path; never the key.
 */
function checkKeyFile(raw: string, name: string, parse: (text: string) => string): KeyFileCheck {
  const path = expandHome(raw.trim());
  // Failure messages never repeat the text given: it may be a pasted key instead of a path.
  if (path === "" || !isAbsolute(path)) return { ok: false, why: `that is not an absolute path (or ~/...) to an env file with a ${name}= line` };
  let st;
  try { st = statSync(path); } catch { return { ok: false, why: "no file at that path" }; }
  if (!st.isFile()) return { ok: false, why: "that path is not a regular file" };
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return { ok: false, why: "the file is not readable" }; }
  if (parse(text) === "") return { ok: false, why: `the file has no ${name}= line with a value` };
  const warning = (st.mode & 0o077) !== 0 ? `${path} is readable by other users (chmod 600 ${path})` : null;
  return { ok: true, path, warning };
}

export const checkJevKeyFile = (raw: string): KeyFileCheck => checkKeyFile(raw, "TYPESAFE_API_KEY", keyFromEnvFile);
export const checkOpenAIKeyFile = (raw: string): KeyFileCheck => checkKeyFile(raw, "OPENAI_API_KEY", openAIKeyFromEnvFile);

export type AutoDecision =
  | { readonly active: true; readonly state: AutoState }
  | { readonly active: false; readonly reason: "flag_path" | "subagent_child" | "absent" | "off" | "invalid" | "consent_outdated"; readonly why: string };

/**
 * Whether this Phi process runs router v7 through /auto. An explicit router flag or extension loaded with -e takes
 * precedence; a sub-agent child (PI_SUBAGENT_ID) never routes; otherwise only a valid auto.json with enabled true and a
 * OpenAI destination approval is already granted; auth is separate from the enabled choice.
 */
export function autoDecision(input: { readonly argv: readonly string[]; readonly env: Env; readonly read: AutoRead }): AutoDecision {
  const flagged = input.argv.some((a, i) => {
    const extension = a === "-e" || a === "--extension" ? input.argv[i + 1] ?? ""
      : a.startsWith("-e=") ? a.slice(3) : a.startsWith("--extension=") ? a.slice(12) : "";
    const isRouterV7Extension = extension === ROUTER_V7_EXTENSION_FILE || extension.endsWith(`/${ROUTER_V7_EXTENSION_FILE}`) || extension.endsWith(`\\${ROUTER_V7_EXTENSION_FILE}`);
    return a === AUTO_GATE_FLAG_ARG || a.startsWith(`${AUTO_GATE_FLAG_ARG}=`) || a.endsWith(GATE_EXTENSION_FILE) || isRouterV7Extension;
  });
  if (flagged) return { active: false, reason: "flag_path", why: "this Phi was started with the router flags (the retired phir alias or a harness); that path is in control and /auto does nothing here" };
  if ((input.env.PI_SUBAGENT_ID ?? "") !== "") return { active: false, reason: "subagent_child", why: "sub-agent child: the parent session routes it" };
  const r = input.read;
  if (r.kind === "absent") return { active: false, reason: "absent", why: "not set up (run /auto on)" };
  if (r.kind === "invalid") return { active: false, reason: "invalid", why: `auto.json is invalid (${r.why}); run /auto on to rewrite it` };
  if (!r.state.enabled) return { active: false, reason: "off", why: "off (/auto on turns it on)" };
  return { active: true, state: r.state };
}
