/**
 * Router-owned identifiers (SPEC §7). Prefixes are router conventions for
 * router-minted records; native Phi/provider IDs are preserved verbatim in
 * separate fields and never rewritten.
 */
import { randomUUID } from "node:crypto";

export const ID_PREFIXES = {
  request: "req_",
  agent: "agent_",
  task: "task_",
  call: "call_",
  attempt: "attempt_",
  tool: "tool_",
  context: "ctx_",
  catalogue: "cat_",
  action: "act_",
  decision: "dec_",
  calibration: "cal_",
  evaluation: "eval_",
  observation: "obs_",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;
export type RouterId<K extends IdKind> = `${(typeof ID_PREFIXES)[K]}${string}`;

/**
 * Mint a router-owned ID. Minting an ID never proves the underlying execution
 * unit occurred (SPEC §7): allocate `call_`/`attempt_`/`tool_` only at their
 * observed boundaries.
 */
export function mintId<K extends IdKind>(kind: K): RouterId<K> {
  return `${ID_PREFIXES[kind]}${randomUUID().replace(/-/g, "")}` as RouterId<K>;
}

export function isRouterId<K extends IdKind>(kind: K, value: unknown): value is RouterId<K> {
  return typeof value === "string" && value.startsWith(ID_PREFIXES[kind]) && value.length > ID_PREFIXES[kind].length;
}
