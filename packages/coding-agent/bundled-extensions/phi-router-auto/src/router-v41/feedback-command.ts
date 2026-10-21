/**
 * OWNER: human feedback — the `/rate <free text>` command (human direction 2026-10-09: "a human reinforcement learning
 * process"; simplified the same day to free text only, no subcommands or flags; renamed from `/feedback` to `/rate` the
 * same day to avoid the installed phi-config bundle's `/feedback`).
 *
 * - `/rate <text>`: attaches the text to the most recent COMPLETED request (and its task) and writes one
 *   `human_feedback` decision-log row (human-feedback-types.ts) with that request's routing context (type, tier, start
 *   action, switches with reasons, cost, proxy label if any). Confirms with one line.
 * - `/rate` (no text): shows the last request's routing summary and the usage hint.
 * Fast and local: no model call, no Jev, no network. The text is stored verbatim in the local decision log only and is
 * interpreted LATER, offline, by feedback-extract.ts (refit table + feedback report). A handler error never reaches the
 * session (it becomes a warning notice).
 *
 * HOOK SPEC (one call; verified against Phi 0.83.0-exo.65 docs/extensions.md: `pi.registerCommand(name, {description,
 * handler(args, ctx)})`, extension commands bypass `input` (so feedback never counts as a user message for the outcome
 * proxies), `ctx.isIdle()`, `ctx.sessionManager.getBranch()`, `ctx.ui.notify`):
 *
 *   registerFeedbackCommand(pi, {
 *     enabled: () => rt?.routerV41?.v6?.params.switches.feedbackCommand === true,   // v6 switch feedbackCommand
 *     header: () => rt?.routerV41 ? { armId: rt.routerV41.log.armId, paramsDigest: rt.routerV41.log.paramsDigest } : null,
 *     sessionId: () => rt?.routerV41?.v6?.sessionId ?? null,      // the session key used in decision-row requestKeys
 *     decisionLogPath: () => rt?.routerV41?.writer.path ?? null,
 *     append: (row) => rt.routerV41.writer.append(row),          // the router's own validated writer
 *     keys: () => opKeys,                                         // optional: outcome-proxy request/task keys of the LAST user message
 *   });
 *
 * Names (human decision 2026-10-09): `/rate` is the command; `/router-feedback` is an unambiguous alias. `/feedback` is
 * never registered: the installed phi-config bundle's agent-cli-compat.ts owns it, and Phi suffixes duplicate names
 * (`/feedback:1`, `/feedback:2`) so a bare `/feedback <text>` reached the MODEL as a prompt. `/rate` is registered at
 * session_start only when `pi.getCommands()` shows no other extension owns it (Phi resolves commands from each
 * extension's live map, so a late registration is invocable; verified exo.65); when taken, one notice names
 * `/router-feedback <text>` and the other extension keeps its bare `/rate`.
 *
 * Request keys: router decision rows carry the additive header `messageKey` (`${sessionId}:m<n>`, the outcome-proxy
 * tracker's per-user-message key); the target request's key is its request_start row's messageKey when present.
 *
 * Request segmentation needs no extra hooks: every user message writes a `request_start` row; a request is the session's
 * rows from its `request_start` to the next one. When Phi is not idle the newest segment is still running, so the
 * previous one is the target. Cost and models come from Phi's session entries (assistant `usage.cost.total`, tool-result
 * `usage` for subagents) timestamped inside the request window.
 */

import { readFileSync } from "node:fs";

import { unknown, type Digest } from "../contracts/core.ts";
import { HUMAN_FEEDBACK_MAX_TEXT, HUMAN_FEEDBACK_VERSION, type FeedbackContext, type FeedbackSwitch, type HumanFeedbackBody } from "./human-feedback-types.ts";
import { parseDecisionLogRecord } from "./parse.ts";
import { DECISION_LOG_SCHEMA, type DecisionLogRecord } from "./types.ts";

