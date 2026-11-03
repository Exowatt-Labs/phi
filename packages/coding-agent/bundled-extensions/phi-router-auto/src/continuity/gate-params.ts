/**
 * Continuity gate params.json: the frozen T19 switch-policy parameters plus
 * the gate's declared quality/economics/cost parameters, serialized with a
 * content digest. The digest is checked on load and echoed into every
 * boundary decision record (§19.1: dwell, hold and margins are declared
 * experiment parameters, not universal rules).
 *
 * Pure: parse/serialize only. File I/O lives in the Phi extension.
 */

import type { Digest } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import type { ContinuityEconomics, QualityEstimate } from "../optimization/continuity/gate.ts";
import type { Tau2NominalRate } from "../eval/tau2/rate-card.ts";
import { gateDwellForPolicyHold } from "./boundary-gate-policy.ts";
import { PATH_INVARIANT_CATEGORIES, validateGateCostParams, type GateCostParams } from "./gate-costs.ts";
import { parsePrefixWarm, type PrefixWarmParams } from "./gate-costs-prefix-warm.ts";
import { FRONTIER_START_THEN_CHEAP_V1, parseSwitchPolicyParams, sameAction, type SwitchPolicyParams } from "./switch-policy.ts";
import type { ExactAction } from "../contracts/core.ts";
import { SWITCH_DOWN_REQUIRE_PHASES, type SwitchDownRequirePhase } from "./remaining-intent.ts";
import { parseArgGroundingParams, type ArgGroundingParams } from "./arg-grounding-params.ts";
import { parseRandomMixParams, randomMixOffFrontierShare, type RandomMixParams } from "./random-mix.ts";
import { checkActionSelectable, type SelectabilityCode, type SelectabilityContext } from "../catalogue/selectable.ts";
import { parseDefaultTable, parseRouterV41Params } from "../router-v41/parse.ts";
import { JEV_PINNED_MODEL, type DefaultTable, type LoadedRouterV41Params } from "../router-v41/types.ts";

export const CONTINUITY_GATE_PARAMS_REVISION = "continuity-gate-params/v1" as const;

export interface ContinuityGateCostSection extends GateCostParams {
  /** Installed registry to price from; null = `loadCatalogueRates` default path. */
  readonly modelsJsonPath: string | null;
  /** Required by `loadCatalogueRates` for models that can reach the long tier. */
  readonly longTierMultipliers: Tau2NominalRate | null;
  /**
   * PREFIX-WARM (opt-in): declared warm-prefix switch pricing
   * (gate-costs-prefix-warm.ts). Absent from every earlier params file and
   * then absent from the digested shape, so those digests are unchanged.
   */
  readonly prefixWarm?: PrefixWarmParams;
}

export interface ContinuityGateSection {
  readonly economics: ContinuityEconomics;
  /** Declared quality of an adequate current action (heuristic, not calibrated). */
  readonly adequateQuality: QualityEstimate;
  /** Declared quality of the frozen cheap action on switch-down; null = unknown → gate abstains. */
  readonly switchDownProposedQuality: QualityEstimate | null;
  readonly qualityEvidence: "declared_uncalibrated";
  readonly consecutiveErrorTurnLimit: number;
  readonly cost: ContinuityGateCostSection;
}

export const WRITE_GATE_PARAMS_REVISION = "continuity-write-gate/v1" as const;
/** Frozen identifier of the τ² write-tool table in `./write-gate.ts`. */
export const WRITE_GATE_TOOL_TABLE_ID = "tau2-write-tools-v1" as const;
/**
 * Declared pre-commit rules. `same_order_return_exchange` (v1 default): block a
 * proposed batch with two or more writes on one order/reservation (task 27's
 * return + exchange on one delivered order). `multi_write_ge_2` (stricter,
 * off by default): block any batch with two or more writes.
 * `same_order_terminal_pair` (v2, R1c in
 * docs/research/2026-10-05-write-gate-v2-candidates.md): block when one order
 * carries two or more of {return, exchange, cancel}, or a cancel plus any other
 * write; address + items on one pending order does not fire.
 * `identity_item_swap` (COMBO-V2a, docs/research/2026-10-06-combo-v1-regressions.md
 * task 107): block an exchange/modify call whose `new_item_ids` repeats an id
 * from its own `item_ids`.
 * COMBO-V3 (src/continuity/write-verify.ts): `any_write` (measurement control:
 * any call from the explicit τ² DB-write list), `item_swap_write` (scope
 * control: any exchange/modify-items write), and the transcript rules
 * `write_after_human_request` and `variant_not_in_confirmation`
 * (docs/research/2026-10-06-combo-v2-failure-mining.md §3), which fire only
 * when the caller supplies a transcript context signal.
 * `unshown_variant_alternatives` (transcript rule, opt-in;
 * docs/research/2026-10-06-task60-mining.md): an item-swap write whose change
 * admits >= 2 other available variants, none mentioned after the lookup.
 */
