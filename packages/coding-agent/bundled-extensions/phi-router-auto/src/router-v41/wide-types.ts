/**
 * Router v6 wide task types (taxonomy v2): the DATA contract. Taxonomy, deterministic signals, request traits, the
 * declared start table, model capabilities and the Jev question templates are JSON files under
 * eval/router-v41/wide-types/, each pinned by digest in the additive `params.v6.wideTypes` section, so a new type,
 * trait rule, start row or model is a data change (new file + new digest), not a code change.
 *
 * Every parser fails closed (RouterV41ContractError). Behaviour: wide-recognition.ts (recognition, traits, Jev
 * questions) and wide-start.ts (start resolution). Taxonomy v1 (task-taxonomy.ts) and router:v6 are unchanged.
 */

import { type Digest, type ExactAction } from "../contracts/core.ts";
import { digestOf, isDigest } from "../contracts/digest.ts";
import { formatActionSpec, parseActionSpec } from "../catalogue/selectable.ts";
import { RouterV41ContractError } from "./parse.ts";
import { TASK_TYPES, TASK_TYPE_DEFINITIONS } from "./task-taxonomy.ts";

const fail = (w: string, why: string): never => { throw new RouterV41ContractError(w, why); };
type Obj = Record<string, unknown>;
function obj(v: unknown, w: string, keys: readonly string[], optional: readonly string[] = []): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(w, "must be an object");
  const o = v as Obj;
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(w, `missing ${k}`);
  for (const k of Object.keys(o)) if (!keys.includes(k) && !optional.includes(k)) fail(w, `unknown key ${JSON.stringify(k)}`);
  return o;
}
/** A free-form string-keyed record (keys checked by the caller). */
function rec(v: unknown, w: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(w, "must be an object");
  return v as Obj;
}
const str = (v: unknown, w: string): string => (typeof v === "string" && v !== "" ? v : fail(w, "must be a non-empty string"));
const num = (v: unknown, w: string, lo: number, hi: number): number => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : fail(w, `must be a number in [${lo}, ${hi}]`));
const arr = (v: unknown, w: string): unknown[] => (Array.isArray(v) ? v : fail(w, "must be an array"));
const ID = /^[a-z][a-z0-9_]*$/;
const id = (v: unknown, w: string): string => (typeof v === "string" && ID.test(v) ? v : fail(w, "must be a snake_case id"));
function regex(pattern: unknown, flags: unknown, w: string): RegExp {
  const p = str(pattern, `${w}.pattern`);
  if (typeof flags !== "string" || !/^[imsu]*$/.test(flags)) fail(`${w}.flags`, "must be a subset of imsu (no g/y: stateful)");
  try {
    return new RegExp(p, flags as string);
  } catch (error) {
    return fail(`${w}.pattern`, `invalid regex: ${(error as Error).message}`);
  }
}
function action(v: unknown, w: string): ExactAction {
  try {
    return parseActionSpec(str(v, w));
  } catch (error) {
    return fail(w, (error as Error).message);
  }
}

export const WIDE_OTHER = "other" as const;

// ---------------------------------------------------------------- taxonomy v2

export const TAXONOMY_V2_SCHEMA = "phi-router.task-taxonomy.v2" as const;
export interface Definition { readonly what: string; readonly not_for: string; readonly examples: string }
export interface WideDomain extends Definition { readonly id: string }
export interface WideType extends Definition { readonly id: string; readonly domain: string }
export interface WideTaxonomy {
  readonly schema: typeof TAXONOMY_V2_SCHEMA;
  readonly taxonomyId: string;
  readonly domains: readonly WideDomain[];
  readonly types: readonly WideType[];
  readonly other: Definition;
  readonly aliases: Readonly<Record<string, string>>;
}

function definition(v: unknown, w: string, extra: readonly string[] = []): Definition & Obj {
  const o = obj(v, w, ["what", "not_for", "examples", ...extra]);
  return { ...o, what: str(o.what, `${w}.what`), not_for: str(o.not_for, `${w}.not_for`), examples: str(o.examples, `${w}.examples`) };
}

export function parseTaxonomyV2(raw: unknown): WideTaxonomy {
  const o = obj(raw, "taxonomy", ["schema", "taxonomyId", "domains", "types", "other", "aliases"], ["note"]);
  if (o.schema !== TAXONOMY_V2_SCHEMA) fail("taxonomy.schema", `must be ${TAXONOMY_V2_SCHEMA}`);
  const domains = arr(o.domains, "taxonomy.domains").map((d, i) => { const x = definition(d, `taxonomy.domains[${i}]`, ["id"]); return Object.freeze({ id: id(x.id, `taxonomy.domains[${i}].id`), what: x.what, not_for: x.not_for, examples: x.examples }); });
  const dIds = domains.map((d) => d.id);
  if (new Set(dIds).size !== dIds.length) fail("taxonomy.domains", "duplicate domain id");
  if (dIds.includes(WIDE_OTHER)) fail("taxonomy.domains", "`other` is reserved");
  const types = arr(o.types, "taxonomy.types").map((t, i) => {
    const x = definition(t, `taxonomy.types[${i}]`, ["id", "domain"]);
    const domain = str(x.domain, `taxonomy.types[${i}].domain`);
    if (!dIds.includes(domain)) fail(`taxonomy.types[${i}].domain`, `unknown domain ${domain}`);
    return Object.freeze({ id: id(x.id, `taxonomy.types[${i}].id`), domain, what: x.what, not_for: x.not_for, examples: x.examples });
  });
  const tIds = types.map((t) => t.id);
  if (new Set(tIds).size !== tIds.length) fail("taxonomy.types", "duplicate type id");
  if (tIds.includes(WIDE_OTHER) || tIds.some((t) => dIds.includes(t))) fail("taxonomy.types", "type ids must not be `other` or a domain id");
  for (const d of dIds) if (!types.some((t) => t.domain === d)) fail("taxonomy.domains", `domain ${d} has no type`);
  // v1 compatibility: the software types are exactly the v1 types, definitions verbatim (v1 artifacts stay comparable).
  for (const t of TASK_TYPES) {
    const v2 = types.find((x) => x.id === t);
    const v1 = TASK_TYPE_DEFINITIONS[t];
    if (v2 === undefined || v2.domain !== "software" || v2.what !== v1.what || v2.not_for !== v1.not_for || v2.examples !== v1.examples) fail(`taxonomy.types.${t}`, "v1 software types must be present verbatim under domain software");
  }
  const aliasesRaw = rec(o.aliases, "taxonomy.aliases");
  const aliases: Record<string, string> = {};
  for (const [k, v] of Object.entries(aliasesRaw)) {
    if (!tIds.includes(v as string)) fail(`taxonomy.aliases.${k}`, `unknown type ${String(v)}`);
    aliases[k] = v as string;
  }
  return Object.freeze({ schema: TAXONOMY_V2_SCHEMA, taxonomyId: str(o.taxonomyId, "taxonomy.taxonomyId"), domains: Object.freeze(domains), types: Object.freeze(types),
    other: Object.freeze(definition(o.other, "taxonomy.other") as Definition), aliases: Object.freeze(aliases) });
}

