/**
 * Router v7 D4 sub-agent policy (docs/spec/router-v7.md §v7.8.1–§v7.8.3, §v7.8.6): per brief, the tier answer (Jev or
 * default), rule-tied facets (Jev → deterministic twin → fail-safe), the derived role, floors and caps in spec order,
 * the no-raise rule with hint handling under `router` / `respect_brief` authority, user pins, the override allow-list
 * and validate-before-mutate; and the `subagent` tool_call plan that writes only `model` fields. Pure: no Phi, no I/O.
 * Jev answers arrive already resolved (subagent-jev-wave.ts); guards are subagent-guards.ts.
 */

import { createHash } from "node:crypto";

import type { PhiModelLike } from "../contracts/catalogue.ts";
import { EFFORT_LEVELS, type EffortLevel, type ExactAction } from "../contracts/core.ts";
import { formatActionSpec, parseActionSpec } from "../catalogue/selectable.ts";
import { supportedEfforts } from "../catalogue/snapshot.ts";
import { compareNoRaise, costRef, effectiveEffort, type CardPrices, type CostRef, type NoRaiseComparison } from "./no-raise.ts";
import { chooseRung, subagentEffortRole, type SubagentRungFact } from "./effort-ladder.ts";
import type { PreferenceHints } from "./subagent-hints.ts";
import { parseSubagentCall, type SubagentBrief, type SubagentMode } from "./subagent-routing.ts";
import { maxTier, tierOfAction, tierPlusOne, tierRank, type TierOrUnknown } from "./tier-of-action.ts";
import type { TokenRatioParams } from "./token-ratio.ts";
import { baseLine, pinForBrief, resolveModelRef, type AliasTable, type BriefPin, type PinScan } from "./user-pin.ts";
import type { TierOfActionTable } from "./v7.ts";
import { V7_SUBAGENT_FACETS, V7_TIERS, type V7Params, type V7SubagentRung, type V7Tier } from "./v7-types.ts";

/** §v7.8.6 guidance paragraph (appended once per session when `subagents.guidance` is on; the hook is Q9, unresolved). */
export const V7_SUBAGENT_GUIDANCE = "Sub-agent model and effort are chosen by the router; you may omit `model` or name one as a hint. Write each brief with a clear role (explore, implement, review or verify), the files it owns, and its acceptance check. Launch independent briefs in one call. Ask for compact results (findings plus file references, not transcripts).";

/**
 * Refs that `respect_brief` routes as if unnamed ("a brief naming the dispatch skill's documented default ref", §v7.8.1).
 * Empty: the skill's documented `swarm_default_model` default is `exowatt/luna:max`, and the §v7.8.2 worked case keeps
 * luna:max as written under respect_brief, so treating it as the default ref would contradict the spec's own example.
 */
export const RESPECT_BRIEF_ROUTED_REFS: readonly string[] = Object.freeze([]);

// ---------------------------------------------------------------- briefs

/** One delegated brief with the TaskItem fields v7 reads (§v7.8.2: task, name, agent, model, cwd, timeoutSeconds). */
export interface V7Brief extends SubagentBrief { readonly cwd: string | null; readonly timeoutSeconds: number | null }

export type V7SubagentCall =
  | { readonly kind: "run"; readonly mode: SubagentMode; readonly briefs: readonly V7Brief[] }
  | { readonly kind: "manage"; readonly action: string }
  | { readonly kind: "invalid"; readonly reason: string };

/** parseSubagentCall plus `cwd` and `timeoutSeconds` of each task item (single mode: the top-level fields). */
export function parseV7SubagentCall(input: unknown): V7SubagentCall {
  const call = parseSubagentCall(input);
  if (call.kind !== "run") return call;
  const o = input as Record<string, unknown>;
  const items = call.mode === "single" ? [o] : (o[call.mode === "parallel" ? "tasks" : "chain"] as Record<string, unknown>[]);
  return {
    kind: "run", mode: call.mode,
    briefs: Object.freeze(call.briefs.map((b) => {
      const it = items[b.index] ?? {};
      const cwd = typeof it.cwd === "string" && it.cwd.trim() !== "" ? it.cwd : null;
      const t = it.timeoutSeconds;
      return Object.freeze({ ...b, cwd, timeoutSeconds: typeof t === "number" && Number.isFinite(t) && t > 0 ? t : null });
    })),
  };
}

/** sha256 of the normalised task text (whitespace collapsed, trimmed): the bump-once key (§v7.8.4). */
export const briefDigest = (task: string): string => `sha256:${createHash("sha256").update(task.trim().replace(/\s+/g, " ")).digest("hex")}`;

// ---------------------------------------------------------------- deterministic features (§v7.8.2 step 1)

