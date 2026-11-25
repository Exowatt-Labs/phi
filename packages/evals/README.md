# Pi evals

Behavioral evals for Pi's coding agent, built with `vitest-evals`.

## File conventions

Eval definitions are flat under `evals/`:

- `*.docs.eval.ts` is a documentation-lift eval. `eval:docs` runs each case in isolated `without_docs` and `with_docs` containers and reports lift.
- Other `*.eval.ts` files are host evals. `eval:host` runs them with Vitest on this machine. They are ordinary vitest-evals suites, not paired comparisons.

Runner code lives in `src/`:

- `cli.ts` orchestrates a comparison
- `docker.ts` builds the two images, discovers cases, and runs one isolated arm
- `plan.ts` expands cases into `(case, variant, repetition)` tasks
- `report.ts` reads Vitest JSON, pairs arms, and computes lift
- `harness.ts` is the vitest-evals adapter

Eval suites and their fixtures live under `evals/`. Image build files live in `docker/`.

## Run evals

Host evals (smoke, documentation audit) and documentation-lift evals need `PI_PROVIDER` and `PI_MODEL`.

```bash
PI_PROVIDER=openai-codex PI_MODEL=gpt-5.6-sol npm run eval -w packages/evals
```

That runs host evals, then the documentation comparison. Extra CLI flags after `--` go to `eval:docs` only.

Host only:

```bash
PI_PROVIDER=openai-codex PI_MODEL=gpt-5.6-sol npm run eval:host -w packages/evals
```

One host suite:

```bash
PI_PROVIDER=openai-codex PI_MODEL=gpt-5.6-sol \
  npm run eval:host -w packages/evals -- evals/documentation-audit.eval.ts
```

## Run documentation comparisons

From the repository root:

```bash
npm run eval:docs -w packages/evals -- \
  --provider openai-codex \
  --model gpt-5.6-sol
```

`PI_PROVIDER` and `PI_MODEL` provide the same defaults. Both values are required.

The default is one run per variant. Increase repetitions explicitly when measuring stability:

```bash
npm run eval:docs -w packages/evals -- \
  evals/extensions.docs.eval.ts \
  --runs-per-variant 5
```

`PI_EVAL_RUNS_PER_VARIANT=5` is equivalent. Vitest filters are applied during discovery:

```bash
npm run eval:docs -w packages/evals -- -t "adds the model"
```

The runner:

1. Mounts the repository ephemerally for a Docker build, packs the current workspace packages using the repository's consumer-install machinery, then creates separate `without_docs` and `with_docs` images from the staged runtime.
2. Discovers the selected cases in both images and requires identical cohorts.
3. Plans every `(case, variant, model, runNumber)` arm before execution.
4. Runs each arm in a fresh container. A failed or missing arm is recorded and the planned cohort continues.
5. Reads native Vitest JSON through `@vitest-evals/core/node` when a report exists.
6. Pairs exact arms and writes the comparison report. Blocked pairs withhold headline lift; the process exits nonzero.

Repetition order alternates by run number to reduce order bias.

## Documentation variants

`without_docs` omits the coding-agent `README.md`, `CHANGELOG.md`, `docs/`, and `examples/`, then removes the Pi documentation-routing section from the default system prompt.

`with_docs` includes those files and uses the unchanged default prompt.

Both variants install the same local workspace tarballs. Existing npm overrides ensure coding-agent's internal Pi dependencies also come from the current repository rather than the registry. Documentation and source files from internal dependency packages are removed symmetrically so they cannot act as alternate instructions. Startup validates the image allowlist and verifies that the installed coding-agent package resolves from `dist/`. Eval definitions, evaluator helpers, fixtures, and Vitest configuration are root-owned and unreadable after the harness permanently drops to an unprivileged UID. Each run receives a new home, agent directory, workspace, session directory, and container filesystem.

Documentation evals allow only `read`, `write`, `edit`, `grep`, `find`, and `ls` by default. They do not expose shell or web-search tools. Provider traffic still requires container network access, so Docker alone cannot prove that arbitrary code written by an agent never uses the network.

## Results

Each invocation creates an ignored `.eval/<timestamp>_<id>/` directory containing:

- `protocol.json`: model, image IDs, cases, tasks, and protocol digest.
- `expected-runs.json`: the complete planned cohort.
- `observations.jsonl`: normalized outcomes and telemetry.
- `tasks/*/vitest.json`: native JSON for each isolated arm.
- `<variant>/sessions/*/session.jsonl`: native Pi sessions.
- `report.json` and `report.txt`: paired comparisons.

A pair contributes to pass-rate lift only when both arms produce exactly one score. Missing, duplicate, skipped, pending, unscored, or errored arms block the pair. If any pair in an eval set is blocked, headline pass rates are withheld. Missing telemetry remains unavailable rather than being treated as zero.

The report flags no lift, negative deltas, saturated controls or treatments, and observed flakiness. One repetition cannot establish stability.