export const domainOf = (tx: WideTaxonomy, type: string): string | null => tx.types.find((t) => t.id === type)?.domain ?? null;
export const typesOf = (tx: WideTaxonomy, domain: string): readonly string[] => tx.types.filter((t) => t.domain === domain).map((t) => t.id);
export const isWideType = (tx: WideTaxonomy, v: unknown): v is string => typeof v === "string" && tx.types.some((t) => t.id === v);
export const isWideDomain = (tx: WideTaxonomy, v: unknown): v is string => typeof v === "string" && tx.domains.some((d) => d.id === v);
/** A type, a benchmark alias mapped into one, or null. */
export function wideTypeForLabel(tx: WideTaxonomy, label: string): string | null {
  if (isWideType(tx, label)) return label;
  return tx.aliases[label] ?? null;
}

// ---------------------------------------------------------------- signals v3

export const SIGNALS_V3_SCHEMA = "phi-router.task-signals.v3" as const;
export interface SignalRule {
  readonly type: string; readonly id: string; readonly kind: "intent" | "topic"; readonly w: number; readonly re: RegExp;
  /** Context rules only (signals v6+): fire only when at least one of these session-context features holds. */
  readonly requires?: readonly ContextFeature[];
  /** Context rules only (signals v6+): never fire when any of these session-context features holds. */
  readonly excludes?: readonly ContextFeature[];
}
export interface DomainCue { readonly domain: string; readonly id: string; readonly w: number; readonly re: RegExp }
/**
 * Signals v5 (optional `context` section): session-context features (session-context-signals.ts) that count only in a
 * `code_repo` session; every other repo kind keeps the message-only scoring. `gate`: the software cue gate is open in a
 * code repo; `softwareCue`: software domain cue weight added in a code repo; `features`: per-feature weights onto a
 * domain cue or a type score.
 */
export const CONTEXT_FEATURES = ["codeRepo", "repoFileMention", "recentFileMention", "pathToken", "symbols", "errorOrTrace", "codeBlock", "namesRepoLanguage", "changeVerbLead", "longMessage"] as const;
export type ContextFeature = (typeof CONTEXT_FEATURES)[number];
export interface ContextFeatureRule { readonly id: string; readonly when: ContextFeature; readonly domain: string | null; readonly type: string | null; readonly w: number }
/**
 * Software cue gate in a code repo: `always` opens it; `evidence` opens it when the message carries code evidence
 * (a path token, a repo file, identifiers, a code block, an error/trace, or the repo's language); `message` keeps the
 * v4 message-cue gate only. The software type boost applies only when the gate is open.
 */
export const CONTEXT_GATES = ["always", "evidence", "message"] as const;
export type ContextGate = (typeof CONTEXT_GATES)[number];
export interface WideContextSignals {
  readonly revision: string;
  /**
   * `softwareTypeBoost`: added to every software type that already scored > 0 (a coding request is likelier in a repo);
   * `nonSoftwarePenalty`: subtracted from every non-software type score (a type below 1 drops out). Both apply only with the gate open.
   */
  readonly codeRepo: { readonly gate: ContextGate; readonly softwareCue: number; readonly softwareTypeBoost: number; readonly nonSoftwarePenalty: number };
  /** `longMessage` threshold (characters). */
  readonly longMessageChars: number;
  readonly features: readonly ContextFeatureRule[];
  /** Message rules counted only in a code repo (may target software types: they add to task-signals-v2's scores). */
  readonly rules: readonly SignalRule[];
}
/**
 * Signals v7 (optional `simpleQuestion` section; human-approved 2026-10-09 after a real session sent "whats the weather"
 * to sol@medium through the code-repo default and "what is 2+2?" to math_solve sol@high): a short question (≤ maxWords
 * words, question form) with no code evidence (context message features path/identifier/code block/error trace/repo
 * file/repo language, plus the `codeEvidence` pattern) and no change verb is typed `type` (factual_qa) in every session,
 * code repo included (so the code-repo default never captures it). It replaces only an untyped result or a type in
 * `replaces`; `arithmeticType` (math_solve) only when `trivialArithmetic` matches (2+2, not a problem needing working).
 * Every other decisive type (advice, writing, tutoring, translation, chitchat, software, …) is kept. `currentInfo`
 * (weather, news, today's price) is logged: no pool model has web access, so the request stays economy and the
 * `web_current` requirement is recorded as unsatisfiable.
 */
export interface WideSimpleQuestion {
  readonly revision: string;
  readonly maxWords: number;
  readonly type: string;
  readonly replaces: readonly string[];
  readonly arithmeticType: string;
  readonly question: RegExp;
  /** A polite work request ("can you take a look at this?") is not a simple question. */
  readonly request: RegExp;
  readonly codeEvidence: RegExp;
  readonly changeVerb: RegExp;
  readonly trivialArithmetic: RegExp;
  readonly currentInfo: RegExp;
}
export interface WideSignals {
  readonly revision: string;
  /** Present from signals v5; absent = message-only recognizer. */
  readonly context?: WideContextSignals;
  /** Present from signals v7; absent = no simple-question rule. */
  readonly simpleQuestion?: WideSimpleQuestion;
  readonly decision: { readonly minScore: number; readonly minMargin: number; readonly domainMinScore: number; readonly domainMinMargin: number };
  readonly software: { readonly builtin: "task-signals-v2"; readonly gate: string };
  readonly domainCues: readonly DomainCue[];
  readonly rules: readonly SignalRule[];
}