const verbRe = (vs: readonly string[]) => new RegExp(`\\b(?:${vs.map((v) => v.replace(/ /g, "\\s+")).join("|")})(?:s|es|ed|d|ing)?\\b`, "gi");
const WRITE = verbRe(["edit", "write", "writing", "wrote", "written", "implement", "fix", "refactor", "add", "remove", "rename", "migrate", "create", "delete", "update"]);
const REVIEW = verbRe(["review", "audit", "critique", "find bugs"]);
const VERIFY = verbRe(["verify", "validate", "run the tests", "check that", "confirm"]);
const READ = verbRe(["read", "list", "find", "search", "summarise", "summarize", "extract", "count", "report"]);
const TESTS = /\b(?:tests?|testing|build|check|verify)\b/i;
const PATH = /(?:^|[\s`'"(\[])((?:~|\.{1,2})?\/?[\w.@-]+(?:\/[\w.@-]+)+\/?|[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s`'"),:;\]]|\.(?:\s|$))/g;
const NOT_PATHS = new Set(["e.g", "i.e", "etc", "vs"]);
const SHELL = /(?:^|\n)\s*\$\s+\S|`(?:npm|npx|node|git|pytest|cargo|go|make|uv|python3?|bash|sh|tsc|rg|grep)\b[^`]*`/g;

export interface BriefFeatures {
  readonly writeVerbs: number; readonly reviewVerbs: number; readonly verifyVerbs: number; readonly readVerbs: number;
  readonly paths: readonly string[]; readonly shellCommands: number; readonly chars: number; readonly cwdSet: boolean; readonly agent: boolean;
}

export function briefFeatures(b: Pick<V7Brief, "task" | "cwd" | "agent">): BriefFeatures {
  const n = (re: RegExp) => (b.task.match(re) ?? []).length;
  const paths = [...b.task.matchAll(PATH)].map((m) => m[1]!).filter((p) => !/^https?:/.test(p) && !NOT_PATHS.has(p.toLowerCase()));
  return Object.freeze({
    writeVerbs: n(WRITE), reviewVerbs: n(REVIEW), verifyVerbs: n(VERIFY), readVerbs: n(READ), paths: Object.freeze([...new Set(paths)]),
    shellCommands: n(SHELL), chars: b.task.length, cwdSet: b.cwd !== null, agent: b.agent !== null,
  });
}

// ---------------------------------------------------------------- facets (§v7.8.2 step 3, §v7.5.1 rule 3)

export type SubagentFacet = (typeof V7_SUBAGENT_FACETS)[number];
export type FacetValue = "yes" | "no";
export type FacetAnswerIn = { readonly kind: "answer"; readonly value: FacetValue } | { readonly kind: "unavailable"; readonly why: string };
export interface FacetResolution { readonly value: FacetValue; readonly source: "jev" | "deterministic" | "failsafe"; readonly twin: FacetValue | "unknown" }

/** Fail-safe of each facet: the value that makes its rule more cautious (never a cheaper action). */
const FAILSAFE: Readonly<Record<SubagentFacet, FacetValue>> = { writes_code: "yes", review_or_verify: "yes", edits_beyond_named_paths: "yes", needs_tests: "yes" };

/**
 * Review / verify twin (S5 review option a2, replacing the spec's task-verb test): a case-insensitive substring of the
 * brief's `name`. The verb test classed 52% of logged briefs as reviews (implement briefs say "verify with npm test");
 * the name match had precision 1.0 and recall 5/5 on the reviewer's hand check. An unnamed brief is not a review here.
 */
export const REVIEW_NAME = /review|audit|verif|critic|gate|check|validat|judge/i;
/** A brief that explicitly critiques another agent's output (S5 review; gates `subagents.review.explicitCritiquePlusOne`). */
export const CRITIQUE_OTHER = /\b(another|other|previous|prior|the implementer'?s?|a worker'?s?|the worker'?s?|sub-?agent'?s?|its|their)\s+(?:agent'?s?\s+)?(?:output|work|diff|patch|changes?|implementation|report|claims?|result)\b|\b(review|audit|critique|verify|check)\s+(?:the\s+)?(?:previous|prior|other|another|implementer|worker)/i;

export function facetTwin(name: SubagentFacet, f: BriefFeatures, task: string, briefName: string | null = null): FacetValue | "unknown" {
  switch (name) {
    case "writes_code": return f.writeVerbs > 0 ? "yes" : f.readVerbs > 0 ? "no" : "unknown";
    case "review_or_verify": return briefName !== null && REVIEW_NAME.test(briefName) ? "yes" : "no";
    case "edits_beyond_named_paths": return f.paths.length > 0 ? "no" : "yes";
    case "needs_tests": return TESTS.test(task) ? "yes" : "no";
  }
}

/** A facet's value: Jev when asked and answered, else the deterministic twin, else the fail-safe. */
export function resolveFacet(name: SubagentFacet, asked: boolean, jev: FacetAnswerIn | undefined, b: Pick<V7Brief, "task" | "cwd" | "agent" | "name">): FacetResolution {
  const twin = facetTwin(name, briefFeatures(b), b.task, b.name);
  if (asked && jev?.kind === "answer") return { value: jev.value, source: "jev", twin };
  if (twin !== "unknown") return { value: twin, source: "deterministic", twin };
  return { value: FAILSAFE[name], source: "failsafe", twin };
}

export type SubagentRole = "explore" | "implement" | "review";
export const deriveRole = (f: Readonly<Record<SubagentFacet, FacetResolution>>): SubagentRole =>
  f.review_or_verify.value === "yes" ? "review" : f.writes_code.value === "yes" ? "implement" : "explore";

// ---------------------------------------------------------------- refs and the live registry

export type RefCheck = { readonly ok: true } | { readonly ok: false; readonly why: string };

/**
 * Phi's `findExactModelReferenceMatch` (packages/coding-agent/src/core/model-resolver.ts): a canonical `provider/id`, then
 * `provider` + `id` split at the first `/`, then a bare id unique across providers; case-insensitive.
 */
function exactModelMatch(ref: string, registry: readonly PhiModelLike[]): PhiModelLike | undefined {
  const r = ref.trim();
  if (r === "") return undefined;
  const lc = r.toLowerCase();
  const canonical = registry.filter((x) => `${x.provider}/${x.id}`.toLowerCase() === lc);
  if (canonical.length > 0) return canonical.length === 1 ? canonical[0] : undefined;
  const slash = r.indexOf("/");
  if (slash !== -1) {
    const provider = r.slice(0, slash).trim().toLowerCase(), id = r.slice(slash + 1).trim().toLowerCase();
    if (provider !== "" && id !== "") {
      const hits = registry.filter((x) => x.provider.toLowerCase() === provider && x.id.toLowerCase() === id);
      if (hits.length > 0) return hits.length === 1 ? hits[0] : undefined;
    }
  }
  const ids = registry.filter((x) => x.id.toLowerCase() === lc);
  return ids.length === 1 ? ids[0] : undefined;
}

/** Phi's `tryMatchModel`: the exact match, else a partial id / name match preferring aliases (no `-YYYYMMDD` suffix). */
function phiMatchModel(pattern: string, registry: readonly PhiModelLike[]): PhiModelLike | undefined {
  const exact = exactModelMatch(pattern, registry);
  if (exact !== undefined) return exact;
  const q = pattern.toLowerCase();
  const hits = registry.filter((x) => x.id.toLowerCase().includes(q) || (x.name?.toLowerCase().includes(q) ?? false));
  if (hits.length === 0) return undefined;
  const isAlias = (id: string) => id.endsWith("-latest") || !/-\d{8}$/.test(id);
  const aliases = hits.filter((x) => isAlias(x.id));
  return [...(aliases.length > 0 ? aliases : hits)].sort((a, b) => b.id.localeCompare(a.id))[0];
}

/**
 * Phi's `parseModelPattern` in the strict mode its subagent tool uses (`allowInvalidThinkingLevelFallback: false`): the whole
 * pattern as a model first (ids may hold `/` and `:`, e.g. OpenRouter's `:exacto`), else split at the last `:` while the
 * suffix is a thinking level; an unknown suffix is part of the id. `exact` = matched by the exact reference rules only.
 */
function phiParseModel(pattern: string, registry: readonly PhiModelLike[], exact: boolean): { readonly model: PhiModelLike; readonly level: EffortLevel | undefined } | null {
  const whole = exact ? exactModelMatch(pattern, registry) : phiMatchModel(pattern, registry);
  if (whole !== undefined) return { model: whole, level: undefined };
  const i = pattern.lastIndexOf(":");
  if (i === -1) return null;
  const suffix = pattern.slice(i + 1);
  if (!(EFFORT_LEVELS as readonly string[]).includes(suffix)) return null;
  const inner = phiParseModel(pattern.slice(0, i), registry, exact);
  // as Phi: the outermost level wins (strict mode raises no inner warning that would drop it)
  return inner === null ? null : { model: inner.model, level: suffix as EffortLevel };
}

/**
 * validate-before-mutate (§v7.8.1): `hint` = Phi's own parse (`parseModelPattern`, strict: a registry model and an optional
 * thinking-level name; an unsupported level is clamped by Phi, not refused); `router` = what the router may write: the
 * canonical `provider/id:level` of a registry model with a level it supports, so applied = requested.
 */
export function validateRef(ref: string, registry: readonly PhiModelLike[], mode: "hint" | "router"): RefCheck {
  const r = ref.trim();
  if (r === "") return { ok: false, why: "empty model ref" };
  // Phi's subagent tool resolves with `fuzzy: false`, so a hint is held to the same exact rules.
  const parsed = phiParseModel(r, registry, true);
  if (parsed === null) return { ok: false, why: `${r} is not a model Phi resolves in the live registry` };
  if (mode === "router") {
    const { model, level } = parsed;
    if (level === undefined || r.toLowerCase() !== `${model.provider}/${model.id}:${level}`.toLowerCase()) return { ok: false, why: "router refs are provider/model:level" };
    if (!supportedEfforts(model).includes(level)) return { ok: false, why: `${level} is not a supported level of ${model.provider}/${model.id}` };
  }
  return { ok: true };
}

/** `provider/model@effort` → Phi's `provider/model:effort`. */
export const phiArg = (spec: string): string => { const a = parseActionSpec(spec); return `${a.providerId}/${a.modelId}:${a.effort}`; };
const lineOf = (spec: string): string => { const a = parseActionSpec(spec); return `${a.providerId}/${a.modelId}`; };

// ---------------------------------------------------------------- notes

export type NoteWhy = "downgrade" | "reviewer_floor" | "invalid" | "dropped" | "command_pin" | "user_pin" | "user_excluded";
const showAction = (phi: string): string => { const s = phi.replace(/^exowatt\//, ""); const i = s.lastIndexOf(":"); return i > 0 ? `${s.slice(0, i)}@${s.slice(i + 1)}` : s; };
const showHint = (ref: string): string => ref.replace(/^exowatt\//, "");

/** The one-line parent-visible note for a changed named model (§v7.8.2 step 6 example wording). */
export function overrideNote(n: { readonly name: string | null; readonly index: number; readonly applied: string | null; readonly hint: string; readonly why: NoteWhy }): string {
  const who = n.name !== null ? `brief "${n.name}"` : `brief #${n.index}`;
  if (n.why === "dropped") return `router: ${who}: named ref "${n.hint}" is not a valid model ref; model removed so the batch is not aborted`;
  const on = `router: ${who} runs on ${showAction(n.applied!)}`;
  switch (n.why) {
    case "downgrade": return `${on} (hint ${showHint(n.hint)})`;
    case "reviewer_floor": return `${on} (hint ${showHint(n.hint)}; review floor)`;
    case "invalid": return `${on} (named ref "${n.hint}" is not a valid model ref)`;
    case "command_pin": return `${on} (/router pin; hint ${showHint(n.hint)})`;
    case "user_pin": return `${on} (your pin; hint ${showHint(n.hint)})`;
    case "user_excluded": return `${on} (hint ${showHint(n.hint)} excluded by your instruction)`;
  }
}

