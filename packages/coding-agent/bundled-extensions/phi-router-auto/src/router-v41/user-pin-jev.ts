/**
 * Router v7 Jev user-pin detector (`user-pin-jev/v2`, docs/spec/router-v7.md §v7.8.3 amendments 2026-10-13): per user
 * message, the PIN_use / PIN_avoid / PIN_subagents_use answers (three Choices, one question per request, asked once per
 * message), resolved to that message's directives; the lexical detector (user-pin.ts) is the deterministic twin for a
 * message Jev did not answer. The session scan feeds pinForBrief (named briefs) and the sub-agent default for unnamed
 * briefs, which only a confident, sub-agent-scoped, single-line answer that is also a PIN_use pin can create, within the
 * current v7 task. Late calls are settled (their spend). Rows carry probabilities and lines, never text.
 * Pure except Jev (the client passed in).
 */

import type { JevCallResult, JevClient, JevStateValue, PublicBenchmarkState } from "../layers/jev/client.ts";
import { jevCallLog } from "./decision-log.ts";
import { askWave, averageRotations, type SingleQuestion, type WaveOutcome, type WaveRequest } from "./tier-choice.ts";
import type { JevCallLog } from "./types.ts";
import { baseLine, scanUserMessages, V7_PIN_DETECTOR, type AliasTable, type PinScan, type UntokenisableCause, type UserPinEntry } from "./user-pin.ts";
import { USER_PIN_FAMILY_KEYS, USER_PIN_JEV_REVISION, USER_PIN_OPTIONS, type UserPinQuestions } from "./user-pin-jev-questions.ts";
import { V7_USER_PIN_SCHEMA, V7_USER_PIN_WHYS, type UserPinRowDetail } from "./user-pin-jev-row.ts";
export { V7_USER_PIN_CONTROL, V7_USER_PIN_SCHEMA, userPinRowShapeError, type UserPinRowDetail } from "./user-pin-jev-row.ts";

export { USER_PIN_JEV_REVISION };

/** Declared before the dev screen, not fitted (rule 3 of §v7.5.1: uncertainty takes the side that never overrides a brief). */
export const USER_PIN_THRESHOLDS = Object.freeze({
  /** A line whose summed PIN_use probability reaches this is a named-brief pin (a pin only keeps the brief's own model). */
  pinAt: 0.25,
  /** A line is excluded only when PIN_avoid reaches this and PIN_use stays below pinAt (an exclusion can move a brief). */
  excludeAt: 0.5,
  /**
   * The sub-agent default needs one single-line PIN_subagents_use option strictly above this, every other option of that
   * Choice (none included) below pinAt, and the same line a PIN_use pin. 0.8, not 0.5: the review's adversarial case
   * (the main-thread model leaking into the sub-agent Choice at 0.6–0.8) must not make a default.
   */
  defaultAbove: 0.8,
});

// ---------------------------------------------------------------- the wave (one or several user messages)

export type PinJevStatus = "ok" | "partial" | "unavailable" | "off" | "egress_refused";
export interface PinJevAnswers {
  readonly revision: typeof USER_PIN_JEV_REVISION;
  readonly status: PinJevStatus;
  /** Rotation-averaged option probabilities per Choice (null: no valid rotation). */
  readonly use: Readonly<Record<string, number>> | null;
  readonly avoid: Readonly<Record<string, number>> | null;
  readonly subagentsUse: Readonly<Record<string, number>> | null;
  readonly rotations: { readonly use: number; readonly avoid: number; readonly subagentsUse: number };
  readonly invalid: number;
  readonly calls: readonly JevCallLog[];
  readonly requests: number;
  readonly ms: number;
}

export interface PinWaveDeps {
  readonly deadlineMs: number;
  readonly maxInFlight: number;
  readonly pinnedModel: string;
  readonly now: () => number;
}