export function parseSignalsV3(raw: unknown, tx: WideTaxonomy): WideSignals {
  const o = obj(raw, "signals", ["schema", "revision", "decision", "software", "domainCues", "rules"], ["note", "context", "simpleQuestion"]);
  if (o.schema !== SIGNALS_V3_SCHEMA) fail("signals.schema", `must be ${SIGNALS_V3_SCHEMA}`);
  const d = obj(o.decision, "signals.decision", ["minScore", "minMargin", "domainMinScore", "domainMinMargin"]);
  const sw = obj(o.software, "signals.software", ["builtin", "gate"]);
  if (sw.builtin !== "task-signals-v2") fail("signals.software.builtin", "must be task-signals-v2");
  const domainCues = arr(o.domainCues, "signals.domainCues").map((c, i) => {
    const w = `signals.domainCues[${i}]`;
    const x = obj(c, w, ["domain", "id", "w", "pattern", "flags"]);
    if (!isWideDomain(tx, x.domain)) fail(`${w}.domain`, "unknown domain");
    return Object.freeze({ domain: x.domain as string, id: str(x.id, `${w}.id`), w: num(x.w, `${w}.w`, 0, 10), re: regex(x.pattern, x.flags, w) });
  });
  const gate = str(sw.gate, "signals.software.gate");
  if (!domainCues.some((c) => c.domain === "software" && c.id === gate)) fail("signals.software.gate", `no software domain cue ${gate}`);
  const software = new Set(typesOf(tx, "software"));
  const rules = arr(o.rules, "signals.rules").map((r, i) => {
    const w = `signals.rules[${i}]`;
    const x = obj(r, w, ["type", "id", "kind", "w", "pattern", "flags"]);
    if (!isWideType(tx, x.type)) fail(`${w}.type`, "unknown type");
    if (software.has(x.type as string)) fail(`${w}.type`, "software types are scored by the builtin task-signals-v2");
    if (x.kind !== "intent" && x.kind !== "topic") fail(`${w}.kind`, "must be intent|topic");
    return Object.freeze({ type: x.type as string, id: str(x.id, `${w}.id`), kind: x.kind as "intent" | "topic", w: num(x.w, `${w}.w`, 0, 10), re: regex(x.pattern, x.flags, w) });
  });
  let context: WideContextSignals | undefined;
  if (Object.hasOwn(o, "context")) {
    const c = obj(o.context, "signals.context", ["revision", "codeRepo", "longMessageChars", "features", "rules"], ["note"]);
    const cr = obj(c.codeRepo, "signals.context.codeRepo", ["gate", "softwareCue", "softwareTypeBoost", "nonSoftwarePenalty"]);
    if (!(CONTEXT_GATES as readonly unknown[]).includes(cr.gate)) fail("signals.context.codeRepo.gate", `must be one of ${CONTEXT_GATES.join("|")}`);
    const features = arr(c.features, "signals.context.features").map((f, i) => {
      const w = `signals.context.features[${i}]`;
      const x = obj(f, w, ["id", "when", "w"], ["domain", "type"]);
      if (!(CONTEXT_FEATURES as readonly unknown[]).includes(x.when)) fail(`${w}.when`, `must be one of ${CONTEXT_FEATURES.join(",")}`);
      const domain = x.domain === undefined ? null : isWideDomain(tx, x.domain) ? x.domain as string : fail(`${w}.domain`, "unknown domain");
      const type = x.type === undefined ? null : isWideType(tx, x.type) ? x.type as string : fail(`${w}.type`, "unknown type");
      if ((domain === null) === (type === null)) fail(w, "exactly one of domain|type");
      return Object.freeze({ id: str(x.id, `${w}.id`), when: x.when as ContextFeature, domain, type, w: num(x.w, `${w}.w`, -10, 10) });
    });
    const ctxRules = arr(c.rules, "signals.context.rules").map((r, i) => {
      const w = `signals.context.rules[${i}]`;
      const x = obj(r, w, ["type", "id", "kind", "w", "pattern", "flags"], ["requires", "excludes"]);
      if (!isWideType(tx, x.type)) fail(`${w}.type`, "unknown type");
      if (x.kind !== "intent" && x.kind !== "topic") fail(`${w}.kind`, "must be intent|topic");
      const feats = (k: "requires" | "excludes"): { [K in typeof k]?: readonly ContextFeature[] } => {
        if (!Object.hasOwn(x, k)) return {};
        const v = arr(x[k], `${w}.${k}`);
        if (v.length === 0) fail(`${w}.${k}`, "must be non-empty when present");
        for (const f of v) if (!(CONTEXT_FEATURES as readonly unknown[]).includes(f)) fail(`${w}.${k}`, `must be ${CONTEXT_FEATURES.join(",")}`);
        return { [k]: Object.freeze([...v] as ContextFeature[]) };
      };
      return Object.freeze({ type: x.type as string, id: str(x.id, `${w}.id`), kind: x.kind as "intent" | "topic", w: num(x.w, `${w}.w`, 0, 10), re: regex(x.pattern, x.flags, w),
        ...feats("requires"), ...feats("excludes") });
    });
    context = Object.freeze({ revision: str(c.revision, "signals.context.revision"),
      codeRepo: Object.freeze({ gate: cr.gate as ContextGate, softwareCue: num(cr.softwareCue, "signals.context.codeRepo.softwareCue", 0, 10),
        softwareTypeBoost: num(cr.softwareTypeBoost, "signals.context.codeRepo.softwareTypeBoost", 0, 10), nonSoftwarePenalty: num(cr.nonSoftwarePenalty, "signals.context.codeRepo.nonSoftwarePenalty", 0, 10) }),
      longMessageChars: num(c.longMessageChars, "signals.context.longMessageChars", 1, 1e6), features: Object.freeze(features), rules: Object.freeze(ctxRules) });
  }
  let simpleQuestion: WideSimpleQuestion | undefined;
  if (Object.hasOwn(o, "simpleQuestion")) {
    const w = "signals.simpleQuestion";
    const q = obj(o.simpleQuestion, w, ["revision", "maxWords", "type", "replaces", "arithmeticType", "question", "request", "codeEvidence", "changeVerb", "trivialArithmetic", "currentInfo"], ["note"]);
    const re = (k: string) => { const x = obj(q[k], `${w}.${k}`, ["pattern", "flags"]); return regex(x.pattern, x.flags, `${w}.${k}`); };
    const ty = (v: unknown, k: string) => (isWideType(tx, v) ? v as string : fail(`${w}.${k}`, "unknown type"));
    const maxWords = num(q.maxWords, `${w}.maxWords`, 1, 1000);
    if (!Number.isInteger(maxWords)) fail(`${w}.maxWords`, "must be an integer");
    simpleQuestion = Object.freeze({ revision: str(q.revision, `${w}.revision`), maxWords, type: ty(q.type, "type"),
      replaces: Object.freeze(arr(q.replaces, `${w}.replaces`).map((v, i) => ty(v, `replaces[${i}]`))), arithmeticType: ty(q.arithmeticType, "arithmeticType"),
      question: re("question"), request: re("request"), codeEvidence: re("codeEvidence"), changeVerb: re("changeVerb"), trivialArithmetic: re("trivialArithmetic"), currentInfo: re("currentInfo") });
  }
  return Object.freeze({
    ...(context === undefined ? {} : { context }),
    ...(simpleQuestion === undefined ? {} : { simpleQuestion }),
    revision: str(o.revision, "signals.revision"),
    decision: Object.freeze({ minScore: num(d.minScore, "signals.decision.minScore", 0, 100), minMargin: num(d.minMargin, "signals.decision.minMargin", 0, 100),
      domainMinScore: num(d.domainMinScore, "signals.decision.domainMinScore", 0, 100), domainMinMargin: num(d.domainMinMargin, "signals.decision.domainMinMargin", 0, 100) }),
    software: Object.freeze({ builtin: "task-signals-v2" as const, gate }), domainCues: Object.freeze(domainCues), rules: Object.freeze(rules),
  });
}