export const WRITE_GATE_RULES = [
  "same_order_return_exchange", "multi_write_ge_2", "same_order_terminal_pair", "identity_item_swap",
  "any_write", "item_swap_write", "write_after_human_request", "variant_not_in_confirmation",
  "unshown_variant_alternatives",
] as const;
export type WriteGateRule = (typeof WRITE_GATE_RULES)[number];

/**
 * Optional pre-commit write gate (WRITE-GATE v1). Absent from every earlier
 * params file, and then excluded from the digest, so those digests are
 * byte-identical. Contract: block the whole proposed batch before any call
 * executes, then switch to `escalateTo` once at the quiescent point.
 */
export interface WriteGateParams {
  readonly revision: typeof WRITE_GATE_PARAMS_REVISION;
  readonly enabled: boolean;
  readonly rule: WriteGateRule;
  /**
   * Optional any-of rule set (must contain `rule`). Absent = `[rule]`, and then
   * excluded from the digest so every earlier params file is byte-identical.
   */
  readonly rules?: readonly WriteGateRule[];
  /** Must equal `policy.frontierAction`. */
  readonly escalateTo: ExactAction;
  /** Blocks allowed per cell (process); further batches pass ungated. */
  readonly maxBlocksPerCell: number;
  /** `suppress`: the continuity switch policy is not consulted, so only the write gate switches. */
  readonly continuityPolicy: "evaluate" | "suppress";
  readonly writeToolTable: typeof WRITE_GATE_TOOL_TABLE_ID;
  /**
   * Optional conjunct on `unshown_variant_alternatives` (requires that rule):
   * fire only when >= `minUserStatedMatches` eligible variants match every
   * user-stated option value and no tie-break word was used (A(K),
   * docs/research/2026-10-06-ambiguity-trigger.md). Absent = unconditioned
   * rule, and then excluded from the digest.
   */
  readonly unshownVariantAlternatives?: { readonly minUserStatedMatches: number };
}

/** HANDOFF-NOTE-V1 kinds; only the factual note exists (no coaching arm). */
export const HANDOFF_NOTE_PARAM_KINDS = ["factual-v1"] as const;
export type HandoffNoteParamKind = (typeof HANDOFF_NOTE_PARAM_KINDS)[number];

export interface HandoffNoteParams {
  readonly enabled: boolean;
  readonly kind: HandoffNoteParamKind;
}

/**
 * Optional gate-side switch-down application section (HANDOFF-NOTE-V1).
 * Absent from every earlier params file, and then excluded from the digest.
 * `handoffNote`: at a gate-applied switch-down inject one factual tail note.
 * `disabled: true` (note-only control): the gate still evaluates the boundary
 * but never applies the switch-down; requires an enabled `handoffNote`, which
 * is then injected at the boundary where the switch would have applied.
 * The proposal side stays in `policy.switchDown`.
 * `requirePhase` (§34.5 conditional switch-down, `./remaining-intent.ts`):
 * the gate rejects a switch-down until the declared phase predicate is
 * exactly `true` (unknown never releases). Absent = no veto, and then
 * excluded from the digest.
 */
export interface SwitchDownGateParams {
  readonly disabled?: true;
  readonly handoffNote?: HandoffNoteParams;
  readonly requirePhase?: SwitchDownRequirePhase;
}

export interface ContinuityGateParams {
  readonly revision: typeof CONTINUITY_GATE_PARAMS_REVISION;
  readonly policy: SwitchPolicyParams;
  readonly gate: ContinuityGateSection;
  readonly writeGate?: WriteGateParams;
  readonly switchDown?: SwitchDownGateParams;
  readonly variantSteer?: VariantSteerParams;
  readonly ledgerSteer?: LedgerSteerParams;
  /**
   * Optional ARG-GROUNDING-V1 section (`./arg-grounding.ts`, T79a); absent from
   * every earlier params file and then excluded from the digest. Requires an
   * enabled `writeGate` (hold path and escalation target).
   */
  readonly argGrounding?: ArgGroundingParams;
  /**
   * Optional RANDOM-MIX-V1 control (`./random-mix.ts`); absent from every
   * earlier params file and then excluded from the digest. Enabled: the switch
   * policy is never consulted; every call after the first follows a seeded
   * coin between `policy.cheapAction` and `policy.frontierAction`. Exclusive
   * with writeGate, switchDown, variantSteer, ledgerSteer and argGrounding.
   */
  readonly randomMix?: RandomMixParams;
  /**
   * Optional ROUTER-V41 section (src/router-v41/, design docs/research/2026-10-07-router-design-v4.md v4.1);
   * absent from every earlier params file and then excluded from the digest. Holds the v4.1 router params
   * and the declared start table in their JSON forms (each with its own digest, re-checked on load).
   * Exclusive with writeGate, switchDown, variantSteer, ledgerSteer, argGrounding and randomMix.
   */
  readonly routerV41?: RouterV41SectionJson;
}

