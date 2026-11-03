/**
 * Router v6 wide task types: recognition (taxonomy v2, data in wide-types.ts).
 *
 * - recognizeWideSignals: deterministic, local. Software types by the frozen builtin task-signals-v2 (counted fully
 *   only with a software domain cue), every other type by the data rules; decisive type, else decisive domain only,
 *   else ambiguous. This is the whole recognition on real sessions while Jev egress is locked (SPEC §5).
 * - detectTraits: visible request facts (images, estimated tokens, script share, patterns, type defaults).
 * - Jev (public content only; the egress-guarded state builder refuses real sessions): hierarchical = domain Choice
 *   (rotated, build-order) → type menu over the smallest prefix of domains with cumulative p ≥ narrowCut; flat
 *   (challenger) = type Choice over all types → narrowed type menu. Optional trait nouls (one batched request).
 *   Signals decide only when Jev is off, unavailable or refused (TASK-TYPES-NARROW-V1 lesson). Jev reads the request
 *   as written: it is never asked about difficulty or quality.
 */

import { known, unknown, type Evidence } from "../contracts/core.ts";
import type { JevAnswer, JevClient, JevQuestionSet, PublicBenchmarkState } from "../layers/jev/client.ts";
import { jevCallLog } from "./decision-log.ts";
import { askWithDeadline } from "./gate-jev.ts";
import { averageTaskChoice, recognizeTaskSignals, type TaskSignalsInput } from "./task-recognition.ts";
import type { JevCallLog } from "./types.ts";
import { decisionMargin, type DecisionMargin } from "./v6-shared.ts";
import { NO_SESSION_CONTEXT, sessionContextSignals, type RepoKind, type SessionContextSignals } from "./session-context-signals.ts";
import { WIDE_OTHER, domainOf, isWideDomain, isWideType, typesOf, type ContextFeature, type Definition, type WideSimpleQuestion, type WideTypesBundle, type WideTypesParams } from "./wide-types.ts";

// ---------------------------------------------------------------- deterministic signals

export interface WideSignalsResult {
  readonly revision: string;
  /** Decisive type (null when only the domain or nothing is decisive). */
  readonly type: string | null;
  readonly domain: string | null;
  readonly via: "type" | "domain" | "ambiguous";
  readonly typeScores: Readonly<Record<string, number>>;
  readonly domainScores: Readonly<Record<string, number>>;
  readonly evidence: string;
  /** Session context used (signals v5 in a code repo), else null (message-only scoring). */
  readonly context: { readonly revision: string; readonly repoKind: RepoKind; readonly applied: boolean; readonly evidence: readonly string[] } | null;
  /** Signals v7 simple-question rule (absent when the signals file has no `simpleQuestion` section). */
  readonly simpleQuestion?: SimpleQuestionResult;
}

export interface SimpleQuestionResult {
  readonly revision: string;
  /** The message is a simple question (short, question form, no code evidence, no change verb). */
  readonly fired: boolean;
  readonly words: number;
  /** Why it fired, or the first condition that failed. */
  readonly why: string;
  readonly trivialArithmetic: boolean;
  /** Needs current information (weather, news, today's price): no pool model has web access → logged unsatisfiable. */
  readonly currentInfo: boolean;
  /** The type the rule replaced (`untyped` for none); null = not applied (did not fire, or a decisive type it keeps). */
  readonly replaced: string | null;
}