// ---------------------------------------------------------------- traits

export const TRAITS_SCHEMA = "phi-router.request-traits.v1" as const;
export const TRAIT_BUILTINS = ["attached_images", "estimated_tokens", "type_default", "script_share"] as const;
export type TraitBuiltin = (typeof TRAIT_BUILTINS)[number];
export type TraitPolicy =
  | { readonly kind: "require_input_modality"; readonly modality: string }
  | { readonly kind: "require_context_window" }
  | { readonly kind: "require_capability"; readonly capability: string }
  | { readonly kind: "min_tier"; readonly tier: string }
  | { readonly kind: "log_only"; readonly reason: string };
export interface TraitSpec {
  readonly id: string;
  readonly what: string;
  readonly builtin: TraitBuiltin | null;
  readonly patterns: readonly { readonly id: string; readonly re: RegExp }[];
  readonly typeDefaults: readonly string[];
  readonly jevAskable: boolean;
  readonly jevQuestion: string | null;
  readonly policy: TraitPolicy;
}
export interface WideTraits { readonly revision: string; readonly jevThreshold: number; readonly traits: readonly TraitSpec[] }

export function parseTraits(raw: unknown, tx: WideTaxonomy): WideTraits {
  const o = obj(raw, "traits", ["schema", "revision", "jevThreshold", "traits"], ["note"]);
  if (o.schema !== TRAITS_SCHEMA) fail("traits.schema", `must be ${TRAITS_SCHEMA}`);
  const traits = arr(o.traits, "traits.traits").map((t, i): TraitSpec => {
    const w = `traits.traits[${i}]`;
    const x = obj(t, w, ["id", "what", "builtin", "patterns", "jevAskable", "policy", "rationale"], ["typeDefaults", "jevQuestion"]);
    if (x.builtin !== null && !(TRAIT_BUILTINS as readonly unknown[]).includes(x.builtin)) fail(`${w}.builtin`, `must be null or one of ${TRAIT_BUILTINS.join(",")}`);
    const patterns = arr(x.patterns, `${w}.patterns`).map((p, j) => { const y = obj(p, `${w}.patterns[${j}]`, ["id", "pattern", "flags"]); return Object.freeze({ id: str(y.id, `${w}.patterns[${j}].id`), re: regex(y.pattern, y.flags, `${w}.patterns[${j}]`) }); });
    const typeDefaults = x.typeDefaults === undefined ? [] : arr(x.typeDefaults, `${w}.typeDefaults`).map((y, j) => (isWideType(tx, y) ? y : fail(`${w}.typeDefaults[${j}]`, "unknown type")));
    if ((x.builtin === "type_default") !== (typeDefaults.length > 0)) fail(`${w}.typeDefaults`, "required exactly when builtin is type_default");
    if (typeof x.jevAskable !== "boolean") fail(`${w}.jevAskable`, "must be a boolean");
    if (x.jevAskable === true) str(x.jevQuestion, `${w}.jevQuestion`);
    const p = obj(x.policy, `${w}.policy`, ["kind"], ["modality", "capability", "tier", "reason"]);
    let policy: TraitPolicy;
    if (p.kind === "require_input_modality") policy = { kind: "require_input_modality", modality: str(p.modality, `${w}.policy.modality`) };
    else if (p.kind === "require_context_window") policy = { kind: "require_context_window" };
    else if (p.kind === "require_capability") policy = { kind: "require_capability", capability: str(p.capability, `${w}.policy.capability`) };
    else if (p.kind === "min_tier") policy = { kind: "min_tier", tier: id(p.tier, `${w}.policy.tier`) };
    else if (p.kind === "log_only") policy = { kind: "log_only", reason: str(p.reason, `${w}.policy.reason`) };
    else return fail(`${w}.policy.kind`, "must be require_input_modality|require_context_window|require_capability|min_tier|log_only");
    str(x.rationale, `${w}.rationale`);
    return Object.freeze({ id: id(x.id, `${w}.id`), what: str(x.what, `${w}.what`), builtin: x.builtin as TraitBuiltin | null, patterns: Object.freeze(patterns),
      typeDefaults: Object.freeze(typeDefaults as string[]), jevAskable: x.jevAskable as boolean, jevQuestion: x.jevAskable === true ? x.jevQuestion as string : null, policy: Object.freeze(policy) });
  });
  if (new Set(traits.map((t) => t.id)).size !== traits.length) fail("traits.traits", "duplicate trait id");
  return Object.freeze({ revision: str(o.revision, "traits.revision"), jevThreshold: num(o.jevThreshold, "traits.jevThreshold", 0, 1), traits: Object.freeze(traits) });
}

