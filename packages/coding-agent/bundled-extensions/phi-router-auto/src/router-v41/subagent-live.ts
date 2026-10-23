/**
 * Router v6 §v6.10.5 live helpers for Phi's built-in `subagent` tool (exo.65; docs/research/2026-10-09-subagent-routing.md):
 * - named-agent model lookup mirroring Phi's `discoverAgents` (user dir `<agentDir>/agents`, nearest `<cwd>/.pi/agents`,
 *   `agentScope` user | project | both, project overrides user; agents are keyed by frontmatter `name`);
 * - parsing of the run records Phi returns in the tool result (`details.runs[]`) and in the background
 *   `subagent-results` custom message: applied model + thinking level, served model, child cost.
 * Pure except for the directory reads in `agentModelLookup`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExactAction } from "../contracts/core.ts";

export const SUBAGENT_RESULTS_CUSTOM_TYPE = "subagent-results" as const;

/**
 * Phi's agent dir as core's `getAgentDir()` resolves it (packages/coding-agent/src/config.ts): PHI_CODING_AGENT_DIR, then
 * PI_CODING_AGENT_DIR (an empty value is unset), through `normalizePath` (a leading `~` expanded, a `file://` URL converted);
 * else ~/.pi/agent.
 */
export function defaultPhiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.PHI_CODING_AGENT_DIR || env.PI_CODING_AGENT_DIR;
  if (!dir) return join(homedir(), ".pi", "agent");
  if (dir === "~") return homedir();
  if (dir.startsWith("~/") || (process.platform === "win32" && dir.startsWith("~\\"))) return join(homedir(), dir.slice(2));
  if (/^file:\/\//.test(dir)) return fileURLToPath(dir);
  return dir;
}

/** Minimal frontmatter reader (`---` block of `key: value` lines), as Phi's agent definitions use. */
export function parseAgentFrontmatter(content: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (m === null) return {};
  const out: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (kv === null) continue;
    out[kv[1]!] = kv[2]!.trim().replace(/^["'](.*)["']$/, "$1");
  }
  return out;
}

function agentsIn(dir: string | null): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (dir === null || !existsSync(dir)) return out;
  let names: string[];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith(".md")) continue;
    let fm: Record<string, string>;
    try { fm = parseAgentFrontmatter(readFileSync(join(dir, n), "utf8")); } catch { continue; }
    if (!fm.name || !fm.description) continue; // Phi skips definitions without name + description
    out.set(fm.name, fm.model !== undefined && fm.model !== "" ? fm.model : null);
  }
  return out;
}

function nearestProjectAgentsDir(cwd: string): string | null {
  let cur = cwd;
  for (;;) {
    const c = join(cur, ".pi", "agents");
    try { if (statSync(c).isDirectory()) return c; } catch { /* keep walking */ }
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/**
 * agentModel(name) for routeSubagentCall: a string = the definition pins a model (held); null = defined without a model
 * (routed); undefined = not found or unreadable (held `agent_model_unknown`, Phi's own behaviour stands).
 */
export function agentModelLookup(opts: { readonly cwd: string; readonly agentScope?: unknown; readonly agentDir?: string }): (name: string) => string | null | undefined {
  const scope = opts.agentScope === "project" || opts.agentScope === "both" ? opts.agentScope : "user";
  const user = scope === "project" ? new Map<string, string | null>() : agentsIn(join(opts.agentDir ?? defaultPhiAgentDir(), "agents"));
  const project = scope === "user" ? new Map<string, string | null>() : agentsIn(nearestProjectAgentsDir(opts.cwd));
  const all = new Map([...user, ...project]);
  return (name) => (all.has(name) ? all.get(name)! : undefined);
}

/** One child run as Phi reports it (tool result or background results message). */
export interface SubagentRunReport {
  readonly runId: string | null;
  readonly name: string | null;
  readonly status: string | null;
  /** Settled (not running / queued): its usage is final. */
  readonly final: boolean;
  /** Applied `provider/model:level` as Phi reports it (`unknown` parts kept). */
  readonly appliedSpec: string;
  readonly applied: ExactAction | null;
  readonly served: string | null;
  readonly costUsd: number | null;
}

const PENDING = new Set(["running", "queued", "pending", "starting", "launched"]);
const EFFORTS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function subagentRunsFrom(details: unknown): readonly SubagentRunReport[] {
  const runs = (details as { runs?: unknown } | null | undefined)?.runs;
  if (!Array.isArray(runs)) return [];
  return runs.filter((r): r is Record<string, unknown> => r !== null && typeof r === "object").map((r) => {
    const model = typeof r.model === "string" && r.model.includes("/") ? r.model : null;
    const level = typeof r.thinkingLevel === "string" ? r.thinkingLevel : null;
    const [providerId, ...rest] = (model ?? "").split("/");
    const applied = model !== null && level !== null && EFFORTS.has(level) && providerId !== "" && rest.join("/") !== ""
      ? Object.freeze({ providerId: providerId!, modelId: rest.join("/"), effort: level as ExactAction["effort"] }) : null;
    const status = typeof r.status === "string" ? r.status : null;
    const cost = (r.usage as { cost?: unknown } | undefined)?.cost;
    return Object.freeze({
      runId: typeof r.runId === "string" ? r.runId : typeof r.id === "string" ? r.id : null,
      name: typeof r.name === "string" ? r.name : null,
      status, final: status !== null && !PENDING.has(status),
      appliedSpec: `${model ?? "unknown"}:${level ?? "unknown"}`, applied,
      served: typeof r.servedModel === "string" && r.servedModel !== "" ? r.servedModel : null,
      costUsd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null,
    });
  });
}