/** Jev answered nothing usable: the message takes its twin. */
export const pinJevOff = (status: "off" | "egress_refused" | "unavailable"): PinJevAnswers =>
  Object.freeze({ revision: USER_PIN_JEV_REVISION, status, use: null, avoid: null, subagentsUse: null, rotations: { use: 0, avoid: 0, subagentsUse: 0 }, invalid: 0, calls: [], requests: 0, ms: 0 });

/** Whether a message's answers decide it (both PIN_use and PIN_avoid answered); otherwise it is re-asked, never cached. */
export const pinAnswered = (a: PinJevAnswers): boolean => a.use !== null && a.avoid !== null;

export interface PinWaveResult {
  readonly answers: ReadonlyMap<string, PinJevAnswers>;
  /**
   * Calls still in flight at the deadline (or sent before the wave threw): their real outcome and spend once they settle
   * (a jev_late row, source user_pin). The Jev client takes no abort signal, so a late answer is still paid for. null = none.
   */
  readonly late: Promise<readonly JevCallLog[]> | null;
}
/** How long late answers are awaited before they stop being accounted (they stay unknown-cost on the message's row). */
export const PIN_LATE_SETTLE_MS = 30_000;

const GROUPS = ["use", "avoid", "subagentsUse"] as const;

/**
 * One wave for several user messages (arrival: one; backfill: every uncached message): per message every rotation of the
 * three Choices, one question per request, all under one deadline, at most maxInFlight at once.
 */
export async function askUserPinWaves(client: JevClient | null, items: readonly { readonly key: string; readonly state: JevStateValue | PublicBenchmarkState }[], qs: UserPinQuestions, deps: PinWaveDeps): Promise<PinWaveResult> {
  if (client === null) return { answers: new Map(items.map((i) => [i.key, pinJevOff("off")])), late: null };
  const t0 = deps.now();
  const reqs: (WaveRequest & { readonly item: string; readonly group: (typeof GROUPS)[number]; readonly q: SingleQuestion })[] = [];
  // send order: every message's first rotations first, so a deadline cut leaves each message its most answers
  for (let r = 0; r < Math.max(qs.use.length, qs.avoid.length, qs.subagentsUse.length); r++) {
    for (const it of items) for (const g of GROUPS) {
      const q = qs[g][r];
      if (q !== undefined) reqs.push({ key: `${it.key}\u0000${g}\u0000${q.id}`, purpose: "user_pin", question: q, state: it.state, item: it.key, group: g, q });
    }
  }
  const sent: { readonly req: number; readonly promise: Promise<JevCallResult> }[] = [];
  const tracking: JevClient = {
    model: client.model, endpoint: client.endpoint,
    ask: (st, set) => {
      const i = reqs.findIndex((x, j) => x.state === st && x.q.id === Object.keys(set)[0] && !sent.some((s) => s.req === j));
      const promise = Promise.resolve().then(() => client.ask(st, set));
      sent.push({ req: i, promise });
      return promise;
    },
  };
  let outs: readonly WaveOutcome[];
  try {
    outs = await askWave(tracking, reqs, { deadlineMs: deps.deadlineMs, now: deps.now, maxInFlight: Math.max(1, deps.maxInFlight), pinnedModel: deps.pinnedModel });
  } catch {
    // the .catch path: whatever was sent is settled late; every message is unavailable (re-asked next time)
    return { answers: new Map(items.map((i) => [i.key, pinJevOff("unavailable")])), late: settleLate(sent.map((s) => s.promise), deps.pinnedModel) };
  }
  const lateIdx = outs.flatMap((o, i) => (o.failure === "deadline" ? [i] : []));
  const late = settleLate(sent.filter((s) => lateIdx.includes(s.req)).map((s) => s.promise), deps.pinnedModel);
  const ms = Math.max(0, deps.now() - t0);
  const answers = new Map<string, PinJevAnswers>();
  for (const it of items) {
    const mine = outs.map((o, i) => ({ o, r: reqs[i]! })).filter((x) => x.r.item === it.key);
    const avg = (g: (typeof GROUPS)[number]) => {
      const ok = mine.filter((x) => x.r.group === g && x.o.status === "ok");
      return averageRotations(ok.map((x) => x.o.answers?.[x.r.q.id]), qs[g][0]?.options ?? []);
    };
    const [u, a, s] = GROUPS.map(avg) as [ReturnType<typeof avg>, ReturnType<typeof avg>, ReturnType<typeof avg>];
    const answered = [u, a, s].filter((x) => x.probabilities !== null).length;
    const refused = mine.length > 0 && mine.every((x) => x.o.failure === "egress_refused");
    answers.set(it.key, Object.freeze({
      revision: USER_PIN_JEV_REVISION, status: refused ? "egress_refused" as const : answered === 0 ? "unavailable" as const : answered === 3 ? "ok" as const : "partial" as const,
      use: u.probabilities, avoid: a.probabilities, subagentsUse: s.probabilities, rotations: { use: u.valid, avoid: a.valid, subagentsUse: s.valid },
      invalid: u.invalid.length + a.invalid.length + s.invalid.length, calls: mine.map((x) => x.o.call).filter((c): c is JevCallLog => c !== null), requests: mine.length, ms,
    }));
  }
  return { answers, late };
}