export const ROUTER_V41_SECTION_REVISION = "continuity-router-v41/v1" as const;

/** JSON form kept verbatim (validated) so the params file round-trips and digests byte-stably. */
export interface RouterV41SectionJson {
  readonly revision: typeof ROUTER_V41_SECTION_REVISION;
  /** `serializeRouterV41Params` form, digest included. */
  readonly params: Readonly<Record<string, unknown>>;
  /** DefaultTable JSON (declared starts; e0PrimePassed false), digest included. */
  readonly starts: Readonly<Record<string, unknown>>;
}

export interface RouterV41Section {
  readonly params: LoadedRouterV41Params;
  readonly starts: DefaultTable;
}

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

function parseRouterV41Section(value: unknown): { readonly json: RouterV41SectionJson; readonly section: RouterV41Section } {
  const s = obj(value, "params.routerV41");
  for (const k of Object.keys(s)) {
    if (k !== "revision" && k !== "params" && k !== "starts") throw new TypeError(`params.routerV41.${k} is not a known field`);
  }
  if (s.revision !== ROUTER_V41_SECTION_REVISION) throw new TypeError(`params.routerV41.revision must be ${ROUTER_V41_SECTION_REVISION}`);
  const p = obj(s.params, "params.routerV41.params");
  const st = obj(s.starts, "params.routerV41.starts");
  let loaded: LoadedRouterV41Params;
  let starts: DefaultTable;
  try {
    loaded = parseRouterV41Params(p);
    starts = parseDefaultTable(st);
  } catch (error) {
    throw new TypeError(`params.routerV41: ${(error as Error).message}`);
  }
  if (loaded.params.jev.pinnedModel !== JEV_PINNED_MODEL) throw new TypeError(`params.routerV41.params.jev.pinnedModel must be ${JEV_PINNED_MODEL}`);
  // E0″ adopted no table (36f13b9); loading a measured table file is not wired, so the switch must stay off.
  if (loaded.params.switches.table || loaded.params.table !== null) throw new TypeError("params.routerV41.params.switches.table must be false and table null (no measured table is adopted or wired)");
  if (starts.e0PrimePassed) throw new TypeError("params.routerV41.starts.e0PrimePassed must be false (declared starts; a measured table goes through params.table)");
  const json = deepFreeze(JSON.parse(JSON.stringify({ revision: ROUTER_V41_SECTION_REVISION, params: p, starts: st }))) as RouterV41SectionJson;
  return { json, section: Object.freeze({ params: loaded, starts }) };
}

/** Typed router v4.1 section (re-parsed from its validated JSON form); undefined when absent. */
export function routerV41Section(params: ContinuityGateParams): RouterV41Section | undefined {
  return params.routerV41 === undefined ? undefined : parseRouterV41Section(params.routerV41).section;
}

export interface LoadedContinuityGateParams {
  readonly params: ContinuityGateParams;
  readonly digest: Digest;
  /** Derived from `policy.holdToolTurns`; the gate has no independent dwell parameter. */
  readonly minimumDwellCalls: number;
}

/**
 * Defaults: arm A with no declared switch-down quality, so out of the box the
 * gate escalates on policy triggers but abstains on every switch-down. An
 * experiment must declare `switchDownProposedQuality` explicitly.
 */
export const DEFAULT_CONTINUITY_GATE_PARAMS: ContinuityGateParams = Object.freeze({
  revision: CONTINUITY_GATE_PARAMS_REVISION,
  policy: FRONTIER_START_THEN_CHEAP_V1,
  gate: Object.freeze({
    economics: Object.freeze({
      criterion: "usd" as const,
      minimumUsdBenefit: 0.01,
      minimumMsBenefit: 0,
      reversalUsdMargin: 0.05,
      reversalMsMargin: 0,
    }),
    adequateQuality: Object.freeze({ mean: 0.8, uncertainty: 0.01 }),
    switchDownProposedQuality: null,
    qualityEvidence: "declared_uncalibrated" as const,
    consecutiveErrorTurnLimit: 2,
    cost: Object.freeze({
      horizonCalls: 4,
      newInputTokensPerCall: 500,
      outputTokensPerCall: 400,
      explicitWriteOnSeed: false,
      pathInvariantCategories: PATH_INVARIANT_CATEGORIES,
      modelsJsonPath: null,
      longTierMultipliers: null,
    }),
  }),
});

