/**
 * OWNER: default-table+params+arms builder. Start action (design v4.1 step 1): follow-up keeps the current action;
 * a new request takes its type's table action only when switches.table && table.e0PrimePassed. Otherwise it takes the
 * declared start for its type (`starts`, a DefaultTable with e0PrimePassed=false: E0″ adopted no table, so the τ² starts
 * retail = opus tier, airline/telecom/lc30 = fable@high are declared starts, not a measured table) or the starts'
 * global default. Type source: the given label (benchmarks) beside Jev recognition; recognition loss is logged.
 *
 * A declared per-type start is reported as `via: "declared_start"` with the table reason (`table_switch_off`, ...) and
 * `typeUsed` naming the type. The starts table digest is pinned in the continuity params `routerV41` section.
 */

import { known, unknown, type Evidence, type ExactAction } from "../contracts/core.ts";
import type { JevAnswer, JevQuestionSet } from "../layers/jev/client.ts";
import { formatActionSpec } from "../catalogue/selectable.ts";
import { digestOf } from "../contracts/digest.ts";
import type { Digest } from "../contracts/core.ts";
import { AIRLINE_DOMAIN_ADAPTER } from "../continuity/domain-adapters/airline.ts";
import { BANKING_DOMAIN_ADAPTER } from "../continuity/domain-adapters/banking.ts";
import { RETAIL_DOMAIN_ADAPTER } from "../continuity/domain-adapters/retail.ts";
import { TELECOM_DOMAIN_ADAPTER } from "../continuity/domain-adapters/telecom.ts";
import type { DomainAdapter } from "../continuity/step-phase.ts";
import { codingErrorSignalSemantics } from "./error-signals.ts";
import { CODING_TOOL_SEMANTICS_PIN_ID, PIN_DOMAINS, TAU2_TOOL_SEMANTICS_PIN_ID, TAU2_TOOL_SEMANTICS_PIN_V2_ID } from "./type-labels.ts";
import { toolSemanticsFromAdapter } from "./gate.ts";
import { defaultTableDigest } from "./parse.ts";
import type { DefaultTable, RouterV41Params, StartResolution, TypeRecognition } from "./types.ts";

export interface StartInput {
  /** True for a follow-up inside a request (tool loop / continuation); keep current. */
  readonly isFollowUp: boolean;
  readonly currentAction: ExactAction | null;
  readonly recognition: TypeRecognition;
}

const RECOGNITION_OTHER = "other";

type TypeChoice =
  | { readonly type: string; readonly source: "given_label" | "recognition" }
  | { readonly type: null; readonly reason: "type_unknown" | "recognition_below_threshold" };

/**
 * v5 (recognition.via present): the via source decides (environment / jev → recognition, label → given label,
 * global_default → no type). Pre-v5 rows (no via): given label wins; recognition alone only without a label.
 */
function chooseType(recognition: TypeRecognition, params: RouterV41Params): TypeChoice {
  if (recognition.via !== undefined) {
    if (recognition.via === "label") {
      return recognition.givenLabel.state === "known" ? { type: recognition.givenLabel.value, source: "given_label" } : { type: null, reason: "type_unknown" };
    }
    if (recognition.via === "global_default") {
      return { type: null, reason: recognition.recognized.state === "known" ? "recognition_below_threshold" : "type_unknown" };
    }
    return recognition.recognized.state === "known" ? { type: recognition.recognized.value.type, source: "recognition" } : { type: null, reason: "type_unknown" };
  }
  if (recognition.givenLabel.state === "known") return { type: recognition.givenLabel.value, source: "given_label" };
  if (recognition.recognized.state !== "known") return { type: null, reason: "type_unknown" };
  const { type, probabilities } = recognition.recognized.value;
  const top = probabilities[type];
  if (type === RECOGNITION_OTHER || top === undefined || top < params.recognition.minTopProbability) {
    return { type: null, reason: "recognition_below_threshold" };
  }
  return { type, source: "recognition" };
}

/**
 * Pure. Follow-up with a known current action → keep_current. Otherwise resolve the type, then:
 * table on and E0′ passed → the table row (via table); else the declared start for the type, else the starts' global default.
 */
