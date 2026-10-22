/**
 * Fail-closed secret and home-path redaction for non-benchmark Jev egress (SPEC §5 hygiene; router-v6 §v6.10.7).
 * Pure: no I/O. Every placeholder has the form `[REDACTED_<KIND>]` (no `:`, `@`, `=` or quotes), so the
 * detectors never match their own output and `redactText(redactText(x).text).counts` is empty.
 *
 * Covered: private-key blocks, literal values of secret-like environment variables (e.g. TYPESAFE_API_KEY, whatever its
 * format), `sk-…` keys, AWS access key ids, GitHub tokens, Slack tokens, JWTs, `Bearer …`, `apikey_…` keys, URLs with
 * credentials, .env-style `SECRET_KEY=value` lines, password/token/secret assignments, email addresses, home paths → `~`.
 * The caller (redactState) re-scans the result and refuses when anything is still detected.
 */

export interface RedactionCounts { readonly [kind: string]: number }
export interface RedactionResult { readonly text: string; readonly counts: RedactionCounts }

export interface RedactOptions {
  /** Literal secret values to remove wherever they occur (≥ 8 chars; shorter values are ignored). */
  readonly literals?: readonly string[];
  /** Home directory to replace by `~` (in addition to /Users/<name> and /home/<name>). */
  readonly home?: string | null;
}

const placeholder = (kind: string): string => `[REDACTED_${kind}]`;
const NOT_PLACEHOLDER = "(?!\\[REDACTED_)";

/** Env var names whose values are treated as secrets (literal-value redaction). */
export const SECRET_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIAL|CREDENTIALS|AUTH|COOKIE|SESSION|PRIVATE)/i;

/**
 * Names matching SECRET_ENV_NAME that hold paths or ids, not secrets. Session ids of terminals and agent hosts (Claude
 * Code, Phi, iTerm, macOS) are ids, not credentials; treating them as secrets refused every real-session Jev state whose
 * cwd or audit row contained one (e.g. a Claude Code scratchpad path).
 */
export const NON_SECRET_ENV_NAMES: ReadonlySet<string> = new Set(["PWD", "OLDPWD", "SSH_AUTH_SOCK", "TERM_SESSION_ID", "XPC_SERVICE_NAME",
  "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_SESSION_ID", "PI_SESSION_ID", "PHI_SESSION_ID",
  "ITERM_SESSION_ID", "SECURITYSESSIONID", "TMUX_PANE_SESSION", "WINDOW_SESSION_ID"]);