Artifacts may contain prompts, responses, generated code, and tool output.

## Write an eval

Use one ordinary `describeEval(...)` suite and one explicit `run(...)` call per case:

```ts
import { describeEval, StructuredOutputJudge } from "vitest-evals";
import { createPiDocumentationEvalHarness } from "../src/harness.ts";

const harness = createPiDocumentationEvalHarness();
const judge = StructuredOutputJudge({ expected: { ok: true }, match: "strict", allowExtras: false });

describeEval("Target workflow", { harness, judges: [judge], judgeThreshold: null }, (it) => {
  it("completes the task", async ({ run }) => {
    await run("Complete the target task.");
  });
});
```

The outer runner owns variants, repetitions, isolation, identity, persistence, and reporting. Eval files should contain only scenario setup, the model task, and deterministic grading.

Use `judgeThreshold: null` for comparative scoring. A low score is data, not an infrastructure failure. Reserve Vitest assertions for broken suite invariants.

## Core skill evals

`evals/skills/` grades a handful of core shared skills the way Uber grades agent skills: mostly
realistic prompts scored on **trajectory** (did the agent open the right skill and make the right
tool calls in the right order), a few **golden** cases (things that must never happen), **trigger
routing** (given only the real catalog, is the right `SKILL.md` opened first, not its neighbour),
and one **ablation** per skill (the same prompt with and without the skill, compared by a blind
judge). The point is drift: every model upgrade silently changes how skills behave, and these
numbers are how we notice.

Skills under test, loaded from the host's installed copies (`~/.pi/agent/skills/` plus enabled hub
bundles in `~/.pi/agent/hub/state.json`; never edited): `exowatt/feads-workflow` (feads-session,
feads-tasks and `instructions/feads.md`), `exowatt/internal-apps` deploy-app, `subagent-dispatch`,
`skill-conventions` and `tchild/wave-coordinator`. The session sees the whole installed catalog,
like a real one; context files (`AGENTS.md`/`CLAUDE.md`) are not loaded so the skill is what is
measured.

Runs are hermetic. Built-in tools are replaced by stand-ins (`src/skills/stubs.ts`): feads MCP,
`subagent`, P3 thread launch, the phi hub, apps-platform `platform-ops` and file writes all
acknowledge with canned results and send nothing; `read` is real but confined to the skill
directories and the seeded workspace; `bash` runs only read-only inspection commands inside the
workspace and answers a few `gh`/`git` commands with canned output. Only the model calls go out,
through the gateway.

```bash
# Both default models (exowatt/opus, exowatt/luna), report to ClaudeShared/reports/skill-evals/
npm run eval:skills -w packages/evals
# One model, one suite, scratch report dir
npm run eval:skills -w packages/evals -- --models exowatt/luna --out /tmp/skill-evals evals/skills/feads.eval.ts
```

Flags: `--models a/b,c/d` (`SKILL_EVAL_MODELS`), `--thinking low` (`SKILL_EVAL_THINKING`),
`--out <dir>` (`SKILL_EVAL_REPORT_DIR`), `--date`. The judge is `exowatt/opus`
(`SKILL_EVAL_JUDGE_MODEL`). Models resolve from the host `models.json` and enabled model bundles,
with the host `auth.json` gateway key.

Each run writes `<date>.md` (pass rate per skill × model, routing, ablation win rate with ties as
half, failed cases with the unmet checks, flags for rates below 70% or moves of 15+ points since
the previous report) and `<date>.json` beside it; raw per-case records go to
`.eval/skills-<timestamp>/`. **70–90% is healthy** — these are behaviour samples from a
stochastic model, not unit tests. Don't tune cases toward 100%; investigate drops and
below-band skills.

### Adding a case

Each suite is an ordinary `describeEval` file. Run the prompt through `skillHarness()`, then call
`grade(skill, kind, name, result, checks)` with `[label, boolean]` checks built from
`calls(result)` (helpers: `readSkillAt`, `subagentTasks`, `feadsStructureChecks`,
`bashCommands`, `firstSkillRead`). Ablations call `ablate(skill, prompt, rubric)`. Checks must
come from rules the skill actually states; prefer ones a model without the skill would plausibly
miss.

### Nightly

On the devbox a `systemd --user` timer runs the suite at 07:30 UTC against `origin/main` in a
detached worktree (`~/github/workspaces/dev-tools/phi-skill-evals-nightly`, refreshed each run):

```bash
packages/evals/scripts/systemd/install.sh        # install + enable the timer (idempotent)
systemctl --user start phi-skill-evals.service    # run now
journalctl --user -u phi-skill-evals.service -f   # follow a run
```

Before publishing a new version of one of these skills, run its suite against the edited copy
(see `skill-conventions` → `hub-lifecycle.md`). Skills authored in `~/.pi/agent/skills/` are
already the copy under test; for any other source, put the edited skill directories first with
`SKILL_EVAL_SKILL_DIRS=/path/to/skill-a:/path/to/skill-b` and compare against the last report.