export function resolveStartAction(input: StartInput, table: DefaultTable | null, params: RouterV41Params, starts: DefaultTable): StartResolution {
  if (input.isFollowUp && input.currentAction !== null) return Object.freeze({ kind: "keep_current", action: input.currentAction });
  const choice = chooseType(input.recognition, params);
  const typeSource = choice.type === null ? "none" : choice.source;
  let tableReason: Extract<StartResolution, { kind: "new_request" }>["reason"];
  if (!params.switches.table || table === null) tableReason = "table_switch_off";
  else if (!table.e0PrimePassed) tableReason = "e0prime_not_passed";
  else if (choice.type === null) tableReason = choice.reason;
  else {
    const row = table.entries.find((e) => e.type === choice.type);
    if (row !== undefined) return Object.freeze({ kind: "new_request", action: row.action, via: "table", reason: null, typeUsed: choice.type, typeSource });
    tableReason = "type_not_in_table";
  }
  if (choice.type !== null) {
    const start = starts.entries.find((e) => e.type === choice.type);
    if (start !== undefined) return Object.freeze({ kind: "new_request", action: start.action, via: "declared_start", reason: tableReason, typeUsed: choice.type, typeSource });
  }
  return Object.freeze({ kind: "new_request", action: starts.globalDefault.action, via: "global_default", reason: tableReason, typeUsed: null, typeSource });
}

/** Combine the given label and Jev recognition (unknown stays unknown; agrees only when both known). */
export function recognitionVsLabel(
  givenLabel: Evidence<string>,
  recognized: TypeRecognition["recognized"],
): TypeRecognition {
  const agrees: Evidence<boolean> = givenLabel.state === "known" && recognized.state === "known"
    ? known(recognized.value.type === givenLabel.value, "router-v41:recognitionVsLabel")
    : unknown(givenLabel.state !== "known" ? "given label unknown" : "recognition unknown");
  return Object.freeze({ givenLabel, recognized, agrees });
}

/** Literal option text per workload type (what / not_for / examples). A type without one cannot be asked (fail closed). */
export const RECOGNITION_TYPE_TEXT: Readonly<Record<string, { readonly what: string; readonly not_for: string; readonly examples: string }>> = Object.freeze({
  "tau2-retail": {
    what: "an online-store customer asking about their orders: cancel, return, exchange or modify items, change address or payment, track an order",
    not_for: "flights, phone or mobile-data service, general knowledge questions",
    examples: "I want to return the shoes from my last order; can I exchange this lamp for a different color",
  },
  "tau2-airline": {
    what: "an airline customer asking about flight reservations: book, change, cancel, baggage, seats, compensation",
    not_for: "store orders, phone or mobile-data service, general knowledge questions",
    examples: "I need to cancel my flight to Denver; can I add a checked bag to reservation ABC123",
  },
  "tau2-lc30": {
    what: "an airline customer with a long, multi-step reservation problem that needs several changes in one conversation",
    not_for: "store orders, phone service, a single simple flight question",
    examples: "change both legs of my trip, downgrade the cabin and use my travel certificate for the difference",
  },
  "tau2-telecom": {
    what: "a mobile-phone customer with a service or device problem: no data, roaming, MMS, SIM, bill or plan",
    not_for: "store orders, flights, general knowledge questions",
    examples: "my phone has no mobile data abroad; I cannot send picture messages",
  },
  "tau3-banking_knowledge": {
    what: "a bank customer asking about their accounts or credit cards: transactions, card applications, referrals, disputes, account details, answered from the bank's knowledge base",
    not_for: "store orders, flights, phone service, general knowledge questions",
    examples: "why was I charged this fee on my credit card; can I apply for a new card and use my referral",
  },
  swebench: {
    what: "a software engineer asking to fix a bug or implement a change in a code repository so that its tests pass",
    not_for: "customer-service conversations about orders, flights, phones or bank accounts",
    examples: "fix the bug where parsing an empty header raises an exception; make this function handle timezones",
  },
  coding: {
    what: "a programming task in a code repository: edit, debug, refactor or test code",
    not_for: "customer-service conversations about orders, flights, phones or bank accounts",
    examples: "add a CLI flag for verbose output; this test fails after the upgrade, fix it",
  },
  other: {
    what: "anything that is not one of the listed customer-service types",
    not_for: "requests that clearly match a listed type",
    examples: "a math question; write a poem; fix this code",
  },
});

