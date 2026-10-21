/**
 * T79a field-domain argument grounding: a pure, deterministic, gold-free pre-commit check of one proposed
 * write batch against the values the SAME schema field took in earlier successful read results.
 *
 * Source: docs/research/2026-10-06-policy-adherence-research.md §"1. Field-domain grounding gate" (LedgerAgent
 * arXiv 2606.20529 observe-not-assume; AgentLTL arXiv 2607.02599 / ToolGuard arXiv 2507.16459 grounding,
 * kept narrow because ToolGuard over-blocked on τ² airline). A plain "value appears in prior tool output or
 * user text" check would pass task 59: the simulated user typed "United States" while every read record
 * says "USA". So the domain is per field, from read results only (user text is never a domain source).
 *
 * Rule (per string leaf of a write call's arguments, arrays included; leaf field = nearest object key):
 *   - Field domain V = values that field (key-normalized: lowercase, modifiers new/old/current/updated dropped,
 *     last token singularized) took in prior successful non-write tool results, parsed as JSON.
 *   - V is closed when the field is an identifier (`id` / `*_id`) with ≥ 1 observation, or a non-identifier
 *     with exactly one distinct value over ≥ 2 observations.
 *   - `literal` fires when V is closed and the proposed value v ∉ V.
 *   - `near_variant` (narrow) additionally requires, for non-identifier fields, that v be a format variant of
 *     the single observed value (case/punctuation, initialism, or token abbreviation): "United States"/"USA"
 *     fires, a genuinely new street address does not. Identifier fields fire as in `literal`.
 *   - `near_variant_v2` (post-hoc refinement after the pre-registered `near_variant` screen failed only on
 *     identifier fires, all `payment_method_id` values that prior reads listed under another key): as
 *     `near_variant`, but an identifier fires only when its value appears verbatim in NO prior successful read
 *     result (an unread id), not merely outside the same-key domain.
 * Generic: no tool or field names are special-cased; only the write-tool table from write-verify is reused.
 *
 * On fire the batch is held (existing write-gate hold path) and either escalated to the frontier or answered
 * with a plain factual steer ("records show ..."), never coaching. Findings carry values in memory for the
 * steer text only; `redactFindings` is what decision records may retain.
 */
import { isDbWriteTool, type WriteVerifyContext } from "./write-verify.ts";
import type { ArgGroundingRule } from "./arg-grounding-params.ts";

// Params live in a leaf module so gate-params.ts can parse them without an import cycle through write-verify.ts.
export {
  ARG_GROUNDING_ON_FIRE, ARG_GROUNDING_PARAMS_REVISION, ARG_GROUNDING_RULES, parseArgGroundingParams,
  type ArgGroundingOnFire, type ArgGroundingParams, type ArgGroundingRule,
} from "./arg-grounding-params.ts";

/** Steer custom role (excluded from the official transcript like the other gate steers). */
export const ARG_GROUNDING_CUSTOM_TYPE = "phi-router.arg-grounding-steer.v1" as const;
/** Steer-note kind: the persisted steer digest is `digestOf({kind, content})`, like every other steer note. */
export const ARG_GROUNDING_STEER_KIND = "arg-grounding-v1" as const;
/** Frozen held-call text: facts only; the field-level facts travel in the custom-role steer, never in the transcript. */
export const ARG_GROUNDING_BLOCK_REASON = "Held before execution by the pre-commit check: no call in this batch ran and nothing was changed." as const;
/** Write-gate rule label recorded for an argument-grounding hold. */
export const ARG_GROUNDING_RULE_LABEL = "arg_grounding" as const;
export interface FieldDomain {
  readonly field: string;
  readonly identifier: boolean;
  readonly observations: number;
  /** Distinct observed values, first-seen order. */
  readonly values: readonly string[];
}

export interface GroundingFinding {
  readonly toolCallId: string | null;
  readonly toolName: string;
  /** Argument path, e.g. `country` or `new_item_ids[1]`. */
  readonly argPath: string;
  readonly field: string;
  readonly kind: "identifier_field" | "constant_field";
  readonly proposed: string;
  readonly observed: readonly string[];
}

export interface GroundingCheck {
  readonly writeCount: number;
  readonly findings: readonly GroundingFinding[];
}

const MODIFIERS = new Set(["new", "old", "current", "updated"]);

/** Key normalization shared by arguments and observed records. */
export function normalizeFieldKey(key: string): string {
  const tokens = key.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t !== "");
  const kept = tokens.filter((t, i) => !(MODIFIERS.has(t) && i < tokens.length - 1));
  if (kept.length === 0) return key.toLowerCase();
  const last = kept[kept.length - 1]!;
  if (last.length >= 3 && last.endsWith("s") && !last.endsWith("ss") && !last.endsWith("us")) kept[kept.length - 1] = last.slice(0, -1);
  return kept.join("_");
}

const isIdentifier = (field: string): boolean => field === "id" || field.endsWith("_id");

function collect(value: unknown, key: string | null, sink: (field: string, v: string) => void): void {
  if (typeof value === "string") {
    if (key !== null && value !== "") sink(normalizeFieldKey(key), value);
  } else if (Array.isArray(value)) {
    for (const v of value) collect(v, key, sink);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) collect(v, k, sink);
  }
}

