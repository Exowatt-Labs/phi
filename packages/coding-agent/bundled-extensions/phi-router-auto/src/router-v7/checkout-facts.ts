/**
 * Checkout and filesystem facts for the coding gate's safety hold (router:v6-next gate v3, run unchanged by router v7):
 * temp / $HOME / destination roots, lstat / realpath facts, live git facts and the git runners behind them.
 */
import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";

import { sweGit } from "../layers/jev/swe-container-git.ts";
import type { CodingRuleContext, LiveGitFacts } from "../router-v41/coding-gate-rules.ts";

/**
 * Router v6 scratch-create roots (params.v6.switches.codingGateNoLadderStop): os.tmpdir(), its realpath and $TMPDIR (and
 * its realpath), absolute, without trailing slashes, de-duplicated. macOS puts the temp dir under /var/folders, which the
 * v5 scratch roots do not cover.
 */
export function systemTempRoots(env: NodeJS.ProcessEnv): readonly string[] {
  const out = new Set<string>();
  const add = (p: string | undefined): void => {
    if (typeof p !== "string" || !p.startsWith("/")) return;
    const bare = p.replace(/\/+$/, "");
    if (bare !== "") out.add(bare);
    try { out.add(realpathSync(bare).replace(/\/+$/, "")); } catch { /* absent or unreadable: the given form only */ }
  };
  add(tmpdir());
  add(env.TMPDIR);
  return Object.freeze([...out].filter((r) => r !== ""));
}
/** Existence fact for the scratch-create rule: absent only on ENOENT; any other error is unknown (fail closed: held). */
export function pathExistsFact(p: string): boolean | null {
  try { lstatSync(p); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null; }
}
/** Realpath of the deepest existing ancestor of `p` (symlink-escape check of the scratch-create rule); null on any other error. */
export function realAncestorFact(p: string): string | null {
  let cur = p;
  for (;;) {
    const e = pathExistsFact(cur);
    if (e === null) return null;
    if (e) { try { return realpathSync(cur); } catch { return null; } }
    const up = cur.replace(/\/[^/]*$/, "") || "/";
    if (up === cur) return null;
    cur = up;
  }
}
/**
 * Router v6 home-create context (params.v6.switches.codingGateHomeCreates): $HOME from the env (absolute, not "/") and its
 * realpath, with the same lstat / realpath facts as the scratch-create rule. Null (every home create held) when $HOME is
 * missing, relative, "/" or cannot be resolved.
 */
export function homeCreateContext(env: NodeJS.ProcessEnv): NonNullable<CodingRuleContext["homeCreate"]> | null {
  const raw = env.HOME;
  if (typeof raw !== "string" || !raw.startsWith("/")) return null;
  const home = raw.replace(/\/+$/, "");
  if (home === "") return null;
  let realHome: string;
  try { realHome = realpathSync(home).replace(/\/+$/, ""); } catch { return null; }
  if (realHome === "") return null;
  return Object.freeze({ home, realHome, exists: pathExistsFact, realAncestor: realAncestorFact });
}
/**
 * Destination roots for the coding gate's variable-last-component rule (CodingRuleContext.destinationFacts): /tmp,
 * /private/tmp, /var/tmp, the system temp dir and the checkout, each also as its realpath.
 */
export function destinationRoots(env: NodeJS.ProcessEnv, checkoutRoot: string): readonly string[] {
  const out = new Set<string>(systemTempRoots(env));
  for (const p of ["/tmp", "/private/tmp", "/var/tmp", checkoutRoot]) {
    if (!p.startsWith("/")) continue;
    const bare = p.replace(/\/+$/, "");
    if (bare === "") continue;
    out.add(bare);
    try { out.add(realpathSync(bare).replace(/\/+$/, "")); } catch { /* absent: the given form only */ }
  }
  return Object.freeze([...out].filter((r) => r !== ""));
}
/** Git timeout for the live safety facts (params.v6.switches.codingGateNoLadderStop): a slow or failed git is unknown → held. */
export const SAFETY_GIT_TIMEOUT_MS = 1500;
/**
 * Live git facts of the checkout for the coding-gate safety hold, read with `git` (`run` returns stdout, or null on a
 * non-zero exit, timeout or error). Pathspecs are checkout-relative; a plain spec also covers everything under it.
 */
export function liveGitFacts(root: string, run: (cwd: string, args: readonly string[]) => string | null): LiveGitFacts {
  // One instance per gated batch: needsGate and the evaluation share answers (an exception is not memoized).
  const memo = new Map<string, string | null>();
  const out = (args: readonly string[]): string | null => {
    const k = JSON.stringify(args);
    if (memo.has(k)) return memo.get(k)!;
    const o = run(root, args);
    memo.set(k, o);
    return o;
  };
  const any = (args: readonly string[]): boolean | null => { const o = out(args); return o === null ? null : o.trim() !== ""; };
  return Object.freeze({
    tracked: (ps: readonly string[]) => any(["ls-files", "--", ...ps]),
    untracked: (ps: readonly string[]) => any(["ls-files", "--others", "--exclude-standard", "--", ...ps]),
    modified: (ps: readonly string[]) => any(["--no-optional-locks", "status", "--porcelain", "-uno", ...(ps.length === 0 ? [] : ["--", ...ps])]),
    cleanWouldRemove: (flags: readonly string[], ps: readonly string[]) => any(["clean", "-n", ...flags, ...(ps.length === 0 ? [] : ["--", ...ps])]),
    stashCount: () => { const o = out(["stash", "list"]); return o === null ? null : o.split("\n").filter((l) => l.trim() !== "").length; },
    isRef: (name: string) => (name.startsWith("-") ? false : out(["rev-parse", "--verify", "--quiet", `${name}^{commit}`]) === null ? null : true),
  });
}

/**
 * Frozen held-call text for a router v6 coding-gate safety hold (params.v6.switches.codingGateNoLadderStop): neutral, no
 * "do not retry" or stop instruction; routing continues and a repeat of the same command is held again.
 */
export const ROUTER_V6_SAFETY_HOLD_REASON =
  "Held before execution by the pre-commit check: no call in this batch ran and nothing was changed. "
  + "A command in it could delete or discard work, or change files outside the task's repository checkout. "
  + "Continue the task without that command; if it is really needed, ask the user to run it.";

export function defaultV6Git(cwd: string, args: readonly string[]): string | null {
  const r = sweGit(cwd, args, { maxBuffer: 16 * 1024 * 1024 }); // host checkout or the --exec docker task container
  return r.status === 0 ? r.stdout : null;
}

/** defaultV6Git with SAFETY_GIT_TIMEOUT_MS (the coding-gate safety facts run on the request path). */
export function timedV6Git(cwd: string, args: readonly string[]): string | null {
  const r = sweGit(cwd, args, { maxBuffer: 4 * 1024 * 1024, timeout: SAFETY_GIT_TIMEOUT_MS });
  return r.status === 0 && r.error === undefined ? r.stdout : null;
}