function settleLate(promises: readonly Promise<JevCallResult>[], pinnedModel: string): Promise<readonly JevCallLog[]> | null {
  if (promises.length === 0) return null;
  return Promise.race([
    Promise.all(promises.map((p) => p.then((res) => jevCallLog("user_pin", pinnedModel, res), () => null))).then((xs) => xs.filter((c): c is JevCallLog => c !== null)),
    new Promise<readonly JevCallLog[]>((res) => { const t = setTimeout(() => res([]), PIN_LATE_SETTLE_MS); (t as { unref?: () => void }).unref?.(); }),
  ]);
}

/** One user message's wave. */
export async function askUserPinWave(client: JevClient | null, state: JevStateValue | PublicBenchmarkState, qs: UserPinQuestions, deps: PinWaveDeps): Promise<{ readonly answers: PinJevAnswers; readonly late: Promise<readonly JevCallLog[]> | null }> {
  const r = await askUserPinWaves(client, [{ key: "m", state }], qs, deps);
  return { answers: r.answers.get("m")!, late: r.late };
}

// ---------------------------------------------------------------- one message

export type PinSource = "jev" | "twin" | "failsafe";
export interface MessagePin {
  readonly messageIndex: number;
  readonly source: PinSource;
  /** Why the message is not Jev-decided (null when it is; closed set V7_USER_PIN_WHYS). */
  readonly why: (typeof V7_USER_PIN_WHYS)[number] | null;
  /** Positive directives (lines), with the effort the twin read (Jev reads none). */
  readonly pins: readonly { readonly line: string; readonly effort: UserPinEntry["effort"]; readonly providerGiven: string | null }[];
  readonly excluded: readonly string[];
  /** Lines the message may pin or exclude but the detector cannot tell which (briefs naming them → pin_unknown). */
  readonly ambiguous: readonly string[];
  /** Lexical negation whose polarity is unresolved, including when Jev proposes a polarity. */
  readonly unresolvedNegation?: readonly string[];
  /** Jev: a model outside the option list was named as a directive (briefs naming an unlisted model → pin_unknown). */
  readonly otherModel: boolean;
  /** Jev: the lines PIN_subagents_use names at or above pinAt (null: that Choice was not answered or not Jev-decided). */
  readonly subagentLines: readonly string[] | null;
  /** Jev: PIN_subagents_use names an unlisted model at or above pinAt. */
  readonly subagentOther: boolean;
  /** Jev: PIN_subagents_use names any model at or above pinAt (null: not answered). */
  readonly subagentScoped: boolean | null;
  /** Jev only: the one line this message tells sub-agents to use (the candidate default for unnamed briefs). */
  readonly subagentDefault: string | null;
  /** The message names a model as a directive in any way (pins, exclusions, ambiguous, other). */
  readonly directive: boolean;
  /** Untokenisable twin input (failsafe source). */
  readonly unknownCause: UntokenisableCause | null;
}

