/**
 * Router-v6 candidate Jev questions (Q1–Q7; human approval 2026-10-09) — pure interfaces only, NOT wired into the
 * router. Screen and verdicts: docs/research/2026-10-09-jev-new-questions-screen.md; question file
 * eval/jev/new-questions/questions-nq-v1.json (digest-pinned via questionFileDigest).
 *
 * For each question: (a) a deterministic rule that is its fallback (and, for Q4–Q6, the screen's ground-truth
 * candidate), (b) a parser from Jev answers to a typed fact (fail closed: missing or mistyped → null). Every rule reads
 * visible text only (messages, commands, outputs, diffs); none predicts difficulty or judges correctness.
 */
import type { JevAnswer, JevQuestion, JevQuestionSet } from "../layers/jev/client.ts";
import { RouterV41ContractError } from "./parse.ts";
import { questionFileDigest } from "./trajectory-trigger.ts";

export const NEW_QUESTIONS_REVISION = "new-questions/nq-v1" as const;
export const TURN_RELATIONS = ["new_task", "follow_up", "correction"] as const;
export type TurnRelation = (typeof TURN_RELATIONS)[number];
export const TURN_RELATION_PREFIX = "NQ_turn_relation_r" as const;
export const TURN_RELATION_ROTATIONS = 3;
export const REQUEST_TRAITS = ["needs_images", "needs_current_info", "structured_output", "non_english"] as const;
export type RequestTrait = (typeof REQUEST_TRAITS)[number];
export type QuestionGroup = "Q1" | "Q2" | "Q3" | "Q4" | "Q5" | "Q6" | "Q7";

interface QuestionFileEntry { readonly id: string; readonly group: QuestionGroup; readonly state: string; readonly jev: JevQuestion }

/** Question set (id → jev) of one group (optionally only primary wordings), refused unless the file digest equals `pin`. */
export function newQuestionSet(file: unknown, pin: string, groups: readonly QuestionGroup[], opts: { readonly wordingB?: boolean } = {}): JevQuestionSet {
  const d = questionFileDigest(file);
  if (d !== pin) throw new RouterV41ContractError("new-questions digest", `pin ${pin} != file ${d}`);
  const qs = ((file as { questions?: QuestionFileEntry[] }).questions ?? []).filter((q) => groups.includes(q.group));
  const pick = qs.filter((q) => (opts.wordingB === true ? q.id.endsWith("_b") : !q.id.endsWith("_b")));
  if (pick.length === 0) throw new RouterV41ContractError("new-questions", `no questions for ${groups.join(",")}`);
  return Object.freeze(Object.fromEntries(pick.map((q) => [q.id, q.jev])));
}

const noul = (a: JevAnswer | undefined): number | null => (a?.type === "noul" && Number.isFinite(a.noul) ? a.noul : null);

/** Q1: average the rotations; null unless every rotation is a well-formed choice over TURN_RELATIONS. */
export function turnRelationOf(answers: Readonly<Record<string, JevAnswer>> | null | undefined): { readonly relation: TurnRelation; readonly probabilities: Readonly<Record<TurnRelation, number>> } | null {
  if (!answers) return null;
  const sums: Record<TurnRelation, number> = { new_task: 0, follow_up: 0, correction: 0 };
  for (let k = 0; k < TURN_RELATION_ROTATIONS; k++) {
    const a = answers[`${TURN_RELATION_PREFIX}${k}`];
    if (a?.type !== "choice") return null;
    for (const t of TURN_RELATIONS) { const p = a.probabilities[t]; if (!Number.isFinite(p)) return null; sums[t] += p! / TURN_RELATION_ROTATIONS; }
  }
  const relation = [...TURN_RELATIONS].sort((x, y) => sums[y] - sums[x] || x.localeCompare(y))[0]!;
  return Object.freeze({ relation, probabilities: Object.freeze(sums) });
}

/** Noul fact by question id (Q2–Q7); `_b` wording averaged in when present. null when the primary answer is missing. */
export function nqNoul(answers: Readonly<Record<string, JevAnswer>> | null | undefined, id: string): number | null {
  if (!answers) return null;
  const a = noul(answers[id]);
  if (a === null) return null;
  const b = noul(answers[`${id}_b`]);
  return b === null ? a : (a + b) / 2;
}