// ---------------------------------------------------------------- capabilities

export const CAPABILITIES_SCHEMA = "phi-router.model-capabilities.v1" as const;
export interface WideCapabilities {
  /** Keyed `provider/model`. */
  readonly models: Readonly<Record<string, { readonly input: readonly string[]; readonly contextWindow: number }>>;
  readonly safetyMarginTokens: number;
}
export function parseCapabilities(raw: unknown): WideCapabilities {
  const o = obj(raw, "capabilities", ["schema", "models", "safetyMarginTokens"], ["note", "source"]);
  if (o.schema !== CAPABILITIES_SCHEMA) fail("capabilities.schema", `must be ${CAPABILITIES_SCHEMA}`);
  const models: Record<string, { input: readonly string[]; contextWindow: number }> = {};
  for (const [k, v] of Object.entries(rec(o.models, "capabilities.models"))) {
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/.test(k)) fail(`capabilities.models.${k}`, "key must be provider/model");
    const m = obj(v, `capabilities.models.${k}`, ["input", "contextWindow"]);
    const input = arr(m.input, `capabilities.models.${k}.input`).map((x) => str(x, `capabilities.models.${k}.input[]`));
    models[k] = Object.freeze({ input: Object.freeze(input), contextWindow: num(m.contextWindow, `capabilities.models.${k}.contextWindow`, 1, 1e8) });
  }
  return Object.freeze({ models: Object.freeze(models), safetyMarginTokens: num(o.safetyMarginTokens, "capabilities.safetyMarginTokens", 0, 1e7) });
}

// ---------------------------------------------------------------- tiers

export const TIERS_SCHEMA = "phi-router.wide-tiers.v1" as const;
export interface TierMember {
  readonly action: ExactAction;
  readonly family: string;
  readonly priceIn: number;
  readonly priceOut: number;
  /** input modalities, contextWindow, and declared boolean capabilities (toolUse, multilingual, web, structuredOutput, xhigh, …). */
  readonly capabilities: { readonly input: readonly string[]; readonly contextWindow: number; readonly flags: Readonly<Record<string, boolean>> };
}
export interface Tier { readonly id: string; readonly default: ExactAction; readonly members: readonly TierMember[] }
export interface WideTiers { readonly status: string; readonly tiers: readonly Tier[] }

export function parseTiers(raw: unknown): WideTiers {
  const o = obj(raw, "tiers", ["schema", "status", "order", "tiers"], ["note", "source", "overrides"]);
  if (o.schema !== TIERS_SCHEMA) fail("tiers.schema", `must be ${TIERS_SCHEMA}`);
  const order = arr(o.order, "tiers.order").map((x, i) => id(x, `tiers.order[${i}]`));
  const tiers = arr(o.tiers, "tiers.tiers").map((t, i): Tier => {
    const w = `tiers.tiers[${i}]`;
    const x = obj(t, w, ["id", "default", "members"], ["why"]);
    const members = arr(x.members, `${w}.members`).map((m, j): TierMember => {
      const mw = `${w}.members[${j}]`;
      const y = obj(m, mw, ["action", "family", "priceIn", "priceOut", "capabilities"], ["quality"]);
      const c = rec(y.capabilities, `${mw}.capabilities`);
      const flags: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(c)) if (typeof v === "boolean") flags[k] = v;
      return Object.freeze({ action: action(y.action, `${mw}.action`), family: str(y.family, `${mw}.family`), priceIn: num(y.priceIn, `${mw}.priceIn`, 0, 1e4), priceOut: num(y.priceOut, `${mw}.priceOut`, 0, 1e4),
        capabilities: Object.freeze({ input: Object.freeze(arr(c.input, `${mw}.capabilities.input`).map((z) => str(z, `${mw}.capabilities.input[]`))), contextWindow: num(c.contextWindow, `${mw}.capabilities.contextWindow`, 1, 1e8), flags: Object.freeze(flags) }) });
    });
    if (members.length === 0) fail(`${w}.members`, "must not be empty");
    const def = action(x.default, `${w}.default`);
    if (!members.some((m) => formatActionSpec(m.action) === formatActionSpec(def))) fail(`${w}.default`, "must be a member");
    return Object.freeze({ id: id(x.id, `${w}.id`), default: def, members: Object.freeze(members) });
  });
  if (tiers.map((t) => t.id).join(",") !== order.join(",")) fail("tiers.order", "must list the tiers in file order (weakest first)");
  const all = tiers.flatMap((t) => t.members.map((m) => formatActionSpec(m.action)));
  if (new Set(all).size !== all.length) fail("tiers", "an action belongs to at most one tier");
  return Object.freeze({ status: str(o.status, "tiers.status"), tiers: Object.freeze(tiers) });
}

// ---------------------------------------------------------------- start table v2 (type → tier)

