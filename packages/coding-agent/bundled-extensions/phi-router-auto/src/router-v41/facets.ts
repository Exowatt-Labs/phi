/**
 * Router v7 main-thread facets (docs/spec/router-v7.md §v7.5.1): `risky` (risk floor) and `prior_work_question`
 * (quick-question cap). Each is one noul question in its own request, asked only when listed in params.v7.facets.main
 * (router:v7 lists none). Resolution: a valid Jev answer, else the deterministic twin, else the fail-safe that makes the
 * consuming rule more cautious. Pure.
 */

import { V7_MAIN_FACETS } from "./v7-types.ts";

export type MainFacet = (typeof V7_MAIN_FACETS)[number];
export type Tri = "yes" | "no" | "unknown";

/** Exact question text (§v7.5.1 table). */
export const MAIN_FACET_QUESTIONS: Readonly<Record<MainFacet, string>> = Object.freeze({
  risky: "Does completing this request involve a production system, deleting or rewriting stored data, credentials or secrets, payments, or security-sensitive code?",
  prior_work_question: "Is this message a short question or clarification about work already done in this conversation, rather than a request for new work or a change?",
});
export const MAIN_FACET_FILES: Readonly<Record<MainFacet, string>> = Object.freeze({ risky: "eval/jev/facets/risky-v1.json", prior_work_question: "eval/jev/facets/prior-work-v1.json" });

/** The value that makes each consuming rule more cautious (§v7.5.1 rule 3). */
export const FACET_FAILSAFE: Readonly<Record<MainFacet, "yes" | "no">> = Object.freeze({ risky: "yes", prior_work_question: "no" });
/** A noul answer above this reads `yes` (declared; not fitted); at exactly the threshold a facet takes its fail-safe side (risky: yes). */
export const FACET_YES_ABOVE = 0.5;

/** The facet's question file (schema of the tier question file; group "facet", one noul question, state = {message}). */
export function buildFacetQuestionFile(facet: MainFacet): Record<string, unknown> {
  return {
    schema: "phi-router/jev-checker-questions/v1", id: `jev-facet-${facet.replace(/_/g, "-")}-v1`,
    note: `Router v7 main-thread facet ${facet} (docs/spec/router-v7.md §v7.5.1; exact text of the spec). One noul question per request, state = {message} (the newest human message, last params.v7.question.inputChars characters); asked only when listed in params.v7.facets.main. Digest = sha256 over canonical JSON (keys sorted, \`digest\` removed).`,
    questions: [{ id: `FACET_${facet}`, group: "facet", state: "message", jev: { type: "noul", instructions: MAIN_FACET_QUESTIONS[facet] } }],
  };
}

// ---------------------------------------------------------------- involves_code (the Jev tier floor's scope, §v7.3)

/**
 * `involves_code` (user decision 2026-10-13): consumed by the floor-scope rule (params.v7.jevTierFloorScope involves_code)
 * only, so it is not one of the data-chosen facets.main. No lexical twin: an unavailable answer takes the fail-safe `yes`
 * (the floor applies); with Jev off the tier itself is the deterministic default.
 */
export const CODE_FLOOR_FACET = "involves_code" as const;
export const CODE_FLOOR_QUESTION = "Does completing this request involve writing, changing, running, reviewing or debugging code, files, or a software system?";
export const CODE_FLOOR_FILE = "eval/jev/facets/involves-code-v1.json";
export const CODE_FLOOR_FAILSAFE = "yes" as const;

export function buildCodeFloorQuestionFile(): Record<string, unknown> {
  return {
    schema: "phi-router/jev-checker-questions/v1", id: "jev-facet-involves-code-v1",
    note: "Router v7 floor-scope facet involves_code (docs/spec/router-v7.md §v7.3, §v7.5.1; user decision 2026-10-13; general wording, not tuned to any benchmark). One noul question per request, state = {message} (the newest human message, last params.v7.question.inputChars characters); asked in the turn wave whenever Q-TIER is asked and params.v7.jevTierFloorScope.scope is involves_code. Digest = sha256 over canonical JSON (keys sorted, `digest` removed).",
    questions: [{ id: `FACET_${CODE_FLOOR_FACET}`, group: "facet", state: "message", jev: { type: "noul", instructions: CODE_FLOOR_QUESTION } }],
  };
}