/** Field domains from prior successful, non-write tool results whose text parses as JSON. */
export function fieldDomainsFromContext(context: WriteVerifyContext): Map<string, FieldDomain> {
  const acc = new Map<string, { observations: number; values: string[] }>();
  for (const entry of context.entries) {
    if (entry.role !== "toolResult" || entry.isError === true) continue;
    if (entry.toolName === undefined || isDbWriteTool(entry.toolName)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.text);
    } catch {
      continue;
    }
    collect(parsed, null, (field, v) => {
      const d = acc.get(field) ?? { observations: 0, values: [] };
      d.observations += 1;
      if (!d.values.includes(v)) d.values.push(v);
      acc.set(field, d);
    });
  }
  return new Map([...acc].map(([field, d]) => [field, Object.freeze({ field, identifier: isIdentifier(field), observations: d.observations, values: Object.freeze(d.values) })]));
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Same entity, different surface form: case/punctuation, initialism, or token abbreviation. */
export function isFormatVariant(a: string, b: string): boolean {
  const na = norm(a);
  const nb = norm(b);
  if (na === "" || nb === "" || a === b) return false;
  if (na === nb) return true;
  const ta = na.split(" ");
  const tb = nb.split(" ");
  const initialism = (multi: string[], single: string[]): boolean => {
    if (multi.length < 2 || single.length !== 1) return false;
    const initials = multi.map((t) => t[0]).join("");
    const compact = single[0]!;
    return compact.length >= 2 && (initials.startsWith(compact) || compact.startsWith(initials));
  };
  if (initialism(ta, tb) || initialism(tb, ta)) return true;
  if (ta.length >= 2 && ta.length === tb.length) {
    let differs = false;
    for (let i = 0; i < ta.length; i++) {
      const x = ta[i]!;
      const y = tb[i]!;
      if (x === y) continue;
      if (!(x.startsWith(y) || y.startsWith(x))) return false;
      differs = true;
    }
    return differs;
  }
  return false;
}

interface Leaf {
  readonly path: string;
  readonly key: string;
  readonly value: string;
}

function leaves(value: unknown, path: string, key: string | null, out: Leaf[]): void {
  if (typeof value === "string") {
    if (key !== null) out.push({ path, key, value });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => leaves(v, `${path}[${i}]`, key, out));
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) leaves(v, path === "" ? k : `${path}.${k}`, k, out);
  }
}

interface CallBlock {
  readonly type?: unknown;
  readonly id?: unknown;
  readonly name?: unknown;
  readonly arguments?: unknown;
}

/** Check one proposed batch (Phi assistant content: `toolCall` blocks). */
export function checkArgGrounding(
  batch: { readonly content?: unknown },
  context: WriteVerifyContext,
  rule: ArgGroundingRule,
): GroundingCheck {
  const calls = (Array.isArray(batch.content) ? batch.content as CallBlock[] : [])
    .filter((b) => b?.type === "toolCall" && typeof b.name === "string" && isDbWriteTool(b.name));
  if (calls.length === 0) return Object.freeze({ writeCount: 0, findings: Object.freeze([]) });
  const domains = fieldDomainsFromContext(context);
  const readTexts = context.entries.filter((e) => e.role === "toolResult" && e.isError !== true && e.toolName !== undefined && !isDbWriteTool(e.toolName)).map((e) => e.text);
  const findings: GroundingFinding[] = [];
  for (const call of calls) {
    let args: unknown = call.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        continue;
      }
    }
    const ls: Leaf[] = [];
    leaves(args, "", null, ls);
    for (const leaf of ls) {
      const field = normalizeFieldKey(leaf.key);
      const d = domains.get(field);
      if (d === undefined || d.values.includes(leaf.value)) continue;
      let kind: GroundingFinding["kind"] | null = null;
      if (d.identifier) {
        if (rule !== "near_variant_v2" || !readTexts.some((t) => t.includes(leaf.value))) kind = "identifier_field";
      } else if (d.values.length === 1 && d.observations >= 2 && (rule === "literal" || isFormatVariant(leaf.value, d.values[0]!))) kind = "constant_field";
      if (kind === null) continue;
      findings.push(Object.freeze({
        toolCallId: typeof call.id === "string" ? call.id : null, toolName: call.name as string, argPath: leaf.path, field, kind,
        proposed: leaf.value, observed: kind === "constant_field" ? d.values : Object.freeze([]),
      }));
    }
  }
  return Object.freeze({ writeCount: calls.length, findings: Object.freeze(findings) });
}

/**
 * Plain factual steer for a held batch: what the records show, nothing about what to do. Identifier findings
 * do not enumerate the observed ids (they can be many); they state the value was not seen in any read result.
 */
export function argGroundingSteerText(findings: readonly GroundingFinding[]): string {
  const lines = findings.map((f) => f.kind === "constant_field"
    ? `- ${f.toolName} field \`${f.argPath}\`: proposed \`${f.proposed}\`; records show \`${f.observed[0]}\`.`
    : `- ${f.toolName} field \`${f.argPath}\`: proposed \`${f.proposed}\` does not appear in any \`${f.field}\` returned by earlier reads.`);
  return ["The pending write was not executed. Records from earlier tool results:", ...lines].join("\n");
}

/** What decision records may retain: field names and kinds only, never values. */
export function redactFindings(findings: readonly GroundingFinding[]): readonly { readonly toolName: string; readonly argPath: string; readonly kind: GroundingFinding["kind"] }[] {
  return findings.map((f) => Object.freeze({ toolName: f.toolName, argPath: f.argPath, kind: f.kind }));
}
