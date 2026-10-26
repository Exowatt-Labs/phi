/**
 * Router v7 user-pin detector (`user-pin/v1`, docs/spec/router-v7.md §v7.8.3): which sub-agent briefs the user pinned.
 * Reads only the user's own messages (never assistant text, tool output or files), read-only, against the digest-pinned
 * alias table `eval/catalogue/model-aliases-v1.json`. Pure except `loadAliasTable` (one pinned file read).
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { EFFORT_LEVELS, type EffortLevel } from "../contracts/core.ts";

export const V7_PIN_DETECTOR = "user-pin/v1" as const;
/** The alias table, pinned by the sha256 of its bytes; params.v7.subagents.pinDetector.aliases must name this path. */
export const V7_MODEL_ALIASES = Object.freeze({
  revision: "model-aliases/v1",
  path: "eval/catalogue/model-aliases-v1.json",
  sha256: "9013ab75266c1f0d3f503953f5e6094e23472443d9443770e5d1a52fba6679c6",
});
/** A user message above this many UTF-8 bytes is not scanned (pin_unknown). */
export const PIN_SCAN_MAX_BYTES = 64 * 1024;

const ALIAS_KINDS = ["pool_alias", "served_id", "vendor_name", "ambiguous"] as const;
type AliasKind = (typeof ALIAS_KINDS)[number];

export interface AliasLine { readonly pool: boolean; readonly served: string | null; readonly base: string | null }
export interface AliasTable {
  readonly providers: readonly string[];
  readonly lines: Readonly<Record<string, AliasLine>>;
  /** Normalised phrase (lower case, single spaces) → model lines; two or more lines = ambiguous. */
  readonly phrases: ReadonlyMap<string, { readonly lines: readonly string[]; readonly kind: AliasKind }>;
  readonly maxPhraseTokens: number;
}

const fail = (where: string, why: string): never => { throw new TypeError(`${where}: ${why}`); };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const norm = (s: string): string => s.toLowerCase().trim().split(/\s+/).join(" ");

