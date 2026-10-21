/**
 * Session-context signals (revision session-context-v1): what the local session shows at request start, for the
 * deterministic task recognizer (signals v5) and the code-repo start default. Pure: the extension collects raw facts
 * (Phi before_agent_start `event.prompt`, `event.images`, `systemPromptOptions.cwd`; `git` in that cwd) and this module
 * derives features. Nothing here leaves the machine.
 *
 * Repo kinds: `code_repo` (a git work tree with source/config files), `non_code_repo` (a git work tree of prose/data
 * only, e.g. a notes vault), `not_repo`, `unknown` (facts not collected). Only `code_repo` changes recognition; every
 * other kind keeps the message-only behaviour.
 */

/** Raw facts from the session (null = not collected / unknown). */
export interface SessionContextFacts {
  /** `git rev-parse --is-inside-work-tree` succeeded with `true`. */
  readonly isGitRepo: boolean | null;
  /** `git ls-files` (capped by the collector). */
  readonly trackedFiles: readonly string[] | null;
  /** Total tracked files before the cap (≥ trackedFiles.length). */
  readonly trackedFileCount: number | null;
  /** Paths from `git status --porcelain` (modified, added, untracked). */
  readonly dirtyFiles: readonly string[] | null;
  /** Paths touched by the last few commits (`git log -n N --name-only`). */
  readonly recentFiles: readonly string[] | null;
  /** Attached images on this user message (Phi before_agent_start event.images). */
  readonly imageCount: number | null;
}

export const NO_SESSION_CONTEXT: SessionContextFacts = Object.freeze({ isGitRepo: null, trackedFiles: null, trackedFileCount: null, dirtyFiles: null, recentFiles: null, imageCount: null });

export type RepoKind = "code_repo" | "non_code_repo" | "not_repo" | "unknown";

export interface SessionContextSignals {
  readonly revision: typeof SESSION_CONTEXT_REVISION;
  readonly repo: {
    readonly kind: RepoKind;
    readonly fileCount: number | null;
    readonly codeFiles: number;
    /** Language → tracked file count (code languages only), descending. */
    readonly languages: Readonly<Record<string, number>>;
    readonly primaryLanguage: string | null;
    readonly hasTests: boolean | null;
    readonly dirty: boolean | null;
  };
  readonly message: {
    readonly chars: number;
    readonly nonLatinShare: number;
    readonly imageCount: number | null;
    /** Path-like tokens with a source/config extension (or a known build file name). */
    readonly pathTokens: readonly string[];
    /** Path tokens that resolve to a tracked file (full path or basename). */
    readonly repoFileMentions: readonly string[];
    /** Path tokens that resolve to a dirty or recently committed file. */
    readonly recentFileMentions: readonly string[];
    /** Identifier-shaped tokens: `call()`, `a.b.c`, backticked identifiers, camelCase, snake_case. */
    readonly symbols: readonly string[];
    /** A stack trace, an exception/error name, a compiler error line or an exit status. */
    readonly errorOrTrace: boolean;
    /** A code fence or ≥ 3 code-looking lines. */
    readonly codeBlock: boolean;
    /** Names a language in the repo's languages (e.g. "python" in a Python repo). */
    readonly namesRepoLanguage: boolean;
    /** Starts with a code-change verb (add/implement/fix/refactor/rename/migrate/remove/update/bump/…). */
    readonly changeVerbLead: boolean;
  };
  readonly evidence: readonly string[];
}

export const SESSION_CONTEXT_REVISION = "session-context-v1" as const;

