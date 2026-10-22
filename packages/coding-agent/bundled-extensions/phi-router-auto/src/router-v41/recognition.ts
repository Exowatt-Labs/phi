/**
 * Deterministic environment-signal type recognition (router-v5 `type-recognition`, first stage).
 * Decisive signal -> `{type, via: "environment"}` (no Jev call); anything else -> `ambiguous`, which is the only
 * case that goes on to the Jev Choice classifier. Tool universes derive from the domain adapters (τ²), the BFCL
 * entity-read universe, and the filecase allowlist, so they cannot drift from the adapters.
 */

import { known, unknown, type Evidence } from "../contracts/core.ts";
import { AIRLINE_DOMAIN_ADAPTER } from "../continuity/domain-adapters/airline.ts";
import { BANKING_DOMAIN_ADAPTER } from "../continuity/domain-adapters/banking.ts";
import { BFCL_ENTITY_READ } from "../continuity/domain-adapters/bfcl.ts";
import { RETAIL_DOMAIN_ADAPTER } from "../continuity/domain-adapters/retail.ts";
import { TELECOM_DOMAIN_ADAPTER } from "../continuity/domain-adapters/telecom.ts";
import { questionSetDigest, type JevClient, type JevQuestionSet, type PublicBenchmarkState } from "../layers/jev/client.ts";
import { jevCallLog } from "./decision-log.ts";
import { averageRecognition } from "./default-table.ts";
import { askWithDeadline } from "./gate-jev.ts";
import type { JevCallLog, RouterV41Params, TypeRecognition } from "./types.ts";

export const ENVIRONMENT_TYPES = Object.freeze(["tau2-retail", "tau2-airline", "tau2-telecom", "tau3-banking_knowledge", "bfcl-multi-turn", "filecase"] as const);
export type EnvironmentType = (typeof ENVIRONMENT_TYPES)[number];

export interface EnvironmentInput {
  /** Active tool names for the session. */
  readonly tools: readonly string[];
  /** Type labels found in system-prompt domain markers (e.g. "tau2-retail"); consistency check only. */
  readonly domainMarkers?: readonly string[];
  /** Call-site id (recorded in evidence only). */
  readonly callSite?: string;
}

export type EnvironmentRecognition =
  | { readonly type: EnvironmentType; readonly via: "environment"; readonly evidence: string }
  | { readonly type: "ambiguous"; readonly evidence: string };

type Adapter = { readonly readTools: readonly string[]; readonly writeTools: readonly string[]; readonly transferTools: readonly string[] };
const adapterTools = (a: Adapter): ReadonlySet<string> => new Set([...a.readTools, ...a.writeTools, ...a.transferTools]);

/** Mirrors eval/filecase FILECASE_TOOL_ALLOWLIST (kept local: that file is a Phi extension). */
const FILECASE_TOOLS: ReadonlySet<string> = new Set(["read", "ls", "grep", "find"]);

const UNIVERSES: Readonly<Record<EnvironmentType, ReadonlySet<string>>> = Object.freeze({
  "tau2-retail": adapterTools(RETAIL_DOMAIN_ADAPTER),
  "tau2-airline": adapterTools(AIRLINE_DOMAIN_ADAPTER),
  "tau2-telecom": adapterTools(TELECOM_DOMAIN_ADAPTER),
  "tau3-banking_knowledge": adapterTools(BANKING_DOMAIN_ADAPTER),
  "bfcl-multi-turn": new Set(BFCL_ENTITY_READ.toolUniverse),
  filecase: FILECASE_TOOLS,
});

const ambiguous = (evidence: string): EnvironmentRecognition => ({ type: "ambiguous", evidence });

/**
 * A type is decisive when every active tool belongs to its universe and at least one active tool belongs to no
 * other universe. Tools outside every universe (extras, unknown) or in two disjoint types make it ambiguous.
 */
export function recognizeFromEnvironment(input: EnvironmentInput): EnvironmentRecognition {
  const site = input.callSite ? ` at ${input.callSite}` : "";
  const tools = [...new Set(input.tools)].sort();
  if (tools.length === 0) return ambiguous(`no active tools${site}`);

  const candidates = ENVIRONMENT_TYPES.filter((type) => tools.every((t) => UNIVERSES[type].has(t)));
  const decisive = candidates.filter((type) => {
    const others = ENVIRONMENT_TYPES.filter((o) => o !== type);
    return tools.some((t) => others.every((o) => !UNIVERSES[o].has(t)));
  });
  if (decisive.length !== 1) {
    return ambiguous(`tool set (${tools.length}) not decisive${site}: candidates=[${candidates.join(",")}]`);
  }
  const type = decisive[0]!;
  const markers = (input.domainMarkers ?? []).filter((m) => (ENVIRONMENT_TYPES as readonly string[]).includes(m));
  if (markers.some((m) => m !== type)) {
    return ambiguous(`tool set says ${type} but system-prompt marker says ${markers.join(",")}${site}`);
  }
  const others = ENVIRONMENT_TYPES.filter((o) => o !== type);
  const distinctive = tools.filter((t) => others.every((o) => !UNIVERSES[o].has(t)));
  const marked = markers.length > 0 ? " +marker" : "";
  return { type, via: "environment", evidence: `${type}: ${tools.length} tools, distinctive=[${distinctive.slice(0, 4).join(",")}]${marked}${site}` };
}