const OPTION_LINES = new Map(USER_PIN_OPTIONS.map((o) => [o.key, o.lines]));

/** Summed option probability per line (a line in a family option gets the family's mass too). */
function perLine(p: Readonly<Record<string, number>>): Map<string, number> {
  const m = new Map<string, number>();
  for (const [k, v] of Object.entries(p)) for (const l of OPTION_LINES.get(k) ?? []) m.set(l, (m.get(l) ?? 0) + v);
  return m;
}

/** A message's directives from its Jev answers (PIN_use and PIN_avoid answered), else its twin, else the fail-safe. */
export function resolveMessagePin(i: { readonly messageIndex: number; readonly text: string | null; readonly jev: PinJevAnswers | null; readonly table: AliasTable }): MessagePin {
  const T = USER_PIN_THRESHOLDS;
  const lexical = scanUserMessages([{ text: i.text }], i.table);
  const unresolvedNegation = Object.freeze(lexical.ambiguous.filter((a) => a.cause === "unresolved_negation").flatMap((a) => a.lines));
  const unresolved = (line: string) => unresolvedNegation.some((l) => baseLine(i.table, l) === baseLine(i.table, line));
  const uncertainty = unresolvedNegation.length === 0 ? {} : { unresolvedNegation };
  const j = i.jev;
  if (j !== null && j.use !== null && j.avoid !== null) {
    const U = perLine(j.use), A = perLine(j.avoid);
    const pins: MessagePin["pins"][number][] = [], excluded: string[] = [], ambiguous: string[] = [...unresolvedNegation];
    for (const line of new Set([...U.keys(), ...A.keys()])) {
      if (unresolved(line)) continue;
      const u = U.get(line) ?? 0, a = A.get(line) ?? 0;
      if (u >= T.pinAt && a < T.pinAt) pins.push(Object.freeze({ line, effort: null, providerGiven: null }));
      else if (a >= T.excludeAt && u < T.pinAt) excluded.push(line);
      else if (u >= T.pinAt || a >= T.pinAt) ambiguous.push(line);
    }
    const otherModel = (j.use.other ?? 0) >= T.pinAt || (j.avoid.other ?? 0) >= T.pinAt;
    const S = j.subagentsUse;
    const subagentLines = S === null ? null : [...new Set(Object.entries(S).filter(([k, v]) => k !== "none" && v >= T.pinAt).flatMap(([k]) => OPTION_LINES.get(k) ?? []))];
    const subagentOther = S !== null && (S.other ?? 0) >= T.pinAt;
    // the default: one single-line option of PIN_subagents_use > defaultAbove, every other option (none included) < pinAt,
    // and the same line a PIN_use pin (review E1)
    let subagentDefault: string | null = null;
    if (S !== null) {
      const top = Object.entries(S).filter(([k, v]) => k !== "none" && k !== "other" && !USER_PIN_FAMILY_KEYS.includes(k) && v > T.defaultAbove);
      if (top.length === 1 && Object.entries(S).every(([k, v]) => k === top[0]![0] || v < T.pinAt)) {
        const line = OPTION_LINES.get(top[0]![0])![0]!;
        if (pins.some((p) => p.line === line)) subagentDefault = line;
      }
    }
    return Object.freeze({
      messageIndex: i.messageIndex, source: "jev" as const, why: null, pins: Object.freeze(pins), excluded: Object.freeze(excluded), ambiguous: Object.freeze(ambiguous), ...uncertainty, otherModel,
      subagentLines: subagentLines === null ? null : Object.freeze(subagentLines), subagentOther, subagentScoped: S === null ? null : subagentLines!.length > 0 || subagentOther,
      subagentDefault, directive: pins.length + excluded.length + ambiguous.length > 0 || otherModel, unknownCause: null,
    });
  }
  const why = j === null ? "not_asked" as const : j.status === "off" ? "jev_off" as const : j.status === "egress_refused" ? "egress_refused" as const
    : j.use === null && j.avoid === null ? "jev_unavailable" as const : "jev_partial" as const;
  const empty = { messageIndex: i.messageIndex, why, otherModel: false, subagentLines: null, subagentOther: false, subagentScoped: null, subagentDefault: null } as const;
  if (i.text === null || i.text === "") return Object.freeze({ ...empty, source: "twin" as const, pins: [], excluded: [], ambiguous: [], directive: false, unknownCause: null });
  if (lexical.unknown.length > 0) return Object.freeze({ ...empty, source: "failsafe" as const, pins: [], excluded: [], ambiguous: [], directive: true, unknownCause: lexical.unknown[0]!.cause });
  const pins = [...lexical.pins.values()].map(({ line, effort, providerGiven }) => Object.freeze({ line, effort, providerGiven }));
  const excluded = [...lexical.excluded];
  const ambiguous = [...new Set(lexical.ambiguous.flatMap((a) => a.lines))];
  return Object.freeze({ ...empty, source: "twin" as const, pins: Object.freeze(pins), excluded: Object.freeze(excluded), ambiguous: Object.freeze(ambiguous), ...uncertainty,
    directive: pins.length + excluded.length + ambiguous.length > 0, unknownCause: null });
}

