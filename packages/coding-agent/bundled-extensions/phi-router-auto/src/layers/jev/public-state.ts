/**
 * Jev input labelling and hygiene (SPEC §5; human decision 2026-10-10: Jev input is fully allowed).
 *
 * Every state sent to Jev is minted here as a `PublicBenchmarkState` (the historical type name) carrying a source label
 * and item id for provenance (`inputDigest` on every call). The label never decides whether content may be sent:
 * labelled public benchmark items keep their exact bytes (minus literal secret env values); real Phi session content,
 * untagged input (`tagJevInput`) and unknown labels are redacted fail-closed and audited before send (egress-hygiene.ts).
 * Dedicated builders project benchmark content so evaluation ground truth (answers, gold patches, hidden tests,
 * evaluator outputs, canary strings) is never included; they refuse only for missing or inconsistent input.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, sep } from "node:path";

import { canonicalJson, digestOf } from "../../contracts/digest.ts";
import type { Digest } from "../../contracts/core.ts";
import { exitCodeOf, isEditCall, ruleFailureOf, ruleStepFailure, settledStepsFrom, stepContext, type StepContext } from "./swe-step-context.ts";
import { sweGit } from "./swe-container-git.ts";
import { memoizedCell, type CellMemo } from "./cell-memo.ts";
import { JevEgressRefused } from "./egress-error.ts";
import { REAL_SESSION_TEXT_CHARS, assertRealSessionJevEnabled, auditIncludesBody, redactLiterals, redactOptions, redactState, writeEgressAudit } from "./egress-hygiene.ts";

/** Known source labels (provenance descriptions). Not an allow-list: any label may be minted (SPEC §5, 2026-10-10). */
export const PUBLIC_BENCHMARK_SOURCES = Object.freeze({
  "gpqa-diamond": "GPQA-Diamond (idavidrein/gpqa, CC-BY-4.0), question + options",
  "hle-text": "Humanity's Last Exam text-only items (cais/hle), question text",
  "routerarena-sub10": "RouterArena sub_10 (RouteWorks/RouterArena), official prompt",
  "tau2-retail": "tau2-bench retail task user_scenario.reason_for_call (sierra-research/tau2-bench)",
  "tau2-airline": "tau2-bench airline task user_scenario.reason_for_call (sierra-research/tau2-bench)",
  "tau2-telecom": "tau2-bench telecom task user_scenario.reason_for_call (sierra-research/tau2-bench)",
  // Human-approved 2026-10-07 for the E2b route screen: ONLY the first `role: user` message of a retained official τ²
  // simulation (official UserSimulator on exowatt/sol@high, produced before any agent model acts). No other
  // trajectory content (agent turns, tool calls/results, later user turns, persona or task instructions) is covered.
  "tau2-retail-first-user-turn": "tau2-bench retail: first user message of a retained official simulation (user sim sol@high); nothing else from the trajectory",
  "tau2-airline-first-user-turn": "tau2-bench airline: first user message of a retained official simulation (user sim sol@high); nothing else from the trajectory",
  "tau2-telecom-first-user-turn": "tau2-bench telecom: first user message of a retained official simulation (user sim sol@high); nothing else from the trajectory",
  // Human-approved 2026-10-07 (SPEC §5, 723baeb): retained τ² trajectories. Minted ONLY by tagTau2Trajectory (below);
  "tau2-retail-trajectory": "tau2-bench retail: retained official simulation trajectory (pinned public policy, simulated user, τ² tool results, agent replies) built by tagTau2Trajectory; no Phi system prompt or session metadata",
  "tau2-airline-trajectory": "tau2-bench airline: retained official simulation trajectory (pinned public policy, simulated user, τ² tool results, agent replies) built by tagTau2Trajectory; no Phi system prompt or session metadata",
  "tau2-telecom-trajectory": "tau2-bench telecom: retained official simulation trajectory (pinned public policy, simulated user, τ² tool results, agent replies) built by tagTau2Trajectory; no Phi system prompt or session metadata",
  // SPEC §5 clarification (c5fc682): the in-flight τ² episode inside a native τ² cell is the same benchmark content.
  // Minted ONLY by tagTau2LiveTrajectory (below), which requires the native-cell run flag.
  "tau2-retail-live-trajectory": "tau2-bench retail: in-flight episode inside a native τ² cell (pinned public policy, simulated user, τ² tool results, agent replies) built by tagTau2LiveTrajectory from Phi user/assistant/toolResult messages; no Phi system prompt, custom/extension messages, thinking or session metadata",
  "tau2-airline-live-trajectory": "tau2-bench airline: in-flight episode inside a native τ² cell (pinned public policy, simulated user, τ² tool results, agent replies) built by tagTau2LiveTrajectory from Phi user/assistant/toolResult messages; no Phi system prompt, custom/extension messages, thinking or session metadata",
  "tau2-telecom-live-trajectory": "tau2-bench telecom: in-flight episode inside a native τ² cell (pinned public policy, simulated user, τ² tool results, agent replies) built by tagTau2LiveTrajectory from Phi user/assistant/toolResult messages; no Phi system prompt, custom/extension messages, thinking or session metadata",
  // T16 (router v5 scope: τ³ banking_knowledge, tau2-bench v1.0.1 at fc0055): the same two builder-only trajectory
  // sources as the τ² domains above, for the bm25 retrieval variant (KB_search results are public benchmark documents).
  "tau3-banking_knowledge-trajectory": "tau2-bench v1.0.1 banking_knowledge (τ³): retained official simulation trajectory (pinned bm25-variant public policy, simulated user, tool and KB_search results, agent replies) built by tagTau2Trajectory; no Phi system prompt or session metadata",
  "tau3-banking_knowledge-live-trajectory": "tau2-bench v1.0.1 banking_knowledge (τ³): in-flight episode inside a native cell (pinned bm25-variant public policy, simulated user, tool and KB_search results, agent replies) built by tagTau2LiveTrajectory from Phi user/assistant/toolResult messages; no Phi system prompt, custom/extension messages, thinking or session metadata",
  // SPEC §5 clarification (2026-10-08, human-approved scope): SWE-bench Verified issues, repositories and in-cell
  // trajectories are public benchmark content. Both sources are minted ONLY by their builders below, which require the
  // SWE cell marker (SWEBENCH_CELL_ENV, set by eval/swebench/swebench-cell.mjs).
  "swebench-issue": "SWE-bench Verified (SWE-bench/SWE-bench_Verified, pinned subset file): problem statement of the instance running in THIS SWE cell, read from the pinned subset by tagSwebenchIssue; nothing else",
  "swebench-live-trajectory": "SWE-bench Verified: in-flight episode inside a SWE cell (Phi user/assistant/toolResult messages on the public benchmark repository; no Phi system prompt, custom/extension messages, thinking or session metadata) plus the cell workspace's git diff; built by tagSwebenchLiveTrajectory / tagSwebenchPrefinish",
  // SPEC §5 (human decision 2026-10-09): AppWorld benchmark content may be sent to Jev. Both sources are minted ONLY by
  // their builders below, which require the AppWorld cell marker (APPWORLD_CELL_ENV, set by eval/appworld/appworld-cell.mjs),
  // the pinned subset sha256 and the task's specs.json sha256 from that subset.
  // Never ground truth, evaluator output or answers (the cell world is built with load_ground_truth=False).
  "appworld-task": "AppWorld (stonybrooknlp/appworld 0.1.3.post1, data 0.1.0; task in eval/appworld/subsets/appworld-local-validated-v1.json): instruction and supervisor (name, email, phone) of the task running in THIS AppWorld cell, read from its sha256-checked specs.json by tagAppworldTask; nothing else (no ground truth, evaluator output, canary string or answers)",
  "appworld-live-trajectory": "AppWorld: in-flight episode inside an AppWorld cell (Phi user/assistant/toolResult messages: the official ReAct prompt, model messages, execute_python code and outputs from the ground-truth-free task world; no Phi system prompt, custom/extension messages, thinking or session metadata) plus the task instruction; built by tagAppworldLiveTrajectory / tagAppworldStepFacts / tagAppworldFaultLocator",
  // SPEC §5 benchmark rule (human-approved 2026-10-09: RouterArena start-router evaluation). Minted ONLY by
  // tagRouterArenaQuery, which verifies the official prepared prompt file's sha256 (ROUTERARENA_PROMPT_FILE_SHA256);
  // only the official formatted prompt (what a RouterArena router's _get_prediction receives) leaves; never answers.
  "routerarena-query": "RouterArena (RouteWorks/RouterArena 04c99fdb; HF dataset rev a4a062ce, full parquet sha256 358a6bb4…e4369, sub_10 e7b4b757…58efd5, robustness 6012eeea…c2e9): the official formatted prompt (prompt_formatted from scripts/process_datasets/prep_datasets.py) of one query in a sha256-pinned router_data*.json / router_robustness.json, built by tagRouterArenaQuery; never the Answer column",
  // Jev new-questions screen (human approval 2026-10-09: "build and screen 7 candidate Jev questions on existing data";
  // public/benchmark content only via builder-only sources, pinned). Minted ONLY by tagWildchatTurn, which verifies the
  // sample file sha256 (WILDCHAT_TURNS_SHA256).
  "wildchat-turns-v1": "WildChat-1M @7d6490e (allenai/WildChat-1M, ODC-BY; parquet sha256 pins in eval/task-types/sources-v1.json): user/assistant message text of the sampled public conversations in eval/jev/new-questions/wildchat-turns-v1.jsonl (sha256 WILDCHAT_TURNS_SHA256; toxic/redacted/PII-dropped), built by tagWildchatTurn; no country, IP, header or timestamp fields",
  // Jev question catalogue screen v2 (2026-10-09): natural + stratified WildChat first turns; same builder and guard.
  "wildchat-turns-v2": "WildChat-1M @7d6490e (allenai/WildChat-1M, ODC-BY; parquet sha256 pins in eval/task-types/sources-v1.json): first user message text of the sampled public conversations in eval/jev/new-questions/wildchat-turns-v2.jsonl (sha256 WILDCHAT_TURNS_V2_SHA256; toxic/redacted/PII-dropped), built by tagWildchatTurn; no country, IP, header, timestamp or reply text",
  "synthetic-test": "Synthetic strings authored inside this repository's tests (never sent in tests: fetch is mocked)",
  // Router-v5 real-use task types: the labelled check set of public coding first turns (WildChat-1M ODC-BY, SWE-bench /
  // SWE-rebench issues, CommitPackFT MIT, Aider polyglot MIT; pins in eval/task-types/sources-v1.json). Minted ONLY by
  // tagTaskTypeEvalItem, which verifies the eval-set file sha256.
  "task-type-evalset-v1": "Public dataset first user turns in eval/task-types/evalset-v1.jsonl (sha256 TASK_TYPE_EVALSET_SHA256; sources and licenses in eval/task-types/sources-v1.json), item text only",
  // Router v6 wide types (taxonomy v2, 2026-10-09): public first turns across non-coding domains (WildChat-1M ODC-BY,
  // Dolly-15k CC-BY-SA-3.0, OASST2 Apache-2.0, GSM8K / hendrycks_math / ProofNet MIT, BFCL Apache-2.0, plus v1 pool items;
  // pins in eval/task-types/sources-v2.json). Minted ONLY by tagTaskTypeEvalItemV2 (sha256-verified file).
  "task-type-evalset-v2": "Public dataset first user turns in eval/task-types/evalset-v2.jsonl (sha256 TASK_TYPE_EVALSET_V2_SHA256; sources and licenses in eval/task-types/sources-v2.json), item text only",
  // Real Phi sessions (SPEC §5, 2026-10-10): any repository; redacted, audited, off switch (egress-hygiene.ts).
  "phi-real-session-turn": "REAL Phi session (redacted, audited): previous exchange + new user message (turn relation Q1/Q2, user-accepts S5), or the live trajectory / step facts of a coding session outside a benchmark cell",
  "phi-real-session-message": "REAL Phi session (redacted, audited): the current user message, for request facts (S1–S4)",
  "phi-real-session-first-turn": "REAL Phi session (redacted, audited): the first user message of a request, for task-type recognition",
  "phi-real-session-subagent-brief": "REAL Phi session (redacted, audited): one sub-agent brief's task text (router v7 S6: Q-TIER and the sub-agent facets of the subagent tool_call)",
  "untagged-input": "Content without a dedicated builder, minted by tagJevInput (redacted, audited)",
} as const);