export const WIDE_START_SCHEMA = "phi-router.wide-start-table.v2" as const;
export interface WideStartRow { readonly tier: string; readonly default: ExactAction; readonly why: string }
export interface WideStartTable {
  readonly tableId: string;
  readonly status: "declared-unmeasured" | "refit";
  readonly globalDefault: WideStartRow;
  readonly domainDefaults: Readonly<Record<string, WideStartRow>>;
  readonly entries: Readonly<Record<string, WideStartRow>>;
}
function row(v: unknown, w: string): WideStartRow {
  const o = obj(v, w, ["tier", "default", "why"], ["type"]);
  return Object.freeze({ tier: id(o.tier, `${w}.tier`), default: action(o.default, `${w}.default`), why: str(o.why, `${w}.why`) });
}
export function parseStartsV2(raw: unknown, tx: WideTaxonomy): WideStartTable {
  const o = obj(raw, "starts", ["schema", "tableId", "taxonomyId", "status", "globalDefault", "domainDefaults", "entries"], ["note", "tiersFile"]);
  if (o.schema !== WIDE_START_SCHEMA) fail("starts.schema", `must be ${WIDE_START_SCHEMA}`);
  if (o.taxonomyId !== tx.taxonomyId) fail("starts.taxonomyId", `must be ${tx.taxonomyId}`);
  if (o.status !== "declared-unmeasured" && o.status !== "refit") fail("starts.status", "must be declared-unmeasured|refit");
  const dd: Record<string, WideStartRow> = {};
  for (const [k, v] of Object.entries(obj(o.domainDefaults, "starts.domainDefaults", tx.domains.map((d) => d.id)))) dd[k] = row(v, `starts.domainDefaults.${k}`);
  const entries: Record<string, WideStartRow> = {};
  arr(o.entries, "starts.entries").forEach((e, i) => {
    const t = (e as Obj | null)?.type;
    if (!isWideType(tx, t)) fail(`starts.entries[${i}].type`, "unknown type");
    if (Object.hasOwn(entries, t as string)) fail(`starts.entries[${i}].type`, "duplicate type");
    entries[t as string] = row(e, `starts.entries[${i}]`);
  });
  for (const t of tx.types) if (!Object.hasOwn(entries, t.id)) fail("starts.entries", `no row for type ${t.id}`);
  return Object.freeze({ tableId: str(o.tableId, "starts.tableId"), status: o.status as WideStartTable["status"], globalDefault: row(o.globalDefault, "starts.globalDefault"),
    domainDefaults: Object.freeze(dd), entries: Object.freeze(entries) });
}

const allRows = (t: WideStartTable): WideStartRow[] => [t.globalDefault, ...Object.values(t.domainDefaults), ...Object.values(t.entries)];

/** Every tier member (the actions a start or ladder move can select; must all be in params.pool). */
export function tierActions(tiers: WideTiers): ExactAction[] {
  return tiers.tiers.flatMap((t) => t.members.map((m) => m.action));
}
/** Every row default (exploration's allowed set). */
export function startActions(t: WideStartTable): ExactAction[] {
  return [...new Map(allRows(t).map((r) => [formatActionSpec(r.default), r.default])).values()];
}

// ---------------------------------------------------------------- question templates

export const QUESTIONS_V2_SCHEMA = "phi-router.jev.wide-type-questions.v2" as const;
export interface WideQuestionTemplates {
  readonly rotations: number;
  readonly domainL1: { readonly prefix: string; readonly instructions: string };
  readonly typeMenu: { readonly prefix: string; readonly instructions: string };
  readonly flatL1: { readonly prefix: string; readonly instructions: string };
  readonly traitPrefix: string;
}
export function parseQuestionsV2(raw: unknown): WideQuestionTemplates {
  const o = obj(raw, "questions", ["schema", "rotations", "domainL1", "typeMenu", "flatL1", "traits"], ["note"]);
  if (o.schema !== QUESTIONS_V2_SCHEMA) fail("questions.schema", `must be ${QUESTIONS_V2_SCHEMA}`);
  const q = (k: string) => { const x = obj(o[k], `questions.${k}`, ["prefix", "instructions"]); return Object.freeze({ prefix: id(x.prefix, `questions.${k}.prefix`), instructions: str(x.instructions, `questions.${k}.instructions`) }); };
  const r = num(o.rotations, "questions.rotations", 1, 6);
  if (!Number.isInteger(r)) fail("questions.rotations", "must be an integer");
  const prefixes = ["domainL1", "typeMenu", "flatL1"].map((k) => q(k).prefix);
  if (new Set(prefixes).size !== 3) fail("questions", "prefixes must differ");
  return Object.freeze({ rotations: r, domainL1: q("domainL1"), typeMenu: q("typeMenu"), flatL1: q("flatL1"), traitPrefix: id(obj(o.traits, "questions.traits", ["prefix"]).prefix, "questions.traits.prefix") });
}

// ---------------------------------------------------------------- bundle + params section

export const WIDE_FILE_KEYS = ["taxonomy", "signals", "traits", "tiers", "starts", "capabilities", "questions"] as const;
export type WideFileKey = (typeof WIDE_FILE_KEYS)[number];

/** Optional batch-refit output (src/eval/router-refit/tier-preferences.ts): measured preferences per start key. */
export const PREFERENCES_SCHEMA = "phi-router.wide-preferences.v1" as const;
export type Preferences = Readonly<Record<string, readonly { readonly action: string; readonly n: number; readonly gainLcb: number }[]>>;
export function parsePreferences(raw: unknown): Preferences {
  const o = obj(raw, "preferences", ["schema", "byStartKey"], ["evidence", "note", "source"]);
  if (o.schema !== PREFERENCES_SCHEMA) fail("preferences.schema", `must be ${PREFERENCES_SCHEMA}`);
  const out: Record<string, { action: string; n: number; gainLcb: number }[]> = {};
  for (const [k, v] of Object.entries(rec(o.byStartKey, "preferences.byStartKey"))) {
    out[k] = arr(v, `preferences.byStartKey.${k}`).map((x, i) => {
      const y = obj(x, `preferences.byStartKey.${k}[${i}]`, ["action", "n", "gainLcb"]);
      return Object.freeze({ action: formatActionSpec(action(y.action, `preferences.byStartKey.${k}[${i}].action`)), n: num(y.n, `preferences.byStartKey.${k}[${i}].n`, 0, 1e9), gainLcb: num(y.gainLcb, `preferences.byStartKey.${k}[${i}].gainLcb`, -1e9, 1e9) });
    });
  }
  return Object.freeze(out);
}