/** Fail-closed parser of the alias table. */
export function parseAliasTable(raw: unknown): AliasTable {
  const w = "model-aliases";
  if (!isObj(raw)) fail(w, "not an object");
  const o = raw as Record<string, unknown>;
  const keys = ["schema", "revision", "source", "providers", "lines", "aliases"];
  for (const k of Object.keys(o)) if (!keys.includes(k)) fail(w, `unknown key ${JSON.stringify(k)}`);
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(w, `missing key ${JSON.stringify(k)}`);
  if (o.schema !== "phi-router.model-aliases.v1") fail(`${w}.schema`, "must be phi-router.model-aliases.v1");
  if (o.revision !== V7_MODEL_ALIASES.revision) fail(`${w}.revision`, `must be ${V7_MODEL_ALIASES.revision}`);
  if (!Array.isArray(o.providers) || o.providers.length === 0 || !o.providers.every((p) => typeof p === "string" && /^[a-z0-9._-]+$/.test(p))) fail(`${w}.providers`, "must be a non-empty list of provider ids");
  if (!isObj(o.lines)) fail(`${w}.lines`, "not an object");
  const lines: Record<string, AliasLine> = {};
  for (const [k, v] of Object.entries(o.lines as Record<string, unknown>)) {
    if (!/^[a-z0-9._-]+\/[a-z0-9._:-]+$/.test(k)) fail(`${w}.lines`, `${k} is not provider/model`);
    if (!isObj(v)) fail(`${w}.lines.${k}`, "not an object");
    const e = v as Record<string, unknown>;
    for (const kk of Object.keys(e)) if (!["pool", "served", "base"].includes(kk)) fail(`${w}.lines.${k}`, `unknown key ${JSON.stringify(kk)}`);
    if (typeof e.pool !== "boolean") fail(`${w}.lines.${k}.pool`, "not a boolean");
    if (e.served !== null && typeof e.served !== "string") fail(`${w}.lines.${k}.served`, "not a string or null");
    if (e.base !== undefined && typeof e.base !== "string") fail(`${w}.lines.${k}.base`, "not a string");
    lines[k] = Object.freeze({ pool: e.pool as boolean, served: (e.served as string | null) ?? null, base: (e.base as string | undefined) ?? null });
  }
  for (const [k, l] of Object.entries(lines)) if (l.base !== null && lines[l.base] === undefined) fail(`${w}.lines.${k}.base`, `${l.base} is not a line`);
  if (!Array.isArray(o.aliases) || o.aliases.length === 0) fail(`${w}.aliases`, "must be a non-empty array");
  const phrases = new Map<string, { lines: readonly string[]; kind: AliasKind }>();
  let maxPhraseTokens = 1;
  (o.aliases as unknown[]).forEach((a, i) => {
    const aw = `${w}.aliases[${i}]`;
    if (!isObj(a)) fail(aw, "not an object");
    const r = a as Record<string, unknown>;
    for (const kk of Object.keys(r)) if (!["phrase", "lines", "kind"].includes(kk)) fail(aw, `unknown key ${JSON.stringify(kk)}`);
    if (typeof r.phrase !== "string" || norm(r.phrase) === "" || norm(r.phrase) !== r.phrase) fail(`${aw}.phrase`, "must be a normalised (lower case, single-spaced) phrase");
    if (!Array.isArray(r.lines) || r.lines.length === 0 || !r.lines.every((l) => typeof l === "string" && lines[l] !== undefined)) fail(`${aw}.lines`, "must list one or more declared lines");
    const kind = r.kind as AliasKind;
    if (!ALIAS_KINDS.includes(kind)) fail(`${aw}.kind`, `must be one of ${ALIAS_KINDS.join(", ")}`);
    if ((kind === "ambiguous") !== ((r.lines as string[]).length >= 2)) fail(`${aw}.kind`, "ambiguous iff two or more lines");
    if (phrases.has(r.phrase as string)) fail(`${aw}.phrase`, `duplicate phrase ${JSON.stringify(r.phrase)}`);
    phrases.set(r.phrase as string, Object.freeze({ lines: Object.freeze([...(r.lines as string[])]), kind }));
    maxPhraseTokens = Math.max(maxPhraseTokens, (r.phrase as string).split(" ").length);
  });
  return Object.freeze({ providers: Object.freeze([...(o.providers as string[])]), lines: Object.freeze(lines), phrases, maxPhraseTokens });
}

/** The pinned alias table; any other path, or bytes whose sha256 is not the pin, is refused (fail closed). */
export function loadAliasTable(path: string, repoRoot: URL = new URL("../../", import.meta.url)): AliasTable {
  if (path !== V7_MODEL_ALIASES.path) fail("params.v7.subagents.pinDetector.aliases", `must be the pinned ${V7_MODEL_ALIASES.path}`);
  const bytes = readFileSync(new URL(path, repoRoot));
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== V7_MODEL_ALIASES.sha256) fail(path, `sha256 ${sha} is not the pinned ${V7_MODEL_ALIASES.sha256}`);
  return parseAliasTable(JSON.parse(bytes.toString("utf8")));
}

// ---------------------------------------------------------------- refs

const EFFORTS = EFFORT_LEVELS as readonly string[];
/** The base line of a 1M variant (exowatt-1m/opus → exowatt/opus); other lines map to themselves. */
export const baseLine = (t: AliasTable, line: string): string => t.lines[line]?.base ?? line;

export type ResolvedRef =
  | { readonly kind: "line"; readonly line: string; readonly providerId: string; readonly modelId: string; readonly effort: EffortLevel | null; readonly providerGiven: string | null }
  | { readonly kind: "ambiguous"; readonly lines: readonly string[]; readonly effort: EffortLevel | null }
  /** A bare model id outside the table (Phi resolves it against the registry at spawn). */
  | { readonly kind: "unresolved"; readonly modelId: string; readonly effort: EffortLevel | null }
  | { readonly kind: "invalid"; readonly why: string };