/** The one parent-visible note per call for briefs that took the user's sub-agent default (no user text). */
export const userDefaultNote = (n: number, model: string): string =>
  `router: ${n === 1 ? "1 sub-agent brief" : `${n} sub-agent briefs`} without a model ${n === 1 ? "runs" : "run"} on ${showHint(model)} — your instruction for sub-agents (/router pin <ref> to change)`;

// ---------------------------------------------------------------- policy

export type TierAnswerIn = { readonly kind: "answer"; readonly tier: V7Tier } | { readonly kind: "unavailable"; readonly why: string };
export interface BriefJevAnswers { readonly tier: TierAnswerIn; readonly facets: Readonly<Partial<Record<SubagentFacet, FacetAnswerIn>>> }

export interface AuthorTier { readonly tier: V7Tier; readonly line: string | null; readonly basis: "writer_intersect" | "writer_wave" | "parent"; readonly assumed: boolean }

export interface SubagentPolicyContext {
  /** params.v7 (subagents must be present). */
  readonly params: V7Params;
  readonly tierOfAction: TierOfActionTable;
  readonly prices: CardPrices;
  readonly tokenRatio: TokenRatioParams;
  /** The parent's live registry (`getAvailable()`); null = unreadable (nothing is mutated). */
  readonly registry: readonly PhiModelLike[] | null;
  readonly aliases: AliasTable;
  readonly pins: {
    readonly scan: PinScan; readonly commandPin: string | null; readonly selection: { readonly providerId: string; readonly modelId: string; readonly effort: EffortLevel } | null;
    /**
     * The sub-agent default for unnamed briefs (§v7.8.3 amendment 2026-10-13): only the Jev user-pin detector creates one
     * (user-pin-jev.ts sessionPinScan); absent / null = none (the lexical detector never does).
     */
    readonly userDefault?: { readonly line: string; readonly messageIndex: number } | null;
  };
  readonly prefs: PreferenceHints;
  /** Named-agent frontmatter model: string = has one, null = none, undefined = unknown (subagent-live.ts agentModelLookup). */
  readonly agentModel: (name: string) => string | null | undefined;
  readonly parent: { readonly action: ExactAction | null };
  /** Author-tier lookup for a review brief (subagent-guards.ts AuthorTierLedger). */
  readonly authorTier: (b: V7Brief, referencedPaths: readonly string[]) => AuthorTier;
  /** V7-SUBAGENT-TIER-V1 passed: lifts the no-cross-tier-downgrade rule (§v7.8.2 step 6). False until then. */
  readonly subagentTierValidated: boolean;
}