export interface WideTypesBundle {
  readonly taxonomy: WideTaxonomy;
  readonly signals: WideSignals;
  readonly traits: WideTraits;
  readonly tiers: WideTiers;
  readonly starts: WideStartTable;
  readonly capabilities: WideCapabilities;
  readonly questions: WideQuestionTemplates;
  /** digestOf(raw JSON) per file (what params pin). */
  readonly digests: Readonly<Record<WideFileKey, Digest>>;
  /** Optional measured preferences (empty when no refit file is pinned) and its digest. */
  readonly preferences: Preferences;
  readonly preferencesDigest: Digest | null;
}

/** Validate a set of raw (already JSON-parsed) data files into a bundle. */
export function buildWideTypesBundle(raw: Readonly<Record<WideFileKey, unknown>> & { readonly preferences?: unknown }): WideTypesBundle {
  const taxonomy = parseTaxonomyV2(raw.taxonomy);
  const tiers = parseTiers(raw.tiers);
  const starts = parseStartsV2(raw.starts, taxonomy);
  const traits = parseTraits(raw.traits, taxonomy);
  // Cross-file: every row names a tier and a default that is one of its members; min_tier names a tier.
  const tierOf = (tid: string) => tiers.tiers.find((t) => t.id === tid);
  for (const r of allRows(starts)) {
    const t = tierOf(r.tier);
    if (t === undefined) fail("starts", `unknown tier ${r.tier}`);
    if (!t!.members.some((m) => formatActionSpec(m.action) === formatActionSpec(r.default))) fail("starts", `${formatActionSpec(r.default)} is not a member of tier ${r.tier}`);
  }
  for (const tr of traits.traits) if (tr.policy.kind === "min_tier" && tierOf(tr.policy.tier) === undefined) fail(`traits.${tr.id}.policy.tier`, `unknown tier ${tr.policy.tier}`);
  return Object.freeze({
    taxonomy, signals: parseSignalsV3(raw.signals, taxonomy), traits, tiers, starts,
    capabilities: parseCapabilities(raw.capabilities), questions: parseQuestionsV2(raw.questions),
    digests: Object.freeze(Object.fromEntries(WIDE_FILE_KEYS.map((k) => [k, digestOf(raw[k])]))) as Record<WideFileKey, Digest>,
    preferences: raw.preferences === undefined ? Object.freeze({}) : parsePreferences(raw.preferences),
    preferencesDigest: raw.preferences === undefined ? null : digestOf(raw.preferences),
  });
}

export const WIDE_TYPES_PARAMS_SCHEMA = "phi-router.v6.wide-types.v1" as const;
export const WIDE_RECOGNITION_MODES = ["hierarchical", "flat"] as const;
export type WideRecognitionMode = (typeof WIDE_RECOGNITION_MODES)[number];

export interface WideTypesParams {
  readonly schema: typeof WIDE_TYPES_PARAMS_SCHEMA;
  /** Repo-relative path + digestOf(file JSON) per data file. */
  readonly files: Readonly<Record<WideFileKey, { readonly path: string; readonly digest: Digest }>>;
  readonly recognition: {
    readonly mode: WideRecognitionMode;
    /** Hierarchical: domains kept for the type menu = smallest prefix of the L1 domain ranking with cumulative p ≥ domainCut. Flat: types kept, same rule. */
    readonly narrowCut: number;
    readonly minDomains: number;
    readonly maxDomains: number;
    /** Type menu size cap (flat: min/max options). */
    readonly minOptions: number;
    readonly maxOptions: number;
    /** A known domain whose final type is `other`/unresolved uses its domain default when its L1 probability ≥ this. */
    readonly domainMinProbability: number;
    readonly deadlineMs: number;
  };
  /** Jev trait questions (one batched noul request) after deterministic detection. */
  readonly traits: { readonly jev: boolean };
  /** Within-tier selection: move off the row default only when the paired-gain lower bound ≥ minGainLcb (quality points) with n ≥ minN (KT ModelRouter fit rule). */
  readonly selection: { readonly minGainLcb: number; readonly minN: number };
  /**
   * Session context (optional; absent = off): `signals` feeds session-context-signals.ts features into the
   * deterministic recognizer (needs a signals file with a `context` section, v5+); `codeRepoDefault`: in a code repo a
   * request with no recognized type starts on the software domain row (standard tier) instead of the global default.
   */
  readonly context?: { readonly signals: boolean; readonly codeRepoDefault: boolean };
}

