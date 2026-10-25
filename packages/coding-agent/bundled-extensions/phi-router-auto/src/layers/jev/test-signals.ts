/**
 * General test / verification-run signal (params.v6.testSignals "general"; docs/spec/router-v6.md §v6.4 "Tests and
 * commands"). Pure, no imports, so swe-step-context.ts (Jev step context, rule failure kind) and the router modules use
 * the same reading.
 *
 * Detection is by the structure of one shell command: the line is split into segments (quotes, heredoc bodies, comments
 * and `$(…)` respected), each segment is unwrapped (env assignments, timers, runners such as `uv run` / `npx` /
 * `bundle exec`, `python -m X`, `bash -c '…'`), and its argv is matched against ONE declarative table of runner families
 * (RUNNER_FAMILIES, confidence high). Generic fallbacks carry their own confidence: a task-runner target whose name has a
 * test/spec/check word (medium), a script whose file name is exactly such a word (medium) or contains one (low; it counts
 * only when the output shows a test summary).
 *
 * Outcome: the call's exit code when it belongs to the test segment (last segment; an `&&` chain or `set -e` / pipefail
 * after it, where only exit 0 is attributable; an echoed `$?`), else the output's summary (counts with passed / failed /
 * errors, runner pass / fail lines, compile / collection error markers, no-tests markers). Timeouts and kills are their own
 * outcome. Anything else is `unknown`, which no caller reads as a pass.
 */

export const TEST_SIGNALS_REVISION = "test-signals/general-v1" as const;
/** `legacy` = the pre-switch detectors (isTestRunCommand / TEST_COMMAND); `general` = this module. */
export type TestSignalsMode = "legacy" | "general";
export const TEST_SIGNALS_MODES = ["general"] as const;

export type TestConfidence = "high" | "medium" | "low";
/** `timeout` = timed out or killed by a signal; `error` = the tests could not run (compile / import / collection error). */
export type TestOutcome = "pass" | "fail" | "error" | "no_tests" | "timeout" | "unknown";
export const TEST_OUTCOMES: readonly TestOutcome[] = ["pass", "fail", "error", "no_tests", "timeout", "unknown"];
/** Outcomes that are evidence of a failing verification (unknown and no_tests are not). */
export const isFailingOutcome = (o: TestOutcome): boolean => o === "fail" || o === "error" || o === "timeout";

// ---------------------------------------------------------------- the runner-family table (data, not branches)

export interface RunnerFamily {
  readonly id: string;
  readonly ecosystem: string;
  /** Command basenames after unwrapping (`.venv/bin/pytest` → pytest, `./gradlew` → gradlew). */
  readonly bins: readonly string[];
  /** The first positional argument must be one of these (`go test`, `cargo nextest`). */
  readonly sub?: readonly string[];
  /** Some argument must match (maven phases, gradle tasks, `zig build test`). */
  readonly task?: RegExp;
  /** An argument that must be present (`node --test`). */
  readonly flag?: string;
  /** Runner exit codes with a fixed meaning. */
  readonly exitCodes?: Readonly<Record<number, "no_tests" | "error">>;
  /** An argument that makes the invocation build / list / skip instead of running tests (`--no-run`, `-DskipTests`). */
  readonly skipArgs?: RegExp;
  /** The positional after the subcommand that lists / archives instead of running (`cargo nextest list`). */
  readonly skipSecond?: readonly string[];
  /** Options whose value excludes a task (`./gradlew test -x test`): an excluded task matching `task` is not run. */
  readonly excludeTaskFlags?: readonly string[];
  /** Options naming environments / sessions (`tox -e lint`, `nox -s lint`): when every named one is a lint / format / type / docs env, no tests run. */
  readonly envFlags?: readonly string[];
}

export const RUNNER_FAMILIES: readonly RunnerFamily[] = Object.freeze([
  { id: "pytest", ecosystem: "python", bins: ["pytest", "py.test"], exitCodes: { 2: "error", 3: "error", 4: "error", 5: "no_tests" } },
  { id: "unittest", ecosystem: "python", bins: ["unittest"], exitCodes: { 5: "no_tests" } },
  { id: "tox-nox", ecosystem: "python", bins: ["tox", "nox"], envFlags: ["-e", "--env", "-s", "--session", "--sessions"] },
  { id: "nose-trial", ecosystem: "python", bins: ["nosetests", "nose2", "trial", "green", "ward"] },
  { id: "runtests", ecosystem: "python", bins: ["runtests.py", "runtests"] },
  { id: "django", ecosystem: "python", bins: ["manage.py", "django-admin", "django"], sub: ["test"] },
  { id: "setup-py", ecosystem: "python", bins: ["setup.py"], sub: ["test"] },
  { id: "hatch", ecosystem: "python", bins: ["hatch"], sub: ["test"] },
  { id: "go-test", ecosystem: "go", bins: ["go"], sub: ["test"], skipArgs: /^-(c|i)$/ },
  { id: "go-runners", ecosystem: "go", bins: ["gotestsum", "ginkgo"] },
  { id: "cargo-test", ecosystem: "rust", bins: ["cargo"], sub: ["test", "t"], skipArgs: /^--no-run$/ },
  { id: "cargo-nextest", ecosystem: "rust", bins: ["cargo"], sub: ["nextest"], skipArgs: /^--no-run$/, skipSecond: ["list", "archive", "show-config", "self"] },
  { id: "pm-test", ecosystem: "js", bins: ["npm", "pnpm", "yarn", "bun", "deno"], sub: ["test", "t", "tst"] },
  { id: "js-runners", ecosystem: "js", bins: ["jest", "vitest", "mocha", "ava", "tap", "tape", "jasmine", "karma", "uvu", "c8", "nyc"] },
  { id: "js-e2e", ecosystem: "js", bins: ["playwright", "cypress"], sub: ["test", "run"] },
  { id: "node-test", ecosystem: "js", bins: ["node", "tsx"], flag: "--test" },
  { id: "maven", ecosystem: "jvm", bins: ["mvn", "mvnw"], task: /^(test|verify|integration-test|surefire:test|failsafe:integration-test)$/, skipArgs: /^-D(skipTests|maven\.test\.skip)(=true)?$/ },
  { id: "gradle", ecosystem: "jvm", bins: ["gradle", "gradlew"], task: /^(\S*:)?(test|check|[a-z]\w*Test|connectedCheck)$/, excludeTaskFlags: ["-x", "--exclude-task"], skipArgs: /^(-m|--dry-run)$/ },
  { id: "sbt-lein", ecosystem: "jvm", bins: ["sbt", "lein"], task: /^(test|testOnly|testQuick|\S+\/test)$/ },
  { id: "dotnet", ecosystem: "dotnet", bins: ["dotnet"], sub: ["test", "vstest"] },
  { id: "ctest", ecosystem: "c-cpp", bins: ["ctest"] },
  { id: "meson", ecosystem: "c-cpp", bins: ["meson"], sub: ["test"] },
  { id: "bazel-like", ecosystem: "build-system", bins: ["bazel", "bazelisk", "buck", "buck2", "pants"], sub: ["test"] },
  { id: "rspec", ecosystem: "ruby", bins: ["rspec"] },
  { id: "rake-rails", ecosystem: "ruby", bins: ["rake", "rails"], sub: ["test", "spec"] },
  { id: "phpunit", ecosystem: "php", bins: ["phpunit", "pest", "paratest"] },
  { id: "composer", ecosystem: "php", bins: ["composer"], sub: ["test"] },
  { id: "mix", ecosystem: "elixir", bins: ["mix"], sub: ["test"] },
  { id: "swift", ecosystem: "swift", bins: ["swift"], sub: ["test"] },
  { id: "xcodebuild", ecosystem: "swift", bins: ["xcodebuild"], task: /^test$/ },
  { id: "haskell", ecosystem: "haskell", bins: ["stack", "cabal"], sub: ["test"] },
  { id: "dart", ecosystem: "dart", bins: ["dart", "flutter"], sub: ["test"] },
  { id: "zig", ecosystem: "zig", bins: ["zig"], sub: ["build"], task: /^test$/ },
  { id: "perl-prove", ecosystem: "perl", bins: ["prove"] },
  { id: "shell-tests", ecosystem: "shell", bins: ["bats", "shellspec"] },
  { id: "lua-busted", ecosystem: "lua", bins: ["busted"] },
  { id: "r-check", ecosystem: "r", bins: ["R"], sub: ["CMD"], task: /^check$/ },
] satisfies RunnerFamily[]);