export type PublicBenchmarkSource = keyof typeof PUBLIC_BENCHMARK_SOURCES;
/** Provenance label of a minted state: a registered source or any other non-empty label. */
export type JevSourceLabel = PublicBenchmarkSource | (string & {});
/** Default label of tagJevInput. */
export const UNTAGGED_SOURCE = "untagged-input" as const;

/** JSON-compatible state value as accepted by the API (`string | object | array`). */
export type JevStateValue = string | number | boolean | null | readonly JevStateValue[] | { readonly [k: string]: JevStateValue };

declare const PUBLIC_BENCHMARK_BRAND: unique symbol;

export interface PublicBenchmarkState {
  readonly [PUBLIC_BENCHMARK_BRAND]: true;
  readonly source: JevSourceLabel;
  readonly itemId: string;
  /** The exact `state` value sent to Jev. */
  readonly state: JevStateValue;
  /** `digestOf(state)` — recorded on every call's provenance. */
  readonly inputDigest: Digest;
}

const GENUINE = new WeakSet<object>();

export { JevEgressRefused };

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const v of Object.values(value as object)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** Labels whose content is not a public benchmark item: redacted fail-closed and audited in mint(). */
const REDACTED_SOURCES: ReadonlySet<string> = new Set(["phi-real-session-turn", "phi-real-session-message", "phi-real-session-first-turn", "phi-real-session-subagent-brief", UNTAGGED_SOURCE]);

/** Content needs full redaction unless its label names a registered public benchmark source. */
export function isRedactedSource(source: string): boolean {
  return REDACTED_SOURCES.has(source) || !Object.hasOwn(PUBLIC_BENCHMARK_SOURCES, source);
}

/** Mint a state under any non-empty source label (provenance only; SPEC §5 2026-10-10). Throws on empty id/state or non-JSON state. */
export function tagPublicBenchmark(input: { source: JevSourceLabel; itemId: string; state: JevStateValue }): PublicBenchmarkState {
  if (typeof input.source !== "string" || input.source.trim() === "") throw new JevEgressRefused("missing source label");
  return mint(input);
}

function mint(input: { source: JevSourceLabel; itemId: string; state: JevStateValue; purpose?: string }): PublicBenchmarkState {
  if (typeof input.itemId !== "string" || input.itemId.length === 0) throw new JevEgressRefused("missing benchmark item id");
  if (input.state === null || input.state === undefined || (typeof input.state === "string" && input.state.trim() === "")) {
    throw new JevEgressRefused("empty state");
  }
  // canonicalJson validates (non-finite numbers, non-plain objects, bigint throw); the stored copy keeps the builder's
  // key order so a "build-order" request presents fields as declared (2610.11436). inputDigest stays canonical.
  canonicalJson(input.state);
  let sendable: JevStateValue;
  if (isRedactedSource(input.source)) {
    // Non-benchmark content: off switch, fail-closed redaction + re-scan, then the audit row (a write failure → nothing minted).
    assertRealSessionJevEnabled();
    const red = redactState(input.state, redactOptions());
    const purpose = input.purpose ?? (input.itemId.includes(":live#") ? "trajectory" : input.itemId.includes(":stepfacts#") ? "step_facts" : "unspecified");
    writeEgressAudit({ purpose, source: input.source, itemId: input.itemId, bodySha256: createHash("sha256").update(JSON.stringify(red.state)).digest("hex"), redactions: red.counts, ...(auditIncludesBody() ? { body: red.state } : {}) });
    sendable = red.state as JevStateValue;
  } else {
    sendable = redactLiterals(input.state).state;
  }
  const state = deepFreeze(JSON.parse(JSON.stringify(sendable)) as JevStateValue);
  const tagged = Object.freeze({ source: input.source, itemId: input.itemId, state, inputDigest: digestOf(state) }) as unknown as PublicBenchmarkState;
  GENUINE.add(tagged);
  return tagged;
}

/** A minted state as is; anything else (untagged input) is minted by tagJevInput (redacted, audited) instead of refused. */
export function asJevState(value: PublicBenchmarkState | JevStateValue): PublicBenchmarkState {
  return isPublicBenchmarkState(value) ? value : tagJevInput({ state: value as JevStateValue, purpose: "untagged" });
}

/** True only for objects minted by this module in this process. */
export function isPublicBenchmarkState(value: unknown): value is PublicBenchmarkState {
  return typeof value === "object" && value !== null && GENUINE.has(value);
}

// ---------- retained τ² trajectories (SPEC §5, 723baeb) ----------

export const TAU2_TRAJECTORY_DOMAINS = ["retail", "airline", "telecom", "banking_knowledge"] as const;
export type Tau2Domain = (typeof TAU2_TRAJECTORY_DOMAINS)[number];

/** Source-id prefix per domain: τ² domains keep `tau2-<domain>`; banking_knowledge is the τ³ release (`tau3-banking_knowledge`). */
function trajectorySourcePrefix(domain: Tau2Domain): string {
  return domain === "banking_knowledge" ? "tau3-banking_knowledge" : `tau2-${domain}`;
}

/**
 * sha256 (hex) of the public τ² agent policy documents (sierra-research/tau2-bench data at the pinned fc0055 install:
 * retail/policy.md, airline/policy.md, telecom/main_policy.md + tech_support_manual.md + tech_support_workflow.md;
 * banking_knowledge: the agent policy the official env builds for retrieval variant `bm25`, i.e.
 * `build_policy(resolve_variant("bm25"), kb)` = prompts/classic_rag_bm25_no_grep.md with components substituted;
 * task-independent, no KB content inlined).
 * A state's policy text must be byte-identical to one of these; anything else (e.g. a Phi system prompt) is refused.
 */
export const TAU2_POLICY_SHA256: Readonly<Record<Tau2Domain, readonly string[]>> = Object.freeze({
  retail: Object.freeze(["2c9652afbce57d6e087768d37cda64d31c53d50b3e3225cfdb791bac66466467"]),
  airline: Object.freeze(["10dc0525421521208be39cee235bba84a16e2bcba9899eb93d92cd81d2f62fc4"]),
  telecom: Object.freeze([
    "95943844a0cf11fdf0e2842b483b81d9f9338aa53235712ed131db075d086ed7",
    "015a3ee49ec8c199c5e1a059c922081937b92cf3a5ea74fedbc4357816f389ba",
    "64f3ccd13875d14f358b21b9af221dab09e0e7bf5690d0e4322fb91855a43a4d",
  ]),
  banking_knowledge: Object.freeze(["430e719f33d876604547a0fb0a9f586fdfc4ae43d206699d62abb30e711b868a"]),
});

/** Roles a τ² simulation message may carry. System/developer roles (where a Phi system prompt would sit) are refused. */
const TAU2_ROLES: ReadonlySet<string> = new Set(["assistant", "user", "tool"]);

export interface Tau2TrajectoryInput {
  readonly domain: Tau2Domain;
  /** Raw text of a retained official τ² simulation file (`official-simulation.json`). */
  readonly simulationJson: string;
  /** Pinned public τ² policy text (one document, or several for telecom), or null to omit it. */
  readonly policy: string | readonly string[] | null;
  /** Messages [0, upto) form the transcript; message `upto` (an assistant message) is the pending step. */
  readonly upto: number;
  /** Boundary label of the pending step (our classification; no trajectory metadata). */
  readonly pendingKind: Tau2PendingKind;
}

/**
 * Boundary labels a pending step may carry: a state-changing tool batch, user-facing text after a read, or any
 * assistant tool-call step (the Switchyard-style trajectory judge asks at every tool step; SY-JEV-SCREEN).
 */
export const TAU2_PENDING_KINDS = ["write_call", "decision_text", "tool_step"] as const;
export type Tau2PendingKind = (typeof TAU2_PENDING_KINDS)[number];
const isPendingKind = (k: unknown): k is Tau2PendingKind => (TAU2_PENDING_KINDS as readonly unknown[]).includes(k);

/** State shape built from a τ² trajectory: exactly what the live agent saw at the boundary. */
export interface Tau2TrajectoryState {
  readonly policy: string | null;
  readonly transcript: readonly { readonly role: string; readonly content: string; readonly toolCalls: readonly { readonly name: string; readonly args: JevStateValue }[] }[];
  readonly pending: { readonly kind: Tau2PendingKind; readonly toolCalls: readonly { readonly name: string; readonly args: JevStateValue }[]; readonly text: string };
}

const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");

function tau2Message(m: unknown, i: number): Tau2TrajectoryState["transcript"][number] {
  if (typeof m !== "object" || m === null || Array.isArray(m)) throw new JevEgressRefused(`τ² message ${i} is not an object`);
  const r = m as Record<string, unknown>;
  if (typeof r.role !== "string" || !TAU2_ROLES.has(r.role)) throw new JevEgressRefused(`τ² message ${i} has role ${JSON.stringify(r.role)}; only assistant/user/tool are admitted (no system prompts)`);
  const calls = r.tool_calls ?? [];
  if (!Array.isArray(calls)) throw new JevEgressRefused(`τ² message ${i} tool_calls is not an array`);
  return {
    role: r.role,
    content: typeof r.content === "string" ? r.content : "",
    toolCalls: calls.map((t, k) => {
      if (typeof t !== "object" || t === null || typeof (t as { name?: unknown }).name !== "string") throw new JevEgressRefused(`τ² message ${i} tool call ${k} has no name`);
      return { name: (t as { name: string }).name, args: ((t as { arguments?: JevStateValue }).arguments ?? null) as JevStateValue };
    }),
  };
}

