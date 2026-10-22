/**
 * §34.1 telecom domain adapter (T35), declared from τ² fc0055
 * `src/tau2/domains/telecom/tools.py` `@is_tool(ToolType.*)`: the 13 AGENT tools
 * only. READ tools are read-only; WRITE tools are state-changing; the GENERIC
 * `transfer_to_human_agents` hands off. User-side tools (`user_tools.py`, e.g.
 * `toggle_airplane_mode`) are executed by the task server as environment events
 * and are never agent tool calls, so they are deliberately absent here and
 * classify as `unknown` if one ever appeared on the agent path. No option
 * listing is declared (telecom has no variant-choice tool). Versioned and
 * digest-bound; changing a list is a new version.
 */

import type { EntityReadClassification } from "../entity-read-trigger.ts";
import { makeDomainAdapter, type DomainAdapter } from "../step-phase.ts";

export const TELECOM_DOMAIN_ADAPTER: DomainAdapter = makeDomainAdapter({
  id: "tau2-telecom",
  version: "telecom-adapter-v1",
  readTools: Object.freeze([
    "get_bills_for_customer",
    "get_customer_by_id",
    "get_customer_by_name",
    "get_customer_by_phone",
    "get_data_usage",
    "get_details_by_id",
  ]),
  writeTools: Object.freeze([
    "disable_roaming",
    "enable_roaming",
    "refuel_data",
    "resume_line",
    "send_payment_request",
    "suspend_line",
  ]),
  transferTools: Object.freeze(["transfer_to_human_agents"]),
  orderReadTools: Object.freeze(["get_details_by_id"]),
  variantListing: Object.freeze([]),
  argumentFieldPaths: Object.freeze({
    disable_roaming: Object.freeze(["customer_id", "line_id"]),
    enable_roaming: Object.freeze(["customer_id", "line_id"]),
    refuel_data: Object.freeze(["customer_id", "line_id", "gb_amount"]),
    resume_line: Object.freeze(["customer_id", "line_id"]),
    send_payment_request: Object.freeze(["customer_id", "bill_id"]),
    suspend_line: Object.freeze(["customer_id", "line_id", "reason"]),
  }),
});

/**
 * `adapter-entity-read-v1` classification (docs/research/2026-10-06-neutral-switch-trigger.md).
 * Deliberately outside the digested adapter spec so TELECOM_DOMAIN_ADAPTER.digest is unchanged.
 * Identity: reads that resolve the acting customer. Entity: the line/plan/device record (`get_details_by_id`, = orderReadTools) the hand-made COMBO-V2-TELECOM params named.
 */
export const TELECOM_ENTITY_READ: EntityReadClassification = Object.freeze({
  domainId: TELECOM_DOMAIN_ADAPTER.id,
  toolUniverse: Object.freeze([...TELECOM_DOMAIN_ADAPTER.readTools, ...TELECOM_DOMAIN_ADAPTER.writeTools, ...TELECOM_DOMAIN_ADAPTER.transferTools]),
  identityTools: Object.freeze(["get_customer_by_id", "get_customer_by_name", "get_customer_by_phone"]),
  entityReadTools: Object.freeze(["get_details_by_id"]),
});