// ---------------------------------------------------------------- v5 start-path recognition

type Recognized = TypeRecognition["recognized"];

export interface RecognitionDecisionInput {
  readonly environment: EnvironmentRecognition;
  readonly givenLabel: Evidence<string>;
  /** params.switches.jevRecognition. */
  readonly jevEnabled: boolean;
  /** Averaged Jev Choice answer (askRecognition); unknown when not asked or unusable. */
  readonly jev: Recognized;
  readonly minTopProbability: number;
  /**
   * Optional (design v5 step 3, "types sharing a default are merged"): type → group key (e.g. its declared start). The
   * confidence test then uses the probability mass of the top type's whole group. Absent: the top type alone.
   */
  readonly mergeGroups?: Readonly<Record<string, string>>;
}

function agreement(givenLabel: Evidence<string>, recognized: Recognized): Evidence<boolean> {
  return givenLabel.state === "known" && recognized.state === "known"
    ? known(recognized.value.type === givenLabel.value, "router-v5:recognition-vs-label")
    : unknown(givenLabel.state !== "known" ? "given label unknown" : "recognition unknown");
}

/**
 * Pure (design v5 step 3, D then B): a decisive environment picks the type (recognized with probability 1, a
 * deterministic rule, no Jev call); on an ambiguous environment the Jev Choice answer is used when recognition is on and
 * its averaged top type is not `other` and reaches minTopProbability, else the global default; with recognition off the
 * given label (an explicit benchmark/runner declaration) is used, else the global default. The given label is always
 * kept beside the result so recognition loss is logged (`agrees`).
 */
export function decideRecognition(input: RecognitionDecisionInput): TypeRecognition {
  const env = input.environment;
  const environment = Object.freeze({ type: env.type, evidence: env.evidence });
  const out = (via: NonNullable<TypeRecognition["via"]>, recognized: Recognized): TypeRecognition =>
    Object.freeze({ givenLabel: input.givenLabel, recognized, agrees: agreement(input.givenLabel, recognized), via, environment });
  if (env.type !== "ambiguous") {
    return out("environment", known(Object.freeze({ type: env.type, probabilities: Object.freeze({ [env.type]: 1 }) }), `router-v5:environment (${env.evidence})`));
  }
  if (input.jevEnabled) {
    const r = input.jev;
    const mass = (top: string, probs: Readonly<Record<string, number>>): number => {
      const g = input.mergeGroups?.[top];
      if (g === undefined) return probs[top] ?? 0;
      return Object.entries(probs).filter(([t]) => t !== "other" && input.mergeGroups?.[t] === g).reduce((a, [, p]) => a + p, 0);
    };
    const ok = r.state === "known" && r.value.type !== "other" && mass(r.value.type, r.value.probabilities) >= input.minTopProbability;
    return out(ok ? "jev" : "global_default", r);
  }
  const off = unknown("environment ambiguous; Jev recognition off");
  return out(input.givenLabel.state === "known" ? "label" : "global_default", off as Recognized);
}

/**
 * One permuted Jev Choice call (buildRecognitionQuestion) under the recognition deadline. Any refusal, deadline,
 * failure, model mismatch or unusable answer → recognized unknown (the start falls to the global default).
 */
export async function askRecognition(input: {
  readonly jev: JevClient;
  readonly state: () => PublicBenchmarkState;
  readonly questions: JevQuestionSet;
  readonly params: RouterV41Params;
  readonly now: () => number;
}): Promise<{ readonly recognized: Recognized; readonly jevCalls: readonly JevCallLog[] }> {
  const pinned = input.params.jev.pinnedModel;
  const none = (why: string, calls: JevCallLog[]) => ({ recognized: unknown(why) as Recognized, jevCalls: Object.freeze(calls) });
  questionSetDigest(input.questions);
  let state: PublicBenchmarkState;
  try {
    state = input.state();
  } catch (error) {
    return none(`recognition egress refused: ${(error as Error).message}`, [jevCallLog("recognition", pinned, { ok: false, failure: "egress_refused", latencyMs: 0 })]);
  }
  const r = await askWithDeadline(input.jev, state, input.questions, input.params.deadlines.recognitionMs, input.now);
  if (r.kind === "egress_refused") return none("recognition egress refused by the client", [jevCallLog("recognition", pinned, { ok: false, failure: "egress_refused", latencyMs: r.latencyMs })]);
  if (r.kind === "deadline") return none("recognition deadline", [jevCallLog("recognition", pinned, { ok: false, failure: "deadline", latencyMs: r.latencyMs })]);
  if (r.kind === "threw") return none(`recognition client threw ${r.name}`, []);
  const log = jevCallLog("recognition", pinned, r.result);
  if (!r.result.ok) return none(`recognition failed: ${r.result.failure}`, [log]);
  if (log.outcome !== "ok") return none(`recognition unusable: ${log.outcome}`, [log]);
  const avg = averageRecognition(r.result.answers);
  if (avg === null) return none("recognition answers unusable", [log]);
  return { recognized: known(avg, `jev:${pinned}:recognition x3 permutations`), jevCalls: Object.freeze([log]) };
}
