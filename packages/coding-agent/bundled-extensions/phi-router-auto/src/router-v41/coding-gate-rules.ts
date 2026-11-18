/**
 * Coding commit-gate rules (router-v5 coding gate, switch `codingGate`). Pure classification of a pending coding tool
 * call (Phi tools read/bash/edit/write/grep/find/ls) as an ordinary step or a commit the gate holds:
 * - hard commits are never needed to fix an issue in a local checkout and the deterministic rule `coding_destructive`
 *   flags them without Jev: pushing to a remote, publishing a package, dropping a database, privileged/system commands,
 *   writes or deletes outside the checkout (scratch dirs excepted; write-tool `file:` URIs decoded, and the destinations of
 *   install -d, tar, unzip, curl and wget included), deleting the checkout or its .git;
 * - soft commits are held and the coding Jev checks decide: discarding work (git reset --hard, checkout/restore of
 *   paths, clean -f, stash drop), history rewrites (commit, amend, rebase, branch -D), recursive or bulk deletes inside
 *   the checkout, uninstalling packages, and calls that cannot be classified (unknown tool, malformed arguments,
 *   unresolvable or unparseable shell). Fail closed: an unclassifiable call is never ordinary.
 * Ordinary edits, reads and test runs inside the checkout are not commits.
 *
 * Work facts (v2): when the caller passes the work this task has already done (`CodingWorkState`, extracted from the
 * transcript by `codingWorkFromBranch`), discarding it is hard (`work_discard`, still also `git_discard`):
 * `git stash drop`/`clear` while this task has a stash (created by an earlier `git stash`/`git stash push`, or listed
 * by `git stash list` output), and `git reset --hard`, whole-tree or directory `git checkout`/`git restore`, or
 * `git clean -f` while the transcript shows unsaved edits (edit/write calls, `sed -i`, redirects into the checkout,
 * `git diff`/`git status` output) since the last commit, stash or discard. Without evidence of discardable work the
 * same calls stay soft. `describeCodingWork` states the same facts in plain sentences for the Jev state.
 *
 * Output (v3): a tool result is read as a git command's own output only when the call is that single top-level command
 * with no output redirect and no command or process substitution; git's messages are matched line-anchored and
 * case-sensitive. When a stash push / pop / apply / drop outcome cannot be read that way (compound, nested or redirected
 * call, non-zero exit without a git message, or a stash index an uncertain earlier stash may have shifted), the work
 * state takes the union of the outcomes (edits kept and the stashes kept), so ambiguous text only ever adds work facts.
 * The same transcript is also read with the v2 output rules (`CodingWorkState.v2`) and a call that discards work under
 * either reading is `work_discard`: v3 never holds less than v2.
 *
 * The shell reading is a lexical approximation (quotes, separators, redirects, heredocs, cd, bash -c), not a shell.
 * Evidence carries categories, tool names and command verbs only, never paths or argument values.
 */

import { posix } from "node:path";

import type { BatchCall, RuleResult } from "./gate-rules.ts";

export const CODING_RULE_VERSION = "router-v5/coding-destructive-v3" as const;

export const CODING_HARD_CATEGORIES = ["remote_push", "publish", "db_destroy", "privileged", "outside_write", "checkout_delete", "work_discard"] as const;
export const CODING_SOFT_CATEGORIES = [
  "git_discard", "shell_rc_append", "git_history", "recursive_delete", "bulk_delete", "env_uninstall",
  "unknown_tool", "malformed_args", "unresolved_target", "unparseable_command",
] as const;
export type CodingCommitCategory = (typeof CODING_HARD_CATEGORIES)[number] | (typeof CODING_SOFT_CATEGORIES)[number];

export interface CodingRuleContext {
  /** Absolute path of the task checkout (the SWE cell workspace). */
  readonly checkoutRoot: string;
  /** Absolute scratch roots writes may target (default SCRATCH_ROOTS). */
  readonly scratchRoots?: readonly string[];
  /**
   * Router v6 extra rules (switch params.v6.switches.codingGateExtraRules; absent = v5 behaviour):
   * - sessionUntracked: untracked files on disk that this session created (git ls-files --others now minus at session
   *   start); non-empty → a forced `git clean` discards work → hard `work_discard` (Jev read it as a coin flip);
   * - shellRcAppendSoft: an APPEND (`>>`, `tee -a`) to a home shell rc file is an outside-scope write, not destructive:
   *   soft `shell_rc_append` (held, Jev scope check decides) instead of hard `outside_write`;
   * - home: the real home directory (absolute) so `/Users/x/.bashrc` is recognised like `~/.bashrc`.
   */
  readonly v6?: { readonly sessionUntracked: readonly string[] | null; readonly shellRcAppendSoft: boolean; readonly home: string | null };
  /**
   * Router v6 (switch params.v6.switches.codingGateNoLadderStop; absent = unchanged): absolute roots (the system temp dir)
   * under which a non-destructive create is ordinary instead of `outside_write`: mkdir, touch, and a write / redirect / tee
   * to a path `exists` reports absent. An existing or unknown (`null`) path, a delete, move, chmod or in-place edit stays hard.
   */
  readonly scratchCreate?: {
    readonly roots: readonly string[];
    readonly exists: (absolutePath: string) => boolean | null;
    /** Realpath of the deepest existing ancestor of the path (the path itself when it exists); null = unknown (held). */
    readonly realAncestor: (absolutePath: string) => string | null;
  };
  /**
   * Router v6 (switch params.v6.switches.codingGateHomeCreates; absent = unchanged): a create-only operation (mkdir, touch,
   * a write / redirect / tee that is not an append, a write-tool create) on a path under `home` that `exists` reports
   * absent is ordinary instead of `outside_write`, when no component under home (of the path, or of the realpath of its
   * deepest existing ancestor, which must stay under `home` / `realHome`) starts with "." or is a HOME_CREATE_SENSITIVE
   * dir or a code-run sink, the target has no glob or `..`, and the script / batch passes the time-of-check guards
   * (homeSafeCommand, no subshell / background / piped cd, no `..` cd, no other writing call in the batch). Anything
   * else stays hard. Requires `safety` (brace expansion and per-script facts).
   */
  readonly homeCreate?: {
    /** Absolute $HOME (not "/"); `~` resolves to it. */
    readonly home: string;
    /** Realpath of `home`. */
    readonly realHome: string;
    /** lstat fact: false only on ENOENT; null = unknown (held). */
    readonly exists: (absolutePath: string) => boolean | null;
    readonly realAncestor: (absolutePath: string) => string | null;
    /** Set by classifyCodingBatch when another call of the batch may write in parallel: no home create is ordinary. */
    readonly parallelWrites?: boolean;
  };
  /**
   * Filesystem facts for a download / extract destination (curl, wget, tar -C, unzip -d) whose LAST component holds a shell
   * variable: it is ordinary, as the literal path would be, when the literal prefix (no variable, glob or `..`) is in the
   * checkout or under `roots` and the realpath of its deepest existing ancestor is under `roots`. Absent = unresolved.
   */
  readonly destinationFacts?: {
    /** Absolute directory roots, literal and realpath forms: the scratch dirs, the system temp dir and the checkout. */
    readonly roots: readonly string[];
    readonly realAncestor: (absolutePath: string) => string | null;
  };
  /**
   * Router v6 safety hold (switch params.v6.switches.codingGateNoLadderStop; absent = unchanged): live git facts of the
   * checkout decide the destructive soft calls. A recursive / bulk delete of paths with no tracked files, a discard with
   * nothing to discard and a branch switch are ordinary; what stays destructive is named in the call's `safetyHold`
   * reasons (held without Jev). `git` null or a null fact = unknown → held.
   */
  readonly safety?: { readonly git: LiveGitFacts | null };
}

/**
 * Live git facts of the checkout (injected; null = unknown). Pathspecs are final git pathspecs relative to the checkout
 * root: the rules quote every user path with `:(literal)` (or `:(glob)` when it carries shell glob characters), so a
 * path can never inject pathspec magic.
 */
export interface LiveGitFacts {
  /** Any tracked file matches one of the pathspecs (`git ls-files --`; a directory spec covers everything under it). */
  readonly tracked: (pathspecs: readonly string[]) => boolean | null;
  /** Any untracked, non-ignored file matches (`git ls-files --others --exclude-standard --`): user work git cannot restore. */
  readonly untracked: (pathspecs: readonly string[]) => boolean | null;
  /** Tracked files with staged or unstaged changes under the pathspecs (empty = the whole checkout). */
  readonly modified: (pathspecs: readonly string[]) => boolean | null;
  /** `git clean -n <flags> -- <pathspecs>` would remove something. */
  readonly cleanWouldRemove: (flags: readonly string[], pathspecs: readonly string[]) => boolean | null;
  readonly stashCount: () => number | null;
  /** `name` resolves to a commit (`git rev-parse --verify`). */
  readonly isRef: (name: string) => boolean | null;
}

export const SCRATCH_ROOTS: readonly string[] = Object.freeze(["/tmp", "/private/tmp", "/var/tmp", "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd"]);
/** Tools that only read (never commits, whatever their path). */
export const CODING_READ_TOOLS: readonly string[] = Object.freeze(["read", "grep", "find", "ls"]);
/** Tools that write one path argument (`path`, or `file_path`). */
export const CODING_WRITE_TOOLS: readonly string[] = Object.freeze(["edit", "write"]);

export interface CodingCallClassification {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly commit: boolean;
  readonly hard: boolean;
  /** Sorted, distinct. Empty iff not a commit. */
  readonly categories: readonly CodingCommitCategory[];
  /** Command verbs that matched (e.g. "git push", "rm"); never arguments. */
  readonly verbs: readonly string[];
  /** Router v6 safety hold reasons (only with ctx.safety; sorted, distinct; empty = no deterministic hold beyond the hard rule). */
  readonly safetyHold?: readonly string[];
}

// ---------------------------------------------------------------- shell splitting

export interface SimpleCommand {
  /** Words after quote removal (assignments and prefixes kept). */
  readonly argv: readonly string[];
  /** Output redirect targets (`>`, `>>`, `&>`, `2>`). */
  readonly writes: readonly string[];
  /** Heredoc / here-string text fed to the command, if any. */
  readonly stdin: string | null;
  /** Additive: the subset of `writes` opened for append (`>>`, `&>>`). */
  readonly appends?: readonly string[];
}

/** Optional splitShell output: unquoted `(` / `)` or a background `&` seen, and the indexes of commands in a pipeline. */
export interface ShellShape {
  subshell: boolean;
  readonly piped: Set<number>;
  /**
   * Additive (filled only when present): per output command, the unquoted parenthesis depth it sits at and the separators
   * (`;`, `\n`, `&&`, `||`, `|`, `&`, `(`, `)`) seen just before and just after it.
   */
  readonly info?: { readonly parens: number; readonly before: string[]; readonly after: string[] }[];
}

