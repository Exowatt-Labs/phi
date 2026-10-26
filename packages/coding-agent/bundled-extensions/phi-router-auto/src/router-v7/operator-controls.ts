import { parseActionSpec } from "../catalogue/selectable.ts";
import { parseExactAction } from "../contracts/exact-action.ts";
import type { RouterV7OperatorControls } from "./state-types.ts";

export function operatorControlsOf(value: unknown): RouterV7OperatorControls | null {
  if (typeof value !== "object" || value === null) return null;
  const live = "routerV7" in value ? value.routerV7 : null;
  const state = live ?? ("routerV7OperatorControls" in value ? value.routerV7OperatorControls : null);
  if (typeof state !== "object" || state === null || !("hold" in state)) return null;
  const hold = state.hold;
  if (typeof hold !== "object" || hold === null || !("kind" in hold) || hold.kind !== "user_pin"
    || !("action" in hold) || typeof hold.action !== "string"
    || !("atPoint" in hold) || typeof hold.atPoint !== "number" || !Number.isSafeInteger(hold.atPoint) || hold.atPoint < 0) return null;
  try { parseActionSpec(hold.action); } catch { return null; }
  return {
    hold: { kind: "user_pin", action: hold.action, atPoint: hold.atPoint },
    pinSubagents: parseExactAction("pinSubagents" in state ? state.pinSubagents : null),
  };
}
