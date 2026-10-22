/**
 * §34.1 τ³ banking_knowledge domain adapter (T16), declared from tau2-bench fc0055 (v1.0.1)
 * `src/tau2/domains/banking_knowledge/tools.py` `@is_tool(ToolType.*)` AGENT tools plus the retrieval
 * mixins (`retrieval_mixins.py`) of the `bm25` (`KB_search`) and `bm25_grep` (`+ grep`) variants.
 * READ tools are read-only. WRITE tools and the GENERIC `mutates_state=True` tools
 * (`give_discoverable_user_tool`, `unlock_discoverable_agent_tool`) change the hashed DB, so they are writes.
 * `call_discoverable_agent_tool` is an official WRITE that dispatches any discoverable tool (including
 * discoverable transfers such as `initial_transfer_to_human_agent_0218`), so it stays a write, never a transfer.
 * The GENERIC `transfer_to_human_agents` hands off. User-side tools (`KnowledgeUserTools`, e.g.
 * `apply_for_credit_card`) are executed by the task server as environment events and are deliberately absent;
 * they classify as `unknown` if one ever appeared on the agent path. Dense/shell variants are not declared.
 * Versioned and digest-bound; changing a list is a new version.
 */

import { makeDomainAdapter, type DomainAdapter } from "../step-phase.ts";

/** The 15 agent tools of the official bm25 variant toolkit, in official ready-receipt order. */
export const BANKING_AGENT_TOOLS_BM25: readonly string[] = Object.freeze([
  "KB_search",
  "transfer_to_human_agents",
  "get_current_time",
  "get_user_information_by_id",
  "get_user_information_by_name",
  "get_user_information_by_email",
  "change_user_email",
  "get_referrals_by_user",
  "get_credit_card_transactions_by_user",
  "get_credit_card_accounts_by_user",
  "log_verification",
  "give_discoverable_user_tool",
  "unlock_discoverable_agent_tool",
  "call_discoverable_agent_tool",
  "list_discoverable_agent_tools",
]);

export const BANKING_DOMAIN_ADAPTER: DomainAdapter = makeDomainAdapter({
  id: "tau3-banking_knowledge",
  version: "banking-adapter-v1",
  readTools: Object.freeze([
    "KB_search",
    "get_credit_card_accounts_by_user",
    "get_credit_card_transactions_by_user",
    "get_current_time",
    "get_referrals_by_user",
    "get_user_information_by_email",
    "get_user_information_by_id",
    "get_user_information_by_name",
    "grep",
    "list_discoverable_agent_tools",
  ]),
  writeTools: Object.freeze([
    "call_discoverable_agent_tool",
    "change_user_email",
    "give_discoverable_user_tool",
    "log_verification",
    "unlock_discoverable_agent_tool",
  ]),
  transferTools: Object.freeze(["transfer_to_human_agents"]),
  orderReadTools: Object.freeze([]),
  variantListing: Object.freeze([]),
  argumentFieldPaths: Object.freeze({
    call_discoverable_agent_tool: Object.freeze(["agent_tool_name", "arguments"]),
    change_user_email: Object.freeze(["user_id", "new_email"]),
    give_discoverable_user_tool: Object.freeze(["discoverable_tool_name", "arguments"]),
    log_verification: Object.freeze(["name", "user_id", "address", "email", "phone_number", "date_of_birth", "time_verified"]),
    unlock_discoverable_agent_tool: Object.freeze(["agent_tool_name"]),
  }),
});