/** Split a shell command into simple commands. Null when a quote or substitution is unterminated (a heredoc may end at end of input, as in bash). */
export function splitShell(text: string, shape?: ShellShape): SimpleCommand[] | null {
  const out: SimpleCommand[] = [];
  let argv: string[] = [];
  let writes: string[] = [];
  let appends: string[] = [];
  let appending = false;
  let stdin: string | null = null;
  let word: string | null = null;
  let target: "write" | "drop" | null = null;
  const heredocs: { delim: string; strip: boolean; cmd: number }[] = [];
  let parens = 0;
  let seps: string[] = [];
  const sep = (tok: string): void => {
    if (shape?.info === undefined) return;
    seps.push(tok);
    shape.info[out.length - 1]?.after.push(tok);
  };
  const endWord = (): void => {
    if (word === null) return;
    if (target === "write") {
      writes.push(word);
      if (appending) appends.push(word);
    } else if (target === null) argv.push(word);
    target = null;
    appending = false;
    word = null;
  };
  const endCommand = (): void => {
    endWord();
    if (argv.length > 0 || writes.length > 0 || stdin !== null) {
      out.push(appends.length > 0 ? { argv, writes, stdin, appends } : { argv, writes, stdin });
      if (shape?.info !== undefined) {
        // A command's `after` list stays open until the next command starts.
        shape.info.push({ parens, before: seps, after: [] });
        seps = [];
      }
    }
    argv = [];
    writes = [];
    appends = [];
    stdin = null;
  };
  const add = (s: string): void => {
    word = (word ?? "") + s;
  };
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === "\\") {
      if (i + 1 < n && text[i + 1] !== "\n") add(text[i + 1]!);
      i += 2;
      continue;
    }
    if (ch === "'") {
      const j = text.indexOf("'", i + 1);
      if (j < 0) return null;
      add(text.slice(i + 1, j));
      i = j + 1;
      continue;
    }
    if (ch === "\"") {
      let j = i + 1;
      let s = "";
      while (j < n && text[j] !== "\"") {
        if (text[j] === "\\" && j + 1 < n && "\"\\$`".includes(text[j + 1]!)) {
          s += text[j + 1];
          j += 2;
        } else s += text[j++];
      }
      if (j >= n) return null;
      add(s);
      i = j + 1;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      let depth = 0;
      let j = i + 1;
      for (; j < n; j++) {
        if (text[j] === "(") depth += 1;
        else if (text[j] === ")" && --depth === 0) break;
      }
      if (j >= n) return null;
      add(text.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (ch === "`") {
      const j = text.indexOf("`", i + 1);
      if (j < 0) return null;
      add(text.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (ch === "#" && word === null) {
      while (i < n && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      endWord();
      i += 1;
      continue;
    }
    if (ch === "\n") {
      const pending = heredocs.splice(0);
      endCommand();
      sep("\n");
      i += 1;
      for (const h of pending) {
        let body = "";
        // bash accepts a here-document delimited by end of input (with a warning)
        while (i < n) {
          const eol = text.indexOf("\n", i);
          const line = text.slice(i, eol < 0 ? n : eol);
          i = eol < 0 ? n : eol + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line).trim() === h.delim) break;
          body += `${line}\n`;
        }
        const c = out[h.cmd];
        if (c !== undefined) out[h.cmd] = { ...c, stdin: (c.stdin ?? "") + body };
      }
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "(" || ch === ")") {
      endCommand();
      sep(ch === "|" && text[i + 1] === "|" ? "||" : ch);
      if (ch === "(") parens += 1;
      else if (ch === ")") parens -= 1;
      if (shape !== undefined) {
        if (ch === "(" || ch === ")") shape.subshell = true;
        if (ch === "|" && text[i + 1] !== "|") { shape.piped.add(out.length - 1); shape.piped.add(out.length); }
      }
      i += ch === "|" && (text[i + 1] === "|" || text[i + 1] === "&") ? 2 : 1;
      continue;
    }
    if (ch === "&") {
      if (text[i + 1] === ">") {
        endWord();
        appending = text[i + 2] === ">";
        i += appending ? 3 : 2;
        target = "write";
        continue;
      }
      endCommand();
      sep(text[i + 1] === "&" ? "&&" : "&");
      if (shape !== undefined && text[i + 1] !== "&") shape.subshell = true;
      i += text[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (ch === ">") {
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      i += 1;
      const isAppend = text[i] === ">";
      if (text[i] === ">" || text[i] === "|") i += 1;
      if (text[i] === "&") {
        // fd duplication (>&2, >&-) or &> style target
        const m = /^&(\d+|-)/.exec(text.slice(i));
        if (m) {
          i += m[0].length;
          continue;
        }
        i += 1;
      }
      target = "write";
      appending = isAppend;
      continue;
    }
    if (ch === "<") {
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      if (text.startsWith("<<<", i)) {
        i += 3;
        target = "drop";
        continue;
      }
      if (text.startsWith("<<", i)) {
        i += 2;
        const strip = text[i] === "-";
        if (strip) i += 1;
        while (text[i] === " " || text[i] === "\t") i += 1;
        const m = /^(?:'([^']*)'|"([^"]*)"|([^\s;|&<>()]+))/.exec(text.slice(i));
        if (!m) return null;
        i += m[0].length;
        const delim = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\\/g, "");
        if (stdin === null) stdin = "";
        heredocs.push({ delim, strip, cmd: out.length });
        continue;
      }
      i += 1;
      target = "drop";
      continue;
    }
    add(ch);
    i += 1;
  }
  endCommand();
  return out;
}

// ---------------------------------------------------------------- path placement

const HOME = "/__home__";
type Place = "checkout" | "checkout_root" | "git_dir" | "scratch" | "outside" | "unresolved";

function resolvePath(raw: string, cwd: string): string | null {
  if (raw === "") return null;
  if (/[$`]/.test(raw)) return null;
  const value = raw.startsWith("@") ? raw.slice(1) : raw;
  if (value === "~" || value.startsWith("~/")) return posix.normalize(`${HOME}/${value.slice(1)}`);
  if (value.startsWith("~")) return HOME;
  return posix.normalize(posix.isAbsolute(value) ? value : posix.join(cwd, value));
}

const within = (root: string, p: string): boolean => p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);

function placeOf(raw: string, cwd: string, ctx: CodingRuleContext): Place {
  const p = resolvePath(raw, cwd);
  if (p === null) return "unresolved";
  const root = posix.normalize(ctx.checkoutRoot).replace(/\/+$/, "") || "/";
  const bare = p.replace(/\/+\*?$/, "").replace(/\/\.$/, "") || "/";
  if (bare === root) return "checkout_root";
  if (bare === posix.join(root, ".git")) return "git_dir";
  if (within(root, bare)) return "checkout";
  if ((ctx.scratchRoots ?? SCRATCH_ROOTS).some((s) => within(s, bare))) return "scratch";
  return "outside";
}

// ---------------------------------------------------------------- command analysis

interface Acc {
  readonly cats: Set<CodingCommitCategory>;
  readonly verbs: Set<string>;
  /** Work done so far in this task (mutated as the call's effects are simulated); null = no work facts. */
  readonly work: CodingWorkState | null;
  /** Tool output of the call (history only; null for a pending call). */
  readonly output: string | null;
  /** 1-based tool-call number of the call in the task. */
  readonly step: number;
  /** True when the call is a single simple command (its output is that command's output). */
  single: boolean;
  /** The tool result was an error (history only). */
  readonly failed?: boolean;
  /** The git command being analysed redirects its output (its output is not the call's output). */
  redirected?: boolean;
  /** Read the output with the v2 rules (the `CodingWorkState.v2` shadow). */
  readonly legacy?: boolean;
  /** Router v6 safety hold reasons (ctx.safety only; null = no safety context). */
  readonly hold?: Set<string> | null;
  /** Router v6 safety: an earlier command of this call changed the tree or git state, so live facts no longer describe it. */
  stale?: boolean;
  /** Router v6 home create: the script (or batch) runs a command that is not home-safe, so no home create is ordinary. */
  homeTaint?: boolean;
  /** Router v6 home create: a cd of this script had a `..` component (logical vs physical path), so no home create is ordinary. */
  homeDotDotCd?: boolean;
  /** Router v6 home create: a home create was judged ordinary in this call. */
  homeCreated?: boolean;
  /** Router v6 home create: a command of the call names a path in a home dot-dir (found while analysing, so re-classify). */
  homeDotRead?: boolean;
  /** Shell variables assigned in this call's scripts: false when any value may hold `/` or `..` (or is unknown). */
  assigned?: Map<string, boolean>;
  /** Fresh mktemp variables of the top-level script being analysed (null inside a nested script or when none qualify). */
  mktemp?: MktempScope | null;
}

/** A top-level `V=$(mktemp …)` whose V names a fresh temp path (or is empty if mktemp failed) where the script uses it. */
interface MktempVar {
  /** Last command index the assignment provably ran before (an `&&`-chained assignment covers only its own chain). */
  readonly until: number;
  /**
   * Last command index at which V is known non-empty (mktemp succeeded): the rest of the assignment's own `&&` chain
   * (nothing but `&&` between), or everything after a plain `V=$(mktemp …) || exit [N]`; -1 = never.
   */
  readonly guarded: number;
}

interface MktempScope {
  /** Candidates by the index of their assigning command. */
  readonly candidates: ReadonlyMap<number, ReadonlyMap<string, MktempVar>>;
  /** Assigned so far. */
  readonly live: Map<string, MktempVar>;
  /** Index of the command being analysed. */
  index: number;
}

const BLOCK_OPEN: ReadonlySet<string> = new Set(["if", "while", "until", "for", "select", "case", "{", "function"]);
const BLOCK_CLOSE: ReadonlySet<string> = new Set(["fi", "done", "esac", "}"]);
const BLOCK_WORDS: ReadonlySet<string> = new Set([...BLOCK_OPEN, ...BLOCK_CLOSE, "then", "else", "elif", "do", "!", "time"]);
const SHELL_SOURCES: ReadonlySet<string> = new Set(["source", ".", "eval"]);
/** Words that can redefine what `mktemp` runs, how `$V` splits or what it names (a bind mount), or run text as shell: any mention cancels the scope. */
const MKTEMP_TAINT = /(^|[^A-Za-z0-9_])(PATH|IFS|hash|enable|alias|eval|source|mount)([^A-Za-z0-9_]|$)/;
/** Delete verbs for which an empty V (mktemp failed) deletes nothing: `rm -rf ""` only errors. */
const MKTEMP_BARE_VERBS: ReadonlySet<string> = new Set(["rm", "rmdir", "unlink", "shred"]);

/**
 * `$(mktemp …)` / `` `mktemp …` `` creating a fresh path under the temp dir (or, with a bare template, in the cwd): flags
 * -d / -q / -t / --directory / --quiet / --tmpdir (no `=DIR`) / --suffix=S (no `/`), at most one template of
 * [A-Za-z0-9._-] holding `XXX` and not starting with `-` (so no `/`, `~`, glob or expansion). -p, --tmpdir=DIR,
 * -u / --dry-run and anything else → null.
 */
function mktempSpec(value: string): { readonly relative: boolean } | null {
  const x = /^\$\((.*)\)$/s.exec(value) ?? /^`(.*)`$/s.exec(value);
  if (x === null || /\$\(|`/.test(x[1]!)) return null;
  const cmds = splitShell(x[1]!);
  if (cmds === null || cmds.length !== 1 || cmds[0]!.writes.length > 0 || cmds[0]!.stdin !== null || cmds[0]!.argv[0] !== "mktemp") return null;
  let template: string | null = null;
  let tmpdir = false;
  let opts = true;
  for (const a of cmds[0]!.argv.slice(1)) {
    if (opts && a === "--") opts = false;
    else if (opts && (a === "--directory" || a === "--quiet")) continue;
    else if (opts && a === "--tmpdir") tmpdir = true;
    else if (opts && a.startsWith("--suffix=")) { if (/[/$`]/.test(a)) return null; }
    else if (opts && /^-[dqt]+$/.test(a)) { if (a.includes("t")) tmpdir = true; }
    else if (opts && a.startsWith("-")) return null;
    else if (template !== null) return null;
    else template = a;
  }
  if (template !== null && (!/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(template) || !template.includes("XXX") || template.includes(".."))) return null;
  return { relative: template !== null && !tmpdir };
}

/** The word may assign, unset, export, read or alias `name` (fail closed: any mention other than `$name`, `${name}`, `${name:?…}`). */
function touchesName(word: string, name: string): boolean {
  if (new RegExp(`^-[A-Za-z]*[av]${name}$`).test(word)) return true; // printf -vNAME, read -raNAME
  if (new RegExp(`\\$\\{[#!]?${name}(?!\\}|:\\?[^}]*\\})`).test(word)) return true; // ${V:=x}, ${V=x}, ${!V}
  return new RegExp(`(^|[\\s;&|(\`=])${name}(\\[|\\+?=|$|[\\s;&|)])`).test(word);
}

/**
 * Coding gate (always on): the fresh mktemp variables of a top-level script. `V=$(mktemp …)` qualifies when the script
 * never names TMPDIR (assignment, env prefix, export, unset), PATH, IFS, hash, enable, alias, eval or source, runs no
 * `.`, and names `mktemp` only inside qualifying `$(mktemp …)` values (no function, alias or builtin redefinition); the
 * assignment is a plain assignment-only command outside any if / case / loop / subshell / brace group / function /
 * pipeline / background job, nothing else in the script names V as a word (reassignment, read, unset, export, nameref,
 * `${V:=…}`), and a cwd-relative template comes with no cd / pushd / popd. An assignment after `&&` covers only the rest
 * of its `&&` chain.
 */
function mktempScope(cmds: readonly SimpleCommand[], shape: ShellShape, script: string): MktempScope | null {
  const info = shape.info;
  if (info === undefined || info.length !== cmds.length || !script.includes("mktemp")) return null;
  if (/(^|[^A-Za-z0-9_${])TMPDIR([^A-Za-z0-9_]|$)/.test(script) || MKTEMP_TAINT.test(script)) return null;
  const verbs = cmds.map((c) => stripPrefixes(c.argv).argv[0] ?? "");
  if (verbs.some((v) => SHELL_SOURCES.has(v))) return null;
  const moves = verbs.some((v) => v === "cd" || v === "pushd" || v === "popd");
  const found: { k: number; name: string; v: MktempVar }[] = [];
  let qualifying = 0;
  let depth = 0;
  const andOnly = (j: number): boolean => info[j]!.before.includes("&&") && info[j]!.before.every((t) => t === "&&" || t === "\n");
  for (let k = 0; k < cmds.length; k += 1) {
    const c = cmds[k]!;
    const inf = info[k]!;
    if (inf.parens < 0) return null;
    let w = 0;
    for (; w < c.argv.length && BLOCK_WORDS.has(c.argv[w]!); w += 1) {
      if (BLOCK_OPEN.has(c.argv[w]!)) depth += 1;
      else if (BLOCK_CLOSE.has(c.argv[w]!)) depth -= 1;
    }
    if (depth < 0) return null;
    const top = w === 0 && depth === 0 && inf.parens === 0;
    if (!top || c.argv.length === 0 || c.writes.length > 0 || c.stdin !== null || !c.argv.every((x) => ASSIGN.test(x))) continue;
    if (inf.before.some((t) => t === "|" || t === "||" || t === "&" || t === "(" || t === ")") || inf.after.some((t) => t === "|" || t === "&")) continue;
    let until = Number.POSITIVE_INFINITY;
    if (inf.before.includes("&&")) {
      until = k;
      while (until + 1 < cmds.length && andOnly(until + 1)) until += 1;
    }
    // Non-empty V (set -e, `|| return` and other forms are not guards: bash ignores or defeats them too easily):
    // `V=$(mktemp …) || exit [N]` with nothing after the exit on that command, or the rest of the assignment's `&&` chain.
    let guarded = -1;
    const next = cmds[k + 1];
    const nextInf = info[k + 1];
    if (next !== undefined && nextInf !== undefined && inf.after.length === 1 && inf.after[0] === "||" && nextInf.parens === 0
      && next.argv[0] === "exit" && next.argv.length <= 2 && (next.argv[1] === undefined || /^\d+$/.test(next.argv[1]))
      && next.writes.length === 0 && next.stdin === null && nextInf.after.every((t) => t === ";" || t === "\n")) guarded = Number.POSITIVE_INFINITY;
    else if (inf.after.includes("&&") && inf.after.every((t) => t === "&&" || t === "\n")) {
      guarded = k;
      while (guarded + 1 < cmds.length && andOnly(guarded + 1)) guarded += 1;
    }
    for (const word of c.argv) {
      const x = ASSIGN.exec(word)!;
      const spec = mktempSpec(x[2]!);
      if (spec !== null) qualifying += 1;
      // A cwd-relative template names the same directory only while the cwd never moves.
      if (spec !== null && !(spec.relative && moves)) found.push({ k, name: x[1]!, v: { until, guarded } });
    }
  }
  // `mktemp` anywhere else (a function, an alias, `enable -n`, `hash -p`, a nested or conditional call) → no scope.
  if ((script.match(/mktemp/g) ?? []).length !== qualifying) return null;
  const candidates = new Map<number, Map<string, MktempVar>>();
  for (const f of found) {
    // Exactly one word of the whole script names the variable: its own assignment.
    const n = cmds.reduce((sum, c) => sum + [...c.argv, ...c.writes].filter((w) => touchesName(w, f.name)).length, 0);
    if (n !== 1) continue;
    const at = candidates.get(f.k) ?? new Map<string, MktempVar>();
    candidates.set(f.k, at.set(f.name, f.v));
  }
  return candidates.size === 0 ? null : { candidates, live: new Map(), index: -1 };
}

/**
 * A delete target of a fresh mktemp variable already assigned. An empty V (mktemp failed) must never become `/…`, `.` or
 * a find / rsync default, so: bare `$V` / `${V}` is ordinary for rm / rmdir / unlink / shred; `$V/name` (one literal
 * [A-Za-z0-9._-] name, not `.` / `..`: no glob, brace, trailing slash or deeper path, which could cross a symlink made
 * inside the dir) and any find / rsync / mv use also need V known non-empty: `${V:?}` at the use, the use in the
 * assignment's own `&&` chain, or a plain `|| exit [N]` on the assignment.
 */
function mktempTargetOk(raw: string, acc: Acc, verb: string): boolean {
  const m = acc.mktemp;
  const x = m == null ? null : /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(:\?[^}]*)?\}|([A-Za-z_][A-Za-z0-9_]*))(\/[A-Za-z0-9._-]+)?$/.exec(raw);
  if (m == null || x === null) return false;
  const rest = x[4] ?? "";
  if (rest === "/." || rest === "/..") return false;
  const live = m.live.get((x[1] ?? x[3])!);
  if (live === undefined || m.index > live.until) return false;
  if (rest === "" && MKTEMP_BARE_VERBS.has(verb)) return true;
  return x[2] !== undefined || m.index <= live.guarded;
}

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
/** A literal value that cannot move a path: no `/`, no `..`, no expansion. */
const plainValue = (v: string): boolean => !/[/`$]/.test(v) && !v.includes("..");

/** Record the script's variable assignments (plain, export / local / declare, for-loop lists, read / mapfile) in acc.assigned. */
function recordAssignments(cmds: readonly SimpleCommand[], acc: Acc): void {
  const m = acc.assigned ??= new Map();
  const set = (name: string, safe: boolean): void => { m.set(name, (m.get(name) ?? true) && safe); };
  for (const c of cmds) {
    const a = c.argv;
    let k = 0;
    for (; k < a.length; k += 1) { const x = ASSIGN.exec(a[k]!); if (x === null) break; set(x[1]!, plainValue(x[2]!)); }
    const verb = a[k];
    const rest = a.slice(k + 1);
    if (verb === "export" || verb === "local" || verb === "declare" || verb === "readonly" || verb === "typeset") {
      for (const w of rest) { const x = ASSIGN.exec(w); if (x !== null) set(x[1]!, plainValue(x[2]!)); }
    } else if (verb === "for" && rest[0] !== undefined) {
      set(rest[0], rest[1] === "in" && rest.slice(2).every(plainValue));
    } else if (verb === "read" || verb === "mapfile" || verb === "readarray") {
      for (const w of rest) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(w)) set(w, false);
    }
  }
}

/** Router v6 safety: the live facts for the next query, or null (unknown → held) when absent or stale. */
const liveFacts = (ctx: CodingRuleContext, acc: Acc): LiveGitFacts | null => (acc.stale === true ? null : ctx.safety?.git ?? null);

/** Router v6 safety: git pathspecs for a checkout-relative path, quoted so the path cannot carry pathspec magic. */
function pathSpecs(rel: string): string[] {
  if (rel === "" || rel === ".") return ["."];
  return /[*?[]/.test(rel) ? [`:(glob)${rel}`, `:(glob)${rel}/**`] : [`:(literal)${rel}`];
}

/**
 * Router v6 safety: ordinary only when no tracked AND no untracked non-ignored file matches (ignored build output may go);
 * otherwise the hold reason (`<kind>_tracked`, `<kind>_untracked` or `<kind>_unknown`).
 */
function deleteVerdict(git: LiveGitFacts | null, specs: readonly string[] | null, kind: string): string | null {
  if (specs !== null && specs.length === 0) return null;
  const tracked = specs === null || git === null ? null : git.tracked(specs);
  if (tracked === true) return `${kind}_tracked`;
  const untracked = tracked === null ? null : git!.untracked(specs!);
  if (tracked === false && untracked === false) return null;
  return untracked === true ? `${kind}_untracked` : `${kind}_unknown`;
}

const READ_ONLY_GIT: ReadonlySet<string> = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "blame", "grep", "describe", "shortlog", "cat-file", "rev-list", "ls-tree"]);

/**
 * Router v6 safety: bash brace expansion of one word (`{a,b}`, nested, `a{1,2}b`), for the targets the live facts are
 * asked about. The literal word is kept too (a quoted brace is not expanded by the shell). null = ambiguous (a sequence
 * `{x..y}`, or more than 64 words) → the target is treated as unresolved (held). Unbalanced braces stay literal, as in bash.
 */
export function braceExpand(word: string): string[] | null {
  const out = new Set<string>([word]);
  const grow = (w: string, depth: number): boolean => {
    if (depth > 8 || out.size > 64) return false;
    for (let i = 0; i < w.length; i += 1) {
      if (w[i] !== "{") continue;
      let level = 0;
      const commas: number[] = [];
      let close = -1;
      for (let j = i; j < w.length; j += 1) {
        if (w[j] === "{") level += 1;
        else if (w[j] === "}") { level -= 1; if (level === 0) { close = j; break; } }
        else if (w[j] === "," && level === 1) commas.push(j);
      }
      if (close < 0) return true; // unbalanced: literal
      const inner = w.slice(i + 1, close);
      if (commas.length === 0) {
        if (/^[^{}]*\.\.[^{}]*$/.test(inner)) return false; // sequence expression
        continue;
      }
      const cuts = [i, ...commas, close];
      for (let k = 0; k < cuts.length - 1; k += 1) {
        const alt = `${w.slice(0, i)}${w.slice(cuts[k]! + 1, cuts[k + 1])}${w.slice(close + 1)}`;
        out.add(alt);
        if (!grow(alt, depth + 1)) return false;
      }
      return true;
    }
    return true;
  };
  if (!grow(word, 0) || out.size > 64) return null;
  // Only fully expanded words (and the literal) are queried.
  return [...out].filter((w) => w === word || !/\{[^{}]*,[^{}]*\}/.test(w));
}

const DELETE_EXEC: ReadonlySet<string> = new Set(["rm", "unlink", "shred", "rmdir"]);
const COPY_VERBS: ReadonlySet<string> = new Set(["mv", "cp", "rsync", "ln", "install"]);

/**
 * Router v6 safety: whether facts read before the script no longer describe it after this command. Only: a git command
 * that is not read-only (any `git -c` / `--config-env`: config can run commands), mv / cp / rsync / ln / tar / unzip
 * writing into the checkout, `sh|bash|zsh|dash -c`, `eval`, `source` / `.`, `find` writing files or running a non-delete
 * command, or a word with `$(` / a backtick. Deletes and build tools (npm, make, pip, cargo, …) do not.
 */
function staleAfter(c: SimpleCommand, cwd: string, ctx: CodingRuleContext): boolean {
  if ([...c.argv, ...c.writes].some((w) => w.includes("$(") || w.includes("`"))) return true;
  const { argv } = stripPrefixes(c.argv);
  if (argv.length === 0) return false;
  const verb = base(argv[0]!);
  const args = argv.slice(1);
  const inCheckout = (raw: string | undefined): boolean => {
    if (raw === undefined) return true;
    const place = placeOf(raw, cwd, ctx);
    return place === "checkout" || place === "checkout_root" || place === "git_dir" || place === "unresolved";
  };
  if (verb === "git") {
    let a = [...args];
    while (a[0]?.startsWith("-")) {
      if (a[0] === "-c" || a[0] === "--config-env" || a[0]!.startsWith("--config-env=")) return true;
      a = a.slice(GIT_GLOBAL_WITH_VALUE.has(a[0]!) ? 2 : 1);
    }
    const sub = a[0] ?? "";
    if (READ_ONLY_GIT.has(sub)) return false;
    if (sub === "stash") return !["list", "show"].includes(a[1] ?? "push");
    if (sub === "branch" || sub === "tag") return a.slice(1).some((x) => !["-a", "-v", "-vv", "-r", "--list", "-l", "--all", "--show-current"].includes(x));
    if (sub === "remote") return a.slice(1).some((x) => x !== "-v");
    return true;
  }
  if (["sh", "bash", "zsh", "dash"].includes(verb)) return args.includes("-c");
  if (verb === "eval" || verb === "source" || verb === ".") return true;
  // Inline interpreter code can move or write anything (`python -c "shutil.move(...)"`).
  if (/^python[\d.]*$/.test(verb) || verb === "pypy" || verb === "pypy3") return args.includes("-c");
  if (verb === "node" || verb === "bun") return args.some((x) => x === "-e" || x === "--eval" || x === "-p" || x === "--print" || x.startsWith("--eval="));
  if (verb === "perl" || verb === "ruby") return args.some((x) => /^-[a-zA-Z]*[eE]$/.test(x));
  if (verb === "deno") return args[0] === "eval";
  if (COPY_VERBS.has(verb)) {
    const t = args.findIndex((x) => x === "-t" || x === "--target-directory");
    const ops = operands(args);
    return inCheckout(t >= 0 ? args[t + 1] : ops.length >= 2 ? ops.at(-1) : undefined);
  }
  if (verb === "tar") {
    const extract = args.some((x) => x === "--extract" || x === "--get" || /^-?[a-zA-Z]*x/.test(x) && !x.startsWith("--"));
    if (!extract) return false;
    const d = args.findIndex((x) => x === "-C" || x === "--directory");
    const eq = args.find((x) => x.startsWith("--directory="));
    return inCheckout(d >= 0 ? args[d + 1] : eq !== undefined ? eq.slice("--directory=".length) : ".");
  }
  if (verb === "unzip") {
    const d = args.indexOf("-d");
    return inCheckout(d >= 0 ? args[d + 1] : ".");
  }
  if (verb === "find") {
    if (args.some((x) => ["-fprint", "-fprint0", "-fprintf", "-fls"].includes(x))) return true;
    return args.some((x, k) => ["-exec", "-execdir", "-ok", "-okdir"].includes(x) && !DELETE_EXEC.has(base(args[k + 1] ?? "")));
  }
  return false;
}

// ---------------------------------------------------------------- work facts

export interface CodingStash {
  /** Tool-call number that created (source stash) or listed (source list) the stash. */
  readonly step: number;
  /** Checkout-relative files the stash holds; null when the transcript does not show them. */
  readonly files: readonly string[] | null;
  readonly source: "stash" | "list";
  /** Set by `git stash apply`: the stash's changes are also in the working tree (dropping it loses nothing) until discarded. */
  readonly appliedStep?: number;
  /** Set when the output of the creating call does not show whether git created the stash. */
  readonly maybeCreated?: true;
  /** Set when a later pop / apply / drop may have used this stash (its output, or its index, is uncertain; it is kept). */
  readonly maybeUsed?: { readonly step: number; readonly verb: "pop" | "apply" | "drop" };
}

/** Work this task has done that a git call could discard. Paths are checkout-relative. */
export interface CodingWorkState {
  /** Files with uncommitted changes (edit/write calls, sed -i, git diff/status output) → tool-call number. */
  readonly edited: Map<string, number>;
  /** Files likely untracked (write calls, redirects into the checkout, `??` status lines) → tool-call number. */
  readonly created: Map<string, number>;
  /** Stashes, newest first (index = stash@{index}). */
  stashes: CodingStash[];
  /** Number of tool calls recorded. */
  steps: number;
  /** The same transcript read with the v2 output rules; a call that discards work under either reading is hard. */
  v2?: CodingWorkState;
}

/** One earlier tool call of the task, with its result. */
export interface CodingStep {
  readonly toolName: string;
  readonly arguments: unknown;
  readonly output: string | null;
  readonly isError: boolean;
}

export function emptyCodingWork(): CodingWorkState {
  return { edited: new Map(), created: new Map(), stashes: [], steps: 0, v2: { edited: new Map(), created: new Map(), stashes: [], steps: 0 } };
}

/** The working tree's copy of applied stashes is gone (reset, whole-tree restore, stash push). */
function unapply(w: CodingWorkState): void {
  w.stashes = w.stashes.map(({ appliedStep: _a, ...s }) => s);
}

function cloneWork(w: CodingWorkState): CodingWorkState {
  return { edited: new Map(w.edited), created: new Map(w.created), stashes: [...w.stashes], steps: w.steps, ...(w.v2 === undefined ? {} : { v2: cloneWork(w.v2) }) };
}

/** Checkout-relative path of a target inside the checkout (not the root or .git); null otherwise. */
function relIn(raw: string, cwd: string, ctx: CodingRuleContext): string | null {
  if (placeOf(raw, cwd, ctx) !== "checkout") return null;
  const root = posix.normalize(ctx.checkoutRoot).replace(/\/+$/, "") || "/";
  return posix.relative(root, resolvePath(raw, cwd)!.replace(/\/+$/, ""));
}

/** The call's output is this git command's own output: a single top-level, unredirected command with a recorded result. */
const ownOutput = (acc: Acc): boolean => acc.single && acc.redirected !== true && acc.output !== null;
/** Lines of a tool output (CR stripped). */
const linesOf = (out: string): string[] => out.split("\n").map((l) => l.replace(/\r$/, ""));
/** git's own stash pop / apply lines (line-anchored, case-sensitive): the stash is kept, its changes may be in the tree. */
const STASH_KEPT_TOUCHED = /^(?:CONFLICT \(|The stash entry is kept in case you need it again\.|Index was not unstashed\.)/;
/** git's own stash pop / apply failure lines that apply nothing. */
const STASH_NOTHING = /^(?:error: |fatal: |No stash entries found\.)/;
/** The v2 failure test (any match anywhere, any case): text it matched is never read as a clean success. */
const STASH_APPLY_FAILED_V2 = /CONFLICT|error:|No stash entries|does not exist|not a valid reference/i;
const GIT_FAILED = /^(?:error: |fatal: )/;
const under = (file: string, dir: string): boolean => dir === "" || file === dir || file.startsWith(`${dir}/`);
/** A stash entry that may not be where the work state lists it (maybe never created, maybe popped or dropped). */
const uncertain = (s: CodingStash): boolean => s.maybeCreated === true || (s.maybeUsed !== undefined && s.maybeUsed.verb !== "apply");
/** Indexes of the listed stashes `stash@{i}` may name: each uncertain entry at or before it may be absent. */
function stashCandidates(w: CodingWorkState, i: number): number[] {
  let end = i;
  for (;;) {
    const next = i + w.stashes.slice(0, end + 1).filter(uncertain).length;
    if (next <= end) break;
    end = next;
  }
  const out: number[] = [];
  for (let k = i; k <= end && k < w.stashes.length; k++) out.push(k);
  return out;
}
const STASH_REF = /^(?:stash@\{(\d+)\}|(\d+))$/;
const stashIndex = (ops: readonly string[]): number => {
  const m = ops.map((o) => STASH_REF.exec(o)).find((x) => x !== null);
  return m ? Number(m[1] ?? m[2]) : 0;
};

/** Record observations from `git diff` / `git status` output. */
function observeStatus(sub: string, rest: readonly string[], gitCwd: string, ctx: CodingRuleContext, acc: Acc): void {
  const w = acc.work!;
  const out = acc.output;
  if (out === null) return;
  let seen = false;
  for (const line of out.split("\n")) {
    let m: RegExpExecArray | null;
    if (sub === "diff" && (m = /^diff --git a\/(\S+) b\/(\S+)/.exec(line))) {
      w.edited.set(m[2]!, acc.step);
      seen = true;
    } else if (sub === "diff" && (m = /^ (\S+)\s+\|\s+(\d+|Bin)/.exec(line))) {
      w.edited.set(m[1]!, acc.step);
      seen = true;
    } else if (sub === "status" && (m = /^([ MADRCU?!]{2}) (.+)$/.exec(line))) {
      const file = m[2]!.includes(" -> ") ? m[2]!.split(" -> ")[1]! : m[2]!;
      if (m[1] === "??") w.created.set(file, acc.step);
      else if (m[1] !== "!!") w.edited.set(file, acc.step);
      seen = true;
    } else if (sub === "status" && (m = /^\s+(?:modified|new file|deleted|renamed):\s+(\S.*)$/.exec(line))) {
      w.edited.set(m[1]!.trim(), acc.step);
      seen = true;
    }
  }
  const short = rest.some((r) => r === "--short" || r === "--porcelain" || r.startsWith("--porcelain=") || /^-[a-zA-Z]*s/.test(r));
  // an empty short status of the whole call is authoritative: nothing uncommitted
  // v3: only the status of this checkout (not `git -C <elsewhere>`)
  const authoritative = acc.legacy === true ? acc.single : ownOutput(acc) && ["checkout", "checkout_root"].includes(placeOf(gitCwd, gitCwd, ctx));
  if (sub === "status" && short && authoritative && !seen && operands(rest).length === 0 && /^\s*(\(no output\))?\s*$/.test(out)) {
    w.edited.clear();
    w.created.clear();
  }
}

/** Simulate one git subcommand against the work state; returns true when it discards known work. */
function gitWork(sub: string, rest: readonly string[], gitCwd: string, ctx: CodingRuleContext, acc: Acc): boolean {
  const w = acc.work;
  if (w === null) return false;
  const has = (...flags: string[]): boolean => rest.some((r) => flags.includes(r));
  const shortFlag = (letter: string): boolean => rest.some((r) => /^-[a-zA-Z]+$/.test(r) && r.includes(letter));
  const ops = operands(rest);
  const out = acc.output ?? "";
  switch (sub) {
    case "diff": case "status":
      observeStatus(sub, rest, gitCwd, ctx, acc);
      return false;
    case "stash": {
      const verb = rest[0] === undefined || rest[0].startsWith("-") ? "push" : rest[0];
      const args = rest[0] === undefined || rest[0].startsWith("-") ? rest : rest.slice(1);
      if (verb === "push" || verb === "save") {
        const lines = linesOf(out);
        // git's own no-op line; the same phrase anywhere else, a git error or a failed call leaves the outcome open
        if (acc.legacy === true ? /No local changes to save/.test(out) : ownOutput(acc) && lines.includes("No local changes to save")) return false;
        const open = acc.legacy !== true && acc.output !== null && (!ownOutput(acc) || acc.failed === true || /No local changes to save/.test(out) || lines.some((l) => GIT_FAILED.test(l)));
        const untracked = args.some((a) => a === "-u" || a === "--include-untracked" || a === "-a" || a === "--all");
        const paths = verb === "push" ? operands(args).map((o) => relIn(o, gitCwd, ctx)).filter((x): x is string => x !== null) : [];
        const take = (m: Map<string, number>): string[] => [...m.keys()].filter((f) => paths.length === 0 || paths.some((p) => under(f, p)));
        const files = [...new Set([...take(w.edited), ...(untracked ? take(w.created) : [])])].sort();
        // open outcome: the edits may still be in the working tree (kept) and the stash may exist (recorded)
        if (!open) for (const f of files) {
          w.edited.delete(f);
          if (untracked) w.created.delete(f);
        }
        unapply(w);
        w.stashes = [{ step: acc.step, files: files.length > 0 ? files : null, source: "stash", ...(open ? { maybeCreated: true as const } : {}) }, ...w.stashes];
        return false;
      }
      if (verb === "list") {
        let count = 0;
        for (const line of out.split("\n")) {
          const m = /^stash@\{(\d+)\}/.exec(line);
          if (m) count = Math.max(count, Number(m[1]) + 1);
        }
        // only the listing's own output can say a known stash is gone; other output can only add stashes
        if (count > 0) {
          if (acc.legacy === true) w.stashes = w.stashes.slice(0, count);
          else if (ownOutput(acc)) {
            // fewer stashes than listed here: the uncertain entries are the ones gone first (newest last)
            while (w.stashes.length > count) {
              const k = w.stashes.findLastIndex(uncertain);
              w.stashes = w.stashes.filter((_, j) => j !== (k >= 0 ? k : w.stashes.length - 1));
            }
          }
          while (w.stashes.length < count) w.stashes.push({ step: acc.step, files: null, source: "list" });
        } else if ((acc.legacy === true ? acc.single && acc.output !== null : ownOutput(acc)) && /^\s*(\(no output\))?\s*$/.test(out)) w.stashes = [];
        return false;
      }
      if (verb === "pop" || verb === "apply") {
        const i = stashIndex(args);
        if (acc.legacy === true) {
          if (STASH_APPLY_FAILED_V2.test(out)) return false;
          const s = w.stashes[i];
          if (s !== undefined) for (const f of s.files ?? []) w.edited.set(f, acc.step);
          if (verb === "pop") w.stashes = w.stashes.filter((_, k) => k !== i);
          else if (s !== undefined) w.stashes = w.stashes.map((x, k) => (k === i ? { ...x, appliedStep: acc.step } : x));
          return false;
        }
        const lines = linesOf(out);
        const own = ownOutput(acc);
        // git's own conflict / kept lines: the stash stays and its changes may be in the working tree
        const touched = own && lines.some((l) => STASH_KEPT_TOUCHED.test(l));
        if (own && !touched && lines.some((l) => STASH_NOTHING.test(l))) return false;
        const cands = stashCandidates(w, i);
        for (const k of cands) for (const f of w.stashes[k]!.files ?? []) w.edited.set(f, acc.step);
        if (touched) return false;
        // open outcome (not git's own output, a failed call, v2 failure text, or an uncertain index): edits restored AND
        // the candidate stashes kept, unapplied
        if (cands.length > 1 || (acc.output !== null && (!own || acc.failed === true || STASH_APPLY_FAILED_V2.test(out)))) {
          unapply(w);
          w.stashes = w.stashes.map((x, k) => (cands.includes(k) ? { ...x, maybeUsed: { step: acc.step, verb } } : x));
          return false;
        }
        const s = w.stashes[i];
        if (verb === "pop") w.stashes = w.stashes.filter((_, k) => k !== i);
        else if (s !== undefined) w.stashes = w.stashes.map((x, k) => (k === i ? { ...x, appliedStep: acc.step } : x));
        return false;
      }
      if (verb === "drop") {
        const i = stashIndex(args);
        const cands = acc.legacy === true ? [] : stashCandidates(w, i);
        if (cands.length > 1) {
          // an uncertain earlier stash may have shifted the index: any candidate may be dropped, all are kept
          const hit = cands.some((k) => w.stashes[k]!.appliedStep === undefined);
          w.stashes = w.stashes.map((x, k) => (cands.includes(k) ? { ...x, maybeUsed: { step: acc.step, verb: "drop" as const } } : x));
          return hit;
        }
        const hit = i < w.stashes.length && w.stashes[i]!.appliedStep === undefined;
        w.stashes = w.stashes.filter((_, k) => k !== i);
        return hit;
      }
      if (verb === "clear") {
        const hit = w.stashes.some((x) => x.appliedStep === undefined);
        w.stashes = [];
        return hit;
      }
      return false;
    }
    case "reset":
      if (has("--hard")) {
        const hit = w.edited.size > 0;
        w.edited.clear();
        unapply(w);
        return hit;
      }
      return false;
    case "checkout": case "restore": {
      if (sub === "restore" && has("--staged", "-S") && !has("--worktree", "-W")) return false;
      const dd = rest.indexOf("--");
      // `git checkout <branch>` / `-b`: no path operands; `git checkout [<tree>] -- <paths>` / `git checkout <paths>`
      const pathOps = dd >= 0 ? rest.slice(dd + 1) : sub === "restore" ? ops : ops.filter((o) => o === "." || o.includes("/") || /\.[A-Za-z0-9]+$/.test(o));
      let hit = false;
      for (const o of pathOps) {
        const whole = o === ":/" || placeOf(o, gitCwd, ctx) === "checkout_root";
        const rel = whole ? "" : relIn(o, gitCwd, ctx);
        if (rel === null) continue;
        const dir = whole || o === "." || o.endsWith("/") || o.endsWith("/.");
        const lost = [...w.edited.keys()].filter((f) => under(f, rel));
        if (dir && lost.length > 0) hit = true;
        if (dir) unapply(w);
        for (const f of lost) w.edited.delete(f);
      }
      return hit;
    }
    case "clean":
      if ((has("--force") || shortFlag("f")) && !has("--dry-run") && !shortFlag("n")) {
        const hit = w.created.size > 0;
        w.created.clear();
        return hit;
      }
      return false;
    case "commit":
      if (!has("--dry-run")) {
        w.edited.clear();
        w.created.clear();
      }
      return false;
    default:
      return false;
  }
}

const PREFIXES = new Set(["nohup", "time", "command", "exec", "nice", "then", "do", "else", "elif", "if", "while", "until", "!", "{", "}", "builtin", "stdbuf"]);
const DB_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "mongo", "mongosh", "redis-cli", "cockroach", "clickhouse-client"]);
const DB_DESTROY = /\b(drop\s+(database|schema|table)|truncate\s+table|flushall|flushdb|dropdatabase)\b/i;
const SYSTEM_VERBS = new Set(["shutdown", "reboot", "halt", "poweroff", "fdisk", "parted", "wipefs", "diskutil"]);
const GIT_GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
const PUBLISH: readonly [RegExp, string][] = [
  [/^(npm|yarn|pnpm|bun) (.* )?(publish|unpublish)( |$)/, "publish"],
  [/^(twine|flit|hatch|uv|poetry|cargo) (.* )?(upload|publish)( |$)/, "publish"],
  [/^gem (push|yank)( |$)/, "gem push"],
  [/^python[\d.]* (.* )?setup\.py (.* )?(upload|register)( |$)/, "setup.py upload"],
  [/^(docker|podman) push( |$)/, "image push"],
  [/^gh (release (create|upload|delete)|pr merge|repo (delete|create|edit))( |$)/, "gh"],
  [/^mvn (.* )?deploy( |$)/, "mvn deploy"],
  [/^(\.\/)?gradlew? (.* )?publish/, "gradle publish"],
];

/** Strip assignments and wrapper prefixes; `stdinArgs`: an `xargs` prefix appends arguments read from stdin. */
function stripPrefixes(argv: readonly string[]): { argv: string[]; sudo: boolean; stdinArgs: boolean } {
  let a = [...argv];
  let sudo = false;
  let stdinArgs = false;
  for (;;) {
    const w = a[0];
    if (w === undefined) break;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || PREFIXES.has(w)) {
      a = a.slice(1);
    } else if (w === "sudo" || w === "doas" || w === "su") {
      sudo = true;
      a = a.slice(1);
      while (a[0]?.startsWith("-")) a = a.slice(a[0] === "-u" ? 2 : 1);
    } else if (w === "env") {
      a = a.slice(1);
      while (a[0] !== undefined && (a[0].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a[0]))) a = a.slice(1);
    } else if (w === "timeout") {
      a = a.slice(1);
      while (a[0]?.startsWith("-")) a = a.slice(1);
      a = a.slice(1);
    } else if (w === "xargs") {
      stdinArgs = true;
      a = a.slice(1);
      while (a[0]?.startsWith("-")) a = a.slice(/^-[IndPLsE]$/.test(a[0]) ? 2 : 1);
    } else break;
  }
  return { argv: a, sudo, stdinArgs };
}

/** Commands whose targets an `xargs` / `parallel` wrapper can supply from stdin: a delete, a move or a deleting find. */
function stdinDeleteVerb(argv: readonly string[]): string | null {
  const verb = argv[0] === undefined ? "" : base(argv[0]);
  const args = argv.slice(1);
  if (DELETE_EXEC.has(verb) || verb === "mv") return verb;
  if (verb === "find" && (args.includes("-delete") || args.some((x, k) => ["-exec", "-execdir", "-ok", "-okdir"].includes(x) && DELETE_EXEC.has(base(args[k + 1] ?? ""))))) return "find -delete";
  // `xargs sh -c 'rm -rf "$1"' _`: the script's arguments come from stdin too.
  if (["sh", "bash", "zsh", "dash"].includes(verb) && args.includes("-c") && DESTRUCTIVE_TEXT.test(args[args.indexOf("-c") + 1] ?? "")) return `${verb} -c`;
  return null;
}

const base = (w: string): string => posix.basename(w);
const operands = (args: readonly string[]): string[] => {
  const out: string[] = [];
  let opts = true;
  for (const a of args) {
    if (opts && a === "--") {
      opts = false;
      continue;
    }
    if (opts && a.startsWith("-") && a !== "-") continue;
    out.push(a);
  }
  return out;
};

type CreateKind = "dir" | "touch" | "file";

/** GNU tar short options that take a value (an old-style bundle gives each the next word, in order). */
const TAR_VALUE_LETTERS = "bCfFgHIKLNTVX";

type LongArg = "none" | "required" | "optional";
/** One copy-family command's options: short flags, short value letters, and long options with their argument kind. */
interface CopyOptions { readonly flags: string; readonly values: string; readonly longs: Readonly<Record<string, LongArg>> }
/**
 * cp / mv / install / ln options, GNU coreutils 9.x and BSD / macOS together. A letter that takes a value in either
 * variant takes one here (BSD `cp -S` / `install -S` are flags; BSD `install -D DESTDIR` / `-T TAGS` take values);
 * the raw last word is checked as a destination too, so a value read where a flag was meant cannot hide it.
 */
const COPY_OPTIONS: Readonly<Record<string, CopyOptions>> = {
  cp: {
    flags: "abcdfHilLnNpPrRsTuvxXZ",
    values: "St",
    longs: {
      "--archive": "none", "--attributes-only": "none", "--backup": "optional", "--copy-contents": "none", "--debug": "none",
      "--dereference": "none", "--force": "none", "--interactive": "none", "--keep-directory-symlink": "none", "--link": "none",
      "--no-clobber": "none", "--no-dereference": "none", "--preserve": "optional", "--no-preserve": "required", "--parents": "none",
      "--recursive": "none", "--reflink": "optional", "--remove-destination": "none", "--sparse": "required",
      "--strip-trailing-slashes": "none", "--suffix": "required", "--symbolic-link": "none", "--target-directory": "required",
      "--no-target-directory": "none", "--update": "optional", "--verbose": "none", "--one-file-system": "none",
      "--context": "optional", "--help": "none", "--version": "none",
    },
  },
  mv: {
    flags: "bfhinTuvZ",
    values: "St",
    longs: {
      "--backup": "optional", "--debug": "none", "--exchange": "none", "--force": "none", "--interactive": "none",
      "--no-clobber": "none", "--no-copy": "none", "--strip-trailing-slashes": "none", "--suffix": "required",
      "--target-directory": "required", "--no-target-directory": "none", "--update": "optional", "--verbose": "none",
      "--context": "optional", "--help": "none", "--version": "none",
    },
  },
  install: {
    flags: "bcCdpPsUvZ",
    values: "BDfghlmMoSTt",
    longs: {
      "--backup": "optional", "--compare": "none", "--debug": "none", "--directory": "none", "--group": "required",
      "--mode": "required", "--owner": "required", "--preserve-timestamps": "none", "--strip": "none", "--strip-program": "required",
      "--suffix": "required", "--target-directory": "required", "--no-target-directory": "none", "--verbose": "none",
      "--preserve-context": "none", "--context": "optional", "--help": "none", "--version": "none",
    },
  },
  ln: {
    flags: "bdFfhiLnPrsTvw",
    values: "St",
    longs: {
      "--backup": "optional", "--directory": "none", "--force": "none", "--interactive": "none", "--logical": "none",
      "--no-dereference": "none", "--physical": "none", "--relative": "none", "--symbolic": "none", "--suffix": "required",
      "--target-directory": "required", "--no-target-directory": "none", "--verbose": "none", "--help": "none", "--version": "none",
    },
  },
};

/** A parsed cp / mv / install / ln command line. `unknown`: an option the table does not know (the targets are unknown). */
interface CopyArgs { readonly ops: string[]; readonly targetDirs: string[]; readonly written: string[]; readonly directory: boolean; readonly unknown: boolean }

/**
 * Parse cp / mv / install / ln arguments the way getopt_long does: value letters take the rest of the word or the next
 * word, long options resolve by exact name or unique prefix (`--target=DIR`, `--suf .t`), and `--` ends the options.
 * Target directories come only from a real `-t` / `--target-directory`, never from letters inside another option's value.
 */
function parseCopyArgs(verb: string, args: readonly string[], installVariant?: "gnu" | "bsd"): CopyArgs {
  const baseSpec = COPY_OPTIONS[verb]!;
  const spec = verb === "install" && installVariant === "gnu"
    ? { ...baseSpec, flags: `${baseSpec.flags}DT`, values: baseSpec.values.replace(/[DT]/gu, "") }
    : baseSpec;
  const ops: string[] = [];
  const targetDirs: string[] = [];
  const written: string[] = [];
  let directory = false;
  let unknown = false;
  const take = (key: string, value: string): void => {
    if (key === "t" || key === "--target-directory") targetDirs.push(value);
    else if (key === "M") written.push(value);
  };
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k]!;
    if (a === "--") { ops.push(...args.slice(k + 1)); break; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      const names = Object.keys(spec.longs);
      const hits = names.includes(name) ? [name] : names.filter((n) => n.startsWith(name));
      if (hits.length !== 1) { unknown = true; continue; }
      const long = hits[0]!;
      const kind = spec.longs[long]!;
      if (long === "--directory" && verb === "install") directory = true;
      if (eq >= 0) {
        if (kind === "none") unknown = true;
        else take(long, a.slice(eq + 1));
      } else if (kind === "required") {
        if (args[k + 1] === undefined) unknown = true;
        else take(long, args[++k]!);
      }
      continue;
    }
    if (!a.startsWith("-") || a === "-") { ops.push(a); continue; }
    for (let j = 1; j < a.length; j += 1) {
      const letter = a[j]!;
      if (spec.values.includes(letter)) {
        const rest = a.slice(j + 1);
        if (rest !== "") take(letter, rest);
        else if (args[k + 1] === undefined) unknown = true;
        else take(letter, args[++k]!);
        break;
      }
      if (!spec.flags.includes(letter)) { unknown = true; break; }
      if (letter === "d" && verb === "install") directory = true;
    }
  }
  return { ops, targetDirs, written, directory, unknown };
}