// ---------------------------------------------------------------- the session

export interface UserDefault { readonly line: string; readonly messageIndex: number }
export type DefaultWhy = "none" | "applies" | "withdrawn_by_later_message" | "withdrawn_non_jev_message" | "withdrawn_excluded" | "several_models";
export interface JevPinScan extends PinScan {
  /** Some Jev-decided message of the current v7 task named an unlisted model as a directive. */
  readonly otherDirective: boolean;
  /** The sub-agent default for unnamed briefs (Jev-decided only, current v7 task only; the twin never creates one). */
  readonly userDefault: UserDefault | null;
  readonly defaultWhy: DefaultWhy;
  readonly sources: Readonly<Record<PinSource, number>>;
}

/**
 * The session's pins and exclusions (every user message, latest statement per base line wins, as the lexical scan) and,
 * from the current v7 task only (messages at or after `taskStart`), the sub-agent default and the unlisted-model hold.
 * Default: the latest Jev message whose PIN_subagents_use gives one confident line (also a PIN_use pin) sets it; a later
 * message whose PIN_subagents_use names anything else, a message of unknown sub-agent scope naming another model, any
 * later exclusion or ambiguity of its line, or any later message Jev did not decide (`textless` messages — no text to decide — aside) withdraws it.
 */
export function sessionPinScan(messages: readonly (MessagePin & { readonly textless?: boolean })[], t: AliasTable, o: { readonly taskStart?: number } = {}): JevPinScan {
  const taskStart = o.taskStart ?? 0;
  const pins = new Map<string, UserPinEntry>();
  const excluded = new Set<string>();
  let ambiguous: PinScan["ambiguous"][number][] = [];
  const unknown: PinScan["unknown"][number][] = [];
  const sources: Record<PinSource, number> = { jev: 0, twin: 0, failsafe: 0 };
  let def: UserDefault | null = null;
  let why: DefaultWhy = "none";
  let otherDirective = false;
  const same = (a: string, b: string) => baseLine(t, a) === baseLine(t, b);
  for (const m of messages) {
    sources[m.source] += 1;
    if (m.unknownCause !== null) unknown.push(Object.freeze({ cause: m.unknownCause, messageIndex: m.messageIndex }));
    const stated = [...m.pins.map((p) => p.line), ...m.excluded, ...m.ambiguous];
    ambiguous = ambiguous.flatMap((a) => {
      const lines = a.lines.filter((l) => !stated.some((s) => same(l, s)));
      return lines.length === 0 ? [] : [Object.freeze({ ...a, lines: Object.freeze(lines) })];
    });
    for (const line of m.ambiguous) {
      for (const k of [...pins.keys(), ...excluded]) if (same(k, line)) { pins.delete(k); excluded.delete(k); }
      ambiguous.push(Object.freeze({ lines: Object.freeze([line]), negated: false, messageIndex: m.messageIndex,
        ...(m.unresolvedNegation?.some((l) => same(l, line)) === true ? { cause: "unresolved_negation" as const } : {}) }));
    }
    for (const line of m.excluded) {
      for (const k of [...pins.keys()]) if (same(k, line)) pins.delete(k);
      for (const k of [...excluded]) if (same(k, line)) excluded.delete(k);
      excluded.add(line);
    }
    for (const p of m.pins) {
      for (const k of [...pins.keys()]) if (same(k, p.line)) pins.delete(k);
      for (const k of [...excluded]) if (same(k, p.line)) excluded.delete(k);
      pins.set(p.line, Object.freeze({ line: p.line, effort: p.effort, providerGiven: p.providerGiven, messageIndex: m.messageIndex }));
    }
    if (m.messageIndex < taskStart) continue; // an earlier v7 task: no default, no unlisted-model hold
    otherDirective ||= m.otherModel;
    if (m.subagentDefault !== null) { def = { line: m.subagentDefault, messageIndex: m.messageIndex }; why = "applies"; continue; }
    if (def === null) {
      if (m.source === "jev" && (m.subagentLines?.length ?? 0) > 1) why = "several_models";
      continue;
    }
    const d = def;
    const hitsDef = m.excluded.some((l) => same(l, d.line)) || m.ambiguous.some((l) => same(l, d.line));
    if (m.source !== "jev") {
      if (m.textless !== true) { def = null; why = "withdrawn_non_jev_message"; }
      else if (hitsDef) { def = null; why = "withdrawn_excluded"; }
      continue;
    }
    if (hitsDef) { def = null; why = "withdrawn_excluded"; continue; }
    const contrarySub = m.subagentOther || (m.subagentLines ?? []).some((l) => !same(l, d.line));
    const contraryUnknown = m.subagentLines === null && (m.otherModel || m.pins.some((p) => !same(p.line, d.line)));
    if (contrarySub || contraryUnknown) { def = null; why = "withdrawn_by_later_message"; }
  }
  return Object.freeze({
    revision: V7_PIN_DETECTOR, pins, excluded, ambiguous: Object.freeze(ambiguous), unknown: Object.freeze(unknown), messagesScanned: messages.length,
    otherDirective, userDefault: def === null ? null : Object.freeze(def), defaultWhy: why, sources: Object.freeze(sources),
  });
}