export type HintSource = "brief_model" | "agent_model" | "agent_model_unknown" | "pref_review_gate" | "pref_swarm_default" | "none";
export interface BriefHint { readonly source: HintSource; readonly ref: string | null; readonly tier: TierOrUnknown | null; readonly line: string | null }

export type BriefReason =
  | "routed_unnamed" | "hint_overridden" | "hint_kept_cheaper" | "no_raise_unknown" | "same_as_hint" | "review_not_downgraded" | "reviewer_floor"
  | "tier_floor_pre_validation" | "held_explicit_model" | "held_agent_model" | "hint_unknown" | "pinned_by_command" | "pinned_by_user"
  | "pinned_by_selection" | "pin_unknown" | "user_excluded" | "user_excluded_no_alternative" | "invalid_model_ref" | "registry_unavailable" | "no_valid_action"
  | "pinned_by_user_default";
export type BriefApply = { readonly kind: "keep" } | { readonly kind: "set"; readonly model: string } | { readonly kind: "drop" };
export type WriteSet = { readonly kind: "known"; readonly paths: readonly string[] } | { readonly kind: "unknown" } | { readonly kind: "not_writer" };

export interface BriefDecision {
  readonly index: number;
  readonly name: string | null;
  readonly cwd: string | null;
  readonly timeoutSeconds: number | null;
  /** briefDigest of the task (the bump-once key); the text itself is not kept. */
  readonly digest: string;
  readonly role: SubagentRole;
  readonly tier: V7Tier;
  readonly tierSource: "jev" | "default_unavailable";
  readonly rung: V7SubagentRung;
  /** Floors, caps and fallbacks applied, in order (e.g. jev_cheap_floored, writer_rung, explore_capped, reviewer_floor). */
  readonly steps: readonly string[];
  readonly facets: Readonly<Record<SubagentFacet, FacetResolution>>;
  readonly features: BriefFeatures;
  readonly author: AuthorTier | null;
  /** The tier table's action for this brief after floors and caps, before user exclusions and the window check. */
  readonly pick: string;
  /** The router's pick after floors and caps (`provider/model@effort`); null when every candidate is user-excluded. */
  readonly proposed: string | null;
  readonly hint: BriefHint;
  readonly pin: BriefPin;
  readonly comparison: NoRaiseComparison | null;
  readonly reason: BriefReason;
  /** What the brief's `model` field becomes: unchanged, set (Phi `provider/model:level`) or removed. */
  readonly apply: BriefApply;
  /** The model the child is requested to run as far as the parent knows (`unknown` = Phi's agent/parent default). */
  readonly requested: string;
  readonly note: string | null;
  readonly writeSet: WriteSet;
  /**
   * Log only (§v7.8.3 amendment 2026-10-13, option ii): the lexical detector read at least one un-negated directive model in
   * the user's messages. It never decides an unnamed brief (the detector fires on ordinary sentences); the Jev pin detector is
   * the planned fix.
   */
  readonly userNamedModelPresent: boolean;
  /** The single candidate's tier (tierOfAction; no text); null when there is none or more than one. */
  readonly userNamedTier: V7Tier | "unknown" | null;
  /** The parent's action tier (tierOfAction; `unknown` when the parent action is): what a child that inherits it runs at. */
  readonly parentTier: V7Tier | "unknown";
  /** The effort-ladder rung of the pick (§v7.5.3); present only when params.v7.effort.effortRouting is `apply` in this call. */
  readonly effort?: SubagentRungFact;
}