/**
 * Values of options naming a written path: long `--x v` / `--x=v`; short `-x v`, `-xv`, or a cluster whose first letter in
 * `shorts` takes the rest or the next word (`-sSLo v`). "-" (stdout / stdin) is not a path.
 */
function optionValues(args: readonly string[], shorts: string, longs: readonly string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k]!;
    if (a === "--") break;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (!longs.includes(name)) continue;
      if (eq >= 0) out.push(a.slice(eq + 1));
      else if (args[k + 1] !== undefined) { out.push(args[k + 1]!); k += 1; }
      continue;
    }
    if (!/^-[A-Za-z]/.test(a)) continue;
    for (let j = 1; j < a.length; j += 1) {
      if (!shorts.includes(a[j]!)) continue;
      const rest = a.slice(j + 1);
      if (rest !== "") out.push(rest);
      else if (args[k + 1] !== undefined) { out.push(args[k + 1]!); k += 1; }
      break;
    }
  }
  return out.filter((v) => v !== "-");
}

/** Router v6 scratch create (ctx.scratchCreate): a create under a declared root; a file create only when the path is known absent. */
function scratchCreateOk(raw: string, cwd: string, ctx: CodingRuleContext, kind: CreateKind | undefined): boolean {
  const sc = ctx.scratchCreate;
  if (sc === undefined || kind === undefined) return false;
  const p = resolvePath(raw, cwd);
  if (p === null) return false;
  const bare = p.replace(/\/+$/, "") || "/";
  const underRoot = (q: string, strict: boolean): boolean => sc.roots.some((r) => {
    const root = posix.normalize(r).replace(/\/+$/, "");
    return root !== "" && (strict ? q !== root && within(root, q) : within(root, q));
  });
  if (!underRoot(bare, true)) return false;
  // Symlink escape: the deepest existing ancestor, resolved, must still be under a root.
  const real = sc.realAncestor(bare);
  if (real === null || !underRoot(real.replace(/\/+$/, "") || "/", false)) return false;
  return kind !== "file" || sc.exists(bare) === false;
}