// ---------------------------------------------------------------- the per-message row (no text; contract in user-pin-jev-row.ts)

export function userPinRowDetail(i: { readonly seq: number; readonly origin: "arrival" | "backfill"; readonly chars: number; readonly questionDigest: string; readonly answers: PinJevAnswers; readonly pin: MessagePin }): UserPinRowDetail {
  const a = i.answers, m = i.pin;
  return Object.freeze({
    schema: V7_USER_PIN_SCHEMA, revision: USER_PIN_JEV_REVISION, questionDigest: i.questionDigest, seq: i.seq, origin: i.origin, chars: i.chars, status: a.status, source: m.source, why: m.why,
    use: a.use === null ? null : { ...a.use }, avoid: a.avoid === null ? null : { ...a.avoid }, subagentsUse: a.subagentsUse === null ? null : { ...a.subagentsUse },
    rotations: { ...a.rotations }, invalid: a.invalid,
    decided: { pins: m.pins.map((p) => p.line), excluded: [...m.excluded], ambiguous: [...m.ambiguous], otherModel: m.otherModel, subagentScoped: m.subagentScoped,
      subagentLines: m.subagentLines === null ? null : [...m.subagentLines], subagentDefault: m.subagentDefault },
    calls: a.calls.length, ms: Math.round(a.ms),
  });
}