/**
 * The single un-negated directive model the lexical detector read in the user's messages (no ambiguous or untokenisable
 * message), as `provider/model[:effort]`; anything else → null. Log and session-note input only — never applied.
 */
export function userNamedCandidate(scan: PinScan): string | null {
  if (scan.pins.size !== 1 || scan.ambiguous.length > 0 || scan.unknown.length > 0) return null;
  const p = [...scan.pins.values()][0]!;
  const i = p.line.indexOf("/");
  if (i <= 0) return null;
  return `${p.providerGiven ?? p.line.slice(0, i)}/${p.line.slice(i + 1)}${p.effort === null ? "" : `:${p.effort}`}`;
}

const rungOf = (tier: V7Tier, writer: boolean): V7SubagentRung => (tier === "cheap" ? (writer ? "cheapWriter" : "cheap") : tier);

function resolveHint(b: V7Brief, role: SubagentRole, c: SubagentPolicyContext): { source: HintSource; ref: string | null } {
  if (b.model !== null) return { source: "brief_model", ref: b.model };
  if (b.agent !== null) {
    const am = c.agentModel(b.agent);
    if (am === undefined) return { source: "agent_model_unknown", ref: null };
    if (am !== null) return { source: "agent_model", ref: am };
  }
  if (role === "review" && c.prefs.reviewGateModel !== null) return { source: "pref_review_gate", ref: c.prefs.reviewGateModel };
  if (role !== "review" && c.prefs.swarmDefaultModel !== null) return { source: "pref_swarm_default", ref: c.prefs.swarmDefaultModel };
  return { source: "none", ref: null };
}

/** A hint ref as a CostRef with its line (aliases resolved); null when it does not resolve to one line. */
function hintCost(ref: string, t: AliasTable): { cost: CostRef; line: string } | null {
  const r = resolveModelRef(ref, t);
  return r.kind === "line" ? { cost: { providerId: r.providerId, modelId: r.modelId, effort: r.effort }, line: r.line } : null;
}

