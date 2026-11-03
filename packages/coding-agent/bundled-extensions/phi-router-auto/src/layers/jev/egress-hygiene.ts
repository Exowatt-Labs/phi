/**
 * Jev egress hygiene (SPEC §5, human decision 2026-10-10: Jev input is fully allowed). Nothing here decides WHETHER
 * content may be sent; it keeps the two hygiene rules and the local record:
 *  - secrets: every state minted for content that is not a labelled public benchmark item (real Phi sessions, untagged
 *    input, unknown labels) is redacted (redact.ts) and re-scanned; any redactor error or leftover detection throws
 *    JevEgressRefused (fail closed). Every other state still loses literal secret env values (redactLiterals);
 *  - a local audit row is written before a redacted state can be sent (a write failure throws → nothing is sent);
 *  - off switch: `PHI_ROUTER_REAL_SESSION_JEV=off` (env) or setRealSessionJevRuntime(false) stops non-benchmark egress.
 * Ground truth is excluded by the builders' projections (public-state.ts), not here.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fileKeyLiterals } from "./api-key.ts";
import { openAIKeyLiterals } from "../openai/api-key.ts";
import { JevEgressRefused } from "./egress-error.ts";
import { detectSecrets, redactText, secretEnvLiterals, type RedactOptions } from "./redact.ts";

/** Env off switch: `off` / `0` / `false` / `no` / `disabled` stops all non-benchmark Jev egress. */
export const REAL_SESSION_JEV_ENV = "PHI_ROUTER_REAL_SESSION_JEV" as const;
/** Env override of the audit log path. */
export const JEV_EGRESS_AUDIT_PATH_ENV = "PHI_ROUTER_JEV_EGRESS_AUDIT" as const;
/** `1` → the audit row also carries the redacted request body. */
export const JEV_EGRESS_AUDIT_BODY_ENV = "PHI_ROUTER_JEV_EGRESS_AUDIT_BODY" as const;
/** Default audit log (outside the repository) and its size-bounded rotation. */
export const JEV_EGRESS_AUDIT = Object.freeze({ path: "~/.local/state/phi-router/jev-egress-audit.jsonl", maxBytes: 10 * 1024 * 1024, keep: 3 });
/** Upper bound on any one text field of a real-session state (declared projection limit). */
export const REAL_SESSION_TEXT_CHARS = 30_000;

// ---------- off switch ----------

let runtimeEnabled = true;

/** Process-wide runtime switch (the env switch, when off, still wins). */
export function setRealSessionJevRuntime(enabled: boolean): void {
  runtimeEnabled = enabled === true;
}

export function realSessionJevStatus(env: Readonly<Record<string, string | undefined>> = process.env): { readonly enabled: boolean; readonly reason: string } {
  const v = (env[REAL_SESSION_JEV_ENV] ?? "").trim().toLowerCase();
  if (["off", "0", "false", "no", "disabled"].includes(v)) return { enabled: false, reason: `${REAL_SESSION_JEV_ENV}=${v}` };
  if (!runtimeEnabled) return { enabled: false, reason: "runtime switch off" };
  return { enabled: true, reason: "on" };
}

export function assertRealSessionJevEnabled(env?: Readonly<Record<string, string | undefined>>): void {
  const s = realSessionJevStatus(env);
  if (!s.enabled) throw new JevEgressRefused(`non-benchmark Jev egress is switched off (${s.reason})`);
}

// ---------- redaction of a whole state ----------

export function redactOptions(env: Readonly<Record<string, string | undefined>> = process.env): RedactOptions {
  return { literals: [...secretEnvLiterals(env), ...fileKeyLiterals(env), ...openAIKeyLiterals(env)], home: homedir() };
}

type Json = string | number | boolean | null | readonly Json[] | { readonly [k: string]: Json };

/**
 * Redact every string (values and keys) of a JSON state, then re-scan: any remaining detection, any non-JSON value, or
 * any redactor error throws JevEgressRefused (fail closed). Returns the redacted copy and per-kind counts.
 */
export function redactState(state: unknown, options: RedactOptions): { readonly state: Json; readonly counts: Readonly<Record<string, number>> } {
  const counts: Record<string, number> = {};
  const walk = (v: unknown, depth: number): Json => {
    if (depth > 64) throw new JevEgressRefused("state nesting too deep to scan");
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") { if (!Number.isFinite(v)) throw new JevEgressRefused("non-finite number in state"); return v; }
    if (typeof v === "string") {
      const r = redactText(v, options);
      for (const [k, n] of Object.entries(r.counts)) counts[k] = (counts[k] ?? 0) + n;
      return r.text;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (typeof v === "object") {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new JevEgressRefused("non-plain object in state");
      const out: Record<string, Json> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (x === undefined) continue;
        out[walk(k, depth + 1) as string] = walk(x, depth + 1);
      }
      return out;
    }
    throw new JevEgressRefused(`unscannable ${typeof v} in state`);
  };
  let out: Json;
  try {
    out = walk(state, 0);
  } catch (error) {
    if (error instanceof JevEgressRefused) throw error;
    throw new JevEgressRefused(`redaction failed: ${(error as Error)?.name ?? "error"}`);
  }
  const left = scanState(out, options);
  if (left.length > 0) throw new JevEgressRefused(`unredactable content after redaction (${left.join(",")})`);
  return { state: out, counts: Object.freeze(counts) };
}