/** Split `<model>[:@]<effort>`; a suffix that is not an effort level leaves the whole string as the model. */
function splitEffort(s: string): { model: string; effort: EffortLevel | null; badSuffix: string | null } {
  const i = Math.max(s.lastIndexOf(":"), s.lastIndexOf("@"));
  if (i <= 0) return { model: s, effort: null, badSuffix: null };
  const suf = s.slice(i + 1);
  return EFFORTS.includes(suf) ? { model: s.slice(0, i), effort: suf as EffortLevel, badSuffix: null } : { model: s, effort: null, badSuffix: suf };
}

/** A model ref as a brief, a preference block or a command writes it (Phi `--model` grammar; `@` read too). */
export function resolveModelRef(ref: string, t: AliasTable): ResolvedRef {
  const s = ref.trim().toLowerCase();
  if (s === "" || /\s/.test(s)) return { kind: "invalid", why: "empty or contains whitespace" };
  const slash = s.indexOf("/");
  const provider = slash > 0 ? s.slice(0, slash) : null;
  const rest = slash > 0 ? s.slice(slash + 1) : s;
  if (rest === "" || rest.includes("/")) return { kind: "invalid", why: "not provider/model[:level]" };
  const whole = t.phrases.get(rest);
  const { model, effort, badSuffix } = whole !== undefined ? { model: rest, effort: null, badSuffix: null } : splitEffort(rest);
  if (provider !== null) {
    if (badSuffix !== null && t.providers.includes(provider)) return { kind: "invalid", why: `:${badSuffix} is not a thinking level` };
    if (!/^[a-z0-9._-]+$/.test(provider) || !/^[a-z0-9._:-]+$/.test(model)) return { kind: "invalid", why: "malformed provider or model id" };
    return { kind: "line", line: `${provider}/${model}`, providerId: provider, modelId: model, effort, providerGiven: provider };
  }
  const hit = t.phrases.get(model);
  if (hit === undefined) {
    if (badSuffix !== null) return { kind: "invalid", why: `:${badSuffix} is not a thinking level` };
    return /^[a-z0-9._:-]+$/.test(model) ? { kind: "unresolved", modelId: model, effort } : { kind: "invalid", why: "malformed model id" };
  }
  if (hit.lines.length !== 1) return { kind: "ambiguous", lines: hit.lines, effort };
  const line = hit.lines[0]!;
  const [p, m] = [line.slice(0, line.indexOf("/")), line.slice(line.indexOf("/") + 1)];
  return { kind: "line", line, providerId: p, modelId: m, effort, providerGiven: null };
}

// ---------------------------------------------------------------- mentions in user text

export type MentionInterpretation = "positive" | "negative" | "unresolved_negation" | "non_directive";

export interface ModelMention {
  /** One line = resolved; two or more = ambiguous alias (pin_unknown). */
  readonly lines: readonly string[];
  readonly effort: EffortLevel | null;
  readonly providerGiven: string | null;
  readonly interpretation: MentionInterpretation;
  /** A resolved positive or negative directive; unresolved negation grants neither polarity. */
  readonly directive: boolean;
  /** A known negative directive, never merely a nearby negator. */
  readonly negated: boolean;
  readonly messageIndex: number;
}

export type UntokenisableCause = "untokenisable_size" | "untokenisable_binary";
export type MentionScan = { readonly kind: "ok"; readonly mentions: readonly ModelMention[] } | { readonly kind: "untokenisable"; readonly cause: UntokenisableCause };

