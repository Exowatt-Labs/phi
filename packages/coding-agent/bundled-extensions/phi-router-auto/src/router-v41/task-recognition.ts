/**
 * Real-use task-type recognition (router-v5 `type-recognition`, taxonomy src/router-v41/task-taxonomy.ts).
 *
 * Order: (1) deterministic signals on the first user turn, repo state and requested tools — decisive → done, no Jev;
 * (2) otherwise a Jev Choice question over the taxonomy (L1, three rotated option orders, averaged); (3) L1 top mass
 * below minTopProbability → one L2 re-ask between the L1 top two (two orders); (4) nothing usable → global default.
 * On real Phi sessions the Jev state is the redacted first user message (tagRealSessionFirstTurn; SPEC §5 2026-10-10).
 * The rules below were written from the taxonomy definitions
 * before the labelled check set was built (docs/research/2026-10-09-real-use-task-taxonomy.md); they are frozen per
 * revision so their measured accuracy stays held-out.
 *
 * Call site: none yet (the extension wiring is a later slice). Proposal only: not evidence of routing quality.
 */

import { known, unknown, type Evidence } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { questionSetDigest, type JevAnswer, type JevClient, type JevQuestionSet, type PublicBenchmarkState } from "../layers/jev/client.ts";
import { jevCallLog } from "./decision-log.ts";
import { askWithDeadline } from "./gate-jev.ts";
import { TASK_TAXONOMY_ID, TASK_TYPES, TASK_TYPE_DEFINITIONS, TASK_TYPE_OTHER, isTaskType, type TaskType } from "./task-taxonomy.ts";
import type { JevCallLog } from "./types.ts";

export const TASK_SIGNALS_REVISION = "task-signals-v2" as const;

// ---------------------------------------------------------------- deterministic signals

export interface TaskSignalsInput {
  /** First user message of the request (verbatim). */
  readonly firstUserTurn: string;
  /** Repository state observed locally before the request (never sent anywhere). */
  readonly repo?: { readonly lastCommandFailed?: boolean };
  /** Tools the session exposes / the user asked for. `readOnly`: only read/search tools are active. */
  readonly toolRequests?: { readonly readOnly?: boolean };
}

export type TaskSignals =
  | { readonly type: TaskType; readonly via: "deterministic"; readonly score: number; readonly margin: number; readonly evidence: string }
  | { readonly type: "ambiguous"; readonly evidence: string; readonly scores: Readonly<Partial<Record<TaskType, number>>> };

/** `intent` rules read what the user asks for; `topic` rules only name a subject (weight 1, never decisive alone). */
interface Rule { readonly re: RegExp; readonly w: number; readonly id: string; readonly kind: "intent" | "topic" }
const r = (id: string, w: number, re: RegExp): Rule => ({ id, w, re, kind: "intent" });
const topic = (id: string, re: RegExp): Rule => ({ id, w: 1, re, kind: "topic" });

/**
 * task-signals-v2 (v1 lesson, docs/EXPERIMENTS.md TASK-TYPES-RECOG-V1: topic nouns such as docker/SQL/README/explain
 * fired on bug reports and how-to questions, decisive precision 0.67 held-out / 0.46 dev). v2: intent verbs decide,
 * topic nouns only support; a failure report dominates topic; "explain" needs pasted code to be review_explain.
 * Revised on the pass-A-labelled dev pool only (candidates not in the held-out evalset-v1).
 */