/** Everything one brief needs, then the decision (§v7.8.2 steps 1–6, §v7.8.3). */
export function decideBrief(b: V7Brief, jev: BriefJevAnswers, c: SubagentPolicyContext): BriefDecision {
  const sub = c.params.subagents;
  if (sub === null) throw new TypeError("params.v7.subagents is required for sub-agent routing");
  const P = c.params;
  const steps: string[] = [];
  const features = briefFeatures(b);
  const facets = Object.fromEntries(V7_SUBAGENT_FACETS.map((f) => [f, resolveFacet(f, sub.facets.includes(f), jev.facets[f], b)])) as Record<SubagentFacet, FacetResolution>;
  const role = deriveRole(facets);
  const writer = facets.writes_code.value === "yes";
  const collapsed = (a: Pick<CostRef, "providerId" | "modelId">) => P.effortCollapse.groups.some((g) => g.providerId === a.providerId.replace(/-1m$/, "") && g.modelId === a.modelId);
  const excludedLine = (line: string) => {
    const base = baseLine(c.aliases, line);
    return [...c.pins.scan.excluded].some((l) => baseLine(c.aliases, l) === base)
      || c.pins.scan.ambiguous.some((a) => a.cause === "unresolved_negation" && a.lines.some((l) => baseLine(c.aliases, l) === base));
  };
  const excluded = (spec: string) => excludedLine(lineOf(spec));

  // step 2: the tier answer; step 5: Jev tier floor → writer rung → explore cap → reviewer floor and effort floor
  let tier: V7Tier, tierSource: BriefDecision["tierSource"];
  if (jev.tier.kind === "answer") {
    tier = jev.tier.tier; tierSource = "jev";
    // The sub-agent floor (subagents.jevTierFloor), separate from the main thread's since 2026-10-13 (V7-SUBAGENT-TIER-V1 pending).
    if (tierRank(tier) < tierRank(sub.jevTierFloor)) { tier = sub.jevTierFloor; steps.push("jev_cheap_floored"); }
  } else { tier = sub.defaultTier; tierSource = "default_unavailable"; }
  if (tier === "cheap" && writer) steps.push("writer_rung");
  if (role === "explore" && tierRank(tier) > tierRank(sub.roles.explore.cap)) { tier = sub.roles.explore.cap; steps.push("explore_capped"); }
  let author: AuthorTier | null = null, floorTier: V7Tier | null = null, avoidLine: string | null = null;
  if (role === "review") {
    author = c.authorTier(b, features.paths);
    const plusOne = sub.review.floor === "author_plus_one" || (sub.review.explicitCritiquePlusOne && CRITIQUE_OTHER.test(b.task));
    if (sub.review.floor === "author" && plusOne) steps.push("explicit_critique_plus_one");
    floorTier = plusOne ? tierPlusOne(author.tier) : author.tier;
    if (tierRank(floorTier) > tierRank(tier)) steps.push("reviewer_floor");
    tier = maxTier(tier, floorTier);
    if (author.assumed) steps.push("author_tier_assumed");
    // cross-model review: always under author_plus_one; under floor author only with the explicit-critique +1 (user decision 2026-10-12)
    if (sub.roles.review.crossModel && author.line !== null && plusOne) avoidLine = baseLine(c.aliases, author.line);
  }
  // §v7.5.3 effort ladder (apply in this call): the role row picks the rung of the tier's ladder; an implement brief whose
  // Jev Q-TIER said cheap (raised by the floor) is `implement_mechanical`. The rung is verified against the live registry.
  const eff = P.effort !== null && P.effort.effortRouting === "apply" ? P.effort : null;
  const effortRow = subagentEffortRole(role, tierSource === "jev" && steps.includes("jev_cheap_floored"));
  const effortSource = tierSource === "jev" && facets.writes_code.source === "jev" && facets.review_or_verify.source === "jev" ? "jev" as const : "twin" as const;
  /** The tier's action for this brief: writer rung, cross-model strong review, ladder rung, effort floor on non-collapsed models. */
  const actionFor = (t: V7Tier): { spec: string; rung: V7SubagentRung; effort?: SubagentRungFact } => {
    let rung = rungOf(t, writer);
    if (role === "review" && t === "strong" && avoidLine !== null && baseLine(c.aliases, lineOf(P.tiers.subagent.strong)) === avoidLine) rung = "strongCrossModel";
    let spec = P.tiers.subagent[rung];
    let effort: SubagentRungFact | undefined;
    if (eff !== null) {
      const reg = c.registry;
      // An explore brief already capped below its tier answer keeps the anchor: no second (effort) downgrade on top of the cap.
      const selector = role === "explore" && steps.includes("explore_capped") ? "anchor" as const : eff.subagent.roles[effortRow];
      const r = chooseRung(eff.ladders.subagent[rung], spec, selector, effortSource, (x) => (reg === null ? null : validateRef(phiArg(x), reg, "router").ok));
      effort = Object.freeze({ role: effortRow, ...r });
      spec = r.rung;
    }
    const a = parseActionSpec(spec);
    if (role === "review" && !collapsed(a) && EFFORT_LEVELS.indexOf(a.effort) < EFFORT_LEVELS.indexOf(sub.effortFloor)) spec = formatActionSpec({ ...a, effort: sub.effortFloor });
    return effort === undefined ? { spec, rung } : { spec, rung, effort };
  };
  const picked = actionFor(tier);
  // the rung the row names: the pick's, or (reviewer_floor below) the floor action's that is written instead
  let effortFact = picked.effort;
  const rung = picked.rung;
  if (role === "review") {
    if (rung === "strongCrossModel") steps.push("cross_model_review");
    steps.push(collapsed(parseActionSpec(picked.spec)) ? "effort_floor_inert" : "effort_floor");
  }

  // a user-excluded pick moves to a declared alternative of the same rung, else there is no router action
  let proposed: string | null = picked.spec;
  if (excluded(picked.spec)) {
    const alts = [P.tiers.subagent.alternates[rung] ?? null, rung === "strong" ? P.tiers.subagent.strongCrossModel : rung === "strongCrossModel" ? P.tiers.subagent.strong : null]
      .filter((x): x is string => x !== null && !excluded(x));
    proposed = alts[0] ?? null;
    steps.push(proposed === null ? "user_excluded_no_alternative" : "user_excluded_alternative");
  }

  // window eligibility: the child's first request is the brief alone (clamp to the declared 1M action)
  if (proposed !== null) {
    const a = parseActionSpec(proposed);
    const w = c.registry?.find((x) => x.provider === a.providerId && x.id === a.modelId)?.contextWindow;
    if (w !== undefined && Math.ceil(b.task.length / 3.5) + P.longContext.safetyMarginTokens > w) {
      const one = P.longContext.oneM.includes("@") ? parseActionSpec(P.longContext.oneM) : { providerId: P.longContext.oneM.split("/")[0]!, modelId: P.longContext.oneM.split("/")[1]!, effort: a.effort };
      proposed = formatActionSpec(one);
      steps.push("tier_window_ineligible");
    }
  }

  // validate-before-mutate on the router's own pick: declared alternate, then the nearest tier (upward first)
  const registry = c.registry;
  let routerRef: string | null = null;
  if (proposed !== null && registry !== null) {
    const cand: string[] = [proposed];
    const alt = P.tiers.subagent.alternates[rung];
    if (alt !== undefined) cand.push(alt);
    const i = tierRank(tier);
    for (const d of [1, 2]) for (const j of [i + d, i - d]) if (j >= 0 && j < V7_TIERS.length) {
      const r2 = rungOf(V7_TIERS[j]!, writer);
      cand.push(P.tiers.subagent[r2]);
      const a2 = P.tiers.subagent.alternates[r2];
      if (a2 !== undefined) cand.push(a2);
    }
    const ok = cand.find((s) => !excluded(s) && validateRef(phiArg(s), registry, "router").ok);
    if (ok !== undefined) { routerRef = phiArg(ok); if (ok !== proposed) steps.push("tier_unavailable"); }
  }

  const hintRaw = resolveHint(b, role, c);
  const hc = hintRaw.ref === null ? null : hintCost(hintRaw.ref, c.aliases);
  const hint: BriefHint = Object.freeze({ source: hintRaw.source, ref: hintRaw.ref, line: hc?.line ?? null, tier: hc === null ? null : tierOfAction(c.tierOfAction, hc.cost).tier });
  const pin = pinForBrief(b.model, { scan: c.pins.scan, table: c.aliases, commandPin: c.pins.commandPin, selection: c.pins.selection, registryOk: registry !== null });
  const writeSet: WriteSet = !writer ? { kind: "not_writer" } : facets.edits_beyond_named_paths.value === "yes" || features.paths.length === 0 ? { kind: "unknown" } : { kind: "known", paths: features.paths };

  const written = b.model;
  const cand = userNamedCandidate(c.pins.scan);
  const candRef = cand === null ? null : costRef(cand);
  const userNamedTier: V7Tier | "unknown" | null = candRef === null ? null : tierOfAction(c.tierOfAction, candRef).tier;
  const parentTier: V7Tier | "unknown" = c.parent.action === null ? "unknown" : tierOfAction(c.tierOfAction, c.parent.action).tier;
  let comparison: NoRaiseComparison | null = null;
  const done = (reason: BriefReason, target: string | null | "drop", why: NoteWhy | null = null): BriefDecision => {
    const apply: BriefApply = target === "drop" ? (written === null ? { kind: "keep" } : { kind: "drop" }) : target === null || target === written ? { kind: "keep" } : { kind: "set", model: target };
    const requested = apply.kind === "set" ? apply.model : apply.kind === "drop" ? "unknown" : written ?? "unknown";
    const note = written !== null && apply.kind !== "keep" && why !== null
      ? overrideNote({ name: b.name, index: b.index, applied: apply.kind === "set" ? apply.model : null, hint: written, why: apply.kind === "drop" ? "dropped" : why }) : null;
    return Object.freeze({
      index: b.index, name: b.name, cwd: b.cwd, timeoutSeconds: b.timeoutSeconds, digest: briefDigest(b.task), role, tier, tierSource, rung, steps: Object.freeze([...steps]),
      facets: Object.freeze(facets), features, author, pick: picked.spec, proposed, hint, pin, comparison, reason, apply, requested, note, writeSet,
      userNamedModelPresent: c.pins.scan.pins.size > 0, userNamedTier, parentTier, ...(effortFact === undefined ? {} : { effort: effortFact }),
    });
  };
  /**
   * A keep on an unnamed brief lets the child inherit the parent's model, which since the main-thread floor lift
   * (2026-10-13, §v7.3) may be below the sub-agent floor: with a readable registry and a known parent tier below
   * subagents.jevTierFloor, the floor's action (or its alternate) is written instead.
   */
  const keepUnnamed = (reason: BriefReason): BriefDecision => {
    if (written === null && registry !== null && parentTier !== "unknown" && tierRank(parentTier) < tierRank(sub.jevTierFloor)) {
      const r = rungOf(sub.jevTierFloor, writer);
      const ok = [P.tiers.subagent[r], P.tiers.subagent.alternates[r]].find((x): x is string => x !== undefined && !excluded(x) && validateRef(phiArg(x), registry, "router").ok);
      if (ok !== undefined) { steps.push("parent_below_floor"); return done(reason, phiArg(ok)); }
    }
    return done(reason, null);
  };

  // the override allow-list (§v7.8.3): pins and pin_unknown hold; invalid refs are rewritten in both modes
  if (registry === null) return done("registry_unavailable", null);
  if (pin.kind === "pinned_by_command") {
    if (validateRef(pin.ref, registry, "hint").ok) return done("pinned_by_command", pin.ref, "command_pin");
    steps.push("command_pin_invalid"); // an unusable pin falls through: the brief is routed and an invalid ref still rewritten
  }
  if (written !== null && !validateRef(written, registry, "hint").ok) return done("invalid_model_ref", routerRef ?? "drop", "invalid");
  // the Jev detector's sub-agent default (§v7.8.3 amendment 2026-10-13): an unnamed brief takes the user's one current
  // sub-agent model, in either authority (a user instruction outranks the router); the plan shows one note per call
  const ud = c.pins.userDefault ?? null;
  // a review brief is not taken: the reviewer floor (author tier, cross-model on an explicit critique) decides it (review nit)
  if (ud !== null && written === null && role !== "review" && (hint.source === "none" || hint.source === "pref_swarm_default")) {
    if (validateRef(ud.line, registry, "hint").ok) return done("pinned_by_user_default", ud.line);
    steps.push("user_default_invalid");
  }
  if (pin.kind === "pinned_by_user" || pin.kind === "pinned_by_selection") return done(pin.kind, validateRef(pin.ref, registry, "hint").ok ? pin.ref : null, "user_pin");
  if (pin.kind === "pin_unknown") return done("pin_unknown", null);
  // a user exclusion of the brief's own model outranks the respect_brief hold (precedence: user > operator > router)
  if (pin.kind === "excluded" && routerRef !== null) return done("user_excluded", routerRef, "user_excluded");
  if (sub.authority === "respect_brief") {
    if (hint.source === "brief_model" && !RESPECT_BRIEF_ROUTED_REFS.includes(written!)) return done("held_explicit_model", null);
    if (hint.source === "agent_model") return done("held_agent_model", null);
  }
  // A named agent's frontmatter model is its own choice: the floor write replaces it only under effective `router` authority.
  if (hint.source === "agent_model_unknown") return sub.authority === "router" ? keepUnnamed("hint_unknown") : done("hint_unknown", null);
  if (hint.source === "agent_model" && !validateRef(hint.ref!, registry, "hint").ok) return done("invalid_model_ref", routerRef, "invalid");
  // a preference hint Phi would not accept is ignored (it is not in the brief, so nothing aborts)
  const H = hint.ref !== null && hc !== null && (hint.source === "brief_model" || hint.source === "agent_model" || validateRef(hint.ref, registry, "hint").ok) ? hc : null;
  if (hint.ref !== null && H === null) steps.push("hint_unresolved");
  if (routerRef === null) return keepUnnamed(proposed === null ? "user_excluded_no_alternative" : "no_valid_action");
  if (H === null) return done("routed_unnamed", routerRef);
  // the hint as the brief should carry it: as written, or (unnamed) the preference ref written in; an agent model stays Phi's
  const keepHint = written !== null || hint.source === "agent_model" ? null : hint.ref;
  if (excludedLine(H.line)) return done("user_excluded", routerRef, "user_excluded");

  const nr = { prices: c.prices, tokenRatio: c.tokenRatio, collapse: P.effortCollapse, parentEffort: c.parent.action?.effort ?? null, tierOf: (a: CostRef) => tierOfAction(c.tierOfAction, a).tier };
  const R = costRef(routerRef)!;
  comparison = compareNoRaise(R, H.cost, nr);
  const sameServed = (x: CostRef, y: CostRef) => {
    const ex = effectiveEffort(x, nr);
    return baseLine(c.aliases, `${x.providerId}/${x.modelId}`) === baseLine(c.aliases, `${y.providerId}/${y.modelId}`) && ex !== null && ex === effectiveEffort(y, nr);
  };
  if (sameServed(R, H.cost)) return done("same_as_hint", keepHint);

  if (role === "review") {
    // reviews are never downgraded; the reviewer floor (author + 1, cross-model, effort floor) is the only raise
    const hEff = effectiveEffort(H.cost, nr);
    const meetsFloor = hint.tier !== null && hint.tier !== "unknown" && floorTier !== null && tierRank(hint.tier) >= tierRank(floorTier)
      && (collapsed(H.cost) || (hEff !== null && EFFORT_LEVELS.indexOf(hEff) >= EFFORT_LEVELS.indexOf(sub.effortFloor)))
      && !(floorTier === "strong" && avoidLine !== null && baseLine(c.aliases, H.line) === avoidLine);
    if (!meetsFloor) {
      const f = actionFor(floorTier!);
      const fRef = !excluded(f.spec) && validateRef(phiArg(f.spec), registry, "router").ok ? phiArg(f.spec) : routerRef;
      if (fRef === phiArg(f.spec) && f.effort !== undefined) effortFact = f.effort;
      return done("reviewer_floor", fRef, "reviewer_floor");
    }
    return done(comparison.notCostlier === true ? "review_not_downgraded" : comparison.notCostlier === false ? "hint_kept_cheaper" : "no_raise_unknown", keepHint);
  }
  if (comparison.notCostlier === null) return done("no_raise_unknown", keepHint);
  if (comparison.notCostlier === false) return done("hint_kept_cheaper", keepHint);
  const rTier = tierOfAction(c.tierOfAction, R).tier;
  const hTier = hint.tier ?? "unknown";
  if (!c.subagentTierValidated && (hTier === "unknown" || rTier === "unknown" || tierRank(rTier) < tierRank(hTier))) {
    // before V7-SUBAGENT-TIER-V1: only the effort, or the line within the hint's tier, may change
    if (hTier === "unknown") return done("tier_floor_pre_validation", keepHint);
    const candSpec = P.tiers.subagent[rungOf(hTier, writer)];
    const cand = phiArg(candSpec);
    const ok = !excluded(candSpec) && validateRef(cand, registry, "router").ok && compareNoRaise(cand, H.cost, nr).notCostlier === true && !sameServed(costRef(cand)!, H.cost);
    return done("tier_floor_pre_validation", ok ? cand : keepHint, "downgrade");
  }
  return done("hint_overridden", routerRef, "downgrade");
}