/** The effective any-of rule set: `rules` when declared, else the single `rule`. */
export function writeGateRules(params: Pick<WriteGateParams, "rule" | "rules">): readonly WriteGateRule[] {
  return params.rules ?? Object.freeze([params.rule]);
}

export function continuityGateParamsDigest(params: ContinuityGateParams): Digest {
  // Without writeGate/switchDown blocks the digested shape is exactly the pre-write-gate one.
  return digestOf({
    revision: params.revision, policy: params.policy, gate: params.gate,
    ...(params.writeGate === undefined ? {} : { writeGate: params.writeGate }),
    ...(params.switchDown === undefined ? {} : { switchDown: params.switchDown }),
    ...(params.variantSteer === undefined ? {} : { variantSteer: params.variantSteer }),
    ...(params.ledgerSteer === undefined ? {} : { ledgerSteer: params.ledgerSteer }),
    ...(params.argGrounding === undefined ? {} : { argGrounding: params.argGrounding }),
    ...(params.randomMix === undefined ? {} : { randomMix: params.randomMix }),
    ...(params.routerV41 === undefined ? {} : { routerV41: params.routerV41 }),
  });
}

function parseSwitchDownGate(value: unknown, policy: SwitchPolicyParams): SwitchDownGateParams {
  const s = obj(value, "params.switchDown");
  for (const k of Object.keys(s)) {
    if (k !== "disabled" && k !== "handoffNote" && k !== "requirePhase") throw new TypeError(`params.switchDown.${k} is not a known field`);
  }
  if (s.disabled !== undefined && s.disabled !== true) throw new TypeError("params.switchDown.disabled must be true when present");
  let handoffNote: HandoffNoteParams | undefined;
  if (s.handoffNote !== undefined) {
    const h = obj(s.handoffNote, "params.switchDown.handoffNote");
    if (typeof h.enabled !== "boolean") throw new TypeError("params.switchDown.handoffNote.enabled must be a boolean");
    if (!HANDOFF_NOTE_PARAM_KINDS.includes(h.kind as HandoffNoteParamKind)) {
      throw new TypeError(`params.switchDown.handoffNote.kind must be one of ${HANDOFF_NOTE_PARAM_KINDS.join("|")}`);
    }
    handoffNote = Object.freeze({ enabled: h.enabled, kind: h.kind as HandoffNoteParamKind });
  }
  if (s.disabled === true && handoffNote?.enabled !== true) {
    throw new TypeError("params.switchDown.disabled requires an enabled params.switchDown.handoffNote (note-only control)");
  }
  if (policy.switchDown === null) throw new TypeError("params.switchDown requires policy.switchDown");
  if (s.requirePhase !== undefined && !SWITCH_DOWN_REQUIRE_PHASES.includes(s.requirePhase as SwitchDownRequirePhase)) {
    throw new TypeError(`params.switchDown.requirePhase must be one of ${SWITCH_DOWN_REQUIRE_PHASES.join("|")}`);
  }
  if (handoffNote === undefined && s.disabled === undefined && s.requirePhase === undefined) {
    throw new TypeError("params.switchDown must declare handoffNote, disabled or requirePhase");
  }
  return Object.freeze({
    ...(s.disabled === true ? { disabled: true as const } : {}),
    ...(handoffNote === undefined ? {} : { handoffNote }),
    ...(s.requirePhase === undefined ? {} : { requirePhase: s.requirePhase as SwitchDownRequirePhase }),
  });
}