const DIRECTIVES = new Set(["use", "with", "on", "via", "always", "run"]);
const NEGATORS = new Set(["don't", "dont", "not", "never"]);
const ARTICLES = new Set(["a", "an"]);
const WINDOW = 3;
/** A negator may stand up to three tokens before the directive word ("do not under any circumstances use …"). */
const NEG_REACH = 4;
/** Hedges between a negator and the directive that make the sentence a soft preference. */
const SOFT_HEDGES = new Set(["always", "just", "jsut", "only", "necessarily"]);

/** Words that open a question about what happened or what is (not a request): such a question clause has no directive. */
const QUESTION_OPENERS = new Set(["why", "how", "what", "when", "where", "which", "who", "whom", "whose", "did", "was", "were", "is", "are", "has", "have", "had", "does", "do",
  "can", "could", "should", "would"]);
/** Openers that make a question even without a question mark (chat often drops it). */
const BARE_QUESTION_OPENERS = new Set(["why", "did", "was", "were"]);
/** "can / could / will / would you [please] use | switch to | run …": a polite request, not a question about what ran. */
const POLITE_OPENERS = new Set(["can", "could", "will", "would"]);
const POLITE_FILLERS = new Set(["please", "kindly", "just", "jsut"]);
const REQUEST_VERBS = new Set(["use", "switch", "run"]);
function politeRequest(tok: readonly string[]): boolean {
  if (!POLITE_OPENERS.has(tok[0]!) || tok[1] !== "you") return false;
  let k = 2;
  while (POLITE_FILLERS.has(tok[k]!)) k++;
  if (tok[k] === "not") k++;
  return REQUEST_VERBS.has(tok[k]!);
}
/** Tokens that continue a coordinated list of models ("opus, sonnet or fable"); commas are not tokens. */
const LIST_JOINERS = new Set(["and", "or", "nor", "&", "plus"]);

/** Sole-noun aliases that are common English words: after "a" / "an" they are not a model mention. */
const COMMON_NOUN_LINES = new Set(["exowatt/sonnet", "exowatt/haiku"]);
/** Punctuation that ends a negator's reach ("don't worry, use opus"; "if not, use opus"). */
const SEPARATOR = /[,:()[\]–—]|\s-\s/;
const PREFERENCE_LINE = /^[ \t]*[-*][ \t]*`[a-z_]+`[ \t]*:.*$/gm;

/**
 * Clauses of lower-cased tokens (fenced code dropped, split at sentence ends and line breaks, tokens trimmed of trailing
 * punctuation); `sep[k]` = a separator stands between token k-1 and token k.
 */
function clauses(text: string): { readonly tok: string[]; readonly sep: boolean[]; readonly question: boolean }[] {
  const t = text.toLowerCase().replace(/[’‘]/g, "'").replace(/```[\s\S]*?(?:```|$)/g, "\n")
    .replace(PREFERENCE_LINE, "\n"); // pasted `- \`key\`: \`value\`` preference lines are configuration (hints), not instructions
  const parts = t.split(/([.!?;]+(?=\s|$)|\n+)/);
  const out: { tok: string[]; sep: boolean[]; question: boolean }[] = [];
  for (let k = 0; k < parts.length; k += 2) {
    const tok: string[] = [], sep: boolean[] = [];
    let last = 0;
    for (const m of parts[k]!.matchAll(/[a-z0-9][a-z0-9._:@/'-]*/g)) {
      const x = m[0].replace(/'s$/, "").replace(/[.:@/'-]+$/, "");
      const gap = parts[k]!.slice(last, m.index);
      last = m.index! + m[0].length;
      if (x === "") continue;
      sep.push(tok.length > 0 && SEPARATOR.test(gap));
      tok.push(x);
    }
    out.push({ tok, sep, question: (parts[k + 1] ?? "").includes("?") });
  }
  return out;
}

