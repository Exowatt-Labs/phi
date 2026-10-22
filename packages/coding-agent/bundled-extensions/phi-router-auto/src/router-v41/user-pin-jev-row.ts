/**
 * Router v7 `user_pin_jev` row contract (docs/spec/router-v7.md §v7.8.3 amendments 2026-10-13, §v7.8.7): one control row
 * per user message the Jev user-pin detector asked — the rotation-averaged probabilities of each Choice, the per-message
 * source (jev | twin | failsafe) with a closed `why`, and the lines it decided; never the message text. v2 (user-pin-jev/v2:
 * PIN_subagents_use Choice, origin arrival | backfill); v1 rows (the first real-Phi smoke) still validate. A leaf (no
 * imports), so the decision-log parser does not pull in the detector's import closure.
 */

export const V7_USER_PIN_CONTROL = "user_pin_jev" as const;
export const V7_USER_PIN_SCHEMA = "router_v7_user_pin/v2" as const;
export const V7_USER_PIN_SCHEMAS = ["router_v7_user_pin/v1", V7_USER_PIN_SCHEMA] as const;
/** The Choice option keys of eval/jev/facets/user-pin-v2.json (user-pin-jev-questions.ts USER_PIN_OPTION_KEYS; a test keeps them equal). */
export const V7_USER_PIN_ROW_OPTION_KEYS: readonly string[] = Object.freeze(["sol", "luna", "terra", "astra", "opus", "fable", "sonnet", "haiku", "kimi", "claude_opus_5", "claude_family", "gpt_family", "other", "none"]);
/** Why a message is not Jev-decided (closed set). */
export const V7_USER_PIN_WHYS = ["not_asked", "jev_off", "egress_refused", "jev_unavailable", "jev_partial"] as const;

export interface UserPinRowDetail {
  readonly schema: typeof V7_USER_PIN_SCHEMA;
  readonly revision: "user-pin-jev/v2";
  readonly questionDigest: string;
  /** arrival: the message's sequence number in the Phi session; backfill: its 1-based position among the branch's user messages. */
  readonly seq: number;
  /** arrival = asked when the message arrived; backfill = asked at a sub-agent call for a message with no cached answers. */
  readonly origin: "arrival" | "backfill";
  readonly chars: number;
  readonly status: "ok" | "partial" | "unavailable" | "off" | "egress_refused";
  readonly source: "jev" | "twin" | "failsafe";
  readonly why: (typeof V7_USER_PIN_WHYS)[number] | null;
  readonly use: Readonly<Record<string, number>> | null;
  readonly avoid: Readonly<Record<string, number>> | null;
  readonly subagentsUse: Readonly<Record<string, number>> | null;
  readonly rotations: { readonly use: number; readonly avoid: number; readonly subagentsUse: number };
  readonly invalid: number;
  readonly decided: {
    readonly pins: readonly string[]; readonly excluded: readonly string[]; readonly ambiguous: readonly string[];
    readonly otherModel: boolean; readonly subagentScoped: boolean | null; readonly subagentLines: readonly string[] | null; readonly subagentDefault: string | null;
  };
  readonly calls: number;
  readonly ms: number;
}

const LINE = /^[a-z0-9._-]+\/[a-z0-9._:-]+$/;
const probs = (x: unknown): boolean => x === null
  || (typeof x === "object" && !Array.isArray(x) && Object.entries(x as object).every(([k, v]) => V7_USER_PIN_ROW_OPTION_KEYS.includes(k) && typeof v === "number" && v >= 0 && v <= 1));
const exact = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));

/** Fail-closed shape check of a `user_pin_jev` detail: exact keys, option keys and lines only (no free text). Null when valid. */
export function userPinRowShapeError(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "not an object";
  const o = raw as Record<string, unknown>;
  const v1 = o.schema === V7_USER_PIN_SCHEMAS[0];
  const keys = v1 ? ["schema", "revision", "questionDigest", "seq", "chars", "status", "source", "why", "use", "avoid", "subagents", "rotations", "invalid", "decided", "calls", "ms"]
    : ["schema", "revision", "questionDigest", "seq", "origin", "chars", "status", "source", "why", "use", "avoid", "subagentsUse", "rotations", "invalid", "decided", "calls", "ms"];
  if (!exact(o, keys)) return "keys";
  if (!(V7_USER_PIN_SCHEMAS as readonly unknown[]).includes(o.schema) || o.revision !== (v1 ? "user-pin-jev/v1" : "user-pin-jev/v2")) return "schema";
  if (typeof o.questionDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(o.questionDigest)) return "questionDigest";
  for (const k of ["seq", "chars", "invalid", "calls", "ms"]) if (!Number.isInteger(o[k]) || (o[k] as number) < 0) return k;
  if (!v1 && !["arrival", "backfill"].includes(o.origin as string)) return "origin";
  if (!["ok", "partial", "unavailable", "off", "egress_refused"].includes(o.status as string)) return "status";
  if (!["jev", "twin", "failsafe"].includes(o.source as string)) return "source";
  if ((o.source === "jev") !== (o.why === null)) return "why";
  if (o.why !== null && (v1 ? typeof o.why !== "string" || !/^[a-z_]{1,40}$/.test(o.why) : !(V7_USER_PIN_WHYS as readonly unknown[]).includes(o.why))) return "why";
  if (!probs(o.use) || !probs(o.avoid) || (!v1 && !probs(o.subagentsUse))) return "probabilities";
  if (v1 && o.subagents !== null && !(typeof o.subagents === "number" && o.subagents >= 0 && o.subagents <= 1)) return "subagents";
  const r = o.rotations as Record<string, unknown> | null;
  const rk = v1 ? ["use", "avoid"] : ["use", "avoid", "subagentsUse"];
  if (r === null || typeof r !== "object" || !exact(r, rk) || !rk.every((k) => Number.isInteger(r[k]))) return "rotations";
  const d = o.decided as Record<string, unknown> | null;
  const dk = v1 ? ["pins", "excluded", "ambiguous", "otherModel", "subagentScoped", "subagentDefault"] : ["pins", "excluded", "ambiguous", "otherModel", "subagentScoped", "subagentLines", "subagentDefault"];
  if (d === null || typeof d !== "object" || !exact(d, dk)) return "decided";
  for (const k of ["pins", "excluded", "ambiguous"]) if (!Array.isArray(d[k]) || !(d[k] as unknown[]).every((l) => typeof l === "string" && LINE.test(l))) return `decided.${k}`;
  if (!v1 && d.subagentLines !== null && !(Array.isArray(d.subagentLines) && d.subagentLines.every((l) => typeof l === "string" && LINE.test(l)))) return "decided.subagentLines";
  if (typeof d.otherModel !== "boolean" || (d.subagentScoped !== null && typeof d.subagentScoped !== "boolean")) return "decided.flags";
  if (d.subagentDefault !== null && (typeof d.subagentDefault !== "string" || !LINE.test(d.subagentDefault))) return "decided.subagentDefault";
  // the twin never creates a sub-agent default
  if (o.source !== "jev" && d.subagentDefault !== null) return "decided.subagentDefault";
  return null;
}
