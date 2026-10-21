/**
 * §34.1 airline domain adapter, declared from τ² fc0055
 * `src/tau2/domains/airline/tools.py` `@is_tool(ToolType.*)`: READ tools plus the
 * GENERIC `calculate` (no state change) are read-only; WRITE tools are
 * state-changing; the GENERIC `transfer_to_human_agents` hands off. Any other
 * tool name is `unknown`. `search_direct_flight` returns a JSON array of
 * flights and `search_onestop_flight` a JSON array of flight pairs, so each is
 * an option listing at the result root (option_presentation). Versioned and
 * digest-bound; changing a list is a new version.
 * Evidence: docs/research/2026-10-06-airline-transfer-check.md §3.
 */

import type { EntityReadClassification } from "../entity-read-trigger.ts";
import { makeDomainAdapter, type DomainAdapter } from "../step-phase.ts";

export const AIRLINE_FLIGHT_SEARCH_TOOLS = Object.freeze(["search_direct_flight", "search_onestop_flight"] as const);

export const AIRLINE_DOMAIN_ADAPTER: DomainAdapter = makeDomainAdapter({
  id: "tau2-airline",
  version: "airline-adapter-v1",
  readTools: Object.freeze([
    "calculate",
    "get_flight_status",
    "get_reservation_details",
    "get_user_details",
    "list_all_airports",
    "search_direct_flight",
    "search_onestop_flight",
  ]),
  writeTools: Object.freeze([
    "book_reservation",
    "cancel_reservation",
    "send_certificate",
    "update_reservation_baggages",
    "update_reservation_flights",
    "update_reservation_passengers",
  ]),
  transferTools: Object.freeze(["transfer_to_human_agents"]),
  orderReadTools: Object.freeze(["get_reservation_details"]),
  variantListing: Object.freeze(AIRLINE_FLIGHT_SEARCH_TOOLS.map((tool) => Object.freeze({ tool, variantsPath: Object.freeze([]) }))),
  argumentFieldPaths: Object.freeze({
    book_reservation: Object.freeze([
      "user_id", "origin", "destination", "flight_type", "cabin", "flights", "passengers",
      "payment_methods", "total_baggages", "nonfree_baggages", "insurance",
    ]),
    cancel_reservation: Object.freeze(["reservation_id"]),
    send_certificate: Object.freeze(["user_id", "amount"]),
    update_reservation_baggages: Object.freeze(["reservation_id", "total_baggages", "nonfree_baggages", "payment_id"]),
    update_reservation_flights: Object.freeze(["reservation_id", "cabin", "flights", "payment_id"]),
    update_reservation_passengers: Object.freeze(["reservation_id", "passengers"]),
  }),
});

/**
 * `adapter-entity-read-v1` classification (docs/research/2026-10-06-neutral-switch-trigger.md).
 * Deliberately outside the digested adapter spec so AIRLINE_DOMAIN_ADAPTER.digest is unchanged.
 * Identity: reads that resolve the acting customer. Entity: the reservation record (`get_reservation_details`) the COMBO-V2 list named for airline.
 */
export const AIRLINE_ENTITY_READ: EntityReadClassification = Object.freeze({
  domainId: AIRLINE_DOMAIN_ADAPTER.id,
  toolUniverse: Object.freeze([...AIRLINE_DOMAIN_ADAPTER.readTools, ...AIRLINE_DOMAIN_ADAPTER.writeTools, ...AIRLINE_DOMAIN_ADAPTER.transferTools]),
  identityTools: Object.freeze(["get_user_details"]),
  entityReadTools: Object.freeze(["get_reservation_details"]),
});