/** Task runners whose positional argument names a target / script (generic fallback, medium). */
const TASK_RUNNERS: Readonly<Record<string, { readonly runSubs: readonly string[]; readonly scriptAnywhere: boolean }>> = Object.freeze({
  npm: { runSubs: ["run", "run-script"], scriptAnywhere: false },
  pnpm: { runSubs: ["run"], scriptAnywhere: true },
  yarn: { runSubs: ["run"], scriptAnywhere: true },
  bun: { runSubs: ["run"], scriptAnywhere: true },
  deno: { runSubs: ["task"], scriptAnywhere: false },
  composer: { runSubs: ["run", "run-script"], scriptAnywhere: true },
  turbo: { runSubs: ["run"], scriptAnywhere: true },
  nx: { runSubs: ["run"], scriptAnywhere: true },
  lerna: { runSubs: ["run"], scriptAnywhere: false },
  make: { runSubs: [], scriptAnywhere: true },
  gmake: { runSubs: [], scriptAnywhere: true },
  ninja: { runSubs: [], scriptAnywhere: true },
  just: { runSubs: [], scriptAnywhere: true },
  task: { runSubs: [], scriptAnywhere: true },
  mage: { runSubs: [], scriptAnywhere: true },
  invoke: { runSubs: [], scriptAnywhere: true },
  rake: { runSubs: [], scriptAnywhere: true },
  tox: { runSubs: [], scriptAnywhere: false },
});
/** Task-runner options that print instead of running (`make -n test`). */
const TASK_RUNNER_DRY_RUN: Readonly<Record<string, RegExp>> = Object.freeze({ make: /^(-n|--dry-run|--just-print|--recon|-q|--question)$/, gmake: /^(-n|--dry-run|--just-print|--recon|-q|--question)$/,
  ninja: /^-n$/, just: /^(--dry-run|-n|--list|-l|--show|-s|--summary)$/, task: /^(--dry|-n|--list|-l|--summary)$/, npm: /^--dry-run$/ });
/** Package-manager built-ins that are never a script name (`pnpm install`, `yarn add`). */
const PM_BUILTINS = new Set(["install", "i", "ci", "add", "remove", "rm", "uninstall", "update", "upgrade", "up", "exec", "dlx", "x", "create", "init", "why", "list", "ls", "link",
  "unlink", "publish", "pack", "outdated", "audit", "config", "cache", "info", "view", "global", "workspace", "workspaces", "install-test", "version", "help", "login", "logout", "prune", "dedupe", "rebuild"]);
/** Words that make a target / script name a test or verification (split on non-alphanumerics and camelCase). */
const TEST_WORDS = new Set(["test", "tests", "testing", "spec", "specs", "check", "checks", "verify", "e2e", "unittest", "unittests", "pytest", "jest", "vitest", "mocha", "runtests"]);
/** Words that make a name a lint / format / type / build / install step even when it also says check / test. */
const NON_TEST_WORDS = new Set(["lint", "lints", "linter", "format", "fmt", "prettier", "eslint", "style", "stylelint", "type", "types", "typecheck", "typing", "typings", "tsc",
  "mypy", "pyright", "spell", "spelling", "audit", "deps", "license", "licenses", "links", "clippy", "vet", "build", "install", "clean", "compile", "docs", "doc"]);
/** Script stems that are exactly a test runner (medium); other test-word stems are low. */
const EXACT_SCRIPT_STEMS = new Set(["test", "tests", "check", "checks", "runtests", "run_tests", "run-tests", "runtest", "run_test", "run-test", "test_all", "test-all", "testall",
  "check_all", "check-all", "ci", "spec", "specs"]);
/** Interpreters that run a script file (`python x.py`, `bash x.sh`); the script name is then the fallback subject. */
const SCRIPT_INTERPRETERS = /^(python[\d.]*|pypy3?|node|bash|sh|zsh|dash|ruby|perl|php|Rscript|tsx|ts-node|bun|deno)$/;
const SCRIPT_EXT = /\.(py|sh|bash|js|mjs|cjs|ts|rb|pl|php|R)$/;
/** Arguments that ask a runner for information only (versions, help, collection / listing). */
const INFO_ONLY_ARGS = new Set(["--version", "-V", "--help", "-h", "--collect-only", "--co", "--listTests", "--list-tests", "-list", "--list", "--fixtures", "--markers", "--showconfig", "--dry-run"]);

// ---------------------------------------------------------------- wrappers (data)