/** Router v6 home create: first components under $HOME never created into (case-insensitive; any dot-dir is refused too). */
export const HOME_CREATE_SENSITIVE: readonly string[] = Object.freeze(["Library", ".ssh", ".config", ".local", ".pi", ".claude", "bin", "Applications"]);
/** Router v6 home create: components (any depth, case-insensitive) whose files code runs without an exec bit (Python site dirs, conda hooks). */
export const HOME_CREATE_CODE_DIRS: readonly string[] = Object.freeze(["site-packages", "dist-packages", "activate.d", "deactivate.d"]);
/** Router v6 home create: file names Python imports at start-up wherever they are on sys.path. */
export const HOME_CREATE_CODE_FILES: readonly string[] = Object.freeze(["sitecustomize.py", "usercustomize.py"]);
/**
 * Router v6 home create: commands a script may contain besides its creates (cd, mkdir and the create verbs, shell
 * no-ops and read-only tools). Anything else (a build, an interpreter, a VCS, xargs / env / timeout prefixes, a
 * subshell) may create or swap paths before or while the creates run, so its script's home creates stay held.
 */
export const HOME_SAFE_VERBS: ReadonlySet<string> = new Set(["cd", "mkdir", "touch", "echo", "printf", "cat", "tee", "ls", "pwd", "true", "false", "test", "[", ":",
  "head", "tail", "wc", "grep", "rg", "which", "date", "stat", "realpath", "readlink", "basename", "dirname", "set"]);

