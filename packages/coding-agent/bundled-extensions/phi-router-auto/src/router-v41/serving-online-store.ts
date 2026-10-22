/**
 * OWNER: router-v5 `serving` online health. Per-process snapshot I/O of the online estimates (serving-online.ts):
 * loaded once at install, written atomically (temp file + rename) after each update when params.serving.online.persist.
 * Several processes sharing the file are last-writer-wins (no merge); each process keeps its own in-memory state.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { parseSnapshot, snapshotJson, type OnlineHealth } from "./serving-online.ts";

/** `PHI_ROUTER_SERVING_HEALTH_PATH` overrides the default ~/.local/state/phi-router/serving-health.json. */
export function defaultServingHealthPath(env: NodeJS.ProcessEnv = process.env): string {
  const o = env.PHI_ROUTER_SERVING_HEALTH_PATH;
  return typeof o === "string" && o.trim() !== "" ? o : join(homedir(), ".local", "state", "phi-router", "serving-health.json");
}

export type SnapshotLoad = { readonly kind: "loaded"; readonly health: OnlineHealth } | { readonly kind: "absent" } | { readonly kind: "invalid"; readonly reason: string };

export function loadServingHealth(path: string): SnapshotLoad {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? { kind: "absent" } : { kind: "invalid", reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const h = parseSnapshot(JSON.parse(text));
    return h === null ? { kind: "invalid", reason: "not a phi-router.serving-health.v1 snapshot" } : { kind: "loaded", health: h };
  } catch (error) {
    return { kind: "invalid", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Atomic write: a sibling temp file renamed over the target. */
export function saveServingHealth(path: string, health: OnlineHealth, nowMs: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(snapshotJson(health, nowMs))}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}