/** Wrappers that run the rest of the line, with the options of each that take a separate value. */
const PLAIN_WRAPPERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  sudo: ["-u", "-g", "-C", "-D"], time: ["-o", "-f"], env: ["-u", "-C", "-S"], nice: ["-n"], exec: ["-a"], command: [], nohup: [], "xvfb-run": ["-s", "-n", "-e", "-f"], stdbuf: [],
  ionice: ["-c", "-n", "-p"], caffeinate: ["-t", "-w"], chronic: [], unbuffer: [], npx: ["-p", "--package"], bunx: ["-p", "--package"], pnpx: [], uvx: ["--from", "--with", "--python", "-p"],
  dotenv: ["-f", "-e", "-c"], xargs: ["-n", "-I", "-L", "-P", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file"], timeout: ["-s", "-k", "--signal", "--kill-after"], gtimeout: ["-s", "-k", "--signal", "--kill-after"],
});
const DURATION_WRAPPERS = new Set(["timeout", "gtimeout"]);
/** `<tool> <sub> …` wrappers that run the rest (`uv run pytest`, `bundle exec rspec`, `pnpm exec jest`), with their value options. */
const RUN_WRAPPERS: Readonly<Record<string, { readonly subs: readonly string[]; readonly valueOptions: readonly string[] }>> = Object.freeze({
  uv: { subs: ["run", "tool"], valueOptions: ["--with", "--with-requirements", "--with-editable", "--python", "-p", "--project", "--directory", "--package", "--group", "--extra", "--env-file", "--index", "--index-url", "--extra-index-url", "--only-group", "--from"] },
  poetry: { subs: ["run"], valueOptions: ["-C", "--directory", "-P", "--project"] }, pdm: { subs: ["run"], valueOptions: ["-p", "--project"] }, hatch: { subs: ["run"], valueOptions: ["-e", "--env"] },
  pipenv: { subs: ["run"], valueOptions: [] }, rye: { subs: ["run"], valueOptions: [] }, pixi: { subs: ["run"], valueOptions: ["-e", "--environment", "--manifest-path"] }, pipx: { subs: ["run"], valueOptions: ["--spec"] },
  conda: { subs: ["run"], valueOptions: ["-n", "--name", "-p", "--prefix"] }, mamba: { subs: ["run"], valueOptions: ["-n", "--name", "-p", "--prefix"] }, micromamba: { subs: ["run"], valueOptions: ["-n", "--name", "-p", "--prefix"] },
  bundle: { subs: ["exec"], valueOptions: ["--gemfile"] }, pnpm: { subs: ["exec", "dlx"], valueOptions: ["-C", "--dir", "--filter", "-F"] }, yarn: { subs: ["exec", "dlx"], valueOptions: ["--cwd"] },
  npm: { subs: ["exec"], valueOptions: ["--prefix", "-w", "--workspace", "-C"] },
});
/** Runner options (before the subcommand) that take a value, for finding the first positional (`npm --prefix web test`, `make -C build check`). */
const RUNNER_VALUE_OPTIONS = new Set(["--prefix", "-C", "--cwd", "--filter", "-F", "-w", "--workspace", "--dir", "--manifest-path", "-f", "--file", "--makefile", "--justfile"]);
const SHELLS = /^(bash|sh|zsh|dash|ksh)$/;
const PYTHONS = /^(python[\d.]*|py|pypy3?)$/;

const base = (x: string): string => x.slice(x.lastIndexOf("/") + 1);

// ---------------------------------------------------------------- shell segmentation

export type Connector = "&&" | "||" | ";" | "|" | "&" | "nl";
export interface ShellSegment {
  readonly text: string;
  readonly words: readonly string[];
  /** Connector after this segment (null for the last). */
  readonly after: Connector | null;
}

/**
 * Split a shell line into simple-command segments. Quotes are removed from words, `$(…)` / backticks stay inside one word,
 * heredoc bodies and comments are skipped, redirections (`> f`, `2>&1`, `&>f`) are dropped, `( { } )` grouping tokens and a
 * leading function definition `name()` are ignored. Not a full shell parser: anything it cannot follow stays inside a word.
 */
export function splitShell(command: string): ShellSegment[] {
  const s = command.replace(/\\\r?\n/g, " ");
  const segs: ShellSegment[] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let text = "";
  const heredocs: { delim: string; strip: boolean }[] = [];
  let pendingRedirect = false;
  const endWord = () => {
    if (!inWord) return;
    const w = word;
    word = ""; inWord = false;
    if (pendingRedirect) { pendingRedirect = false; return; }
    if (/^\d*(>>?|<|>&|<&|&>>?)$/.test(w) || w === "<<<") { pendingRedirect = true; return; }
    if (/^\d*(>>?|<|&>>?|>&|<&)\S/.test(w)) return; // >file, 2>&1, &>/dev/null
    if (w === "(" || w === ")" || w === "{" || w === "}" || w === "!" || /^[A-Za-z_][\w-]*\(\)$/.test(w)) return;
    words.push(w);
  };
  const endSeg = (after: Connector | null) => {
    endWord();
    pendingRedirect = false;
    if (words.length > 0 || text.trim() !== "") segs.push({ text: text.trim(), words, after });
    else if (segs.length > 0 && after !== null) segs[segs.length - 1] = { ...segs[segs.length - 1]!, after };
    words = []; text = "";
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "'" ) {
      const j = s.indexOf("'", i + 1);
      const end = j < 0 ? s.length : j;
      word += s.slice(i + 1, end); inWord = true; text += s.slice(i, end + 1); i = end + 1; continue;
    }
    if (c === "\"") {
      let j = i + 1;
      let buf = "";
      while (j < s.length && s[j] !== "\"") { if (s[j] === "\\" && j + 1 < s.length) { buf += s[j + 1]; j += 2; continue; } buf += s[j]; j += 1; }
      word += buf; inWord = true; text += s.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === "`" || (c === "$" && s[i + 1] === "(")) {
      // keep command / arithmetic substitutions inside the current word
      let depth = 0, j = i;
      if (c === "`") { const k = s.indexOf("`", i + 1); j = k < 0 ? s.length : k + 1; }
      else { for (j = i + 1; j < s.length; j++) { if (s[j] === "(") depth += 1; else if (s[j] === ")") { depth -= 1; if (depth === 0) { j += 1; break; } } } }
      word += s.slice(i, j); inWord = true; text += s.slice(i, j); i = j; continue;
    }
    if (c === "\\" && i + 1 < s.length) { word += s[i + 1]; inWord = true; text += s.slice(i, i + 2); i += 2; continue; }
    if (c === "(" && inWord && /^[A-Za-z_]\w*\+?=$/.test(word)) {
      // array assignment NAME=(a b c): one word
      const k = s.indexOf(")", i);
      const end = k < 0 ? s.length : k + 1;
      word += s.slice(i, end); text += s.slice(i, end); i = end; continue;
    }
    if (c === "#" && !inWord) { const k = s.indexOf("\n", i); i = k < 0 ? s.length : k; continue; }
    if (c === "<" && s[i + 1] === "<" && s[i + 2] !== "<") {
      const m = /^<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/.exec(s.slice(i));
      if (m !== null) { endWord(); heredocs.push({ delim: m[3]!, strip: m[1] === "-" }); text += m[0]; i += m[0].length; continue; }
    }
    if (c === "\n") {
      endSeg("nl");
      i += 1;
      while (heredocs.length > 0) {
        const h = heredocs.shift()!;
        for (;;) {
          if (i >= s.length) break;
          const k = s.indexOf("\n", i);
          const line = s.slice(i, k < 0 ? s.length : k);
          i = k < 0 ? s.length : k + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line).trim() === h.delim) break;
        }
      }
      continue;
    }
    if (c === "&" && s[i + 1] === "&") { endSeg("&&"); i += 2; continue; }
    if (c === "|" && s[i + 1] === "|") { endSeg("||"); i += 2; continue; }
    if (c === "|") { endSeg("|"); i += s[i + 1] === "&" ? 2 : 1; continue; }
    if (c === ";") { endSeg(";"); i += s[i + 1] === ";" ? 2 : 1; continue; }
    if (c === "&" && s[i + 1] !== ">" && s[i - 1] !== ">" && s[i - 1] !== "<") { endSeg("&"); i += 1; continue; }
    if (c === " " || c === "\t" || c === "\r") { endWord(); text += c; i += 1; continue; }
    if (c === "(" && s[i + 1] === ")") { word = ""; inWord = false; text += "()"; i += 2; continue; } // function definition name()
    if ((c === "(" || c === ")") && !inWord) { endWord(); text += c; i += 1; continue; }
    if (c === ")" && inWord) { endWord(); text += c; i += 1; continue; }
    word += c; inWord = true; text += c; i += 1;
  }
  endSeg(null);
  return segs;
}