function isDirectiveAt(tok: readonly string[], j: number): boolean {
  const x = tok[j]!;
  if (DIRECTIVES.has(x)) return true;
  if (x === "to" && tok[j - 1] === "switch") return true;
  if (x === "using" && tok[j - 1] === "stop") return true;
  return false;
}
const isNegatorAt = (tok: readonly string[], j: number): boolean => NEGATORS.has(tok[j]!) || (tok[j] === "stop" && tok[j + 1] === "using");
const DIRECT_NEGATION_GAPS = new Set([
  "under any circumstances", "under any circumstance", "under any condition", "for any reason", "by any means",
  "at all", "ever", "ever again", "please", "really", "absolutely",
]);
const POSITIVE_REVERSALS = new Set([
  "forget to", "hesitate to", "be afraid to", "fail to", "neglect to", "wait", "wait to", "be shy", "hold back",
  "overthink it", "ask me again", "bother asking", "worry", "worry about cost", "be cheap", "matter", "that it matters",
]);

function negationInterpretation(tok: readonly string[], negator: number, directive: number, mention: number, scopeStart: number): MentionInterpretation {
  const gap = tok.slice(negator + 1, directive).join(" ");
  if (tok.slice(negator + 1, mention).some((x) => SOFT_HEDGES.has(x)) || (tok[negator] === "not" && gap === "saying")) return "non_directive";
  const start = Math.max(scopeStart, directive - NEG_REACH);
  if (tok.slice(start, directive).some((_, k) => start + k !== negator && isNegatorAt(tok, start + k))) return "unresolved_negation";
  if (gap === "" || DIRECT_NEGATION_GAPS.has(gap)
    || /^(?:want|plan|intend) (?:(?:you|us|them) )?to$/.test(gap)
    || /^let (?:(?:the|a|an) )?[a-z][a-z0-9_-]*$/.test(gap)
    || /^(?:ask|permit) [a-z][a-z0-9_-]* to$/.test(gap)
    || /^(?:you )?dare(?: to)?$/.test(gap)
    || /^think (?:we|you|they|i|it) (?:should|must|can|could|would)$/.test(gap)
    || gap === "bother to") return "negative";
  if (POSITIVE_REVERSALS.has(gap) || (tok[negator] === "never" && gap === "mind")) return "positive";
  return "unresolved_negation";
}

/** One mention at token i (longest phrase first); null when none starts there. */
function mentionAt(tok: readonly string[], i: number, t: AliasTable): { lines: readonly string[]; effort: EffortLevel | null; providerGiven: string | null; len: number; bare: boolean } | null {
  for (let n = Math.min(t.maxPhraseTokens, tok.length - i); n >= 1; n--) {
    const words = tok.slice(i, i + n);
    const whole = t.phrases.get(words.join(" "));
    if (whole !== undefined) return { lines: whole.lines, effort: null, providerGiven: null, len: n, bare: n === 1 && whole.kind === "pool_alias" };
    const { model, effort } = splitEffort(words[n - 1]!);
    if (effort !== null) {
      const hit = t.phrases.get([...words.slice(0, n - 1), model].join(" "));
      if (hit !== undefined) return { lines: hit.lines, effort, providerGiven: null, len: n, bare: false };
    }
  }
  const x = tok[i]!;
  const slash = x.indexOf("/");
  if (slash > 0) {
    const provider = x.slice(0, slash);
    if (!t.providers.includes(provider)) return null; // paths are not model refs
    const r = resolveModelRef(x, t);
    if (r.kind === "line") return { lines: [r.line], effort: r.effort, providerGiven: provider, len: 1, bare: false };
  }
  return null;
}