/** Extension → language. Config/build files count as code (ops work is software work). */
const EXT_LANG: Readonly<Record<string, string>> = Object.freeze({
  py: "python", pyi: "python", ipynb: "python", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript", mts: "typescript",
  go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", scala: "scala", groovy: "groovy", c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  cs: "csharp", fs: "fsharp", rb: "ruby", php: "php", swift: "swift", m: "objc", mm: "objc", dart: "dart", lua: "lua", pl: "perl", pm: "perl", r: "r", jl: "julia",
  ex: "elixir", exs: "elixir", erl: "erlang", hs: "haskell", ml: "ocaml", clj: "clojure", zig: "zig", nim: "nim", sol: "solidity", vue: "vue", svelte: "svelte",
  sh: "shell", bash: "shell", zsh: "shell", fish: "shell", ps1: "powershell", sql: "sql", html: "html", css: "css", scss: "css", sass: "css", less: "css",
  tf: "terraform", hcl: "terraform", dockerfile: "docker", mk: "make", cmake: "cmake", gradle: "gradle", proto: "protobuf", graphql: "graphql",
  yml: "yaml", yaml: "yaml", toml: "toml",
});
/** Extensionless or special build files. */
const NAME_LANG: Readonly<Record<string, string>> = Object.freeze({
  dockerfile: "docker", makefile: "make", "cmakelists.txt": "cmake", "package.json": "javascript", "cargo.toml": "rust", "go.mod": "go", "pyproject.toml": "python",
  "setup.py": "python", "pom.xml": "java", "build.gradle": "gradle", gemfile: "ruby", rakefile: "ruby", justfile: "make",
});
/** Config-only languages: alone they do not make a code repo (a YAML-only folder is configuration, not a program). */
const CONFIG_ONLY: ReadonlySet<string> = new Set(["yaml", "toml"]);
/** Language names a user may write → the repo language they denote. */
const LANG_WORDS: Readonly<Record<string, string>> = Object.freeze({
  python: "python", javascript: "javascript", js: "javascript", node: "javascript", typescript: "typescript", ts: "typescript", golang: "go", go: "go", rust: "rust",
  java: "java", kotlin: "kotlin", scala: "scala", "c\\+\\+": "cpp", cpp: "cpp", "c#": "csharp", csharp: "csharp", ruby: "ruby", rails: "ruby", php: "php", swift: "swift",
  dart: "dart", flutter: "dart", lua: "lua", perl: "perl", julia: "julia", elixir: "elixir", haskell: "haskell", ocaml: "ocaml", bash: "shell", shell: "shell", sql: "sql",
  html: "html", css: "css", terraform: "terraform", docker: "docker", dockerfile: "docker", cmake: "cmake", vue: "vue", svelte: "svelte", react: "javascript",
});

const basename = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
export function languageOf(path: string): string | null {
  const b = basename(path).toLowerCase();
  if (NAME_LANG[b] !== undefined) return NAME_LANG[b]!;
  if (b.endsWith(".dockerfile") || b.startsWith("dockerfile.")) return "docker";
  const dot = b.lastIndexOf(".");
  if (dot <= 0) return null;
  return EXT_LANG[b.slice(dot + 1)] ?? null;
}
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs|testing)\/|(^|\/)test_[^/]+\.py$|_test\.(go|py|rb|exs|cpp|cc|c)$|\.(test|spec)\.[cm]?[jt]sx?$|(Test|Tests|Spec)\.(java|kt|cs|swift|scala)$|_spec\.rb$/;
export const isTestPath = (p: string): boolean => TEST_PATH.test(p);

/** Share of letters outside the Latin script (0 when no letters). */
function nonLatin(text: string): number {
  const letters = [...text].filter((ch) => /\p{L}/u.test(ch));
  if (letters.length === 0) return 0;
  return letters.filter((ch) => !/\p{Script=Latin}/u.test(ch)).length / letters.length;
}

