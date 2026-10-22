// Git for SWE cell workspaces, host or container. In an agent-in-container cell (--exec docker) the checkout lives in
// the task container (PHI_SWEBENCH_DOCKER_CONTAINER, root PHI_SWEBENCH_CONTAINER_ROOT, default /testbed) and the Phi
// process runs in an empty host placeholder dir, so the router's workspace git reads (pre-finish diff, untracked-file
// facts) run as `docker exec -w <dir> <container> git …`; otherwise plain host git in `cwd`. Same argv, same output.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { posix } from "node:path";

export const SWE_CONTAINER_ENV = "PHI_SWEBENCH_DOCKER_CONTAINER" as const;

/** The container dir a workspace path maps to, or null when `cwd` is a host path (no container cell, or outside it). */
export function containerDirOf(cwd: string, env: Readonly<Record<string, string | undefined>> = process.env, hostCwd: string = process.cwd()): string | null {
  const container = env[SWE_CONTAINER_ENV];
  if (!container) return null;
  const root = posix.normalize(env["PHI_SWEBENCH_CONTAINER_ROOT"] || "/testbed");
  if (cwd === root || cwd.startsWith(`${root}/`)) return cwd;
  if (cwd === hostCwd || cwd.startsWith(`${hostCwd}/`)) return posix.join(root, cwd.slice(hostCwd.length));
  return null;
}

export function sweGit(cwd: string, args: readonly string[], { maxBuffer, env = process.env, timeout }: { maxBuffer: number; env?: Readonly<Record<string, string | undefined>>; timeout?: number }): SpawnSyncReturns<string> {
  const dir = containerDirOf(cwd, env);
  const base = { PATH: env["PATH"] ?? "/usr/bin:/bin", GIT_TERMINAL_PROMPT: "0" };
  const limit = timeout === undefined ? {} : { timeout };
  if (dir === null) return spawnSync("git", [...args], { cwd, encoding: "utf8", maxBuffer, env: base, ...limit });
  const docker = env["PHI_SWEBENCH_DOCKER_BIN"] || "docker";
  const cliEnv = { ...base, HOME: env["HOME"] ?? "/tmp", ...(env["DOCKER_CONFIG"] ? { DOCKER_CONFIG: env["DOCKER_CONFIG"] } : {}), ...(env["DOCKER_HOST"] ? { DOCKER_HOST: env["DOCKER_HOST"] } : {}) };
  return spawnSync(docker, ["exec", "-w", dir, env[SWE_CONTAINER_ENV]!, "git", ...args], { encoding: "utf8", maxBuffer, env: cliEnv, ...limit });
}