/** Model mentions in one user message, with directive and negation flags. */
export function detectMentions(text: string, t: AliasTable, messageIndex: number): MentionScan {
  if (Buffer.byteLength(text, "utf8") > PIN_SCAN_MAX_BYTES) return { kind: "untokenisable", cause: "untokenisable_size" };
  const controls = (text.match(/[\u0001-\u0008\u000e-\u001f\u007f]/g) ?? []).length;
  if (text.includes("\u0000") || controls > Math.max(2, text.length / 100)) return { kind: "untokenisable", cause: "untokenisable_binary" };
  const out: ModelMention[] = [];
  for (const { tok, sep, question } of clauses(text)) {
    const asks = tok.length > 0 && (BARE_QUESTION_OPENERS.has(tok[0]!) || (question && QUESTION_OPENERS.has(tok[0]!) && !politeRequest(tok)));
    let prev: { end: number; interpretation: MentionInterpretation } | null = null;
    for (let i = 0; i < tok.length; i++) {
      const m = mentionAt(tok, i, t);
      if (m === null) continue;
      if (m.bare && i > 0 && ARTICLES.has(tok[i - 1]!) && m.lines.every((l) => COMMON_NOUN_LINES.has(l))) { i += m.len - 1; continue; }
      let interpretation: MentionInterpretation = "non_directive";
      const prevEnd: number = prev?.end ?? -1;
      const between: readonly string[] = prev === null ? [] : tok.slice(prevEnd, i);
      const list = prev !== null && between.length <= 2 && between.every((x) => LIST_JOINERS.has(x));
      const roleList = prev !== null && between[0] === "for" && between.length <= 5 && (LIST_JOINERS.has(between.at(-1)!) || sep[i] === true);
      if (prev !== null && (list || roleList)) {
        interpretation = prev.interpretation;
      } else {
        let j = -1;
        for (let k = i - 1; k >= Math.max(0, i - WINDOW); k--) if (isDirectiveAt(tok, k)) { j = k; break; }
        if (j >= 0 || m.providerGiven !== null) interpretation = "positive";
        const from = j >= 0 ? j : i;
        let scopeStart = 0;
        for (let k = Math.max(0, i - WINDOW - NEG_REACH); k < i; k++) {
          if (sep[k + 1] === true || tok[k] === "but" || tok[k] === "instead") scopeStart = k + 1;
        }
        const continuesNegative = prev !== null && j >= prev.end && scopeStart <= prev.end
          && between.length <= NEG_REACH && !sep.slice(prev.end, i + 1).some(Boolean)
          && !between.some((_, k) => isNegatorAt(tok, prevEnd + k))
          && (prev.interpretation === "negative" || prev.interpretation === "unresolved_negation");
        if (prev !== null && continuesNegative) {
          // Only an explicit alternative shares the prohibition; an unmarked new verb may be a new instruction.
          interpretation = between[0] === "or" || between[0] === "nor" ? prev.interpretation : "unresolved_negation";
        } else {
          if (prev !== null && j >= prev.end) scopeStart = Math.max(scopeStart, prev.end);
          let handled = false;
          // The outer governing verb matters in "never run the swarm on fable", not just the nearer "on".
          for (let candidate = Math.max(scopeStart, i - NEG_REACH); candidate < i && !handled; candidate++) {
            if (!isDirectiveAt(tok, candidate) || (candidate < i - WINDOW && tok[candidate] !== "run")) continue;
            for (let k = candidate - 1; k >= Math.max(scopeStart, candidate - NEG_REACH); k--) {
              if (sep[k + 1] === true) break;
              if (!isNegatorAt(tok, k)) continue;
              interpretation = negationInterpretation(tok, k, candidate, i, scopeStart);
              handled = true;
              break;
            }
          }
          if (!handled) {
            for (let k = from - 1; k >= Math.max(scopeStart, from - NEG_REACH); k--) {
              if (sep[k + 1] === true) break;
              if (!isNegatorAt(tok, k)) continue;
              if (interpretation !== "non_directive") interpretation = negationInterpretation(tok, k, from, i, scopeStart);
              break;
            }
          }
          for (let k = Math.max(from + 1, scopeStart); k < i && interpretation !== "non_directive"; k++) {
            if (!isNegatorAt(tok, k)) continue;
            interpretation = tok.slice(k + 1, i).some((x) => SOFT_HEDGES.has(x)) ? "non_directive"
              : interpretation === "positive" ? "negative" : "unresolved_negation";
          }
        }
      }
      if (asks) interpretation = "non_directive";
      const directive = interpretation === "positive" || interpretation === "negative";
      const negated = interpretation === "negative";
      out.push(Object.freeze({ lines: m.lines, effort: m.effort, providerGiven: m.providerGiven, interpretation, directive, negated, messageIndex }));
      prev = { end: i + m.len, interpretation };
      i += m.len - 1;
    }
  }
  return { kind: "ok", mentions: Object.freeze(out) };
}

