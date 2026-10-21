/**
 * OWNER: error-signals builder (docs/spec/router-v5.md module `error-signals`, tasks/router-v5-todo.md Task 10).
 *
 * Pure trigger over visible tool results: Switchyard's stage-router inputs (docs/research/2026-10-05-switchyard-deep-dive.md §1)
 * scored by the existing port (src/optimization/continuity/stage.ts `decideStage`, revision switchyard-stage-transparent/v1),
 * plus Switchyard #637's fresh-evidence streak (docs/research/2026-10-07-research-oss-routers.md): a flag needs
 * `confirmations` consecutive high readings, each backed by a fresh failure of the same category.
 *
 * Behind a switch: only workloads in `params.enabledWorkloads` (BFCL, filecase, coding) are scored; every other workload,
 * τ² included, returns `off` and leaves the state untouched.
 *
 * Call sites:
 * - BFCL: eval/bfcl/bfcl-cell.mjs arm `error-signals` (runner-owned RPC loop; switches with RPC set_model/set_thinking_level).
 * - Phi extension (not wired; extensions/experimental-continuation-gate.ts is a serialized shared file): on each settled
 *   tool result call `stepErrorSignalArm(arm, observation, semantics)`; on `decision.kind === "escalate"` apply
 *   `decision.to` exactly as `escalateHeldBatch` applies a ladder escalation. Call `noteUserMessage` on each user prompt.
 *
 * Declared deviations from Switchyard (each is a parameter or a documented proxy, not a silent change):
 * - Override (critical severity or repeated fingerprint) is attribution-free, as Switchyard does; stage.ts's own override
 *   needs a model-attributed error, so it is bypassed by passing no raw errors and applying Switchyard's rule here.
 * - `turn_depth` is a message-count proxy: 1 per user message + 2 per tool result (assistant call + result).
 * - Shell-command classification is not ported (no shell tools on BFCL/filecase); unlisted tools are `unknown`.
 * - `classify_text` extras (compiler diagnostics, runtime exceptions, panics, patch failures) are approximated by the
 *   patterns in HARD_EXTRA_PATTERNS; exact upstream lines were not available.
 * - A semantics table may name a structured error field (BFCL backends answer `{"error": "..."}` without a failure flag);
 *   such a result is treated like an explicit failure flag (floor HARD).
 */

