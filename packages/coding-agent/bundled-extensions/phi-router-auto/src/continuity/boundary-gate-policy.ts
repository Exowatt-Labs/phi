/**
 * The continuity boundary gate's policy id and the dwell it derives from the policy hold: a leaf so the params loader
 * (gate-params.ts) and the router v7 entry can name them without loading the gate (boundary-gate.ts, which re-exports
 * both).
 */

/** Policy id this gate runs behind. The frozen flag-driven policies are unaffected. */
export const BOUNDARY_GATE_POLICY_ID = "continuity-boundary-gate-v1" as const;

/**
 * The one hysteresis source. T19's `holdToolTurns` suppresses switch-down
 * through tool turn `t + hold` inclusive; the gate's dwell blocks while
 * `callIndex - switchedAtCall < minimumDwellCalls`. With one quiescent
 * boundary per settled tool turn these coincide exactly at `hold + 1`, so the
 * policy hold is authoritative and the gate dwell is derived from it, never
 * set independently. Escalation bypasses both (policy exemption; gate
 * capability path on declared inadequacy).
 */
export function gateDwellForPolicyHold(holdToolTurns: number): number {
  if (!Number.isInteger(holdToolTurns) || holdToolTurns < 0) throw new RangeError("holdToolTurns must be a non-negative integer");
  return holdToolTurns + 1;
}