// ---------------------------------------------------------------- the tool_call plan

export type SubagentPlan =
  | { readonly kind: "run"; readonly mode: SubagentMode; readonly briefs: readonly BriefDecision[]; readonly notes: readonly string[]; readonly block: { readonly reason: string } | null; readonly timeouts: ReadonlyMap<number, number>; readonly taskAppends: ReadonlyMap<number, string> }
  | { readonly kind: "manage"; readonly action: string }
  | { readonly kind: "invalid"; readonly reason: string };

/** Decide every brief of one `subagent` call. Orchestration (tasks[], chain[], concurrency, background) is never changed. */
export function planSubagentToolCall(input: unknown, jevFor: (b: V7Brief) => BriefJevAnswers, c: SubagentPolicyContext): SubagentPlan {
  const call = parseV7SubagentCall(input);
  if (call.kind !== "run") return call;
  const briefs = call.briefs.map((b) => decideBrief(b, jevFor(b), c));
  return { kind: "run", mode: call.mode, briefs: Object.freeze(briefs), notes: planNotes(briefs), block: null, timeouts: new Map(), taskAppends: new Map() };
}

/** The parent-visible notes of a call: one for the briefs that took the user's sub-agent default, then each brief's own. */
export function planNotes(briefs: readonly BriefDecision[]): readonly string[] {
  const notes = briefs.flatMap((d) => (d.note === null ? [] : [d.note]));
  const byDefault = briefs.filter((d) => d.reason === "pinned_by_user_default" && d.apply.kind === "set");
  if (byDefault.length > 0) notes.unshift(userDefaultNote(byDefault.length, (byDefault[0]!.apply as { model: string }).model));
  return Object.freeze(notes);
}

