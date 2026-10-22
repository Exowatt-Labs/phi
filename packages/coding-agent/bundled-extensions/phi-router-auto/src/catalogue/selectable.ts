/**
 * Selectability of an exact action for switching (SPEC §10 live catalogue, §11 hard eligibility).
 *
 * An action is selectable when it is a well-formed exact triple, inside the declared comparison catalogue
 * (human decisions 2026-10-05 and 2026-10-07: `exowatt/{fable,opus,sonnet,terra,luna,sol}` × `{off,minimal,low,medium,high}`; 2026-10-09:
 * `exowatt/{terra,luna,sol}@xhigh` and `exowatt/astra@{low,medium,high,xhigh}`), present in the
 * live Phi registry with that effort supported, and not an observed provider refusal. Every refusal carries a
 * stable code; nothing is clamped to a nearby effort or model.
 */
import type { PhiModelLike } from "../contracts/catalogue.ts";
import { EFFORT_LEVELS, type EffortLevel, type ExactAction } from "../contracts/core.ts";
import { UNSUPPORTED_BY_PROVIDER, findProviderRefusal, type ProviderRefusals } from "./provider-refusals.ts";
import { supportedEfforts } from "./snapshot.ts";

/** Frozen 2026-10-05 models, then the 2026-10-07 widening (terra, luna, sol); order is model-major and append-only. */
const DECLARED_MODELS = ["fable", "opus", "sonnet", "terra", "luna", "sol"] as const;
const DECLARED_EFFORTS = ["off", "minimal", "low", "medium", "high"] as const;

/**
 * Human decision 2026-10-09 (wide action space): append-only widening by the OpenAI-family xhigh rows and exowatt/astra
 * at {low, medium, high, xhigh}. xhigh is declared only for OpenAI-family aliases (servability:
 * eval/catalogue/servability-v1.json); its live selectability still needs a registry entry that maps xhigh (installed
 * Phi clamps an unmapped xhigh to high, so it is refused as unsupported_effort rather than silently downgraded).
 */
const WIDENING_2026_10_09: readonly ExactAction[] = Object.freeze([
  ...(["terra", "luna", "sol"] as const).map((modelId): ExactAction => Object.freeze({ providerId: "exowatt", modelId, effort: "xhigh" })),
  ...(["low", "medium", "high", "xhigh"] as const).map((effort): ExactAction => Object.freeze({ providerId: "exowatt", modelId: "astra", effort })),
]);

/**
 * The declared actions: 6 models x 5 efforts = 30 rows model-major/effort-minor (the probed provider refusals in
 * `eval/tau2/catalogue-overrides.json` make 5 ineligible), then the 7 rows of the 2026-10-09 widening. The first 15
 * equal the frozen `CATALOGUE_LEGAL_ACTIONS` and cascade table (a test pins the prefix); the frozen cascade/switch-policy
 * artifacts are not widened.
 */
export const DECLARED_CATALOGUE_ACTIONS: readonly ExactAction[] = Object.freeze([
  ...DECLARED_MODELS.flatMap((modelId) =>
    DECLARED_EFFORTS.map((effort): ExactAction => Object.freeze({ providerId: "exowatt", modelId, effort }))),
  ...WIDENING_2026_10_09,
]);

export type SelectabilityCode =
  | "invalid_action"
  | "invalid_effort"
  | "outside_declared_catalogue"
  | "not_in_live_catalogue"
  | "unsupported_effort"
  | typeof UNSUPPORTED_BY_PROVIDER;

export type Selectability = { readonly ok: true } | { readonly ok: false; readonly code: SelectabilityCode; readonly message: string };

export interface SelectabilityContext {
  /** Live registry lookup (e.g. `ctx.modelRegistry.find`); undefined = the model is not in the live catalogue. */
  readonly findModel: (providerId: string, modelId: string) => PhiModelLike | undefined;
  readonly refusals: ProviderRefusals;
  /** Declared action set; defaults to the declared catalogue. `null` = no declared restriction (live registry only). */
  readonly declared?: readonly ExactAction[] | null;
}

export class ActionNotSelectableError extends Error {
  readonly code: SelectabilityCode;
  constructor(code: SelectabilityCode, message: string) {
    super(message);
    this.name = "ActionNotSelectableError";
    this.code = code;
  }
}

export const formatActionSpec = (a: ExactAction): string => `${a.providerId}/${a.modelId}@${a.effort}`;

const isEffort = (value: unknown): value is EffortLevel => typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
const same = (a: ExactAction, b: ExactAction): boolean => a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort;

/** Parse `provider/model@effort` exactly (no aliases, no whitespace, no default effort). */
export function parseActionSpec(spec: string): ExactAction {
  const m = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._:-]+)@([a-z]+)$/.exec(spec);
  if (m === null) throw new ActionNotSelectableError("invalid_action", `action must be provider/model@effort, got ${JSON.stringify(spec)}`);
  if (!isEffort(m[3])) throw new ActionNotSelectableError("invalid_effort", `unknown effort ${JSON.stringify(m[3])} in ${spec} (known: ${EFFORT_LEVELS.join(", ")})`);
  return Object.freeze({ providerId: m[1]!, modelId: m[2]!, effort: m[3] });
}

export function checkActionSelectable(action: ExactAction, ctx: SelectabilityContext): Selectability {
  const label = formatActionSpec(action);
  const refuse = (code: SelectabilityCode, why: string): Selectability => ({ ok: false, code, message: `${label} is ${code}: ${why}` });
  if (typeof action?.providerId !== "string" || action.providerId === "" || typeof action.modelId !== "string" || action.modelId === "") {
    return refuse("invalid_action", "providerId and modelId must be non-empty strings");
  }
  if (!isEffort(action.effort)) return refuse("invalid_effort", `effort must be one of ${EFFORT_LEVELS.join(", ")}`);
  const declared = ctx.declared === undefined ? DECLARED_CATALOGUE_ACTIONS : ctx.declared;
  if (declared !== null && !declared.some((d) => same(d, action))) {
    return refuse("outside_declared_catalogue", "not in the declared action catalogue (human decision 2026-10-05); adding it needs explicit approval");
  }
  const model = ctx.findModel(action.providerId, action.modelId);
  if (model === undefined) return refuse("not_in_live_catalogue", "model not present in the live Phi registry");
  // A registry row without a boolean `reasoning` carries no effort facts: support is unknown, not refused (§11).
  if (typeof model.reasoning === "boolean" && !supportedEfforts(model).includes(action.effort)) {
    return refuse("unsupported_effort", `live registry supports ${supportedEfforts(model).join(", ")}`);
  }
  const refusal = findProviderRefusal(action, ctx.refusals);
  if (refusal !== null) return refuse(UNSUPPORTED_BY_PROVIDER, `${refusal.errorText} (observed ${refusal.observedAt})`);
  return { ok: true };
}

/** Throws `ActionNotSelectableError` naming `role` when the action is not selectable. */
export function assertActionSelectable(action: ExactAction, ctx: SelectabilityContext, role: string): void {
  const v = checkActionSelectable(action, ctx);
  if (!v.ok) throw new ActionNotSelectableError(v.code, `${role} ${v.message}`);
}