// ---------------------------------------------------------------- detection

export interface TestRunDetection {
  readonly family: string;
  readonly ecosystem: string;
  readonly confidence: TestConfidence;
  /** `family` table row, a task-runner target (`named_target`) or a script file name (`named_script`). */
  readonly via: "family" | "named_target" | "named_script";
  /** The test segment's words (clipped). */
  readonly words: readonly string[];
  /**
   * Whose exit code the call reports: `exit` = the test segment's; `zero_only` = exit 0 implies the test segment exited 0
   * (`&&` chain / `set -e` / pipefail after it); `echo` = the test's `$?` is echoed (echoPattern); `none` = not attributable.
   */
  readonly exit: "exit" | "zero_only" | "echo" | "none";
  readonly echoPattern?: string;
  /** The echoed status is attributable only when it is 0 (a predecessor in an `&&` chain may have failed instead). */
  readonly echoZeroOnly?: true;
  /** False when an earlier test command of the line is not covered by the attributed status (`jest; tsc`): its failure lines still count. */
  readonly exitCoversAll: boolean;
  readonly exitCodes?: Readonly<Record<number, "no_tests" | "error">>;
}

const nameWords = (name: string): string[] =>
  name.replace(/\.[A-Za-z0-9]+$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== "");
const testNamed = (name: string): boolean => { const w = nameWords(name); return w.some((x) => TEST_WORDS.has(x)) && !w.some((x) => NON_TEST_WORDS.has(x)); };

/** Unwrap wrappers; returns argv of what runs, or a nested shell string (`bash -c '…'`). */
/** `docker [compose] run|exec [opts] <service|image> cmd…` options that take a value. */
const DOCKER_VALUE_OPTIONS = ["-e", "--env", "--env-file", "-w", "--workdir", "-v", "--volume", "-u", "--user", "--name", "-p", "--publish", "--entrypoint", "--network", "-l", "--label",
  "--platform", "--mount", "--profile", "-f", "--file", "--project-name"];

const NODE_VALUE_OPTIONS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--input-type", "--title"]);
const NODE_EVAL_OPTIONS = new Set(["-e", "--eval", "-p", "--print", "--test", "-"]);
const NODE_INFO_OPTIONS = new Set(["--help", "-h", "--version", "-v"]);
/** JS runner bins a `node_modules` package path can name (the js families of RUNNER_FAMILIES). */
const JS_RUNNER_BINS = new Set(RUNNER_FAMILIES.filter((f) => f.ecosystem === "js" && f.id !== "pm-test" && f.id !== "node-test").flatMap((f) => f.bins));
/** The runner a script path inside `node_modules` runs (`node_modules/.bin/jest`, `node_modules/vitest/dist/cli.js`, `node_modules/@playwright/test/cli.js`), or null. */
function nodeModulesRunner(path: string): string | null {
  const m = /(?:^|\/)node_modules\/(?:\.bin\/([^/]+)$|(?:@([^/]+)\/)?([^/.][^/]*)\/)/.exec(path);
  if (m === null) return null;
  const candidates = m[1] !== undefined ? [m[1].replace(/\.(c|m)?js$/, "")] : [m[3]!, ...(m[2] === undefined ? [] : [m[2]])];
  return candidates.find((c) => JS_RUNNER_BINS.has(c)) ?? null;
}

function unwrap(words: readonly string[]): { argv: readonly string[]; nested: string | null; viaRunner: boolean } {
  let t = [...words];
  let viaRunner = false;
  const skipOpts = (valueOptions: readonly string[]) => { while (t[0] !== undefined && /^[-+]/.test(t[0])) { const o = t.shift()!; if (valueOptions.includes(o)) t.shift(); } };
  for (let guard = 0; guard < 16 && t.length > 0; guard++) {
    const h = base(t[0]!);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]!)) { t.shift(); continue; }
    const pw = Object.hasOwn(PLAIN_WRAPPERS, h) ? PLAIN_WRAPPERS[h]! : null;
    if (DURATION_WRAPPERS.has(h)) { t.shift(); skipOpts(pw ?? []); t.shift(); continue; }
    if (pw !== null) { t.shift(); while (t[0] !== undefined && (/^[-+]/.test(t[0]) || (h === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])))) { const o = t.shift()!; if (pw.includes(o)) t.shift(); } continue; }
    const rw = Object.hasOwn(RUN_WRAPPERS, h) ? RUN_WRAPPERS[h]! : undefined;
    if (rw !== undefined) {
      // options may come before the run subcommand (`uv --project x run pytest`)
      let k = 1;
      while (t[k] !== undefined && /^-/.test(t[k]!)) k += rw.valueOptions.includes(t[k]!) ? 2 : 1;
      if (h === "uv" && t[k] === "tool") {
        k += 1;
        while (t[k] !== undefined && /^-/.test(t[k]!)) k += rw.valueOptions.includes(t[k]!) ? 2 : 1;
        if (t[k] === "run") { t = t.slice(k + 1); skipOpts(rw.valueOptions); viaRunner = true; continue; }
      }
      if (t[k] !== undefined && rw.subs.includes(t[k]!)) { t = t.slice(k + 1); skipOpts(rw.valueOptions); viaRunner = true; continue; }
    }
    // Containers: `docker compose run --rm app pytest`, `docker-compose exec -T web …`, `docker run img go test` → what runs inside.
    const dockerSub = h === "docker" && t[1] === "compose" ? 2 : (h === "docker" || h === "docker-compose" || h === "podman") ? 1 : -1;
    if (dockerSub > 0) {
      let k = dockerSub;
      while (t[k] !== undefined && /^-/.test(t[k]!)) k += DOCKER_VALUE_OPTIONS.includes(t[k]!) ? 2 : 1;
      if (t[k] === "run" || t[k] === "exec") {
        k += 1;
        while (t[k] !== undefined && /^-/.test(t[k]!)) k += DOCKER_VALUE_OPTIONS.includes(t[k]!) ? 2 : 1;
        t = t.slice(k + 1); // past the service / container / image
        continue;
      }
      break;
    }
    if (SHELLS.test(h)) {
      const ci = t.findIndex((x, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(x));
      if (ci > 0 && t[ci + 1] !== undefined) return { argv: [], nested: t[ci + 1]!, viaRunner };
      break;
    }
    if (PYTHONS.test(h)) {
      let k = 1;
      while (t[k] !== undefined && t[k]!.startsWith("-") && t[k] !== "-m" && t[k] !== "-c") k += ["-W", "-X"].includes(t[k]!) ? 2 : 1;
      if (t[k] === "-m" && t[k + 1] !== undefined) { t = t.slice(k + 1); continue; }
      // `python x.py args`: the script runs (manage.py test, runtests.py, setup.py test, test_x.py).
      if (t[k] !== undefined && t[k] !== "-c" && t[k] !== "-") { t = t.slice(k); continue; }
      break;
    }
    // A runner's Node CLI entry point (`node ../../node_modules/vitest/dist/cli.js --run`, `node node_modules/.bin/jest`) → the runner.
    if (h === "node") {
      let k = 1;
      while (t[k] !== undefined && t[k]!.startsWith("-") && !NODE_EVAL_OPTIONS.has(t[k]!)) {
        if (NODE_INFO_OPTIONS.has(t[k]!)) return { argv: [], nested: null, viaRunner };
        k += NODE_VALUE_OPTIONS.has(t[k]!) ? 2 : 1;
      }
      const bin = t[k] === undefined ? null : nodeModulesRunner(t[k]!);
      if (bin !== null) { t = [bin, ...t.slice(k + 1)]; continue; }
      break;
    }
    if (h === "coverage" && t[1] === "run") { t = t.slice(2); while (t[0] !== undefined && t[0].startsWith("-") && t[0] !== "-m") { const o = t.shift()!; if (["--rcfile", "--source", "--omit", "--include", "--data-file"].includes(o)) t.shift(); } if (t[0] === "-m") t.shift(); continue; }
    break;
  }
  return { argv: t, nested: null, viaRunner };
}