function parseWriteGate(value: unknown, policy: SwitchPolicyParams): WriteGateParams {
  const w = obj(value, "params.writeGate");
  if (w.revision !== WRITE_GATE_PARAMS_REVISION) throw new TypeError(`params.writeGate.revision must be ${WRITE_GATE_PARAMS_REVISION}`);
  if (typeof w.enabled !== "boolean") throw new TypeError("params.writeGate.enabled must be a boolean");
  if (!WRITE_GATE_RULES.includes(w.rule as WriteGateRule)) throw new TypeError(`params.writeGate.rule must be one of ${WRITE_GATE_RULES.join("|")}`);
  let rules: readonly WriteGateRule[] | undefined;
  if (w.rules !== undefined) {
    if (!Array.isArray(w.rules) || w.rules.length === 0) throw new TypeError("params.writeGate.rules must be a non-empty array when present");
    for (const rule of w.rules) {
      if (!WRITE_GATE_RULES.includes(rule as WriteGateRule)) throw new TypeError(`params.writeGate.rules entries must be one of ${WRITE_GATE_RULES.join("|")}`);
    }
    if (new Set(w.rules).size !== w.rules.length) throw new TypeError("params.writeGate.rules must not repeat a rule");
    if (!w.rules.includes(w.rule)) throw new TypeError("params.writeGate.rules must include params.writeGate.rule");
    rules = Object.freeze([...w.rules] as WriteGateRule[]);
  }
  const e = obj(w.escalateTo, "params.writeGate.escalateTo");
  for (const field of ["providerId", "modelId", "effort"]) {
    if (typeof e[field] !== "string" || e[field] === "") throw new TypeError(`params.writeGate.escalateTo.${field} must be a non-empty string`);
  }
  const escalateTo = Object.freeze({ providerId: e.providerId, modelId: e.modelId, effort: e.effort }) as ExactAction;
  if (!sameAction(escalateTo, policy.frontierAction)) throw new TypeError("params.writeGate.escalateTo must equal policy.frontierAction");
  const max = num(w.maxBlocksPerCell, "params.writeGate.maxBlocksPerCell");
  if (!Number.isInteger(max) || max < 1) throw new TypeError("params.writeGate.maxBlocksPerCell must be an integer >= 1");
  if (w.continuityPolicy !== "evaluate" && w.continuityPolicy !== "suppress") throw new TypeError("params.writeGate.continuityPolicy must be evaluate|suppress");
  if (w.writeToolTable !== WRITE_GATE_TOOL_TABLE_ID) throw new TypeError(`params.writeGate.writeToolTable must be ${WRITE_GATE_TOOL_TABLE_ID}`);
  let unshownVariantAlternatives: { readonly minUserStatedMatches: number } | undefined;
  if (w.unshownVariantAlternatives !== undefined) {
    const u = obj(w.unshownVariantAlternatives, "params.writeGate.unshownVariantAlternatives");
    for (const k of Object.keys(u)) {
      if (k !== "minUserStatedMatches") throw new TypeError(`params.writeGate.unshownVariantAlternatives.${k} is not a known field`);
    }
    if (typeof u.minUserStatedMatches !== "number" || !Number.isInteger(u.minUserStatedMatches) || u.minUserStatedMatches < 1) {
      throw new TypeError("params.writeGate.unshownVariantAlternatives.minUserStatedMatches must be an integer >= 1");
    }
    if (!(rules ?? [w.rule]).includes("unshown_variant_alternatives")) {
      throw new TypeError("params.writeGate.unshownVariantAlternatives requires writeGate rule unshown_variant_alternatives");
    }
    unshownVariantAlternatives = Object.freeze({ minUserStatedMatches: u.minUserStatedMatches });
  }
  return Object.freeze({
    revision: WRITE_GATE_PARAMS_REVISION,
    enabled: w.enabled,
    rule: w.rule as WriteGateRule,
    ...(rules === undefined ? {} : { rules }),
    escalateTo,
    maxBlocksPerCell: max,
    continuityPolicy: w.continuityPolicy,
    writeToolTable: WRITE_GATE_TOOL_TABLE_ID,
    ...(unshownVariantAlternatives === undefined ? {} : { unshownVariantAlternatives }),
  });
}

/** Stable JSON with the digest embedded; `parseContinuityGateParams` round-trips it. */
export function serializeContinuityGateParams(params: ContinuityGateParams): string {
  return `${JSON.stringify({ ...params, digest: continuityGateParamsDigest(params) }, null, 2)}\n`;
}