const PATH_TOKEN = /(?:^|[\s`'"(\[<,:=])((?:[\w.@-]+\/)*[\w@-][\w.@-]*\.[A-Za-z][A-Za-z0-9]{0,9})(?=$|[\s`'"),\]>:;!?]|\.(?:\s|$)|:\d)/gm;
const BUILD_NAMES = /(?:^|[\s`'"(])((?:[\w.-]+\/)*(?:Dockerfile|Makefile|CMakeLists\.txt|Gemfile|Rakefile|Justfile))(?=$|[\s`'"),.:;])/gm;
const URLISH = /^(?:www\.|[\w-]+\.(?:com|org|net|io|ai|dev|edu|gov|co|uk|de)$)/i;
const SYMBOL_PATTERNS: readonly RegExp[] = [
  /`([A-Za-z_$][\w$]*(?:(?:\.|::|->)[A-Za-z_$][\w$]*)*(?:\(\))?)`/g, // backticked identifier
  /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\((?:\)|[\w$"' ,.]{0,40}\))/g, // call
  /\b([a-z_][\w]*(?:\.[A-Za-z_][\w]*){2,})\b/g, // a.b.c
  /\b([a-z]{2,}[A-Z][a-z0-9]+[A-Za-z0-9]*)\b/g, // camelCase (PascalCase brand names such as YouTube are not counted)
  /\b([a-z][a-z0-9]*_[a-z0-9_]+)\b/g, // snake_case
];
const ERROR_TRACE: readonly RegExp[] = [
  /Traceback \(most recent call last\)/,
  /^\s+at [\w.$<>]+ ?\(.*:\d+(:\d+)?\)/m,
  /^\s*File "[^"]+", line \d+/m,
  /\b[A-Z]\w*(Error|Exception)\b/,
  /^\s*(error|fatal|panic)(\[\w+\])?:/im,
  /\berror (TS|CS|C)\d{3,5}\b/,
  /\b(exit(ed)? (with )?(code|status) [1-9]\d*|non-zero exit|segmentation fault|core dumped|stack overflow)\b/i,
];
const CHANGE_VERB_LEAD = /^\s*(please\s+|can you\s+|could you\s+)?(add|implement|fix|refactor|rename|migrate|remove|delete|update|bump|upgrade|extract|split|replace|support|allow|enable|disable|deprecate|expose|handle|wire|port|optimi[sz]e|debug)\b/i;
const CODE_LINE = /[;{}]\s*$|^\s*(def|class|import|from|function|const|let|var|public|private|#include|SELECT|for|if|return)\b/;

export function hasCodeBlock(text: string): boolean {
  if (/```/.test(text)) return true;
  return text.split("\n").filter((l) => CODE_LINE.test(l)).length >= 3;
}

function uniq(xs: Iterable<string>, cap = 20): string[] {
  const out: string[] = [];
  for (const x of xs) if (!out.includes(x)) { out.push(x); if (out.length >= cap) break; }
  return out;
}

export function extractPathTokens(text: string): string[] {
  const found: string[] = [];
  for (const re of [PATH_TOKEN, BUILD_NAMES]) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const tok = m[1]!.replace(/^\.\//, "");
      if (URLISH.test(tok) || /^\d/.test(tok)) continue;
      if (languageOf(tok) === null && !/\.(md|rst|txt|json|xml|csv|ini|cfg|conf|env|lock|ipynb)$/i.test(tok)) continue;
      found.push(tok);
    }
  }
  return uniq(found);
}

export function extractSymbols(text: string): string[] {
  const found: string[] = [];
  for (const re of SYMBOL_PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const s = m[1]!;
      if (s.length < 3 || /^(e\.g|i\.e|etc|vs)$/i.test(s) || /\.(com|org|net|io)$/i.test(s)) continue;
      found.push(s);
    }
  }
  return uniq(found);
}

/** Classify the repo from collected facts (pure). */
export function repoSummary(f: SessionContextFacts): SessionContextSignals["repo"] {
  if (f.isGitRepo === null) return Object.freeze({ kind: "unknown" as const, fileCount: null, codeFiles: 0, languages: Object.freeze({}), primaryLanguage: null, hasTests: null, dirty: null });
  if (f.isGitRepo === false) return Object.freeze({ kind: "not_repo" as const, fileCount: null, codeFiles: 0, languages: Object.freeze({}), primaryLanguage: null, hasTests: null, dirty: null });
  const files = f.trackedFiles ?? [];
  const langs: Record<string, number> = {};
  let code = 0;
  for (const p of files) {
    const l = languageOf(p);
    if (l === null) continue;
    langs[l] = (langs[l] ?? 0) + 1;
    if (!CONFIG_ONLY.has(l)) code++;
  }
  const ranked = Object.entries(langs).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const primary = ranked.find(([l]) => !CONFIG_ONLY.has(l))?.[0] ?? null;
  const total = f.trackedFileCount ?? files.length;
  // A code repo has at least one program file and program files are ≥ 5% of what was listed (or ≥ 20 of them):
  // a notes vault with one helper script stays a non-code repo.
  const kind: RepoKind = f.trackedFiles === null ? "unknown" : code >= 20 || (code >= 1 && code / Math.max(1, files.length) >= 0.05) ? "code_repo" : "non_code_repo";
  return Object.freeze({
    kind, fileCount: total, codeFiles: code, languages: Object.freeze(Object.fromEntries(ranked)), primaryLanguage: primary,
    hasTests: f.trackedFiles === null ? null : files.some(isTestPath), dirty: f.dirtyFiles === null ? null : f.dirtyFiles.length > 0,
  });
}

/** Message + repo facts → features (pure, deterministic). */
export function sessionContextSignals(text: string, facts: SessionContextFacts): SessionContextSignals {
  const t = typeof text === "string" ? text : "";
  const repo = repoSummary(facts);
  const paths = extractPathTokens(t);
  const tracked = facts.trackedFiles ?? [];
  const full = new Set(tracked);
  const base = new Set(tracked.map(basename));
  const resolves = (set: ReadonlySet<string>, bases: ReadonlySet<string>) => (p: string) => set.has(p) || bases.has(basename(p)) || [...set].some((x) => x.endsWith(`/${p}`));
  const repoMentions = repo.kind === "unknown" || repo.kind === "not_repo" ? [] : paths.filter(resolves(full, base));
  const recent = [...(facts.dirtyFiles ?? []), ...(facts.recentFiles ?? [])];
  const recentMentions = paths.filter(resolves(new Set(recent), new Set(recent.map(basename))));
  const symbols = extractSymbols(t);
  const errorOrTrace = ERROR_TRACE.some((re) => re.test(t));
  const codeBlock = hasCodeBlock(t);
  const repoLangs = new Set(Object.keys(repo.languages));
  // A language word, not a file extension (`.ts` in `cli.ts` is a path, counted by pathTokens).
  const namesRepoLanguage = repoLangs.size > 0 && Object.entries(LANG_WORDS).some(([w, l]) => repoLangs.has(l) && new RegExp(`(^|[^\\w#+./])${w}(?![\\w#+])`, "i").test(t));
  const evidence: string[] = [`repo:${repo.kind}`];
  if (repo.primaryLanguage !== null) evidence.push(`lang:${repo.primaryLanguage}`);
  if (repo.hasTests === true) evidence.push("tests");
  if (repo.dirty === true) evidence.push("dirty");
  if (repoMentions.length > 0) evidence.push(`repo-file:${repoMentions.slice(0, 3).join("|")}`);
  else if (paths.length > 0) evidence.push(`path:${paths.slice(0, 3).join("|")}`);
  if (recentMentions.length > 0) evidence.push("recent-file");
  if (symbols.length > 0) evidence.push(`symbols:${symbols.length}`);
  if (errorOrTrace) evidence.push("error-trace");
  if (codeBlock) evidence.push("code-block");
  if (namesRepoLanguage) evidence.push("names-repo-language");
  const changeVerbLead = CHANGE_VERB_LEAD.test(t);
  if (changeVerbLead) evidence.push("change-verb-lead");
  if ((facts.imageCount ?? 0) > 0) evidence.push(`images:${facts.imageCount}`);
  return Object.freeze({
    revision: SESSION_CONTEXT_REVISION, repo,
    message: Object.freeze({ chars: t.length, nonLatinShare: nonLatin(t), imageCount: facts.imageCount, pathTokens: Object.freeze(paths), repoFileMentions: Object.freeze(repoMentions),
      recentFileMentions: Object.freeze(recentMentions), symbols: Object.freeze(symbols), errorOrTrace, codeBlock, namesRepoLanguage, changeVerbLead }),
    evidence: Object.freeze(evidence),
  });
}

// ---------------------------------------------------------------- raw git output → facts (pure; the extension runs git)

/** Collector cap on `git ls-files` lines kept (count is still exact). */
export const TRACKED_FILES_CAP = 20_000;

export interface RawGitOutputs {
  /** stdout of `git rev-parse --is-inside-work-tree`, or null when git failed (not a repo / no git). */
  readonly insideWorkTree: string | null;
  readonly lsFiles: string | null;
  /** `git status --porcelain=v1 --untracked-files=normal`. */
  readonly statusPorcelain: string | null;
  /** `git log -n N --name-only --pretty=format:`. */
  readonly logNames: string | null;
}

const lines = (s: string | null): string[] | null => (s === null ? null : s.split("\n").map((l) => l.trim()).filter((l) => l !== ""));

export function factsFromGit(raw: RawGitOutputs, imageCount: number | null): SessionContextFacts {
  if (raw.insideWorkTree === null || raw.insideWorkTree.trim() !== "true") {
    return Object.freeze({ isGitRepo: false, trackedFiles: null, trackedFileCount: null, dirtyFiles: null, recentFiles: null, imageCount });
  }
  const ls = lines(raw.lsFiles);
  // Porcelain v1 lines are `XY path` with a significant leading space: do not trim before slicing.
  const status = raw.statusPorcelain === null ? null : raw.statusPorcelain.split("\n").filter((l) => l.length > 3).map((l) => { const p = l.slice(3); const arrow = p.indexOf(" -> "); return (arrow >= 0 ? p.slice(arrow + 4) : p).replace(/^"|"$/g, ""); });
  return Object.freeze({
    isGitRepo: true, trackedFiles: ls === null ? null : Object.freeze(ls.slice(0, TRACKED_FILES_CAP)), trackedFileCount: ls?.length ?? null,
    dirtyFiles: status === null ? null : Object.freeze(status), recentFiles: (() => { const r = lines(raw.logNames); return r === null ? null : Object.freeze(uniq(r, 200)); })(), imageCount,
  });
}

/** The git invocations the collector runs (in this order; each one is optional). */
export const SESSION_GIT_COMMANDS = Object.freeze({
  insideWorkTree: ["rev-parse", "--is-inside-work-tree"],
  lsFiles: ["ls-files"],
  statusPorcelain: ["status", "--porcelain=v1", "--untracked-files=normal"],
  logNames: ["log", "-n", "5", "--name-only", "--pretty=format:"],
} as const);

/** Collect facts with an injected git runner (stdout or null on failure). */
export function collectSessionContext(cwd: string, git: (cwd: string, args: readonly string[]) => string | null, imageCount: number | null): SessionContextFacts {
  const inside = git(cwd, SESSION_GIT_COMMANDS.insideWorkTree);
  if (inside === null || inside.trim() !== "true") return factsFromGit({ insideWorkTree: inside, lsFiles: null, statusPorcelain: null, logNames: null }, imageCount);
  return factsFromGit({ insideWorkTree: inside, lsFiles: git(cwd, SESSION_GIT_COMMANDS.lsFiles), statusPorcelain: git(cwd, SESSION_GIT_COMMANDS.statusPorcelain), logNames: git(cwd, SESSION_GIT_COMMANDS.logNames) }, imageCount);
}
