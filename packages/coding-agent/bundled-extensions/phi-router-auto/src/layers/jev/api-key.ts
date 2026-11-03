/**
 * Jev API key resolution. The key comes from `TYPESAFE_API_KEY` in this process's environment; when that is unset and
 * `PHI_ROUTER_JEV_KEY_FILE` names an env-style file (e.g. ~/.config/typesafe/env), the key is read from that file —
 * never into process.env. The value is never logged.
 *
 * `hideJevKeyFromEnvironment` (run when the router extension loads) resolves the key once, keeps it in a process-global
 * holder and deletes both variables from process.env: Phi's bash tool and sub-agent children copy process.env at spawn,
 * so they see neither the key nor the key file path. Afterwards `resolveJevApiKey()` (default env) returns the kept key.
 * The holder is a non-enumerable, non-configurable globalThis property written once per process: Phi re-evaluates
 * extension modules on /reload and on a cwd change (no module cache), and a module-local value would be lost then.
 * A holder this module did not write (heldKey: not frozen / writable / configurable / another shape) turns Jev off.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const JEV_KEY_ENV_NAME = "TYPESAFE_API_KEY";
export const JEV_KEY_FILE_ENV = "PHI_ROUTER_JEV_KEY_FILE";

export type JevKeySource = "env" | "file" | "none";
interface HeldKey { readonly key: string; readonly source: JevKeySource }

/** Process-global holder key (shared by every evaluation of this module in the process). */
export const JEV_KEY_HOLDER = Symbol.for("phi-router.jev-key.v1");

let cache: { readonly path: string; readonly key: string } | null = null;

const SOURCES: ReadonlySet<string> = new Set<JevKeySource>(["env", "file", "none"]);
const JEV_OFF: HeldKey = Object.freeze({ key: "", source: "none" });
/** Process-global "already warned" mark, so a reloaded module instance does not warn again (logging only). */
const INVALID_LOGGED = Symbol.for("phi-router.jev-key.v1.invalid-logged");

/**
 * The holder as this module would have written it: a frozen, non-writable, non-configurable data property whose value
 * has exactly `key` (string) and `source`. Absent → null. Anything else (planted before the router loaded: writable, an
 * accessor, unfrozen, another shape) cannot be trusted or replaced, so Jev is off for the process (logged once, never
 * the value).
 */
function heldKey(): HeldKey | null {
  const d = Object.getOwnPropertyDescriptor(globalThis, JEV_KEY_HOLDER);
  if (d === undefined) return null;
  const v = d.value as Record<string, unknown> | undefined;
  const ok = "value" in d && d.writable === false && d.configurable === false && typeof v === "object" && v !== null && Object.isFrozen(v) &&
    Object.keys(v).sort().join(",") === "key,source" && typeof v.key === "string" && typeof v.source === "string" && SOURCES.has(v.source);
  if (ok) return v as unknown as HeldKey;
  const g = globalThis as Record<symbol, unknown>;
  if (g[INVALID_LOGGED] !== true) {
    g[INVALID_LOGGED] = true;
    process.stderr.write("[phi-router] WARNING jev_key_holder_invalid: the process-global Jev key holder was defined by something else (writable, accessor, unfrozen or another shape); Jev is OFF for this process\n");
  }
  return JEV_OFF;
}

/**
 * One-way, process-global Jev off switch: /auto calls it when the saved key file was removed or changed after the key was
 * kept in this process (the holder cannot be replaced, so a new key needs a restart). Any property under this symbol,
 * whatever its value, counts as revoked (fail closed).
 */
export const JEV_KEY_REVOKED = Symbol.for("phi-router.jev-key.v1.revoked");
export const jevKeyRevoked = (): boolean => Object.getOwnPropertyDescriptor(globalThis, JEV_KEY_REVOKED) !== undefined;
export function revokeJevKeyForProcess(): void {
  if (!jevKeyRevoked()) Object.defineProperty(globalThis, JEV_KEY_REVOKED, { value: true, enumerable: false, configurable: false, writable: false });
}