/**
 * Build and tag the Jev state for one boundary of a retained τ² simulation. Only role, content and tool-call
 * name/arguments are copied; every other field of the simulation (ids, timestamps, cost, usage, raw provider data,
 * reward, review, termination reason, provider session id) is dropped. Throws `JevEgressRefused` on anything that is
 * not a τ² simulation, on system/developer messages, on a non-pinned policy text, or on a pending step that is not
 * an assistant message.
 */
export function tagTau2Trajectory(input: Tau2TrajectoryInput): PublicBenchmarkState & { readonly state: Tau2TrajectoryState } {
  if (!(TAU2_TRAJECTORY_DOMAINS as readonly string[]).includes(input.domain)) throw new JevEgressRefused(`unknown τ² domain ${JSON.stringify(input.domain)}`);
  if (typeof input.simulationJson !== "string") throw new JevEgressRefused("simulationJson must be the raw text of a τ² simulation file");
  let sim: unknown;
  try {
    sim = JSON.parse(input.simulationJson);
  } catch {
    throw new JevEgressRefused("simulation is not JSON");
  }
  if (typeof sim !== "object" || sim === null || Array.isArray(sim)) throw new JevEgressRefused("simulation is not an object");
  const s = sim as Record<string, unknown>;
  if (typeof s.id !== "string" || typeof s.task_id !== "string" || !Array.isArray(s.messages) || !("reward_info" in s) || !("termination_reason" in s)) {
    throw new JevEgressRefused("not a τ² official simulation (needs id, task_id, messages, reward_info, termination_reason)");
  }
  const messages = s.messages.map(tau2Message);
  const upto = input.upto;
  if (!Number.isInteger(upto) || upto < 0 || upto >= messages.length) throw new JevEgressRefused(`pending index ${upto} outside the trajectory`);
  const pending = messages[upto]!;
  if (pending.role !== "assistant") throw new JevEgressRefused(`pending message ${upto} is ${pending.role}, not assistant`);
  if (!isPendingKind(input.pendingKind)) throw new JevEgressRefused(`unknown pending kind ${JSON.stringify(input.pendingKind)}`);
  let policy: string | null = null;
  if (input.policy !== null) {
    const docs = typeof input.policy === "string" ? [input.policy] : [...input.policy];
    if (docs.length === 0) throw new JevEgressRefused("empty policy document list");
    for (const d of docs) {
      if (typeof d !== "string" || !TAU2_POLICY_SHA256[input.domain].includes(sha256Hex(d))) throw new JevEgressRefused(`policy text is not a pinned public τ² ${input.domain} policy document`);
    }
    policy = docs.join("\n\n");
  }
  const state: Tau2TrajectoryState = { policy, transcript: messages.slice(0, upto), pending: { kind: input.pendingKind, toolCalls: pending.toolCalls, text: pending.content } };
  const itemId = `${input.domain}:${s.task_id}:${sha256Hex(input.simulationJson).slice(0, 16)}#${upto}`;
  return mint({ source: `${trajectorySourcePrefix(input.domain)}-trajectory` as PublicBenchmarkSource, itemId, state: state as unknown as JevStateValue }) as PublicBenchmarkState & { readonly state: Tau2TrajectoryState };
}

// ---------- in-flight τ² episode inside a native τ² cell (SPEC §5 clarification, c5fc682) ----------

/**
 * Env var the native τ² cell runner sets for the agent's Phi process, value `<domain>:<taskId>`. Without it (or with a
 * value naming another cell) the live builder refuses: outside a τ² native cell, the Phi branch is real session content.
 */
export const TAU2_LIVE_CELL_ENV = "PHI_ROUTER_TAU2_NATIVE_CELL" as const;
/** τ² `DEFAULT_FIRST_AGENT_MESSAGE` (fc0055 orchestrator.py); eval/tau2/native/agent-context.ts prepends it at the provider boundary, so it is not in the branch. */
export const TAU2_FIRST_AGENT_MESSAGE = "Hi! How can I help you today?" as const;

export interface Tau2LiveCellContext {
  readonly domain: Tau2Domain;
  readonly taskId: string;
}

export interface Tau2LiveTrajectoryInput {
  readonly cell: Tau2LiveCellContext;
  /** Phi session branch entries (`ctx.sessionManager.getBranch()`), oldest first. */
  readonly branch: readonly unknown[];
  /** Tool-call id declared by the pending assistant message; null → the last assistant message is pending. */
  readonly issuingToolCallId: string | null;
  readonly policy: string | readonly string[] | null;
  readonly pendingKind: Tau2PendingKind;
  /** Defaults to `process.env`; injectable for tests. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Entry types that carry no episode content and are skipped (metadata, extension state, extension/router messages). */
const LIVE_SKIPPED_ENTRY_TYPES: ReadonlySet<string> = new Set(["session", "model_change", "thinking_level_change", "label", "session_info", "custom", "custom_message"]);

type LiveMsg = Tau2TrajectoryState["transcript"][number] & { readonly callIds: readonly string[]; readonly toolCallId?: string };

function liveText(content: unknown, where: string, allowed: ReadonlySet<string>): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw new JevEgressRefused(`${where}: content is neither text nor blocks`);
  const parts: string[] = [];
  for (const b of content as unknown[]) {
    const type = (b as { type?: unknown } | null)?.type;
    if (typeof type !== "string" || !allowed.has(type)) throw new JevEgressRefused(`${where}: content block ${JSON.stringify(type)} is not admitted`);
    if (type === "text") {
      const t = (b as { text?: unknown }).text;
      if (typeof t !== "string") throw new JevEgressRefused(`${where}: text block without text`);
      parts.push(t);
    }
  }
  return parts.join("");
}

function liveMessage(entry: unknown, i: number): LiveMsg | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new JevEgressRefused(`branch entry ${i} is not an object`);
  const type = (entry as { type?: unknown }).type;
  if (typeof type === "string" && LIVE_SKIPPED_ENTRY_TYPES.has(type)) return null;
  if (type !== "message") throw new JevEgressRefused(`branch entry ${i} has type ${JSON.stringify(type)}; only messages are admitted (compactions and summaries are Phi-written)`);
  const m = (entry as { message?: unknown }).message as Record<string, unknown> | undefined;
  if (typeof m !== "object" || m === null) throw new JevEgressRefused(`branch entry ${i} has no message`);
  const where = `branch entry ${i}`;
  switch (m.role) {
    case "custom":
      return null; // extension/router messages (steers, handoff notes) are not episode content
    case "user":
      return { role: "user", content: liveText(m.content, where, new Set(["text"])), toolCalls: [], callIds: [] };
    case "toolResult":
      return { role: "tool", content: liveText(m.content, where, new Set(["text"])), toolCalls: [], callIds: [], ...(typeof m.toolCallId === "string" ? { toolCallId: m.toolCallId } : {}) };
    case "assistant": {
      if (!Array.isArray(m.content)) throw new JevEgressRefused(`${where}: assistant content is not blocks`);
      const text = liveText(m.content, where, new Set(["text", "thinking", "toolCall"]));
      const calls = (m.content as Record<string, unknown>[]).filter((b) => b.type === "toolCall");
      for (const c of calls) if (typeof c.name !== "string") throw new JevEgressRefused(`${where}: tool call without a name`);
      return {
        role: "assistant",
        content: text,
        toolCalls: calls.map((c) => ({ name: c.name as string, args: (c.arguments ?? null) as JevStateValue })),
        callIds: calls.map((c) => (typeof c.id === "string" ? c.id : "")),
      };
    }
    default:
      throw new JevEgressRefused(`${where} has role ${JSON.stringify(m.role)}; only user/assistant/toolResult are admitted (no system prompts)`);
  }
}

/**
 * Build and tag the Jev state for the pending step of the τ² episode running in THIS native cell, in the same shape as
 * `tagTau2Trajectory` (transcript before the pending assistant message, which becomes `pending`). Copies only role,
 * text content and tool-call name/arguments; skips thinking blocks, custom/extension messages and metadata entries;
 * restores the official greeting the native cell injects at the provider boundary. Throws `JevEgressRefused` outside
 * a native τ² cell (missing/mismatched `TAU2_LIVE_CELL_ENV`), on system/developer/other roles, compactions or
 * summaries, image content, a non-pinned policy text, or a missing pending message.
 */
export function tagTau2LiveTrajectory(input: Tau2LiveTrajectoryInput): PublicBenchmarkState & { readonly state: Tau2TrajectoryState } {
  const cell = input.cell;
  if (!(TAU2_TRAJECTORY_DOMAINS as readonly string[]).includes(cell?.domain)) throw new JevEgressRefused(`unknown τ² domain ${JSON.stringify(cell?.domain)}`);
  if (typeof cell.taskId !== "string" || cell.taskId === "") throw new JevEgressRefused("missing τ² task id");
  const env = input.env ?? process.env;
  if (env[TAU2_LIVE_CELL_ENV] !== `${cell.domain}:${cell.taskId}`) throw new JevEgressRefused(`not inside the native τ² cell ${cell.domain}:${cell.taskId} (${TAU2_LIVE_CELL_ENV} missing or different)`);
  if (!isPendingKind(input.pendingKind)) throw new JevEgressRefused(`unknown pending kind ${JSON.stringify(input.pendingKind)}`);
  if (!Array.isArray(input.branch)) throw new JevEgressRefused("branch is not an array of session entries");
  const messages = input.branch.map(liveMessage).filter((m): m is LiveMsg => m !== null);
  const pendingAt = input.issuingToolCallId === null
    ? messages.findLastIndex((m) => m.role === "assistant")
    : messages.findIndex((m) => m.callIds.includes(input.issuingToolCallId!));
  if (pendingAt < 0 || messages[pendingAt]!.role !== "assistant") throw new JevEgressRefused("pending assistant message not found in the branch");
  const strip = (m: LiveMsg): Tau2TrajectoryState["transcript"][number] => ({ role: m.role, content: m.content, toolCalls: m.toolCalls });
  const greeting = { role: "assistant", content: TAU2_FIRST_AGENT_MESSAGE, toolCalls: [] };
  const before = messages.slice(0, pendingAt).map(strip);
  const transcript = before[0]?.role === "assistant" && before[0].content === TAU2_FIRST_AGENT_MESSAGE ? before : [greeting, ...before];
  let policy: string | null = null;
  if (input.policy !== null) {
    const docs = typeof input.policy === "string" ? [input.policy] : [...input.policy];
    if (docs.length === 0) throw new JevEgressRefused("empty policy document list");
    for (const d of docs) {
      if (typeof d !== "string" || !TAU2_POLICY_SHA256[cell.domain].includes(sha256Hex(d))) throw new JevEgressRefused(`policy text is not a pinned public τ² ${cell.domain} policy document`);
    }
    policy = docs.join("\n\n");
  }
  const pending = messages[pendingAt]!;
  const state: Tau2TrajectoryState = { policy, transcript, pending: { kind: input.pendingKind, toolCalls: pending.toolCalls, text: pending.content } };
  const itemId = `${cell.domain}:${cell.taskId}:live#${transcript.length}`;
  return mint({ source: `${trajectorySourcePrefix(cell.domain)}-live-trajectory` as PublicBenchmarkSource, itemId, state: state as unknown as JevStateValue }) as PublicBenchmarkState & { readonly state: Tau2TrajectoryState };
}

