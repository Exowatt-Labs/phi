/**
 * Real-use task taxonomy for a coding-agent CLI (Phi), router-v5 `type-recognition` (human direction 2026-10-09:
 * "We don't want our router optimized for benchmarks but actual routing").
 *
 * Grounding (docs/research/2026-10-09-real-use-task-taxonomy.md): the behavioural intent taxonomy of Tang et al.,
 * "Programming by Chat" (arXiv 2604.00436, 2026; 74,998 Cursor/Copilot developer messages: Code Authoring split into
 * New Implementation / Iterative Modification, Failure Reporting, Inquiry = Planning / Project Comprehension / General
 * Knowledge, Validation = Code Review, Delegation = Documentation / Toolchain Operation), the Anthropic Economic Index
 * software-development report (2025-04-28: UI/app building, architecture/design, debugging/performance most common) and
 * WildChat coding studies (CodeChat, arXiv 2509.10402). Workflow-control and context-specification messages are
 * follow-ups, not first turns, so they have no label. Leaf module (no imports) so packaging stays one file.
 *
 * Benchmark labels are aliases mapped INTO this taxonomy; they do not define it. τ² customer-service domains are not
 * coding-agent work and have no alias: they keep their own environment-recognized declared starts.
 */

export const TASK_TYPES = Object.freeze([
  "feature", "bug_fix", "refactor", "test", "review_explain", "qa_howto",
  "ops_shell", "data_script", "docs_writing", "plan_research", "trivial_edit",
] as const);
export type TaskType = (typeof TASK_TYPES)[number];
/** Recognition escape hatch: not a task type; resolves to the global default. */
export const TASK_TYPE_OTHER = "other" as const;
export const TASK_TAXONOMY_ID = "phi-real-use-task-types-v1" as const;

export interface TaskTypeDefinition {
  readonly what: string;
  readonly not_for: string;
  readonly examples: string;
}

