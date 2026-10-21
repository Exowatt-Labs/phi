/**
 * BFCL v4 multi-turn `adapter-entity-read-v1` classification
 * (docs/research/2026-10-06-neutral-switch-trigger.md). Not a full §34.1
 * DomainAdapter: the tool effects live in eval/bfcl/bfcl-tool-effects-v1.json
 * (gorilla pin 6ea57973); a test pins `toolUniverse` to that table's
 * read ∪ pure ∪ navigate ∪ write names and `entityReadTools` ⊆ its readTools.
 *
 * Identity: none. BFCL tasks start with the backend instance already
 * configured for one user (login is a write and usually pre-set), so there is
 * no identity-resolution read to wait for.
 * Entity reads: reads that return a stateful per-user record the task acts on —
 * trading account/orders/transactions (TradingBot), bookings/invoices/credit
 * cards (TravelAPI), tickets (TicketAPI), the vehicle's status record
 * (VehicleControlAPI). Market data, weather, time, directory listings, file
 * contents, messages and tweets are not entity records, so GorillaFileSystem,
 * MathAPI, MessageAPI and TwitterAPI-only tasks never fire the trigger.
 * Changing a list is a new trigger version.
 */

import type { EntityReadClassification } from "../entity-read-trigger.ts";

export const BFCL_ENTITY_READ: EntityReadClassification = Object.freeze({
  domainId: "bfcl-v4-multi-turn",
  toolUniverse: Object.freeze([
  "absolute_value", "activateParkingBrake", "add", "add_contact", "add_to_watchlist", "adjustClimateControl",
  "authenticate_travel", "authenticate_twitter", "book_flight", "cancel_booking", "cancel_order", "cat",
  "cd", "check_tire_pressure", "close_ticket", "comment", "compute_exchange_rate",
  "contact_customer_support", "cp", "create_ticket", "delete_message", "diff", "displayCarStatus",
  "display_log", "divide", "du", "echo", "edit_ticket", "estimate_distance",
  "estimate_drive_feasibility_by_mileage", "fillFuelTank", "filter_stocks_by_price", "find",
  "find_nearest_tire_shop", "follow_user", "fund_account", "gallon_to_liter", "get_account_info",
  "get_all_credit_cards", "get_available_stocks", "get_booking_history", "get_budget_fiscal_year",
  "get_credit_card_balance", "get_current_speed", "get_current_time", "get_flight_cost", "get_message_stats",
  "get_nearest_airport_by_city", "get_order_details", "get_order_history",
  "get_outside_temperature_from_google", "get_outside_temperature_from_weather_com", "get_stock_info",
  "get_symbol_by_name", "get_ticket", "get_transaction_history", "get_tweet", "get_tweet_comments",
  "get_user_id", "get_user_stats", "get_user_tickets", "get_user_tweets", "get_watchlist",
  "get_zipcode_based_on_city", "grep", "imperial_si_conversion", "list_all_airports", "list_all_following",
  "list_users", "liter_to_gallon", "lockDoors", "logarithm", "logout", "ls", "max_value", "mean", "mention",
  "message_get_login_status", "message_login", "min_value", "mkdir", "multiply", "mv", "notify_price_change",
  "percentage", "place_order", "post_tweet", "posting_get_login_status", "power", "pressBrakePedal",
  "purchase_insurance", "pwd", "register_credit_card", "releaseBrakePedal", "remove_stock_from_watchlist",
  "resolve_ticket", "retrieve_invoice", "retweet", "rm", "rmdir", "round_number", "search_messages",
  "search_tweets", "send_message", "setCruiseControl", "setHeadlights", "set_budget_limit", "set_navigation",
  "si_unit_conversion", "sort", "square_root", "standard_deviation", "startEngine", "subtract", "sum_values",
  "tail", "ticket_get_login_status", "ticket_login", "touch", "trading_get_login_status", "trading_login",
  "trading_logout", "travel_get_login_status", "unfollow_user", "verify_traveler_information",
  "view_messages_sent", "wc", "withdraw_funds",
  ]),
  identityTools: Object.freeze([]),
  entityReadTools: Object.freeze([
    "check_tire_pressure", "displayCarStatus", "get_account_info", "get_all_credit_cards", "get_booking_history", "get_credit_card_balance", "get_order_details", "get_order_history", "get_ticket", "get_transaction_history", "get_user_tickets", "retrieve_invoice",
  ]),
});