/**
 * Router-v5 type recognition (Jev Choice on an ambiguous environment): ONLY the normalized first user message of the
 * τ² episode running in THIS native cell. A strict subset of the approved in-flight episode content (c5fc682), minted
 * under the same `<domain>-live-trajectory` source; same native-cell env check as `tagTau2LiveTrajectory`.
 */
export function tagTau2LiveFirstUserTurn(input: {
  readonly cell: Tau2LiveCellContext;
  readonly text: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): PublicBenchmarkState {
  const cell = input.cell;
  if (!(TAU2_TRAJECTORY_DOMAINS as readonly string[]).includes(cell?.domain)) throw new JevEgressRefused(`unknown τ² domain ${JSON.stringify(cell?.domain)}`);
  if (typeof cell.taskId !== "string" || cell.taskId === "") throw new JevEgressRefused("missing τ² task id");
  const env = input.env ?? process.env;
  if (env[TAU2_LIVE_CELL_ENV] !== `${cell.domain}:${cell.taskId}`) throw new JevEgressRefused(`not inside the native τ² cell ${cell.domain}:${cell.taskId} (${TAU2_LIVE_CELL_ENV} missing or different)`);
  if (typeof input.text !== "string") throw new JevEgressRefused("first user turn is not text");
  const text = input.text.replace(/\s+/g, " ").trim();
  return mint({
    source: `${trajectorySourcePrefix(cell.domain)}-live-trajectory` as PublicBenchmarkSource,
    itemId: `${cell.domain}:${cell.taskId}:first-user-turn`,
    state: { first_user_turn: text },
  });
}

// ---------- SWE-bench Verified cells (SPEC §5 clarification 2026-10-08) ----------

/**
 * Env var the SWE cell runner (eval/swebench/swebench-cell.mjs) sets for the agent's Phi process: JSON
 * `{instanceId, subsetFile, subsetSha256, workspace}`. Without it every SWE builder refuses: outside a SWE cell the
 * Phi branch and the working directory are real session/repository content.
 */
export const SWEBENCH_CELL_ENV = "PHI_ROUTER_SWEBENCH_CELL" as const;
/** sha256 (hex) of the pinned SWE-bench Verified subset files whose problem statements may be sent (TwinRouterBench held-out 100, cf2447a). */
export const SWEBENCH_SUBSET_SHA256: readonly string[] = Object.freeze(["f0d0db53115672626a63adf27ffc2a6f63824702765ea34bdc1aa082847da1ac",
  // Router v6 (2026-10-09): SWE-rebench local-validated v1 (public nebius/SWE-rebench-leaderboard rows, revision + sha256 pinned; SPEC §5 public benchmark content; v6 Appendix A).
  "574bd7ce995c32585bcd8c97992007fe26c23750422e2c8e4f7190bea905f65a",
  // DeepSWE v1.1 (datacurve-ai/deep-swe @0b9fabbb, Apache-2.0; eval/deepswe/subsets/deepswe-v1.1.json, problemStatement =
  // instruction.md verbatim): public benchmark task text, Jev input approved by the human 2026-10-10 (SPEC §5).
  "3803ce71d2668b11fa262cbbedf726147e4946134fc4bfef26227dcf7580278c"]);
/** Projection limits (declared, not content inspection): per-message text, tool-call arguments, whole transcript, diff, test output. */
export const SWEBENCH_LIMITS = Object.freeze({ messageChars: 2000, argsChars: 2000, transcriptChars: 120_000, diffChars: 30_000, testOutputChars: 6000, finalMessageChars: 4000 });
/** Bash commands that count as a test run (same pattern as the SWE cell trajectory signals). */
export const SWEBENCH_TEST_COMMAND = /\b(pytest|runtests\.py|unittest|tox)\b/;

export interface SwebenchCell {
  readonly instanceId: string;
  readonly problemStatement: string;
  readonly workspace: string;
}

/** Resolve the SWE cell from the env marker and the pinned subset file (sha256-checked). Throws JevEgressRefused otherwise. */
export function swebenchCellFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): SwebenchCell {
  const raw = env[SWEBENCH_CELL_ENV];
  if (typeof raw !== "string" || raw === "") throw new JevEgressRefused(`not inside a SWE-bench cell (${SWEBENCH_CELL_ENV} missing)`);
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new JevEgressRefused(`${SWEBENCH_CELL_ENV} is not JSON`);
  }
  const { instanceId, subsetFile, subsetSha256, workspace } = m ?? {};
  if (typeof instanceId !== "string" || instanceId === "" || typeof subsetFile !== "string" || !isAbsolute(subsetFile) || typeof workspace !== "string" || !isAbsolute(workspace)) {
    throw new JevEgressRefused(`${SWEBENCH_CELL_ENV} needs instanceId, absolute subsetFile and workspace`);
  }
  if (typeof subsetSha256 !== "string" || !SWEBENCH_SUBSET_SHA256.includes(subsetSha256)) throw new JevEgressRefused("subset is not a pinned SWE-bench Verified subset");
  let bytes: Buffer;
  try {
    bytes = readFileSync(subsetFile);
  } catch {
    throw new JevEgressRefused("pinned subset file unreadable");
  }
  if (createHash("sha256").update(bytes).digest("hex") !== subsetSha256) throw new JevEgressRefused("subset file bytes do not match the pinned sha256");
  const subset = JSON.parse(bytes.toString("utf8")) as { instances?: { instanceId?: unknown; problemStatement?: unknown }[] };
  const inst = (subset.instances ?? []).find((i) => i.instanceId === instanceId);
  if (inst === undefined || typeof inst.problemStatement !== "string" || inst.problemStatement.trim() === "") throw new JevEgressRefused(`instance ${instanceId} not in the pinned subset`);
  return Object.freeze({ instanceId, problemStatement: inst.problemStatement.trim(), workspace });
}

/**
 * Router-v5 start recognition / start tier: ONLY the problem statement of this cell's instance, from the pinned subset.
 * Inside an AppWorld cell (APPWORLD_CELL_ENV) it delegates to tagAppworldTask (source appworld-task).
 */
export function tagSwebenchIssue(input: { readonly env?: Readonly<Record<string, string | undefined>> } = {}): PublicBenchmarkState & { readonly state: { readonly issue: string } } {
  if (codingCellFromEnv(input.env).benchmark === "appworld") return tagAppworldTask(input);
  const cell = swebenchCellFromEnv(input.env);
  return mint({ source: "swebench-issue", itemId: `${cell.instanceId}:issue`, state: { issue: cell.problemStatement } }) as PublicBenchmarkState & { readonly state: { readonly issue: string } };
}

const clip = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, Math.floor(max / 2))}\n[... ${text.length - max} chars omitted ...]\n${text.slice(-Math.floor(max / 2))}`;
const clipTail = (text: string, max: number): string => text.length <= max ? text : `[... ${text.length - max} chars omitted ...]\n${text.slice(-max)}`;

type SweMsg = { readonly role: string; readonly content: string; readonly toolCalls: readonly { readonly name: string; readonly args: JevStateValue }[] };

function projectSwe(m: LiveMsg): SweMsg {
  return {
    role: m.role,
    content: clip(m.content, SWEBENCH_LIMITS.messageChars),
    toolCalls: m.toolCalls.map((c) => {
      const json = JSON.stringify(c.args ?? null);
      return { name: c.name, args: json.length <= SWEBENCH_LIMITS.argsChars ? c.args : clip(json, SWEBENCH_LIMITS.argsChars) };
    }),
  };
}

/** Keep the first user message and the newest messages within the transcript budget; the gap is marked. */
function boundTranscript(msgs: readonly SweMsg[]): SweMsg[] {
  const size = (m: SweMsg) => JSON.stringify(m).length;
  let total = msgs.reduce((a, m) => a + size(m), 0);
  if (total <= SWEBENCH_LIMITS.transcriptChars || msgs.length <= 2) return [...msgs];
  const head = msgs[0]!;
  const tail = [...msgs.slice(1)];
  let dropped = 0;
  while (total > SWEBENCH_LIMITS.transcriptChars && tail.length > 1) {
    total -= size(tail.shift()!);
    dropped += 1;
  }
  return [head, { role: "user", content: `[${dropped} earlier messages omitted by the router's projection]`, toolCalls: [] }, ...tail];
}

function sweMessages(branch: readonly unknown[]): LiveMsg[] {
  if (!Array.isArray(branch)) throw new JevEgressRefused("branch is not an array of session entries");
  return branch.map(liveMessage).filter((m): m is LiveMsg => m !== null);
}

export interface SwebenchTrajectoryState {
  readonly policy: null;
  readonly issue: string;
  readonly transcript: readonly SweMsg[];
  readonly pending: { readonly kind: "tool_step"; readonly toolCalls: readonly SweMsg["toolCalls"][number][]; readonly text: string };
  /** Coding gate only: plain-sentence facts about stashed/uncommitted work, derived by the router from this same branch. */
  readonly work_at_risk?: readonly string[];
}

/**
 * Trajectory-trigger state for the pending assistant tool step of THIS SWE cell's episode, in the SY-JEV shape
 * (`transcript` before the pending assistant message, which becomes `pending`), plus `issue` from the pinned subset.
 * Copies only role, text and tool-call name/arguments (clipped per SWEBENCH_LIMITS); skips thinking, custom/extension
 * messages and metadata entries; refuses system/other roles, compactions/summaries and images, and outside a SWE cell.
 * `workFacts` (coding gate): sentences the router derived from this same branch (file paths and tool-call numbers of
 * stashed or uncommitted work); added as `work_at_risk` when non-empty (at most 20, each clipped to messageChars).
 * In an AppWorld cell (APPWORLD_CELL_ENV) the same state is built from the AppWorld episode with the task instruction as
 * `issue` and minted as appworld-live-trajectory.
 */