export const RECOGNITION_PERMUTATIONS = 3;
export const RECOGNITION_QUESTION_PREFIX = "type_p";

function optionText(type: string): string {
  const t = RECOGNITION_TYPE_TEXT[type];
  if (t === undefined) throw new TypeError(`router-v41 recognition: no option text for type ${JSON.stringify(type)}`);
  return `what: ${t.what}; not_for: ${t.not_for}; examples: ${t.examples}`;
}

/**
 * One Jev Choice question over the table's types plus `other`, asked in three rotated option orders inside one
 * request (keys type_p0..type_p2); `averageRecognition` averages them. State is the normalized first user turn.
 */
export function buildRecognitionQuestion(table: DefaultTable): JevQuestionSet {
  const types = [...table.entries.map((e) => e.type).filter((t) => t !== RECOGNITION_OTHER), RECOGNITION_OTHER];
  if (types.length < 2) throw new TypeError("router-v41 recognition: the table has no types to recognize");
  const texts = Object.fromEntries(types.map((t) => [t, optionText(t)]));
  const out: Record<string, JevQuestionSet[string]> = {};
  for (let p = 0; p < RECOGNITION_PERMUTATIONS; p++) {
    const k = p % types.length;
    const order = [...types.slice(k), ...types.slice(0, k)];
    out[`${RECOGNITION_QUESTION_PREFIX}${p}`] = Object.freeze({
      type: "choice" as const,
      instructions: "Which workload type does the first user message in `state` belong to? Choose `other` when none fits.",
      criteria: Object.freeze(Object.fromEntries(order.map((t) => [t, texts[t]!]))),
    });
  }
  return Object.freeze(out);
}

/** Average the permuted Choice answers; any missing or non-choice answer → null (recognition unknown, fail open). */
export function averageRecognition(answers: Readonly<Record<string, JevAnswer>>): { readonly type: string; readonly probabilities: Readonly<Record<string, number>> } | null {
  const sums: Record<string, number> = {};
  for (let p = 0; p < RECOGNITION_PERMUTATIONS; p++) {
    const a = answers[`${RECOGNITION_QUESTION_PREFIX}${p}`];
    if (a === undefined || a.type !== "choice") return null;
    for (const [t, v] of Object.entries(a.probabilities)) sums[t] = (sums[t] ?? 0) + v / RECOGNITION_PERMUTATIONS;
  }
  const ranked = Object.entries(sums).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  if (ranked.length === 0) return null;
  return Object.freeze({ type: ranked[0]![0], probabilities: Object.freeze(sums) });
}

const E0PP_REF = "docs/research/2026-10-07-e0-default-table.md, E0″ cheap-start view; commit 36f13b9";
const fableHigh: ExactAction = Object.freeze({ providerId: "exowatt", modelId: "fable", effort: "high" });
const opusMedium: ExactAction = Object.freeze({ providerId: "exowatt", modelId: "opus", effort: "medium" });

/**
 * Declared τ² starts (human decision after E0″, commit 36f13b9): retail = opus tier at the pre-registered L1 target
 * opus@medium (winner's curse: held-out pick was opus@high, re-split stability 0.03), airline/telecom/lc30 = fable@high
 * (no cheap start), global default fable@high. e0PrimePassed=false: this is not a measured adoption.
 */
export function tau2DeclaredStarts(): DefaultTable {
  const declared = (why: string) => Object.freeze({ method: "E0pp-declared-start", evidenceRef: `${E0PP_REF} (${why})` });
  const body = {
    schema: "phi-router.v41.default-table.v1" as const,
    tableId: "v41-tau2-declared-starts-v1",
    globalDefault: Object.freeze({ action: fableHigh, provenance: Object.freeze({ method: "global-default-fallback", evidenceRef: "docs/research/2026-10-07-e0-default-table.md, E0″ verdict: no domain adopted; global default fable@high" }) }),
    e0PrimePassed: false,
    entries: Object.freeze([
      Object.freeze({ type: "tau2-retail", action: opusMedium, provenance: declared("opus tier ~0.5x fable; opus@medium = pre-registered L1 target; winner's curse noted") }),
      Object.freeze({ type: "tau2-airline", action: fableHigh, provenance: declared("no cheap start") }),
      Object.freeze({ type: "tau2-telecom", action: fableHigh, provenance: declared("no cheap start") }),
      Object.freeze({ type: "tau2-lc30", action: fableHigh, provenance: declared("no cheap start; sonnet@low borderline n=7") }),
    ]),
  };
  return Object.freeze({ ...body, digest: defaultTableDigest(body) });
}

