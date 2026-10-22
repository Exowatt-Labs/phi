/**
 * OWNER: outcome proxies — extension-facing adapter (router v6 §v6.9, §v6.12). A small stateful tracker that the
 * extension feeds from Phi events; it keeps only redacted observations in memory and emits `outcome_proxy` decision-log
 * rows once a request's reaction is settled (next user input or session end) and once a task ends.
 * NOT wired into any extension here; HOOK SPEC below is the contract for the integrator.
 *
 * HOOK SPEC (verified against Phi 0.83.0-exo.65 docs/extensions.md; every hook is observe-only — no handler returns a
 * value, blocks, or mutates input; all handlers are wrapped so a tracker error never reaches the session):
 *
 * | Phi event                     | tracker call                                   | notes |
 * |-------------------------------|------------------------------------------------|-------|
 * | `input`                       | `onInput({text, source, streamingBehavior}, keys, now)` | after the router's own new-task / follow-up resolution (§v6.10.2) gives `requestKey` and `taskKey`. Ignore `source === "extension"` (router-injected). Returns any rows now final. `text` is dropped unless `textCues` is on. |
 * | `tool_call`                   | `onToolCall({toolCallId, toolName, input}, requestKey, now)` | reads `input.path` (edit/write) and `input.command` (bash). |
 * | `tool_result`                 | `onToolResult({toolCallId, toolName, isError, content, details}, requestKey, now)` | bash exit code from Phi's `Command exited with code N` trailer; edit line ranges from `details.diff` hunks when present. |
 * | `message_end` (assistant)     | `onAssistantEnd({stopReason, content}, requestKey, now)` | keeps the LAST stopReason of the request and whether it contained a code fence. |
 * | `agent_settled`               | `onSettled(requestKey, now)`                   | marks the request answered; later user events count as reactions. |
 * | `user_bash`                   | `onUserBash(command, result, now)`             | `user_bash` itself carries no exit code: wrap `createLocalBashOperations().exec` (documented Option 2) to observe it, else pass `null`. |
 * | `model_select`                | `onActionSelect(source, fromRank, toRank, now)`| ranks = position in the declared catalogue cost order; `restore` is ignored. |
 * | `thinking_level_select`       | `onActionSelect("set", fromRank, toRank, now)` | effort rank (off < minimal < low < medium < high < xhigh). Skip the select the router itself applied. |
 * | `session_tree`                | `onRewind(now)`                                | navigation to an earlier leaf = the user rewound. |
 * | `session_compact`             | `onCompaction(now)`                            | |
 * | `session_shutdown`            | `onShutdown(reason, now)`                      | returns the remaining final rows (abandonment + task rows). |
 * | (next `input`, optional)      | `onWorkspaceEdits([{path, lines}], now)`       | non-agent edits since the last settle, e.g. `git diff -U0` hunks minus the agent's own; optional. |
 *
 * Rows are written through the existing decision-log writer (`createDecisionLogWriter`) with the router's own header
 * (armId, paramsDigest, cellId unknown). Text cues stay OFF until production rollout (§v6.9 #4, §v6.10.7); the Jev
 * `user_correction` slot is a `JevUserCorrection` map filled by the caller after its own (separately screened) call.
 * Only proxy 1 (`check`) may ever drive a live decision (§v6.6); these rows are evaluation / batch-learning input.
 */

import { unknown, type Digest } from "../contracts/core.ts";
import { parseDecisionLogRecord } from "./parse.ts";
import { computeOutcomeProxies, type JevUserCorrection, type LineRange, type OutcomeProxyBody, type SessionObservation } from "./outcome-proxy.ts";
import { DECISION_LOG_SCHEMA, type DecisionLogRecord } from "./types.ts";

export interface OutcomeProxyTrackerConfig {
  readonly armId: string;
  readonly paramsDigest: Digest;
  /** Local-only text cues on the next user message (default false). */
  readonly textCues?: boolean;
  /** Mints record ids (default: `outcome_proxy:<scope>:<key>`). */
  readonly recordId?: (scope: "request" | "task", key: string) => string;
}