// ---------------------------------------------------------------- whole-session scan

export interface UserPinEntry { readonly line: string; readonly effort: EffortLevel | null; readonly providerGiven: string | null; readonly messageIndex: number }
export interface PinScan {
  readonly revision: typeof V7_PIN_DETECTOR;
  /** Positive pins by line (latest statement per line wins). */
  readonly pins: ReadonlyMap<string, UserPinEntry>;
  /** Negative pins (`user_excluded`): the router never applies these lines. */
  readonly excluded: ReadonlySet<string>;
  readonly ambiguous: readonly { readonly lines: readonly string[]; readonly negated: boolean; readonly messageIndex: number; readonly cause?: "unresolved_negation" }[];
  readonly unknown: readonly { readonly cause: UntokenisableCause; readonly messageIndex: number }[];
  readonly messagesScanned: number;
  /** Jev detector (user-pin-jev.ts): a message named a model outside the alias table as a directive; absent = false. */
  readonly otherDirective?: boolean;
}

/** A user message's text (text parts joined); null = no text part (images only: nothing to scan). */
export interface UserMessageText { readonly text: string | null }

/** Scan every user message of the session so far, in order. */
export function scanUserMessages(messages: readonly UserMessageText[], t: AliasTable): PinScan {
  const pins = new Map<string, UserPinEntry>();
  const excluded = new Set<string>();
  let ambiguous: PinScan["ambiguous"][number][] = [];
  const unknown: PinScan["unknown"][number][] = [];
  messages.forEach((m, i) => {
    if (m.text === null || m.text === "") return;
    const d = detectMentions(m.text, t, i);
    if (d.kind === "untokenisable") { unknown.push(Object.freeze({ cause: d.cause, messageIndex: i })); return; }
    for (const x of d.mentions) {
      if (x.interpretation === "non_directive") continue;
      const matches = (line: string) => x.lines.some((l) => baseLine(t, l) === baseLine(t, line));
      for (const k of [...pins.keys()]) if (matches(k)) pins.delete(k);
      if (x.lines.length === 1 && (x.interpretation === "positive" || x.interpretation === "negative")) {
        for (const k of [...excluded]) if (matches(k)) excluded.delete(k);
      }
      ambiguous = ambiguous.flatMap((a) => {
        const lines = a.lines.filter((l) => !matches(l));
        return lines.length === 0 ? [] : [Object.freeze({ ...a, lines: Object.freeze(lines) })];
      });
      if (x.interpretation === "unresolved_negation" || x.lines.length !== 1) {
        ambiguous.push(Object.freeze({ lines: x.lines, negated: x.negated, messageIndex: i,
          ...(x.interpretation === "unresolved_negation" ? { cause: "unresolved_negation" as const } : {}) }));
        continue;
      }
      const line = x.lines[0]!;
      if (x.interpretation === "negative") excluded.add(line);
      else pins.set(line, Object.freeze({ line, effort: x.effort, providerGiven: x.providerGiven, messageIndex: i }));
    }
  });
  return Object.freeze({ revision: V7_PIN_DETECTOR, pins, excluded, ambiguous: Object.freeze(ambiguous), unknown: Object.freeze(unknown), messagesScanned: messages.length });
}

// ---------------------------------------------------------------- per brief