/** The primary name (registered at session_start when free) and the always-registered alias. */
export const FEEDBACK_PRIMARY_NAME = "rate";
export const FEEDBACK_COMMAND_NAMES = [FEEDBACK_PRIMARY_NAME, "router-feedback"] as const;
export const FEEDBACK_USAGE = "/rate <what you think of the last request: quality, cost, model, type, switches> (stored locally only)";
/** Shown once at session start when another extension already owns `/rate`. */
export const FEEDBACK_CLASH_NOTICE = "router: /rate belongs to another extension here; rate the last request with /router-feedback <text>";

/** True when a command list (pi.getCommands()) already has `name` (bare or Phi-suffixed `name:<n>`). */
export function commandNameTaken(commands: readonly { readonly name?: unknown }[], name: string): boolean {
  return commands.some((c) => typeof c?.name === "string" && (c.name === name || (c.name.startsWith(`${name}:`) && /^\d+$/.test(c.name.slice(name.length + 1)))));
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function actionSpecOf(v: unknown): string | null {
  if (!isObj(v)) return null;
  const { providerId, modelId, effort } = v;
  return typeof providerId === "string" && typeof modelId === "string" && typeof effort === "string" ? `${providerId}/${modelId}@${effort}` : null;
}
const knownSpec = (e: unknown): string | null => (isObj(e) && e.state === "known" ? actionSpecOf(e.value) : null);
const short = (s: string | null, n = 200): string | null => (s === null ? null : s.length > n ? s.slice(0, n) : s.length === 0 ? null : s);

/** Rows that are not routing decisions (labels about decisions). */
const LABEL_KINDS = new Set(["outcome_proxy", "human_feedback", "outcome"]);

/** The rows of one session: router rows key `${sessionId}:request`, proxy / feedback rows `${sessionId}:m<n>`. */
export function sessionRows(rows: readonly unknown[], sessionId: string): Obj[] {
  const prefix = `${sessionId}:`;
  return rows.filter((r): r is Obj => isObj(r) && typeof r.requestKey === "string" && r.requestKey.startsWith(prefix));
}

export interface RequestSegment {
  /** 1-based among this session's request_start rows. */
  readonly index: number;
  /** 1-based router task index (count of new_task starts so far); null when the log has no v6 follow-up info. */
  readonly taskIndex: number | null;
  readonly startMs: number;
  /** Next request_start time, or null for the newest request. */
  readonly endMs: number | null;
  /** Routing decision rows in [start, next start), label rows excluded. */
  readonly rows: readonly Obj[];
  /** The request_start row that carried recognition for this request's task (the request's own, or its task's start). */
  readonly taskStart: Obj;
}

/** Split a session's rows into requests at request_start rows (file order). */
export function requestSegments(rows: readonly Obj[]): RequestSegment[] {
  const starts = rows.map((r, i) => ({ r, i })).filter((x) => x.r.kind === "request_start");
  const out: RequestSegment[] = [];
  let task = 0;
  let sawFollow = false;
  let taskStart: Obj | null = null;
  starts.forEach(({ r, i }, k) => {
    const follow = isObj(r.v6) && isObj(r.v6.followUp) ? (r.v6.followUp as Obj).kind : undefined;
    if (follow !== undefined) sawFollow = true;
    const isNew = follow === "new_task" || (follow === undefined && isObj(r.resolution) && r.resolution.kind === "new_request");
    if (isNew || taskStart === null) {
      task += 1;
      taskStart = r;
    }
    const next = starts[k + 1];
    const seg = rows.slice(i, next === undefined ? rows.length : next.i).filter((x) => !LABEL_KINDS.has(String(x.kind)));
    out.push({
      index: k + 1, taskIndex: sawFollow ? task : null, startMs: Date.parse(String(r.at)), endMs: next === undefined ? null : Date.parse(String(next.r.at)),
      rows: seg, taskStart: hasRecognition(r) ? r : taskStart!,
    });
  });
  return out;
}

function hasRecognition(r: Obj): boolean {
  return isObj(r.v6) && isObj(r.v6.recognition) && (r.v6.recognition as Obj).asked !== false && Object.keys(r.v6.recognition).length > 1;
}

function switchesOf(rows: readonly Obj[]): FeedbackSwitch[] {
  const out: FeedbackSwitch[] = [];
  let prev: string | null = null;
  for (const r of rows) {
    const id = String(r.recordId);
    const before = prev;
    if (!(r.kind === "control" && (r.control === "subagent_start" || r.control === "subagent_result"))) prev = knownSpec(isObj(r.actions) ? r.actions.applied : null) ?? prev;
    const d = isObj(r.decision) ? r.decision : {};
    switch (r.kind) {
      case "ladder":
        if (d.kind === "escalate" || d.kind === "bounce") out.push({ kind: d.kind === "escalate" ? "up" : "bounce", from: actionSpecOf(d.from), to: actionSpecOf(d.to), applied: true, reason: String(r.failureClass ?? "ladder"), recordId: id });
        break;
      case "deescalation":
        if (d.kind !== "blocked" || d.to !== null) out.push({ kind: "down", from: actionSpecOf(d.from), to: actionSpecOf(d.to), applied: d.kind === "applied", reason: String(d.reason ?? d.kind), recordId: id });
        break;
      case "finish_step":
        if (r.proposal !== null) out.push({ kind: "finish", from: before ?? knownSpec(isObj(r.actions) ? r.actions.applied : null), to: actionSpecOf(r.proposal), applied: r.switchApplied === true, reason: `${String(r.flag)}${typeof r.heldBy === "string" ? ` held:${r.heldBy}` : ""}`, recordId: id });
        break;
      case "serving":
        if (r.to !== null) out.push({ kind: "serving", from: actionSpecOf(r.from), to: actionSpecOf(r.to), applied: true, reason: String(r.reason), recordId: id });
        break;
      case "eligibility":
        if (r.to !== null) out.push({ kind: "eligibility", from: actionSpecOf(r.from), to: actionSpecOf(r.to), applied: true, reason: String(r.reason), recordId: id });
        break;
      case "control":
        if (r.control === "pin" || r.control === "user_select") out.push({ kind: "user", from: before, to: knownSpec(isObj(r.actions) ? r.actions.applied : null), applied: true, reason: String(r.control), recordId: id });
        break;
    }
  }
  return out.slice(0, 100).map((s) => ({ ...s, reason: short(s.reason) ?? "unknown" }));
}

/** Cost + models of Phi session entries timestamped in [startMs, endMs). */
export function requestUsage(entries: readonly unknown[], startMs: number, endMs: number | null): { costUsd: number | null; models: string[]; costSource: string } {
  let cost = 0;
  let seen = 0;
  const models: string[] = [];
  for (const e of entries) {
    if (!isObj(e) || e.type !== "message" || !isObj(e.message)) continue;
    const m = e.message;
    const t = typeof m.timestamp === "number" ? m.timestamp : Date.parse(String(e.timestamp));
    if (!(t >= startMs) || (endMs !== null && t >= endMs)) continue;
    if (m.role !== "assistant" && m.role !== "toolResult") continue;
    const c = isObj(m.usage) && isObj(m.usage.cost) && typeof m.usage.cost.total === "number" ? m.usage.cost.total : null;
    if (c !== null) {
      cost += c;
      seen += 1;
    }
    if (m.role === "assistant" && typeof m.provider === "string" && typeof m.model === "string") {
      const id = `${m.provider}/${m.model}`;
      if (models.at(-1) !== id) models.push(id);
    }
  }
  return { costUsd: seen === 0 ? null : Math.round(cost * 1e6) / 1e6, models: models.slice(0, 50), costSource: seen === 0 ? "no usage in the request window" : `phi session usage.cost.total (${seen} messages)` };
}

export interface FeedbackTarget {
  readonly segment: RequestSegment;
  readonly requestKey: string;
  readonly taskKey: string;
  readonly context: FeedbackContext;
}

/**
 * The most recent completed request of the session and its routing context. `idle` false → the newest segment is still
 * running, so the previous one is the target. `routerKeys` (the outcome-proxy keys of the newest user message) are used
 * only when the target is the newest request; otherwise keys are derived.
 */
export function resolveTarget(input: {
  readonly rows: readonly unknown[];
  readonly sessionId: string;
  readonly idle: boolean;
  readonly entries: readonly unknown[];
  readonly routerKeys: { readonly requestKey: string; readonly taskKey: string } | null;
}): FeedbackTarget | null {
  const own = sessionRows(input.rows, input.sessionId);
  const segs = requestSegments(own);
  const seg = input.idle ? segs.at(-1) : segs.at(-2);
  if (seg === undefined) return null;
  const newest = seg === segs.at(-1);
  const ownStart = seg.rows.find((r) => r.kind === "request_start") ?? seg.taskStart;
  // Keys: the request_start row's messageKey (logged by the router, = the outcome-proxy key) > the tracker's live keys
  // for the newest request > derived from the request count (pre-messageKey logs; drifts after steers).
  const rowKey = typeof ownStart.messageKey === "string" ? ownStart.messageKey : null;
  const useRouter = rowKey === null && newest && input.routerKeys !== null;
  const requestKey = rowKey ?? (useRouter ? input.routerKeys!.requestKey : `${input.sessionId}:m${seg.index}`);
  const proxy = own.find((r) => r.kind === "outcome_proxy" && r.scope === "request" && r.requestKey === requestKey);
  const taskKey = rowKey !== null && newest && input.routerKeys?.requestKey === rowKey ? input.routerKeys.taskKey
    : typeof proxy?.taskKey === "string" ? proxy.taskKey
    : useRouter ? input.routerKeys!.taskKey : `${input.sessionId}:t${seg.taskIndex ?? "unknown"}`;
  const ts = seg.taskStart;
  const v6 = isObj(ts.v6) ? ts.v6 : {};
  const rec = isObj(v6.recognition) ? v6.recognition : {};
  const res = isObj(ts.resolution) ? ts.resolution : {};
  const ownRes = isObj(ownStart.resolution) ? ownStart.resolution : {};
  const row = isObj(rec.row) ? rec.row : {};
  const sel = isObj(rec.selection) ? rec.selection : {};
  const path: string[] = [];
  for (const r of seg.rows) {
    // Subagent rows carry the child's action, not this request's.
    if (r.kind === "control" && (r.control === "subagent_start" || r.control === "subagent_result")) continue;
    const a = knownSpec(isObj(r.actions) ? r.actions.applied : null);
    if (a !== null && path.at(-1) !== a) path.push(a);
  }
  const usage = requestUsage(input.entries, seg.startMs, seg.endMs);
  const str = (v: unknown): string | null => (typeof v === "string" ? short(v) : null);
  const context: FeedbackContext = {
    requestIndex: seg.index,
    taskType: str(rec.type) ?? str(res.typeUsed),
    domain: str(rec.domain),
    startKey: str(rec.startKey),
    tier: str(row.tier) ?? str(sel.tier),
    startKind: str(ownRes.kind),
    startAction: knownSpec(isObj(ownStart.actions) ? ownStart.actions.applied : null) ?? actionSpecOf(ownRes.action),
    finalAction: path.at(-1) ?? null,
    path: path.slice(0, 100),
    switches: switchesOf(seg.rows),
    costUsd: usage.costUsd,
    costSource: usage.costSource,
    models: usage.models,
    proxyLabel: proxy === undefined ? null : str(proxy.label),
    keysSource: rowKey !== null || useRouter ? "router" : "derived",
  };
  return { segment: seg, requestKey, taskKey, context };
}

/** Build and validate (fail closed) one human_feedback row. */
export function humanFeedbackRecord(input: {
  readonly target: FeedbackTarget;
  readonly sessionId: string;
  readonly text: string;
  readonly header: { readonly armId: string; readonly paramsDigest: Digest };
  readonly at: Date;
}): DecisionLogRecord {
  const text = input.text.trim().slice(0, HUMAN_FEEDBACK_MAX_TEXT);
  const body: HumanFeedbackBody = {
    kind: "human_feedback", version: HUMAN_FEEDBACK_VERSION, targetScope: "request", sessionId: input.sessionId, taskKey: input.target.taskKey,
    requestKeys: [input.target.requestKey], decisionIds: [...new Set(input.target.segment.rows.map((r) => String(r.recordId)))].slice(0, 1000),
    context: input.target.context, text: text.length === 0 ? null : text, textPresent: text.length > 0,
  };
  return parseDecisionLogRecord({
    schema: DECISION_LOG_SCHEMA, recordId: `human_feedback:${input.target.requestKey}:${input.at.getTime()}`, at: input.at.toISOString(),
    armId: input.header.armId, paramsDigest: input.header.paramsDigest, cellId: unknown("real session: no benchmark cell"),
    requestKey: input.target.requestKey, stepIndex: 0, ...body,
  });
}

const shortAction = (a: string | null): string => (a === null ? "unknown" : a.replace(/^exowatt\//, ""));

/** One-line summary: type/tier, model path, switches, cost. */
export function summaryLine(c: FeedbackContext): string {
  const type = c.taskType ?? c.startKey ?? "type unknown";
  const tier = c.tier === null ? "" : `/${c.tier}`;
  const path = c.path.length > 0 ? c.path.map(shortAction).join("→") : shortAction(c.startAction);
  const applied = c.switches.filter((s) => s.applied).length;
  const held = c.switches.length - applied;
  const sw = c.switches.length === 0 ? "no switches" : `${applied} switch${applied === 1 ? "" : "es"}${held > 0 ? `, ${held} held` : ""}`;
  const cost = c.costUsd === null ? "cost unknown" : `$${c.costUsd.toFixed(4)}`;
  return `request #${c.requestIndex}: ${type}${tier}, ${path}, ${sw}, ${cost}${c.proxyLabel === null ? "" : `, proxy ${c.proxyLabel}`}`;
}

/** Multi-line view for `/rate` with no text. */
export function summaryView(c: FeedbackContext): string {
  const lines = [`Last request — ${summaryLine(c)}`];
  for (const s of c.switches.slice(0, 8)) lines.push(`  ${s.applied ? "switch" : "held"} ${s.kind}: ${shortAction(s.from)} → ${shortAction(s.to)} (${s.reason})`);
  lines.push(`Usage: ${FEEDBACK_USAGE}`);
  return lines.join("\n");
}

// ------------------------------------------------------------------ the one-call hook

export interface FeedbackCommandDeps {
  /** The arm's switch (params.v6.switches.feedbackCommand); false → the command answers "off" and saves nothing. Default on. */
  readonly enabled?: () => boolean;
  /** Router decision-log header; null when the router is not active (command answers with a warning). */
  readonly header: () => { readonly armId: string; readonly paramsDigest: Digest } | null;
  /** The session key in decision-row requestKeys (`${sessionId}:request`). */
  readonly sessionId: () => string | null;
  readonly decisionLogPath: () => string | null;
  /** The router's validated decision-log writer append. */
  readonly append: (row: DecisionLogRecord) => Promise<void>;
  /** Optional: the outcome-proxy keys of the newest user message (so feedback joins the proxy rows exactly). */
  readonly keys?: () => { readonly requestKey: string; readonly taskKey: string } | null;
  readonly now?: () => number;
  readonly readText?: (path: string) => string;
  /**
   * Command names (default ["rate", "router-feedback"]). Phi suffixes duplicate names (`/x:1`, `/x:2`) and a bare
   * duplicate is then sent to the MODEL as a prompt, so the primary name is registered only when free (see the header).
   */
  readonly names?: readonly string[];
}

interface CommandCtx {
  readonly ui?: { readonly notify?: (message: string, level?: "info" | "warning" | "error") => void };
  readonly isIdle?: () => boolean;
  readonly sessionManager?: { readonly getBranch?: () => readonly unknown[]; readonly getEntries?: () => readonly unknown[] };
}

interface CommandHost {
  registerCommand(name: string, options: { description: string; handler: (args: string, ctx: never) => Promise<void> }): void;
  /** Phi pi.on / pi.getCommands (optional so tests can pass a bare host). */
  on?(event: "session_start", handler: (event: unknown, ctx: never) => unknown): void;
  getCommands?(): readonly { readonly name?: unknown }[];
}

const MAX_LOG_BYTES = 8 * 1024 * 1024;

function readRows(path: string, read: (p: string) => string): unknown[] {
  let text = read(path);
  if (text.length > MAX_LOG_BYTES) text = text.slice(text.indexOf("\n", text.length - MAX_LOG_BYTES) + 1);
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn line is skipped */ }
  }
  return out;
}

/** The `/rate` handler (exported for tests); never throws. */
export async function handleFeedback(args: string, ctx: CommandCtx, deps: FeedbackCommandDeps): Promise<{ readonly level: "info" | "warning"; readonly message: string; readonly row: DecisionLogRecord | null }> {
  const say = (level: "info" | "warning", message: string, row: DecisionLogRecord | null = null) => {
    try { ctx.ui?.notify?.(message, level); } catch { /* UI best effort */ }
    return { level, message, row };
  };
  try {
    if (deps.enabled !== undefined && !deps.enabled()) return say("warning", "feedback: off in this router arm (params.v6.switches.feedbackCommand); nothing saved");
    const header = deps.header();
    const sessionId = deps.sessionId();
    const path = deps.decisionLogPath();
    if (header === null || sessionId === null || path === null) return say("warning", "feedback: the router is not active in this session (no decision log); nothing saved");
    let rows: unknown[];
    try { rows = readRows(path, deps.readText ?? ((p) => readFileSync(p, "utf8"))); } catch { rows = []; }
    const idle = typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
    const sm = ctx.sessionManager;
    const entries = sm?.getBranch?.() ?? sm?.getEntries?.() ?? [];
    const target = resolveTarget({ rows, sessionId, idle, entries, routerKeys: deps.keys?.() ?? null });
    if (target === null) return say("warning", `feedback: no completed routed request in this session yet; nothing saved. Usage: ${FEEDBACK_USAGE}`);
    const text = (typeof args === "string" ? args : "").trim();
    if (text === "") return say("info", summaryView(target.context));
    const row = humanFeedbackRecord({ target, sessionId, text, header, at: new Date(deps.now?.() ?? Date.now()) });
    await deps.append(row);
    return say("info", `Feedback saved for the last request (${summaryLine(target.context)}); stored locally only`, row);
  } catch (error) {
    return say("warning", `feedback not saved: ${(error as Error).message.slice(0, 200)}`);
  }
}

/**
 * One-call hook. `/router-feedback` is registered now; `/rate` (when in `names`, the default) is registered at
 * session_start only if the switch is on and no other extension owns it — otherwise one notice names `/router-feedback`.
 * Hosts without `on` / `getCommands` get every name registered immediately. Returns nothing; never throws into Phi.
 */
export function registerFeedbackCommand(pi: CommandHost, deps: FeedbackCommandDeps): void {
  if (typeof (pi as { registerCommand?: unknown }).registerCommand !== "function") return;
  const reg = (name: string): void => {
    pi.registerCommand(name, {
      description: `Feedback on the last routed request, in your own words; stored locally for batch learning. ${FEEDBACK_USAGE}`,
      handler: async (args: string, ctx: never) => {
        await handleFeedback(args, ctx as CommandCtx, deps);
      },
    });
  };
  const names = deps.names ?? FEEDBACK_COMMAND_NAMES;
  const P = FEEDBACK_PRIMARY_NAME;
  const deferred = names.includes(P) && typeof pi.on === "function" && typeof pi.getCommands === "function";
  for (const name of names) if (!(deferred && name === P)) reg(name);
  if (!deferred) return;
  let decided = false;
  pi.on!("session_start", (_event, ctx: never) => {
    if (decided) return;
    try {
      if (deps.enabled !== undefined && !deps.enabled()) return;
      decided = true;
      let taken = true;
      try { taken = commandNameTaken(pi.getCommands!(), P); } catch { /* unknown → keep only the unambiguous alias */ }
      if (!taken) reg(P);
      else (ctx as CommandCtx)?.ui?.notify?.(FEEDBACK_CLASH_NOTICE, "info");
    } catch { /* never reaches the session */ }
  });
}