/**
 * Write a plan into the mutable Phi tool_call input: only each brief's `model` (and, from a guard in block mode,
 * `timeoutSeconds` or the bump-once failure context appended to `task`). Shadow or a blocked call writes nothing. Returns the number of briefs whose model changed.
 */
export function applySubagentPlan(input: Record<string, unknown>, plan: SubagentPlan, opts: { readonly shadowOnly?: boolean } = {}): number {
  if (plan.kind !== "run" || opts.shadowOnly === true || plan.block !== null) return 0;
  const item = (i: number): Record<string, unknown> | null => {
    if (plan.mode === "single") return input;
    const arr = input[plan.mode === "parallel" ? "tasks" : "chain"];
    return Array.isArray(arr) && arr[i] !== null && typeof arr[i] === "object" ? (arr[i] as Record<string, unknown>) : null;
  };
  let n = 0;
  for (const d of plan.briefs) {
    const t = item(d.index);
    if (t === null) continue;
    if (d.apply.kind === "set") { t.model = d.apply.model; n++; }
    else if (d.apply.kind === "drop" && Object.hasOwn(t, "model")) { delete t.model; n++; }
    const to = plan.timeouts.get(d.index);
    if (to !== undefined) t.timeoutSeconds = to;
    const add = plan.taskAppends.get(d.index);
    if (add !== undefined && typeof t.task === "string") t.task = `${t.task}\n\n${add}`;
  }
  return n;
}
