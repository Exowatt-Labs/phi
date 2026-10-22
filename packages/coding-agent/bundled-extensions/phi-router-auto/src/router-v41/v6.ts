/**
 * Router v6 pure pieces (docs/spec/router-v6.md). Contract: v6-types.ts. Call site: extensions/experimental-continuation-gate.ts.
 * - parseV6Params / v6Json: fail-closed `params.v6` section.
 * - recognizeTaskTypeV6: Jev L1 (3 rotations, build-order client) → adaptive narrowed L2 menu (c, min/max options) on
 *   every request; deterministic task signals ONLY when Jev is off/unavailable/refused (TASK-TYPES-NARROW-V1: L1 0.797,
 *   adaptive c=0.9 menu on all items 0.833; signals overriding Jev lowered accuracy 0.813 → 0.787).
 * - classifyFollowUp: deterministic new-task vs follow-up cue rule (sticky; no per-message re-typing, E-c pending).
 * - branchSteps / finishReadOff: literal finish read-offs from the live branch (no egress, no model).
 * - v6RankLookup: effort-first down neighbour.
 * - ruleOnlyFacts: neutral facts so the fact policy runs on the deterministic rule when Jev is unavailable.
 * - decisionMargin: runner-up + margin of a Jev-backed choice (decision-log, vLLM-SR #4637).
 * - parseRouterCommand / control state: the `/router` user controls (spec §v6.10.1).
 */

import { parseRequestFactsParams, requestFactsParamsJson, type RequestFactsParams } from "./request-facts.ts";
import { parseTurnRelationParams, turnRelationParamsJson, type TurnRelationParams } from "./turn-relation.ts";
import { EFFORT_LEVELS, known, unknown, type Digest, type Evidence, type ExactAction } from "../contracts/core.ts";
import { digestOf, isDigest } from "../contracts/digest.ts";
import { formatActionSpec, parseActionSpec } from "../catalogue/selectable.ts";
import type { JevAnswer, JevClient, JevQuestionSet, PublicBenchmarkState } from "../layers/jev/client.ts";
import { commandOf, exitCodeOf, isEditCall, pathOf, settledStepsFrom, type SettledStep, type StepMessage } from "../layers/jev/swe-step-context.ts";
import { isFailingOutcome, testRunSignal, TEST_SIGNALS_MODES, type TestOutcome, type TestSignalsMode } from "../layers/jev/test-signals.ts";
import { jevCallLog } from "./decision-log.ts";
import type { RankLookup } from "./deescalation.ts";
import { askWithDeadline } from "./gate-jev.ts";
import { RouterV41ContractError } from "./parse.ts";
import { poolNeighbor, poolRank } from "./pool.ts";
import type { StepFacts } from "./step-facts.ts";
import {
  TASK_L1_PERMUTATIONS, TASK_L1_PREFIX, TASK_TYPE_L1_QUESTIONS, averageTaskChoice, recognizeTaskSignals, type TaskSignals, type TaskSignalsInput, type TaskTypeDecision,
} from "./task-recognition.ts";
import { TASK_TYPE_DEFINITIONS, TASK_TYPE_OTHER, isTaskType, type TaskType } from "./task-taxonomy.ts";
import type { ActionPool, JevCallLog } from "./types.ts";
import { evParamsJson, parseEvParams } from "./ev-switching.ts";
import { effortCollapseJson, parseEffortCollapseParams, type EffortCollapseParams } from "./effort-collapse.ts";
import { parseSubagentShadowParams, subagentShadowParamsJson, type SubagentShadowParams } from "./subagent-shadow-types.ts";
import { LIVEAB_COMMAND_USAGE, parseFeedbackCommand, parseInheritedDefaultGuardParams, parseLiveAbParams, type FeedbackCommand } from "./live-ab.ts";
import type { InheritedDefaultGuardParams, LiveAbParams } from "./live-ab-types.ts";
import {
  ROUTER_V6_SECTION_SCHEMA, V6_CAP_ACTIONS, V6_OPTIONAL_SWITCHES, V6_REALIZED_TOKENS_REVISIONS, V6_REALIZED_TOKENS_SCOPES, V6_SWITCHES, V6_THRESHOLD_STATUSES, type V6Params, type V6RealizedTokensParams, type V6Switch, type V6ThresholdProvenance,
} from "./v6-types.ts";

export const ROUTER_V6_REVISION = "router-v6/v1" as const;

// ---------------------------------------------------------------- adaptive narrowed L2 menu (TASK-TYPES-NARROW-V1)

export const TASK_MENU_PREFIX = "menu_p" as const;
export const TASK_MENU_ROTATIONS = 3;
/** Verbatim from scripts/task-types-narrow.ts (the measured menu question). */
export const TASK_MENU_INSTRUCTIONS = "`state.firstUserTurn` is the first message a developer sent to a coding agent. Only these task types remain plausible. Pick the one describing the main work the agent must do to satisfy the request (not side mentions). Read every not_for clause before choosing; choose `other` only if it is offered and the message is not a software-development request.";
const optionText = (t: string): string => {
  const d = TASK_TYPE_DEFINITIONS[t as keyof typeof TASK_TYPE_DEFINITIONS];
  return `what: ${d.what}; not_for: ${d.not_for}; examples: ${d.examples}`;
};
/** Pin of the menu template (instructions, option texts, prefix, rotation rule). */
export const TASK_MENU_TEMPLATE_DIGEST: Digest = digestOf({
  instructions: TASK_MENU_INSTRUCTIONS, prefix: TASK_MENU_PREFIX, rotations: TASK_MENU_ROTATIONS, rotation: "sorted base, k = round(p*n/R) % n",
  options: Object.fromEntries(Object.keys(TASK_TYPE_DEFINITIONS).map((t) => [t, optionText(t)])),
});

type Choice = { readonly type: string; readonly probabilities: Readonly<Record<string, number>> };
const ranked = (c: Choice): [string, number][] => Object.entries(c.probabilities).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

/** Smallest prefix of L1's averaged ranking whose cumulative probability ≥ cut (at least min, at most max options). */
export function narrowMenu(l1: Choice, cut: number, min: number, max: number): string[] {
  const out: string[] = [];
  let cum = 0;
  for (const [t, p] of ranked(l1)) {
    if (out.length >= max || (out.length >= min && cum >= cut)) break;
    if (!isTaskType(t) && t !== TASK_TYPE_OTHER) continue;
    out.push(t);
    cum += p;
  }
  return out;
}