function obj(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${path} must be an object`);
  return value as Record<string, unknown>;
}

function num(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`${path} must be a finite number`);
  return value;
}

function quality(value: unknown, path: string): QualityEstimate {
  const o = obj(value, path);
  const mean = num(o.mean, `${path}.mean`);
  const uncertainty = num(o.uncertainty, `${path}.uncertainty`);
  if (uncertainty < 0) throw new TypeError(`${path}.uncertainty must be >= 0`);
  return Object.freeze({ mean, uncertainty });
}

function rate(value: unknown, path: string): Tau2NominalRate {
  const o = obj(value, path);
  return Object.freeze({
    input: num(o.input, `${path}.input`), output: num(o.output, `${path}.output`),
    cacheRead: num(o.cacheRead, `${path}.cacheRead`), cacheWrite: num(o.cacheWrite, `${path}.cacheWrite`),
  });
}

/**
 * Parse a params.json value loaded from disk. `digest` is REQUIRED and must
 * equal the recomputed digest, so a file with the digest stripped is rejected
 * rather than silently re-pinned. Missing fields are errors, never defaulted.
 */
export function parseContinuityGateParams(raw: unknown): LoadedContinuityGateParams {
  const o = obj(raw, "params");
  if (typeof o.digest !== "string" || o.digest === "") throw new TypeError("params.digest is required for a params file (digest absent: unpinned file rejected)");
  return buildContinuityGateParams(o);
}

/** In-memory construction: validates like the parser but computes the digest when absent. */
export function buildContinuityGateParams(raw: unknown): LoadedContinuityGateParams {
  const o = obj(raw, "params");
  if (o.revision !== CONTINUITY_GATE_PARAMS_REVISION) throw new TypeError(`params.revision must be ${CONTINUITY_GATE_PARAMS_REVISION}`);
  const policy = parseSwitchPolicyParams(o.policy);
  const g = obj(o.gate, "params.gate");
  const e = obj(g.economics, "params.gate.economics");
  if (e.criterion !== "usd" && e.criterion !== "ms" && e.criterion !== "both") throw new TypeError("params.gate.economics.criterion must be usd|ms|both");
  const economics: ContinuityEconomics = Object.freeze({
    criterion: e.criterion,
    minimumUsdBenefit: num(e.minimumUsdBenefit, "params.gate.economics.minimumUsdBenefit"),
    minimumMsBenefit: num(e.minimumMsBenefit, "params.gate.economics.minimumMsBenefit"),
    reversalUsdMargin: num(e.reversalUsdMargin, "params.gate.economics.reversalUsdMargin"),
    reversalMsMargin: num(e.reversalMsMargin, "params.gate.economics.reversalMsMargin"),
  });
  for (const [k, v] of Object.entries(economics)) {
    if (typeof v === "number" && v < 0) throw new TypeError(`params.gate.economics.${k} must be >= 0`);
  }
  if (g.qualityEvidence !== "declared_uncalibrated") throw new TypeError("params.gate.qualityEvidence must be 'declared_uncalibrated'");
  const limit = num(g.consecutiveErrorTurnLimit, "params.gate.consecutiveErrorTurnLimit");
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError("params.gate.consecutiveErrorTurnLimit must be an integer >= 1");
  const c = obj(g.cost, "params.gate.cost");
  if (c.modelsJsonPath !== null && typeof c.modelsJsonPath !== "string") throw new TypeError("params.gate.cost.modelsJsonPath must be a string or null");
  const cost: ContinuityGateCostSection = Object.freeze({
    horizonCalls: c.horizonCalls as number,
    newInputTokensPerCall: c.newInputTokensPerCall as number,
    outputTokensPerCall: c.outputTokensPerCall as number,
    explicitWriteOnSeed: c.explicitWriteOnSeed as boolean,
    pathInvariantCategories: Object.freeze([...(Array.isArray(c.pathInvariantCategories) ? c.pathInvariantCategories : [null])]) as GateCostParams["pathInvariantCategories"],
    modelsJsonPath: c.modelsJsonPath as string | null,
    longTierMultipliers: c.longTierMultipliers === null ? null : rate(c.longTierMultipliers, "params.gate.cost.longTierMultipliers"),
    ...(c.prefixWarm === undefined ? {} : { prefixWarm: parsePrefixWarm(c.prefixWarm) as PrefixWarmParams }),
  });
  const costProblems = validateGateCostParams(cost);
  if (costProblems.length > 0) throw new TypeError(`invalid params.gate.cost: ${costProblems.join("; ")}`);
  const writeGate = o.writeGate === undefined ? undefined : parseWriteGate(o.writeGate, policy);
  const switchDown = o.switchDown === undefined ? undefined : parseSwitchDownGate(o.switchDown, policy);
  const variantSteer = o.variantSteer === undefined ? undefined : parseVariantSteer(o.variantSteer);
  const ledgerSteer = o.ledgerSteer === undefined ? undefined : parseLedgerSteer(o.ledgerSteer);
  let argGrounding: ArgGroundingParams | undefined;
  if (o.argGrounding !== undefined) {
    const { digest: _sectionDigest, ...section } = parseArgGroundingParams(o.argGrounding);
    if (writeGate === undefined || !writeGate.enabled) throw new TypeError("params.argGrounding requires an enabled params.writeGate (hold path and escalation target)");
    argGrounding = Object.freeze(section);
  }
  const randomMix = o.randomMix === undefined ? undefined : parseRandomMixParams(o.randomMix);
  if (randomMix !== undefined) {
    const others = { writeGate, switchDown, variantSteer, ledgerSteer, argGrounding };
    for (const [name, section] of Object.entries(others)) {
      if (section !== undefined) throw new TypeError(`params.randomMix is a pure allocation control and excludes params.${name}`);
    }
    randomMix.mix?.forEach((entry, i) => {
      if (!policy.legalActions.some((a) => sameAction(a, entry.action))) throw new TypeError(`params.randomMix.mix[${i}].action is not in policy.legalActions`);
    });
    if (randomMix.mix !== undefined && Math.abs(randomMixOffFrontierShare(randomMix.mix, policy.frontierAction) - randomMix.pCheap) > 1e-9) {
      throw new TypeError("params.randomMix.pCheap must equal the total mix weight off policy.frontierAction");
    }
  }
  const routerV41 = o.routerV41 === undefined ? undefined : parseRouterV41Section(o.routerV41).json;
  if (routerV41 !== undefined) {
    const others = { writeGate, switchDown, variantSteer, ledgerSteer, argGrounding, randomMix };
    for (const [name, section] of Object.entries(others)) {
      if (section !== undefined) throw new TypeError(`params.routerV41 is the arm's only control and excludes params.${name}`);
    }
  }
  const params: ContinuityGateParams = Object.freeze({
    revision: CONTINUITY_GATE_PARAMS_REVISION,
    policy,
    ...(writeGate === undefined ? {} : { writeGate }),
    ...(switchDown === undefined ? {} : { switchDown }),
    ...(variantSteer === undefined ? {} : { variantSteer }),
    ...(ledgerSteer === undefined ? {} : { ledgerSteer }),
    ...(argGrounding === undefined ? {} : { argGrounding }),
    ...(randomMix === undefined ? {} : { randomMix }),
    ...(routerV41 === undefined ? {} : { routerV41 }),
    gate: Object.freeze({
      economics,
      adequateQuality: quality(g.adequateQuality, "params.gate.adequateQuality"),
      switchDownProposedQuality: g.switchDownProposedQuality === null ? null : quality(g.switchDownProposedQuality, "params.gate.switchDownProposedQuality"),
      qualityEvidence: "declared_uncalibrated" as const,
      consecutiveErrorTurnLimit: limit,
      cost,
    }),
  });
  const digest = continuityGateParamsDigest(params);
  if (o.digest !== undefined && o.digest !== digest) {
    throw new TypeError(`params digest mismatch: file declares ${String(o.digest)}, content digests to ${digest}`);
  }
  return Object.freeze({ params, digest, minimumDwellCalls: gateDwellForPolicyHold(policy.holdToolTurns) });
}