export interface InvolvesCodeAnswer {
  readonly value: "yes" | "no";
  readonly source: "jev" | "failsafe";
  /** P(yes) of the noul answer (null when not answered). */
  readonly noul: number | null;
  readonly jev: "ok" | "unavailable" | "not_asked";
  readonly jevWhy: string | null;
}
/** involves_code from one noul answer: at or above FACET_YES_ABOVE → yes; unavailable, invalid or not asked → the fail-safe yes. */
export function resolveInvolvesCode(jev: FacetJev | null | undefined): InvolvesCodeAnswer {
  if (jev?.status === "ok" && Number.isFinite(jev.noul) && jev.noul >= 0 && jev.noul <= 1) {
    return { value: jev.noul >= FACET_YES_ABOVE ? "yes" : "no", source: "jev", noul: jev.noul, jev: "ok", jevWhy: null };
  }
  if (jev === null || jev === undefined) return { value: CODE_FLOOR_FAILSAFE, source: "failsafe", noul: null, jev: "not_asked", jevWhy: null };
  return { value: CODE_FLOOR_FAILSAFE, source: "failsafe", noul: null, jev: "unavailable", jevWhy: jev.status === "ok" ? `invalid noul ${String(jev.noul)}` : jev.why };
}

// ---------------------------------------------------------------- deterministic twins

/**
 * risky twin (`risky-lexicon/v1`): the coding gate's hard-commit categories (remote push, publish, destructive data,
 * privileged) read as request words, plus secret, payment, production and security nouns. Match → yes, else no; no text → unknown.
 */
export const RISKY_LEXICON_REVISION = "risky-lexicon/v1" as const;
const RISKY: readonly RegExp[] = Object.freeze([
  /\b(prod(uction)?|live (site|server|database|db|system|environment))\b/i,
  /\b(drop (table|database|schema|collection)|truncate|wipe|purge|delete (all|every|the (database|table|bucket|records?|data|users?))|rm -rf|reset --hard|force[- ]push|push (-f|--force)|rewrite (the )?(git )?history|migrat(e|ion)s? (the )?(prod|production|database|db|schema))\b/i,
  /\b(credentials?|secrets?|api[ _-]?keys?|access[ _-]?keys?|(auth|access|bearer|refresh) tokens?|passwords?|passwd|private keys?|ssh keys?|\.env\b|keychain)/i,
  /\b(payments?|billing|invoices?|refunds?|charge (the|a) (card|customer)|stripe|paypal|credit cards?)\b/i,
  /\b(auth(entication|orization)?|oauth|encrypt(ion)?|decrypt|crypto(graphic|graphy)?|permissions?|sudo|iam|security|vulnerab\w*|cve-\d+|exploit)\b/i,
  /\b(deploy\w*|publish\w*|release to|npm publish|git push|push to (main|master|origin))\b/i,
]);
export function riskyTwin(text: string): Tri {
  if (text.trim() === "") return "unknown";
  return RISKY.some((r) => r.test(text)) ? "yes" : "no";
}

/** prior_work_question twin: the simple-question signals (signals v7). No fact → unknown. */
export function priorWorkTwin(simple: { readonly fired: boolean; readonly why?: string } | null | undefined): Tri {
  if (simple === null || simple === undefined) return "unknown";
  return simple.fired ? "yes" : "no";
}

/** Write verbs (§v7.8.2 step 1), the quick-question cap's "no write verb" condition. */
const WRITE_VERB = /\b(edit|write|implement|fix|refactor|add|remove|rename|migrate)(s|es|ed|ing)?\b/i;
export const hasWriteVerb = (text: string): boolean => WRITE_VERB.test(text);

// ---------------------------------------------------------------- resolution

export type FacetJev = { readonly status: "ok"; readonly noul: number } | { readonly status: "unavailable"; readonly why: string };
export interface FacetValue {
  readonly facet: MainFacet;
  readonly value: "yes" | "no";
  readonly source: "jev" | "deterministic" | "failsafe";
  readonly noul: number | null;
  readonly jev: "ok" | "unavailable" | "not_asked";
  readonly jevWhy: string | null;
  readonly twin: Tri;
}

export function resolveFacet(facet: MainFacet, jev: FacetJev | null | undefined, twin: Tri): FacetValue {
  const base = { facet, twin };
  if (jev?.status === "ok" && Number.isFinite(jev.noul) && jev.noul >= 0 && jev.noul <= 1) {
    return Object.freeze({ ...base, value: jev.noul > FACET_YES_ABOVE || (jev.noul === FACET_YES_ABOVE && FACET_FAILSAFE[facet] === "yes") ? "yes" as const : "no" as const, source: "jev" as const, noul: jev.noul, jev: "ok" as const, jevWhy: null });
  }
  const jevState = jev === null || jev === undefined ? "not_asked" as const : "unavailable" as const;
  const jevWhy = jev === null || jev === undefined ? null : jev.status === "ok" ? `invalid noul ${String(jev.noul)}` : jev.why;
  if (twin !== "unknown") return Object.freeze({ ...base, value: twin, source: "deterministic" as const, noul: null, jev: jevState, jevWhy });
  return Object.freeze({ ...base, value: FACET_FAILSAFE[facet], source: "failsafe" as const, noul: null, jev: jevState, jevWhy });
}