/** Literal values of secret-like env vars (length ≥ 8), longest first. Values are never logged. */
export function secretEnvLiterals(env: Readonly<Record<string, string | undefined>>): string[] {
  const out = new Set<string>();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string" || v.length < 8) continue;
    if (!SECRET_ENV_NAME.test(k) || NON_SECRET_ENV_NAMES.has(k) || v.startsWith("/")) continue;
    out.add(v);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

interface Rule { readonly kind: string; readonly re: RegExp; readonly replace: (m: string, ...g: string[]) => string }

const ENV_NAME_WORD = "(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIAL|CREDENTIALS|AUTH|COOKIE|PRIVATE)";
const SECRET_KEY_WORD = "(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?|auth[_-]?token)";

/** Ordered rules: the most specific first; placeholders never re-match. */
const RULES: readonly Rule[] = [
  { kind: "PRIVATE_KEY", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----|$)/g, replace: () => placeholder("PRIVATE_KEY") },
  { kind: "SK_KEY", re: /\bsk-[A-Za-z0-9_-]{16,}/g, replace: () => placeholder("SK_KEY") },
  { kind: "AWS_KEY_ID", re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replace: () => placeholder("AWS_KEY_ID") },
  { kind: "GITHUB_TOKEN", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})/g, replace: () => placeholder("GITHUB_TOKEN") },
  { kind: "SLACK_TOKEN", re: /\bxox[abposre]-[A-Za-z0-9-]{10,}/g, replace: () => placeholder("SLACK_TOKEN") },
  { kind: "API_KEY", re: /\bapi[_-]?key[_-][A-Za-z0-9_-]{16,}/gi, replace: () => placeholder("API_KEY") },
  { kind: "JWT", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: () => placeholder("JWT") },
  { kind: "BEARER", re: /\b(Bearer)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replace: (_m, w, sp) => `${w}${sp}${placeholder("BEARER")}` },
  { kind: "AUTH_HEADER", re: /\b((?:Proxy-)?Authorization["']?\s*:\s*["']?)(?!\[REDACTED_)(?!Bearer\s+\[REDACTED_)[^\s"',}][^"'\n,}]*/gi, replace: (_m, lead) => `${lead}${placeholder("AUTH_HEADER")}` },
  { kind: "URL_CREDENTIALS", re: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@[\]]+:[^\s/@[\]]+@/gi, replace: (_m, scheme) => `${scheme}${placeholder("URL_CREDENTIALS")}@` },
  // .env-style line: SOME_SECRET_KEY=value (any value except a placeholder or a ${ref}).
  { kind: "ENV_ASSIGNMENT", re: new RegExp(`^(\\s*(?:export\\s+)?[A-Z_][A-Z0-9_]*${ENV_NAME_WORD}[A-Z0-9_]*\\s*=\\s*)(["']?)${NOT_PLACEHOLDER}(?!\\$\\{)([^\\s"'#]+)\\2`, "gm"),
    replace: (_m, lead, q) => `${lead}${q}${placeholder("ENV_ASSIGNMENT")}${q}` },
  // Quoted assignment: password = "…", "api_key": "…" (≥ 4 chars).
  { kind: "ASSIGNMENT", re: new RegExp(`\\b([A-Za-z0-9_.-]*${SECRET_KEY_WORD}[A-Za-z0-9_.-]*["']?\\s*(?:[:=]|=>)\\s*)(["'\`])${NOT_PLACEHOLDER}([^"'\`\\n]{4,}?)\\2`, "gi"),
    replace: (_m, lead, q) => `${lead}${q}${placeholder("ASSIGNMENT")}${q}` },
  // Unquoted assignment: token: abc123def456 (≥ 8 chars, letters and digits, not a call or a dotted reference).
  { kind: "ASSIGNMENT", re: new RegExp(`\\b([A-Za-z0-9_.-]*${SECRET_KEY_WORD}[A-Za-z0-9_.-]*\\s*(?:[:=]|=>)\\s*)${NOT_PLACEHOLDER}(?=[A-Za-z0-9_+/=-]*[0-9])(?=[A-Za-z0-9_+/=-]*[A-Za-z])([A-Za-z0-9_+/=-]{8,})(?![(.\\w])`, "gi"),
    replace: (_m, lead) => `${lead}${placeholder("ASSIGNMENT")}` },
  { kind: "EMAIL", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, replace: () => placeholder("EMAIL") },
];

const HOME_RE = /\/(?:Users|home)\/[^/\s"'`]+/g;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Redact one string. Throws TypeError on non-string input (callers treat any throw as "do not send"). */
export function redactText(input: string, options: RedactOptions = {}): RedactionResult {
  if (typeof input !== "string") throw new TypeError("redactText: input is not a string");
  const counts: Record<string, number> = {};
  const bump = (k: string, n = 1) => { counts[k] = (counts[k] ?? 0) + n; };
  let text = input;
  for (const lit of options.literals ?? []) {
    if (typeof lit !== "string" || lit.length < 8) continue;
    const parts = text.split(lit);
    if (parts.length > 1) { bump("ENV_SECRET", parts.length - 1); text = parts.join(placeholder("ENV_SECRET")); }
  }
  for (const rule of RULES) {
    text = text.replace(rule.re, (...args: unknown[]) => {
      bump(rule.kind);
      const groups = args.slice(1, -2).map((g) => (typeof g === "string" ? g : ""));
      return rule.replace(args[0] as string, ...groups);
    });
  }
  const home = options.home;
  if (typeof home === "string" && home.length > 1) {
    const re = new RegExp(escapeRe(home.replace(/\/+$/, "")), "g");
    text = text.replace(re, () => { bump("HOME_PATH"); return "~"; });
  }
  text = text.replace(HOME_RE, () => { bump("HOME_PATH"); return "~"; });
  return { text, counts };
}

/** Kinds still detected in `text` (empty = clean). Home paths count as findings too. */
export function detectSecrets(text: string, options: RedactOptions = {}): string[] {
  const { counts } = redactText(text, options);
  return Object.keys(counts).sort();
}