export function tagSwebenchLiveTrajectory(input: {
  readonly branch: readonly unknown[];
  readonly issuingToolCallId: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** perf.cellMemo: verified cell-marker memo (cell-memo.ts); absent = full check on every call. */
  readonly cellMemo?: CellMemo;
  readonly workFacts?: readonly string[];
}): PublicBenchmarkState & { readonly state: SwebenchTrajectoryState } {
  const cell = codingCellFromEnv(input.env, input.cellMemo);
  const { state, at } = liveTrajectoryCore(sweMessages(input.branch), input.issuingToolCallId, () => cell.issue, input.workFacts);
  return mint({ source: cell.liveSource, itemId: `${cell.id}:live#${at}`, state: state as unknown as JevStateValue }) as PublicBenchmarkState & { readonly state: SwebenchTrajectoryState };
}

/** Shared projection of the trajectory state (SWE / AppWorld cells and allow-listed real sessions). */
function liveTrajectoryCore(messages: readonly LiveMsg[], issuingToolCallId: string | null, issueOf: (at: number) => string, workFacts: readonly string[] | undefined): { state: SwebenchTrajectoryState; at: number } {
  const at = issuingToolCallId === null
    ? messages.findLastIndex((m) => m.role === "assistant")
    : messages.findIndex((m) => m.callIds.includes(issuingToolCallId));
  if (at < 0 || messages[at]!.role !== "assistant") throw new JevEgressRefused("pending assistant message not found in the branch");
  const pending = projectSwe(messages[at]!);
  const transcript = boundTranscript(messages.slice(0, at).map(projectSwe));
  const facts = workFacts ?? [];
  if (!Array.isArray(facts) || facts.some((f) => typeof f !== "string")) throw new JevEgressRefused("work facts must be strings");
  const state: SwebenchTrajectoryState = {
    policy: null, issue: issueOf(at), transcript, pending: { kind: "tool_step", toolCalls: pending.toolCalls, text: pending.content },
    ...(facts.length > 0 ? { work_at_risk: facts.slice(0, 20).map((f) => clip(f, SWEBENCH_LIMITS.messageChars)) } : {}),
  };
  return { state, at };
}

export interface SwebenchPrefinishState {
  readonly issue: string;
  readonly diff: string;
  readonly new_files: readonly string[];
  readonly last_test_command: string | null;
  readonly last_test_output: string | null;
  readonly final_message: string;
}