/** Kinds still detected anywhere in a JSON state (empty = clean). Throws on unscannable input. */
export function scanState(state: unknown, options: RedactOptions): string[] {
  const found = new Set<string>();
  const walk = (v: unknown, depth: number): void => {
    if (depth > 64) throw new JevEgressRefused("state nesting too deep to scan");
    if (typeof v === "string") { for (const k of detectSecrets(v, options)) found.add(k); return; }
    if (v === null || typeof v === "number" || typeof v === "boolean") return;
    if (Array.isArray(v)) { v.forEach((x) => walk(x, depth + 1)); return; }
    if (typeof v === "object") { for (const [k, x] of Object.entries(v as Record<string, unknown>)) { walk(k, depth + 1); walk(x, depth + 1); } return; }
    throw new JevEgressRefused(`unscannable ${typeof v} in state`);
  };
  walk(state, 0);
  return [...found].sort();
}

/**
 * Remove literal secret env values (secretEnvLiterals, plus the Jev key when process.env no longer shows it) from every
 * string of a JSON state; returns the input object itself when nothing matched, so public benchmark states (which never
 * contain them) keep their exact bytes.
 */
export function redactLiterals<T>(state: T, literals: readonly string[] = [...secretEnvLiterals(process.env), ...fileKeyLiterals(), ...openAIKeyLiterals()]): { readonly state: T; readonly hits: number } {
  if (literals.length === 0) return { state, hits: 0 };
  let hits = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      let t = v;
      for (const lit of literals) {
        const parts = t.split(lit);
        if (parts.length > 1) { hits += parts.length - 1; t = parts.join("[REDACTED_ENV_SECRET]"); }
      }
      return t;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [walk(k) as string, walk(x)]));
    return v;
  };
  const out = walk(state) as T;
  return hits === 0 ? { state, hits: 0 } : { state: out, hits };
}

// ---------- audit log ----------

export function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** Audit path: the env override, else a temp file under the node test runner (tests never touch the real log), else the default. */
export function auditPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const o = env[JEV_EGRESS_AUDIT_PATH_ENV];
  if (typeof o === "string" && o !== "") return expandHome(o);
  if (typeof env.NODE_TEST_CONTEXT === "string" && env.NODE_TEST_CONTEXT !== "") return join(tmpdir(), `phi-router-jev-egress-audit-test-${process.pid}.jsonl`);
  return expandHome(JEV_EGRESS_AUDIT.path);
}

/** Size-bounded rotation: when the file would exceed maxBytes, path.(keep-1) … path.1 shift up and path → path.1. */
function rotateIfNeeded(path: string, incoming: number, maxBytes: number, keep: number): void {
  let size = 0;
  try { size = statSync(path).size; } catch { return; }
  if (size + incoming <= maxBytes) return;
  for (let i = keep - 1; i >= 1; i--) {
    const from = `${path}.${i}`;
    if (existsSync(from)) renameSync(from, `${path}.${i + 1}`);
  }
  renameSync(path, `${path}.1`);
}

/**
 * Append one audit row (synchronous). Throws on any failure — the caller must not send when the row cannot be written.
 * Rows never contain the API key or a secret env value; the body is included only when JEV_EGRESS_AUDIT_BODY_ENV=1.
 */
export function writeEgressAudit(row: Record<string, unknown>, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const path = auditPath(env);
  const line = `${JSON.stringify({ schema: "phi-router.jev-egress-audit.v2", at: new Date().toISOString(), cwd: process.cwd(), ...row })}\n`;
  for (const lit of [...secretEnvLiterals(env), ...fileKeyLiterals(env), ...openAIKeyLiterals(env)]) if (line.includes(lit)) throw new JevEgressRefused("audit row would contain a secret env value");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  rotateIfNeeded(path, Buffer.byteLength(line), JEV_EGRESS_AUDIT.maxBytes, JEV_EGRESS_AUDIT.keep);
  appendFileSync(path, line, { mode: 0o600 });
  return path;
}

export function auditIncludesBody(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env[JEV_EGRESS_AUDIT_BODY_ENV] === "1";
}