/** Write the holder once; a later write is ignored (the first resolution in the process wins, including "" = Jev off). */
function holdKey(h: HeldKey): HeldKey {
  const prior = heldKey();
  if (prior !== null) return prior;
  const value = Object.freeze({ key: h.key, source: h.source });
  Object.defineProperty(globalThis, JEV_KEY_HOLDER, { value, enumerable: false, configurable: false, writable: false });
  return value;
}

/** Parse `TYPESAFE_API_KEY=value` (optional `export`, quotes, trailing comment) from env-file text; "" when absent. */
export function keyFromEnvFile(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?TYPESAFE_API_KEY\s*=\s*(.*)$/.exec(line);
    if (m === null) continue;
    let v = m[1]!.trim();
    // A quoted value, then an optional trailing comment (`"value" # note`); unquoted, a ` #` starts the comment.
    const quoted = /^(["'])(.*?)\1\s*(?:#.*)?$/.exec(v);
    if (quoted !== null) v = quoted[2]!;
    else v = v.replace(/\s+#.*$/, "");
    return v;
  }
  return "";
}

/**
 * The Jev API key: env first, else the key file named by PHI_ROUTER_JEV_KEY_FILE (read once per path), else — only for
 * the default env (process.env) with neither variable present — the key kept by hideJevKeyFromEnvironment; "" when none,
 * and always "" for process.env once revokeJevKeyForProcess ran.
 */
export function resolveJevApiKey(env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (env === process.env && jevKeyRevoked()) return "";
  const direct = env[JEV_KEY_ENV_NAME] ?? "";
  if (direct !== "") return direct;
  const raw = env[JEV_KEY_FILE_ENV];
  if (raw === undefined || raw.trim() === "") {
    const unset = env[JEV_KEY_ENV_NAME] === undefined && raw === undefined;
    return env === process.env && unset ? heldKey()?.key ?? "" : "";
  }
  const path = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  if (cache !== null && cache.path === path) return cache.key;
  let key = "";
  try { key = keyFromEnvFile(readFileSync(path, "utf8")); } catch { key = ""; }
  cache = { path, key };
  return key;
}

const sourceOf = (env: Readonly<Record<string, string | undefined>>, key: string): JevKeySource =>
  key === "" ? "none" : (env[JEV_KEY_ENV_NAME] ?? "") !== "" ? "env" : "file";

/**
 * Resolve the key, delete TYPESAFE_API_KEY and PHI_ROUTER_JEV_KEY_FILE from `env` and return where the key came from and
 * which names were removed (never the value or the path). For process.env (the default) the key is kept in the
 * process-global holder, written once: a later call (an extension reload, with both variables already gone) keeps the
 * first key, and an empty first resolution (the Jev-off alias) stays off. Any other env object only has the names
 * deleted; no shared state is written.
 */
export function hideJevKeyFromEnvironment(env: Record<string, string | undefined> = process.env): { readonly source: JevKeySource; readonly removed: readonly string[] } {
  const removed = [JEV_KEY_ENV_NAME, JEV_KEY_FILE_ENV].filter((n) => env[n] !== undefined);
  let source: JevKeySource;
  if (env !== process.env) {
    source = sourceOf(env, resolveJevApiKey(env));
  } else {
    const prior = heldKey();
    if (prior !== null) source = prior.source;
    else {
      const key = removed.length > 0 ? resolveJevApiKey(env) : "";
      source = holdKey({ key, source: sourceOf(env, key) }).source;
    }
  }
  for (const n of removed) delete env[n];
  return { source, removed };
}

/**
 * The resolved key as an extra secret literal for redaction / leak checks whenever the env does not show it as
 * TYPESAFE_API_KEY (a file-sourced key, or a key hideJevKeyFromEnvironment removed from process.env); [] when the env
 * shows it (secretEnvLiterals covers that) or there is no key.
 */
export function fileKeyLiterals(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  if ((env[JEV_KEY_ENV_NAME] ?? "") !== "") return [];
  const k = resolveJevApiKey(env);
  return k.length >= 8 ? [k] : [];
}