// ---------------------------------------------------------------- Q1 / Q2 deterministic cues (v6 §v6.5.1 fallback)

const CORRECTION_CUE = /\b(does ?n[o']?t|did ?n[o']?t|is ?n[o']?t|wo ?n[o']?t|can ?n[o']?t|not) (work|working|compile|run|running|correct|right|load|show|display|change|fix)|\b(i('m| am) )?(still )?getting (an? |the |this |same )?(error|exception)|\b(error|traceback|exception)\b|\bwrong\b|\bincorrect\b|\bstill (not|does|doesn|getting|the same|shows|have|has|fails?)\b|\byou (forgot|missed|did ?n[o']?t|didnt|ignored|misunderstood)\b|\bthat'?s not (what|right|correct)\b|\bnot what i\b|\bsame (error|problem|issue|result)\b|\bfail(s|ed|ing)?\b|\bmistake\b|\bbroken\b|\bno,? (that|it|this)\b/i;
const NEW_TASK_CUE = /\b(new (question|task|topic|problem)|another (question|task|thing|problem|one:)|unrelated|different (question|topic|task|problem)|next question|forget (that|the previous|about (it|that))|moving on|change of topic|now (i want|i need) (a|an|you to) (new|different))\b/i;
const ANAPHORA = /\b(it|this|that|these|those|above|previous|again|also|instead|more|same|the code|your (code|answer|response|reply)|continue|shorter|longer|rewrite|redo)\b/i;
const STOP = new Set("the a an and or of to in on for with is are was be it this that i you me my your we can do how what why please write make give code from as at by not but if so".split(" "));
const words = (t: string): Set<string> => new Set((t.toLowerCase().match(/[a-z_][a-z0-9_]{2,}/g) ?? []).filter((w) => !STOP.has(w)));

export interface TurnCues {
  readonly correction: boolean; readonly newTask: boolean; readonly resend: boolean; readonly overlap: number; readonly relation: TurnRelation;
  /** Which cue rule produced this (absent = the screen's lexical `turnCues`). */
  readonly rule?: typeof TURN_CUES_EXPLICIT_REVISION;
}

/**
 * Deterministic turn relation: follow-up unless a new-task cue (explicit phrase, or a long message with no anaphora and
 * near-zero word overlap with the previous exchange); correction when a correction cue fires and no new-task cue.
 * A verbatim re-send of the previous user message is a follow-up (`resend`).
 */
export function turnCues(prevUser: string, prevAssistant: string, message: string): TurnCues {
  const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
  const resend = norm(prevUser) === norm(message);
  const m = words(message);
  const prev = words(`${prevUser} ${prevAssistant}`);
  const shared = [...m].filter((w) => prev.has(w)).length;
  const overlap = m.size === 0 ? 1 : shared / m.size;
  const explicitNew = NEW_TASK_CUE.test(message);
  const lexicalNew = !resend && message.length >= 40 && overlap < 0.1 && !ANAPHORA.test(message);
  const newTask = explicitNew || lexicalNew;
  const correction = !resend && CORRECTION_CUE.test(message) && !explicitNew;
  const relation: TurnRelation = correction ? "correction" : newTask ? "new_task" : "follow_up";
  return Object.freeze({ correction, newTask, resend, overlap, relation });
}

// ---------------------------------------------------------------- Q1 fallback when Jev is unavailable (explicit cues only)

export const TURN_CUES_EXPLICIT_REVISION = "turn-cues-explicit-v1" as const;
/**
 * Explicit new-task cues (V6-FULL-SMOKE-V1 finding 1): a phrase that announces a new request, at the start of the
 * message or of a sentence. No lexical-overlap reading: a short identifier follow-up ("and what is the value of X?")
 * shares no words with the previous exchange yet continues it.
 */
const EXPLICIT_NEW_TASK = /(^|[.!?\n]\s*)(\/new\b|(ok(ay)?|alright|great|thanks|cool|good|done|perfect)?[,.!]*\s*(new|next|another|different|separate|unrelated) (task|question|topic|problem|request|thing)\b|next\s*:|now,? let'?s (?!(also|fix|test|run|check|verify|try|see|make sure|add (a )?tests?|update (the )?(tests?|docs?)|commit|push)\b)|separately[,:]|on a (separate|different|unrelated) note|switch(ing)? (gears|topics?)|moving on\b|change of topic|forget (that|the previous|about (it|that|this))|start (over|fresh)|unrelated( question)?\s*:)/i;
/** The previous user turn was only a greeting / small talk: the next substantive message starts the first real task. */
const GREETING_ONLY = /^\s*(hi|hello|hey|hiya|howdy|yo|hola|bonjour|hallo|greetings|good (morning|afternoon|evening)|test(ing)?|ping|are you there|talk to me|how are you( doing)?|how'?s it going|what'?s up)\b/i;
const WORK_WORD = /\b(fix|debug|add|implement|write|run|test|tests|build|refactor|review|read|explain|edit|change|update|create|delete|remove|deploy|commit|install|rename|code|function|file|repo|repository|bug|error|script|help|need|want|can you|could you|please)\b/i;
const SMALL_TALK_OR_ACK = /^\s*(hi|hello|hey|thanks?|thank you|ok(ay)?|cool|nice|great|good|yes|no|sure|lol|bye|i'?m (fine|good|ok)|fine|not much)\b[\s\w,!.?']{0,30}$/i;
/** Explicit dissatisfaction with the previous answer. Imperative instructions ("do not run tests", "don't edit") never count. */
const EXPLICIT_CORRECTION = /\b(it|this|that|the (code|fix|test|tests|build|script|change|output|answer|result|command)|your (code|fix|answer|change|solution)) (still )?(does ?n[o']?t|did ?n[o']?t|is ?n[o']?t|wo ?n[o']?t|ca ?n[o']?t|is not|does not|did not) (work|compile|run|pass|build|fix|help|load|change|do what)\b|\b(does ?n[o']?t|did ?n[o']?t|still does ?n[o']?t) work\b|\bnot working\b|\b(i('m| am)|we('re| are)) (still )?getting (an? |the |this |same )?(error|exception)|\bstill (not working|broken|failing|fails|wrong|the same|getting)\b|\byou (forgot|missed|did ?n[o']?t|didnt|ignored|misunderstood|broke)\b|\bthat'?s (not (what|right|correct)|wrong|incorrect)\b|\bnot what i (asked|wanted|meant|said)\b|\b(this|that|it|the (answer|output|result)) (is|was|looks) (wrong|incorrect|broken)\b|\bsame (error|problem|issue|result)( again)?\b|\b(wrong|incorrect) (answer|output|result|file|approach)\b|^\s*(no|nope)\b[,.!]|\byou made a mistake\b|\bthat (broke|did ?n[o']?t)\b/i;

/**
 * Q1/Q2 fallback for real sessions (Jev unavailable): follow-up (stay) unless an EXPLICIT new-task cue fires (or the
 * previous user turn was only a greeting and this one is not small talk: the first real request); a
 * correction only on an explicit dissatisfaction cue (log only). Precision over recall: a missed new task keeps the
 * current action for one more request; a false new task re-runs the start and may switch (cache loss).
 */
export function turnCuesExplicit(prevUser: string, prevAssistant: string, message: string): TurnCues {
  const base = turnCues(prevUser, prevAssistant, message);
  const afterSmallTalk = GREETING_ONLY.test(prevUser) && prevUser.length <= 80 && !WORK_WORD.test(prevUser.replace(/^\s*test(ing)?\b/i, "")) && !SMALL_TALK_OR_ACK.test(message);
  const newTask = !base.resend && (EXPLICIT_NEW_TASK.test(message) || afterSmallTalk);
  const correction = !base.resend && !newTask && EXPLICIT_CORRECTION.test(message);
  const relation: TurnRelation = correction ? "correction" : newTask ? "new_task" : "follow_up";
  return Object.freeze({ correction, newTask, resend: base.resend, overlap: base.overlap, relation, rule: TURN_CUES_EXPLICIT_REVISION });
}

// ---------------------------------------------------------------- Q3 request traits (deterministic first)

export type Tri = boolean | "unknown";
const NON_LATIN = /[Ͱ-ϿЀ-ԯ֐-ۿऀ-෿฀-๿぀-ヿ㐀-鿿가-힯]/g;
const EN_STOP = new Set("the a an and or of to in is are was it this that for with on you i me my what how can be do please write".split(" "));

/** Strip fenced and indented code so traits read the user's own words. */
export function proseOf(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, " ").split("\n").filter((l) => !/^(\s{4}|\t)|[;{}]\s*$|^\s*(def|class|import|from|at |File ")\b/.test(l)).join("\n");
}

export function requestTraitsDet(text: string): Readonly<Record<RequestTrait, Tri>> {
  const prose = proseOf(text);
  const letters = (prose.match(/\p{L}/gu) ?? []).length;
  const nonLatin = (prose.match(NON_LATIN) ?? []).length;
  const toks = prose.toLowerCase().match(/[a-zà-ÿ]+/g) ?? [];
  const enRatio = toks.length === 0 ? 0 : toks.filter((t) => EN_STOP.has(t)).length / toks.length;
  const nonEnglish: Tri = letters < 8 ? "unknown"
    : nonLatin / letters > 0.3 ? true
      : nonLatin / letters > 0.05 ? "unknown"
        : toks.length >= 6 && enRatio >= 0.12 ? false
          : toks.length >= 6 && enRatio < 0.03 ? true : "unknown";
  const imgWord = /\b(image|images|picture|photo|screenshot|diagram|drawing|logo|illustration|png|jpe?g|svg|icon)\b/i;
  const imgYes = /\b(attached|this|the following|my|uploaded|see the|look at the|in the) (image|screenshot|photo|picture|diagram)\b|\b(generate|create|draw|make|design|edit|paint|render) (me )?(an? |the |this )?(image|picture|photo|drawing|logo|illustration|icon)\b/i;
  const imgText = /\b(prompt|midjourney|stable diffusion|dall-?e|alt text|caption|describe)\b/i;
  const needsImages: Tri = !imgWord.test(prose) ? false : imgYes.test(prose) && !imgText.test(prose) ? true : "unknown";
  const timeWord = /\b(today|latest|current(ly)?|news|price|stock|weather|now|this (week|month|year)|recent(ly)?|score|2023|2024|2025|https?:\/\/|www\.)/i;
  const curYes = /\b(today'?s (news|weather|date|price)|latest news|current (price|weather|news|events|exchange rate)|stock price of|weather (in|for|today)|live score|who won (the|last))\b|\bhttps?:\/\/\S+/i;
  const needsCurrentInfo: Tri = !timeWord.test(prose) ? false : curYes.test(prose) ? true : "unknown";
  const fmtWord = /\b(json|yaml|xml|csv|table|tabular|markdown|format|template|columns?)\b/i;
  const fmtYes = /\b(in|as|into|output|return|give( me)?|respond( with)?|format(ted)?( as| in)?|create|make|generate|provide) (a |an |the )?(valid )?(json|yaml|xml|csv|table|markdown table)\b|\bin the following format\b|\buse (this|the following) (format|template)\b/i;
  const structuredOutput: Tri = !fmtWord.test(prose) ? false : fmtYes.test(prose) ? true : "unknown";
  return Object.freeze({ needs_images: needsImages, needs_current_info: needsCurrentInfo, structured_output: structuredOutput, non_english: nonEnglish });
}

// ---------------------------------------------------------------- diffs

export interface DiffFacts { readonly files: readonly string[]; readonly symbols: readonly string[]; readonly changedText: string; readonly headers: string }

export const isTestPath = (p: string): boolean => /(^|\/)(tests?|testing)\/|(^|\/)test_[^/]*$|_tests?\.[a-z]+$|(^|\/)conftest\.py$/.test(p);

export function diffFacts(diff: string): DiffFacts {
  const files: string[] = [];
  const symbols = new Set<string>();
  const changed: string[] = [];
  const headers: string[] = [];
  for (const line of diff.split("\n")) {
    const f = /^\+\+\+ b\/(.+)$/.exec(line) ?? /^diff --git a\/\S+ b\/(\S+)/.exec(line);
    if (f) { if (!files.includes(f[1]!)) files.push(f[1]!); continue; }
    if (line.startsWith("---") || line.startsWith("+++")) continue;
    const h = /^@@[^@]*@@\s*(.*)$/.exec(line);
    if (h) {
      headers.push(h[1]!);
      const s = /\b(?:def|class|function|fn|func)\s+([A-Za-z_]\w*)/.exec(h[1]!);
      if (s) symbols.add(s[1]!);
      continue;
    }
    if (/^[+-]/.test(line)) {
      changed.push(line.slice(1));
      const d = /^\s*(?:async\s+)?(?:def|class|function|fn|func)\s+([A-Za-z_]\w*)/.exec(line.slice(1));
      if (d) symbols.add(d[1]!);
    }
  }
  return Object.freeze({ files: Object.freeze(files), symbols: Object.freeze([...symbols]), changedText: changed.join("\n"), headers: headers.join("\n") });
}

const stemOf = (p: string): string => (p.split("/").at(-1) ?? p).replace(/\.[^.]+$/, "");
const wordIn = (w: string, text: string): boolean => new RegExp(`(^|[^A-Za-z0-9_])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_]|$)`).test(text);

/**
 * Q4 rule: the test-like command after the last edit exercises changed code when its command or output names a changed
 * non-test module stem (≥ 3 chars, not __init__), a changed symbol (≥ 4 chars), or runs a test file changed by the diff
 * or named test_<stem>/<stem>_test. No command → false.
 */
export function coveringTestRule(diff: string, test: { readonly command: string; readonly output: string } | null): boolean {
  if (test === null) return false;
  const d = diffFacts(diff);
  const text = `${test.command}\n${test.output}`;
  const src = d.files.filter((f) => !isTestPath(f));
  const stems = src.map(stemOf).filter((s) => s.length >= 3 && s !== "__init__" && s !== "setup" && s !== "conftest");
  if (stems.some((s) => wordIn(s, text) || wordIn(`test_${s}`, text) || wordIn(`${s}_test`, text))) return true;
  if (d.symbols.filter((s) => s.length >= 4 && !/^test/.test(s)).some((s) => wordIn(s, text))) return true;
  const changedTests = d.files.filter(isTestPath).map((f) => f.split("/").at(-1)!);
  return changedTests.some((t) => text.includes(t) || wordIn(t.replace(/\.[^.]+$/, ""), text));
}

const ISSUE_STOP = new Set("None True False self this that with from import return print error Error Exception TypeError ValueError KeyError AttributeError RuntimeError README python pytest pip http https json yaml".split(" "));

/** Code names an issue mentions: paths, dotted names, backticked identifiers, call-like identifiers. */
export function issueNames(issue: string): { readonly paths: readonly string[]; readonly symbols: readonly string[] } {
  const paths = new Set<string>();
  for (const m of issue.matchAll(/[\w./-]+\.(py|pyi|pyx|js|ts|tsx|rs|go|rb|java|toml|cfg|ini|yaml|yml)\b/g)) paths.add(m[0]);
  const syms = new Set<string>();
  for (const m of issue.matchAll(/`([^`\n]{2,80})`/g)) for (const t of m[1]!.matchAll(/[A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)*/g)) syms.add(t[0]);
  for (const m of issue.matchAll(/\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)\b/g)) if (!/\.(py|js|ts|com|org|io|md|txt|html)$/.test(m[1]!)) syms.add(m[1]!);
  for (const m of issue.matchAll(/\b([A-Za-z_]\w{2,})\(/g)) syms.add(m[1]!);
  for (const m of issue.matchAll(/\b([a-z]+_[a-z_0-9]+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+)\b/g)) syms.add(m[1]!);
  const parts = new Set<string>();
  for (const s of syms) for (const p of s.split(".")) if (p.length >= 4 && !ISSUE_STOP.has(p)) parts.add(p);
  return { paths: [...paths], symbols: [...parts] };
}

/**
 * Q5 rule: true when an issue-named path matches a diff file (basename or suffix), an issue dotted module maps onto a
 * diff file stem, or an issue-named symbol is a symbol whose definition or hunk header the diff changes. "n/a" when the
 * issue names no code (Jev is then the only reader).
 */
export function diffTouchesIssueRule(issue: string, diff: string): boolean | "n/a" {
  const names = issueNames(issue);
  if (names.paths.length === 0 && names.symbols.length === 0) return "n/a";
  const d = diffFacts(diff);
  const base = (p: string) => p.split("/").at(-1)!;
  if (names.paths.some((p) => d.files.some((f) => f.endsWith(p.replace(/^\.?\//, "")) || base(f) === base(p)))) return true;
  const stems = new Set(d.files.filter((f) => !isTestPath(f)).map(stemOf).filter((s) => s !== "__init__"));
  const dirs = new Set(d.files.filter((f) => !isTestPath(f)).flatMap((f) => f.split("/").slice(0, -1)));
  const syms = new Set(d.symbols);
  for (const s of names.symbols) {
    if (syms.has(s) || stems.has(s) || (dirs.has(s) && s.length >= 5)) return true;
    if (wordIn(s, d.headers)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- Q6 error signatures

/** Normalize volatile parts of an error line: numbers, hex addresses, quoted temp paths, long paths → basename. */
export function normalizeErrorText(t: string): string {
  return t
    .replace(/0x[0-9a-f]+/gi, "0xH")
    .replace(/(?:\/[\w.@~+-]+)+\/([\w.@+-]+)/g, "$1")
    .replace(/\b\d+(\.\d+)?\b/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

const EXC_LINE = /^\s*(?:E\s+)?((?:[A-Za-z_][\w]*\.)*[A-Za-z_]\w*(?:Error|Exception|Exit|Interrupt|Failure|Warning)|AssertionError)\b:?(.*)$/;

/**
 * Error signature of one failing output (Q6 rule). Order: failing pytest node ids (`FAILED x::y` / `ERROR x::y`, sorted)
 * plus the last exception type; else the last exception line (type + normalized message); else the first `error:` line;
 * else `exit:<code>:<normalized command head>`. null when the output shows nothing usable.
 */
export function errorSignature(output: string, command = "", exitCode: number | null = null): string | null {
  const lines = output.split("\n");
  const nodes = [...new Set(lines.map((l) => /^(?:FAILED|ERROR)\s+(\S+::\S+|\S+\.py)/.exec(l.trim())?.[1]).filter((x): x is string => x !== undefined))].sort();
  let lastExc: string | null = null;
  let lastExcType: string | null = null;
  for (const l of lines) { const m = EXC_LINE.exec(l); if (m) { lastExcType = m[1]!.split(".").at(-1)!; lastExc = `${lastExcType}:${normalizeErrorText(m[2] ?? "")}`; } }
  if (nodes.length > 0) return `tests:${nodes.join(",")}|${lastExcType ?? "-"}`;
  if (lastExc !== null) return `exc:${lastExc}`;
  const err = lines.find((l) => /\berror\b[:\s]/i.test(l) && !/^\s*(#|\/\/)/.test(l));
  if (err !== undefined) return `err:${normalizeErrorText(err)}`;
  if (exitCode !== null && exitCode !== 0) return `exit:${exitCode}:${normalizeErrorText(command.split("\n")[0] ?? "").slice(0, 60)}`;
  return null;
}

/** Q6 rule: the newest failure's signature equals an earlier failure's signature. */
export function sameErrorAgainRule(newest: string | null, earlier: readonly (string | null)[]): boolean {
  return newest !== null && earlier.some((e) => e !== null && e === newest);
}

// ---------------------------------------------------------------- Q7 cue

const CAUSE_CUE = /\b(root cause|the (bug|issue|problem) is|is caused by|caused by|because|the reason (is|why)|this happens (because|when)|the culprit|that'?s why|which (is )?why|fails because|returns? .{0,40} instead of)\b/i;
const PLAN_CUE = /\b(i('ll| will)|let me|we (need|should) to|i need to|need to|the fix (is|would be|should)|fix (is|this) by|should (be )?(chang|updat|modif)\w*|plan:?)\s+(\w+\s+){0,3}(change|update|modify|add|fix|replace|make|patch|remove|handle|guard|use|pass|implement|wrap|move)\b/i;

/** Q7 cue: some agent message so far states a cause and some states a concrete change. */
export function rootCausePlanCue(agentTexts: readonly string[]): boolean {
  const all = agentTexts.join("\n");
  return CAUSE_CUE.test(all) && PLAN_CUE.test(all);
}