/** Simple-question facts of a message (signals v7). Code evidence: the context's message features, else message-only features. */
export function simpleQuestionCheck(sq: WideSimpleQuestion, text: string, context: SessionContextSignals | null): Omit<SimpleQuestionResult, "replaced"> {
  const t = text.trim();
  const words = t === "" ? 0 : t.split(/\s+/).length;
  const m = (context ?? sessionContextSignals(t, NO_SESSION_CONTEXT)).message;
  const code = [m.repoFileMentions.length > 0 && "repo-file", m.pathTokens.length > 0 && "path", m.symbols.length > 0 && "identifier", m.codeBlock && "code-block",
    m.errorOrTrace && "error-trace", m.namesRepoLanguage && "repo-language", sq.codeEvidence.test(t) && "code-pattern"].filter((x): x is string => typeof x === "string");
  const base = { revision: sq.revision, words, trivialArithmetic: sq.trivialArithmetic.test(t), currentInfo: sq.currentInfo.test(t) };
  const no = (why: string) => Object.freeze({ ...base, fired: false, why });
  if (words === 0) return no("empty");
  if (words > sq.maxWords) return no(`${words} words > ${sq.maxWords}`);
  if (!sq.question.test(t)) return no("not a question form");
  if (code.length > 0) return no(`code evidence: ${code.join("|")}`);
  if (sq.changeVerb.test(t)) return no("change verb");
  if (sq.request.test(t)) return no("work request");
  return Object.freeze({ ...base, fired: true, why: `short question (${words} words), no code evidence, no change verb, no work request` });
}

/** Whether a fired simple question replaces `type` (null = untyped). */
export function simpleQuestionReplaces(sq: WideSimpleQuestion, check: Omit<SimpleQuestionResult, "replaced">, type: string | null): boolean {
  if (!check.fired) return false;
  if (type === null || type === sq.type || sq.replaces.includes(type)) return true;
  return type === sq.arithmeticType && check.trivialArithmetic;
}

/** Without a software cue a software type's score drops by this much (a coding-agent rule set must not claim general chat). */
export const SOFTWARE_UNGATED_PENALTY = 2;

/** Context features that open the software gate under `gate: "evidence"`. */
export const CODE_EVIDENCE: readonly ContextFeature[] = Object.freeze(["repoFileMention", "pathToken", "symbols", "codeBlock", "errorOrTrace", "namesRepoLanguage", "changeVerbLead"]);

/** Feature value of a session-context signal (code repo only). */
function contextFeature(ctx: SessionContextSignals, when: ContextFeature, longChars: number): boolean {
  const m = ctx.message;
  switch (when) {
    case "repoFileMention": return m.repoFileMentions.length > 0;
    case "recentFileMention": return m.recentFileMentions.length > 0;
    case "pathToken": return m.pathTokens.length > 0;
    case "symbols": return m.symbols.length > 0;
    case "errorOrTrace": return m.errorOrTrace;
    case "codeRepo": return ctx.repo.kind === "code_repo";
    case "codeBlock": return m.codeBlock;
    case "namesRepoLanguage": return m.namesRepoLanguage;
    case "changeVerbLead": return m.changeVerbLead;
    case "longMessage": return m.chars >= longChars;
  }
}

/**
 * Deterministic recognition. `context` (signals v5 with a `context` section, session-context-signals.ts): applied only
 * when the session is a `code_repo`; otherwise (and always for signals ≤ v4) the scoring is message-only, unchanged.
 */
