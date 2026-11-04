import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Ambient OPENAI_API_KEY belongs to Phi/task workers, not this classifier.
export const OPENAI_KEY_ENV = "PHI_ROUTER_OPENAI_API_KEY";
export const OPENAI_KEY_FILE_ENV = "PHI_ROUTER_OPENAI_KEY_FILE";
export const OPENAI_KEY_HOLDER = Symbol.for("phi-router.openai-key.v1");
const REVOKED = Symbol.for("phi-router.openai-key.revoked.v1");
const LITERALS = Symbol.for("phi-router.openai-redaction-literals.v1");
type Source = "env" | "file" | "none";
interface HeldKey { readonly key: string; readonly source: Source }
const OFF: HeldKey = Object.freeze({ key: "", source: "none" });
let cache: { readonly path: string; readonly key: string } | null = null;

/** Literal knowledge is independent of auth acceptance, survives reload, and never enters process.env. */
function literalSet(): Set<string> {
  let d = Object.getOwnPropertyDescriptor(globalThis, LITERALS);
  if (d === undefined) {
    Object.defineProperty(globalThis, LITERALS, { value: Object.freeze(new Set<string>()), configurable: false, writable: false, enumerable: false });
    d = Object.getOwnPropertyDescriptor(globalThis, LITERALS)!;
  }
  const value: unknown = d.value;
  if (!("value" in d) || d.configurable !== false || d.writable !== false || d.enumerable !== false ||
      !(value instanceof Set) || Object.getPrototypeOf(value) !== Set.prototype || Object.getOwnPropertyNames(value).length !== 0)
    throw new TypeError("invalid OpenAI redaction holder");
  // Use intrinsic methods, not a potentially overridden method on the holder.
  Set.prototype.values.call(value);
  return value;
}
export function registerOpenAIKeyLiteral(key: string): void {
  if (key.length >= 8) Set.prototype.add.call(literalSet(), key);
}
function held(): HeldKey | null {
  const d = Object.getOwnPropertyDescriptor(globalThis, OPENAI_KEY_HOLDER);
  if (d === undefined) return null;
  try {
    const v: unknown = d.value;
    if (!("value" in d) || d.writable !== false || d.configurable !== false || d.enumerable !== false ||
        typeof v !== "object" || v === null || (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) || !Object.isFrozen(v)) return OFF;
    const ds = Object.getOwnPropertyDescriptors(v);
    if (Reflect.ownKeys(ds).length !== 2 || !Object.hasOwn(ds, "key") || !Object.hasOwn(ds, "source")) return OFF;
    const key = ds.key!, source = ds.source!;
    if (!("value" in key) || !("value" in source) || key.writable !== false || source.writable !== false ||
        key.configurable !== false || source.configurable !== false || typeof key.value !== "string" ||
        (source.value !== "env" && source.value !== "file" && source.value !== "none")) return OFF;
    return { key: key.value, source: source.value };
  } catch { return OFF; }
}

/** Dedicated file format: OPENAI_API_KEY=…, not a TypeSafe/gateway file. */
export function keyFromEnvFile(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?OPENAI_API_KEY\s*=\s*(.*)$/.exec(line);
    if (m === null) continue;
    let value = m[1]!.trim();
    // As the Jev parser (src/layers/jev/api-key.ts): a quoted value, then an optional trailing comment.
    const quoted = /^(["'])(.*?)\1\s*(?:#.*)?$/.exec(value);
    if (quoted !== null) value = quoted[2]!;
    else value = value.replace(/\s+#.*$/, "");
    return value;
  }
  return "";
}
function configuredKey(env: Readonly<Record<string, string | undefined>>): string {
  const direct = env[OPENAI_KEY_ENV] ?? "";
  if (direct !== "") return direct;
  const raw = env[OPENAI_KEY_FILE_ENV]?.trim();
  if (!raw) return "";
  const path = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  if (cache?.path === path) return cache.key;
  let key = "";
  try { key = keyFromEnvFile(readFileSync(path, "utf8")); } catch { /* no auth, no egress */ }
  cache = { path, key };
  return key;
}
function resolveUnrevoked(env: Readonly<Record<string, string | undefined>>): string {
  const configured = configuredKey(env);
  registerOpenAIKeyLiteral(configured);
  if (env === process.env) {
    const h = held();
    if (h !== null) { registerOpenAIKeyLiteral(h.key); return h.key; }
  }
  return configured;
}
export function resolveOpenAIApiKey(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const key = resolveUnrevoked(env);
  if (env === process.env && Object.getOwnPropertyDescriptor(globalThis, REVOKED) !== undefined) return "";
  return key;
}
/** Off for the rest of the process. `rejected`: OpenAI answered 401, so the saved key itself is bad, not just changed. */
export function revokeOpenAIAuthentication(reason: "changed" | "rejected" = "changed"): void {
  if (Object.getOwnPropertyDescriptor(globalThis, REVOKED) === undefined)
    Object.defineProperty(globalThis, REVOKED, { value: reason, configurable: false, writable: false, enumerable: false });
}
export const openAIKeyRejected = (): boolean => Object.getOwnPropertyDescriptor(globalThis, REVOKED)?.value === "rejected";
export function openAIKeyLiterals(env: Readonly<Record<string, string | undefined>> = process.env): readonly string[] {
  resolveUnrevoked(env);
  return [...Set.prototype.values.call(literalSet())];
}
export function hideOpenAIKeyFromEnvironment(env: Record<string, string | undefined> = process.env): { readonly source: Source; readonly removed: readonly string[] } {
  const removed = [OPENAI_KEY_ENV, OPENAI_KEY_FILE_ENV].filter((k) => env[k] !== undefined);
  try {
    const key = resolveUnrevoked(env);
    let source: Source = key === "" ? "none" : env[OPENAI_KEY_ENV] ? "env" : "file";
    if (env === process.env) {
      const prior = held();
      if (prior === null) Object.defineProperty(globalThis, OPENAI_KEY_HOLDER, {
        value: Object.freeze({ key, source }), configurable: false, writable: false, enumerable: false,
      });
      else source = prior.source;
    }
    return { source, removed };
  } finally {
    for (const name of removed) delete env[name];
  }
}