function positionals(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (/^[-+]/.test(a)) { if (RUNNER_VALUE_OPTIONS.has(a)) k += 1; continue; }
    out.push(a);
  }
  return out;
}

function matchArgv(argv: readonly string[]): Omit<TestRunDetection, "exit" | "echoPattern" | "exitCoversAll"> | null {
  if (argv.length === 0) return null;
  const head = base(argv[0]!).replace(/\.(bat|cmd|exe)$/i, "");
  const args = argv.slice(1);
  if (args.some((a) => INFO_ONLY_ARGS.has(a))) return null;
  const pos = positionals(args);
  const words = argv.slice(0, 8);
  for (const f of RUNNER_FAMILIES) {
    if (!f.bins.includes(head)) continue;
    if (f.flag !== undefined && !args.includes(f.flag)) continue;
    if (f.sub !== undefined && !(pos[0] !== undefined && f.sub.includes(pos[0]))) continue;
    if (f.task !== undefined && !args.some((a) => f.task!.test(a))) continue;
    // Builds, lists or skips instead of running tests: not a test run (no other family row applies either).
    if (f.skipArgs !== undefined && args.some((a) => f.skipArgs!.test(a))) return null;
    if (f.skipSecond !== undefined && pos[1] !== undefined && f.skipSecond.includes(pos[1])) return null;
    if (f.excludeTaskFlags !== undefined && f.task !== undefined) {
      const excluded = args.flatMap((a, i) => (f.excludeTaskFlags!.includes(a) && args[i + 1] !== undefined ? [args[i + 1]!] : []));
      const requested = args.filter((a, i) => f.task!.test(a) && !(i > 0 && f.excludeTaskFlags!.includes(args[i - 1]!)));
      const norm = (t: string) => t.replace(/^:/, "");
      if (requested.length > 0 && requested.every((r) => excluded.some((x) => norm(x) === norm(r)))) return null;
    }
    if (f.envFlags !== undefined) {
      const envs = args.flatMap((a, i) => {
        const eq = /^(--?[\w-]+)=(.*)$/.exec(a);
        if (eq !== null && f.envFlags!.includes(eq[1]!)) return eq[2]!.split(",");
        return f.envFlags!.includes(a) && args[i + 1] !== undefined ? args[i + 1]!.split(",") : [];
      }).filter((x) => x !== "");
      if (envs.length > 0 && envs.every((e) => nameWords(e).some((w) => NON_TEST_WORDS.has(w)))) return null;
    }
    return { family: f.id, ecosystem: f.ecosystem, confidence: "high", via: "family", words, ...(f.exitCodes === undefined ? {} : { exitCodes: f.exitCodes }) };
  }
  const tr = TASK_RUNNERS[head];
  if (tr !== undefined) {
    const dry = TASK_RUNNER_DRY_RUN[head];
    if (dry !== undefined && args.some((a) => dry.test(a))) return null;
    let p = pos;
    if (p[0] === "workspace" && (head === "yarn" || head === "pnpm")) p = p.slice(2);
    let targets: string[] = [];
    if (p[0] !== undefined && tr.runSubs.includes(p[0])) targets = p.slice(1, 2);
    else if (tr.scriptAnywhere && !(p[0] !== undefined && PM_BUILTINS.has(p[0]))) targets = ["npm", "pnpm", "yarn", "bun", "composer"].includes(head) ? p.slice(0, 1) : p;
    if (targets.some(testNamed)) return { family: "named_target", ecosystem: "generic", confidence: "medium", via: "named_target", words };
    return null;
  }
  // A script file: `./scripts/check.sh`, `bash run_tests.sh`, `python test_x.py`.
  let script: string | null = null;
  if (argv[0]!.includes("/") || SCRIPT_EXT.test(argv[0]!)) script = argv[0]!;
  else if (SCRIPT_INTERPRETERS.test(head)) {
    const p = positionals(args);
    if (p[0] !== undefined && (SCRIPT_EXT.test(p[0]) || p[0].includes("/")) && !(head === "deno" && p[0] !== "run")) script = head === "deno" ? p[1] ?? null : p[0];
  }
  if (script !== null) {
    const stem = base(script).replace(/\.[A-Za-z0-9]+$/, "");
    if (EXACT_SCRIPT_STEMS.has(stem.toLowerCase())) return { family: "named_script", ecosystem: "generic", confidence: "medium", via: "named_script", words };
    const dirs = script.split("/").slice(0, -1).map((x) => x.toLowerCase());
    if (testNamed(stem) || dirs.some((x) => x === "test" || x === "tests" || x === "spec")) return { family: "named_script", ecosystem: "generic", confidence: "low", via: "named_script", words };
  }
  return null;
}

type Attribution = Pick<TestRunDetection, "exit" | "echoPattern" | "echoZeroOnly">;

/** Commands before a test in an `&&` chain whose failure would not hide the test's own status in practice. */
const TRIVIAL_HEADS = new Set(["cd", "pushd", "popd", "export", "set", "source", ".", "unset", "ulimit", "umask", "true", ":", "shopt", "trap", "echo", "printf", "local", "declare", "alias"]);
const isTrivial = (g: ShellSegment): boolean => g.words.length === 0 || TRIVIAL_HEADS.has(g.words[0]!) || g.words.every((w) => /^[A-Za-z_]\w*\+?=/.test(w));
const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A regex source matching the number an echo / printf segment prints for `ref` ($? or $NAME), or null. */
function printedStatus(g: ShellSegment, ref: RegExp): string | null {
  const label = (prefix: string): string => {
    const p = prefix.replace(/\\[nt]/g, " ").replace(/.*\$\{?[A-Za-z_]\w*\}?/, "").slice(-24).trim();
    // An empty label (`echo $?`) must be a whole line of digits; otherwise the label followed by the number.
    return p === "" ? "^\\s*(-?\\d+)\\s*$" : `${escapeRe(p).replace(/\s+/g, "\\s*")}\\s*(-?\\d+)`;
  };
  if (g.words[0] === "echo") {
    const raw = g.words.slice(1).filter((w, i) => !(i === 0 && /^-[neE]+$/.test(w))).join(" ");
    const m = ref.exec(raw);
    return m === null ? null : label(raw.slice(0, m.index));
  }
  if (g.words[0] === "printf" && g.words[1] !== undefined) {
    const fmt = g.words[1];
    const conv = /%[sdi]/.exec(fmt);
    if (conv === null || g.words[2] === undefined || !new RegExp(`^${ref.source}$`).test(g.words[2])) return null;
    return label(fmt.slice(0, conv.index));
  }
  return null;
}