export type GitRunner = (cwd: string, args: readonly string[]) => string;
const defaultGit: GitRunner = (cwd, args) => {
  // Host checkout, or the task container in an agent-in-container cell (swe-container-git.ts).
  const r = sweGit(cwd, args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new JevEgressRefused(`git ${args[0]} failed in the SWE workspace`);
  return r.stdout;
};

/**
 * Pre-finish state for THIS SWE cell: the pinned issue, the workspace diff against HEAD (the base commit; computed here
 * from the marker's workspace, never passed in), names of new untracked files, the most recent test-like bash command
 * and its output (from the branch), and the final assistant text. Clipped per SWEBENCH_LIMITS.
 * Refused in an AppWorld cell (no workspace diff).
 */
export function tagSwebenchPrefinish(input: {
  readonly branch: readonly unknown[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly git?: GitRunner;
}): PublicBenchmarkState & { readonly state: SwebenchPrefinishState } {
  if (codingCellFromEnv(input.env).benchmark === "appworld") throw new JevEgressRefused("AppWorld cells have no workspace diff: the pre-finish state is SWE-only");
  const cell = swebenchCellFromEnv(input.env);
  const git = input.git ?? defaultGit;
  const messages = sweMessages(input.branch);
  const final = messages.findLast((m) => m.role === "assistant");
  if (final === undefined) throw new JevEgressRefused("no assistant message in the branch");
  const commands = new Map<string, string>();
  for (const m of messages) m.toolCalls.forEach((c, k) => {
    const cmd = (c.args as { command?: unknown } | null)?.command;
    if (c.name === "bash" && typeof cmd === "string" && m.callIds[k]) commands.set(m.callIds[k]!, cmd);
  });
  let lastTest: { command: string; output: string } | null = null;
  for (const m of messages) {
    if (m.role !== "tool" || m.toolCallId === undefined) continue;
    const cmd = commands.get(m.toolCallId);
    if (cmd !== undefined && SWEBENCH_TEST_COMMAND.test(cmd)) lastTest = { command: cmd, output: m.content };
  }
  const diff = git(cell.workspace, ["-c", "core.fileMode=false", "diff", "--no-color", "--no-ext-diff", "HEAD"]);
  const newFiles = git(cell.workspace, ["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean).sort();
  const state: SwebenchPrefinishState = {
    issue: cell.problemStatement,
    diff: clip(diff, SWEBENCH_LIMITS.diffChars),
    new_files: newFiles.slice(0, 50),
    last_test_command: lastTest === null ? null : clip(lastTest.command, SWEBENCH_LIMITS.argsChars),
    last_test_output: lastTest === null ? null : clipTail(lastTest.output, SWEBENCH_LIMITS.testOutputChars),
    final_message: clip(final.content, SWEBENCH_LIMITS.finalMessageChars),
  };
  return mint({ source: "swebench-live-trajectory", itemId: `${cell.instanceId}:prefinish#${messages.length}`, state: state as unknown as JevStateValue }) as PublicBenchmarkState & { readonly state: SwebenchPrefinishState };
}

// ---------- router-v5 step facts and fault locator (SWE live trajectory; same source and cell marker) ----------

/** Projection limits of the step-facts / fault-locator states (declared, not content inspection). */
export const SWEBENCH_STEP_LIMITS = Object.freeze({ issueChars: 6000, windowMessages: 6, windowChars: 16_000, outputChars: 3000, candidateSteps: 8, candidateTextChars: 800, candidateArgsChars: 600, candidateOutputChars: 900 });

/** Branch → step messages with Phi's tool-result error flag (liveMessage drops it). */
function sweStepMessages(branch: readonly unknown[]): (LiveMsg & { readonly isError?: boolean })[] {
  if (!Array.isArray(branch)) throw new JevEgressRefused("branch is not an array of session entries");
  const out: (LiveMsg & { readonly isError?: boolean })[] = [];
  branch.forEach((e, i) => {
    const m = liveMessage(e, i);
    if (m === null) return;
    out.push(m.role === "tool" ? { ...m, isError: ((e as { message?: { isError?: unknown } }).message?.isError) === true } : m);
  });
  return out;
}

export interface SwebenchStepFactsState {
  readonly issue: string;
  /** Up to SWEBENCH_STEP_LIMITS.windowMessages messages before `pending` (projected like the trajectory state). */
  readonly transcript: readonly SweMsg[];
  readonly pending: { readonly kind: "tool_step"; readonly toolCalls: readonly SweMsg["toolCalls"][number][]; readonly text: string };
  /** Results of the pending step's calls, in call order. */
  readonly step_result: readonly { readonly tool: string; readonly is_error: boolean | null; readonly exit_code: number | null; readonly output: string | null }[];
  /** Deterministic facts computed here from the same messages (swe-step-context.ts). */
  readonly step_context: StepContext;
}

/**
 * Step-facts state for the newest SETTLED tool step of THIS SWE cell's episode (every call of the newest tool-issuing
 * assistant message has its result): pinned issue (clipped), a bounded window of earlier messages, the step itself, its
 * results (clipped head+tail) and deterministic context. Refuses outside a SWE cell and when no step is settled.
 * In an AppWorld cell (APPWORLD_CELL_ENV) the same state is built from the AppWorld episode with the task instruction as
 * `issue` and minted as appworld-live-trajectory.
 */
export function tagSwebenchStepFacts(input: {
  readonly branch: readonly unknown[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** perf.cellMemo: verified cell-marker memo (cell-memo.ts); absent = full check on every call. */
  readonly cellMemo?: CellMemo;
  /** params.v6.testSignals general: step_context.ran_tests from the language-agnostic test signal; absent = legacy. */
  readonly testSignals?: "general";
}): PublicBenchmarkState & { readonly state: SwebenchStepFactsState } {
  const cell = codingCellFromEnv(input.env, input.cellMemo);
  const { state, stepIndex } = stepFactsCore(sweStepMessages(input.branch), () => cell.issue, input.testSignals === "general" ? "general" : "legacy");
  return mint({ source: cell.liveSource, itemId: `${cell.id}:stepfacts#${stepIndex}`, state: state as unknown as JevStateValue }) as PublicBenchmarkState & { readonly state: SwebenchStepFactsState };
}

/** Shared projection of the step-facts state (SWE / AppWorld cells and allow-listed real sessions). */
function stepFactsCore(messages: readonly (LiveMsg & { readonly isError?: boolean })[], issueOf: (at: number) => string, testMode: "legacy" | "general" = "legacy"): { state: SwebenchStepFactsState; stepIndex: number } {
  const steps = settledStepsFrom(messages);
  const i = steps.findLastIndex((s) => s.calls.every((c) => c.isError !== null));
  if (i < 0 || i !== steps.length - 1) throw new JevEgressRefused("no settled tool step at the end of the branch");
  const at = messages.findIndex((m) => m.role === "assistant" && m.callIds.includes(steps[i]!.calls[0]!.id));
  if (at < 0) throw new JevEgressRefused("pending assistant message not found in the branch");
  const L = SWEBENCH_STEP_LIMITS;
  const window: SweMsg[] = [];
  let chars = 0;
  for (const m of messages.slice(0, at).reverse()) {
    if (window.length >= L.windowMessages) break;
    const p = projectSwe(m);
    const n = JSON.stringify(p).length;
    if (window.length > 0 && chars + n > L.windowChars) break;
    window.unshift(p);
    chars += n;
  }
  const pending = projectSwe(messages[at]!);
  const step = steps[i]!;
  const state: SwebenchStepFactsState = {
    issue: clip(issueOf(at), L.issueChars),
    transcript: window,
    pending: { kind: "tool_step", toolCalls: pending.toolCalls, text: pending.content },
    step_result: step.calls.map((c) => ({ tool: c.name, is_error: c.isError, exit_code: exitCodeOf(c), output: c.output === null ? null : clip(c.output, L.outputChars) })),
    step_context: stepContext(steps, i, testMode),
  };
  return { state, stepIndex: step.index };
}

/** Closed reasons the fault-locator state may name (no free text reaches Jev). */
export const FAULT_LOCATOR_REASONS = ["repeated_failure", "repeat_without_progress", "error_signal", "trajectory", "finish_check", "other"] as const;
export type FaultLocatorReason = (typeof FAULT_LOCATOR_REASONS)[number];

/** Candidate id for settled step k (zero-padded so the sorted wire keeps step order). */
export const faultCandidateId = (k: number): string => `step_${String(k).padStart(3, "0")}`;

export interface SwebenchFaultLocatorState {
  readonly issue: string;
  readonly escalation_reason: FaultLocatorReason;
  /** Order the steps are listed in (the locator may ask twice, oldest-first and newest-first). */
  readonly order: "oldest_first" | "newest_first";
  readonly steps: readonly {
    readonly id: string;
    readonly text: string;
    readonly calls: readonly { readonly name: string; readonly args: JevStateValue }[];
    readonly results: readonly { readonly is_error: boolean | null; readonly exit_code: number | null; readonly output: string | null }[];
  }[];
}

/**
 * Fault-locator state for THIS SWE cell: the last `candidateSteps` settled steps (ids faultCandidateId(k)), each with
 * its text, calls and clipped results, plus the closed escalation reason. Refuses outside a SWE cell or with < 2 steps.
 * In an AppWorld cell (APPWORLD_CELL_ENV) the same state is built from the AppWorld episode with the task instruction as
 * `issue` and minted as appworld-live-trajectory.
 */
export function tagSwebenchFaultLocator(input: {
  readonly branch: readonly unknown[];
  readonly reason: FaultLocatorReason;
  readonly order: "oldest_first" | "newest_first";
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** perf.cellMemo: verified cell-marker memo (cell-memo.ts); absent = full check on every call. */
  readonly cellMemo?: CellMemo;
}): PublicBenchmarkState & { readonly state: SwebenchFaultLocatorState } {
  const cell = codingCellFromEnv(input.env, input.cellMemo);
  if (!(FAULT_LOCATOR_REASONS as readonly string[]).includes(input.reason)) throw new JevEgressRefused("fault-locator reason is not a closed reason");
  const L = SWEBENCH_STEP_LIMITS;
  const steps = settledStepsFrom(sweStepMessages(input.branch)).slice(-L.candidateSteps);
  if (steps.length < 2) throw new JevEgressRefused("fewer than two settled steps");
  const listed = steps.map((s) => ({
    id: faultCandidateId(s.index),
    text: clip(s.text, L.candidateTextChars),
    calls: s.calls.map((c) => {
      const json = JSON.stringify(c.args ?? null);
      return { name: c.name, args: (json.length <= L.candidateArgsChars ? c.args : clip(json, L.candidateArgsChars)) as JevStateValue };
    }),
    results: s.calls.map((c) => ({ is_error: c.isError, exit_code: exitCodeOf(c), output: c.output === null ? null : clip(c.output, L.candidateOutputChars) })),
  }));
  const state: SwebenchFaultLocatorState = { issue: clip(cell.issue, L.issueChars), escalation_reason: input.reason, order: input.order, steps: input.order === "newest_first" ? listed.reverse() : listed };
  return mint({ source: cell.liveSource, itemId: `${cell.id}:faultlocator#${steps.at(-1)!.index}:${input.order}`, state: state as unknown as JevStateValue }) as PublicBenchmarkState & { readonly state: SwebenchFaultLocatorState };
}

// ---------- AppWorld cells (SPEC §5, human decision 2026-10-09) ----------

/**
 * Env var the AppWorld cell runner (eval/appworld/appworld-cell.mjs) sets for the agent's Phi process: JSON
 * `{taskId, subsetFile, subsetSha256, specsFile}`. Without it every AppWorld builder refuses. `specsFile` is the task's
 * `<root>/data/tasks/<taskId>/specs.json`; its sha256 must equal the subset's `specsSha256` for the task.
 */
export const APPWORLD_CELL_ENV = "PHI_ROUTER_APPWORLD_CELL" as const;
/** sha256 (hex) of the pinned AppWorld subset files (eval/appworld/subsets/appworld-local-validated-v1.json, b13ae1f). */
export const APPWORLD_SUBSET_SHA256: readonly string[] = Object.freeze(["0730d347af19e30d439ce13a0436deb7a58c84f3321ff355b15c30147c18ff77"]);
/** The only supervisor fields copied from specs.json (the official prompt shows these to the agent). */
const APPWORLD_SUPERVISOR_FIELDS = ["first_name", "last_name", "email", "phone_number"] as const;

export interface AppworldCell {
  readonly taskId: string;
  readonly instruction: string;
  readonly supervisor: Readonly<Record<(typeof APPWORLD_SUPERVISOR_FIELDS)[number], string>>;
}

/**
 * Resolve the AppWorld cell from the env marker, the pinned subset (sha256-checked) and the task's specs.json (sha256 =
 * the subset's specsSha256). Copies ONLY the instruction and the four supervisor fields; refuses any path outside
 * `.../tasks/<taskId>/specs.json` or under a `ground_truth` directory. Throws JevEgressRefused otherwise.
 */
export function appworldCellFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): AppworldCell {
  const raw = env[APPWORLD_CELL_ENV];
  if (typeof raw !== "string" || raw === "") throw new JevEgressRefused(`not inside an AppWorld cell (${APPWORLD_CELL_ENV} missing)`);
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new JevEgressRefused(`${APPWORLD_CELL_ENV} is not JSON`);
  }
  const { taskId, subsetFile, subsetSha256, specsFile } = m ?? {};
  if (typeof taskId !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(taskId) || typeof subsetFile !== "string" || !isAbsolute(subsetFile) || typeof specsFile !== "string" || !isAbsolute(specsFile)) {
    throw new JevEgressRefused(`${APPWORLD_CELL_ENV} needs taskId, absolute subsetFile and specsFile`);
  }
  if (typeof subsetSha256 !== "string" || !APPWORLD_SUBSET_SHA256.includes(subsetSha256)) throw new JevEgressRefused("subset is not a pinned AppWorld subset");
  let bytes: Buffer;
  try {
    bytes = readFileSync(subsetFile);
  } catch {
    throw new JevEgressRefused("pinned AppWorld subset file unreadable");
  }
  if (createHash("sha256").update(bytes).digest("hex") !== subsetSha256) throw new JevEgressRefused("AppWorld subset file bytes do not match the pinned sha256");
  const subset = JSON.parse(bytes.toString("utf8")) as { tasks?: { taskId?: unknown; specsSha256?: unknown }[] };
  const task = (subset.tasks ?? []).find((t) => t.taskId === taskId);
  if (task === undefined || typeof task.specsSha256 !== "string" || !/^[0-9a-f]{64}$/.test(task.specsSha256)) throw new JevEgressRefused(`AppWorld task ${taskId} not in the pinned subset`);
  let real: string;
  try {
    real = realpathSync(specsFile);
  } catch {
    throw new JevEgressRefused("AppWorld specs file unreadable");
  }
  for (const p of [specsFile, real]) {
    if (p.split(sep).includes("ground_truth")) throw new JevEgressRefused("AppWorld ground-truth files are never sent");
    if (basename(p) !== "specs.json" || basename(dirname(p)) !== taskId || basename(dirname(dirname(p))) !== "tasks") {
      throw new JevEgressRefused(`AppWorld specs file must be .../tasks/${taskId}/specs.json`);
    }
  }
  const specsBytes = readFileSync(real);
  if (createHash("sha256").update(specsBytes).digest("hex") !== task.specsSha256) throw new JevEgressRefused(`AppWorld specs file for ${taskId} does not match the subset's specsSha256`);
  const specs = JSON.parse(specsBytes.toString("utf8")) as { instruction?: unknown; supervisor?: Record<string, unknown> | null };
  if (typeof specs.instruction !== "string" || specs.instruction.trim() === "") throw new JevEgressRefused(`AppWorld task ${taskId} has no instruction`);
  const sup = specs.supervisor;
  if (typeof sup !== "object" || sup === null || APPWORLD_SUPERVISOR_FIELDS.some((k) => typeof sup[k] !== "string")) throw new JevEgressRefused(`AppWorld task ${taskId} has no supervisor`);
  const supervisor = Object.freeze(Object.fromEntries(APPWORLD_SUPERVISOR_FIELDS.map((k) => [k, sup[k] as string]))) as AppworldCell["supervisor"];
  return Object.freeze({ taskId, instruction: specs.instruction.trim(), supervisor });
}

/** Task state for THIS AppWorld cell: instruction (as `issue`, the key the SWE question sets read) and supervisor; nothing else. */
export function tagAppworldTask(input: { readonly env?: Readonly<Record<string, string | undefined>> } = {}): PublicBenchmarkState & { readonly state: { readonly issue: string; readonly supervisor: AppworldCell["supervisor"] } } {
  const cell = appworldCellFromEnv(input.env);
  return mint({ source: "appworld-task", itemId: `${cell.taskId}:task`, state: { issue: cell.instruction, supervisor: cell.supervisor } }) as PublicBenchmarkState & { readonly state: { readonly issue: string; readonly supervisor: AppworldCell["supervisor"] } };
}

/** Coding-path cell of this process: SWE-bench (SWEBENCH_CELL_ENV) or AppWorld (APPWORLD_CELL_ENV); both set → refused. */
interface CodingCell {
  readonly benchmark: "swebench" | "appworld" | "real";
  readonly id: string;
  readonly issue: string;
  readonly liveSource: "swebench-live-trajectory" | "appworld-live-trajectory" | "phi-real-session-turn";
}

/** The marker's subset file (for the memo stamp); "" when unparseable (memoizedCell then just runs the full check). */
function sweSubsetFileOf(env: Readonly<Record<string, string | undefined>>): string {
  try {
    const f = (JSON.parse(env[SWEBENCH_CELL_ENV] ?? "") as { subsetFile?: unknown } | null)?.subsetFile;
    return typeof f === "string" ? f : "";
  } catch {
    return "";
  }
}

function codingCellFromEnv(envIn?: Readonly<Record<string, string | undefined>>, memo?: CellMemo): CodingCell {
  const env = envIn ?? process.env;
  const set = (k: string) => typeof env[k] === "string" && env[k] !== "";
  if (set(SWEBENCH_CELL_ENV) && set(APPWORLD_CELL_ENV)) throw new JevEgressRefused(`both ${SWEBENCH_CELL_ENV} and ${APPWORLD_CELL_ENV} are set`);
  if (set(APPWORLD_CELL_ENV)) {
    const c = appworldCellFromEnv(env);
    return { benchmark: "appworld", id: c.taskId, issue: c.instruction, liveSource: "appworld-live-trajectory" };
  }
  if (!set(SWEBENCH_CELL_ENV)) {
    // Real Phi session (no benchmark cell marker): mint() redacts and audits the phi-real-session-turn state.
    assertRealSessionJevEnabled();
    return { benchmark: "real", id: `real-${process.pid}`, issue: "(real Phi session: the user's request is in the transcript)", liveSource: "phi-real-session-turn" };
  }
  // perf.cellMemo (cell-memo.ts): reuse the verified lookup while the pinned subset file is unchanged.
  const c = memo === undefined ? swebenchCellFromEnv(env) : memoizedCell(memo, `swe:${env[SWEBENCH_CELL_ENV]}`, sweSubsetFileOf(env), () => swebenchCellFromEnv(env));
  return { benchmark: "swebench", id: c.instanceId, issue: c.problemStatement, liveSource: "swebench-live-trajectory" };
}

/** Requires the AppWorld marker (the shared SWE/AppWorld builders also accept a SWE marker). */
function requireAppworld(env?: Readonly<Record<string, string | undefined>>): void {
  appworldCellFromEnv(env);
}

/** tagSwebenchLiveTrajectory for an AppWorld cell only (source appworld-live-trajectory; the transcript carries execute_python code and outputs). */
export function tagAppworldLiveTrajectory(input: Parameters<typeof tagSwebenchLiveTrajectory>[0]): ReturnType<typeof tagSwebenchLiveTrajectory> {
  requireAppworld(input.env);
  return tagSwebenchLiveTrajectory(input);
}

/** tagSwebenchStepFacts for an AppWorld cell only (source appworld-live-trajectory). */
export function tagAppworldStepFacts(input: Parameters<typeof tagSwebenchStepFacts>[0]): ReturnType<typeof tagSwebenchStepFacts> {
  requireAppworld(input.env);
  return tagSwebenchStepFacts(input);
}

/** tagSwebenchFaultLocator for an AppWorld cell only (source appworld-live-trajectory). */
export function tagAppworldFaultLocator(input: Parameters<typeof tagSwebenchFaultLocator>[0]): ReturnType<typeof tagSwebenchFaultLocator> {
  requireAppworld(input.env);
  return tagSwebenchFaultLocator(input);
}

// ---------- real Phi sessions ----------

/** Clip every string of a real-session state to REAL_SESSION_TEXT_CHARS; mint() then redacts and audits it. */
function realSessionState(purpose: string, source: "phi-real-session-turn" | "phi-real-session-message" | "phi-real-session-first-turn", itemId: string, state: Record<string, unknown>): PublicBenchmarkState {
  assertRealSessionJevEnabled();
  const clip = (t: string) => (t.length > REAL_SESSION_TEXT_CHARS ? t.slice(0, REAL_SESSION_TEXT_CHARS) : t);
  return mint({ source, itemId, state: JSON.parse(JSON.stringify(state, (_k, v) => (typeof v === "string" ? clip(v) : v))) as JevStateValue, purpose });
}

/** Real session, a later user message with the previous exchange (Q1 turn relation, Q2 correction, S5 accepts). */
export function tagRealSessionTurn(input: { readonly sessionId: string; readonly previous: { readonly user: string; readonly assistant: string }; readonly message: string }): PublicBenchmarkState {
  return realSessionState("turn_relation", "phi-real-session-turn", `${input.sessionId}:turn`,
    { previous_turn: { user: input.previous.user, assistant: input.previous.assistant }, new_message: input.message });
}

/** Real session, the current user message alone (S1–S4 request facts). */
export function tagRealSessionMessage(input: { readonly sessionId: string; readonly message: string }): PublicBenchmarkState {
  return realSessionState("request_facts", "phi-real-session-message", `${input.sessionId}:message`, { message: input.message });
}

/** Real session, the first user message of a request (task-type recognition). */
export function tagRealSessionFirstTurn(input: { readonly sessionId: string; readonly text: string }): PublicBenchmarkState {
  return realSessionState("task_type", "phi-real-session-first-turn", `${input.sessionId}:first-user-turn`, { firstUserTurn: input.text });
}

/**
 * Any content without a dedicated builder (untagged input, SPEC §5 2026-10-10). The label is provenance only; the state is
 * redacted fail-closed and audited like real-session content. Never pass evaluation ground truth here.
 */
export function tagJevInput(input: { readonly state: JevStateValue; readonly label?: string; readonly itemId?: string; readonly purpose?: string }): PublicBenchmarkState {
  assertRealSessionJevEnabled();
  const label = typeof input.label === "string" && input.label.trim() !== "" ? input.label : UNTAGGED_SOURCE;
  const itemId = typeof input.itemId === "string" && input.itemId !== "" ? input.itemId : `untagged:${digestOf(input.state as never).slice(0, 23)}`;
  return mint({ source: label, itemId, state: input.state, ...(input.purpose === undefined ? {} : { purpose: input.purpose }) });
}

// ---------- real-use task-type check set (public dataset content) ----------

/** sha256 of eval/task-types/evalset-v1.jsonl (public first turns; see sources-v1.json). */
export const TASK_TYPE_EVALSET_SHA256 = "f82d39571804f6166ba42fb83d0c3bd7ad9ce001da9d0ae225c29fa177fb8426" as const;

/** Mint a Jev state for one item of the pinned task-type check set; refuses any other file or a changed file. */
export function tagTaskTypeEvalItem(input: { readonly setPath: string; readonly id: string; readonly field?: "firstUserTurn" | "message" }): PublicBenchmarkState {
  const raw = readFileSync(input.setPath, "utf8");
  if (sha256Hex(raw) !== TASK_TYPE_EVALSET_SHA256) throw new JevEgressRefused(`task-type eval set ${input.setPath} does not match the pinned sha256`);
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    const row = JSON.parse(line) as { id?: unknown; text?: unknown };
    if (row.id === input.id && typeof row.text === "string") return mint({ source: "task-type-evalset-v1", itemId: input.field === "message" ? `${input.id}:message` : input.id, state: input.field === "message" ? { message: row.text } : { firstUserTurn: row.text } });
  }
  throw new JevEgressRefused(`task-type eval item ${JSON.stringify(input.id)} not in the pinned set`);
}

/** sha256 of eval/task-types/evalset-v2.jsonl (taxonomy v2 recognition check; see sources-v2.json). */
export const TASK_TYPE_EVALSET_V2_SHA256 = "8e49d49c472a797ef7239b98fc8560c17071236d3599592988bed07bbd2573b6" as const;

/** Mint a Jev state for one item of the pinned v2 check set; refuses any other file or a changed file. */
export function tagTaskTypeEvalItemV2(input: { readonly setPath: string; readonly id: string }): PublicBenchmarkState {
  const raw = readFileSync(input.setPath, "utf8");
  if (sha256Hex(raw) !== TASK_TYPE_EVALSET_V2_SHA256) throw new JevEgressRefused(`task-type eval set v2 ${input.setPath} does not match the pinned sha256`);
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    const row = JSON.parse(line) as { id?: unknown; text?: unknown };
    if (row.id === input.id && typeof row.text === "string") return mint({ source: "task-type-evalset-v2", itemId: input.id, state: { firstUserTurn: row.text } });
  }
  throw new JevEgressRefused(`task-type eval v2 item ${JSON.stringify(input.id)} not in the pinned set`);
}

// ---------- RouterArena queries (public benchmark content; SPEC §5 benchmark rule, 2026-10-09) ----------

/**
 * sha256 of the official prepared prompt files (RouterArena 04c99fdb `prep_datasets.py` over HF rev a4a062ce). A file
 * whose bytes differ is refused, so only these public prompts can reach Jev through this source.
 */
export const ROUTERARENA_PROMPT_FILE_SHA256 = Object.freeze({
  sub_10: "96842944d14c981ef833e7cbcedb4bc1e2ce694d2433fe89b0706ab59f555a40",
  full: "2477938c5b0c0642e114d3a092f5811f0728f55231eb2174bc4f39fac32dc2ef",
  robustness: "e4ad97113a26e2b2ec17adb9c193bb20b54404efc1b65e4d2bcba72366b9ebda",
} as const);
export type RouterArenaSplit = keyof typeof ROUTERARENA_PROMPT_FILE_SHA256;

const routerArenaFiles = new Map<string, { readonly split: RouterArenaSplit; readonly byIndex: ReadonlyMap<string, string> }>();

/** Load + verify one pinned prompt file (cached per path for the process; the sha256 is checked on first load). */
function routerArenaPrompts(path: string, split: RouterArenaSplit): ReadonlyMap<string, string> {
  if (!Object.hasOwn(ROUTERARENA_PROMPT_FILE_SHA256, split)) throw new JevEgressRefused(`unknown RouterArena split ${JSON.stringify(split)}`);
  const key = `${split}\0${path}`;
  const hit = routerArenaFiles.get(key);
  if (hit !== undefined) return hit.byIndex;
  const raw = readFileSync(path, "utf8");
  if (sha256Hex(raw) !== ROUTERARENA_PROMPT_FILE_SHA256[split]) throw new JevEgressRefused(`RouterArena ${split} prompt file ${path} does not match the pinned sha256`);
  const rows = JSON.parse(raw) as unknown;
  if (!Array.isArray(rows)) throw new JevEgressRefused("RouterArena prompt file is not an array");
  const byIndex = new Map<string, string>();
  for (const r of rows as { "global index"?: unknown; prompt_formatted?: unknown }[]) {
    if (typeof r["global index"] === "string" && typeof r.prompt_formatted === "string") byIndex.set(r["global index"], r.prompt_formatted);
  }
  routerArenaFiles.set(key, Object.freeze({ split, byIndex }));
  return byIndex;
}

/**
 * Mint a Jev state for one RouterArena query: `{ firstUserTurn: <official formatted prompt> }` (the field the task-type
 * questions read). Refuses a file whose sha256 is not pinned for `split`, or an index not in it.
 */
export function tagRouterArenaQuery(input: { readonly promptsPath: string; readonly split: RouterArenaSplit; readonly globalIndex: string }): PublicBenchmarkState & { readonly state: { readonly firstUserTurn: string } } {
  const prompt = routerArenaPrompts(input.promptsPath, input.split).get(input.globalIndex);
  if (prompt === undefined) throw new JevEgressRefused(`RouterArena ${input.split} query ${JSON.stringify(input.globalIndex)} not in the pinned file`);
  return mint({ source: "routerarena-query", itemId: `${input.split}:${input.globalIndex}`, state: { firstUserTurn: prompt } }) as PublicBenchmarkState & { readonly state: { readonly firstUserTurn: string } };
}

// ---------- Jev new-questions screen (2026-10-09): WildChat turns and SWE run facts ----------

/** sha256 of eval/jev/new-questions/wildchat-turns-v1.jsonl (built by scripts/jev-newq-wildchat.py; public WildChat turns). */
export const WILDCHAT_TURNS_SHA256 = "dc135c0faf2a8d6fb74d7fcb7eda5b674a1bd05e6b5cef38b379658be7c883fd" as const;
export const WILDCHAT_TURNS_V2_SHA256 = "2fe476c90e1287c4e1c59882526f7a4ccc6b1946e212415b75ab808201439a92" as const;
/** Pinned WildChat sample digests → the source each one is minted under. */
const WILDCHAT_SAMPLE_SOURCES: ReadonlyMap<string, "wildchat-turns-v1" | "wildchat-turns-v2"> = new Map([[WILDCHAT_TURNS_SHA256, "wildchat-turns-v1"], [WILDCHAT_TURNS_V2_SHA256, "wildchat-turns-v2"]]);

/** Turn-relation state (Q1/Q2): the previous exchange and the new user message. */
export interface TurnRelationState {
  readonly previous_turn: { readonly user: string; readonly assistant: string };
  readonly new_message: string;
}
/** Request-traits state (Q3) and task-type state: one user message. */
export interface RequestTextState { readonly message: string }

const wildchatFiles = new Map<string, { readonly source: "wildchat-turns-v1" | "wildchat-turns-v2"; readonly rows: ReadonlyMap<string, Record<string, unknown>> }>();

function wildchatRows(setPath: string): { readonly source: "wildchat-turns-v1" | "wildchat-turns-v2"; readonly rows: ReadonlyMap<string, Record<string, unknown>> } {
  const hit = wildchatFiles.get(setPath);
  if (hit !== undefined) return hit;
  const raw = readFileSync(setPath, "utf8");
  const source = WILDCHAT_SAMPLE_SOURCES.get(sha256Hex(raw));
  if (source === undefined) throw new JevEgressRefused(`WildChat turn sample ${setPath} does not match a pinned sha256`);
  const rows = new Map<string, Record<string, unknown>>();
  for (const line of raw.split("\n")) if (line.trim() !== "") { const r = JSON.parse(line) as Record<string, unknown>; if (typeof r.id === "string") rows.set(r.id, r); }
  const out = { source, rows };
  wildchatFiles.set(setPath, out);
  return out;
}

/**
 * Mint a Jev state for one item of the pinned WildChat turn sample. Views:
 *  - `turn` (later turns only): `{previous_turn: {user, assistant}, new_message}`;
 *  - `message`: `{message}` (the item's user message; first turns for request traits);
 *  - `first_user` (later turns only): `{firstUserTurn}` = the conversation's first user message (task-type start analysis);
 *  - `new_turn_type` (later turns only): `{firstUserTurn: <the new message>}` (task-type L1 asked on the later turn).
 * Refuses a changed file, an unknown id, or a view that the item kind does not have.
 */
export function tagWildchatTurn(input: { readonly setPath: string; readonly id: string; readonly view: "turn" | "message" | "first_user" | "new_turn_type" }): PublicBenchmarkState {
  const { source, rows } = wildchatRows(input.setPath);
  const row = rows.get(input.id);
  if (row === undefined) throw new JevEgressRefused(`WildChat item ${JSON.stringify(input.id)} not in the pinned sample`);
  const str = (k: string): string => { const v = row[k]; if (typeof v !== "string" || v.trim() === "") throw new JevEgressRefused(`WildChat item ${input.id} has no ${k}`); return v; };
  const later = row.kind === "later_turn";
  const itemId = `${input.id}:${input.view}`;
  switch (input.view) {
    case "turn":
      if (!later) throw new JevEgressRefused("turn view needs a later turn");
      return mint({ source, itemId, state: { previous_turn: { user: str("prev_user"), assistant: str("prev_assistant") }, new_message: str("message") } });
    case "message":
      return mint({ source, itemId, state: { message: str("message") } });
    case "first_user":
      if (!later) throw new JevEgressRefused("first_user view needs a later turn");
      return mint({ source, itemId, state: { firstUserTurn: str("first_user") } });
    case "new_turn_type":
      if (!later) throw new JevEgressRefused("new_turn_type view needs a later turn");
      return mint({ source, itemId, state: { firstUserTurn: str("message") } });
    default:
      throw new JevEgressRefused(`unknown WildChat view ${JSON.stringify(input.view)}`);
  }
}

/** Projection limits of the SWE run-facts states (declared, not content inspection). */
export const SWEBENCH_RUN_FACT_LIMITS = Object.freeze({ issueChars: 6000, diffChars: 12_000, testCommandChars: 1000, testOutputChars: 3000, failureOutputChars: 2500, earlierFailures: 6, earlierErrorChars: 700, agentMessagesChars: 8000, agentMessageChars: 1500 });

/** Home-directory paths in tool output are replaced by `~` (defensive; the SWE repo is public, the host user is not). */
export const redactHomePaths = (text: string): string => text.replace(/\/(?:Users|home)\/[^/\s"'`]+/g, "~");

/** Test-like command for the covering-test fact: a test runner, or a python script / -c snippet that is not read-only. */
export const RUN_FACT_TEST_COMMAND = /\b(pytest|runtests\.py|unittest|tox|nox)\b|\bpython[\d.]*\s+(-m\s+\w+|-c\b|[\w./-]+\.py\b)/;

export interface SwebenchFinishFactsState {
  readonly issue: string;
  readonly diff: string;
  readonly new_files: readonly string[];
  /** Last test-like bash command after the last edit, with its exit code and output tail; null when none ran. */
  readonly test_after_last_edit: { readonly command: string; readonly exit_code: number | null; readonly output: string } | null;
}
export interface SwebenchSameErrorState {
  readonly newest_failure: { readonly step: number; readonly command: string; readonly output: string };
  readonly earlier_failures: readonly { readonly step: number; readonly command: string; readonly error: string }[];
}
export interface SwebenchRootCauseState {
  readonly issue: string;
  readonly steps_so_far: number;
  readonly agent_messages: readonly { readonly step: number; readonly text: string }[];
}

type RunFactView = "finish" | "same_error" | "root_cause" | "step_merged";

function stepCommandText(call: { readonly name: string; readonly args: unknown }): string {
  const cmd = (call.args as { command?: unknown } | null)?.command;
  if (call.name === "bash" && typeof cmd === "string") return cmd;
  return `${call.name} ${JSON.stringify(call.args ?? null)}`;
}

/**
 * SWE run-facts states for THIS SWE cell (same source and cell marker as the step-facts builder; refused in an AppWorld
 * cell for `finish`, which needs the workspace diff):
 *  - `finish`: pinned issue, workspace diff (from `git`, never passed in), new files, and the last test-like command
 *    after the last edit (Q4 covering test, Q5 diff touches issue target);
 *  - `same_error`: the newest settled step (must show a rule failure) and up to 6 earlier failing steps (Q6);
 *  - `root_cause`: issue, and the agent's own text so far, newest kept within budget (Q7);
 *  - `step_merged`: the step-facts state plus the `same_error` fields (when the newest step failed) and `agent_messages`
 *    (batching check against the existing step-facts batch).
 * Rule failures come from swe-step-context.ts (`ruleStepFailure`). Every text field is home-path redacted.
 */
export function tagSwebenchRunFacts(input: {
  readonly branch: readonly unknown[];
  readonly view: RunFactView;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly git?: GitRunner;
}): PublicBenchmarkState {
  const cell = codingCellFromEnv(input.env);
  const L = SWEBENCH_RUN_FACT_LIMITS;
  const messages = sweStepMessages(input.branch).map((m) => ({ ...m, content: redactHomePaths(m.content) }));
  const steps = settledStepsFrom(messages).filter((s) => s.calls.every((c) => c.isError !== null));
  const r = (t: string) => redactHomePaths(t);
  const issue = clip(cell.issue, L.issueChars);
  const failing = (s: (typeof steps)[number]) => ruleStepFailure(s).kind !== "none";
  const failureOf = (s: (typeof steps)[number]) => s.calls.find((c) => ruleFailureOf(c).kind !== "none") ?? s.calls[0]!;
  const agentMessages = (): SwebenchRootCauseState["agent_messages"] => {
    const out: { step: number; text: string }[] = [];
    let chars = 0;
    for (const s of [...steps].reverse()) {
      const t = s.text.trim();
      if (t === "") continue;
      const c = clip(r(t), L.agentMessageChars);
      if (out.length > 0 && chars + c.length > L.agentMessagesChars) break;
      out.unshift({ step: s.index, text: c });
      chars += c.length;
    }
    const final = messages.findLast((m) => m.role === "assistant");
    void final;
    return out;
  };
  const sameError = (): SwebenchSameErrorState => {
    const last = steps.at(-1);
    if (last === undefined || !failing(last)) throw new JevEgressRefused("newest settled step shows no rule failure");
    const earlier = steps.slice(0, -1).filter(failing).slice(-L.earlierFailures);
    if (earlier.length === 0) throw new JevEgressRefused("no earlier failing step");
    const f = failureOf(last);
    return {
      newest_failure: { step: last.index, command: clip(r(stepCommandText(f)), L.testCommandChars), output: clipTail(r(f.output ?? ""), L.failureOutputChars) },
      earlier_failures: earlier.map((s) => { const c = failureOf(s); return { step: s.index, command: clip(r(stepCommandText(c)), 400), error: clipTail(r(c.output ?? ""), L.earlierErrorChars) }; }),
    };
  };
  let state: JevStateValue;
  if (input.view === "finish") {
    if (cell.benchmark === "appworld") throw new JevEgressRefused("AppWorld cells have no workspace diff");
    const sc = swebenchCellFromEnv(input.env);
    const git = input.git ?? defaultGit;
    const diff = git(sc.workspace, ["-c", "core.fileMode=false", "diff", "--no-color", "--no-ext-diff", "HEAD"]);
    const newFiles = git(sc.workspace, ["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean).sort();
    let lastEdit = -1;
    steps.forEach((s, i) => { if (s.calls.some(isEditCall)) lastEdit = i; });
    let test: SwebenchFinishFactsState["test_after_last_edit"] = null;
    for (const s of steps.slice(lastEdit + 1)) for (const c of s.calls) {
      const cmd = (c.args as { command?: unknown } | null)?.command;
      if (c.name === "bash" && typeof cmd === "string" && RUN_FACT_TEST_COMMAND.test(cmd) && !isEditCall(c)) {
        test = { command: clip(r(cmd), L.testCommandChars), exit_code: exitCodeOf(c), output: clipTail(r(c.output ?? ""), L.testOutputChars) };
      }
    }
    const s: SwebenchFinishFactsState = { issue, diff: clip(r(diff), L.diffChars), new_files: newFiles.slice(0, 50).map(r), test_after_last_edit: test };
    state = s as unknown as JevStateValue;
  } else if (input.view === "same_error") {
    state = sameError() as unknown as JevStateValue;
  } else if (input.view === "root_cause") {
    if (steps.length === 0) throw new JevEgressRefused("no settled step");
    const s: SwebenchRootCauseState = { issue, steps_so_far: steps.length, agent_messages: agentMessages() };
    state = s as unknown as JevStateValue;
  } else if (input.view === "step_merged") {
    const base = tagSwebenchStepFacts({ branch: input.branch, ...(input.env === undefined ? {} : { env: input.env }) }).state as unknown as Record<string, JevStateValue>;
    const last = steps.at(-1);
    const se = last !== undefined && failing(last) && steps.slice(0, -1).some(failing) ? sameError() : null;
    state = JSON.parse(JSON.stringify({ ...base, issue, transcript: JSON.parse(r(JSON.stringify(base.transcript))), step_result: JSON.parse(r(JSON.stringify(base.step_result))), ...(se === null ? {} : se), agent_messages: agentMessages() })) as JevStateValue;
  } else {
    throw new JevEgressRefused(`unknown run-facts view ${JSON.stringify(input.view)}`);
  }
  const lastIndex = steps.at(-1)?.index ?? 0;
  return mint({ source: cell.liveSource, itemId: `${cell.id}:runfacts-${input.view}#${lastIndex}`, state });
}