/** Fail closed: every file digest must match the loaded bundle. */
export function parseWideTypesParams(raw: unknown, bundle: WideTypesBundle, where = "params.v6.wideTypes"): WideTypesParams {
  const o = obj(raw, where, ["schema", "files", "recognition", "traits", "selection"], ["context"]);
  if (o.schema !== WIDE_TYPES_PARAMS_SCHEMA) fail(`${where}.schema`, `must be ${WIDE_TYPES_PARAMS_SCHEMA}`);
  const f = obj(o.files, `${where}.files`, WIDE_FILE_KEYS, ["preferences"]);
  if (Object.hasOwn(f, "preferences")) {
    const x = obj(f.preferences, `${where}.files.preferences`, ["path", "digest"]);
    if (x.digest !== bundle.preferencesDigest) fail(`${where}.files.preferences.digest`, `!= loaded ${String(bundle.preferencesDigest)}`);
  } else if (bundle.preferencesDigest !== null) fail(`${where}.files.preferences`, "a preferences file was loaded but params do not pin it");
  const files = Object.fromEntries(WIDE_FILE_KEYS.map((k) => {
    const x = obj(f[k], `${where}.files.${k}`, ["path", "digest"]);
    if (!isDigest(x.digest)) fail(`${where}.files.${k}.digest`, "must be a sha256 digest");
    if (x.digest !== bundle.digests[k]) fail(`${where}.files.${k}.digest`, `!= loaded ${bundle.digests[k]}`);
    return [k, Object.freeze({ path: str(x.path, `${where}.files.${k}.path`), digest: x.digest as Digest })];
  })) as Record<WideFileKey, { path: string; digest: Digest }>;
  const r = obj(o.recognition, `${where}.recognition`, ["mode", "narrowCut", "minDomains", "maxDomains", "minOptions", "maxOptions", "domainMinProbability", "deadlineMs"]);
  if (!(WIDE_RECOGNITION_MODES as readonly unknown[]).includes(r.mode)) fail(`${where}.recognition.mode`, "must be hierarchical|flat");
  const int = (v: unknown, w: string, lo: number, hi: number) => (Number.isInteger(v) ? num(v, w, lo, hi) : fail(w, "must be an integer"));
  const minDomains = int(r.minDomains, `${where}.recognition.minDomains`, 1, 20);
  const minOptions = int(r.minOptions, `${where}.recognition.minOptions`, 2, 40);
  const t = obj(o.traits, `${where}.traits`, ["jev"]);
  if (typeof t.jev !== "boolean") fail(`${where}.traits.jev`, "must be a boolean");
  return Object.freeze({
    schema: WIDE_TYPES_PARAMS_SCHEMA, files: Object.freeze(files),
    recognition: Object.freeze({ mode: r.mode as WideRecognitionMode, narrowCut: num(r.narrowCut, `${where}.recognition.narrowCut`, 0, 1), minDomains,
      maxDomains: int(r.maxDomains, `${where}.recognition.maxDomains`, minDomains, 20), minOptions, maxOptions: int(r.maxOptions, `${where}.recognition.maxOptions`, minOptions, 40),
      domainMinProbability: num(r.domainMinProbability, `${where}.recognition.domainMinProbability`, 0, 1), deadlineMs: int(r.deadlineMs, `${where}.recognition.deadlineMs`, 1, 60_000) }),
    traits: Object.freeze({ jev: t.jev as boolean }),
    selection: (() => { const x = obj(o.selection, `${where}.selection`, ["minGainLcb", "minN"]); return Object.freeze({ minGainLcb: num(x.minGainLcb, `${where}.selection.minGainLcb`, 0, 100), minN: int(x.minN, `${where}.selection.minN`, 1, 1e6) }); })(),
    ...(Object.hasOwn(o, "context") ? { context: (() => {
      const x = obj(o.context, `${where}.context`, ["signals", "codeRepoDefault"]);
      if (typeof x.signals !== "boolean" || typeof x.codeRepoDefault !== "boolean") fail(`${where}.context`, "signals and codeRepoDefault must be booleans");
      if (x.signals === true && bundle.signals.context === undefined) fail(`${where}.context.signals`, `signals file ${bundle.signals.revision} has no context section`);
      return Object.freeze({ signals: x.signals as boolean, codeRepoDefault: x.codeRepoDefault as boolean });
    })() } : {}),
  });
}

export const WIDE_TYPES_DIR = "eval/router-v41/wide-types";
export const WIDE_TYPES_DEFAULT_FILES: Readonly<Record<WideFileKey, string>> = Object.freeze({
  taxonomy: `${WIDE_TYPES_DIR}/taxonomy-v2.json`, signals: `${WIDE_TYPES_DIR}/signals-v4.json`, traits: `${WIDE_TYPES_DIR}/traits-v1.json`, tiers: `${WIDE_TYPES_DIR}/tiers-v1.json`,
  starts: `${WIDE_TYPES_DIR}/starts-v2.json`, capabilities: `${WIDE_TYPES_DIR}/capabilities-v1.json`, questions: `${WIDE_TYPES_DIR}/questions-v2.json`,
});
/** The session-context files: the default set with signals v5 (v4 rules + a `context` section). */
export const WIDE_TYPES_CONTEXT_FILES: Readonly<Record<WideFileKey, string>> = Object.freeze({ ...WIDE_TYPES_DEFAULT_FILES, signals: `${WIDE_TYPES_DIR}/signals-v5.json` });
/** router:v6-full (V6-FULL-SMOKE-V1 fixes): signals v6 = v5 + the code-repo chit-chat and code-reading context rules. */
export const WIDE_TYPES_CONTEXT_V6_FILES: Readonly<Record<WideFileKey, string>> = Object.freeze({ ...WIDE_TYPES_DEFAULT_FILES, signals: `${WIDE_TYPES_DIR}/signals-v6.json` });
/** Signals v7 = v6 + the simple-question rule (router:v6-full from 2026-10-09). */
export const WIDE_TYPES_CONTEXT_V7_FILES: Readonly<Record<WideFileKey, string>> = Object.freeze({ ...WIDE_TYPES_DEFAULT_FILES, signals: `${WIDE_TYPES_DIR}/signals-v7.json` });

/**
 * Default section (declared, unfitted on this taxonomy: narrowCut 0.9 is the TASK-TYPES-NARROW-V1 value measured on
 * v1; domain prefix 1–3, menu 2–16, domain default at p ≥ 0.5; Jev traits off until measured).
 */
export function wideTypesParamsJson(bundle: WideTypesBundle, overrides: {
  readonly mode?: WideRecognitionMode; readonly traitsJev?: boolean; readonly files?: Readonly<Record<WideFileKey, string>>;
  readonly context?: { readonly signals: boolean; readonly codeRepoDefault: boolean };
} = {}): Record<string, unknown> {
  const paths = overrides.files ?? WIDE_TYPES_DEFAULT_FILES;
  return {
    schema: WIDE_TYPES_PARAMS_SCHEMA,
    files: Object.fromEntries(WIDE_FILE_KEYS.map((k) => [k, { path: paths[k], digest: bundle.digests[k] }])),
    recognition: { mode: overrides.mode ?? "hierarchical", narrowCut: 0.9, minDomains: 1, maxDomains: 3, minOptions: 2, maxOptions: 16, domainMinProbability: 0.5, deadlineMs: 4000 },
    traits: { jev: overrides.traitsJev ?? false },
    selection: { minGainLcb: 5, minN: 20 },
    ...(overrides.context === undefined ? {} : { context: { ...overrides.context } }),
  };
}
