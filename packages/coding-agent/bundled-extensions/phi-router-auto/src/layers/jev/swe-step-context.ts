/**
 * Deterministic step context for SWE coding-agent trajectories (router-v5 step facts, src/router-v41/step-facts.ts).
 * Pure: no I/O, no router imports, so the egress-guarded builders in public-state.ts and the offline screen
 * (scripts/jev-step-facts-screen.ts) compute the same facts from the same messages.
 *
 * A settled step = one assistant message that issued tool calls, plus the results of those calls. Steps are numbered
 * 1..N in episode order (the fault locator's candidate ids `s<k>` use this numbering).
 *
 * Deterministic failure rule (`ruleFailureOf`), with three refinements from Switchyard #906/#949/#951 (2026-10-07..09):
 *   - a missing-file read (cat/read/ls/head/sed of a path that does not exist) is not a failure;
 *   - output of a read-only shell command (cat, grep, rg, sed -n, head, tail, ls, find, git show/log/diff, wc …) is file
 *     or repository CONTENT: error strings inside it are not scanned (only a non-zero exit of the command counts, and a
 *     grep that found nothing — exit 1 — does not);
 *   - an empty tool output carries no evidence (kind `none`, `empty: true`; callers do not let it consume window slots).
 */

import { callRunsTests, testRunSignal, type TestSignalsMode } from "./test-signals.ts";

export interface SettledCall {
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
  /** null when the result never arrived (aborted / held). */
  readonly isError: boolean | null;
  readonly output: string | null;
}

export interface SettledStep {
  /** 1-based ordinal among tool-issuing assistant messages. */
  readonly index: number;
  readonly text: string;
  readonly calls: readonly SettledCall[];
}

/** Minimal message shape (public-state LiveMsg, or a replay of a retained cell). */
export interface StepMessage {
  readonly role: string;
  readonly content: string;
  readonly toolCalls: readonly { readonly name: string; readonly args: unknown }[];
  readonly callIds: readonly string[];
  readonly toolCallId?: string;
  /** Tool results only: Phi's error flag. */
  readonly isError?: boolean;
}

/** Group messages into settled steps (results joined by tool-call id). */
export function settledStepsFrom(messages: readonly StepMessage[]): SettledStep[] {
  const results = new Map<string, { isError: boolean; output: string }>();
  for (const m of messages) if (m.role === "tool" && m.toolCallId !== undefined) results.set(m.toolCallId, { isError: m.isError === true, output: m.content });
  const steps: SettledStep[] = [];
  for (const m of messages) {
    if (m.role !== "assistant" || m.toolCalls.length === 0) continue;
    steps.push({
      index: steps.length + 1, text: m.content,
      calls: m.toolCalls.map((c, k) => {
        const id = m.callIds[k] ?? "";
        const r = results.get(id);
        return { id, name: c.name, args: c.args, isError: r === undefined ? null : r.isError, output: r === undefined ? null : r.output };
      }),
    });
  }
  return steps;
}

// ---------------------------------------------------------------- command / exit code

export function commandOf(call: { readonly name: string; readonly args: unknown }): string | null {
  const c = (call.args as { command?: unknown } | null)?.command;
  return call.name === "bash" && typeof c === "string" ? c : null;
}

export function pathOf(call: { readonly name: string; readonly args: unknown }): string | null {
  const a = call.args as { path?: unknown; file_path?: unknown } | null;
  const p = a?.path ?? a?.file_path;
  return typeof p === "string" ? p : null;
}

const EXIT_RE = /Command exited with code (\d+)/;

/**
 * Exit code of a bash call: the Phi bash marker when present; 0 for a settled non-error bash result (Phi marks a
 * non-zero exit as an error); null when unknown (not bash, unsettled, or an error without a marker, e.g. aborted).
 */
export function exitCodeOf(call: SettledCall): number | null {
  if (call.name !== "bash" || call.isError === null || call.output === null) return null;
  const m = EXIT_RE.exec(call.output);
  if (m) return Number(m[1]);
  return call.isError ? null : 0;
}

export const TEST_COMMAND = /\b(pytest|runtests\.py|unittest|tox)\b/;
/** Read-only shell commands whose output is file/repository content (Switchyard #949). Every pipeline segment must be one. */
const READ_ONLY_HEAD = /^(cat|head|tail|less|grep|egrep|fgrep|rg|ag|ls|find|wc|nl|sed\s+-n|awk|tree|file|stat|pwd|echo|which|git\s+(show|log|diff|status|grep|blame|ls-files))\b/;