/* ---------------- VARIANT-STEER-V1 (appended) ---------------- */

export const VARIANT_STEER_PARAM_KINDS = ["enumerate-v1"] as const;
export type VariantSteerParamKind = (typeof VARIANT_STEER_PARAM_KINDS)[number];
export const VARIANT_STEER_MODES = ["cheap_phase", "steer_only"] as const;
export type VariantSteerMode = (typeof VARIANT_STEER_MODES)[number];

/**
 * Optional VARIANT-STEER-V1 section; absent from every earlier params file and
 * then excluded from the digest. `cheap_phase`: the steer fires only while the
 * policy's cheap action is in force. `steer_only` (fairness control, like the
 * HANDOFF-NOTE note_only arm): the gate never applies a switch-down and the
 * steer fires whatever action is in force.
 */
export interface VariantSteerParams {
  readonly enabled: boolean;
  readonly kind: VariantSteerParamKind;
  readonly mode: VariantSteerMode;
}

function parseVariantSteer(value: unknown): VariantSteerParams {
  const v = obj(value, "params.variantSteer");
  for (const k of Object.keys(v)) {
    if (k !== "enabled" && k !== "kind" && k !== "mode") throw new TypeError(`params.variantSteer.${k} is not a known field`);
  }
  if (typeof v.enabled !== "boolean") throw new TypeError("params.variantSteer.enabled must be a boolean");
  if (!VARIANT_STEER_PARAM_KINDS.includes(v.kind as VariantSteerParamKind)) {
    throw new TypeError(`params.variantSteer.kind must be one of ${VARIANT_STEER_PARAM_KINDS.join("|")}`);
  }
  if (!VARIANT_STEER_MODES.includes(v.mode as VariantSteerMode)) {
    throw new TypeError(`params.variantSteer.mode must be one of ${VARIANT_STEER_MODES.join("|")}`);
  }
  if (v.mode === "steer_only" && v.enabled !== true) throw new TypeError("params.variantSteer.mode steer_only requires enabled true");
  return Object.freeze({ enabled: v.enabled, kind: v.kind as VariantSteerParamKind, mode: v.mode as VariantSteerMode });
}