/** Menu question set: sorted base, 3 rotations (they only differ on the wire under build-order presentation). */
export function taskMenuQuestions(menu: readonly string[]): JevQuestionSet {
  if (menu.length < 2 || menu.some((t) => !isTaskType(t) && t !== TASK_TYPE_OTHER)) throw new TypeError(`task menu: invalid ${menu.join(",")}`);
  const base = [...menu].sort();
  const out: Record<string, JevQuestionSet[string]> = {};
  for (let p = 0; p < TASK_MENU_ROTATIONS; p++) {
    const k = Math.round((p * base.length) / TASK_MENU_ROTATIONS) % base.length;
    const order = [...base.slice(k), ...base.slice(0, k)];
    out[`${TASK_MENU_PREFIX}${p}`] = Object.freeze({ type: "choice" as const, instructions: TASK_MENU_INSTRUCTIONS, criteria: Object.freeze(Object.fromEntries(order.map((t) => [t, optionText(t)]))) });
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------- decision margin (runner-up)

export interface DecisionMargin {
  readonly question: string;
  readonly choice: string;
  readonly probability: number;
  readonly runnerUp: string | null;
  readonly runnerUpProbability: number | null;
  readonly margin: number | null;
}

export function decisionMargin(question: string, probabilities: Readonly<Record<string, number>>): DecisionMargin | null {
  const r = Object.entries(probabilities).filter(([, p]) => Number.isFinite(p)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (r.length === 0) return null;
  const second = r[1];
  return Object.freeze({ question, choice: r[0]![0], probability: r[0]![1], runnerUp: second?.[0] ?? null, runnerUpProbability: second?.[1] ?? null,
    margin: second === undefined ? null : r[0]![1] - second[1] });
}

/** Margin of a noul answer against its threshold (choice = fires|holds). */
export function thresholdMargin(question: string, value: number, threshold: number): DecisionMargin {
  const fires = value > threshold;
  return Object.freeze({ question, choice: fires ? "fires" : "holds", probability: value, runnerUp: fires ? "holds" : "fires", runnerUpProbability: threshold, margin: Math.abs(value - threshold) });
}

// ---------------------------------------------------------------- recognition

export type V6RecognitionVia = "jev_l1" | "jev_l2_menu" | "deterministic_fallback" | "global_default";

export interface V6Recognition {
  /** TaskTypeDecision shape for resolveTaskStart (type / via / l1 read there). */
  readonly decision: TaskTypeDecision;
  readonly via: V6RecognitionVia;
  readonly menu: readonly string[] | null;
  readonly jevCalls: readonly JevCallLog[];
  readonly margin: DecisionMargin | null;
  readonly jevStatus: "asked" | "off" | "refused" | "unavailable";
}

export interface V6RecognitionInput {
  readonly signals: TaskSignalsInput;
  /** Build-order client (or null: Jev off / no key). */
  readonly jev: JevClient | null;
  /** Egress-guarded state builder; throws (refusal) on real sessions until production rollout. */
  readonly state: () => PublicBenchmarkState;
  readonly params: V6Params["recognition"];
  readonly jevEnabled: boolean;
  readonly pinnedModel: string;
  readonly now: () => number;
}

async function askChoiceV6(jev: JevClient, state: PublicBenchmarkState, qs: JevQuestionSet, prefix: string, n: number, input: V6RecognitionInput): Promise<{ choice: Evidence<Choice>; log: JevCallLog | null }> {
  const r = await askWithDeadline(jev, state, qs, input.params.deadlineMs, input.now);
  if (r.kind === "egress_refused") return { choice: unknown("egress refused"), log: jevCallLog("recognition", input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: r.latencyMs }) };
  if (r.kind === "deadline") return { choice: unknown("deadline"), log: jevCallLog("recognition", input.pinnedModel, { ok: false, failure: "deadline", latencyMs: r.latencyMs }) };
  if (r.kind === "threw") return { choice: unknown(`client threw ${r.name}`), log: null };
  const log = jevCallLog("recognition", input.pinnedModel, r.result);
  if (!r.result.ok || log.outcome !== "ok") return { choice: unknown(`jev ${log.outcome}`), log };
  const avg = averageTaskChoice(r.result.answers as Readonly<Record<string, JevAnswer>>, prefix, n);
  return { choice: avg === null ? unknown("answers unusable") : known(avg, `jev:${input.pinnedModel}:${prefix}x${n}`), log };
}

/** Jev L1 → adaptive L2 menu (always, when the menu has ≥ 2 options); signals only when Jev cannot answer. */
export async function recognizeTaskTypeV6(input: V6RecognitionInput): Promise<V6Recognition> {
  const signals: TaskSignals = recognizeTaskSignals(input.signals);
  const calls: JevCallLog[] = [];
  const fallback = (why: string, status: V6Recognition["jevStatus"], l1: Evidence<Choice> = unknown(why)): V6Recognition => {
    const det = signals.type !== "ambiguous";
    const decision: TaskTypeDecision = Object.freeze({ type: det ? signals.type as TaskType : null, via: det ? "deterministic" as const : "global_default" as const,
      probability: det ? 1 : null, signals, l1: unknown(why), l2: unknown("not asked"), reason: `${why}; ${signals.evidence}` });
    void l1;
    return Object.freeze({ decision, via: det ? "deterministic_fallback" as const : "global_default" as const, menu: null, jevCalls: Object.freeze(calls), margin: null, jevStatus: status });
  };
  if (!input.jevEnabled) return fallback("jevTaskType off", "off");
  if (input.jev === null) return fallback("no Jev client", "unavailable");
  let state: PublicBenchmarkState;
  try {
    state = input.state();
  } catch (error) {
    calls.push(jevCallLog("recognition", input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: 0 }));
    return fallback(`egress refused: ${(error as Error).message}`, "refused");
  }
  const a = await askChoiceV6(input.jev, state, TASK_TYPE_L1_QUESTIONS, TASK_L1_PREFIX, TASK_L1_PERMUTATIONS, input);
  if (a.log !== null) calls.push(a.log);
  if (a.choice.state !== "known") return fallback(`L1 ${a.choice.state === "unknown" ? a.choice.reason : "n/a"}`, "unavailable");
  const l1 = a.choice.value;
  const menu = narrowMenu(l1, input.params.narrowCut, input.params.minOptions, input.params.maxOptions);
  let l2: Evidence<Choice> = unknown("menu has < 2 options");
  if (menu.length >= 2) {
    const b = await askChoiceV6(input.jev, state, taskMenuQuestions(menu), TASK_MENU_PREFIX, TASK_MENU_ROTATIONS, input);
    if (b.log !== null) calls.push(b.log);
    l2 = b.choice;
  }
  const final = l2.state === "known" ? l2.value : l1;
  const top = final.type;
  const p = final.probabilities[top] ?? 0;
  const type = isTaskType(top) ? top : null;
  const via: V6RecognitionVia = l2.state === "known" ? "jev_l2_menu" : "jev_l1";
  const decision: TaskTypeDecision = Object.freeze({ type, via: type === null ? "global_default" as const : l2.state === "known" ? "jev_l2" as const : "jev_l1" as const,
    probability: type === null ? null : p, signals, l1: a.choice, l2, reason: `${via} ${top} ${p.toFixed(3)}${menu.length >= 2 ? ` menu ${menu.join(",")}` : ""}` });
  return Object.freeze({ decision, via: type === null ? "global_default" as const : via, menu: Object.freeze(menu), jevCalls: Object.freeze(calls),
    margin: decisionMargin(l2.state === "known" ? "task_type_menu" : "task_type_l1", final.probabilities), jevStatus: "asked" });
}

// ---------------------------------------------------------------- new task vs follow-up (deterministic cue rule)

export const FOLLOW_UP_RULE_REVISION = "follow-up-cues-v1" as const;
const NEW_TASK_CUE = /^\s*(\/new\b|new task\b|next task\b|(a |one )?(different|separate|unrelated) (task|question|thing|topic)\b|(now |ok,? |okay,? )?(let'?s |please )?(switch|move) (gears|to (a |another )?(new|different) )|switching gears|another (task|question|thing)\b|forget (that|the previous|about)|start (over|fresh))/i;
const REFERS_BACK = /\b(it|its|that|this|these|those|again|also|same|above|previous|earlier|before|still|instead|too|now|then|continue|the (fix|change|changes|error|test|tests|file|files|code|function|bug|patch|output|result)|you (said|did|wrote|changed|made))\b/i;
const ABS_PATH = /(?:^|\s)(\/(?:[\w.-]+\/)+[\w.-]*)/g;

export interface FollowUpInput {
  readonly text: string;
  /** No task yet in this session (first user message, or router just turned on). */
  readonly firstTask: boolean;
  /** ms since the previous user message (null = unknown). */
  readonly idleMs: number | null;
  /** Working directory of the session (absolute paths outside it name another repo). */
  readonly cwd: string;
  readonly idleGapMs: number;
}

export interface FollowUpDecision {
  readonly kind: "new_task" | "follow_up";
  readonly cue: "first_task" | "explicit_new_task" | "other_repo_path" | "idle_gap_no_reference" | "default_follow_up"
    /** Jev Q1 / turnCues turn relation (turn-relation.ts; switch jevTurnRelation). */
    | "jev_q1_new_task" | "turn_cues_new_task" | "jev_q1_stay";
}

/** New task only on a first task, an explicit cue, an absolute path outside the cwd, or a long idle gap with no reference back. */
export function classifyFollowUp(i: FollowUpInput): FollowUpDecision {
  const out = (kind: FollowUpDecision["kind"], cue: FollowUpDecision["cue"]): FollowUpDecision => Object.freeze({ kind, cue });
  if (i.firstTask) return out("new_task", "first_task");
  if (NEW_TASK_CUE.test(i.text)) return out("new_task", "explicit_new_task");
  const cwd = i.cwd.replace(/\/+$/, "");
  const paths = [...i.text.matchAll(ABS_PATH)].map((m) => m[1]!).filter((p) => !p.startsWith("/tmp/") && !p.startsWith("/dev/"));
  if (paths.length > 0 && paths.every((p) => p !== cwd && !p.startsWith(`${cwd}/`))) return out("new_task", "other_repo_path");
  if (i.idleMs !== null && i.idleMs >= i.idleGapMs && !REFERS_BACK.test(i.text)) return out("new_task", "idle_gap_no_reference");
  return out("follow_up", "default_follow_up");
}

// ---------------------------------------------------------------- branch → settled steps (local, no egress)

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((b) => (b !== null && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("") : "";

/** Phi branch entries → settled steps (lenient: unknown entries skipped). Steps after `sinceIndex` (branch index) only. */
export function branchSteps(branch: readonly unknown[], sinceIndex = 0): SettledStep[] {
  const msgs: StepMessage[] = [];
  (Array.isArray(branch) ? branch : []).forEach((e, i) => {
    if (i < sinceIndex || e === null || typeof e !== "object" || (e as { type?: unknown }).type !== "message") return;
    const m = (e as { message?: Record<string, unknown> }).message;
    if (m === null || typeof m !== "object") return;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const calls = (m.content as Record<string, unknown>[]).filter((b) => b?.type === "toolCall" && typeof b.name === "string");
      msgs.push({ role: "assistant", content: textOf(m.content), toolCalls: calls.map((c) => ({ name: c.name as string, args: c.arguments ?? null })), callIds: calls.map((c) => (typeof c.id === "string" ? c.id : "")) });
    } else if (m.role === "toolResult" && typeof m.toolCallId === "string") {
      msgs.push({ role: "tool", content: textOf(m.content), toolCalls: [], callIds: [], toolCallId: m.toolCallId, isError: m.isError === true });
    }
  });
  return settledStepsFrom(msgs);
}

// ---------------------------------------------------------------- finish read-offs (literal)

export const FINISH_READOFF_REVISION = "finish-readoff-v1" as const;
/** Test runners whose run counts as a test (pytest/unittest/tox, node/vitest/jest, go test, cargo test, repo checks). Unanchored; kept for reference. */
export const GENERIC_TEST_COMMAND = /\b(pytest|runtests\.py|unittest|tox|vitest|jest|mocha|go test|cargo test|npm (run )?(test|check)|pnpm (run )?test|yarn test|bun test|deno test|node --test|make (test|check)|mvn test|gradle test|scripts\/check\.sh)\b/;
/** Leading tokens that wrap a command without changing what runs (env assignments, timers, runners, `python -m`). */
const WRAPPER_TOKENS = new Set(["sudo", "time", "env", "nice", "exec", "command", "npx", "bunx", "uvx", "xvfb-run"]);
const RUN_WRAPPERS = /^(uv|poetry|pdm|hatch|pipenv|rye|conda)$/;
/** Runner at the head of one segment (after wrappers). `python -m X` / `coverage run -m X` reduce to X. */
const HEAD_RUNNER = /^(pytest|py\.test|tox|nox|vitest|jest|mocha|ava|tap|phpunit|rspec|ctest|unittest|runtests\.py|\S*\/runtests\.py|nosetests|trial|(\S*\/)?check\.sh)$/;
const HEAD_RUNNER_2 = /^(go test|cargo (test|nextest)|npm (run )?(test|check)|pnpm (run )?(test|check)|yarn (run )?test|bun test|deno test|node --test|make (test|check|tests)|mvn (\S+ )?test|gradle test|gradlew test|dotnet test|swift test|ruby -Itest|bundle exec (rspec|rake test)|rake test|django-admin test|python\S* manage\.py test|bash (\S*\/)?check\.sh|sh (\S*\/)?check\.sh)$/;

/**
 * True when some shell segment (split on `&&`, `||`, `;`, `|`, newlines) starts with a test runner (M8: never `pip install
 * pytest`, `grep pytest`). Pre-merge fix 3: heads compare by basename (`/testbed/.venv/bin/python -m pytest`,
 * `.venv/bin/pytest`), interpreter flags before `-m` are skipped (`python -W error -m pytest`), `bash|sh -c '…'` and a
 * shell-function wrapper (`run(){ python -m pytest …; }`) are unwrapped, quotes are stripped from tokens.
 */
export function isTestRunCommand(command: string): boolean {
  const base = (x: string): string => x.slice(x.lastIndexOf("/") + 1);
  for (const raw of command.split(/&&|\|\||;|\||\n/)) {
    let t = raw.trim().replace(/^[A-Za-z_][\w-]*\s*\(\)\s*\{\s*/, "").replace(/^[({]\s*/, "").split(/\s+/)
      .map((x) => x.replace(/^["'(]+|["')]+$/g, "")).filter((x) => x !== "");
    for (;;) {
      if (t.length === 0) break;
      const h = base(t[0]!);
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]!) || WRAPPER_TOKENS.has(h)) { t = t.slice(1); continue; }
      if (h === "timeout") { t = t.slice(1); while (t[0]?.startsWith("-")) t = t.slice(1); t = t.slice(1); continue; }
      if (RUN_WRAPPERS.test(h) && t[1] === "run") { t = t.slice(2); while (t[0]?.startsWith("-")) t = t.slice(1); continue; }
      if (/^(bash|sh|zsh|dash)$/.test(h) && /^-[a-z]*c$/.test(t[1] ?? "")) { t = t.slice(2); continue; }
      if (/^(python|python3(\.\d+)?|py|pypy3?)$/.test(h)) {
        let i = 1;
        while (t[i] !== undefined && t[i]!.startsWith("-") && t[i] !== "-m") i += ["-W", "-X", "-c"].includes(t[i]!) ? 2 : 1;
        if (t[i] === "-m") { t = t.slice(i + 1); continue; }
        if (t[i] !== undefined && i === 1) { t = t.slice(1); continue; }
        break;
      }
      if (h === "coverage" && t[1] === "run") { t = t.slice(2); while (t[0]?.startsWith("-")) t = t.slice(1); continue; }
      break;
    }
    if (t.length === 0) continue;
    const head = [base(t[0]!), ...t.slice(1)];
    if (HEAD_RUNNER.test(head[0]!) || HEAD_RUNNER_2.test(head.slice(0, 2).join(" ")) || HEAD_RUNNER_2.test(head.slice(0, 3).join(" "))) return true;
  }
  return false;
}
/** Failure markers in test output; counts must be non-zero (`0 failed`, `errors=0`, `failures="0"` are passes). */
const TEST_FAIL = /\b[1-9]\d* (failed|errors?)\b|^FAILED\b|^FAIL\b|^--- FAIL\b|FAILED \(|\berrors?="?[1-9]\d*|\bfailures="?[1-9]\d*|# fail [1-9]|✖ [1-9]/m;
export function testOutputFailed(output: string): boolean {
  return TEST_FAIL.test(output);
}
/**
 * Pass / fail of one settled test-run call; null when it is not a test run or its result never arrived. General mode
 * (params.v6.testSignals): true only for a `pass` outcome, false for fail / error / timeout, null for no_tests / unknown.
 */
export function testCallPassed(c: SettledStep["calls"][number], mode: TestSignalsMode = "legacy"): boolean | null {
  if (mode === "general") {
    const t = testRunSignal(c);
    return t === null ? null : t.outcome === "pass" ? true : isFailingOutcome(t.outcome) ? false : null;
  }
  const cmd = commandOf(c);
  if (cmd === null || !isTestRunCommand(cmd) || c.isError === null || c.output === null) return null;
  return exitCodeOf(c) === 0 && c.isError !== true && !testOutputFailed(c.output);
}
/**
 * Deterministic: the step ran at least one test command and every test command in it passed (M1 rule-only reset). General
 * mode: every test run in the step has outcome `pass` (an unknown / no-tests run makes the step not passed).
 */
export function stepTestPassed(step: SettledStep, mode: TestSignalsMode = "legacy"): boolean {
  if (mode === "general") {
    const o = step.calls.map((c) => testRunSignal(c)?.outcome ?? null).filter((x): x is TestOutcome => x !== null);
    return o.length > 0 && o.every((x) => x === "pass");
  }
  const r = step.calls.map((c) => testCallPassed(c)).filter((x): x is boolean => x !== null);
  return r.length > 0 && r.every((x) => x);
}
/** General mode, task-state reading of one step: false when a test run failed / errored / timed out, true when every test run passed, else null. */
export function stepTestResult(step: SettledStep): boolean | null {
  const o = step.calls.map((c) => testRunSignal(c)?.outcome ?? null).filter((x): x is TestOutcome => x !== null);
  if (o.some(isFailingOutcome)) return false;
  return o.length > 0 && o.every((x) => x === "pass") ? true : null;
}
const CODE_FILE = /\.(py|pyi|ts|tsx|js|jsx|mjs|cjs|go|rs|java|kt|c|cc|cpp|h|hpp|rb|php|cs|swift|scala|sh)$/;

export interface FinishFacts {
  readonly revision: typeof FINISH_READOFF_REVISION;
  readonly editSteps: number;
  readonly codeTouched: boolean;
  readonly touchedFiles: readonly string[];
  readonly testRanAfterLastEdit: boolean;
  /** Exit code / markers of the last test command after the last edit; null when none ran (general mode: also when its outcome is unknown / no tests). */
  readonly lastTestPassed: boolean | null;
  readonly lastTestCommand: string | null;
  /** General mode only (params.v6.testSignals): the last test run's outcome after the last edit (test-signals.ts); absent in legacy facts. */
  readonly lastTestOutcome?: TestOutcome | null;
}

export function finishReadOff(steps: readonly SettledStep[], mode: TestSignalsMode = "legacy"): FinishFacts {
  let lastEdit = -1;
  const touched = new Set<string>();
  let codeTouched = false;
  let editSteps = 0;
  steps.forEach((s, i) => {
    const edits = s.calls.filter((c) => isEditCall(c) && c.isError !== true);
    if (edits.length === 0) return;
    editSteps += 1;
    lastEdit = i;
    for (const c of edits) {
      const p = pathOf(c);
      if (p !== null) touched.add(p);
      // a shell edit without a parseable path (sed -i on code, heredoc) counts as code when its command names a code file
      if ((p !== null && CODE_FILE.test(p)) || (p === null && /\.(py|ts|js|go|rs|java|rb)\b/.test(commandOf(c) ?? ""))) codeTouched = true;
    }
  });
  const touchedFiles = Object.freeze([...touched].sort().slice(0, 30));
  if (mode === "general") {
    let lastG: { command: string; outcome: TestOutcome } | null = null;
    for (const s of steps.slice(lastEdit + 1)) for (const c of s.calls) {
      const t = testRunSignal(c);
      if (t !== null) lastG = { command: commandOf(c)!, outcome: t.outcome };
    }
    const ran = lastEdit >= 0 && lastG !== null;
    const passed = !ran ? null : lastG!.outcome === "pass" ? true : isFailingOutcome(lastG!.outcome) ? false : null;
    return Object.freeze({ revision: FINISH_READOFF_REVISION, editSteps, codeTouched, touchedFiles, testRanAfterLastEdit: ran, lastTestPassed: passed,
      lastTestCommand: lastG?.command.slice(0, 200) ?? null, lastTestOutcome: ran ? lastG!.outcome : null });
  }
  let last: { command: string; passed: boolean } | null = null;
  for (const s of steps.slice(lastEdit + 1)) for (const c of s.calls) {
    const passed = testCallPassed(c);
    if (passed === null) continue;
    last = { command: commandOf(c)!, passed };
  }
  return Object.freeze({ revision: FINISH_READOFF_REVISION, editSteps, codeTouched, touchedFiles,
    testRanAfterLastEdit: lastEdit >= 0 && last !== null, lastTestPassed: lastEdit >= 0 && last !== null ? last.passed : null, lastTestCommand: last?.command.slice(0, 200) ?? null });
}

/** `test_outcome_unknown`: general mode only — a test ran after the last edit but showed no pass (unknown / no tests); unknown is never a pass. */
export type FinishReadOffReason = "no_test_after_edit" | "test_failed_after_edit" | "test_outcome_unknown";
/** One finish step + continuation when code was touched and no passing test ran after the last edit (unknown coverage of a pass → no step). */
export function finishReadOffFlag(f: FinishFacts): FinishReadOffReason | null {
  if (!f.codeTouched) return null;
  if (!f.testRanAfterLastEdit) return "no_test_after_edit";
  if (f.lastTestPassed === false) return "test_failed_after_edit";
  return f.lastTestPassed === null && f.lastTestOutcome !== undefined ? "test_outcome_unknown" : null;
}

export const FINISH_STEER_CUSTOM_TYPE = "phi-router.v6.finish-readoff.v1" as const;
export function buildFinishSteer(reason: FinishReadOffReason, f: FinishFacts, step: { from: ExactAction; to: ExactAction } | null): { readonly content: string; readonly digest: string } {
  const lines = [
    `[Router finish check ${FINISH_STEER_CUSTOM_TYPE}: literal read-off of the session, not a judgement of the code.]`,
    reason === "no_test_after_edit"
      ? `Code was edited (${f.touchedFiles.slice(0, 5).join(", ") || "files"}) but no test command ran after the last edit.`
      : reason === "test_outcome_unknown"
        ? `The last test command after the last edit did not show a passing result (${f.lastTestOutcome === "no_tests" ? "no tests ran" : "outcome not readable"}): ${f.lastTestCommand ?? "unknown"}.`
        : `The last test command after the last edit failed: ${f.lastTestCommand ?? "unknown"}.`,
    ...(step === null ? [] : [`The model changed from ${formatActionSpec(step.from)} to ${formatActionSpec(step.to)} for this check.`]),
    "Before finishing: run the relevant tests for the change, fix any failure, and finish only when they pass (or explain why tests cannot run).",
  ];
  const content = lines.join("\n");
  return Object.freeze({ content, digest: digestOf({ kind: FINISH_STEER_CUSTOM_TYPE, content }) });
}

// ---------------------------------------------------------------- effort-first ranks

/** Down neighbour: the same model's nearest lower effort in the pool, else the pool's unique next lower rank. */
export function v6RankLookup(pool: ActionPool, effortFirst: boolean): RankLookup {
  return {
    rank: (a) => poolRank(pool, a),
    oneBelow: (a) => {
      if (effortFirst) {
        const ci = EFFORT_LEVELS.indexOf(a.effort);
        const lower = pool.filter((e) => e.action.providerId === a.providerId && e.action.modelId === a.modelId && EFFORT_LEVELS.indexOf(e.action.effort) < ci)
          .sort((x, y) => EFFORT_LEVELS.indexOf(y.action.effort) - EFFORT_LEVELS.indexOf(x.action.effort));
        if (lower[0] !== undefined && poolRank(pool, a) !== null) return lower[0].action;
      }
      return poolNeighbor(pool, a, "down")?.action ?? null;
    },
  };
}

// ---------------------------------------------------------------- rule-only facts (Jev unavailable)

/** Neutral facts (no phase, no failure, no repeat): with sources forced to `rule` the policy reads only the deterministic rule. */
export function ruleOnlyFacts(): StepFacts {
  // M1: the deterministic test-pass reset rides on StepRuleInputs.testPassed (fact-policy.ts), not on a fake phase.
  return Object.freeze({
    phase: "explore", phaseProbability: 0, phaseProbabilities: Object.freeze({ explore: 0, diagnose: 0, plan: 0, edit: 0, test: 0, finish: 0 }),
    failureShown: 0, failureExpected: 0, failureKind: "none", failureKindProbability: 0, repeatNoProgress: 0, deescalation: null,
  }) as StepFacts;
}

// ---------------------------------------------------------------- user controls (/router)

export type RouterCommand =
  | { readonly kind: "status" }
  | { readonly kind: "pin"; readonly action: ExactAction }
  | { readonly kind: "unpin" }
  | { readonly kind: "off" }
  | { readonly kind: "on" }
  | { readonly kind: "cap"; readonly usd: number | null }
  /** EV gate value per solved task (V, $) for this session; null = back to the params / overrides. */
  | { readonly kind: "value"; readonly usd: number | null }
  /** Live A/B user feedback (`good` / `bad` / `outcome`); acted on only with params.v6.liveAB. */
  | Extract<FeedbackCommand, { kind: "feedback" }>
  | { readonly kind: "error"; readonly message: string };

export const ROUTER_COMMAND_USAGE = "/router [status] | pin <provider>/<model>@<effort> | unpin | off | on | cap <usd>|off | value <usd>|default";
/** Live A/B arms only (params.v6.liveAB). */
export const ROUTER_LIVEAB_USAGE = `/router ${LIVEAB_COMMAND_USAGE}`;

export function parseRouterCommand(args: string): RouterCommand {
  const [verb = "status", ...rest] = args.trim().split(/\s+/).filter((x) => x !== "");
  switch (verb) {
    case "status": return { kind: "status" };
    case "pin": case "use": {
      try {
        return rest.length === 1 ? { kind: "pin", action: parseActionSpec(rest[0]!) } : { kind: "error", message: `usage: ${ROUTER_COMMAND_USAGE}` };
      } catch (error) {
        return { kind: "error", message: `pin: ${(error as Error).message}` };
      }
    }
    case "unpin": return { kind: "unpin" };
    case "good": case "bad": case "outcome": {
      const f = parseFeedbackCommand(args);
      return f.kind === "feedback" ? f : { kind: "error", message: f.message };
    }
    case "off": return { kind: "off" };
    case "on": return { kind: "on" };
    case "cap": {
      if (rest[0] === "off" || rest[0] === "none") return { kind: "cap", usd: null };
      const v = Number(rest[0]);
      return Number.isFinite(v) && v > 0 ? { kind: "cap", usd: v } : { kind: "error", message: "cap needs a positive USD amount or off" };
    }
    case "value": {
      if (rest[0] === "default" || rest[0] === "off") return { kind: "value", usd: null };
      const v = Number(String(rest[0] ?? "").replace(/^\$/, ""));
      return Number.isFinite(v) && v >= 0 ? { kind: "value", usd: v } : { kind: "error", message: "value needs a non-negative USD amount per solved task, or default" };
    }
    default: return { kind: "error", message: `unknown subcommand ${verb}; ${ROUTER_COMMAND_USAGE}` };
  }
}

export interface ControlState {
  routerOn: boolean;
  /** Live A/B control arm (params.v6.liveAB): every router move is held for the whole session; absent = not in a control arm. */
  liveabControl?: boolean;
  pin: { readonly action: ExactAction | null; readonly source: "command" | "model_select" | "thinking_level_select" } | null;
  capUsd: number | null;
  /** `/router value` override of the EV gate's V ($/solved task); null = params / overrides. */
  valueUsd: number | null;
  capNotified: boolean;
  sessionUsd: number;
  /** Assistant calls whose cost was unknown (cost stays a lower bound). */
  unknownCostCalls: number;
  lastSwitch: { readonly from: string; readonly to: string; readonly reason: string; readonly at: string } | null;
}

export function initialControlState(capUsd: number | null): ControlState {
  return { routerOn: true, pin: null, capUsd, valueUsd: null, capNotified: false, sessionUsd: 0, unknownCostCalls: 0, lastSwitch: null };
}

export function capReached(s: ControlState): boolean {
  return s.capUsd !== null && s.sessionUsd >= s.capUsd;
}

/** Why the router must not apply a switch now (null = allowed). Cost cap blocks upward moves only. */
export function controlHold(s: ControlState, direction: "start" | "up" | "down" | "eligibility"): "router_off" | "liveab_control" | "user_pin" | "cost_cap" | null {
  if (!s.routerOn) return "router_off";
  if (s.liveabControl === true) return "liveab_control";
  if (s.pin !== null) return "user_pin";
  if (direction === "up" && capReached(s)) return "cost_cap";
  return null;
}

export function statusText(s: ControlState, current: string, armId: string, ev?: { readonly enabled: boolean; readonly declaredUsd: number | null; readonly provenance?: string }, liveAbLine?: string): string {
  const evLine = ev === undefined || !ev.enabled ? []
    : s.valueUsd !== null ? [`EV gate: V = $${s.valueUsd} per solved task (/router value)`]
      : ev.declaredUsd !== null && ev.provenance !== undefined ? [`EV gate: V = $${ev.declaredUsd} (default) per solved task — ${ev.provenance}; /router value <$> adjusts it for this session`]
      : ev.declaredUsd !== null ? [`EV gate: V = $${ev.declaredUsd} per solved task (arm default; /router value <$> overrides)`]
        : ["EV gate: V NOT SET — every up/down/return switch is HELD (ev_unknown) until `/router value <$>`"];
  return [
    `router v6 (${armId}): ${s.routerOn ? "on" : "OFF (plain Phi)"}${s.pin === null ? "" : `, pinned ${s.pin.action === null ? "to the user's selection" : formatActionSpec(s.pin.action)} (${s.pin.source})`}`,
    `current action: ${current}`,
    `last switch: ${s.lastSwitch === null ? "none" : `${s.lastSwitch.from} → ${s.lastSwitch.to} (${s.lastSwitch.reason})`}`,
    ...(ev === undefined && s.valueUsd !== null ? [`EV value per solved task: $${s.valueUsd} (/router value)`] : []),
    ...evLine,
    `session cost: $${s.sessionUsd.toFixed(4)}${s.unknownCostCalls > 0 ? ` (+${s.unknownCostCalls} calls of unknown cost)` : ""}; cap ${s.capUsd === null ? "none" : `$${s.capUsd}${capReached(s) ? " — REACHED: no up-switches" : ""}`}`,
    ...(liveAbLine === undefined ? [] : [liveAbLine]),
  ].join("\n");
}

// ---------------------------------------------------------------- long context (hard eligibility)

export interface LongContextInput {
  readonly current: ExactAction;
  readonly contextTokens: number | null;
  readonly contextWindow: number | null;
  readonly params: V6Params["longContext"];
  /**
   * Router v6 (review H2/L3): efforts the 1M model can apply = the pool's efforts for the same model id (any provider). The
   * current effort is kept when listed, else the highest listed effort below it (xhigh → high on an Anthropic model), else
   * the lowest listed. Absent → the current effort is copied (legacy).
   */
  readonly pool?: ActionPool;
}
export type LongContextDecision =
  | { readonly kind: "fits" | "unknown"; readonly reason: string }
  | { readonly kind: "switch"; readonly to: ExactAction; readonly reason: string }
  | { readonly kind: "no_eligible"; readonly reason: string };

export function longContextDecision(i: LongContextInput): LongContextDecision {
  if (i.contextTokens === null || i.contextWindow === null) return { kind: "unknown", reason: "context size or window unknown" };
  if (i.contextTokens + i.params.safetyMarginTokens <= i.contextWindow) return { kind: "fits", reason: `${i.contextTokens} + ${i.params.safetyMarginTokens} ≤ ${i.contextWindow}` };
  if (i.current.providerId === i.params.oneM.provider) return { kind: "no_eligible", reason: "already on the long-context provider" };
  if (i.params.oneM.status !== "verified") return { kind: "no_eligible", reason: `${i.params.oneM.provider} servability unknown; Phi compaction applies` };
  const model = i.params.oneM.models.includes(i.current.modelId) ? i.current.modelId : i.params.oneM.models[0];
  if (model === undefined) return { kind: "no_eligible", reason: "no long-context model declared" };
  let effort = i.current.effort;
  if (i.pool !== undefined) {
    const listed = [...new Set(i.pool.filter((e) => e.action.modelId === model).map((e) => e.action.effort))].sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b));
    if (listed.length === 0) return { kind: "no_eligible", reason: `no pool efforts declared for ${model}` };
    if (!listed.includes(effort)) effort = [...listed].reverse().find((e) => EFFORT_LEVELS.indexOf(e) < EFFORT_LEVELS.indexOf(i.current.effort)) ?? listed[0]!;
  }
  return { kind: "switch", to: Object.freeze({ providerId: i.params.oneM.provider, modelId: model, effort }),
    reason: `${i.contextTokens} + ${i.params.safetyMarginTokens} > ${i.contextWindow}${effort === i.current.effort ? "" : `; effort ${i.current.effort} → ${effort} (not applicable on ${model})`}` };
}

// ---------------------------------------------------------------- params section

const fail = (w: string, why: string): never => { throw new RouterV41ContractError(w, why); };
function obj(v: unknown, w: string, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(w, "must be an object");
  const o = v as Record<string, unknown>;
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(w, `missing ${k}`);
  for (const k of Object.keys(o)) if (!keys.includes(k) && !optional.includes(k)) fail(w, `unknown key ${JSON.stringify(k)}`);
  return o;
}
const num = (v: unknown, w: string, lo: number, hi: number): number => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : fail(w, `must be a number in [${lo}, ${hi}]`));
const int = (v: unknown, w: string, lo: number, hi: number): number => (Number.isInteger(v) ? num(v, w, lo, hi) : fail(w, "must be an integer"));
const str = (v: unknown, w: string): string => (typeof v === "string" && v !== "" ? v : fail(w, "must be a non-empty string"));

export function parseV6Params(raw: unknown, where = "params.v6"): V6Params {
  const o = obj(raw, where, ["schema", "switches", "realUse", "recognition", "followUp", "finish", "controls", "longContext", "thresholds"], ["ev", "wideTypes", "turnRelation", "requestFacts", "realizedTokens", "effortCollapse", "testSignals", "subagentShadow", "liveAB", "inheritedDefaultGuard"]);
  if (Object.hasOwn(o, "testSignals") && !(TEST_SIGNALS_MODES as readonly unknown[]).includes(o.testSignals)) fail(`${where}.testSignals`, `must be one of ${TEST_SIGNALS_MODES.join(", ")} (absent = the legacy detectors)`);
  if (Object.hasOwn(o, "wideTypes") && (typeof o.wideTypes !== "object" || o.wideTypes === null || Array.isArray(o.wideTypes))) fail(`${where}.wideTypes`, "must be an object (wide-types.ts parseWideTypesParams)");
  if (o.schema !== ROUTER_V6_SECTION_SCHEMA) fail(`${where}.schema`, `must be ${ROUTER_V6_SECTION_SCHEMA}`);
  const sw = obj(o.switches, `${where}.switches`, V6_SWITCHES, V6_OPTIONAL_SWITCHES);
  for (const k of [...V6_SWITCHES, ...V6_OPTIONAL_SWITCHES]) if (Object.hasOwn(sw, k) && typeof sw[k] !== "boolean") fail(`${where}.switches.${k}`, "must be a boolean");
  let ev: V6Params["ev"] = null;
  if (o.ev !== undefined) {
    try { ev = parseEvParams(o.ev, `${where}.ev`); } catch (error) { fail(`${where}.ev`, (error as Error).message); }
  }
  if (sw.evSwitching === true && ev === null) fail(`${where}.switches.evSwitching`, "requires the params.v6.ev section");
  let turnRelation: TurnRelationParams | undefined;
  if (o.turnRelation !== undefined) {
    try { turnRelation = parseTurnRelationParams(o.turnRelation, `${where}.turnRelation`); } catch (error) { fail(`${where}.turnRelation`, (error as Error).message); }
  }
  for (const k of ["jevTurnRelation", "jevUserCorrection"] as const) if (sw[k] === true && turnRelation === undefined) fail(`${where}.switches.${k}`, "requires the params.v6.turnRelation section");
  let requestFacts: RequestFactsParams | undefined;
  if (o.requestFacts !== undefined) {
    try { requestFacts = parseRequestFactsParams(o.requestFacts, `${where}.requestFacts`); } catch (error) { fail(`${where}.requestFacts`, (error as Error).message); }
  }
  for (const k of ["jevOutputLength", "jevEffortPref", "jevProgLanguage", "jevCurrentInfo", "jevUserAccepts"] as const) if (sw[k] === true && requestFacts === undefined) fail(`${where}.switches.${k}`, "requires the params.v6.requestFacts section");
  for (const k of ["jevEffortPref", "jevCurrentInfo", "safetyFloorLogOnly"] as const) if (sw[k] === true && !Object.hasOwn(o, "wideTypes")) fail(`${where}.switches.${k}`, "requires the params.v6.wideTypes section (tiers / traits)");
  if (sw.subagentRouting === true && !Object.hasOwn(o, "wideTypes")) fail(`${where}.switches.subagentRouting`, "requires the params.v6.wideTypes section (the tiered start pipeline)");
  if (sw.targetContextCheck === true && ev?.tokenRatio === undefined) fail(`${where}.switches.targetContextCheck`, "requires params.v6.ev.tokenRatio (target token units)");
  if (sw.codingGateHomeCreates === true && sw.codingGateNoLadderStop !== true) fail(`${where}.switches.codingGateHomeCreates`, "requires switches.codingGateNoLadderStop (the safety-hold gate it relaxes)");
  if (sw.v6FinishNudgeOff === true && sw.finishReadOff !== true) fail(`${where}.switches.v6FinishNudgeOff`, "requires switches.finishReadOff (the read-off it keeps logging)");
  let realizedTokens: V6RealizedTokensParams | undefined;
  if (o.realizedTokens !== undefined) {
    const rt = obj(o.realizedTokens, `${where}.realizedTokens`, ["revision", "path", "sha256"], ["scope"]);
    if (rt.scope !== undefined && !(V6_REALIZED_TOKENS_SCOPES as readonly unknown[]).includes(rt.scope)) fail(`${where}.realizedTokens.scope`, `must be one of ${V6_REALIZED_TOKENS_SCOPES.join(", ")} (absent = every task type)`);
    if (!(V6_REALIZED_TOKENS_REVISIONS as readonly unknown[]).includes(rt.revision)) fail(`${where}.realizedTokens.revision`, `must be one of ${V6_REALIZED_TOKENS_REVISIONS.join(", ")}`);
    if (typeof rt.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(rt.sha256)) fail(`${where}.realizedTokens.sha256`, "must be 64 hex chars");
    realizedTokens = Object.freeze({ revision: rt.revision as V6RealizedTokensParams["revision"], path: str(rt.path, `${where}.realizedTokens.path`), sha256: rt.sha256 as string,
      ...(rt.scope === undefined ? {} : { scope: rt.scope as NonNullable<V6RealizedTokensParams["scope"]> }) });
  }
  let liveAB: LiveAbParams | undefined;
  let inheritedDefaultGuard: InheritedDefaultGuardParams | undefined;
  try {
    if (o.liveAB !== undefined) liveAB = parseLiveAbParams(o.liveAB, `${where}.liveAB`);
    if (o.inheritedDefaultGuard !== undefined) inheritedDefaultGuard = parseInheritedDefaultGuardParams(o.inheritedDefaultGuard, `${where}.inheritedDefaultGuard`);
  } catch (error) { fail(where, (error as Error).message); }
  if ((liveAB !== undefined || inheritedDefaultGuard !== undefined) && sw.taskStart !== true) fail(`${where}.liveAB`, "liveAB / inheritedDefaultGuard require switches.taskStart (the start they fix or suggest)");
  // The control arm's hold, a user's pick before the first message and /router feedback all ride the user controls.
  if (liveAB !== undefined && sw.userControls !== true) fail(`${where}.liveAB`, "requires switches.userControls (control-arm holds, user picks, /router feedback)");
  // task_cold may change arm only on a cold cache: coldAfterMs must cover the arm's largest prompt-cache TTL (fail closed).
  if (liveAB?.unit === "task_cold") {
    const w = ev?.warmReturn;
    if (w === undefined) fail(`${where}.liveAB.unit`, "task_cold needs params.v6.ev.warmReturn (cache TTL unknown)");
    const ttl = Math.max(w!.windowMs, ...Object.values(w!.cacheTtl?.familyTtlMs ?? {}));
    if ((liveAB.coldAfterMs ?? 0) < ttl) fail(`${where}.liveAB.coldAfterMs`, `must be ≥ the arm's largest cache TTL ${ttl} ms (params.v6.ev.warmReturn${w!.cacheTtl === undefined ? ".windowMs" : ".cacheTtl.familyTtlMs"})`);
  }
  let effortCollapse: EffortCollapseParams | undefined;
  if (o.effortCollapse !== undefined) {
    try { effortCollapse = parseEffortCollapseParams(o.effortCollapse, `${where}.effortCollapse`); } catch (error) { fail(`${where}.effortCollapse`, (error as Error).message); }
  }
  let subagentShadow: SubagentShadowParams | undefined;
  if (o.subagentShadow !== undefined) {
    try { subagentShadow = parseSubagentShadowParams(o.subagentShadow, `${where}.subagentShadow`); } catch (error) { fail(`${where}.subagentShadow`, (error as Error).message); }
    if (sw.subagentRouting !== true) fail(`${where}.subagentShadow`, "requires switches.subagentRouting (the sub-agent start pipeline and child accounting it reuses)");
  }
  const r = obj(o.recognition, `${where}.recognition`, ["presentation", "narrowCut", "minOptions", "maxOptions", "menuTemplateDigest", "deadlineMs"]);
  if (r.presentation !== "build-order") fail(`${where}.recognition.presentation`, "must be build-order (rotations are byte-identical under sorted keys)");
  const minOptions = int(r.minOptions, `${where}.recognition.minOptions`, 2, 12);
  const maxOptions = int(r.maxOptions, `${where}.recognition.maxOptions`, minOptions, 12);
  if (!isDigest(r.menuTemplateDigest) || r.menuTemplateDigest !== TASK_MENU_TEMPLATE_DIGEST) fail(`${where}.recognition.menuTemplateDigest`, `!= installed ${TASK_MENU_TEMPLATE_DIGEST}`);
  const f = obj(o.followUp, `${where}.followUp`, ["revision", "idleGapMs"]);
  if (f.revision !== FOLLOW_UP_RULE_REVISION) fail(`${where}.followUp.revision`, `must be ${FOLLOW_UP_RULE_REVISION}`);
  const fin = obj(o.finish, `${where}.finish`, ["revision", "maxContinuations"]);
  if (fin.revision !== FINISH_READOFF_REVISION) fail(`${where}.finish.revision`, `must be ${FINISH_READOFF_REVISION}`);
  const c = obj(o.controls, `${where}.controls`, ["costCapUsd", "capAction"]);
  if (!(V6_CAP_ACTIONS as readonly unknown[]).includes(c.capAction)) fail(`${where}.controls.capAction`, `must be one of ${V6_CAP_ACTIONS.join(",")}`);
  const lc = obj(o.longContext, `${where}.longContext`, ["safetyMarginTokens", "oneM"]);
  const om = obj(lc.oneM, `${where}.longContext.oneM`, ["provider", "models", "status", "evidenceRef"]);
  if (!Array.isArray(om.models) || om.models.some((m) => typeof m !== "string" || m === "")) fail(`${where}.longContext.oneM.models`, "must be model ids");
  if (om.status !== "verified" && om.status !== "unknown") fail(`${where}.longContext.oneM.status`, "must be verified|unknown");
  if (!Array.isArray(o.thresholds)) fail(`${where}.thresholds`, "must be an array");
  const thresholds = (o.thresholds as unknown[]).map((t, i): V6ThresholdProvenance => {
    const w = `${where}.thresholds[${i}]`;
    const x = obj(t, w, ["id", "value", "status", "devFireRate", "ref"]);
    if (!(V6_THRESHOLD_STATUSES as readonly unknown[]).includes(x.status)) fail(`${w}.status`, `must be one of ${V6_THRESHOLD_STATUSES.join(",")}`);
    if (x.devFireRate !== null) str(x.devFireRate, `${w}.devFireRate`);
    return Object.freeze({ id: str(x.id, `${w}.id`), value: str(x.value, `${w}.value`), status: x.status as V6ThresholdProvenance["status"], devFireRate: x.devFireRate as string | null, ref: str(x.ref, `${w}.ref`) });
  });
  return Object.freeze({
    schema: ROUTER_V6_SECTION_SCHEMA,
    switches: Object.freeze(Object.fromEntries([...V6_SWITCHES, ...V6_OPTIONAL_SWITCHES].filter((k) => Object.hasOwn(sw, k)).map((k) => [k, sw[k] as boolean]))) as V6Params["switches"],
    realUse: o.realUse,
    recognition: Object.freeze({ presentation: "build-order" as const, narrowCut: num(r.narrowCut, `${where}.recognition.narrowCut`, 0, 1), minOptions, maxOptions,
      menuTemplateDigest: r.menuTemplateDigest as Digest, deadlineMs: int(r.deadlineMs, `${where}.recognition.deadlineMs`, 1, 60_000) }),
    followUp: Object.freeze({ revision: FOLLOW_UP_RULE_REVISION, idleGapMs: int(f.idleGapMs, `${where}.followUp.idleGapMs`, 0, 7 * 24 * 3600_000) }),
    finish: Object.freeze({ revision: FINISH_READOFF_REVISION, maxContinuations: int(fin.maxContinuations, `${where}.finish.maxContinuations`, 0, 3) }),
    controls: Object.freeze({ costCapUsd: c.costCapUsd === null ? null : num(c.costCapUsd, `${where}.controls.costCapUsd`, 0.000001, 1e6), capAction: c.capAction as "stop_up" }),
    longContext: Object.freeze({ safetyMarginTokens: int(lc.safetyMarginTokens, `${where}.longContext.safetyMarginTokens`, 0, 1e7),
      oneM: Object.freeze({ provider: str(om.provider, `${where}.longContext.oneM.provider`), models: Object.freeze([...(om.models as string[])]), status: om.status as "verified" | "unknown", evidenceRef: str(om.evidenceRef, `${where}.longContext.oneM.evidenceRef`) }) }),
    thresholds: Object.freeze(thresholds),
    ev,
    ...(Object.hasOwn(o, "wideTypes") ? { wideTypes: o.wideTypes } : {}),
    ...(turnRelation === undefined ? {} : { turnRelation }),
    ...(requestFacts === undefined ? {} : { requestFacts }),
    ...(realizedTokens === undefined ? {} : { realizedTokens }),
    ...(effortCollapse === undefined ? {} : { effortCollapse }),
    ...(Object.hasOwn(o, "testSignals") ? { testSignals: o.testSignals as "general" } : {}),
    ...(subagentShadow === undefined ? {} : { subagentShadow }),
    ...(liveAB === undefined ? {} : { liveAB }),
    ...(inheritedDefaultGuard === undefined ? {} : { inheritedDefaultGuard }),
  });
}

/** JSON form (round-trips through parseV6Params). */
export function v6Json(p: V6Params): Record<string, unknown> {
  return {
    schema: p.schema, switches: { ...p.switches }, realUse: p.realUse, recognition: { ...p.recognition }, followUp: { ...p.followUp }, finish: { ...p.finish },
    controls: { ...p.controls }, longContext: { safetyMarginTokens: p.longContext.safetyMarginTokens, oneM: { ...p.longContext.oneM, models: [...p.longContext.oneM.models] } },
    thresholds: p.thresholds.map((t) => ({ ...t })),
    ...(p.ev === null ? {} : { ev: evParamsJson(p.ev) }),
    ...(p.wideTypes === undefined ? {} : { wideTypes: p.wideTypes }),
    ...(p.turnRelation === undefined ? {} : { turnRelation: turnRelationParamsJson(p.turnRelation) }),
    ...(p.requestFacts === undefined ? {} : { requestFacts: requestFactsParamsJson(p.requestFacts) }),
    ...(p.realizedTokens === undefined ? {} : { realizedTokens: { ...p.realizedTokens } }),
    ...(p.effortCollapse === undefined ? {} : { effortCollapse: effortCollapseJson(p.effortCollapse) }),
    ...(p.testSignals === undefined ? {} : { testSignals: p.testSignals }),
    ...(p.subagentShadow === undefined ? {} : { subagentShadow: subagentShadowParamsJson(p.subagentShadow) }),
    ...(p.liveAB === undefined ? {} : { liveAB: { ...p.liveAB } }),
    ...(p.inheritedDefaultGuard === undefined ? {} : { inheritedDefaultGuard: { ...p.inheritedDefaultGuard, expensiveModels: [...p.inheritedDefaultGuard.expensiveModels] } }),
  };
}

/** The test-signal mode of a v6 section (absent = legacy). */
export const testSignalsModeOf = (p: Pick<V6Params, "testSignals"> | null | undefined): TestSignalsMode => (p?.testSignals === "general" ? "general" : "legacy");