/** The last command of a shell line (after the final `;`, `&&`, `||`, `|` or newline): its exit status is the line's. */
export function lastSegment(command: string): string {
  return command.replace(/\\\n/g, " ").split(/&&|\|\||;|\||\n/).map((x) => x.trim()).filter((x) => x !== "").at(-1) ?? "";
}

export function isReadOnlyCommand(command: string): boolean {
  const segs = command.replace(/\\\n/g, " ").split(/&&|\|\||;|\||\n/).map((s) => s.trim().replace(/^cd\s+\S+\s*$/, "pwd")).filter((s) => s !== "");
  return segs.length > 0 && segs.every((s) => READ_ONLY_HEAD.test(s.replace(/^\(+/, "")) || /^\d?>/.test(s) || /^2>&1/.test(s));
}

// ---------------------------------------------------------------- deterministic failure kind

export const RULE_FAILURE_KINDS = ["test_failure", "build_or_import", "env_or_tooling", "syntax", "logic_assertion", "none"] as const;
export type RuleFailureKind = (typeof RULE_FAILURE_KINDS)[number];

export interface RuleFailure {
  readonly kind: RuleFailureKind;
  /** True when the output was empty (no evidence; must not consume a recent-result window slot). */
  readonly empty: boolean;
  /** Which refinement applied, if any (for the screen's current-vs-patched comparison). */
  readonly exempt: "missing_file_read" | "read_only_content" | null;
}

const MISSING_FILE = /no such file or directory|file not found|does not exist|cannot access|filenotfounderror/i;
const TEST_FAIL = /\b\d+ (failed|errors?)\b|^FAILED\b|^FAIL:|^ERROR:|FAILED \(|\berrors?=\d+|\bfailures=\d+/m;
const SYNTAX = /\b(SyntaxError|IndentationError|TabError)\b/;
const BUILD_IMPORT = /\b(ModuleNotFoundError|ImportError|No module named|error: command .* failed|build failed|compilation terminated|cannot import name)\b/i;
const ENV_TOOL = /command not found|permission denied|path outside the allowed roots|timed out|Could not find the exact text|oldText must match|Held before execution|Command aborted|No such option|unrecognized arguments|usage: /i;
const LOGIC = /\b(AssertionError|Traceback \(most recent call last\)|[A-Z][a-zA-Z]*(Error|Exception)\b:)/;

/**
 * Hand rule for the failure a single call's output shows. Order: empty → none; test-runner command → test_failure on
 * runner failure markers (syntax/import inside a test run keep their own kind); read-only command → only a non-zero exit
 * counts (grep exit 1 = no match = none; missing path = none); otherwise syntax > build_or_import > env_or_tooling >
 * logic_assertion by markers, else a non-zero exit/error flag → env_or_tooling, else none.
 */
export function ruleFailureOf(call: SettledCall, mode: TestSignalsMode = "legacy"): RuleFailure {
  const out = call.output ?? "";
  const none = (exempt: RuleFailure["exempt"] = null): RuleFailure => ({ kind: "none", empty: out.trim() === "", exempt });
  if (call.output === null) return { kind: "none", empty: true, exempt: null };
  const code = exitCodeOf(call);
  const cmd = commandOf(call);
  const errored = call.isError === true || (code !== null && code !== 0);
  if (out.trim() === "" && !errored) return none();
  if (cmd !== null && isReadOnlyCommand(cmd)) {
    if (!errored) return none("read_only_content");
    if (/^\s*(grep|egrep|fgrep|rg|ag)\b/.test(lastSegment(cmd)) && code === 1) return none("read_only_content");
    if (MISSING_FILE.test(out)) return none("missing_file_read");
    return { kind: "env_or_tooling", empty: false, exempt: null };
  }
  if (call.name === "read" && errored && MISSING_FILE.test(out)) return none("missing_file_read");
  if (call.name === "read" && !errored) return none("read_only_content");
  if (SYNTAX.test(out)) return { kind: "syntax", empty: false, exempt: null };
  if (mode === "general") {
    // params.v6.testSignals general: a test run's own outcome (test-signals.ts) names the kind; other outcomes fall through.
    const t = testRunSignal(call);
    if (t?.outcome === "fail") return { kind: "test_failure", empty: false, exempt: null };
    if (t?.outcome === "error") return { kind: "build_or_import", empty: false, exempt: null };
  } else if (cmd !== null && TEST_COMMAND.test(cmd) && TEST_FAIL.test(out)) return { kind: BUILD_IMPORT.test(out) && !/\b\d+ passed\b/.test(out) ? "build_or_import" : "test_failure", empty: false, exempt: null };
  if (BUILD_IMPORT.test(out) && (errored || /Traceback/.test(out))) return { kind: "build_or_import", empty: false, exempt: null };
  if (ENV_TOOL.test(out) && errored) return { kind: "env_or_tooling", empty: false, exempt: null };
  if (LOGIC.test(out) && (errored || /Traceback|AssertionError/.test(out))) return { kind: "logic_assertion", empty: false, exempt: null };
  if (errored) return { kind: "env_or_tooling", empty: false, exempt: null };
  return none();
}

/** Step-level rule failure: the first failing call's kind (calls in order), else none. */
export function ruleStepFailure(step: SettledStep, mode: TestSignalsMode = "legacy"): RuleFailure {
  let anyNonEmpty = false;
  for (const c of step.calls) {
    const f = ruleFailureOf(c, mode);
    if (f.kind !== "none") return f;
    if (!f.empty) anyNonEmpty = true;
  }
  return { kind: "none", empty: !anyNonEmpty, exempt: null };
}

// ---------------------------------------------------------------- repeats, files

/** Normalized identity of a call (bash command whitespace-collapsed; edit/write path + args digest-free JSON). */
export function callKey(call: { readonly name: string; readonly args: unknown }): string {
  const cmd = commandOf(call);
  if (cmd !== null) return `bash:${cmd.replace(/\s+/g, " ").trim()}`;
  return `${call.name}:${JSON.stringify(call.args ?? null)}`;
}

/** Max, over this step's calls, of how many earlier steps issued an identical call (0 = nothing repeated). */
export function repeatCount(steps: readonly SettledStep[], i: number): number {
  const earlier = new Map<string, number>();
  for (const s of steps.slice(0, i)) for (const k of new Set(s.calls.map(callKey))) earlier.set(k, (earlier.get(k) ?? 0) + 1);
  return Math.max(0, ...steps[i]!.calls.map((c) => earlier.get(callKey(c)) ?? 0));
}

/** Same rule failure kind as the previous step that had one, with no edit in between (deterministic "same error again"). */
export function sameFailureAgain(steps: readonly SettledStep[], i: number, mode: TestSignalsMode = "legacy"): boolean {
  const k = ruleStepFailure(steps[i]!, mode).kind;
  if (k === "none") return false;
  for (let j = i - 1; j >= 0; j--) {
    if (steps[j]!.calls.some(isEditCall)) return false;
    const kj = ruleStepFailure(steps[j]!, mode).kind;
    if (kj !== "none") return kj === k;
  }
  return false;
}

export function isEditCall(call: { readonly name: string; readonly args: unknown }): boolean {
  if (call.name === "edit" || call.name === "write") return true;
  const cmd = commandOf(call);
  return cmd !== null && /(\bsed\s+-i\b|\bpatch\b|\bgit\s+apply\b|>\s*[\w./-]+\.(py|txt|cfg|toml|rst)\b|cat\s*>|<<\s*['"]?EOF)/.test(cmd) && !TEST_COMMAND.test(cmd);
}

export function filesTouched(steps: readonly SettledStep[], upTo: number): string[] {
  const s = new Set<string>();
  for (const st of steps.slice(0, upTo + 1)) for (const c of st.calls) if (isEditCall(c)) { const p = pathOf(c); if (p !== null) s.add(p); }
  return [...s].sort();
}

// ---------------------------------------------------------------- context sent with the step-facts call

export interface StepContext {
  readonly step_index: number;
  readonly tool_names: readonly string[];
  readonly exit_codes: readonly (number | null)[];
  readonly any_error_flag: boolean;
  readonly ran_tests: boolean;
  readonly edited_files_this_step: readonly string[];
  readonly files_edited_so_far: readonly string[];
  /** How many earlier steps issued an identical call (max over this step's calls). */
  readonly repeat_count: number;
  readonly steps_since_last_edit: number | null;
}

export function stepContext(steps: readonly SettledStep[], i: number, mode: TestSignalsMode = "legacy"): StepContext {
  const s = steps[i]!;
  let since: number | null = null;
  for (let j = i - 1; j >= 0; j--) if (steps[j]!.calls.some(isEditCall)) { since = i - j; break; }
  return {
    step_index: s.index,
    tool_names: s.calls.map((c) => c.name),
    exit_codes: s.calls.map(exitCodeOf),
    any_error_flag: s.calls.some((c) => c.isError === true),
    ran_tests: mode === "general" ? s.calls.some(callRunsTests) : s.calls.some((c) => { const cmd = commandOf(c); return cmd !== null && TEST_COMMAND.test(cmd); }),
    edited_files_this_step: [...new Set(s.calls.filter(isEditCall).map(pathOf).filter((p): p is string => p !== null))].sort(),
    files_edited_so_far: filesTouched(steps, i).slice(0, 30),
    repeat_count: repeatCount(steps, i),
    steps_since_last_edit: since,
  };
}
