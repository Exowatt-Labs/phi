/**
 * §34.1 retail domain adapter, declared from τ² fc0055
 * `src/tau2/domains/retail/tools.py` `@is_tool(ToolType.*)`: READ tools plus the
 * GENERIC `calculate` (no state change) are read-only; WRITE tools are
 * state-changing; the GENERIC `transfer_to_human_agents` hands off. Any other
 * tool name is `unknown`. Versioned and digest-bound; changing a list is a new
 * version.
 */

import type { EntityReadClassification } from "../entity-read-trigger.ts";
import { makeDomainAdapter, type DomainAdapter } from "../step-phase.ts";

export const RETAIL_DOMAIN_ADAPTER: DomainAdapter = makeDomainAdapter({
  id: "tau2-retail",
  version: "retail-adapter-v1",
  readTools: Object.freeze([
    "calculate",
    "find_user_id_by_email",
    "find_user_id_by_name_zip",
    "get_item_details",
    "get_order_details",
    "get_product_details",
    "get_user_details",
    "list_all_product_types",
  ]),
  writeTools: Object.freeze([
    "cancel_pending_order",
    "exchange_delivered_order_items",
    "modify_pending_order_address",
    "modify_pending_order_items",
    "modify_pending_order_payment",
    "modify_user_address",
    "return_delivered_order_items",
  ]),
  transferTools: Object.freeze(["transfer_to_human_agents"]),
  orderReadTools: Object.freeze(["get_order_details"]),
  variantListing: Object.freeze([Object.freeze({ tool: "get_product_details", variantsPath: Object.freeze(["variants"]) })]),
  argumentFieldPaths: Object.freeze({
    cancel_pending_order: Object.freeze(["order_id", "reason"]),
    exchange_delivered_order_items: Object.freeze(["order_id", "item_ids", "new_item_ids", "payment_method_id"]),
    modify_pending_order_address: Object.freeze(["order_id", "address1", "address2", "city", "state", "country", "zip"]),
    modify_pending_order_items: Object.freeze(["order_id", "item_ids", "new_item_ids", "payment_method_id"]),
    modify_pending_order_payment: Object.freeze(["order_id", "payment_method_id"]),
    modify_user_address: Object.freeze(["user_id", "address1", "address2", "city", "state", "country", "zip"]),
    return_delivered_order_items: Object.freeze(["order_id", "item_ids", "payment_method_id"]),
  }),
});

/**
 * `adapter-entity-read-v1` classification (docs/research/2026-10-06-neutral-switch-trigger.md).
 * Deliberately outside the digested adapter spec so RETAIL_DOMAIN_ADAPTER.digest is unchanged.
 * Identity: reads that resolve the acting customer. Entity: the order record (`get_order_details`) the COMBO-V2 list named for retail.
 */
export const RETAIL_ENTITY_READ: EntityReadClassification = Object.freeze({
  domainId: RETAIL_DOMAIN_ADAPTER.id,
  toolUniverse: Object.freeze([...RETAIL_DOMAIN_ADAPTER.readTools, ...RETAIL_DOMAIN_ADAPTER.writeTools, ...RETAIL_DOMAIN_ADAPTER.transferTools]),
  identityTools: Object.freeze(["find_user_id_by_email", "find_user_id_by_name_zip", "get_user_details"]),
  entityReadTools: Object.freeze(["get_order_details"]),
});