/** Rubric text: the labelling rubric, the Jev option text and the README all read these. */
export const TASK_TYPE_DEFINITIONS: Readonly<Record<TaskType | typeof TASK_TYPE_OTHER, TaskTypeDefinition>> = Object.freeze({
  feature: {
    what: "build new functionality or change behaviour in code: add a feature, endpoint, UI component, CLI flag, integration, or write a new program/module/app from a specification",
    not_for: "fixing something that is broken (bug_fix), restructuring without behaviour change (refactor), a one-line tweak (trivial_edit), a standalone data/analysis script (data_script)",
    examples: "add pagination to the /users endpoint; build a React login form with validation; implement the exercise so the tests pass",
  },
  bug_fix: {
    what: "something is broken, erroring or behaving unexpectedly and the user wants it diagnosed and fixed: pasted stack traces, error logs, failing builds or tests caused by the code, wrong output, crashes, performance regressions",
    not_for: "adding new behaviour that never existed (feature), questions about an error message with no code to fix (qa_howto), environment or install failures with no code change (ops_shell)",
    examples: "TypeError: cannot read property 'map' of undefined when the list is empty, fix it; parsing an empty header raises an exception; this query returns duplicates",
  },
  refactor: {
    what: "restructure existing code without changing its intended behaviour: rename across files, extract functions/modules, remove duplication, migrate to a new API/library/language version, improve performance or typing of working code",
    not_for: "new behaviour (feature), a single rename or formatting fix in one spot (trivial_edit), fixing a defect (bug_fix)",
    examples: "split this 800-line file into modules; migrate from moment.js to date-fns; convert these callbacks to async/await",
  },
  test: {
    what: "write, extend or repair tests and test infrastructure: unit/integration tests for existing code, fixtures, mocks, coverage, flaky-test investigation",
    not_for: "fixing the product code a test exposes (bug_fix), running an existing test command only (ops_shell)",
    examples: "write unit tests for the parser module; add a pytest fixture for the database; increase coverage of utils.ts",
  },
  review_explain: {
    what: "read and analyse existing code without changing it: explain what code or a repository does, walk through control flow, review a diff or PR for correctness, security or style, find where something is implemented",
    not_for: "project-agnostic how-to questions (qa_howto), applying the fixes it finds (bug_fix/refactor), writing docs files (docs_writing)",
    examples: "explain what this function does; review my PR for bugs and security issues; where is authentication handled in this repo",
  },
  qa_howto: {
    what: "a project-agnostic technical question or how-to: language/library/API usage, concepts, error-message meaning, best practice, a small illustrative snippet answering a general question",
    not_for: "work on the user's own codebase (other types), shell/devops procedures to execute (ops_shell), choosing an architecture for a project (plan_research)",
    examples: "what is the difference between let and const; how do I reverse a list in Python; what does 'segmentation fault' mean",
  },
  ops_shell: {
    what: "operate the toolchain or environment: run or compose shell commands, git operations, install/configure dependencies, build, CI/CD, Docker/Kubernetes, deployment, cloud and server configuration",
    not_for: "writing application code (feature/bug_fix), data analysis (data_script)",
    examples: "rebase my branch onto main and resolve conflicts; set up a GitHub Actions workflow for tests; why does pip install fail with a wheel build error; write a bash one-liner to find large files",
  },
  data_script: {
    what: "analyse, transform or visualize data or write a one-off script/query for it: CSV/JSON/Excel processing, pandas, SQL queries, plotting, scraping, statistics, notebooks",
    not_for: "product features in an application (feature), database schema migrations in an app (feature/refactor)",
    examples: "write a SQL query for the top 10 customers by revenue; load this CSV with pandas and plot monthly sales; scrape the table on this page into a spreadsheet",
  },
  docs_writing: {
    what: "produce prose or documentation rather than code: README, docstrings, comments, API docs, changelog, commit or PR messages, technical writing or emails about software",
    not_for: "explaining code to the user in the chat (review_explain), design or planning documents that decide what to build (plan_research)",
    examples: "write a README for this project; add docstrings to every public function; draft the release notes for v2.3",
  },
  plan_research: {
    what: "decide what to build or how before implementing: architecture and design choices, comparing libraries or approaches, breaking work into a plan, feasibility or research spikes, estimating",
    not_for: "implementing the plan (feature), a factual how-to with one answer (qa_howto), explaining existing code (review_explain)",
    examples: "how should I structure a multi-tenant SaaS backend; compare Postgres vs DynamoDB for this workload; plan the migration of our monolith to services",
  },
  trivial_edit: {
    what: "a small, fully specified, localized edit: change a value, string, colour, version, import or one line; fix a typo; rename one symbol in one place; reformat",
    not_for: "anything needing investigation or multi-file changes (feature/bug_fix/refactor)",
    examples: "change the button colour to blue; bump lodash to 4.17.21; fix the typo in the error message",
  },
  other: {
    what: "not a software-development request: general chat, non-technical writing, maths homework without code, role-play, or an empty/unclear request",
    not_for: "anything about code, software tools, data or systems",
    examples: "write a poem about autumn; what is the capital of France; hello",
  },
});

/**
 * Benchmark label → task type. Benchmarks stay runnable through these aliases; they never add a taxonomy label.
 * τ² / τ³ customer-service labels are intentionally absent (not coding-agent work).
 */
export const BENCHMARK_TYPE_ALIASES: Readonly<Record<string, TaskType>> = Object.freeze({
  swebench: "bug_fix",
  "swe-rebench": "bug_fix",
  "aider-polyglot": "feature",
  coding: "feature",
  filecase: "review_explain",
  "bfcl-multi-turn": "ops_shell",
  // AppWorld (2026-10-09): the agent writes Python against app APIs to query and transform the user's app data.
  appworld: "data_script",
});

export function isTaskType(value: unknown): value is TaskType {
  return typeof value === "string" && (TASK_TYPES as readonly string[]).includes(value);
}

/** A task type, a benchmark alias mapped into one, or null (unknown label, τ² domain, `other`). */
export function taskTypeForLabel(label: string): TaskType | null {
  if (isTaskType(label)) return label;
  return BENCHMARK_TYPE_ALIASES[label] ?? null;
}
