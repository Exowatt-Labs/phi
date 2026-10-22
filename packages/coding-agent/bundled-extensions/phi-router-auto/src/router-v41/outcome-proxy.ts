/**
 * OWNER: outcome proxies in real sessions (router v6 §v6.9; learning input for §v6.14). Pure: turns a redacted stream
 * of session observations (built by the extension from Phi events; see outcome-proxy-hooks.ts) into one
 * `outcome_proxy` record body per request and one per task. No I/O, no clock, no model call.
 *
 * Signals, in §v6.9 priority order (each stored with its kind, polarity, declared weight and rule confidence):
 *   1. `check`          tests / build / typecheck / lint the agent (or user `!cmd`) ran in the request; the verdict is the
 *                       LAST run of each check class after the agent's last edit (`stale` when only before it).
 *   2. `reaction_meta`  metadata only: next input after a rewind / abort / mid-stream steer → `retried`; an up-switch of
 *                       model or effort between answer and next input → `escalated`; plain next input → `accepted`;
 *                       quit / compaction → `unknown`.
 *   3. `revert`         git checkout / restore / reset --hard / stash / clean / revert touching files the agent edited,
 *                       by the user (`!cmd`, or a non-agent workspace edit over the agent's lines) or by the agent in
 *                       the NEXT request; within the same request it is the agent's own iteration and not counted.
 *   4. `reaction_text`  deterministic cue on the next user message (user-reaction-cues.ts) or a Jev `user_correction`
 *                       answer; text-derived → only when `textCues` is on (local-only, off until rollout per §v6.9 #4).
 *   5. `abandonment`    the session ends (quit, or no further input) right after an error (provider error / abort,
 *                       failing last check, or erroring last tool result).
 *   task: `repeated_corrections`  ≥ 2 corrections (text cue / Jev / retried) in one task.
 *
 * Combination: logit = Σ polarity·weight·confidence over informative signals; score = σ(logit) ∈ (0,1) is the proxy's
 * success estimate; label `success` if score ≥ 0.65, `failure` if ≤ 0.35, else `uncertain`; no informative signal →
 * label `unknown`, score null. `confidence` = |2·score − 1|. Weights are declared, not fitted; they are a ranking
 * device until the batch refit measures them against graded cells.
 */

import { splitShell } from "../layers/jev/test-signals.ts";
import { OUTCOME_PROXY_VERSION, type OutcomeProxyBody, type ProxyLabel, type ProxySignal } from "./outcome-proxy-types.ts";
import { classifyUserReaction, USER_REACTION_CUE_VERSION, type UserReactionLabel } from "./user-reaction-cues.ts";

export { OUTCOME_PROXY_VERSION, PROXY_LABELS, PROXY_SIGNAL_KINDS, type OutcomeProxyBody, type ProxyLabel, type ProxySignal, type ProxySignalKind, type SignalDetail } from "./outcome-proxy-types.ts";

export const CHECK_CLASSES = ["test", "build", "typecheck", "lint"] as const;
export type CheckClass = (typeof CHECK_CLASSES)[number];
export const REACTION_META = ["accepted", "retried", "escalated", "unknown"] as const;
export type ReactionMeta = (typeof REACTION_META)[number];

export type LineRange = readonly [number, number];

/** Redacted observations. `text` / `command` / `output` / `path` stay in memory only; records carry closed labels and counts. */
export type SessionObservation =
  | { readonly kind: "user_input"; readonly at: number; readonly requestKey: string; readonly taskKey: string; readonly source: "interactive" | "rpc" | "extension"; readonly streaming: "steer" | "followUp" | null; readonly text?: string }
  /** `refusal`: the request ended on a provider refusal flagged by serving (switch servingRefusalFallback); not a quality signal. */
  | { readonly kind: "agent_settled"; readonly at: number; readonly requestKey: string; readonly stopReason: "stop" | "length" | "toolUse" | "error" | "aborted"; readonly hadCode?: boolean; readonly refusal?: boolean }
  | { readonly kind: "tool_call"; readonly at: number; readonly requestKey: string; readonly toolCallId: string; readonly toolName: string; readonly path: string | null; readonly command: string | null; readonly lines?: readonly LineRange[] | null }
  | { readonly kind: "tool_result"; readonly at: number; readonly requestKey: string; readonly toolCallId: string; readonly isError: boolean; readonly exitCode: number | null; readonly output: string | null }
  | { readonly kind: "user_bash"; readonly at: number; readonly command: string; readonly exitCode: number | null; readonly output: string | null }
  /** Model or effort change; ranks from the catalogue's declared cost order (null = unknown rank). */
  | { readonly kind: "action_select"; readonly at: number; readonly source: "set" | "cycle" | "restore"; readonly fromRank: number | null; readonly toRank: number | null }
  | { readonly kind: "rewind"; readonly at: number }
  | { readonly kind: "compaction"; readonly at: number }
  /** A non-agent change to a file (e.g. the extension's git-diff hunks at the next input, minus the agent's own edits). */
  | { readonly kind: "workspace_edit"; readonly at: number; readonly path: string; readonly lines: readonly LineRange[] | null }
  | { readonly kind: "session_end"; readonly at: number; readonly reason: "quit" | "reload" | "new" | "resume" | "fork" };