export function recognizeWideSignals(bundle: WideTypesBundle, input: TaskSignalsInput, context: SessionContextSignals | null = null): WideSignalsResult {
  const { taxonomy: tx, signals: sg } = bundle;
  const text = typeof input.firstUserTurn === "string" ? input.firstUserTurn : "";
  const hits: string[] = [];
  const domainCue: Record<string, number> = {};
  for (const c of sg.domainCues) if (c.re.test(text)) { domainCue[c.domain] = (domainCue[c.domain] ?? 0) + c.w; hits.push(`cue:${c.id}`); }
  const cx = sg.context !== undefined && context !== null && context.repo.kind === "code_repo" ? sg.context : null;
  const ctxTypeAdd: Record<string, number> = {};
  if (cx !== null) {
    if (cx.codeRepo.softwareCue > 0) { domainCue.software = (domainCue.software ?? 0) + cx.codeRepo.softwareCue; hits.push("ctx:code-repo"); }
    for (const f of cx.features) if (f.w !== 0 && contextFeature(context!, f.when, cx.longMessageChars)) {
      if (f.domain !== null) domainCue[f.domain] = (domainCue[f.domain] ?? 0) + f.w;
      else ctxTypeAdd[f.type!] = (ctxTypeAdd[f.type!] ?? 0) + f.w;
      hits.push(`ctx:${f.id}`);
    }
  }
  const messageGate = sg.domainCues.some((c) => c.domain === "software" && c.id === sg.software.gate && c.re.test(text)) || input.repo?.lastCommandFailed === true;
  const codeEvidence = cx !== null && CODE_EVIDENCE.some((f) => contextFeature(context!, f, cx.longMessageChars));
  const contextGate = cx !== null && (cx.codeRepo.gate === "always" || (cx.codeRepo.gate === "evidence" && codeEvidence));
  if (contextGate && !messageGate) hits.push("ctx:gate");
  const gate = messageGate || contextGate;
  const typeScores: Record<string, number> = {};
  // software: builtin task-signals-v2
  const v2 = recognizeTaskSignals(input);
  const v2Scores: Record<string, number> = v2.type === "ambiguous" ? { ...v2.scores } as Record<string, number> : { [v2.type]: v2.score };
  for (const [t, s] of Object.entries(v2Scores)) {
    const v = gate ? s : s - SOFTWARE_UNGATED_PENALTY;
    if (v > 0) typeScores[t] = v;
  }
  hits.push(`v2:${v2.type}${gate ? "" : "(ungated)"}`);
  // other types: data rules
  const intent: Record<string, number> = {};
  const topical: Record<string, number> = {};
  for (const r of sg.rules) if (r.re.test(text)) {
    const m = r.kind === "intent" ? intent : topical;
    m[r.type] = (m[r.type] ?? 0) + r.w;
    hits.push(`${r.type}:${r.id}`);
  }
  for (const t of new Set([...Object.keys(intent), ...Object.keys(topical)])) typeScores[t] = (typeScores[t] ?? 0) + (intent[t] ?? 0) + (topical[t] ?? 0);
  if (cx !== null) {
    const sw = new Set(typesOf(tx, "software"));
    // Context rules on software types count only with the gate open (same rule as task-signals-v2's scores).
    const holds = (fs: readonly ContextFeature[] | undefined, dflt: boolean) => (fs === undefined ? dflt : fs.some((f) => contextFeature(context!, f, cx.longMessageChars)));
    for (const r of cx.rules) if ((gate || !sw.has(r.type)) && holds(r.requires, true) && !holds(r.excludes, false) && r.re.test(text)) { ctxTypeAdd[r.type] = (ctxTypeAdd[r.type] ?? 0) + r.w; hits.push(`ctx:${r.type}:${r.id}`); }
    for (const t of Object.keys(typeScores)) {
      const v = !gate ? typeScores[t]! : sw.has(t) ? typeScores[t]! + cx.codeRepo.softwareTypeBoost : typeScores[t]! - cx.codeRepo.nonSoftwarePenalty;
      if (v > 0) typeScores[t] = v; else delete typeScores[t];
    }
    for (const [t, v] of Object.entries(ctxTypeAdd)) { const x = (typeScores[t] ?? 0) + v; if (x > 0) typeScores[t] = x; else delete typeScores[t]; }
  }
  const domainScores: Record<string, number> = { ...domainCue };
  for (const d of tx.domains) {
    const best = Math.max(0, ...typesOf(tx, d.id).map((t) => typeScores[t] ?? 0));
    const v = (domainCue[d.id] ?? 0) + best;
    if (v > 0) domainScores[d.id] = v; else delete domainScores[d.id];
  }
  const rank = (m: Record<string, number>) => Object.entries(m).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const evidence = `${sg.revision}: ${hits.join(",") || "no signal"}`;
  const out = (type: string | null, domain: string | null, via: WideSignalsResult["via"]): WideSignalsResult =>
    Object.freeze({ revision: sg.revision, type, domain, via, typeScores: Object.freeze(typeScores), domainScores: Object.freeze(domainScores), evidence,
      context: sg.context === undefined || context === null ? null : Object.freeze({ revision: `${sg.context.revision}+${context.revision}`, repoKind: context.repo.kind, applied: cx !== null, evidence: context.evidence }) });
  const rt = rank(typeScores);
  const d = sg.decision;
  const rd = rank(domainScores);
  const base: WideSignalsResult = rt[0] !== undefined && rt[0][1] >= d.minScore && rt[0][1] - (rt[1]?.[1] ?? 0) >= d.minMargin ? out(rt[0][0], domainOf(tx, rt[0][0]), "type")
    : rd[0] !== undefined && rd[0][1] >= d.domainMinScore && rd[0][1] - (rd[1]?.[1] ?? 0) >= d.domainMinMargin ? out(null, rd[0][0], "domain")
      : out(null, null, "ambiguous");
  const sq = sg.simpleQuestion;
  if (sq === undefined) return base;
  // Signals v7: a simple question is typed in every session (code repo included), replacing only an untyped result,
  // the target type or a `replaces` type, and math only for trivial arithmetic.
  const check = simpleQuestionCheck(sq, text, context);
  if (!simpleQuestionReplaces(sq, check, base.type)) return Object.freeze({ ...base, simpleQuestion: Object.freeze({ ...check, replaced: null }) });
  const tag = `simple-question:${base.type ?? "untyped"}→${sq.type}${check.trivialArithmetic ? ":arithmetic" : ""}${check.currentInfo ? ":current-info" : ""}`;
  return Object.freeze({ ...out(sq.type, domainOf(tx, sq.type), "type"), evidence: `${evidence},${tag}`, simpleQuestion: Object.freeze({ ...check, replaced: base.type ?? "untyped" }) });
}