export type PinUnknownCause = UntokenisableCause | "ambiguous_alias" | "ambiguous_ref" | "registry_unavailable" | "jev_other_model" | "unresolved_negation";
export type BriefPin =
  | { readonly kind: "pinned_by_command"; readonly ref: string }
  | { readonly kind: "pinned_by_user"; readonly ref: string; readonly line: string }
  | { readonly kind: "pinned_by_selection"; readonly ref: string }
  | { readonly kind: "pin_unknown"; readonly cause: PinUnknownCause }
  | { readonly kind: "excluded"; readonly line: string }
  /** The brief's named model is a hint (router authority may override it under the no-raise rule). */
  | { readonly kind: "hint" }
  /** The brief names no model (only /router pin pins it). */
  | { readonly kind: "none" };

export interface PinContext {
  readonly scan: PinScan;
  readonly table: AliasTable;
  /** `/router pin <ref>` in force (form 1), as `provider/model:effort`. */
  readonly commandPin: string | null;
  /** The task-scoped manual `/model` or Ctrl+P selection in force (form 3). */
  readonly selection: { readonly providerId: string; readonly modelId: string; readonly effort: EffortLevel } | null;
  /** False when the live registry could not be read. */
  readonly registryOk: boolean;
}

const refString = (provider: string, model: string, effort: EffortLevel | null): string => `${provider}/${model}${effort === null ? "" : `:${effort}`}`;

/** Forms 1–3 of §v7.8.3 for one brief; uncertainty resolves to pin_unknown (held as written), never to an override. */
export function pinForBrief(briefModel: string | null, c: PinContext): BriefPin {
  if (c.commandPin !== null) return { kind: "pinned_by_command", ref: c.commandPin };
  if (briefModel === null) return { kind: "none" };
  if (!c.registryOk) return { kind: "pin_unknown", cause: "registry_unavailable" };
  if (c.scan.unknown.length > 0) return { kind: "pin_unknown", cause: c.scan.unknown[0]!.cause };
  const r = resolveModelRef(briefModel, c.table);
  if (r.kind === "ambiguous") return { kind: "pin_unknown", cause: "ambiguous_ref" };
  // the Jev detector read a directive about a model outside the table: a brief naming such a model is held as written
  if (c.scan.otherDirective === true && (r.kind === "unresolved" || (r.kind === "line" && c.table.lines[baseLine(c.table, r.line)] === undefined))) return { kind: "pin_unknown", cause: "jev_other_model" };
  if (r.kind !== "line") return { kind: "hint" };
  const base = baseLine(c.table, r.line);
  const pin = [...c.scan.pins.values()].find((p) => baseLine(c.table, p.line) === base);
  if (pin !== undefined) {
    return { kind: "pinned_by_user", ref: refString(pin.providerGiven ?? r.providerId, r.modelId, pin.effort ?? r.effort), line: pin.line };
  }
  const ambiguous = c.scan.ambiguous.find((a) => a.lines.some((l) => baseLine(c.table, l) === base));
  if (ambiguous?.cause === "unresolved_negation") {
    const s = c.selection;
    if (s !== null && baseLine(c.table, `${s.providerId}/${s.modelId}`) === base
      && ![...c.scan.excluded].some((line) => baseLine(c.table, line) === base)) return { kind: "pinned_by_selection", ref: refString(s.providerId, s.modelId, s.effort) };
    return { kind: "pin_unknown", cause: "unresolved_negation" };
  }
  if (ambiguous !== undefined) return { kind: "pin_unknown", cause: "ambiguous_alias" };
  const ex = [...c.scan.excluded].find((l) => baseLine(c.table, l) === base);
  if (ex !== undefined) return { kind: "excluded", line: ex };
  const s = c.selection;
  if (s !== null && baseLine(c.table, `${s.providerId}/${s.modelId}`) === base) return { kind: "pinned_by_selection", ref: refString(s.providerId, s.modelId, s.effort) };
  return { kind: "hint" };
}