/** Precomputed Jev answer to the `user_correction` question (screened elsewhere): P(next message is a correction). */
export interface JevUserCorrection {
  readonly p: number;
  readonly callId: string;
}

export interface OutcomeProxyOptions {
  /** Text-derived signals (reaction_text, text-based repeated corrections). Off by default (§v6.9 #4). */
  readonly textCues?: boolean;
  /** Jev `user_correction` answers keyed by the request whose answer the next message reacts to. */
  readonly jevUserCorrection?: ReadonlyMap<string, JevUserCorrection>;
  /** Treat the end of the observation stream as the session end (offline replay of a finished session). */
  readonly streamEndIsSessionEnd?: boolean;
}


export interface OutcomeProxyResult {
  /** Keyed by requestKey for scope "request" (the decision-log header's requestKey) and by taskKey for scope "task". */
  readonly requests: ReadonlyMap<string, OutcomeProxyBody>;
  readonly tasks: ReadonlyMap<string, OutcomeProxyBody>;
}

/** Declared weights (priority order of §v6.9). */
export const PROXY_WEIGHTS = Object.freeze({
  check: { test: 3, build: 2, typecheck: 2, lint: 1 } as Readonly<Record<CheckClass, number>>,
  revert: 3,
  reaction_text: { correction: 2, acceptance: 1.5, new_task: 0.5, follow_up: 0 } as Readonly<Record<UserReactionLabel, number>>,
  reaction_meta: { accepted: 0.5, retried: 1.5, escalated: 1, unknown: 0 } as Readonly<Record<ReactionMeta, number>>,
  abandonment: 1.5,
  repeated_corrections: 1,
});

// ------------------------------------------------------------------ command classification

