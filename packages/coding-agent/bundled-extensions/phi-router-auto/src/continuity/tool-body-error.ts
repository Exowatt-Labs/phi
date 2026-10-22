/**
 * Tool-result body error detector: recognises errors that a tool server returns
 * as a *normal* payload (Phi `isError === false`) in a short, explicit list of
 * shapes observed in the BFCL and τ² tool servers. It is a measurement signal
 * only (`SignalRow.bodyErrorCount`); it never feeds `errorCountInTurn`,
 * `errorSeverity` or any escalation trigger (docs/spec/continuity-and-caching.md
 * §19: the gate's policy inputs are producer-declared errors).
 *
 * Deliberately not a substring match on "error": a result that *mentions*
 * errors (a ticket titled "Platform Error", a grep hit on "Error detected") is a
 * clean result.
 *
 * Shapes and their sources:
 * - `json_object_error_key`: a JSON object with a top-level `"error"` key. BFCL
 *   multi-turn tool classes return `{"error": "..."}` dicts (gorilla
 *   bfcl_eval/eval_checker/multi_turn_eval/func_source_code/*.py, e.g.
 *   vehicle_control.py `return {"error": "Fuel tank is empty."}`); the BFCL task
 *   server serialises dict results with `json.dumps` (eval/bfcl/bfcl-task-server.py).
 * - `python_repr_error_key`: `{'error': ...}` or `[{'error': ...}]`. Non-dict BFCL
 *   results are serialised with `str()`, so ticket_api.py `get_user_tickets`
 *   (`return [{"error": "User not authenticated. ..."}]`) reaches the model as a
 *   Python repr list.
 * - `error_prefix`: text starting with `Error: ` (τ² `Environment.get_response`,
 *   src/tau2/environment/environment.py: `resp = f"Error: {e}"`) or
 *   `Error during execution: ` (eval/bfcl/bfcl-task-server.py tool dispatch).
 *   Both servers also set the Phi-level error flag for these, so a result may be
 *   counted under both `errorCountInTurn` and `bodyErrorCount`.
 */

export type ToolBodyErrorShape = "json_object_error_key" | "python_repr_error_key" | "error_prefix";

export type ToolBodyErrorDetection =
  | { readonly kind: "none" }
  | { readonly kind: "error"; readonly shape: ToolBodyErrorShape };

const NONE: ToolBodyErrorDetection = Object.freeze({ kind: "none" });

const ERROR_PREFIXES = ["Error: ", "Error during execution: "] as const;
const PYTHON_REPR_ERROR_KEY = /^\[?\{'error':\s/u;

/** Text of a Phi tool-result `content` (string or text blocks); non-text content is empty. */
export function toolResultBodyText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: string; text: string } => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

export function detectToolBodyError(text: string): ToolBodyErrorDetection {
  const trimmed = text.trim();
  if (trimmed.length === 0) return NONE;
  for (const prefix of ERROR_PREFIXES) {
    if (trimmed.startsWith(prefix)) return { kind: "error", shape: "error_prefix" };
  }
  if (PYTHON_REPR_ERROR_KEY.test(trimmed)) return { kind: "error", shape: "python_repr_error_key" };
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return NONE; // malformed JSON is not evidence of an error
    }
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Object.hasOwn(parsed, "error")) {
      return { kind: "error", shape: "json_object_error_key" };
    }
  }
  return NONE;
}

export function isToolBodyError(content: unknown): boolean {
  return detectToolBodyError(toolResultBodyText(content)).kind === "error";
}