export interface OutcomeProxyTracker {
  onInput(e: { readonly text: string; readonly source: "interactive" | "rpc" | "extension"; readonly streamingBehavior?: "steer" | "followUp" }, keys: { readonly requestKey: string; readonly taskKey: string }, now: number): DecisionLogRecord[];
  onToolCall(e: { readonly toolCallId: string; readonly toolName: string; readonly input: unknown }, requestKey: string, now: number): void;
  onToolResult(e: { readonly toolCallId: string; readonly toolName: string; readonly isError: boolean; readonly content: unknown; readonly details?: unknown }, requestKey: string, now: number): void;
  /** `refusal`: serving classified this errored message as a provider refusal (passed only with switch servingRefusalFallback). */
  onAssistantEnd(m: { readonly stopReason: string; readonly content?: unknown; readonly refusal?: boolean }, requestKey: string, now: number): void;
  /** `refusal`: the run ended on a provider refusal flagged by serving (switch servingRefusalFallback; ServingHandle.lastAssistantRefusal). */
  onSettled(requestKey: string, now: number, opts?: { readonly refusal?: boolean }): void;
  onUserBash(command: string, result: { readonly exitCode: number | null; readonly output: string } | null, now: number): void;
  onActionSelect(source: "set" | "cycle" | "restore", fromRank: number | null, toRank: number | null, now: number): void;
  onRewind(now: number): void;
  onCompaction(now: number): void;
  onWorkspaceEdits(edits: readonly { readonly path: string; readonly lines: readonly LineRange[] | null }[], now: number): void;
  onShutdown(reason: "quit" | "reload" | "new" | "resume" | "fork", now: number): DecisionLogRecord[];
  /** Attach a Jev `user_correction` answer for the request the next message reacts to (before that next `onInput`). */
  setJevUserCorrection(requestKey: string, answer: JevUserCorrection): void;
}

const OUTPUT_TAIL = 6000;
const STOP = new Set(["stop", "length", "toolUse", "error", "aborted"]);

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (typeof c === "object" && c !== null && (c as { type?: unknown }).type === "text" ? String((c as { text?: unknown }).text ?? "") : "")).join("\n");
}

/** New-side line ranges of unified-diff hunks (`@@ -a,b +c,d @@`). */
export function diffLineRanges(diff: string): LineRange[] {
  const out: LineRange[] = [];
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const n = m[2] === undefined ? 1 : Number(m[2]);
    out.push([start, start + Math.max(n, 1) - 1]);
  }
  return out;
}

/** Build a decision-log row for one proxy body and validate it (fail closed: throws on a schema violation). */
export function outcomeProxyRecord(body: OutcomeProxyBody, header: { readonly recordId: string; readonly at: Date; readonly armId: string; readonly paramsDigest: Digest }): DecisionLogRecord {
  const requestKey = body.requestKeys[body.requestKeys.length - 1] as string;
  const row = {
    schema: DECISION_LOG_SCHEMA, recordId: header.recordId, at: header.at.toISOString(), armId: header.armId, paramsDigest: header.paramsDigest,
    cellId: unknown("real session: no benchmark cell"), requestKey, stepIndex: 0, ...body,
  };
  return parseDecisionLogRecord(row);
}