const RULES: Readonly<Record<TaskType, readonly Rule[]>> = Object.freeze({
  bug_fix: [
    r("traceback", 3, /Traceback \(most recent call last\)|^\s+at [\w.$<>]+ ?\(.*:\d+(:\d+)?\)|Exception in thread|\bpanic: |Segmentation fault|error TS\d{3,5}|Uncaught \w*Error/m),
    r("error-report", 3, /\b(i'?m getting|i get|i am getting|getting (an?|this|the)|it (throws|raises|gives|shows)|keeps? (throwing|crashing|failing)|fails with|failed with)\b[^.\n]{0,60}\b(error|exception|warning|crash|failure|segfault)\b|\b(error|exception) (when|while|after|on line)\b/i),
    r("fix-request", 2, /\b(fix|debug|troubleshoot|find the bug|find the error|solve (this|the) (error|issue|problem))\b(?![^.?!\n]*\b(typo|spelling)\b)/i),
    r("broken", 2, /\b(doesn'?t|does not|isn'?t|is not|won'?t|not) (work|working|compil\w*|run\w*|load\w*|start\w*|render\w*|clos\w*|show\w*|updat\w*)\b|\b(crash\w*|broken|bug|regression|hangs?|freez\w*|memory leak|wrongfully|incorrectly)\b/i),
    r("why-failing", 3, /\bwhy (is|does|do|are|did) (my|the|this|our|it)\b[^?\n]{0,60}\b(fail\w*|error\w*|crash\w*|not|wrong|slow|empty|null|undefined)\b|\breturns? (an? )?(http )?(5\d\d|404)\b/i),
    topic("error-name", /\b[A-Z]\w*(Error|Exception)\b|\berror\b/),
  ],
  feature: [
    r("build-new", 2, /^\s*(please\s+)?(add|implement|create|build|develop|make|generate|write|code)\b[^.?!\n]{0,80}\b(feature|endpoint|api|component|page|screen|form|button|cli|command|flag|option|function|class|module|app|application|website|game|bot|extension|plugin|integration|service|program|support for|handler|route|middleware|ui)\b/i),
    r("support", 2, /\b(add|implement) (support|a new|an option|the ability)\b|^\s*(allow|support|enable) [\w-]+/i),
    r("spec", 2, /^\s*#?\s*instructions\b|\byour task is to (implement|write|create|build)\b/i),
    topic("add-to", /^\s*(please\s+)?(add|implement|create|build)\b[^.?!\n]{0,80}\b(to|in|for|on) (the|my|our|this|a)\b/i),
    topic("so-that", /\b(should be able to|allow (users?|me) to|so that|feature request|user story)\b/i),
  ],
  refactor: [
    r("refactor", 3, /\b(refactor\w*|restructur\w*|re-?organi[sz]\w*|de-?duplicat\w*|clean ?up the code|code cleanup|modulari[sz]\w*)\b|\brewrite (this|the|my) (code|function|class|script)\b[^.\n]{0,40}\b(more|to be|cleaner|efficient|faster|readable|without)\b/i),
    r("migrate", 2, /\b(migrat\w+|porting) (\w+ ){0,4}(to|from)\b|\bconvert (\w+ ){0,6}(to|into) (typescript|async|await|hooks|classes|functions|python ?3|es6|esm|kotlin|swift|rust|go)\b/i),
    r("extract", 2, /\b(extract|split) (\w+ ){0,4}(into|to) (separate |smaller )?(functions?|methods?|modules?|files?|classes|components?)\b|\bremove (the )?duplicat\w*/i),
    topic("improve-existing", /\b(simplify|optimi[sz]e|speed up|more readable|readability|maintainab\w+|idiomatic|type hints|typing)\b/i),
  ],
  test: [
    r("write-tests", 3, /\b(write|add|create|generate|implement|need|extend)\b[^.?!\n]{0,40}\b(unit |integration |e2e |end-to-end |regression )?(tests|test cases?|test suite|specs?|a test)\b(?! (fail|pass))/i),
    topic("test-tools", /\b(pytest|jest|mocha|vitest|unittest|junit|rspec|testing library|cypress|playwright|test coverage|code coverage|mock(s|ing)?|fixtures?|flaky)\b/i),
  ],
  review_explain: [
    r("explain-code", 3, /\b(explain|walk me through|break down|what does (this|the|that) (\w+ ){0,3}(do|mean)|how does (this|the|that) (code|function|script|program|class|snippet) work|help me understand|line by line)\b/i),
    r("review", 3, /\b(code review|review (my|this|the|our) (\w+ ){0,2}(code|pr|pull request|diff|changes?|implementation|function|script|class)|audit (my|this|the)|look for (bugs|issues|vulnerabilities)|any (bugs|issues|problems) (in|with) (this|my)|is this (code )?(good|correct|ok|secure))\b/i),
    r("locate", 2, /\bwhere (is|are) [^?\n]{0,60}(defined|implemented|handled|configured|called)\b|\b(find|locate) (where|the code that)\b/i),
  ],
  qa_howto: [
    r("question-lead", 2, /^\s*(how (do|can|to|would|should) (i|you|we|one)|what (is|are|'s) (the )?(difference|best way|purpose|meaning)|what (is|are)\b|why (do|does|is|are|can'?t)|is (it|there) (possible|a way)|can (i|you) (use|do)|when should)\b/i),
    r("explain-concept", 2, /^\s*(please\s+|can you\s+)?(explain|describe|tell me about|what is)\b/i),
    topic("concept", /\b(difference between|vs\.?|versus|in (python|javascript|java|c\+\+|c#|rust|go|typescript|php|ruby|kotlin|swift)\b|best practice|example of)\b/i),
  ],
  ops_shell: [
    r("vcs", 3, /\b(rebase|cherry-pick)\b|\bgit (rebase|merge|commit|push|pull|clone|stash|reset|revert|checkout|branch|log|bisect|submodule)\b|\b(merge conflict|force push)\b/i),
    r("env", 2, /\b(pip|npm|yarn|pnpm|brew|apt(-get)?|conda|cargo|gem|poetry|uv) (install|add|update|upgrade)\b|\bset ?up (the |my |a |an )?(\w+ ){0,2}(environment|server|machine|ci|pipeline|cluster|workflow)\b|\b(write|create) (a |an )?(dockerfile|docker-compose|github actions? workflow|ci (pipeline|workflow)|helm chart|terraform|bash script|shell script|cron ?job|systemd unit)\b/i),
    topic("infra", /\b(docker(file)?|docker-compose|kubernetes|kubectl|k8s|helm|terraform|ansible|nginx|systemd|cron|github actions|gitlab ci|ci\/cd|jenkins|deploy\w*|install\w*)\b/i),
    topic("shell", /\b(bash|zsh|powershell|shell|command line|terminal|one-?liner|chmod)\b/i),
  ],
  data_script: [
    r("query", 3, /\b(write|give me|create|generate)\b[^.\n]{0,30}\b(sql|query|queries)\b|\b(plot|visuali[sz]e|chart|graph) (the|this|my|a|monthly|daily)\b|\b(scrape|scraping)\b[^.\n]{0,40}\b(website|page|site|table|data)\b|\b(load|read|parse|clean|merge|aggregate|analy[sz]e)\b[^.\n]{0,30}\b(csv|excel|xlsx|spreadsheet|dataframe|dataset)\b/i),
    topic("dataframe", /\b(pandas|dataframe|numpy|matplotlib|seaborn|plotly|ggplot|jupyter|notebook|scikit-learn|sklearn|polars|dplyr|sql)\b/i),
    topic("data-files", /\b(csv|xlsx?|excel|spreadsheet|json file|parquet|dataset)\b/i),
  ],
  docs_writing: [
    r("docs", 3, /\b(write|add|update|create|generate|improve|draft|document)\b[^.\n]{0,40}\b(readme|docstrings?|documentation|docs\b|code comments|comments to|changelog|release notes|commit message|pr description|jsdoc|javadoc|api docs)\b/i),
    r("prose", 2, /\b(write|draft|compose) (an? |the )?(email|article|blog post|tutorial|guide|technical report|user manual)\b/i),
    topic("docs-noun", /\b(readme|docstrings?|documentation)\b/i),
  ],
  plan_research: [
    r("design", 3, /\b(how should i (structure|design|architect|organi[sz]e|approach)|pros and cons|trade-?offs?|which (library|framework|database|language|tool|approach|stack) (should|is better|to use|would you)|should i use \w+ or \w+|design (a|an|the) (system|architecture) for)\b/i),
    r("plan", 2, /\b(roadmap|step-by-step plan|plan (for|out|how)|feasibility|estimate (the )?(effort|time)|proof of concept)\b/i),
    topic("arch", /\b(architect\w*|system design|compare|comparison|tech(nology)? stack)\b/i),
  ],
  trivial_edit: [
    r("typo", 3, /\b(typo|misspell\w*|spelling mistake)\b/i),
    r("bump", 3, /\b(bump|upgrade|update) [\w@./-]+ (to|from) v?\d+(\.\d+)*\b|\bbump (the )?version\b/i),
    r("small-change", 3, /^\s*(please\s+)?(change|rename|replace|set|update|remove|delete|reformat|format|swap|move) (the |this |that |a |an )?[\w"'`.$#-]+( \w+){0,6} (to|with|from|into) [\w"'`.$#-]+[.!]?\s*$/i),
  ],
});

/** Pasted code: a fence or ≥ 3 lines that look like code. */
function hasCode(text: string): boolean {
  if (/```/.test(text)) return true;
  return text.split("\n").filter((l) => /[;{}]\s*$|^\s*(def|class|import|from|function|const|let|var|public|private|#include|SELECT|for|if|return)\b/.test(l)).length >= 3;
}

/** Repo / tool hints, applied as extra weight. */
const HINTS = { readOnlyReview: 3, lastCommandFailedBug: 2 } as const;
export const TASK_SIGNAL_DECISION = Object.freeze({ minScore: 3, minMargin: 2 });
/** Types whose points are topic-like; a failure report (bug_fix ≥ 3) keeps only their intent points. */
const TOPIC_TYPES: ReadonlySet<TaskType> = new Set(["ops_shell", "data_script", "docs_writing", "plan_research", "review_explain", "qa_howto", "feature"]);

/** Pure, local, no network. Decisive only when the top type's score ≥ minScore and beats the runner-up by minMargin. */
export function recognizeTaskSignals(input: TaskSignalsInput): TaskSignals {
  const text = typeof input.firstUserTurn === "string" ? input.firstUserTurn : "";
  const code = hasCode(text);
  const intent: Partial<Record<TaskType, number>> = {};
  const topical: Partial<Record<TaskType, number>> = {};
  const hits: string[] = [];
  const add = (t: TaskType, w: number, id: string, kind: "intent" | "topic") => {
    const m = kind === "intent" ? intent : topical;
    m[t] = (m[t] ?? 0) + w;
    hits.push(`${t}:${id}`);
  };
  for (const type of TASK_TYPES) for (const rule of RULES[type]) if (rule.re.test(text)) add(type, rule.w, rule.id, rule.kind);
  // "explain …" with pasted code reviews that code; without code it is a concept question.
  if (hits.includes("review_explain:explain-code") && !code) {
    intent.review_explain = (intent.review_explain ?? 0) - 3;
    hits.push("review_explain:explain-without-code-dropped");
  }
  if (hits.includes("qa_howto:explain-concept") && code) {
    intent.qa_howto = (intent.qa_howto ?? 0) - 2;
    hits.push("qa_howto:explain-concept-dropped-code");
  }
  if (input.toolRequests?.readOnly === true) add("review_explain", HINTS.readOnlyReview, "read-only-tools", "intent");
  if (input.repo?.lastCommandFailed === true) add("bug_fix", HINTS.lastCommandFailedBug, "last-command-failed", "intent");
  // Trivial edits are short by definition; long turns lose the trivial reading.
  if (intent.trivial_edit !== undefined && text.length > 240) {
    delete intent.trivial_edit;
    hits.push("trivial_edit:dropped-long");
  }
  const failure = (intent.bug_fix ?? 0) >= 3;
  const scores: Partial<Record<TaskType, number>> = {};
  for (const t of TASK_TYPES) {
    const v = (intent[t] ?? 0) + (failure && TOPIC_TYPES.has(t) ? 0 : (topical[t] ?? 0));
    if (v > 0) scores[t] = v;
  }
  if (failure) hits.push("failure-report-dominates-topic");
  // Question form marks intent, not topic: when a work type also fired strongly (≥ 3), "how do I …" is a request for
  // that work in the user's repository, so the question lead counts 1.
  if (scores.qa_howto !== undefined && (Object.entries(scores) as [TaskType, number][]).some(([t, v]) => t !== "qa_howto" && v >= 3)) {
    scores.qa_howto = 1;
    hits.push("qa_howto:demoted-by-work-type");
  }
  const ranked = (Object.entries(scores) as [TaskType, number][]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const evidence = `${TASK_SIGNALS_REVISION}: ${hits.length === 0 ? "no signal" : hits.join(",")}`;
  const top = ranked[0];
  const second = ranked[1]?.[1] ?? 0;
  if (top === undefined || top[1] < TASK_SIGNAL_DECISION.minScore || top[1] - second < TASK_SIGNAL_DECISION.minMargin) {
    return Object.freeze({ type: "ambiguous", evidence, scores: Object.freeze(scores) });
  }
  return Object.freeze({ type: top[0], via: "deterministic", score: top[1], margin: top[1] - second, evidence });
}

// ---------------------------------------------------------------- Jev questions (pinned)

export const TASK_L1_PREFIX = "task_p" as const;
export const TASK_L1_PERMUTATIONS = 3;
export const TASK_L2_PREFIX = "pair_p" as const;
export const TASK_L2_PERMUTATIONS = 2;

const optionText = (t: TaskType | typeof TASK_TYPE_OTHER): string => {
  const d = TASK_TYPE_DEFINITIONS[t];
  return `what: ${d.what}; not_for: ${d.not_for}; examples: ${d.examples}`;
};
const L1_OPTIONS: readonly (TaskType | typeof TASK_TYPE_OTHER)[] = Object.freeze([...TASK_TYPES, TASK_TYPE_OTHER]);

function buildL1(): JevQuestionSet {
  const out: Record<string, JevQuestionSet[string]> = {};
  const n = L1_OPTIONS.length;
  for (let p = 0; p < TASK_L1_PERMUTATIONS; p++) {
    // Rotations spread over the list so each option sits early, middle and late once.
    const k = Math.round((p * n) / TASK_L1_PERMUTATIONS) % n;
    const order = [...L1_OPTIONS.slice(k), ...L1_OPTIONS.slice(0, k)];
    out[`${TASK_L1_PREFIX}${p}`] = Object.freeze({
      type: "choice" as const,
      instructions: "`state.firstUserTurn` is the first message a developer sent to a coding agent working in their repository. Which task type is its primary intent, i.e. what the agent must mainly do? Choose `other` when it is not a software-development request.",
      criteria: Object.freeze(Object.fromEntries(order.map((t) => [t, optionText(t)]))),
    });
  }
  return Object.freeze(out);
}

/** L1 question set (pinned: TASK_TYPE_L1_DIGEST; also written to eval/jev/task-types/questions-v1.json). */
export const TASK_TYPE_L1_QUESTIONS: JevQuestionSet = buildL1();
export const TASK_TYPE_L1_DIGEST = questionSetDigest(TASK_TYPE_L1_QUESTIONS);

/** L2: the L1 top two only, sharper instruction, two orders. Deterministic per unordered pair. */
export function l2PairQuestions(a: TaskType, b: TaskType): JevQuestionSet {
  if (!isTaskType(a) || !isTaskType(b) || a === b) throw new TypeError(`task L2: invalid pair ${a},${b}`);
  const [x, y] = [a, b].sort();
  const out: Record<string, JevQuestionSet[string]> = {};
  for (let p = 0; p < TASK_L2_PERMUTATIONS; p++) {
    const order = p === 0 ? [x!, y!] : [y!, x!];
    out[`${TASK_L2_PREFIX}${p}`] = Object.freeze({
      type: "choice" as const,
      instructions: "`state.firstUserTurn` is the first message a developer sent to a coding agent. Two task types remain plausible. Pick the one describing the main work the agent must do to satisfy the request (not side mentions). Read both not_for clauses before choosing.",
      criteria: Object.freeze(Object.fromEntries(order.map((t) => [t, optionText(t)]))),
    });
  }
  return Object.freeze(out);
}

/** Digest of every L2 pair question set (the L2 template pin). */
export const TASK_TYPE_L2_DIGEST = digestOf(Object.fromEntries(
  TASK_TYPES.flatMap((a, i) => TASK_TYPES.slice(i + 1).map((b) => [`${[a, b].sort().join("|")}`, questionSetDigest(l2PairQuestions(a, b))])),
));

export function taskQuestionFile(): Record<string, unknown> {
  return { schema: "phi-router.jev.task-type-questions.v1", taxonomyId: TASK_TAXONOMY_ID, l1: TASK_TYPE_L1_QUESTIONS, l1Digest: TASK_TYPE_L1_DIGEST, l2Digest: TASK_TYPE_L2_DIGEST };
}

type Choice = { readonly type: string; readonly probabilities: Readonly<Record<string, number>> };

/** Average permuted Choice answers; any missing or non-choice answer → null (fail closed). */
export function averageTaskChoice(answers: Readonly<Record<string, JevAnswer>>, prefix: string, n: number): Choice | null {
  const sums: Record<string, number> = {};
  for (let p = 0; p < n; p++) {
    const a = answers[`${prefix}${p}`];
    if (a === undefined || a.type !== "choice") return null;
    for (const [t, v] of Object.entries(a.probabilities)) sums[t] = (sums[t] ?? 0) + v / n;
  }
  const ranked = Object.entries(sums).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  if (ranked.length === 0) return null;
  return Object.freeze({ type: ranked[0]![0], probabilities: Object.freeze(sums) });
}

// ---------------------------------------------------------------- decision

export interface TaskRecognitionParams {
  /** L1 averaged top probability needed to accept (below → L2). */
  readonly minTopProbability: number;
  /** L2 averaged winner probability needed to accept (below → global default). */
  readonly l2MinProbability: number;
}

export interface TaskTypeDecision {
  readonly type: TaskType | null;
  readonly via: "deterministic" | "jev_l1" | "jev_l2" | "global_default";
  /** Probability of the chosen type (1 for deterministic); null for the global default. */
  readonly probability: number | null;
  readonly signals: TaskSignals;
  readonly l1: Evidence<Choice>;
  readonly l2: Evidence<Choice>;
  readonly reason: string;
}

/** The L1 top two task types (excluding `other`), or null when L1 is unusable or has < 2 task types. */
export function l1TopTwo(l1: Evidence<Choice>): readonly [TaskType, TaskType] | null {
  if (l1.state !== "known") return null;
  const ranked = Object.entries(l1.value.probabilities).filter(([t]) => isTaskType(t)).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  return ranked.length >= 2 ? [ranked[0]![0] as TaskType, ranked[1]![0] as TaskType] : null;
}

/** True when L1 is usable but below the acceptance bar and names a task type (the L2 re-ask case). */
export function needsL2(l1: Evidence<Choice>, params: TaskRecognitionParams): boolean {
  if (l1.state !== "known") return false;
  const p = l1.value.probabilities[l1.value.type] ?? 0;
  return p < params.minTopProbability && l1TopTwo(l1) !== null;
}

/** Pure decision: deterministic → L1 → L2 → global default. */
export function decideTaskType(input: { readonly signals: TaskSignals; readonly l1: Evidence<Choice>; readonly l2: Evidence<Choice>; readonly params: TaskRecognitionParams }): TaskTypeDecision {
  const { signals, l1, l2, params } = input;
  const out = (type: TaskType | null, via: TaskTypeDecision["via"], probability: number | null, reason: string): TaskTypeDecision =>
    Object.freeze({ type, via, probability, signals, l1, l2, reason });
  if (signals.type !== "ambiguous") return out(signals.type, "deterministic", 1, signals.evidence);
  if (l1.state !== "known") return out(null, "global_default", null, `signals ambiguous; L1 ${l1.reason}`);
  const top = l1.value.type;
  const p1 = l1.value.probabilities[top] ?? 0;
  if (top === TASK_TYPE_OTHER && p1 >= params.minTopProbability) return out(null, "global_default", null, `L1 other ${p1.toFixed(3)}`);
  if (isTaskType(top) && p1 >= params.minTopProbability) return out(top, "jev_l1", p1, `L1 ${top} ${p1.toFixed(3)}`);
  if (l2.state !== "known") return out(null, "global_default", null, `L1 ${top} ${p1.toFixed(3)} < ${params.minTopProbability}; L2 ${l2.reason}`);
  const w = l2.value.type;
  const p2 = l2.value.probabilities[w] ?? 0;
  if (isTaskType(w) && p2 >= params.l2MinProbability) return out(w, "jev_l2", p2, `L2 ${w} ${p2.toFixed(3)}`);
  return out(null, "global_default", null, `L2 ${w} ${p2.toFixed(3)} < ${params.l2MinProbability}`);
}

// ---------------------------------------------------------------- async orchestration

export interface TaskRecognitionRuntimeParams extends TaskRecognitionParams {
  readonly jevEnabled: boolean;
  readonly deadlineMs: number;
  readonly pinnedModel: string;
}

async function askChoice(jev: JevClient, state: PublicBenchmarkState, questions: JevQuestionSet, prefix: string, n: number, p: TaskRecognitionRuntimeParams, now: () => number): Promise<{ readonly choice: Evidence<Choice>; readonly log: JevCallLog | null }> {
  const r = await askWithDeadline(jev, state, questions, p.deadlineMs, now);
  if (r.kind === "egress_refused") return { choice: unknown("egress refused"), log: jevCallLog("recognition", p.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: r.latencyMs }) };
  if (r.kind === "deadline") return { choice: unknown("deadline"), log: jevCallLog("recognition", p.pinnedModel, { ok: false, failure: "deadline", latencyMs: r.latencyMs }) };
  if (r.kind === "threw") return { choice: unknown(`client threw ${r.name}`), log: null };
  const log = jevCallLog("recognition", p.pinnedModel, r.result);
  if (!r.result.ok || log.outcome !== "ok") return { choice: unknown(`jev ${log.outcome}`), log };
  const avg = averageTaskChoice(r.result.answers, prefix, n);
  return { choice: avg === null ? unknown("answers unusable") : known(avg, `jev:${p.pinnedModel}:${prefix}x${n}`), log };
}

/**
 * Deterministic first; on ambiguity and jevEnabled, L1 then (low confidence) L2 under the deadline. The state builder
 * runs only when Jev is needed; a refusal (real sessions today) is logged as egress_refused and falls to the default.
 */
export async function recognizeTaskType(input: {
  readonly signals: TaskSignalsInput;
  readonly jev: JevClient;
  readonly state: () => PublicBenchmarkState;
  readonly params: TaskRecognitionRuntimeParams;
  readonly now: () => number;
}): Promise<{ readonly decision: TaskTypeDecision; readonly jevCalls: readonly JevCallLog[] }> {
  const signals = recognizeTaskSignals(input.signals);
  const calls: JevCallLog[] = [];
  const done = (l1: Evidence<Choice>, l2: Evidence<Choice>) => ({ decision: decideTaskType({ signals, l1, l2, params: input.params }), jevCalls: Object.freeze(calls) });
  if (signals.type !== "ambiguous") return done(unknown("not asked: deterministic"), unknown("not asked"));
  if (!input.params.jevEnabled) return done(unknown("jev recognition off"), unknown("not asked"));
  let state: PublicBenchmarkState;
  try {
    state = input.state();
  } catch (error) {
    calls.push(jevCallLog("recognition", input.params.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: 0 }));
    return done(unknown(`egress refused: ${(error as Error).message}`), unknown("not asked"));
  }
  const a = await askChoice(input.jev, state, TASK_TYPE_L1_QUESTIONS, TASK_L1_PREFIX, TASK_L1_PERMUTATIONS, input.params, input.now);
  if (a.log !== null) calls.push(a.log);
  const pair = needsL2(a.choice, input.params) ? l1TopTwo(a.choice) : null;
  if (pair === null) return done(a.choice, unknown("not asked"));
  const b = await askChoice(input.jev, state, l2PairQuestions(pair[0], pair[1]), TASK_L2_PREFIX, TASK_L2_PERMUTATIONS, input.params, input.now);
  if (b.log !== null) calls.push(b.log);
  return done(a.choice, b.choice);
}