/**
 * Declared starts v2 (T16 banking): v1's τ² rows unchanged plus τ³ banking_knowledge = fable@high (no cheap-start or
 * λ data yet; T16 smoke: 3 dev cells × fable@high). Separate table id so v1 arm digests do not change.
 */
export function tau2DeclaredStartsV2(): DefaultTable {
  const v1 = tau2DeclaredStarts();
  const body = {
    schema: v1.schema, tableId: "v41-tau2-declared-starts-v2", globalDefault: v1.globalDefault, e0PrimePassed: false,
    entries: Object.freeze([
      ...v1.entries,
      Object.freeze({ type: "tau3-banking_knowledge", action: fableHigh, provenance: Object.freeze({ method: "declared-start-no-data",
        evidenceRef: "docs/EXPERIMENTS.md TAU3-BANKING-SMOKE-V1 (1591b0c): fable@high until a λ table row exists" }) }),
    ]),
  };
  return Object.freeze({ ...body, digest: defaultTableDigest(body) });
}

/**
 * Declared coding starts (SWE-bench Verified track, design v5 "Evaluation, SWE track"): swebench and coding = opus@medium,
 * global default fable@high. Unmeasured: chosen below the frontier so the error-signal ladder (visible_error →
 * fable@high in the coding arms) has headroom; replace with a measured row when SWE fixed-action cells exist.
 */
export function codingDeclaredStarts(): DefaultTable {
  const declared = Object.freeze({ method: "declared-start-no-data", evidenceRef: "docs/research/2026-10-08-router-design-v5.md, SWE track; no SWE fixed-action measurement yet" });
  const body = {
    schema: "phi-router.v41.default-table.v1" as const,
    tableId: "v41-coding-declared-starts-v1",
    globalDefault: Object.freeze({ action: fableHigh, provenance: Object.freeze({ method: "global-default-fallback", evidenceRef: "frontier fable@high when no coding type is resolved" }) }),
    e0PrimePassed: false,
    entries: Object.freeze([
      Object.freeze({ type: "swebench", action: opusMedium, provenance: declared }),
      Object.freeze({ type: "coding", action: opusMedium, provenance: declared }),
    ]),
  };
  return Object.freeze({ ...body, digest: defaultTableDigest(body) });
}

/**
 * Wide-pool coding starts (2026-10-09): the real-use declared start table (eval/router-v41/real-use-starts-v1.json,
 * src/router-v41/task-start.ts) seen through its benchmark aliases — swebench/coding → bug_fix → exowatt/opus@medium;
 * global default exowatt/sol@medium (that table's global default). Declared, unmeasured; no Jev difficulty scoring.
 */
export function codingDeclaredStartsWide(): DefaultTable {
  const declared = Object.freeze({ method: "declared-start-no-data", evidenceRef: "eval/router-v41/real-use-starts-v1.json bug_fix (benchmark alias swebench → bug_fix); unmeasured" });
  const solMedium: ExactAction = Object.freeze({ providerId: "exowatt", modelId: "sol", effort: "medium" });
  const body = {
    schema: "phi-router.v41.default-table.v1" as const,
    tableId: "v41-coding-declared-starts-wide-v1",
    globalDefault: Object.freeze({ action: solMedium, provenance: Object.freeze({ method: "global-default-fallback", evidenceRef: "eval/router-v41/real-use-starts-v1.json global default sol@medium" }) }),
    e0PrimePassed: false,
    entries: Object.freeze([
      Object.freeze({ type: "swebench", action: opusMedium, provenance: declared }),
      Object.freeze({ type: "coding", action: opusMedium, provenance: declared }),
    ]),
  };
  return Object.freeze({ ...body, digest: defaultTableDigest(body) });
}