export function createOutcomeProxyTracker(config: OutcomeProxyTrackerConfig): OutcomeProxyTracker {
  const obs: SessionObservation[] = [];
  const pendingCalls = new Map<string, { toolName: string; path: string | null; callIndex: number }>();
  const jev = new Map<string, JevUserCorrection>();
  const emitted = new Set<string>();
  const lastStop = new Map<string, { stopReason: Extract<SessionObservation, { kind: "agent_settled" }>["stopReason"]; hadCode: boolean; refusal: boolean }>();
  const id = config.recordId ?? ((scope, key) => `outcome_proxy:${scope}:${key}`);

  function emit(final: { requests: Set<string>; tasks: Set<string> }, now: number): DecisionLogRecord[] {
    const res = computeOutcomeProxies(obs, { textCues: config.textCues === true, jevUserCorrection: jev });
    const out: DecisionLogRecord[] = [];
    const at = new Date(now);
    for (const [k, b] of res.requests) {
      if (!final.requests.has(k) || emitted.has(`r:${k}`)) continue;
      emitted.add(`r:${k}`);
      out.push(outcomeProxyRecord(b, { recordId: id("request", k), at, armId: config.armId, paramsDigest: config.paramsDigest }));
    }
    for (const [k, b] of res.tasks) {
      if (!final.tasks.has(k) || emitted.has(`t:${k}`)) continue;
      emitted.add(`t:${k}`);
      out.push(outcomeProxyRecord(b, { recordId: id("task", k), at, armId: config.armId, paramsDigest: config.paramsDigest }));
    }
    return out;
  }

  const inputs = (): Extract<SessionObservation, { kind: "user_input" }>[] => obs.filter((o): o is Extract<SessionObservation, { kind: "user_input" }> => o.kind === "user_input");

  return {
    onInput(e, keys, now) {
      if (e.source === "extension") return [];
      const prev = inputs();
      obs.push({
        kind: "user_input", at: now, requestKey: keys.requestKey, taskKey: keys.taskKey, source: e.source, streaming: e.streamingBehavior ?? null,
        ...(config.textCues === true ? { text: e.text } : {}),
      });
      // The previous request's reaction is now known. Agent reverts in the NEW request still count against the previous
      // one, so its row waits until this new request's next input; a task closes once all its requests are final (its
      // last request's revert window included), so it never closes while the previous request is still open.
      const finalReq = new Set(prev.slice(0, -1).map((p) => p.requestKey));
      const open = new Set([keys.taskKey, ...prev.slice(-1).map((p) => p.taskKey)]);
      const finalTasks = new Set(prev.filter((p) => !open.has(p.taskKey)).map((p) => p.taskKey));
      return emit({ requests: finalReq, tasks: finalTasks }, now);
    },
    onToolCall(e, requestKey, now) {
      const input = (typeof e.input === "object" && e.input !== null ? e.input : {}) as Record<string, unknown>;
      const path = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : null;
      const command = typeof input.command === "string" ? input.command : null;
      pendingCalls.set(e.toolCallId, { toolName: e.toolName, path, callIndex: obs.length });
      obs.push({ kind: "tool_call", at: now, requestKey, toolCallId: e.toolCallId, toolName: e.toolName, path, command, lines: null });
    },
    onToolResult(e, requestKey, now) {
      const text = textOf(e.content);
      const call = pendingCalls.get(e.toolCallId);
      const diff = typeof e.details === "object" && e.details !== null && typeof (e.details as { diff?: unknown }).diff === "string" ? (e.details as { diff: string }).diff : null;
      if (call !== undefined && diff !== null) {
        const c = obs[call.callIndex];
        if (c !== undefined && c.kind === "tool_call") obs[call.callIndex] = { ...c, lines: diffLineRanges(diff) };
      }
      obs.push({ kind: "tool_result", at: now, requestKey, toolCallId: e.toolCallId, isError: e.isError, exitCode: null, output: e.toolName.toLowerCase() === "bash" ? text.slice(-OUTPUT_TAIL) : null });
    },
    onAssistantEnd(m, requestKey) {
      const stop = STOP.has(m.stopReason) ? (m.stopReason as Extract<SessionObservation, { kind: "agent_settled" }>["stopReason"]) : "stop";
      const prev = lastStop.get(requestKey);
      lastStop.set(requestKey, { stopReason: stop, hadCode: (prev?.hadCode ?? false) || /```/.test(textOf(m.content)), refusal: stop === "error" && m.refusal === true });
    },
    onSettled(requestKey, now, opts) {
      const s = lastStop.get(requestKey);
      const refusal = s?.stopReason === "error" && (s.refusal || opts?.refusal === true);
      obs.push({ kind: "agent_settled", at: now, requestKey, stopReason: s?.stopReason ?? "stop", hadCode: s?.hadCode ?? false, ...(refusal ? { refusal: true } : {}) });
    },
    onUserBash(command, result, now) {
      obs.push({ kind: "user_bash", at: now, command, exitCode: result?.exitCode ?? null, output: result === null ? null : result.output.slice(-OUTPUT_TAIL) });
    },
    onActionSelect(source, fromRank, toRank, now) {
      obs.push({ kind: "action_select", at: now, source, fromRank, toRank });
    },
    onRewind(now) {
      obs.push({ kind: "rewind", at: now });
    },
    onCompaction(now) {
      obs.push({ kind: "compaction", at: now });
    },
    onWorkspaceEdits(edits, now) {
      for (const e of edits) obs.push({ kind: "workspace_edit", at: now, path: e.path, lines: e.lines });
    },
    onShutdown(reason, now) {
      obs.push({ kind: "session_end", at: now, reason });
      const all = inputs();
      return emit({ requests: new Set(all.map((p) => p.requestKey)), tasks: new Set(all.map((p) => p.taskKey)) }, now);
    },
    setJevUserCorrection(requestKey, answer) {
      jev.set(requestKey, answer);
    },
  };
}