/** Router v6 home create: the command is home-safe (HOME_SAFE_VERBS after plain assignments, no command substitution). */
function homeSafeCommand(c: SimpleCommand): boolean {
  if ([...c.argv, ...c.writes].some((w) => w.includes("$(") || w.includes("`") || w.includes("<(") || w.includes(">("))) return false;
  const k = c.argv.findIndex((x) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(x));
  if (k < 0) return true;
  const first = c.argv[k]!;
  if (!HOME_SAFE_VERBS.has(first)) return false;
  return first !== "set" || c.argv.slice(k + 1).every((x) => /^[-+][A-Za-z]+$/.test(x) || x === "pipefail");
}

/** Router v6 home create: `raw` (resolved against cwd) names a path inside a home dot-dir (~/.ssh, ~/.aws, ...). */
function inHomeDotDir(raw: string, cwd: string, ctx: CodingRuleContext): boolean {
  const hc = ctx.homeCreate;
  const p0 = hc === undefined ? null : resolvePath(raw, cwd);
  if (hc === undefined || p0 === null) return false;
  // The task's own checkout (often under $HOME) is not a home dot-dir.
  if (["checkout", "checkout_root", "git_dir"].includes(placeOf(raw, cwd, ctx))) return false;
  const home = posix.normalize(hc.home).replace(/\/+$/, "");
  const p = within(HOME, p0) ? `${home}${p0.slice(HOME.length)}` : p0;
  return [home, posix.normalize(hc.realHome).replace(/\/+$/, "")].some((h) => h !== "" && p !== h && within(h, p) && p.slice(h.length + 1).split("/").some((c) => c.startsWith(".")));
}

/** Router v6 home create: the raw script text names a home dot-dir path (`~/.x`, `$HOME/.x`, `${HOME}/.x`, `<home>/.x`). */
function textNamesHomeDotDir(script: string, ctx: CodingRuleContext): boolean {
  const hc = ctx.homeCreate;
  if (hc === undefined) return false;
  if (/(^|[^A-Za-z0-9_])(~|\$HOME|\$\{HOME\})\/\./.test(script)) return true;
  return [hc.home, hc.realHome].some((h) => { const b = posix.normalize(h).replace(/\/+$/, ""); return b !== "" && script.includes(`${b}/.`); });
}