// ---------------------------------------------------------------- traits

export type TraitSource = "builtin" | "pattern" | "type_default" | "default" | "jev" | "unknown";
export interface TraitValue { readonly value: boolean | null; readonly source: TraitSource; readonly evidence: string }
export type TraitMap = Readonly<Record<string, TraitValue>>;

export interface TraitInput {
  readonly text: string;
  /** Attached images on this user message (Phi before_agent_start event.images). */
  readonly imageCount: number | null;
  /** Session context tokens before this message (null = unknown). */
  readonly contextTokens: number | null;
  /** Recognized type (type_default traits), or null. */
  readonly type: string | null;
}

/** Share of letters outside the Latin script (0 when no letters). */
export function nonLatinShare(text: string): number {
  const letters = [...text].filter((ch) => /\p{L}/u.test(ch));
  if (letters.length === 0) return 0;
  return letters.filter((ch) => !/\p{Script=Latin}/u.test(ch)).length / letters.length;
}
export const NON_LATIN_SHARE_MIN = 0.3;
/** ~3.5 characters per token (declared; English prose is ~4, code and CJK fewer). */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 3.5);

export function detectTraits(bundle: WideTypesBundle, input: TraitInput): TraitMap {
  const out: Record<string, TraitValue> = {};
  const minWindow = Math.min(...Object.values(bundle.capabilities.models).map((m) => m.contextWindow));
  for (const t of bundle.traits.traits) {
    const p = t.patterns.find((x) => x.re.test(input.text));
    let v: TraitValue;
    switch (t.builtin) {
      case "attached_images":
        v = input.imageCount === null ? { value: null, source: "unknown", evidence: "image count unknown" } : { value: input.imageCount > 0, source: "builtin", evidence: `${input.imageCount} attached image(s)` };
        break;
      case "estimated_tokens": {
        const est = (input.contextTokens ?? 0) + estimateTokens(input.text);
        const limit = minWindow - bundle.capabilities.safetyMarginTokens;
        v = input.contextTokens === null && est <= limit
          ? { value: false, source: "builtin", evidence: `request alone ~${est} tokens ≤ ${limit} (session context unknown)` }
          : { value: est > limit, source: "builtin", evidence: `~${est} tokens vs smallest window ${minWindow} − margin ${bundle.capabilities.safetyMarginTokens}` };
        break;
      }
      case "script_share": {
        const s = nonLatinShare(input.text);
        v = s >= NON_LATIN_SHARE_MIN ? { value: true, source: "builtin", evidence: `non-Latin letters ${s.toFixed(2)}` }
          : p !== undefined ? { value: true, source: "pattern", evidence: p.id } : { value: false, source: "default", evidence: `non-Latin letters ${s.toFixed(2)}; no pattern` };
        break;
      }
      case "type_default":
        v = input.type !== null && t.typeDefaults.includes(input.type) ? { value: true, source: "type_default", evidence: `type ${input.type}` }
          : p !== undefined ? { value: true, source: "pattern", evidence: p.id } : { value: false, source: "default", evidence: input.type === null ? "type unknown; no pattern" : `type ${input.type}; no pattern` };
        break;
      default:
        v = p !== undefined ? { value: true, source: "pattern", evidence: p.id } : { value: false, source: "default", evidence: "no pattern" };
    }
    out[t.id] = Object.freeze(v);
  }
  return Object.freeze(out);
}