/* ---------------- LEDGER-STEER-V1 (appended) ---------------- */

export const LEDGER_STEER_PARAM_KINDS = ["ledger-v1", "ledger-v2"] as const;
export type LedgerSteerParamKind = (typeof LEDGER_STEER_PARAM_KINDS)[number];

/**
 * Optional LEDGER-STEER-V1 section (`./ledger-steer.ts`); absent from every
 * earlier params file and then excluded from the digest. Enabled: at a
 * gate-applied switch-down inject one factual ledger steer, then (cheap phase
 * only) at most one delta steer per tool turn with new or changed records.
 */
export interface LedgerSteerParams {
  readonly enabled: boolean;
  readonly kind: LedgerSteerParamKind;
}

function parseLedgerSteer(value: unknown): LedgerSteerParams {
  const v = obj(value, "params.ledgerSteer");
  for (const k of Object.keys(v)) {
    if (k !== "enabled" && k !== "kind") throw new TypeError(`params.ledgerSteer.${k} is not a known field`);
  }
  if (typeof v.enabled !== "boolean") throw new TypeError("params.ledgerSteer.enabled must be a boolean");
  if (!LEDGER_STEER_PARAM_KINDS.includes(v.kind as LedgerSteerParamKind)) {
    throw new TypeError(`params.ledgerSteer.kind must be one of ${LEDGER_STEER_PARAM_KINDS.join("|")}`);
  }
  return Object.freeze({ enabled: v.enabled, kind: v.kind as LedgerSteerParamKind });
}

/** Every exact action a continuity params file can switch into, with its params path. */
export function continuityParamsActions(params: ContinuityGateParams): readonly { readonly role: string; readonly action: ExactAction }[] {
  return [
    { role: "policy.frontierAction", action: params.policy.frontierAction },
    { role: "policy.cheapAction", action: params.policy.cheapAction },
    ...(params.writeGate === undefined ? [] : [{ role: "writeGate.escalateTo", action: params.writeGate.escalateTo }]),
    ...(params.randomMix?.mix ?? []).map((e, i) => ({ role: `randomMix.mix[${i}].action`, action: e.action })),
    ...routerV41Actions(params),
  ];
}

function routerV41Actions(params: ContinuityGateParams): { readonly role: string; readonly action: ExactAction }[] {
  const s = routerV41Section(params);
  if (s === undefined) return [];
  const esc = s.params.params.escalation;
  return [
    { role: "routerV41.starts.globalDefault", action: s.starts.globalDefault.action },
    ...s.starts.entries.map((e) => ({ role: `routerV41.starts[${e.type}]`, action: e.action })),
    ...(esc.defaultTarget.kind === "escalate" ? [{ role: "routerV41.escalation.defaultTarget", action: esc.defaultTarget.action }] : []),
    ...Object.entries(esc.byClass).flatMap(([k, t]) => t.kind === "escalate" ? [{ role: `routerV41.escalation.byClass.${k}`, action: t.action }] : []),
    ...(s.params.params.swe?.tiers ?? []).map((action, i) => ({ role: `routerV41.swe.tiers[${i}]`, action })),
    // Additive (wide action space): every pool entry and start-tier demand-map action is a switch endpoint.
    ...(s.params.params.swe?.startTier.demandMap ?? []).map((b, i) => ({ role: `routerV41.swe.startTier.demandMap[${i}]`, action: b.action })),
    ...(s.params.params.pool ?? []).map((e, i) => ({ role: `routerV41.pool[${i}]`, action: e.action })),
  ];
}

/**
 * Check every switch endpoint against the live catalogue and observed provider refusals (SPEC §10/§11).
 * Empty = all selectable. `policy.legalActions` is the frozen digest-stable table and is not re-checked here.
 */
export function checkContinuityParamsSelectable(
  params: ContinuityGateParams,
  ctx: SelectabilityContext,
): readonly { readonly role: string; readonly code: SelectabilityCode; readonly message: string }[] {
  return continuityParamsActions(params).flatMap(({ role, action }) => {
    const v = checkActionSelectable(action, ctx);
    return v.ok ? [] : [{ role, code: v.code, message: `${role} ${v.message}` }];
  });
}