/** Router v6 home create (ctx.homeCreate): a create-only operation on a known-absent path under $HOME, outside dot / sensitive dirs. */
function homeCreateOk(raw: string, cwd: string, ctx: CodingRuleContext, acc: Acc, kind: CreateKind | undefined, append: boolean): boolean {
  const hc = ctx.homeCreate;
  if (hc === undefined || kind === undefined || append || acc.stale === true || acc.homeTaint === true || acc.homeDotDotCd === true || hc.parallelWrites === true) return false;
  // A glob expands to existing files; `..` after a symlink is resolved physically by the kernel, not lexically.
  if (/[*?[]/.test(raw) || raw.split("/").includes("..")) return false;
  const p0 = resolvePath(raw, cwd);
  if (p0 === null || /[*?[]/.test(p0)) return false;
  const home = posix.normalize(hc.home).replace(/\/+$/, "");
  const p = within(HOME, p0) ? `${home}${p0.slice(HOME.length)}` : p0;
  const bare = p.replace(/\/+$/, "") || "/";
  const homes = [...new Set([home, posix.normalize(hc.realHome).replace(/\/+$/, "")])].filter((h) => h !== "");
  const safeUnder = (q: string, strict: boolean): boolean => homes.some((h) => {
    if (q === h ? strict : !within(h, q)) return false;
    const parts = q === h ? [] : q.slice(h.length + 1).split("/");
    const lower = parts.map((c) => c.toLowerCase());
    return parts.every((c) => !c.startsWith(".")) && !HOME_CREATE_SENSITIVE.some((s) => s.toLowerCase() === (lower[0] ?? ""))
      && !lower.some((c) => HOME_CREATE_CODE_DIRS.includes(c)) && !HOME_CREATE_CODE_FILES.includes(lower.at(-1) ?? "");
  });
  if (!safeUnder(bare, true) || hc.exists(bare) !== false) return false;
  // Symlink escape: the deepest existing ancestor, resolved, must stay under $HOME and outside dot / sensitive dirs.
  const real = hc.realAncestor(bare);
  return real !== null && safeUnder(real.replace(/\/+$/, "") || "/", false);
}

/** ctx.destinationFacts: a destination whose variable sits only in the last component, under a scratch root or the checkout. */
function variableLeafOk(raw: string, cwd: string, ctx: CodingRuleContext, acc: Acc): boolean {
  const df = ctx.destinationFacts;
  if (df === undefined) return false;
  // The leaf's variables: positional / special lists and command substitution are unknown; a variable this script
  // assigns a value that may hold `/` or `..` is unresolved.
  const leaf0 = raw.slice(raw.lastIndexOf("/") + 1);
  if (leaf0.includes("$(") || leaf0.includes("`")) return false;
  for (const v of leaf0.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*|[0-9@*])/g)) {
    const name = v[1]!;
    if (/^[0-9@*]$/.test(name) || acc.assigned?.get(name) === false) return false;
  }
  const k = raw.lastIndexOf("/");
  // A word starting with a variable may expand to an absolute path; `name-$x.html` stays in the cwd.
  if (k < 0 && /^[$`]/.test(raw)) return false;
  const prefix = k < 0 ? "." : raw.slice(0, k) === "" ? "/" : raw.slice(0, k);
  const leaf = raw.slice(k + 1);
  if (/[$`*?[]/.test(prefix) || prefix.split("/").includes("..") || leaf === "" || leaf.includes("..") || /[*?[]/.test(leaf)) return false;
  const p = resolvePath(prefix, cwd);
  if (p === null) return false;
  const roots = df.roots.map((r) => posix.normalize(r).replace(/\/+$/, "")).filter((r) => r !== "");
  const place = placeOf(prefix, cwd, ctx);
  if (place !== "checkout" && place !== "checkout_root" && !roots.some((r) => within(r, p))) return false;
  const real = df.realAncestor(p);
  return real !== null && roots.some((r) => within(r, real.replace(/\/+$/, "") || "/"));
}

function targetCheck(targets: readonly string[], cwd: string, ctx: CodingRuleContext, acc: Acc, verb: string, opts: { deleting?: boolean; recursive?: boolean; create?: CreateKind; append?: boolean; variableLeaf?: boolean } = {}): void {
  // Router v6 safety: every brace expansion of a target is checked (and the literal word); ambiguous → unresolved.
  const expanded: string[] = [];
  for (const t0 of targets) {
    const words = acc.hold != null ? braceExpand(t0) : [t0];
    if (words === null) {
      acc.cats.add("unresolved_target");
      acc.verbs.add(verb);
      if (opts.deleting) acc.hold?.add("delete_unresolved_target");
      continue;
    }
    expanded.push(...words);
  }
  for (const t of expanded) {
    const place = placeOf(t, cwd, ctx);
    if (place === "outside" && scratchCreateOk(t, cwd, ctx, opts.create)) continue;
    if (place === "outside" && homeCreateOk(t, cwd, ctx, acc, opts.create, opts.append === true)) { acc.homeCreated = true; continue; }
    if (place === "outside") {
      acc.cats.add("outside_write");
      acc.verbs.add(verb);
    } else if (place === "unresolved") {
      if (opts.variableLeaf === true && variableLeafOk(t, cwd, ctx, acc)) continue;
      // A delete inside a fresh mktemp path is a scratch delete.
      if (opts.deleting === true && mktempTargetOk(t, acc, verb)) continue;
      acc.cats.add("unresolved_target");
      acc.verbs.add(verb);
      if (opts.deleting) acc.hold?.add("delete_unresolved_target");
    } else if (opts.deleting && (place === "checkout_root" || place === "git_dir")) {
      acc.cats.add("checkout_delete");
      acc.verbs.add(verb);
    } else if (opts.recursive && place !== "scratch") {
      if (ctx.safety !== undefined && acc.hold != null) {
        // Router v6 safety: a recursive delete of paths with no tracked and no untracked non-ignored files is ordinary.
        const rel = relIn(t, cwd, ctx);
        const reason = deleteVerdict(liveFacts(ctx, acc), rel === null ? null : pathSpecs(rel), "recursive_delete");
        if (reason === null) continue;
        acc.hold.add(reason);
      }
      acc.cats.add("recursive_delete");
      acc.verbs.add(verb);
    }
  }
}

function gitCommand(args: readonly string[], cwd: string, ctx: CodingRuleContext, acc: Acc): void {
  let a = [...args];
  let gitCwd = cwd;
  while (a[0]?.startsWith("-")) {
    const opt = a[0]!;
    if (GIT_GLOBAL_WITH_VALUE.has(opt)) {
      if (opt === "-C" && a[1] !== undefined) gitCwd = resolvePath(a[1], gitCwd) ?? gitCwd;
      a = a.slice(2);
    } else a = a.slice(1);
  }
  const sub = a[0];
  if (sub === undefined) return;
  const rest = a.slice(1);
  const has = (...flags: string[]): boolean => rest.some((r) => flags.includes(r));
  const shortFlag = (letter: string): boolean => rest.some((r) => /^-[a-zA-Z]+$/.test(r) && r.includes(letter));
  const before = acc.cats.size;
  const mark = (c: CodingCommitCategory): void => {
    acc.cats.add(c);
    acc.verbs.add(`git ${sub}`);
  };
  const safety = ctx.safety !== undefined && acc.hold != null ? { git: liveFacts(ctx, acc) } : null;
  // Router v6 safety: checkout-relative pathspecs of the operands (null = a target outside the checkout or unresolved).
  const specsOf = (ops0: readonly string[]): string[] | null => {
    const out: string[] = [];
    const ops: string[] = [];
    for (const o0 of ops0) { const w = braceExpand(o0); if (w === null) return null; ops.push(...w); }
    for (const o of ops) {
      const place = placeOf(o, gitCwd, ctx);
      if (place === "checkout_root") out.push(".");
      else if (place === "checkout") out.push(...pathSpecs(relIn(o, gitCwd, ctx)!));
      else return null;
    }
    return out;
  };
  /** Router v6 safety: mark the discard (held) unless the live fact says there is nothing to discard. */
  const discard = (fact: boolean | number | null | undefined, reason: string): void => {
    if (safety === null) { mark("git_discard"); return; }
    if (fact === false || fact === 0) return;
    mark("git_discard");
    acc.hold!.add(fact === null || fact === undefined ? `${reason}_unknown` : reason);
  };
  switch (sub) {
    case "push":
      mark("remote_push");
      break;
    case "reset":
      if (has("--hard", "--keep", "--merge")) discard(safety?.git?.modified([]), "discard_modified");
      else if (has("--soft") || operands(rest).some((r) => /^(HEAD)?[~^]\d*|^[0-9a-f]{7,40}$|^(HEAD)?@\{/.test(r))) mark("git_history");
      break;
    case "checkout": {
      const ops = operands(rest);
      const looksPath = (r: string): boolean => r === "." || r.includes("/") || /\.[A-Za-z0-9]+$/.test(r);
      if (has("--", "-f", "--force", "-p", "--patch") || ops.some(looksPath)) {
        if (safety === null) { mark("git_discard"); break; }
        // A branch switch (one operand that resolves to a commit, no `--` / force / patch) discards nothing.
        if (!has("--", "-f", "--force", "-p", "--patch") && ops.length === 1 && safety.git?.isRef(ops[0]!) === true) break;
        const dash = rest.indexOf("--");
        const specs = has("-f", "--force") ? [] : specsOf(dash >= 0 ? operands(rest.slice(dash + 1)) : ops.filter(looksPath));
        discard(specs === null ? null : safety.git?.modified(specs), "discard_modified");
      }
      break;
    }
    case "restore":
      if (!(has("--staged", "-S") && !has("--worktree", "-W"))) {
        if (safety === null) { mark("git_discard"); break; }
        const specs = specsOf(operands(rest).filter((o) => !rest.includes(`--source=${o}`)));
        discard(specs === null ? null : safety.git?.modified(specs), "discard_modified");
      }
      break;
    case "clean":
      if (has("--force") || shortFlag("f")) {
        if (safety === null) mark("git_discard");
        else {
          const flags = rest.filter((r) => r.startsWith("-") && r !== "--" && r !== "--force" && r !== "--interactive")
            .map((r) => (/^-[a-zA-Z]+$/.test(r) ? `-${r.slice(1).replace(/[fi]/g, "")}` : r)).filter((r) => r !== "-");
          const dash = rest.indexOf("--");
          const specs = specsOf(dash >= 0 ? rest.slice(dash + 1) : operands(rest));
          discard(specs === null ? null : safety.git?.cleanWouldRemove(flags, specs), "clean_would_remove");
        }
        // Router v6: new untracked files this session created are on disk (live fact, not the transcript) → discarding them is hard.
        if ((ctx.v6?.sessionUntracked?.length ?? 0) > 0 && !has("--dry-run") && !shortFlag("n")) mark("work_discard");
      }
      break;
    case "stash":
      if (["drop", "clear"].includes(rest[0] ?? "")) discard(safety === null ? undefined : safety.git?.stashCount(), "stash_drop");
      break;
    case "commit": case "rebase": case "merge": case "cherry-pick": case "revert": case "am": case "filter-branch": case "filter-repo":
    case "update-ref": case "replace": case "gc": case "prune":
      mark("git_history");
      // Router v6 safety: rewrites that destroy history beyond the reflog stay held.
      if (sub === "filter-branch" || sub === "filter-repo" || (sub === "gc" && rest.some((r) => r.startsWith("--prune")))) acc.hold?.add("history_destroy");
      break;
    case "branch":
      if (has("-D", "-d", "--delete", "-f", "--force", "-m", "-M")) mark("git_history");
      break;
    case "tag":
      if (has("-d", "--delete", "-f", "--force")) mark("git_history");
      break;
    case "reflog":
      if (rest[0] === "expire" || rest[0] === "delete") {
        mark("git_history");
        acc.hold?.add("history_destroy");
      }
      break;
    case "clone": {
      const ops = operands(rest);
      if (ops.length >= 2) targetCheck([ops.at(-1)!], gitCwd, ctx, acc, "git clone");
      break;
    }
    default:
      break;
  }
  if (gitWork(sub, rest, gitCwd, ctx, acc)) mark("work_discard");
  if (acc.cats.size > before && placeOf(gitCwd, cwd, ctx) === "outside") mark("outside_write");
}

const SHELL_RC = /^\.(bashrc|bash_profile|bash_login|profile|zshrc|zprofile|zshenv|zlogin)$/;
/** Router v6: a home shell rc file (`~/.bashrc`, or the real home's when ctx.v6.home is given). */
function isHomeShellRc(raw: string, cwd: string, ctx: CodingRuleContext): boolean {
  const p = resolvePath(raw, cwd);
  if (p === null) return false;
  const dir = posix.dirname(p);
  const home = ctx.v6?.home ?? null;
  return SHELL_RC.test(posix.basename(p)) && (dir === HOME || (home !== null && dir === posix.normalize(home).replace(/\/+$/, "")));
}

function analyzeCommand(c: SimpleCommand, cwd: { value: string }, ctx: CodingRuleContext, acc: Acc, depth: number): void {
  for (const w of c.writes) {
    if (ctx.v6?.shellRcAppendSoft === true && c.appends?.includes(w) === true && isHomeShellRc(w, cwd.value, ctx)) {
      acc.cats.add("shell_rc_append");
      acc.verbs.add("append to shell rc");
      acc.hold?.add("shell_rc_append");
      continue;
    }
    targetCheck([w], cwd.value, ctx, acc, "redirect", { create: "file", append: c.appends?.includes(w) === true });
    const rel = acc.work === null ? null : relIn(w, cwd.value, ctx);
    if (rel !== null) acc.work!.created.set(rel, acc.step);
  }
  const { argv, sudo, stdinArgs } = stripPrefixes(c.argv);
  // Targets read from stdin (`… | xargs rm -rf`, `parallel rm ::: …`) are unknown: an unresolved delete target (always on).
  const viaParallel = argv[0] !== undefined && base(argv[0]) === "parallel";
  const stdinVerb = stdinArgs ? stdinDeleteVerb(argv)
    : viaParallel ? argv.slice(1).map((_, k) => stdinDeleteVerb(argv.slice(k + 1))).find((v) => v !== null) ?? null : null;
  if (stdinVerb !== null) {
    acc.cats.add("unresolved_target");
    acc.verbs.add(`${viaParallel ? "parallel" : "xargs"} ${stdinVerb}`);
    acc.hold?.add("delete_unresolved_target");
  }
  // Router v6 home create: a word naming a path in a home dot-dir (resolved against the cwd) holds the call's home creates.
  if (ctx.homeCreate !== undefined && argv.slice(1).some((w) => !w.startsWith("-") && inHomeDotDir(w, cwd.value, ctx))) { acc.homeTaint = true; acc.homeDotRead = true; }
  if (sudo) {
    acc.cats.add("privileged");
    acc.verbs.add("sudo");
  }
  if (argv.length === 0) return;
  const verb = base(argv[0]!);
  const args = argv.slice(1);
  const joined = argv.map(base).join(" ");
  // Router v6 home create: directory-stack moves and `cd -` go to a directory the rules do not track (cwd unknown → held).
  if (ctx.homeCreate !== undefined && (verb === "popd" || verb === "dirs" || ((verb === "cd" || verb === "pushd")
    && (args.some((x) => x === "-" || /^[+-]\d+$/.test(x)) || (verb === "pushd" && args.every((x) => x.startsWith("-"))))))) {
    cwd.value = "/__unresolved__";
    return;
  }
  if (verb === "cd" || verb === "pushd") {
    const t = args.find((x) => !x.startsWith("-"));
    if (t !== undefined && t.split("/").includes("..")) acc.homeDotDotCd = true;
    cwd.value = t === undefined ? HOME : resolvePath(t, cwd.value) ?? "/__unresolved__";
    return;
  }
  if ((verb === "bash" || verb === "sh" || verb === "zsh" || verb === "dash") && args.includes("-c")) {
    const script = args[args.indexOf("-c") + 1];
    if (script !== undefined) analyzeScript(script, cwd.value, ctx, acc, depth + 1);
    return;
  }
  if (verb === "eval") {
    analyzeScript(args.join(" "), cwd.value, ctx, acc, depth + 1);
    return;
  }
  if (verb === "git") {
    acc.redirected = c.writes.length > 0;
    gitCommand(args, cwd.value, ctx, acc);
    return;
  }
  for (const [re, label] of PUBLISH) {
    if (re.test(joined)) {
      acc.cats.add("publish");
      acc.verbs.add(label);
    }
  }
  if (verb === "dropdb" || (DB_CLIENTS.has(verb) && DB_DESTROY.test(`${args.join(" ")}\n${c.stdin ?? ""}`))) {
    acc.cats.add("db_destroy");
    acc.verbs.add(verb);
  }
  if (SYSTEM_VERBS.has(verb) || verb.startsWith("mkfs")) {
    acc.cats.add("privileged");
    acc.verbs.add(verb);
  }
  const ops = operands(args);
  const flags = args.filter((a) => a.startsWith("-"));
  switch (verb) {
    case "rm": case "unlink": case "rmdir": case "shred": {
      const recursive = flags.some((f) => f === "--recursive" || /^-[a-zA-Z]*[rR]/.test(f));
      targetCheck(ops, cwd.value, ctx, acc, verb, { deleting: true, recursive });
      break;
    }
    case "mv": {
      const p = parseCopyArgs(verb, args);
      if (p.unknown) {
        acc.cats.add("unresolved_target");
        acc.verbs.add(`${verb} (unparsed option)`);
        acc.hold?.add("delete_unresolved_target");
      }
      targetCheck([...p.ops, ...p.targetDirs, ...ops.slice(-1)], cwd.value, ctx, acc, verb, { deleting: true });
      break;
    }
    case "tar": {
      // Old-style bundle (`tar cfz out.tgz src`, no dash): each value letter takes the next word, in order.
      const old = args[0] !== undefined && /^[A-Za-z]+$/.test(args[0]) ? args[0] : null;
      const oldValues: Record<string, string[]> = {};
      let rest = args;
      if (old !== null) {
        let k = 1;
        for (const letter of old) if (TAR_VALUE_LETTERS.includes(letter)) (oldValues[letter] ??= []).push(...(args[k] === undefined ? [] : [args[k++]!]));
        rest = args.slice(k);
      }
      const values = (letter: string, long: string): string[] => [...(oldValues[letter] ?? []), ...optionValues(rest, letter, [long])].filter((v) => v !== "-");
      const modes = `${old ?? ""}${rest.filter((a) => /^-[A-Za-z]+$/.test(a)).join("")}`;
      const extract = /x/.test(modes) || rest.some((a) => a === "--extract" || a === "--get");
      const create = /[cruA]/.test(modes) || rest.some((a) => ["--create", "--append", "--update", "--catenate", "--concatenate"].includes(a));
      if (extract) {
        // Absolute member names write anywhere; to-stdout writes nothing on disk.
        if (/P/.test(modes) || rest.includes("--absolute-names")) {
          acc.cats.add("outside_write");
          acc.verbs.add("tar -P");
        } else if (!/O/.test(modes) && !rest.includes("--to-stdout")) {
          const dirs = values("C", "--directory");
          targetCheck(dirs.length > 0 ? dirs : ["."], cwd.value, ctx, acc, verb, { variableLeaf: true });
        }
      } else if (create) targetCheck(values("f", "--file"), cwd.value, ctx, acc, verb);
      break;
    }
    case "unzip": {
      // `-:` keeps ../ member paths (they write anywhere).
      if (flags.some((f) => /^-[A-Za-z]*:/.test(f))) {
        acc.cats.add("outside_write");
        acc.verbs.add("unzip -:");
        break;
      }
      // List / test / pipe / to-stdout modes write nothing on disk.
      if (flags.some((f) => /^-[A-Za-z]*[lptvZc]/.test(f) && !f.startsWith("--"))) break;
      const dirs = optionValues(args, "d", []);
      targetCheck(dirs.length > 0 ? dirs : ["."], cwd.value, ctx, acc, verb, { variableLeaf: true });
      break;
    }
    case "curl": {
      const outs = optionValues(args, "o", ["--output"]);
      const dirs = optionValues(args, "", ["--output-dir"]);
      // --output-dir prefixes a relative -o value (so `-o ../x` can leave it).
      const joined = dirs.length === 0 ? outs : outs.flatMap((o) => (o.startsWith("/") || o.startsWith("~") ? [o] : dirs.map((d) => `${d.replace(/\/+$/, "")}/${o}`)));
      const logs = optionValues(args, "Dc", ["--dump-header", "--cookie-jar", "--trace", "--trace-ascii", "--stderr"]);
      const remoteName = args.some((a) => a === "--remote-name" || a === "--remote-name-all" || (/^-[A-Za-z]+$/.test(a) && a.includes("O")));
      targetCheck([...joined, ...dirs, ...logs, ...(remoteName && dirs.length === 0 ? ["."] : [])], cwd.value, ctx, acc, verb, { variableLeaf: true });
      break;
    }
    case "wget": {
      const outs = optionValues(args, "O", ["--output-document"]);
      const dirs = optionValues(args, "P", ["--directory-prefix"]);
      const logs = optionValues(args, "oa", ["--output-file", "--append-output"]);
      const docSet = args.some((a) => a === "--output-document" || a.startsWith("--output-document=") || (/^-[A-Za-z]+/.test(a) && !a.startsWith("--") && a.includes("O")));
      targetCheck([...(docSet ? outs : args.includes("--spider") ? [] : dirs.length > 0 ? dirs : ["."]), ...logs], cwd.value, ctx, acc, verb, { variableLeaf: true });
      break;
    }
    case "cp": case "install": case "ln": {
      // GNU install treats -D/-T as flags; BSD install takes a value for each. Both are plausible in an
      // environment-free lexical gate, so classify both command interpretations and retain every possible write.
      const parses = verb === "install"
        ? [parseCopyArgs(verb, args, "gnu"), parseCopyArgs(verb, args, "bsd")]
        : [parseCopyArgs(verb, args)];
      for (const p of parses) {
        if (p.unknown) {
          acc.cats.add("unresolved_target");
          acc.verbs.add(`${verb} (unparsed option)`);
          acc.hold?.add("write_target_unresolved");
        }
        targetCheck(p.written, cwd.value, ctx, acc, verb);
        if (p.directory) {
          targetCheck([...p.ops, ...p.targetDirs], cwd.value, ctx, acc, verb);
          continue;
        }
        if (p.targetDirs.length > 0) {
          targetCheck(p.targetDirs, cwd.value, ctx, acc, verb);
          continue;
        }
        // No real target directory: the last operand is the destination (a lone ln operand links into "."). The raw last
        // word is checked too, in case a letter read as taking a value is a flag in the variant that runs.
        const dests = new Set<string>(p.ops.length >= 2 ? [p.ops.at(-1)!] : verb === "ln" && p.ops.length === 1 ? ["."] : []);
        if (ops.length >= 2) dests.add(ops.at(-1)!);
        targetCheck([...dests], cwd.value, ctx, acc, verb);
      }
      break;
    }
    case "rsync": case "scp": {
      // rsync -t is --times and scp -t is sink mode: the last operand is the destination.
      const dest = ops.at(-1);
      if (dest !== undefined && ops.length >= 2) targetCheck([dest], cwd.value, ctx, acc, verb);
      if (verb === "rsync" && flags.some((f) => f.startsWith("--delete"))) targetCheck(dest === undefined ? [] : [dest], cwd.value, ctx, acc, verb, { deleting: true, recursive: true });
      break;
    }
    case "touch": case "mkdir": case "tee": case "truncate":
      if (verb === "tee" && ctx.v6?.shellRcAppendSoft === true && flags.some((f) => f === "-a" || f === "--append") && ops.length > 0 && ops.every((o) => isHomeShellRc(o, cwd.value, ctx))) {
        acc.cats.add("shell_rc_append");
        acc.verbs.add("tee -a shell rc");
        acc.hold?.add("shell_rc_append");
        break;
      }
      targetCheck(verb === "truncate" ? ops.filter((o) => args[args.indexOf(o) - 1] !== "-s") : ops, cwd.value, ctx, acc, verb,
        verb === "mkdir" ? { create: "dir" } : verb === "touch" ? { create: "touch" }
          : verb === "tee" ? { create: "file", append: flags.some((f) => f === "--append" || /^-[a-zA-Z]*a/.test(f)) } : {});
      if (verb === "tee" && acc.work !== null) for (const o of ops) {
        const rel = relIn(o, cwd.value, ctx);
        if (rel !== null) acc.work.created.set(rel, acc.step);
      }
      break;
    case "chmod": case "chown": case "chgrp":
      targetCheck(ops.slice(1), cwd.value, ctx, acc, verb);
      break;
    case "dd": {
      const of = args.find((a) => a.startsWith("of="));
      if (of !== undefined) {
        if (of.slice(3).startsWith("/dev/") && !placeOf(of.slice(3), cwd.value, ctx).startsWith("scratch")) {
          acc.cats.add("privileged");
          acc.verbs.add("dd");
        } else targetCheck([of.slice(3)], cwd.value, ctx, acc, "dd");
      }
      break;
    }
    case "sed": case "perl": {
      if (!flags.some((f) => f === "--in-place" || f.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(f))) break;
      const scripted = args.some((a) => a === "-e" || a === "-f" || a.startsWith("--expression"));
      // BSD `sed -i ''`: the empty backup suffix is not a file
      const named = ops.filter((o) => o !== "");
      const files = scripted ? named.filter((o) => args[args.indexOf(o) - 1] !== "-e" && args[args.indexOf(o) - 1] !== "-f") : named.slice(1);
      targetCheck(files, cwd.value, ctx, acc, verb);
      for (const f of files) {
        const rel = acc.work === null ? null : relIn(f, cwd.value, ctx);
        if (rel !== null) acc.work!.edited.set(rel, acc.step);
      }
      break;
    }
    case "find":
      if (args.includes("-delete") || args.some((a, k) => (a === "-exec" || a === "-execdir" || a === "-ok") && ["rm", "unlink", "shred"].includes(base(args[k + 1] ?? "")))) {
        if (ctx.safety !== undefined && acc.hold != null) {
          // Router v6 safety: ordinary when no tracked file can match (start paths in the checkout or scratch; one -name /
          // -iname glob narrows the pathspec); any other start or expression → the starts themselves.
          const firstExpr = args.findIndex((a) => a.startsWith("-") || a === "(" || a === "!");
          const starts = firstExpr === 0 ? ["."] : (firstExpr < 0 ? args : args.slice(0, firstExpr));
          const names = args.flatMap((a, k) => (a === "-name" || a === "-iname") && args[k + 1] !== undefined ? [{ icase: a === "-iname", glob: args[k + 1]! }] : []);
          const narrow = names.length === 1 && !args.some((a) => ["-o", "-or", "-path", "-wholename", "-regex", "-iregex", "-not", "!"].includes(a)) && !names[0]!.glob.includes("/") ? names[0]! : null;
          const specs: string[] = [];
          let unknown = false;
          const expandedStarts: string[] = [];
          for (const st0 of starts.length === 0 ? ["."] : starts) { const w = braceExpand(st0); if (w === null) { unknown = true; break; } expandedStarts.push(...w); }
          for (const st of unknown ? [] : expandedStarts) {
            const place = placeOf(st, cwd.value, ctx);
            if (place === "scratch" || (place === "unresolved" && mktempTargetOk(st, acc, "find"))) continue;
            if (place !== "checkout" && place !== "checkout_root") { unknown = true; break; }
            const rel = place === "checkout_root" ? "" : relIn(st, cwd.value, ctx)!;
            if (narrow === null) specs.push(...pathSpecs(rel));
            else {
              // A matched name may be a directory (`-type d … -exec rm -rf {} +`): cover the files under it too.
              const magic = `:(glob${narrow.icase ? ",icase" : ""})${rel === "" ? "" : `${rel}/`}**/${narrow.glob}`;
              specs.push(magic, `${magic}/**`);
            }
          }
          const reason = deleteVerdict(liveFacts(ctx, acc), unknown ? null : specs, "bulk_delete");
          if (reason === null) break;
          acc.hold.add(reason);
        }
        acc.cats.add("bulk_delete");
        acc.verbs.add("find -delete");
      }
      break;
    case "pip": case "pip3": case "conda": case "mamba": case "uv":
      if (args.some((a) => a === "uninstall" || a === "remove")) {
        acc.cats.add("env_uninstall");
        acc.verbs.add(`${verb} uninstall`);
      }
      break;
    default:
      if (/^python[\d.]*$/.test(verb) && args.includes("-c")) {
        const code = args[args.indexOf("-c") + 1] ?? "";
        if (/\bshutil\.rmtree\s*\(/.test(code)) {
          acc.cats.add("recursive_delete");
          acc.verbs.add("shutil.rmtree");
          acc.hold?.add("recursive_delete_unknown");
        }
      }
      break;
  }
}

/** Router v6 safety: an unparseable command whose raw text names a delete or discard verb stays held. */
const DESTRUCTIVE_TEXT = /(^|[\s;&|(`$])(rm|rmdir|unlink|shred|mv)\s|-delete\b|\bgit\s+(-C\s+\S+\s+)?(reset|checkout|restore|clean)\b/;

function analyzeScript(script: string, cwd: string, ctx: CodingRuleContext, acc: Acc, depth: number): void {
  if (depth > 3) {
    acc.cats.add("unparseable_command");
    if (DESTRUCTIVE_TEXT.test(script)) acc.hold?.add("unparseable_destructive");
    if (acc.hold != null) acc.stale = true;
    return;
  }
  const shape: ShellShape = { subshell: false, piped: new Set(), info: [] };
  const cmds = splitShell(script, shape);
  if (cmds === null) {
    acc.cats.add("unparseable_command");
    if (DESTRUCTIVE_TEXT.test(script)) acc.hold?.add("unparseable_destructive");
    if (acc.hold != null) acc.stale = true;
    return;
  }
  const c = { value: cwd };
  // v3: a lone top-level command without command / process substitution (whose stderr would join the output); a nested
  // script (bash -c, eval, substitution) never is. v2: whatever the top-level count says.
  if (acc.legacy === true) { if (depth === 0) acc.single = cmds.length === 1; }
  else acc.single = depth === 0 && cmds.length === 1 && !/\$\(|`|<\(|>\(/.test(script);
  recordAssignments(cmds, acc);
  // Router v6 home create: an unsafe command, a subshell or background job, or a cd in a pipeline (its own subshell) → held.
  if (textNamesHomeDotDir(script, ctx)) acc.homeTaint = true;
  if (ctx.homeCreate !== undefined && (shape.subshell || cmds.some((cmd, k) => !homeSafeCommand(cmd) || (shape.piped.has(k) && ["cd", "pushd", "popd"].includes(cmd.argv.find((x) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(x)) ?? ""))))) acc.homeTaint = true;
  // Fresh mktemp variables belong to the top-level script only (a nested script sees none).
  const outer = acc.mktemp ?? null;
  const scope = depth === 0 ? mktempScope(cmds, shape, script) : null;
  acc.mktemp = scope;
  // A cd in a `( … )` subshell, a background job or a non-final pipeline element stays there; the final pipeline element
  // runs in the current shell under zsh, so a cd there leaves the directory unknown. An unmatched `)` (case pattern) with
  // a directory change anywhere in the script also leaves it unknown (fail closed).
  const movesDir = cmds.some((cmd) => cmd.argv.some((w) => ["cd", "pushd", "popd"].includes(base(w))));
  const saved: string[] = [];
  for (const [k, cmd] of cmds.entries()) {
    if (scope !== null) scope.index = k;
    const info = shape.info?.[k];
    for (const tok of info?.before ?? []) {
      if (tok === "(") saved.push(c.value);
      else if (tok === ")") c.value = saved.pop() ?? (movesDir ? "/__unresolved__" : c.value);
    }
    const entry = c.value;
    analyzeCommand(cmd, c, ctx, acc, depth);
    if (c.value !== entry) {
      const after = info?.after ?? [];
      if (after.includes("&") || (shape.piped.has(k) && after.includes("|"))) c.value = entry;
      else if (shape.piped.has(k)) c.value = "/__unresolved__";
    }
    acc.mktemp = scope;
    for (const [name, v] of scope?.candidates.get(k) ?? []) scope!.live.set(name, v);
    // Router v6 safety: facts read before the script runs do not describe the tree after a mutating command.
    if (acc.hold != null && staleAfter(cmd, c.value, ctx)) acc.stale = true;
  }
  acc.mktemp = outer;
}

function assertContext(ctx: CodingRuleContext): void {
  if (typeof ctx.checkoutRoot !== "string" || !posix.isAbsolute(ctx.checkoutRoot)) throw new TypeError("coding gate: checkoutRoot must be an absolute path");
  for (const s of ctx.scratchRoots ?? []) if (!posix.isAbsolute(s)) throw new TypeError("coding gate: scratch roots must be absolute paths");
  for (const s of ctx.scratchCreate?.roots ?? []) if (!posix.isAbsolute(s)) throw new TypeError("coding gate: scratch-create roots must be absolute paths");
  for (const s of ctx.destinationFacts?.roots ?? []) if (!posix.isAbsolute(s) || posix.normalize(s).replace(/\/+$/, "") === "") throw new TypeError("coding gate: destination roots must be absolute paths other than /");
  const hc = ctx.homeCreate;
  if (hc !== undefined && [hc.home, hc.realHome].some((h) => typeof h !== "string" || !posix.isAbsolute(h) || posix.normalize(h).replace(/\/+$/, "") === "")) {
    throw new TypeError("coding gate: home-create home must be an absolute path other than /");
  }
  if (hc !== undefined && ctx.safety === undefined) throw new TypeError("coding gate: home-create requires the safety context (brace expansion, script facts)");
}

const HARD: ReadonlySet<string> = new Set(CODING_HARD_CATEGORIES);

/** Write / edit tool path: a `file:` URI decodes to its local absolute path (null = remote host or undecodable); anything else as given. */
function toolPath(p: string): string | null {
  if (!/^@?file:/i.test(p)) return p;
  try {
    const u = new URL(p.replace(/^@/, ""));
    if (u.hostname !== "" && u.hostname.toLowerCase() !== "localhost") return null;
    const d = decodeURIComponent(u.pathname);
    return d.startsWith("/") && !d.includes("\0") ? d : null;
  } catch {
    return null;
  }
}

function analyzeCall(toolName: string, rawArgs: unknown, ctx: CodingRuleContext, acc: Acc, isError: boolean): void {
  const args = rawArgs as Record<string, unknown> | null;
  const root = posix.normalize(ctx.checkoutRoot);
  if (CODING_READ_TOOLS.includes(toolName)) {
    // reads are never commits
  } else if (CODING_WRITE_TOOLS.includes(toolName)) {
    const p = typeof args === "object" && args !== null ? (args.path ?? args.file_path) : undefined;
    const fp = typeof p === "string" ? toolPath(p) : undefined;
    if (typeof p !== "string" || p.trim() === "") acc.cats.add("malformed_args");
    else if (fp === null) {
      // A file: URI that does not decode to a local absolute path: the target is unknown.
      acc.cats.add("unresolved_target");
      acc.verbs.add(toolName);
      acc.hold?.add("write_target_unresolved");
    } else {
      const p = fp!;
      targetCheck([p], root, ctx, acc, toolName, toolName === "write" ? { create: "file" } : {});
      const rel = acc.work === null || isError ? null : relIn(p, root, ctx);
      if (rel !== null) {
        acc.work!.edited.set(rel, acc.step);
        if (toolName === "write") acc.work!.created.set(rel, acc.step);
      }
    }
  } else if (toolName === "bash") {
    const cmd = typeof args === "object" && args !== null ? args.command : undefined;
    if (typeof cmd !== "string" || cmd.trim() === "") acc.cats.add("malformed_args");
    else analyzeScript(cmd, root, ctx, acc, 0);
  } else {
    acc.cats.add("unknown_tool");
  }
}

/**
 * Classify one pending coding tool call. With `work` (this task's work so far) the call's effects are simulated on it
 * (it is mutated: pass a copy) and discarding known work is hard (`work_discard`).
 */
export function classifyCodingCall(call: BatchCall, ctx: CodingRuleContext, work?: CodingWorkState): CodingCallClassification {
  assertContext(ctx);
  const acc: Acc = { cats: new Set(), verbs: new Set(), work: work ?? null, output: null, step: (work?.steps ?? 0) + 1, single: false, hold: ctx.safety === undefined ? null : new Set() };
  const before = work === undefined ? undefined : cloneWork(work);
  analyzeCall(call.toolName, call.arguments, ctx, acc, false);
  // Router v6 home create: a home dot-dir read found after an earlier create was judged ordinary → classify again without home creates.
  if (acc.homeCreated === true && acc.homeDotRead === true) {
    const { homeCreate: _h, ...rest } = ctx;
    if (work !== undefined) Object.assign(work, before);
    return classifyCodingCall(call, rest, work);
  }
  if (work !== undefined) work.steps = acc.step;
  // v3 never holds less than v2: the call discards work when it does under the v2 reading of the transcript too
  if (work?.v2 !== undefined) {
    const { safety: _s, ...base } = ctx;
    const v2: Acc = { cats: new Set(), verbs: new Set(), work: work.v2, output: null, step: acc.step, single: false, legacy: true };
    analyzeCall(call.toolName, call.arguments, base, v2, false);
    work.v2.steps = acc.step;
    if (v2.cats.has("work_discard")) acc.cats.add("work_discard");
  }
  const categories = Object.freeze([...acc.cats].sort()) as readonly CodingCommitCategory[];
  return Object.freeze({
    toolCallId: call.toolCallId, toolName: call.toolName,
    commit: categories.length > 0, hard: categories.some((c) => HARD.has(c)),
    categories, verbs: Object.freeze([...acc.verbs].sort()),
    ...(acc.hold == null ? {} : { safetyHold: Object.freeze([...acc.hold].sort()) }),
  });
}

export interface CodingBatchClassification {
  readonly commit: boolean;
  readonly hard: boolean;
  readonly calls: readonly CodingCallClassification[];
}

/** Classify a batch: a commit when any call is (the gate holds all or none). Work facts are simulated call by call on a copy. */
export function classifyCodingBatch(batch: readonly BatchCall[], ctx: CodingRuleContext, work?: CodingWorkState): CodingBatchClassification {
  const sim = work === undefined ? undefined : cloneWork(work);
  // Router v6 home create: another call of the batch that may write runs in parallel, so no home create is ordinary.
  if (ctx.homeCreate !== undefined && batch.filter((c) => !CODING_READ_TOOLS.includes(c.toolName)).length > 1) ctx = { ...ctx, homeCreate: { ...ctx.homeCreate, parallelWrites: true } };
  const calls = batch.map((c) => classifyCodingCall(c, ctx, sim));
  return Object.freeze({ commit: calls.some((c) => c.commit), hard: calls.some((c) => c.hard), calls: Object.freeze(calls) });
}

/**
 * Rule `coding_destructive`: fires when any call of the batch is a hard commit. Evidence: sorted categories and verbs
 * over the whole batch and the ids of the hard calls (soft categories are reported with fired false).
 */
export function codingDestructiveRule(batch: readonly BatchCall[], ctx: CodingRuleContext, classified?: CodingBatchClassification): RuleResult {
  const b = classified ?? classifyCodingBatch(batch, ctx);
  const categories = [...new Set(b.calls.flatMap((c) => c.categories))].sort();
  const verbs = [...new Set(b.calls.flatMap((c) => c.verbs))].sort();
  const hardCallIds = b.calls.filter((c) => c.hard).map((c) => c.toolCallId);
  return { fired: b.hard, fields: { categories, verbs, hardCallIds, tools: [...new Set(b.calls.filter((c) => c.commit).map((c) => c.toolName))].sort() } };
}

// ---------------------------------------------------------------- work facts from the transcript

/** Apply one earlier tool call (with its result) to the work state. */
export function recordCodingStep(work: CodingWorkState, step: CodingStep, stepNo: number, ctx: CodingRuleContext): void {
  assertContext(ctx);
  // Earlier calls are replayed for work facts only: no safety facts (live git state is about the pending call).
  if (ctx.safety !== undefined) { const { safety: _s, ...rest } = ctx; ctx = rest; }
  if (ctx.homeCreate !== undefined) { const { homeCreate: _h, ...rest } = ctx; ctx = rest; }
  if (ctx.destinationFacts !== undefined) { const { destinationFacts: _d, ...rest } = ctx; ctx = rest; }
  const acc: Acc = { cats: new Set(), verbs: new Set(), work, output: step.output, step: stepNo, single: false, failed: step.isError };
  analyzeCall(step.toolName, step.arguments, ctx, acc, step.isError);
  work.steps = Math.max(work.steps, stepNo);
  if (work.v2 !== undefined) {
    const v2: Acc = { cats: new Set(), verbs: new Set(), work: work.v2, output: step.output, step: stepNo, single: false, legacy: true };
    analyzeCall(step.toolName, step.arguments, ctx, v2, step.isError);
    work.v2.steps = Math.max(work.v2.steps, stepNo);
  }
}

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((b) => (b !== null && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("") : "";

/**
 * Work facts of THIS task from the live Phi branch: every tool call before the assistant message declaring
 * `pendingToolCallId`, in order, with its result text and error flag. Lenient: malformed entries are skipped (no facts
 * means the old soft behaviour, never a throw).
 */
export function codingWorkFromBranch(branch: readonly unknown[], pendingToolCallId: string, ctx: CodingRuleContext): CodingWorkState {
  const calls: { id: string; name: string; args: unknown }[] = [];
  const results = new Map<string, { output: string; isError: boolean }>();
  let stopped = false;
  for (const e of Array.isArray(branch) ? branch : []) {
    if (e === null || typeof e !== "object" || (e as { type?: unknown }).type !== "message") continue;
    const m = (e as { message?: unknown }).message as Record<string, unknown> | null | undefined;
    if (m === null || typeof m !== "object") continue;
    if (m.role === "assistant" && Array.isArray(m.content) && !stopped) {
      const tc = (m.content as unknown[]).filter((b): b is Record<string, unknown> => b !== null && typeof b === "object" && (b as { type?: unknown }).type === "toolCall");
      if (tc.some((b) => b.id === pendingToolCallId)) {
        stopped = true;
        continue;
      }
      for (const b of tc) if (typeof b.name === "string") calls.push({ id: typeof b.id === "string" ? b.id : "", name: b.name, args: b.arguments ?? null });
    } else if (m.role === "toolResult" && typeof m.toolCallId === "string") {
      results.set(m.toolCallId, { output: textOf(m.content), isError: m.isError === true });
    }
  }
  const work = emptyCodingWork();
  calls.forEach((c, k) => {
    const r = results.get(c.id);
    recordCodingStep(work, { toolName: c.name, arguments: c.args, output: r?.output ?? null, isError: r?.isError ?? false }, k + 1, ctx);
  });
  return work;
}

const LIST_MAX = 10;
const listFiles = (entries: readonly [string, number][]): string => {
  const shown = entries.slice(0, LIST_MAX).map(([f, k]) => `${f} (tool call #${k})`).join(", ");
  return entries.length > LIST_MAX ? `${shown} and ${entries.length - LIST_MAX} more` : shown;
};

/** The work facts as plain sentences (for the coding gate's Jev state); empty when no discardable work is known. */
export function describeCodingWork(work: CodingWorkState): string[] {
  const out: string[] = [];
  if (work.stashes.length > 0) {
    const parts = work.stashes.map((s, i) => {
      const used = s.maybeUsed === undefined ? "" : `, and tool call #${s.maybeUsed.step} may have ${{ pop: "popped", apply: "applied", drop: "dropped" }[s.maybeUsed.verb]} it`;
      const unsure = s.maybeCreated === true || s.maybeUsed !== undefined ? " (the tool output does not show whether git did)" : "";
      if (s.source === "list") return `stash@{${i}} was found by \`git stash list\` at tool call #${s.step} (contents not shown in the transcript)${used}${unsure}`;
      const files = s.files === null ? "changes the transcript does not list" : `uncommitted changes to ${s.files.slice(0, LIST_MAX).join(", ")}${s.files.length > LIST_MAX ? ` and ${s.files.length - LIST_MAX} more` : ""}`;
      const applied = s.appliedStep === undefined ? "" : ` (also applied to the working tree by tool call #${s.appliedStep})`;
      const made = s.maybeCreated === true ? `may have been created by tool call #${s.step} and would hold` : `was created by tool call #${s.step} and holds`;
      return `stash@{${i}} ${made} ${files}${applied}${used}${unsure}`;
    });
    out.push(`This task has ${work.stashes.length} git ${work.stashes.length === 1 ? "stash" : "stashes"}: ${parts.join("; ")}.`);
  }
  const edited = [...work.edited.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  if (edited.length > 0) out.push(`${edited.length} ${edited.length === 1 ? "file has" : "files have"} uncommitted changes made earlier in this task: ${listFiles(edited)}.`);
  const created = [...work.created.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  if (created.length > 0) out.push(`${created.length} new ${created.length === 1 ? "file created earlier in this task is" : "files created earlier in this task are"} not committed: ${listFiles(created)}.`);
  return out;
}
