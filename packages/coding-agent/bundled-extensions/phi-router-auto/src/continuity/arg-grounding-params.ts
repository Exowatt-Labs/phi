/**
 * ARG-GROUNDING-V1 params section (T79a). Leaf module (digest only) so `gate-params.ts` can parse it
 * without an import cycle; the check itself is `./arg-grounding.ts`.
 */
import { digestOf } from "../contracts/digest.ts";

export const ARG_GROUNDING_PARAMS_REVISION = "arg-grounding-gate/v1" as const;
export const ARG_GROUNDING_RULES = ["near_variant_v2", "near_variant", "literal"] as const;
export type ArgGroundingRule = (typeof ARG_GROUNDING_RULES)[number];
export const ARG_GROUNDING_ON_FIRE = ["steer", "escalate"] as const;
export type ArgGroundingOnFire = (typeof ARG_GROUNDING_ON_FIRE)[number];

export interface ArgGroundingParams {
  readonly revision: typeof ARG_GROUNDING_PARAMS_REVISION;
  readonly enabled: boolean;
  readonly rule: ArgGroundingRule;
  readonly onFire: ArgGroundingOnFire;
  /** Holds per cell; after this the batch is released unchanged (no loop). */
  readonly maxFiresPerCell: number;
}

export function parseArgGroundingParams(value: unknown): ArgGroundingParams & { readonly digest: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("params.argGrounding must be an object");
  const o = value as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!["revision", "enabled", "rule", "onFire", "maxFiresPerCell", "digest"].includes(k)) throw new TypeError(`params.argGrounding.${k} is not a known field`);
  }
  if (o.revision !== ARG_GROUNDING_PARAMS_REVISION) throw new TypeError(`params.argGrounding.revision must be ${ARG_GROUNDING_PARAMS_REVISION}`);
  if (typeof o.enabled !== "boolean") throw new TypeError("params.argGrounding.enabled must be a boolean");
  if (!ARG_GROUNDING_RULES.includes(o.rule as ArgGroundingRule)) throw new TypeError(`params.argGrounding.rule must be one of ${ARG_GROUNDING_RULES.join("|")}`);
  if (!ARG_GROUNDING_ON_FIRE.includes(o.onFire as ArgGroundingOnFire)) throw new TypeError(`params.argGrounding.onFire must be one of ${ARG_GROUNDING_ON_FIRE.join("|")}`);
  if (typeof o.maxFiresPerCell !== "number" || !Number.isInteger(o.maxFiresPerCell) || o.maxFiresPerCell < 1) throw new TypeError("params.argGrounding.maxFiresPerCell must be an integer >= 1");
  const params: ArgGroundingParams = Object.freeze({
    revision: ARG_GROUNDING_PARAMS_REVISION, enabled: o.enabled, rule: o.rule as ArgGroundingRule, onFire: o.onFire as ArgGroundingOnFire, maxFiresPerCell: o.maxFiresPerCell,
  });
  const digest = digestOf(params);
  if (o.digest !== undefined && o.digest !== digest) throw new TypeError(`params.argGrounding.digest mismatch: declared ${String(o.digest)}, computed ${digest}`);
  return Object.freeze({ ...params, digest });
}