/**
 * How the exit status reported for the whole line relates to segment k's own status. Predecessors in the same `&&` chain
 * (or `;` under set -e, `|` under pipefail) that may fail make a non-zero status unattributable; a `||` predecessor makes
 * any status unattributable. After the segment: last → its status; an `&&` chain (or set -e / pipefail) → only 0 is
 * attributable; its status printed right after (`; echo "EXIT=$?"`, `; rc=$?; … printf 'x=%s' "$rc"`) or re-raised at the
 * end (`; rc=$?; …; exit $rc`) → read from there.
 */
function attribution(segs: readonly ShellSegment[], k: number): Attribution {
  const before = segs.slice(0, k);
  const errexit = before.some((g) => g.words[0] === "set" && g.words.slice(1).some((w) => /^-[a-zA-Z]*e/.test(w)));
  const pipefail = before.some((g) => g.words[0] === "set" && g.words.join(" ").includes("pipefail"));
  let gated = false;
  for (let j = k - 1; j >= 0; j--) {
    const c = segs[j]!.after;
    if (c === "&&" || ((c === ";" || c === "nl") && errexit) || (c === "|" && pipefail)) { if (!isTrivial(segs[j]!)) gated = true; continue; }
    if (c === "||") return { exit: "none" };
    if (c === "|") continue;
    break;
  }
  // A backgrounded test (`pytest && echo done &`): the shell reports the launch, never the chain's status.
  for (let j = k; j < segs.length; j++) {
    if (segs[j]!.after === "&") return { exit: "none" };
    if (segs[j]!.after === ";" || segs[j]!.after === "nl") break;
  }
  let base: Attribution | null = null;
  if (k === segs.length - 1) base = { exit: "exit" };
  else {
    const c = segs[k]!.after;
    const next = segs[k + 1]!;
    if (c === ";" || c === "nl") {
      const echoed = printedStatus(next, /\$\?/);
      if (echoed !== null) base = { exit: "echo", echoPattern: echoed };
      const cap = next.words.length === 1 ? /^([A-Za-z_]\w*)=\$\?$/.exec(next.words[0]!) : null;
      if (base === null && cap !== null) {
        const ref = new RegExp(`\\$\\{?${cap[1]!}\\}?(?!\\w)`);
        const last = segs.at(-1)!;
        if (last.words[0] === "exit" && last.words.length === 2 && ref.test(last.words[1]!)) base = { exit: "exit" };
        else for (const g of segs.slice(k + 2)) { const p = printedStatus(g, ref); if (p !== null) { base = { exit: "echo", echoPattern: p }; break; } }
      }
    }
    if (base === null) {
      let zeroOnly = true;
      for (const g of segs.slice(k, -1)) {
        const a = g.after;
        if (a === "&&" || ((a === ";" || a === "nl") && errexit) || (a === "|" && pipefail)) continue;
        zeroOnly = false;
        break;
      }
      base = { exit: zeroOnly ? "zero_only" : "none" };
    }
  }
  if (gated && base.exit === "exit") return { exit: "zero_only" };
  if (gated && base.exit === "echo") return { ...base, echoZeroOnly: true };
  return base;
}

function detectIn(command: string, depth: number): TestRunDetection | null {
  const segs = splitShell(command);
  let found: TestRunDetection | null = null;
  segs.forEach((g, k) => {
    const { argv, nested, viaRunner } = unwrap(g.words);
    let d: Omit<TestRunDetection, "exit" | "echoPattern" | "exitCoversAll"> | null = null;
    let inner: Attribution | null = null;
    if (nested !== null && depth < 2) {
      const n = detectIn(nested, depth + 1);
      if (n !== null) { d = n; inner = { exit: n.exit === "echo" ? "none" : n.exit }; }
    } else {
      d = matchArgv(argv);
      // A project-runner script (`hatch run test`, `pixi run test:unit`): a named target like `npm run test`.
      if (d === null && viaRunner && argv[0] !== undefined && !argv[0].includes("/") && testNamed(argv[0]))
        d = { family: "named_target", ecosystem: "generic", confidence: "medium", via: "named_target", words: argv.slice(0, 8) };
    }
    if (d === null) return;
    const outer = attribution(segs, k);
    const exit: TestRunDetection["exit"] = inner === null ? outer.exit
      : outer.exit === "none" || inner.exit === "none" ? "none" : outer.exit === "exit" && inner.exit === "exit" ? "exit" : outer.exit === "echo" && inner.exit === "exit" ? "echo" : "zero_only";
    const rank = (x: TestConfidence) => (x === "high" ? 2 : x === "medium" ? 1 : 0);
    // The last test segment carries the attribution; the strongest confidence of any test segment is kept.
    const conf = found !== null && rank(found.confidence) > rank(d.confidence) ? found.confidence : d.confidence;
    // An earlier test command is covered by the final status only when an `&&` chain (or set -e / pipefail) carries it to the end.
    const coversAll = found === null ? (inner === null ? true : (d as Partial<TestRunDetection>).exitCoversAll !== false) : found.exitCoversAll && (found.exit === "zero_only" || found.exit === "exit");
    found = { ...d, confidence: conf, exit, exitCoversAll: coversAll, ...(exit === "echo" && outer.echoPattern !== undefined ? { echoPattern: outer.echoPattern } : {}),
      ...(exit === "echo" && outer.echoZeroOnly === true ? { echoZeroOnly: true as const } : {}) };
  });
  return found;
}

/** The test / verification run in one shell command, or null. Low confidence still needs a summary in the output (testRunSignal). */
export function detectTestRun(command: string): TestRunDetection | null {
  return detectIn(command, 0);
}

// ---------------------------------------------------------------- outcome

export interface TestEvidence {
  readonly passed: number | null;
  readonly failed: number | null;
  readonly total: number | null;
  readonly passLine: boolean;
  readonly failLine: boolean;
  readonly errorMarker: boolean;
  readonly noTestsMarker: boolean;
  readonly timeoutMarker: boolean;
  /** Any count-based summary (passed / failed / total with a number): what a low-confidence script needs. */
  readonly summary: boolean;
}