/** JSON form of a DefaultTable (actions as provider/model@effort) that `parseDefaultTable` round-trips. */
export function defaultTableJson(t: DefaultTable): Record<string, unknown> {
  return {
    schema: t.schema, tableId: t.tableId, e0PrimePassed: t.e0PrimePassed,
    globalDefault: { action: formatActionSpec(t.globalDefault.action), provenance: t.globalDefault.provenance },
    entries: t.entries.map((e) => ({ type: e.type, action: formatActionSpec(e.action), provenance: e.provenance })),
    digest: t.digest,
  };
}

export { tau2TypeLabel } from "./type-labels.ts";

/**
 * τ² domain → adapter, explicit per domain (fixes the extension's old fall-through to retail for any non-airline
 * domain, which mapped telecom to the retail adapter). Unknown domains have no adapter (fail closed).
 */
export function tau2DomainAdapter(domain: string): DomainAdapter | null {
  if (domain === "retail") return RETAIL_DOMAIN_ADAPTER;
  if (domain === "airline") return AIRLINE_DOMAIN_ADAPTER;
  if (domain === "telecom") return TELECOM_DOMAIN_ADAPTER;
  // τ³ banking_knowledge (T16). Not in the v1 semantics pin below: router-v41 arms on banking need a new pin version.
  if (domain === "banking_knowledge") return BANKING_DOMAIN_ADAPTER;
  return null;
}

export { CODING_TOOL_SEMANTICS_PIN_ID, PIN_DOMAINS, TAU2_TOOL_SEMANTICS_PIN_ID, TAU2_TOOL_SEMANTICS_PIN_V2_ID } from "./type-labels.ts";

/**
 * params.toolSemantics is one {id, digest} but a v4.1 arm spans τ² domains, so the pin is the digest of the
 * per-domain projected tables (retail, airline, telecom). The extension recomputes it before gating.
 * Frozen: banking_knowledge is deliberately outside this v1 pin (adding it would change every pinned v4.1 params digest).
 */
export function tau2ToolSemanticsPin(): { readonly id: typeof TAU2_TOOL_SEMANTICS_PIN_ID; readonly digest: Digest } {
  const tables = Object.fromEntries((["retail", "airline", "telecom"] as const).map((d) => [d, toolSemanticsFromAdapter(tau2DomainAdapter(d)!).digest]));
  return Object.freeze({ id: TAU2_TOOL_SEMANTICS_PIN_ID, digest: digestOf({ id: TAU2_TOOL_SEMANTICS_PIN_ID, tables }) });
}

export function tau2ToolSemanticsPinV2(): { readonly id: typeof TAU2_TOOL_SEMANTICS_PIN_V2_ID; readonly digest: Digest } {
  const tables = Object.fromEntries(PIN_DOMAINS[TAU2_TOOL_SEMANTICS_PIN_V2_ID]!.map((d) => [d, toolSemanticsFromAdapter(tau2DomainAdapter(d)!).digest]));
  return Object.freeze({ id: TAU2_TOOL_SEMANTICS_PIN_V2_ID, digest: digestOf({ id: TAU2_TOOL_SEMANTICS_PIN_V2_ID, tables }) });
}

export function codingToolSemanticsPin(): { readonly id: typeof CODING_TOOL_SEMANTICS_PIN_ID; readonly digest: Digest } {
  const semantics = Object.fromEntries((["coding", "swebench"] as const).map((l) => [l, codingErrorSignalSemantics(l).digest]));
  return Object.freeze({ id: CODING_TOOL_SEMANTICS_PIN_ID, digest: digestOf({ id: CODING_TOOL_SEMANTICS_PIN_ID, semantics }) });
}

/** The installed pin for a params toolSemantics id (null: unknown id). */
export function toolSemanticsPinFor(id: string): { readonly id: string; readonly digest: Digest } | null {
  if (id === TAU2_TOOL_SEMANTICS_PIN_ID) return tau2ToolSemanticsPin();
  if (id === TAU2_TOOL_SEMANTICS_PIN_V2_ID) return tau2ToolSemanticsPinV2();
  if (id === CODING_TOOL_SEMANTICS_PIN_ID) return codingToolSemanticsPin();
  return null;
}

/** Workload type labels that run without a τ² receipt binding (no commit gate; start + error signals only). */
export const CODING_TYPE_LABELS: readonly string[] = Object.freeze(["swebench", "coding"]);