const TEST_RE = /(^|[\s;&|(])((uv run |poetry run |pipenv run |npx |bunx |pnpm exec |yarn )?(pytest|py\.test|tox|nox|jest|vitest|mocha|ava|rspec|phpunit|ctest)(?![\w.-])|python3? -m (pytest|unittest)\b|(npm|pnpm|yarn|bun) (run )?test\b|npm t\b|node --test\b|bun test\b|deno test\b|go test\b|cargo (test|nextest)\b|mvn (-\S+ )*test\b|\.?\/?gradlew? (\S+ )*test\b|make (test|check)\b|bundle exec rspec\b|dotnet test\b|swift test\b|mix test\b)/;
const TYPECHECK_RE = /(^|[\s;&|(])((npx |uv run )?(tsc|mypy|pyright|basedpyright)\b|cargo check\b|go vet\b|(npm|pnpm|yarn) (run )?(typecheck|type-check|check-types)\b)/;
const BUILD_RE = /(^|[\s;&|(])((npm|pnpm|yarn|bun) (run )?build\b|cargo build\b|go build\b|mvn (\S+ )*(package|compile|install)\b|\.?\/?gradlew? (\S+ )*(build|assemble)\b|cmake --build\b|make\b(?! (test|check|clean))|dotnet build\b|swift build\b|(npx )?(vite|next|webpack) build\b|python3? -m (build|py_compile|compileall)\b)/;
const LINT_RE = /(^|[\s;&|(])((npx |uv run )?(eslint|ruff|flake8|pylint|shellcheck|rubocop|golangci-lint|stylelint)\b|black --check\b|prettier (--check|-c)\b|cargo clippy\b|biome (check|lint)\b|(npm|pnpm|yarn) (run )?lint\b)/;

/** Segment heads that name a tool without running it (`which pytest`, `echo mypy`, `grep jest`, `brew install ruff`). */
const NAMING_HEADS = new Set(["which", "whereis", "type", "hash", "man", "help", "info", "echo", "printf", "cat", "less", "more", "head", "tail", "ls", "grep", "egrep", "fgrep",
  "rg", "ag", "find", "file", "stat", "brew", "apt", "apt-get", "dnf", "yum", "apk", "gem", "pip", "pip3", "pipx"]);
/** Package-manager subcommands that install / remove a tool (`npm install -D vitest`, `uv add --dev pytest`, `uv pip install ruff`). */
const INSTALL_SUBS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  npm: new Set(["install", "i", "ci", "add", "uninstall", "remove", "rm", "update", "info", "view", "ls", "list"]),
  pnpm: new Set(["install", "i", "add", "remove", "rm", "uninstall", "update", "up", "info", "view", "ls", "list", "why"]),
  yarn: new Set(["install", "add", "remove", "upgrade", "info", "why", "list"]),
  bun: new Set(["install", "i", "add", "remove", "rm", "update"]),
  uv: new Set(["pip", "add", "remove", "tool", "sync", "lock"]),
  poetry: new Set(["add", "remove", "install", "show"]),
  conda: new Set(["install", "remove", "list"]), mamba: new Set(["install", "remove", "list"]),
  cargo: new Set(["install", "add", "remove", "uninstall"]),
  go: new Set(["install", "get"]),
});
/** True when the segment's invoked executable only names / installs a tool (the check regexes then do not apply to it). */
function namesWithoutRunning(words: readonly string[]): boolean {
  let k = 0;
  while (words[k] !== undefined && (/^[A-Za-z_]\w*=/.test(words[k]!) || words[k] === "sudo")) k += 1;
  const w = words.slice(k);
  const head = w[0]?.slice(w[0].lastIndexOf("/") + 1);
  if (head === undefined) return false;
  if (NAMING_HEADS.has(head)) return true;
  if (head === "command" && (w[1] === "-v" || w[1] === "-V")) return true;
  const sub = w.slice(1).find((x) => !x.startsWith("-"));
  return sub !== undefined && INSTALL_SUBS[head]?.has(sub) === true;
}

function classifySegment(text: string): CheckClass | null {
  const c = text.replace(/\s+/g, " ");
  if (TEST_RE.test(c)) return "test";
  if (TYPECHECK_RE.test(c)) return "typecheck";
  if (BUILD_RE.test(c)) return "build";
  if (LINT_RE.test(c)) return "lint";
  return null;
}

/**
 * Strongest check class in a command (test > typecheck > build > lint); null when none. Classified per shell segment, and a
 * segment whose executable only names or installs a tool (`which pytest`, `pip install mypy`) is not a check run.
 */
export function classifyCheckCommand(command: string, depth = 0): CheckClass | null {
  const rank: readonly CheckClass[] = ["test", "typecheck", "build", "lint"];
  let best: CheckClass | null = null;
  for (const g of splitShell(command)) {
    if (namesWithoutRunning(g.words)) continue;
    const ci = /^(bash|sh|zsh|dash|ksh)$/.test(g.words[0] ?? "") ? g.words.findIndex((x, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(x)) : -1;
    const cls = ci > 0 && g.words[ci + 1] !== undefined && depth < 2 ? classifyCheckCommand(g.words[ci + 1]!, depth + 1) : classifySegment(g.words.join(" "));
    if (cls !== null && (best === null || rank.indexOf(cls) < rank.indexOf(best))) best = cls;
  }
  return best;
}

export interface CheckCounts {
  readonly passed: number | null;
  readonly failed: number | null;
}

/** Pass/fail counts from common runner summaries (pytest, jest/vitest, node --test, cargo, go). */
export function parseTestCounts(output: string): CheckCounts {
  const tail = output.slice(-6000);
  const num = (re: RegExp): number | null => {
    const ms = [...tail.matchAll(re)];
    return ms.length === 0 ? null : ms.reduce((s, m) => s + Number(m[1]), 0);
  };
  // pytest: "== 3 failed, 10 passed in 1.2s =="
  const py = /=+ (.*?) in [\d.]+s/.exec(tail);
  if (py !== null && /\b(passed|failed)\b/.test(py[1] as string)) {
    const f = /(\d+) failed/.exec(py[1] as string);
    const p = /(\d+) passed/.exec(py[1] as string);
    const e = /(\d+) errors?/.exec(py[1] as string);
    return { passed: p ? Number(p[1]) : 0, failed: (f ? Number(f[1]) : 0) + (e ? Number(e[1]) : 0) };
  }
  // jest / vitest: "Tests:  1 failed, 4 passed, 5 total" / "Tests  1 failed | 4 passed (5)"
  const js = /Tests:?\s+(.*)/.exec(tail);
  if (js !== null && /\b(passed|failed)\b/.test(js[1] as string)) {
    const f = /(\d+) failed/.exec(js[1] as string);
    const p = /(\d+) passed/.exec(js[1] as string);
    return { passed: p ? Number(p[1]) : 0, failed: f ? Number(f[1]) : 0 };
  }
  // node --test TAP: "# pass 12" / "# fail 1"; cargo: "test result: ok. 3 passed; 0 failed"
  const tapP = num(/^# pass (\d+)/gm);
  const tapF = num(/^# fail (\d+)/gm);
  if (tapP !== null || tapF !== null) return { passed: tapP ?? 0, failed: tapF ?? 0 };
  const cargoP = num(/test result: \w+\. (\d+) passed/g);
  const cargoF = num(/test result: \w+\. \d+ passed; (\d+) failed/g);
  if (cargoP !== null) return { passed: cargoP, failed: cargoF ?? 0 };
  // pytest -q / generic one-line summary: "1 failed, 3 passed in 0.12s"
  const line = /^.*\b\d+ (passed|failed)\b.*$/m.exec(tail.split("\n").reverse().join("\n"));
  if (line !== null) {
    const f = /(\d+) failed/.exec(line[0]);
    const p = /(\d+) passed/.exec(line[0]);
    const e = /(\d+) errors?\b/.exec(line[0]);
    return { passed: p ? Number(p[1]) : 0, failed: (f ? Number(f[1]) : 0) + (e ? Number(e[1]) : 0) };
  }
  const goF = num(/^--- FAIL: /gm) === null ? null : [...tail.matchAll(/^--- FAIL: /gm)].length;
  const goP = [...tail.matchAll(/^--- PASS: /gm)].length;
  if (goF !== null || goP > 0) return { passed: goP, failed: goF ?? 0 };
  return { passed: null, failed: null };
}

/** Exit code: the tool's own, else Phi's bash trailer ("Command exited with code N"); null when neither. */
export function exitCodeOf(exitCode: number | null, output: string | null): number | null {
  if (exitCode !== null) return exitCode;
  const m = output === null ? null : /(?:exited with code|exit code:?|exit status:?)\s*(-?\d+)/i.exec(output.slice(-2000));
  return m === null ? null : Number(m[1]);
}

// ------------------------------------------------------------------ revert parsing

const EDIT_TOOLS = new Set(["edit", "write", "multi_edit", "multiedit", "apply_patch", "str_replace", "create"]);

export interface RevertCommand {
  readonly via: "git_checkout" | "git_restore" | "git_reset_hard" | "git_stash" | "git_clean" | "git_revert";
  /** null = whole tree. */
  readonly paths: readonly string[] | null;
}

/** Git commands that discard working-tree changes. `git checkout <branch>` with no `--` and no path-like arg is not a revert. */
export function parseRevertCommands(command: string): RevertCommand[] {
  const out: RevertCommand[] = [];
  for (const seg of command.split(/&&|\|\||;|\n/)) {
    const toks = seg.trim().split(/\s+/).filter((t) => t.length > 0);
    const g = toks.indexOf("git");
    if (g < 0) continue;
    let i = g + 1;
    while (i < toks.length && /^-[Cc]$/.test(toks[i] as string)) i += 2; // git -C dir
    const sub = toks[i];
    const rest = toks.slice(i + 1);
    const args = rest.filter((t) => !t.startsWith("-"));
    const afterDD = rest.includes("--") ? rest.slice(rest.indexOf("--") + 1) : null;
    const pathsOf = (xs: readonly string[]): readonly string[] | null => (xs.length === 0 || xs.some((x) => x === "." || x === ":/" || x === "*") ? null : xs);
    switch (sub) {
      case "checkout": {
        if (afterDD !== null) out.push({ via: "git_checkout", paths: pathsOf(afterDD) });
        else if (args.length === 1 && (args[0] === "." || /[./]/.test(args[0] as string) && !/^(origin|upstream)\//.test(args[0] as string))) out.push({ via: "git_checkout", paths: pathsOf(args) });
        break;
      }
      case "restore":
        if (!rest.includes("--staged") || rest.includes("--worktree") || rest.includes("-W")) out.push({ via: "git_restore", paths: pathsOf(afterDD ?? args.filter((a) => !/^HEAD/.test(a))) });
        break;
      case "reset":
        if (rest.includes("--hard")) out.push({ via: "git_reset_hard", paths: null });
        break;
      case "stash":
        if (args.length === 0 || args[0] === "push" || args[0] === "save") out.push({ via: "git_stash", paths: afterDD !== null ? pathsOf(afterDD) : null });
        break;
      case "clean":
        if (rest.some((r) => /^-\w*f/.test(r))) out.push({ via: "git_clean", paths: afterDD !== null ? pathsOf(afterDD) : null });
        break;
      case "revert":
        out.push({ via: "git_revert", paths: null });
        break;
      default:
        break;
    }
  }
  return out;
}

const normPath = (p: string): string => p.replace(/^\.\//, "").replace(/\/+$/, "");
function pathHits(target: string, edited: string): boolean {
  const t = normPath(target);
  const e = normPath(edited);
  return e === t || e.endsWith(`/${t}`) || t.endsWith(`/${e}`) || e.startsWith(`${t}/`) || (t.includes("/") && e.includes(t));
}
const overlaps = (a: readonly LineRange[], b: readonly LineRange[]): boolean => a.some(([s1, e1]) => b.some(([s2, e2]) => s1 <= e2 && s2 <= e1));

// ------------------------------------------------------------------ combination

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));
const round = (x: number): number => Math.round(x * 1e4) / 1e4;

export function combineSignals(signals: readonly ProxySignal[]): { label: ProxyLabel; score: number | null; confidence: number } {
  const informative = signals.filter((s) => s.polarity !== 0 && s.weight > 0 && s.confidence > 0);
  if (informative.length === 0) return { label: "unknown", score: null, confidence: 0 };
  const logit = informative.reduce((s, x) => s + x.polarity * x.weight * x.confidence, 0);
  const score = round(sigmoid(logit));
  return { label: score >= 0.65 ? "success" : score <= 0.35 ? "failure" : "uncertain", score, confidence: round(Math.abs(2 * score - 1)) };
}

function body(scope: "request" | "task", taskKey: string, requestKeys: readonly string[], signals: ProxySignal[]): OutcomeProxyBody {
  const textDerived = signals.some((s) => s.textDerived);
  return { kind: "outcome_proxy", version: OUTCOME_PROXY_VERSION, scope, taskKey, requestKeys, ...combineSignals(signals), signals, textDerived, cueVersion: textDerived ? USER_REACTION_CUE_VERSION : null };
}

// ------------------------------------------------------------------ main computation

interface RequestSpan {
  readonly requestKey: string;
  readonly taskKey: string;
  readonly input: Extract<SessionObservation, { kind: "user_input" }>;
  readonly events: SessionObservation[];
  /** Events between this request's last settle and the next user input (user `!cmd`, model switches, rewinds...). */
  readonly after: SessionObservation[];
}

function spans(obs: readonly SessionObservation[]): { spans: RequestSpan[]; preamble: SessionObservation[] } {
  const out: RequestSpan[] = [];
  const preamble: SessionObservation[] = [];
  let cur: RequestSpan | null = null;
  let settled = false;
  for (const o of obs) {
    if (o.kind === "user_input") {
      cur = { requestKey: o.requestKey, taskKey: o.taskKey, input: o, events: [], after: [] };
      out.push(cur);
      settled = false;
      continue;
    }
    if (cur === null) {
      preamble.push(o);
      continue;
    }
    const belongs = "requestKey" in o ? o.requestKey === cur.requestKey : !settled;
    if (o.kind === "agent_settled" && o.requestKey === cur.requestKey) settled = true;
    (belongs ? cur.events : cur.after).push(o);
  }
  return { spans: out, preamble };
}

interface CheckRun {
  readonly cls: CheckClass;
  readonly at: number;
  readonly pass: boolean | null;
  readonly counts: CheckCounts;
  readonly key: string;
  readonly coverage: "targeted" | "suite" | "unrelated";
  readonly by: "agent" | "user";
}

function stemOf(p: string): string {
  const b = normPath(p).split("/").pop() ?? p;
  return b.replace(/\.[^.]+$/, "").replace(/^test_|_test$|\.test$|\.spec$/g, "");
}

function coverage(command: string, edited: readonly string[]): CheckRun["coverage"] {
  const toks = command.split(/\s+/).filter((t) => /[./]/.test(t) && !/^[./]+$/.test(t) && !t.startsWith("-") && !/^(\.\/)?(node_modules|\.venv)/.test(t));
  const pathToks = toks.filter((t) => /\.(py|ts|tsx|js|jsx|mjs|go|rs|rb|java|kt|php|cs|swift|c|cc|cpp|h)\b|\//.test(t) && !/^https?:/.test(t));
  if (pathToks.length === 0) return "suite";
  const stems = new Set(edited.map(stemOf));
  return pathToks.some((t) => stems.has(stemOf(t.split("::")[0] as string)) || edited.some((e) => pathHits(t.split("::")[0] as string, e))) ? "targeted" : "unrelated";
}

const commandKey = (c: string): string => c.replace(/\s+/g, " ").trim();

/**
 * Compute request- and task-scope proxy bodies for one session's observations (in arrival order).
 * Requests still awaiting their reaction (no next input, no session end) get `reaction_meta: unknown`.
 */
export function computeOutcomeProxies(obs: readonly SessionObservation[], opts: OutcomeProxyOptions = {}): OutcomeProxyResult {
  const { spans: reqs } = spans(obs);
  const requests = new Map<string, OutcomeProxyBody>();
  const perRequestSignals = new Map<string, ProxySignal[]>();
  const sessionEnd = obs.find((o): o is Extract<SessionObservation, { kind: "session_end" }> => o.kind === "session_end");
  const failedBefore = new Set<string>();
  const correctionsByTask = new Map<string, number>();

  reqs.forEach((r, idx) => {
    const signals: ProxySignal[] = [];
    const next = reqs[idx + 1];
    // --- agent edits of this request
    const edits = r.events.filter((e): e is Extract<SessionObservation, { kind: "tool_call" }> => e.kind === "tool_call" && EDIT_TOOLS.has(e.toolName.toLowerCase()) && e.path !== null);
    const editedPaths = [...new Set(edits.map((e) => e.path as string))];
    const editedLines = new Map<string, LineRange[]>();
    for (const e of edits) if (e.lines != null) editedLines.set(e.path as string, [...(editedLines.get(e.path as string) ?? []), ...e.lines]);
    const lastEditAt = edits.length === 0 ? null : Math.max(...edits.map((e) => e.at));

    // --- 1. checks (agent bash in the request + user !cmd right after it)
    const results = new Map<string, Extract<SessionObservation, { kind: "tool_result" }>>();
    for (const e of r.events) if (e.kind === "tool_result") results.set(e.toolCallId, e);
    const runs: CheckRun[] = [];
    const addRun = (command: string, at: number, isError: boolean | null, exitCode: number | null, output: string | null, by: CheckRun["by"]): void => {
      const cls = classifyCheckCommand(command);
      if (cls === null) return;
      const code = exitCodeOf(exitCode, output);
      const counts = output === null ? { passed: null, failed: null } : parseTestCounts(output);
      const pass = code !== null ? code === 0 && (counts.failed ?? 0) === 0 : isError !== null ? !isError && (counts.failed ?? 0) === 0 : counts.failed !== null ? counts.failed === 0 : null;
      runs.push({ cls, at, pass, counts, key: commandKey(command), coverage: coverage(command, editedPaths), by });
    };
    for (const e of r.events) {
      if (e.kind !== "tool_call" || e.command === null || e.toolName.toLowerCase() !== "bash") continue;
      const res = results.get(e.toolCallId);
      addRun(e.command, e.at, res?.isError ?? null, res?.exitCode ?? null, res?.output ?? null, "agent");
    }
    for (const e of r.after) if (e.kind === "user_bash") addRun(e.command, e.at, null, e.exitCode, e.output, "user");
    for (const cls of CHECK_CLASSES) {
      const ofCls = runs.filter((x) => x.cls === cls);
      if (ofCls.length === 0) continue;
      const afterEdit = ofCls.filter((x) => lastEditAt === null || x.at > lastEditAt);
      const last = afterEdit[afterEdit.length - 1];
      const fixedFailing = last !== undefined && last.pass === true && (failedBefore.has(last.key) || ofCls.some((x) => x !== last && x.key === last.key && x.pass === false));
      let verdict: "pass" | "fail" | "stale" | "unknown";
      if (last === undefined) verdict = "stale";
      else verdict = last.pass === null ? "unknown" : last.pass ? "pass" : "fail";
      const conf = verdict === "fail" ? 0.85 : verdict === "pass" ? (last!.coverage === "targeted" || fixedFailing ? 0.85 : last!.coverage === "suite" ? 0.7 : 0.45) : 0;
      signals.push({
        kind: "check", polarity: verdict === "pass" ? 1 : verdict === "fail" ? -1 : 0, weight: PROXY_WEIGHTS.check[cls], confidence: conf, textDerived: false,
        detail: {
          check: cls, verdict, runs: ofCls.length, runsAfterLastEdit: afterEdit.length, agentEdited: lastEditAt !== null,
          passed: last?.counts.passed ?? null, failed: last?.counts.failed ?? null, coverage: last?.coverage ?? null, fixedFailing, by: last?.by ?? null,
        },
      });
      for (const x of ofCls) if (x.pass === false) failedBefore.add(x.key);
    }

    // --- 2. reaction metadata
    const settle = [...r.events].reverse().find((e): e is Extract<SessionObservation, { kind: "agent_settled" }> => e.kind === "agent_settled");
    let meta: ReactionMeta;
    let metaWhy: string;
    const between = r.after;
    if (next === undefined) {
      meta = "unknown";
      metaWhy = sessionEnd !== undefined || opts.streamEndIsSessionEnd === true ? "session_end" : "pending";
    } else if (between.some((e) => e.kind === "rewind")) {
      meta = "retried"; metaWhy = "rewind";
    } else if (settle?.stopReason === "aborted" || next.input.streaming === "steer") {
      meta = "retried"; metaWhy = settle?.stopReason === "aborted" ? "aborted_then_resent" : "steer";
    } else if (between.some((e) => e.kind === "action_select" && e.source !== "restore" && e.fromRank !== null && e.toRank !== null && e.toRank > e.fromRank)) {
      meta = "escalated"; metaWhy = "action_up";
    } else if (between.some((e) => e.kind === "compaction")) {
      meta = "unknown"; metaWhy = "compaction";
    } else {
      meta = "accepted"; metaWhy = "next_input";
    }
    signals.push({ kind: "reaction_meta", polarity: meta === "accepted" ? 1 : meta === "unknown" ? 0 : -1, weight: PROXY_WEIGHTS.reaction_meta[meta], confidence: meta === "accepted" ? 0.5 : meta === "unknown" ? 0 : 0.7, textDerived: false, detail: { value: meta, why: metaWhy } });

    // --- 3. reverts of this request's edits: user !cmd after it, agent bash in the next request, non-agent edits over agent lines
    if (editedPaths.length > 0) {
      const hits: { actor: "user" | "agent"; via: string; files: number }[] = [];
      const revertHits = (command: string, actor: "user" | "agent"): void => {
        for (const rc of parseRevertCommands(command)) {
          const files = rc.paths === null ? editedPaths.length : editedPaths.filter((e) => rc.paths!.some((p) => pathHits(p, e))).length;
          if (files > 0) hits.push({ actor, via: rc.via, files });
        }
      };
      // A revert attempt that failed (`error: pathspec … did not match`, non-zero exit) discarded nothing. The status is the
      // revert's only when it is the line's last segment (`git checkout -- a.ts && npm test` failing says nothing about it).
      const failed = (command: string, isError: boolean | null, exitCode: number | null, output: string | null): boolean =>
        (isError === true || (exitCodeOf(exitCode, output) ?? 0) !== 0) && parseRevertCommands(splitShell(command).at(-1)?.text ?? "").length > 0;
      for (const e of r.after) if (e.kind === "user_bash" && !failed(e.command, null, e.exitCode, e.output)) revertHits(e.command, "user");
      for (const e of r.after) {
        if (e.kind !== "workspace_edit") continue;
        const hit = editedPaths.find((p) => pathHits(e.path, p));
        if (hit === undefined) continue;
        const mine = editedLines.get(hit);
        if (e.lines === null || mine === undefined || overlaps(e.lines, mine)) hits.push({ actor: "user", via: e.lines !== null && mine !== undefined ? "overwrite_lines" : "overwrite_file", files: 1 });
      }
      if (next !== undefined) {
        const nextResults = new Map<string, Extract<SessionObservation, { kind: "tool_result" }>>();
        for (const e of next.events) if (e.kind === "tool_result") nextResults.set(e.toolCallId, e);
        for (const e of next.events) {
          if (e.kind !== "tool_call" || e.command === null || e.toolName.toLowerCase() !== "bash") continue;
          const res = nextResults.get(e.toolCallId);
          if (res === undefined || !failed(e.command, res.isError, res.exitCode, res.output)) revertHits(e.command, "agent");
        }
      }
      if (hits.length > 0) {
        const strongest = hits.find((h) => h.via !== "overwrite_file") ?? hits[0]!;
        signals.push({
          kind: "revert", polarity: -1, weight: PROXY_WEIGHTS.revert, confidence: strongest.via === "overwrite_file" ? 0.5 : strongest.actor === "user" ? 0.9 : 0.75, textDerived: false,
          detail: { actor: strongest.actor, via: strongest.via, files: Math.min(editedPaths.length, Math.max(...hits.map((h) => h.files))), editedFiles: editedPaths.length, events: hits.length },
        });
      }
    }

    // --- 4. text reaction (next user message) — local-only, opt-in
    const jev = opts.jevUserCorrection?.get(r.requestKey);
    let correction = meta === "retried";
    if (next !== undefined && opts.textCues === true) {
      if (jev !== undefined) {
        const isCorr = jev.p >= 0.5;
        correction ||= isCorr;
        signals.push({ kind: "reaction_text", polarity: isCorr ? -1 : 0, weight: PROXY_WEIGHTS.reaction_text.correction, confidence: round(Math.abs(2 * jev.p - 1)), textDerived: true, detail: { source: "jev", question: "user_correction", p: round(jev.p), callId: jev.callId } });
      } else if (next.input.text !== undefined) {
        const cue = classifyUserReaction(next.input.text, { prevAssistantHadCode: settle?.hadCode === true || edits.length > 0 });
        correction ||= cue.label === "correction";
        const pol = cue.label === "correction" ? -1 : cue.label === "acceptance" || cue.label === "new_task" ? 1 : 0;
        signals.push({ kind: "reaction_text", polarity: pol, weight: PROXY_WEIGHTS.reaction_text[cue.label], confidence: cue.confidence, textDerived: true, detail: { source: "cue", value: cue.label, rules: cue.rules.join(",") } });
      }
    }
    if (correction && next !== undefined && next.taskKey === r.taskKey) correctionsByTask.set(r.taskKey, (correctionsByTask.get(r.taskKey) ?? 0) + 1);

    // --- 5. abandonment: session ends right after an error
    if (next === undefined && (sessionEnd !== undefined || opts.streamEndIsSessionEnd === true)) {
      const lastResult = [...r.events].reverse().find((e) => e.kind === "tool_result") as Extract<SessionObservation, { kind: "tool_result" }> | undefined;
      const lastCheck = runs[runs.length - 1];
      // A provider refusal says nothing about the refused model's answer quality: recorded, uninformative (polarity 0).
      const refused = settle?.stopReason === "error" && settle.refusal === true;
      const why = refused ? "provider_refusal" : settle?.stopReason === "error" ? "provider_error" : settle?.stopReason === "aborted" ? "aborted" : lastCheck?.pass === false && lastCheck.at >= (lastEditAt ?? -Infinity) ? "failing_check" : lastResult?.isError === true ? "tool_error" : null;
      const negative = why !== null && !refused;
      signals.push({ kind: "abandonment", polarity: negative ? -1 : 0, weight: PROXY_WEIGHTS.abandonment, confidence: negative ? 0.6 : 0, textDerived: false, detail: { afterError: why !== null, why, reason: sessionEnd?.reason ?? "stream_end" } });
    }

    perRequestSignals.set(r.requestKey, signals);
    requests.set(r.requestKey, body("request", r.taskKey, [r.requestKey], signals));
  });

  // --- task scope: last request's checks + every revert / abandonment in the task + repeated corrections
  const tasks = new Map<string, OutcomeProxyBody>();
  const byTask = new Map<string, RequestSpan[]>();
  for (const r of reqs) byTask.set(r.taskKey, [...(byTask.get(r.taskKey) ?? []), r]);
  for (const [taskKey, rs] of byTask) {
    const last = rs[rs.length - 1]!;
    const lastSignals = perRequestSignals.get(last.requestKey) ?? [];
    const signals: ProxySignal[] = [
      ...lastSignals.filter((s) => s.kind === "check" || s.kind === "reaction_meta" || s.kind === "reaction_text" || s.kind === "abandonment"),
      ...rs.flatMap((r) => (perRequestSignals.get(r.requestKey) ?? []).filter((s) => s.kind === "revert")),
    ];
    const n = correctionsByTask.get(taskKey) ?? 0;
    if (n >= 2) signals.push({ kind: "repeated_corrections", polarity: -1, weight: PROXY_WEIGHTS.repeated_corrections * (n - 1), confidence: 0.7, textDerived: opts.textCues === true, detail: { corrections: n, requests: rs.length } });
    tasks.set(taskKey, body("task", taskKey, rs.map((r) => r.requestKey), signals));
  }
  return { requests, tasks };
}