// Counts are lower-case summary words after a free-standing number ("28 failed", "3 examples, 1 failure"), or the capitalised /
// key=value labels runners print ("Failures: 1", "failures=1", "Passed:  3"); a log line's "config.py:144 Failed to …" is neither.
// Whitespace classes stay on one line ([ \t]) so no pattern can rescan across lines (linear on long outputs).
const COUNT_PASSED = [/(?<![\w:./-])(\d+) (?:passed|passing)\b/g, /\b(?:Passed|passed)[ \t]*[:=][ \t]*"?(\d+)/g, /^[#ℹ][ \t]*pass[ \t]+(\d+)[ \t]*$/gm];
// "Found 1 error." is a linter / compiler count (ruff, tsc), not a test summary.
const COUNT_FAILED = [/(?<![\w:./-]|Found )(\d+) (?:failed|failing|failures?|errors?|errored)\b/g, /\b(?:Failures|Errors|Failed|failures|errors)[ \t]*[:=][ \t]*"?(\d+)/g, /^[#ℹ][ \t]*fail[ \t]+(\d+)[ \t]*$/gm];
const COUNT_TOTAL = [/\b(?:Ran|Executed|running)[ \t]+(\d+)[ \t]+tests?\b/gi, /\bTests run:[ \t]*(\d+)/g, /\bTotal(?: tests)?:[ \t]*(\d+)/g, /\bout of (\d+)\b/g, /\bcollected (\d+) items?\b/g,
  /^[ \t]*(\d+)[ \t]+(?:examples?|tests?|runs?)[ \t]*,/gim, /^[#ℹ][ \t]*tests[ \t]+(\d+)[ \t]*$/gim, /(\d+) tests? completed\b/gi, /\bTests:[ \t]+(\d+) total\b/g];
const PASS_LINES = [/^ok[ \t]+\S/m, /^PASS\b/m, /^Ran \d+ tests? in [\d.]+m?s[ \t]*\n[ \t]*\nOK\b/m, /^OK \(\d+ tests?/m, /test result: ok\./, /\bAll tests passed\b/i, /\b100% tests passed\b/, /^Passed!/m, /\bBUILD SUCCESS(?:FUL)?\b/, /^All tests successful/m,
  /^Result: PASS\b/m, /^[ \t]*✓ /m];
const FAIL_LINES = [/^--- FAIL\b/m, /^FAIL\b/m, /^FAILED\b/m, /test result: FAILED/, /^FAILURES!$/m, /^Failed!/m, /^not ok \d+/m, /^[ \t]*(?:✕|✖|×|✗) /m, /\bThere were failing tests\b/,
  /\bThe following tests FAILED\b/, /<<< FAILURE!/, /^Result: FAIL\b/m, /\bBUILD FAILURE\b/, /^\S+ > [^\n]* FAILED$/m, /^=+ FAILURES =+$/m, /^E {3,}\S/m];
const ERROR_MARKERS = [/\[(?:build|setup) failed\]/, /\berrors? during collection\b/, /^ERROR collecting\b/m, /ImportError while importing test module/, /Failed to import test module/,
  /\bTest suite failed to run\b/, /\bFailed Suites\b/, /\bTransform failed\b/, /\bCOMPILATION ERROR\b/, /\bCompilation failed\b/, /\bcompile\w* FAILED\b/, /\bcould not compile\b/,
  /^error\[E\d+\]/m, /\berror TS\d+\b/, /\berror CS\d+\b/, /^Build FAILED\.?$/m, /^\S+:\d+:\d+: (?:fatal )?error:/m, /\*\*\* \[[^\]\n]*\] Error \d+/, /\bParse error:/, /\bFatal error:/,
  /\bCompilation error\b/, /\(CompileError\)/, /\berror occurred outside of examples\b/, /\bAn error occurred while loading\b/, /^[ \t]*SyntaxError:/m, /\bModuleNotFoundError\b/];
const NO_TESTS_MARKERS = [/\bno tests ran\b/i, /\bNO TESTS RAN\b/, /\bNo tests found\b/i, /\bNo test files found\b/i, /\bNo tests to run\b/, /\bNo tests were found\b/, /\bNo test is available\b/,
  /\bNo tests executed\b/i, /\bNo examples found\b/, /:test NO-SOURCE\b/, /\bThere are no tests to run\b/,
  // a summary line with nothing run ("8 skipped in 0.34s", "3 deselected, 1 warning in 0.1s")
  /^=*[ \t]*\d+ (?:skipped|deselected|warnings?|xfailed)(?:, \d+ (?:skipped|deselected|warnings?|xfailed))* in [\d.]+s\b/m,
  // runners that report a run of nothing: go `ok pkg 0.01s [no tests to run]` (all packages), cargo all-zero `test result` lines (below)
  /\[no tests to run\]/];
const TIMEOUT_MARKERS = [/^Command timed out after\b/m, /^Command aborted\b/m, /\bpanic: test timed out after\b/];
const GO_PKG_LINE = /^(?:ok|FAIL|\?)[ \t]+\S/;
/** Evidence window: the head and the tail of long outputs (summaries sit at the end; Phi clips the middle anyway). */
const HEAD_CHARS = 2_048, TAIL_CHARS = 16_384;

const sumOf = (out: string, res: readonly RegExp[]): number | null => {
  let n: number | null = null;
  for (const re of res) for (const m of out.matchAll(re)) n = (n ?? 0) + Number(m[1]);
  return n;
};

/** Count / line / marker evidence of a test run's output (generic; no runner-specific branch). */
export function testEvidence(output: string): TestEvidence {
  const window = output.length <= HEAD_CHARS + TAIL_CHARS ? output : `${output.slice(0, HEAD_CHARS)}\n${output.slice(-TAIL_CHARS)}`;
  // eslint-disable-next-line no-control-regex
  const out = window.replace(/\u001b\[[0-9;]*m/g, "");
  const passed = sumOf(out, COUNT_PASSED);
  const failed = sumOf(out, COUNT_FAILED);
  const total = sumOf(out, COUNT_TOTAL);
  const lines = out.split("\n");
  const pkgLines = lines.filter((l) => /^(ok|FAIL)[ \t]/.test(l));
  // go: only "[no test files]" packages, or every ok package ran nothing ("[no tests to run]").
  const goNoTests = (lines.some((l) => l.includes("[no test files]")) && pkgLines.length === 0)
    || (pkgLines.length > 0 && pkgLines.every((l) => l.startsWith("ok") && l.includes("[no tests to run]")));
  // cargo: every `test result` line ran nothing ("0 passed; 0 failed; … N filtered out").
  const cargo = [...out.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)];
  const cargoNoTests = cargo.length > 0 && cargo.every((m) => m[1] === "0" && m[2] === "0");
  return {
    passed, failed, total,
    passLine: PASS_LINES.some((re) => re.test(out)),
    failLine: FAIL_LINES.some((re) => re.test(out)),
    errorMarker: ERROR_MARKERS.some((re) => re.test(out)),
    noTestsMarker: (NO_TESTS_MARKERS.some((re) => re.test(out)) && (pkgLines.length === 0 || goNoTests)) || goNoTests || cargoNoTests,
    timeoutMarker: TIMEOUT_MARKERS.some((re) => re.test(out)),
    summary: passed !== null || failed !== null || total !== null || lines.some((l) => GO_PKG_LINE.test(l)),
  };
}

const EXIT_MARKER = /Command exited with code (\d+)/;
/** The call's exit status as Phi reports it (marker, else 0 for a non-error result); null when unknown. */
function callExitCode(isError: boolean | null, output: string): number | null {
  const m = EXIT_MARKER.exec(output);
  if (m) return Number(m[1]);
  // Phi marks a non-zero exit as an error; without the marker (clipped output) the status is "non-zero, value unknown" (-1).
  return isError === false ? 0 : isError === true ? -1 : null;
}

export interface TestRunSignal extends TestRunDetection {
  readonly revision: typeof TEST_SIGNALS_REVISION;
  readonly outcome: TestOutcome;
  readonly outcomeSource: "timeout" | "exit_code" | "echoed_exit" | "summary" | "none";
  /** The exit status attributed to the test segment; null when not attributable. */
  readonly testExitCode: number | null;
  readonly counts: { readonly passed: number | null; readonly failed: number | null; readonly total: number | null };
}

/** Outcome of a detected run from its settled result (exit code first when attributable, then the summary). */
export function testOutcomeOf(d: TestRunDetection, isError: boolean | null, output: string): Pick<TestRunSignal, "outcome" | "outcomeSource" | "testExitCode" | "counts"> {
  const ev = testEvidence(output);
  const counts = { passed: ev.passed, failed: ev.failed, total: ev.total };
  const code = callExitCode(isError, output);
  if (ev.timeoutMarker || (d.exit !== "none" && code !== null && [124, 137, 143].includes(code))) return { outcome: "timeout", outcomeSource: "timeout", testExitCode: d.exit === "exit" ? code : null, counts };
  let testCode: number | null = null;
  let source: TestRunSignal["outcomeSource"] = "exit_code";
  if (d.exit === "exit") testCode = code;
  else if (d.exit === "zero_only") testCode = code === 0 ? 0 : null;
  else if (d.exit === "echo" && d.echoPattern !== undefined) {
    const ms = [...output.matchAll(new RegExp(d.echoPattern, "gm"))];
    const last = ms.at(-1);
    if (last !== undefined && !(d.echoZeroOnly === true && Number(last[1]) !== 0)) { testCode = Number(last[1]); source = "echoed_exit"; }
  }
  const failEv = (ev.failed ?? 0) > 0 || ev.failLine;
  const passCountEv = (ev.passed ?? 0) > 0 || ((ev.total ?? 0) > 0 && ev.failed === 0);
  const passEv = passCountEv || ev.passLine;
  // No-tests markers outrank runner pass lines (`No tests to run.` + `BUILD SUCCESS`), not pass counts.
  const noTestsEv = (ev.noTestsMarker || (ev.total === 0 && (ev.passed ?? 0) === 0)) && !passCountEv;
  // A compile / import / collection marker with no passing count means the tests could not run; with passes it is a failure.
  const failing = (): TestOutcome => (ev.errorMarker && !((ev.passed ?? 0) > 0) ? "error" : "fail");
  if (testCode !== null) {
    // Exit code first: an attributable 0 is a pass. Only when the test is the line's last command and its own summary counts
    // failures (a runner configured to exit 0 on failure) does the output overrule it; fail lines may come from other commands.
    // An earlier, uncovered test command's failure lines still count (`jest …; tsc` exiting 0).
    if (testCode === 0) return { outcome: ((d.exit === "exit" || source === "echoed_exit") && (ev.failed ?? 0) > 0) || (!d.exitCoversAll && failEv) ? failing() : noTestsEv ? "no_tests" : "pass", outcomeSource: source, testExitCode: 0, counts };
    const meaning = d.exitCodes?.[testCode];
    if (meaning === "no_tests") return { outcome: "no_tests", outcomeSource: source, testExitCode: testCode, counts };
    if (meaning === "error") return { outcome: failEv && !ev.errorMarker ? "fail" : "error", outcomeSource: source, testExitCode: testCode, counts };
    if (noTestsEv && !failEv && !ev.errorMarker) return { outcome: "no_tests", outcomeSource: source, testExitCode: testCode, counts };
    return { outcome: failing(), outcomeSource: source, testExitCode: testCode, counts };
  }
  if (failEv) return { outcome: failing(), outcomeSource: "summary", testExitCode: null, counts };
  // A compile / import marker only decides when nothing passed (the marker may come from another command of the line).
  if (ev.errorMarker && !passCountEv) return { outcome: "error", outcomeSource: "summary", testExitCode: null, counts };
  if (noTestsEv) return { outcome: "no_tests", outcomeSource: "summary", testExitCode: null, counts };
  if (passEv) return { outcome: "pass", outcomeSource: "summary", testExitCode: null, counts };
  return { outcome: "unknown", outcomeSource: "none", testExitCode: null, counts };
}

/** Minimal settled-call shape (swe-step-context SettledCall). */
export interface TestSignalCall { readonly name: string; readonly args: unknown; readonly isError: boolean | null; readonly output: string | null }

/**
 * The test run in one settled bash call with its outcome; null when the call is not a test run, its result never arrived,
 * or a low-confidence (script-name) detection has no test summary in its output.
 */
const SIGNAL_MEMO = new Map<string, TestRunSignal | null>();
const SIGNAL_MEMO_MAX = 4_096;
export function testRunSignal(call: TestSignalCall): TestRunSignal | null {
  const cmd = (call.args as { command?: unknown } | null)?.command;
  if (call.name !== "bash" || typeof cmd !== "string") return null;
  if (call.output === null || call.isError === null) return null;
  // Memoized per settled call (id + result): consumers re-read every step of the branch at each boundary.
  const id = (call as { id?: unknown }).id;
  const key = typeof id === "string" && id !== "" ? `${id}\u0000${call.isError}\u0000${cmd.length}\u0000${call.output.length}\u0000${call.output.slice(-64)}` : null;
  if (key !== null && SIGNAL_MEMO.has(key)) return SIGNAL_MEMO.get(key)!;
  const sig = computeSignal(cmd, call.isError, call.output);
  if (key !== null) {
    if (SIGNAL_MEMO.size >= SIGNAL_MEMO_MAX) SIGNAL_MEMO.delete(SIGNAL_MEMO.keys().next().value!);
    SIGNAL_MEMO.set(key, sig);
  }
  return sig;
}
function computeSignal(cmd: string, isError: boolean, output: string): TestRunSignal | null {
  const d = detectTestRun(cmd);
  if (d === null) return null;
  if (d.confidence === "low" && !testEvidence(output).summary) return null;
  return Object.freeze({ revision: TEST_SIGNALS_REVISION, ...d, ...testOutcomeOf(d, isError, output) });
}

/** Detection only (no output needed): a high / medium test run, or a low one whose settled output shows a summary. */
export function callRunsTests(call: TestSignalCall): boolean {
  const cmd = (call.args as { command?: unknown } | null)?.command;
  if (call.name !== "bash" || typeof cmd !== "string") return false;
  const d = detectTestRun(cmd);
  if (d === null) return false;
  return d.confidence !== "low" || (call.output !== null && testEvidence(call.output).summary);
}