import type { ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { decideStage, emptyStageHold, type StageDimensions, type StageHoldState } from "../optimization/continuity/stage.ts";
import { isReadOnlyCommand, lastSegment } from "../layers/jev/swe-step-context.ts";
import { initialLadderState, stepLadder } from "./ladder.ts";
import { type ActionPool, DEFAULT_ESCALATION_PLAN, GATE_CHECKS, type EscalationPlan, type GateVerdict, type LadderDecision, type LadderState } from "./types.ts";

export const ERROR_SIGNALS_REVISION = "error-signals/switchyard-stage-v1" as const;

// ---------------------------------------------------------------- params

export interface ErrorSignalParams {
  readonly enabledWorkloads: readonly string[];
  /** Switchyard `recent_turn_window` of the DeepSWE profile (5), counted in tool results/calls. */
  readonly windowResults: number;
  /** Half-width on the (0,1) display transform; 0.25 = Switchyard `confidence_threshold` 0.5. */
  readonly ambiguityHalfWidth: number;
  readonly capableHoldInvocations: number;
  /** Consecutive fresh same-category high readings needed to flag (#637 escalation `confirmations = 2`). */
  readonly confirmations: number;
  /** Switchyard STALL_MIN_TURN_DEPTH. */
  readonly stallMinDepthMessages: number;
  /** Explicit failure flag (or structured error field) floor: Switchyard HARD. */
  readonly flaggedErrorSeverityFloor: number;
  /**
   * Additive (Switchyard #906/#949/#951, 2026-10-07..09; absent = off, the original behaviour): a missing-file read is
   * not a failure; a read-only shell command's output (cat/grep/sed -n/…; `ToolResultObservation.command`) is content and
   * is not scanned (a grep with no match is not a failure); an empty non-error output does not consume a window slot.
   */
  readonly contentAware?: boolean;
}

export const DEFAULT_ERROR_SIGNAL_PARAMS: ErrorSignalParams = Object.freeze({
  enabledWorkloads: Object.freeze(["bfcl-multi-turn", "filecase", "coding"]),
  windowResults: 5,
  ambiguityHalfWidth: 0.25,
  capableHoldInvocations: 2,
  confirmations: 2,
  stallMinDepthMessages: 8,
  flaggedErrorSeverityFloor: 0.7,
});

// ---------------------------------------------------------------- severity (Switchyard util/tool_signals.rs)

export const SEVERITY_SOFT = 0.3;
export const SEVERITY_HARD = 0.7;
export const SEVERITY_CRITICAL = 1.0;

const CRITICAL_PATTERNS = ["out of memory", "memoryerror", "cannot allocate memory"];
const HARD_PATTERNS = [
  "connection refused", "connectionrefusederror", "econnrefused",
  "traceback (most recent call last)",
  "modulenotfounderror:", "importerror:", "no module named ",
  "command not found", "not found\n", "/usr/bin/env: ",
  "assertionerror",
  "valueerror:",
  "syntaxerror:",
  "timed out", "timeouterror", "timeout expired", "deadline exceeded",
  "filenotfounderror:", "no such file or directory", "file does not exist",
];
const SOFT_PATTERNS = ["returned non-zero"];
/** Approximation of classify_text's HARD extras: compiler diagnostics, runtime exceptions, panics, patch failures. */
const HARD_EXTRA_PATTERNS = [/^error(\[[a-z0-9]+\])?: /m, /\b[a-z]*(error|exception): /, /\bpanicked at\b/, /\bpatch (failed|does not apply)\b/, /\bhunk #\d+ failed\b/];
const SOFT_EXTRA_PATTERNS = [/\bexit (code|status):? *[1-9]\d*\b/];

export interface TextClassification {
  readonly severity: number;
  /** First line carrying a matched pattern (else the first non-empty line); null when nothing matched. */
  readonly diagnosticLine: string | null;
}

export function classifyResultText(text: string): TextClassification {
  const lower = text.toLowerCase();
  const lines = lower.split("\n");
  const lineFor = (hit: (line: string) => boolean): string => lines.find((l) => hit(`${l}\n`)) ?? lines.find((l) => l.trim() !== "") ?? "";
  const literal = (patterns: readonly string[]) => patterns.find((p) => lower.includes(p));
  const critical = literal(CRITICAL_PATTERNS);
  if (critical !== undefined) return { severity: SEVERITY_CRITICAL, diagnosticLine: lineFor((l) => l.includes(critical)) };
  const hard = literal(HARD_PATTERNS);
  if (hard !== undefined) return { severity: SEVERITY_HARD, diagnosticLine: lineFor((l) => l.includes(hard.replace("\n", "")) || l.includes(hard)) };
  const hardRe = HARD_EXTRA_PATTERNS.find((re) => re.test(lower));
  if (hardRe !== undefined) return { severity: SEVERITY_HARD, diagnosticLine: lineFor((l) => hardRe.test(l)) };
  const soft = literal(SOFT_PATTERNS);
  if (soft !== undefined) return { severity: SEVERITY_SOFT, diagnosticLine: lineFor((l) => l.includes(soft)) };
  const softRe = SOFT_EXTRA_PATTERNS.find((re) => re.test(lower));
  if (softRe !== undefined) return { severity: SEVERITY_SOFT, diagnosticLine: lineFor((l) => softRe.test(l)) };
  return { severity: 0, diagnosticLine: null };
}

/**
 * Switchyard `failure_fingerprint`: first diagnostic line, lower-cased, volatile paths and numbers normalised.
 * Only HARD+ (or explicitly flagged) failures have one.
 */
export function failureFingerprint(diagnostic: string, severity: number): string | null {
  if (severity < SEVERITY_HARD) return null;
  const line = diagnostic.toLowerCase().split("\n").find((l) => l.trim() !== "") ?? "";
  return line
    .replace(/(?:[a-z]:)?(?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.-]*/g, "<path>")
    .replace(/\b0x[0-9a-f]+\b/g, "<hex>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------- tool semantics

export type ToolCallClass = "observe" | "mutate" | "plan" | "new" | "unknown";

export interface ErrorSignalSemantics {
  readonly id: string;
  /** Workload id checked against `params.enabledWorkloads` (the switch). */
  readonly workload: string;
  /** Route-scoped exact names; cannot override the Switchyard built-ins. */
  readonly classes: Readonly<Record<string, Exclude<ToolCallClass, "unknown">>>;
  /** JSON object key whose string value marks a tool-declared failure (BFCL: "error"); null = none. */
  readonly structuredErrorField: string | null;
  readonly digest: string;
}

const BUILTIN_CLASSES: Readonly<Record<string, Exclude<ToolCallClass, "unknown">>> = Object.freeze({
  ...Object.fromEntries(["write", "create_file", "new_file", "write_file"].map((n) => [n, "mutate"] as const)),
  ...Object.fromEntries(["edit", "multiedit", "notebookedit", "str_replace", "str_replace_based_edit_tool", "apply_patch", "text_editor", "patch"].map((n) => [n, "mutate"] as const)),
  ...Object.fromEntries(["read", "view", "read_file", "search_files", "glob", "grep", "find", "ls"].map((n) => [n, "observe"] as const)),
  ...Object.fromEntries(["todowrite", "todo_write", "todo", "update_plan", "todo_list"].map((n) => [n, "plan"] as const)),
});

export function toolClassOf(semantics: ErrorSignalSemantics, name: string): ToolCallClass {
  const key = name.toLowerCase();
  if (Object.hasOwn(BUILTIN_CLASSES, key)) return BUILTIN_CLASSES[key]!;
  return Object.hasOwn(semantics.classes, name) ? semantics.classes[name]! : "unknown";
}

function semantics(id: string, workload: string, classes: Record<string, Exclude<ToolCallClass, "unknown">>, structuredErrorField: string | null): ErrorSignalSemantics {
  const frozen = Object.freeze({ ...classes });
  return Object.freeze({ id, workload, classes: frozen, structuredErrorField, digest: digestOf({ id, workload, classes: frozen, structuredErrorField }) });
}

/** From eval/bfcl/bfcl-tool-effects-v1.json: read/pure/navigate → observe, write → mutate. Fails closed on another schema. */
export function bfclErrorSignalSemantics(effects: unknown): ErrorSignalSemantics {
  const table = effects as { schema?: unknown; revision?: unknown; classes?: Record<string, Record<string, unknown>> };
  if (table?.schema !== "phi-router-bfcl-tool-effects/v1" || typeof table.classes !== "object" || table.classes === null) {
    throw new Error("BFCL tool effects: unexpected schema");
  }
  const classes: Record<string, Exclude<ToolCallClass, "unknown">> = {};
  for (const kinds of Object.values(table.classes)) {
    for (const [kind, names] of Object.entries(kinds)) {
      const cls = kind === "write" ? "mutate" : kind === "read" || kind === "pure" || kind === "navigate" ? "observe" : null;
      if (cls === null || !Array.isArray(names)) throw new Error(`BFCL tool effects: unknown kind ${kind}`);
      for (const name of names) classes[String(name)] = cls;
    }
  }
  return semantics(`bfcl/${String(table.revision)}`, "bfcl-multi-turn", classes, "error");
}

/** Filecase runs only read/ls/grep/find, all Switchyard built-in reads. */
export function filecaseErrorSignalSemantics(): ErrorSignalSemantics {
  return semantics("filecase/v1", "filecase", {}, null);
}

/**
 * Coding workloads (SWE-bench and other repository tasks on Phi's built-in tools): Switchyard's built-in classes cover
 * read/edit/write/grep/find/ls; `bash` stays `unknown` (shell-command classification is not ported). Both labels score as
 * workload "coding" (in DEFAULT_ERROR_SIGNAL_PARAMS.enabledWorkloads); the id keeps the label.
 */
export function codingErrorSignalSemantics(label: "coding" | "swebench" | "appworld" = "coding"): ErrorSignalSemantics {
  return semantics(`${label}/v1`, "coding", {}, null);
}

/** Error-signal semantics for a workload type label, or null when the type is not a visible-error workload. */
export function errorSignalSemanticsForType(type: string, bfclEffects?: () => unknown): ErrorSignalSemantics | null {
  if (type === "coding" || type === "swebench" || type === "appworld") return codingErrorSignalSemantics(type);
  if (type === "filecase") return filecaseErrorSignalSemantics();
  if (type === "bfcl-multi-turn" && bfclEffects !== undefined) return bfclErrorSignalSemantics(bfclEffects());
  return null;
}

/**
 * Router-v5 handoff note for an error-signal escalation. Nothing is held (every call above executed), so this is not
 * the held-batch note (handoff.ts requires a held action); it is appended as a steer with its own custom type.
 */
export const ERROR_SIGNAL_NOTE_CUSTOM_TYPE = "phi-router.v41.error-signal-note.v1" as const;

export function buildErrorSignalNote(flag: Extract<ErrorSignalVerdict, { kind: "flag" }>, from: ExactAction, to: ExactAction): { readonly content: string; readonly digest: string } {
  const spec = (a: ExactAction) => `${a.providerId}/${a.modelId}@${a.effort}`;
  const why = flag.category === "critical_error" ? "a critical error (out of memory or similar)"
    : flag.category === "repeated_failure" ? "the same failure repeating"
    : "errors persisting without progress";
  const lines = [
    `[Router handoff note ${ERROR_SIGNAL_NOTE_CUSTOM_TYPE}: appended context for the model now handling this conversation; the conversation above is unchanged.]`,
    `The model changed from ${spec(from)} to ${spec(to)} because recent tool results show ${why} (${flag.streak} consecutive fresh readings).`,
    "Every tool call above was executed; its result is in the conversation. Nothing was held or undone.",
    ...(flag.reading.newestFingerprint === null ? [] : [`Latest failure (normalized): ${flag.reading.newestFingerprint.slice(0, 300)}`]),
    "Next: diagnose the cause from the tool output before retrying the same approach.",
  ];
  const content = lines.join("\n");
  return Object.freeze({ content, digest: digestOf({ kind: ERROR_SIGNAL_NOTE_CUSTOM_TYPE, content }) });
}

/** τ² domains (deep-dive §4 observe/mutate lists). The workload is outside the switch by default: always `off`. */
export function tau2ErrorSignalSemantics(domain: "retail" | "airline" | "telecom"): ErrorSignalSemantics {
  const observe = ["get_user_details", "get_order_details", "get_product_details", "list_all_product_types", "find_user_id_by_email",
    "find_user_id_by_name_zip", "get_reservation_details", "search_direct_flight", "search_onestop_flight", "get_flight_status", "list_all_airports"];
  const mutate = ["cancel_pending_order", "modify_pending_order_items", "modify_pending_order_address", "modify_pending_order_payment",
    "return_delivered_order_items", "exchange_delivered_order_items", "modify_user_address", "book_reservation", "cancel_reservation",
    "update_reservation_flights", "update_reservation_baggages", "update_reservation_passengers", "send_certificate"];
  return semantics(`tau2-${domain}/deep-dive-v1`, `tau2-${domain}`,
    Object.fromEntries([...observe.map((n) => [n, "observe"] as const), ...mutate.map((n) => [n, "mutate"] as const)]), null);
}

// ---------------------------------------------------------------- state and step

export interface ToolResultObservation {
  readonly toolCallId: string | null;
  readonly name: string;
  readonly isError: boolean;
  readonly content: string;
  /** Additive: the bash command that produced the result (used only with params.contentAware). */
  readonly command?: string;
}

/** Same as the defaults plus the Switchyard #906/#949/#951 content-aware refinements. */
export const CONTENT_AWARE_ERROR_SIGNAL_PARAMS: ErrorSignalParams = Object.freeze({ ...DEFAULT_ERROR_SIGNAL_PARAMS, contentAware: true });

const MISSING_FILE_TEXT = /no such file or directory|file not found|does not exist|cannot access|filenotfounderror/i;

/** contentAware: severity 0 for content (read-only command / read tool) and missing-file reads; null = classify as usual. */
function contentAwareExempt(result: ToolResultObservation): boolean {
  const readOnly = result.command !== undefined && isReadOnlyCommand(result.command);
  const readTool = result.name === "read";
  if (!readOnly && !readTool) return false;
  if (!result.isError) return true;
  if (MISSING_FILE_TEXT.test(result.content)) return true;
  // grep/rg with no match exits 1 with no output.
  return readOnly && /^(grep|egrep|fgrep|rg|ag)\b/.test(lastSegment(result.command!)) && /exited with code 1\b/.test(result.content) && result.content.replace(/Command exited with code 1/, "").trim() === "";
}

interface WindowEntry {
  readonly toolCallId: string | null;
  readonly name: string;
  readonly cls: ToolCallClass;
  readonly severity: number;
  readonly fingerprint: string | null;
}

export const ERROR_SIGNAL_CATEGORIES = ["critical_error", "repeated_failure", "error_stall"] as const;
export type ErrorSignalCategory = (typeof ERROR_SIGNAL_CATEGORIES)[number];

export interface ErrorSignalState {
  readonly window: readonly WindowEntry[];
  readonly depthMessages: number;
  readonly results: number;
  readonly hold: StageHoldState;
  readonly streak: { readonly category: ErrorSignalCategory | null; readonly count: number };
  readonly fired: boolean;
}

export function initialErrorSignalState(): ErrorSignalState {
  return Object.freeze({ window: Object.freeze([]), depthMessages: 0, results: 0, hold: emptyStageHold(), streak: Object.freeze({ category: null, count: 0 }), fired: false });
}

/** Count a user message toward `turn_depth`. */
export function noteUserMessage(state: ErrorSignalState): ErrorSignalState {
  return Object.freeze({ ...state, depthMessages: state.depthMessages + 1 });
}

export interface ErrorSignalReading {
  readonly revision: typeof ERROR_SIGNALS_REVISION;
  readonly resultIndex: number;
  readonly dimensions: StageDimensions;
  readonly displayValue: number;
  readonly repeatedFailure: boolean;
  readonly stageDecision: "efficient" | "capable" | "abstain";
  readonly stageSource: string;
  /** Capable by Switchyard override (critical / repeated fingerprint) or by dimensions; a hold is never high. */
  readonly high: boolean;
  readonly category: ErrorSignalCategory | null;
  /** The newest result is itself a failure that supports `category`. */
  readonly fresh: boolean;
  readonly newestSeverity: number;
  readonly newestFingerprint: string | null;
}

export type ErrorSignalVerdict =
  | { readonly kind: "off"; readonly reason: "workload_not_enabled" }
  | { readonly kind: "quiet"; readonly reading: ErrorSignalReading }
  /** Already fired in this state's scope; readings continue for the log, never a second flag. */
  | { readonly kind: "latched"; readonly reading: ErrorSignalReading }
  | { readonly kind: "flag"; readonly category: ErrorSignalCategory; readonly streak: number; readonly reading: ErrorSignalReading; readonly toolCallId: string | null };

function observe(result: ToolResultObservation, sem: ErrorSignalSemantics, params: ErrorSignalParams): WindowEntry {
  if (params.contentAware === true && contentAwareExempt(result)) return { toolCallId: result.toolCallId, name: result.name, cls: toolClassOf(sem, result.name), severity: 0, fingerprint: null };
  let text = result.content;
  let declared = result.isError;
  if (sem.structuredErrorField !== null) {
    try {
      const parsed: unknown = JSON.parse(result.content);
      const value = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>)[sem.structuredErrorField] : undefined;
      if (typeof value === "string") { declared = true; text = value; }
    } catch { /* not JSON: plain text */ }
  }
  const classified = classifyResultText(text);
  const severity = declared ? Math.max(classified.severity, params.flaggedErrorSeverityFloor) : classified.severity;
  const diagnostic = classified.diagnosticLine ?? text;
  return { toolCallId: result.toolCallId, name: result.name, cls: toolClassOf(sem, result.name), severity, fingerprint: failureFingerprint(diagnostic, severity) };
}

export function stepErrorSignals(
  state: ErrorSignalState,
  result: ToolResultObservation,
  sem: ErrorSignalSemantics,
  params: ErrorSignalParams = DEFAULT_ERROR_SIGNAL_PARAMS,
): { readonly state: ErrorSignalState; readonly verdict: ErrorSignalVerdict } {
  if (!params.enabledWorkloads.includes(sem.workload)) return { state, verdict: Object.freeze({ kind: "off", reason: "workload_not_enabled" }) };
  const entry = observe(result, sem, params);
  // contentAware: an empty non-error output carries no evidence and does not push older results out of the window.
  const skip = params.contentAware === true && !result.isError && result.content.trim() === "";
  const window = skip ? state.window : Object.freeze([...state.window, entry].slice(-params.windowResults));
  const depthMessages = state.depthMessages + 2;
  const count = (cls: ToolCallClass) => window.filter((e) => e.cls === cls).length;
  const writes = count("mutate");
  const reads = count("observe");
  const plans = count("plan");
  const news = count("new");
  const ops = writes + reads + plans;
  const deep = depthMessages >= params.stallMinDepthMessages;
  const noProduction = writes === 0;
  const investigating = reads >= 1 || plans >= 1;
  const severity = Math.min(1, Math.max(0, ...window.map((e) => e.severity)));
  const dimensions: StageDimensions = Object.freeze({
    severity,
    spinning: deep && noProduction && !investigating && news === 0 ? 1 : 0,
    exploring: deep && noProduction && investigating && news === 0 ? 1 : 0,
    productionIntensity: ops === 0 ? 0 : writes / ops,
  });
  const fingerprints = window.map((e) => e.fingerprint).filter((f): f is string => f !== null);
  const repeatedFailure = fingerprints.some((f, i) => fingerprints.indexOf(f) !== i);
  const stage = decideStage(
    { agentId: null, dimensions, errors: [], repeatedFailures: 0, compaction: false, cleanPassingTest: false, hasToolSignals: true },
    state.hold,
    { ambiguityHalfWidth: params.ambiguityHalfWidth, capableHoldInvocations: params.capableHoldInvocations },
  );
  const critical = severity >= SEVERITY_CRITICAL;
  const byDimensions = stage.decision === "capable" && stage.source === "dimensions";
  const category: ErrorSignalCategory | null = critical ? "critical_error" : repeatedFailure ? "repeated_failure" : byDimensions ? "error_stall" : null;
  const high = category !== null;
  const priorFingerprints = window.slice(0, -1).map((e) => e.fingerprint);
  const fresh = category === "critical_error" ? entry.severity >= SEVERITY_CRITICAL
    : category === "repeated_failure" ? entry.fingerprint !== null && priorFingerprints.includes(entry.fingerprint)
    : category === "error_stall" ? entry.severity >= SEVERITY_HARD
    : false;
  // Switchyard hold: set by override/dimensions, consumed by later invocations (kept for the reading only).
  const hold = high && !byDimensions ? { agentId: null, remaining: params.capableHoldInvocations } : stage.nextHold;
  const streak = !high ? { category: null, count: 0 }
    : !fresh ? state.streak
    : state.streak.category === category ? { category, count: state.streak.count + 1 } : { category, count: 1 };
  const reading: ErrorSignalReading = Object.freeze({
    revision: ERROR_SIGNALS_REVISION, resultIndex: state.results + 1, dimensions, displayValue: stage.heuristic.displayValue, repeatedFailure,
    stageDecision: stage.decision, stageSource: stage.source, high, category, fresh, newestSeverity: entry.severity, newestFingerprint: entry.fingerprint,
  });
  const fires = !state.fired && high && fresh && streak.count >= params.confirmations;
  const next: ErrorSignalState = Object.freeze({ window, depthMessages, results: state.results + 1, hold, streak: Object.freeze(streak), fired: state.fired || fires });
  const verdict: ErrorSignalVerdict = fires && category !== null
    ? Object.freeze({ kind: "flag", category, streak: streak.count, reading, toolCallId: result.toolCallId })
    : Object.freeze({ kind: state.fired ? "latched" : "quiet", reading });
  return { state: next, verdict };
}

// ---------------------------------------------------------------- ladder hookup

/**
 * Ladder-ready GateVerdict: source "error_signal", check "error_signal", class "visible_error" (GATE_CHECKS). With
 * DEFAULT_ESCALATION_PLAN that targets opus@medium; at or above target stepLadder executes (never stops the task).
 */
export function ladderVerdictFor(flag: Extract<ErrorSignalVerdict, { kind: "flag" }>, heldToolCallIds: readonly string[], params: ErrorSignalParams = DEFAULT_ERROR_SIGNAL_PARAMS): GateVerdict {
  const r = flag.reading;
  const spec = GATE_CHECKS.error_signal;
  return Object.freeze({
    kind: "flag",
    failureClass: spec.failureClass,
    source: "error_signal",
    evidence: Object.freeze({
      checkId: spec.id,
      checkVersion: ERROR_SIGNALS_REVISION,
      heldToolCallIds: Object.freeze([...heldToolCallIds]),
      score: r.displayValue,
      threshold: 0.5 + params.ambiguityHalfWidth,
      fields: Object.freeze({
        category: flag.category, streak: flag.streak, resultIndex: r.resultIndex,
        severity: r.dimensions.severity, spinning: r.dimensions.spinning, exploring: r.dimensions.exploring,
        productionIntensity: r.dimensions.productionIntensity, repeatedFailure: r.repeatedFailure, fingerprint: r.newestFingerprint,
      }),
    }),
  });
}

export interface ErrorSignalArm {
  readonly signals: ErrorSignalState;
  readonly ladder: LadderState;
  readonly current: ExactAction;
}

export function initialErrorSignalArm(requestKey: string, start: ExactAction): ErrorSignalArm {
  return Object.freeze({ signals: initialErrorSignalState(), ladder: initialLadderState(requestKey), current: start });
}

/**
 * One settled tool result → trigger → ladder. `decision` is null unless the trigger flagged. On `escalate` the caller
 * applies `decision.to`; `arm.current` already reflects it (the caller records whether the runtime applied it).
 */
export function stepErrorSignalArm(
  arm: ErrorSignalArm,
  result: ToolResultObservation,
  sem: ErrorSignalSemantics,
  params: ErrorSignalParams = DEFAULT_ERROR_SIGNAL_PARAMS,
  plan: EscalationPlan = DEFAULT_ESCALATION_PLAN,
  /** Additive (router v6): rank by params.pool like every other trigger; absent = legacy tier order (v5 arms unchanged). */
  pool?: ActionPool,
  /** Router v6 (§v6.6 effort first); see ladder.ts stepLadder. */
  ladderOpts?: { readonly effortFirstUp?: boolean; readonly tierChain?: boolean },
): { readonly arm: ErrorSignalArm; readonly verdict: ErrorSignalVerdict; readonly decision: LadderDecision | null } {
  const step = stepErrorSignals(arm.signals, result, sem, params);
  if (step.verdict.kind !== "flag") return { arm: Object.freeze({ ...arm, signals: step.state }), verdict: step.verdict, decision: null };
  const ladder = stepLadder(arm.ladder, ladderVerdictFor(step.verdict, result.toolCallId === null ? [] : [result.toolCallId], params), arm.current, plan, pool, ladderOpts);
  const current = ladder.decision.kind === "escalate" ? ladder.decision.to : arm.current;
  return { arm: Object.freeze({ signals: step.state, ladder: ladder.state, current }), verdict: step.verdict, decision: ladder.decision };
}