/** Traits Jev may be asked about: askable and not already decided by a builtin, a pattern or a type default. */
export function traitsToAsk(bundle: WideTypesBundle, traits: TraitMap): string[] {
  return bundle.traits.traits.filter((t) => t.jevAskable && traits[t.id]?.source === "default").map((t) => t.id);
}

export function mergeJevTraits(bundle: WideTypesBundle, traits: TraitMap, answers: Readonly<Record<string, JevAnswer>> | null, asked: readonly string[]): TraitMap {
  if (answers === null) return traits;
  const out: Record<string, TraitValue> = { ...traits };
  for (const tId of asked) {
    const a = answers[`${bundle.questions.traitPrefix}${tId}`];
    if (a === undefined || a.type !== "noul") continue;
    out[tId] = Object.freeze({ value: a.noul >= bundle.traits.jevThreshold, source: "jev" as const, evidence: `jev noul ${a.noul.toFixed(3)} vs ${bundle.traits.jevThreshold}` });
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------- Jev questions

export const optionText = (d: Definition): string => `what: ${d.what}; not_for: ${d.not_for}; examples: ${d.examples}`;
const defOf = (bundle: WideTypesBundle, key: string, level: "domain" | "type"): Definition => {
  if (key === WIDE_OTHER) return bundle.taxonomy.other;
  const d = level === "domain" ? bundle.taxonomy.domains.find((x) => x.id === key) : bundle.taxonomy.types.find((x) => x.id === key);
  if (d === undefined) throw new TypeError(`wide questions: unknown ${level} ${key}`);
  return d;
};

function rotated(options: readonly string[], prefix: string, instructions: string, rotations: number, text: (k: string) => string): JevQuestionSet {
  const out: Record<string, JevQuestionSet[string]> = {};
  const n = options.length;
  for (let p = 0; p < rotations; p++) {
    const k = Math.round((p * n) / rotations) % n;
    const order = [...options.slice(k), ...options.slice(0, k)];
    out[`${prefix}${p}`] = Object.freeze({ type: "choice" as const, instructions, criteria: Object.freeze(Object.fromEntries(order.map((o) => [o, text(o)]))) });
  }
  return Object.freeze(out);
}

/** Domain L1: every domain + other in file order, rotated. */
export function domainQuestions(bundle: WideTypesBundle): JevQuestionSet {
  const q = bundle.questions;
  return rotated([...bundle.taxonomy.domains.map((d) => d.id), WIDE_OTHER], q.domainL1.prefix, q.domainL1.instructions, q.rotations, (k) => optionText(defOf(bundle, k, "domain")));
}
/** Flat L1 (challenger): every type + other in file order, rotated. */
export function flatQuestions(bundle: WideTypesBundle): JevQuestionSet {
  const q = bundle.questions;
  return rotated([...bundle.taxonomy.types.map((t) => t.id), WIDE_OTHER], q.flatL1.prefix, q.flatL1.instructions, q.rotations, (k) => optionText(defOf(bundle, k, "type")));
}
/** Type menu: sorted base, rotated. */
export function typeMenuQuestions(bundle: WideTypesBundle, menu: readonly string[]): JevQuestionSet {
  if (menu.length < 2 || menu.some((t) => t !== WIDE_OTHER && !isWideType(bundle.taxonomy, t))) throw new TypeError(`wide type menu: invalid ${menu.join(",")}`);
  const q = bundle.questions;
  return rotated([...menu].sort(), q.typeMenu.prefix, q.typeMenu.instructions, q.rotations, (k) => optionText(defOf(bundle, k, "type")));
}
export function traitQuestions(bundle: WideTypesBundle, ids: readonly string[]): JevQuestionSet {
  const out: Record<string, JevQuestionSet[string]> = {};
  for (const tId of ids) {
    const t = bundle.traits.traits.find((x) => x.id === tId);
    if (t === undefined || t.jevQuestion === null) throw new TypeError(`trait ${tId} is not Jev-askable`);
    out[`${bundle.questions.traitPrefix}${tId}`] = Object.freeze({ type: "noul" as const, instructions: t.jevQuestion });
  }
  return Object.freeze(out);
}

type Choice = { readonly type: string; readonly probabilities: Readonly<Record<string, number>> };
const ranked = (c: Choice): [string, number][] => Object.entries(c.probabilities).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

/** Hierarchical menu: types of the smallest domain prefix with cumulative p ≥ cut (+ `other` when it is in the prefix). */
export function domainMenu(bundle: WideTypesBundle, l1: Choice, p: WideTypesParams["recognition"]): { readonly domains: string[]; readonly menu: string[] } {
  const domains: string[] = [];
  const menu: string[] = [];
  let cum = 0;
  for (const [d, pr] of ranked(l1)) {
    if (domains.length >= p.maxDomains || (domains.length >= p.minDomains && cum >= p.narrowCut)) break;
    if (d !== WIDE_OTHER && !isWideDomain(bundle.taxonomy, d)) continue;
    const add = d === WIDE_OTHER ? [WIDE_OTHER] : [...typesOf(bundle.taxonomy, d)];
    if (domains.length > 0 && menu.length + add.length > p.maxOptions) break;
    domains.push(d);
    menu.push(...add);
    cum += pr;
  }
  return { domains, menu };
}

/** Flat menu: smallest prefix of the type ranking with cumulative p ≥ cut (min/max options). */
export function flatMenu(bundle: WideTypesBundle, l1: Choice, p: WideTypesParams["recognition"]): string[] {
  const out: string[] = [];
  let cum = 0;
  for (const [t, pr] of ranked(l1)) {
    if (out.length >= p.maxOptions || (out.length >= p.minOptions && cum >= p.narrowCut)) break;
    if (t !== WIDE_OTHER && !isWideType(bundle.taxonomy, t)) continue;
    out.push(t);
    cum += pr;
  }
  return out;
}

/** Domain mass from a type distribution (flat mode). */
export function domainMass(bundle: WideTypesBundle, c: Choice): Record<string, number> {
  const m: Record<string, number> = {};
  for (const [t, p] of Object.entries(c.probabilities)) {
    const d = t === WIDE_OTHER ? WIDE_OTHER : domainOf(bundle.taxonomy, t);
    if (d !== null) m[d] = (m[d] ?? 0) + p;
  }
  return m;
}

// ---------------------------------------------------------------- pure decision from answers (shared by runtime and the offline scorer)

export type WideVia = "jev_l1" | "jev_l2_menu" | "jev_domain_only" | "deterministic_type" | "deterministic_domain" | "none";

export interface WideDecision {
  readonly type: string | null;
  readonly domain: string | null;
  /** Probability of the chosen type (or domain when only the domain is known); 1 for deterministic; null for none. */
  readonly probability: number | null;
  readonly via: WideVia;
  readonly menu: readonly string[] | null;
  readonly reason: string;
}

/**
 * Jev answers → decision. `l1` = domain Choice (hierarchical) or type Choice (flat); `l2` = type menu Choice or
 * unknown (menu < 2 options or not asked). A final `other` (or nothing) keeps the domain only when its L1 mass ≥
 * domainMinProbability.
 */
export function decideWide(bundle: WideTypesBundle, mode: WideTypesParams["recognition"]["mode"], p: WideTypesParams["recognition"], l1: Choice, l2: Evidence<Choice>, menu: readonly string[]): WideDecision {
  const tx = bundle.taxonomy;
  const dm = mode === "hierarchical" ? l1.probabilities : domainMass(bundle, l1);
  const topDomain = ranked({ type: "", probabilities: dm }).find(([d]) => d !== WIDE_OTHER && isWideDomain(tx, d));
  let type: string | null = null;
  let prob = 0;
  let via: WideVia = "jev_l1";
  if (l2.state === "known") {
    type = l2.value.type;
    prob = l2.value.probabilities[type] ?? 0;
    via = "jev_l2_menu";
  } else if (mode === "hierarchical") {
    const only = menu.filter((t) => t !== WIDE_OTHER);
    if (menu.length === 1 && only.length === 1) { type = only[0]!; prob = l1.probabilities[domainOf(tx, type)!] ?? 0; }
  } else {
    type = l1.type;
    prob = l1.probabilities[type] ?? 0;
  }
  const menuOut = Object.freeze([...menu]);
  if (type !== null && isWideType(tx, type)) return Object.freeze({ type, domain: domainOf(tx, type), probability: prob, via, menu: menuOut, reason: `${via} ${type} ${prob.toFixed(3)}` });
  if (topDomain !== undefined && topDomain[1] >= p.domainMinProbability) {
    return Object.freeze({ type: null, domain: topDomain[0], probability: topDomain[1], via: "jev_domain_only" as const, menu: menuOut, reason: `final ${type ?? "none"}; domain ${topDomain[0]} ${topDomain[1].toFixed(3)}` });
  }
  return Object.freeze({ type: null, domain: null, probability: null, via: "none" as const, menu: menuOut, reason: `final ${type ?? "none"}; no domain ≥ ${p.domainMinProbability}` });
}

export function decideFromSignals(s: WideSignalsResult, why: string): WideDecision {
  if (s.via === "type") return Object.freeze({ type: s.type, domain: s.domain, probability: 1, via: "deterministic_type" as const, menu: null, reason: `${why}; ${s.evidence}` });
  if (s.via === "domain") return Object.freeze({ type: null, domain: s.domain, probability: 1, via: "deterministic_domain" as const, menu: null, reason: `${why}; ${s.evidence}` });
  return Object.freeze({ type: null, domain: null, probability: null, via: "none" as const, menu: null, reason: `${why}; ${s.evidence}` });
}

// ---------------------------------------------------------------- async orchestration

export interface WideRecognition {
  readonly decision: WideDecision;
  readonly signals: WideSignalsResult;
  readonly traits: TraitMap;
  readonly l1: Evidence<Choice>;
  readonly l2: Evidence<Choice>;
  readonly jevCalls: readonly JevCallLog[];
  readonly margin: DecisionMargin | null;
  readonly jevStatus: "asked" | "off" | "refused" | "unavailable";
}

export interface WideRecognitionInput {
  readonly bundle: WideTypesBundle;
  readonly params: WideTypesParams;
  readonly signals: TaskSignalsInput;
  /** Session-context signals (used only when params.context.signals is on and the session is a code repo). */
  readonly context?: SessionContextSignals | null;
  readonly traitInput: Omit<TraitInput, "type" | "text">;
  readonly jev: JevClient | null;
  readonly jevEnabled: boolean;
  /** Egress-guarded state builder; throws (refusal) on real sessions until production rollout. */
  readonly state: () => PublicBenchmarkState;
  readonly pinnedModel: string;
  readonly now: () => number;
}

async function ask(input: WideRecognitionInput, state: PublicBenchmarkState, qs: JevQuestionSet): Promise<{ answers: Readonly<Record<string, JevAnswer>> | null; log: JevCallLog | null; why: string }> {
  const r = await askWithDeadline(input.jev!, state, qs, input.params.recognition.deadlineMs, input.now);
  if (r.kind === "egress_refused") return { answers: null, log: jevCallLog("recognition", input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: r.latencyMs }), why: "egress refused" };
  if (r.kind === "deadline") return { answers: null, log: jevCallLog("recognition", input.pinnedModel, { ok: false, failure: "deadline", latencyMs: r.latencyMs }), why: "deadline" };
  if (r.kind === "threw") return { answers: null, log: null, why: `client threw ${r.name}` };
  const log = jevCallLog("recognition", input.pinnedModel, r.result);
  if (!r.result.ok || log.outcome !== "ok") return { answers: null, log, why: `jev ${log.outcome}` };
  return { answers: r.result.answers as Readonly<Record<string, JevAnswer>>, log, why: "ok" };
}

export async function recognizeWide(input: WideRecognitionInput): Promise<WideRecognition> {
  const { bundle, params } = input;
  const signals = recognizeWideSignals(bundle, input.signals, params.context?.signals === true ? input.context ?? null : null);
  const text = typeof input.signals.firstUserTurn === "string" ? input.signals.firstUserTurn : "";
  const calls: JevCallLog[] = [];
  const traitsFor = (type: string | null) => detectTraits(bundle, { ...input.traitInput, text, type });
  const fallback = (why: string, status: WideRecognition["jevStatus"]): WideRecognition => {
    const decision = decideFromSignals(signals, why);
    return Object.freeze({ decision, signals, traits: traitsFor(decision.type), l1: unknown(why), l2: unknown("not asked"), jevCalls: Object.freeze(calls), margin: null, jevStatus: status });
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
  const mode = params.recognition.mode;
  const q1 = mode === "hierarchical" ? domainQuestions(bundle) : flatQuestions(bundle);
  const prefix1 = mode === "hierarchical" ? bundle.questions.domainL1.prefix : bundle.questions.flatL1.prefix;
  const a = await ask(input, state, q1);
  if (a.log !== null) calls.push(a.log);
  const l1c = a.answers === null ? null : averageTaskChoice(a.answers, prefix1, bundle.questions.rotations);
  if (l1c === null) return fallback(`L1 ${a.answers === null ? a.why : "answers unusable"}`, "unavailable");
  const menu = mode === "hierarchical" ? domainMenu(bundle, l1c, params.recognition).menu : flatMenu(bundle, l1c, params.recognition);
  let l2: Evidence<Choice> = unknown("menu has < 2 options");
  if (menu.length >= 2) {
    const b = await ask(input, state, typeMenuQuestions(bundle, menu));
    if (b.log !== null) calls.push(b.log);
    const c = b.answers === null ? null : averageTaskChoice(b.answers, bundle.questions.typeMenu.prefix, bundle.questions.rotations);
    l2 = c === null ? unknown(b.answers === null ? b.why : "answers unusable") : known(c, `jev:${input.pinnedModel}:${bundle.questions.typeMenu.prefix}x${bundle.questions.rotations}`);
  }
  let decision = decideWide(bundle, mode, params.recognition, l1c, l2, menu);
  // Signals v7: the deterministic simple-question rule also holds over a Jev decision (same replace rule).
  const sq = bundle.signals.simpleQuestion;
  if (sq !== undefined && signals.simpleQuestion !== undefined && simpleQuestionReplaces(sq, signals.simpleQuestion, decision.type)) {
    decision = Object.freeze({ type: sq.type, domain: domainOf(bundle.taxonomy, sq.type), probability: 1, via: "deterministic_type" as const, menu: decision.menu,
      reason: `simple question (${signals.simpleQuestion.why}) over ${decision.reason}` });
  }
  let traits = traitsFor(decision.type);
  if (params.traits.jev) {
    const askIds = traitsToAsk(bundle, traits);
    if (askIds.length > 0) {
      const t = await ask(input, state, traitQuestions(bundle, askIds));
      if (t.log !== null) calls.push(t.log);
      traits = mergeJevTraits(bundle, traits, t.answers, askIds);
    }
  }
  const final = l2.state === "known" ? l2.value : l1c;
  return Object.freeze({ decision, signals, traits, l1: known(l1c, `jev:${input.pinnedModel}:${prefix1}x${bundle.questions.rotations}`), l2, jevCalls: Object.freeze(calls),
    margin: decisionMargin(l2.state === "known" ? "wide_type_menu" : mode === "hierarchical" ? "wide_domain_l1" : "wide_type_l1", final.probabilities), jevStatus: "asked" });
}
