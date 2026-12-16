# Development Rules

## License

The phi project is licensed under Apache-2.0. Preserve upstream Pi's MIT copyright and
permission notice in `LICENSE-MIT`; `NOTICE` records the derivation. Do not change third-party
license notices or historical upstream changelogs as part of license updates.

## Conversational Style

- Keep answers short and concise
- No emojis in commits, issues, PR comments, or code
- No fluff or cheerful filler text (e.g., "Thanks @user" not "Thanks so much @user!")
- Technical prose only, be direct
- Use concise, clear, simple language. Define unavoidable jargon before using it.
- Explain non-trivial designs and problems as: problem, concrete example or short trace, then solution. State why the solution is necessary and distinguish it from optional complexity.
- Prefer concrete behavior and small illustrations over abstract summaries, dense terminology, or unexplained lists of changes.
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- No `any` unless absolutely necessary.
- Inline single-line helpers that have only one call site.
- Check node_modules for external API types; don't guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
- In `packages/coding-agent`, resolve package assets through helpers in `src/config.ts`. Do not use `__dirname` directly; the helpers account for source checkouts, npm installations, and standalone binaries.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Use only erasable TypeScript syntax (Node strip-only mode) in code checked by the root config (`packages/*/src`, `packages/*/test`, `packages/coding-agent/examples`): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Always ask before removing functionality or code that appears intentional.
- Do not preserve backward compatibility unless the user asks for it.
- Never hardcode key checks (e.g. `matchesKey(keyData, "ctrl+x")`). Add defaults to `DEFAULT_EDITOR_KEYBINDINGS` or `DEFAULT_APP_KEYBINDINGS` so they stay configurable.
- Never modify `packages/ai/src/models.generated.ts` directly; update `packages/ai/scripts/generate-models.ts` instead, then regenerate. Including the resulting `models.generated.ts` diff is always OK, even if regeneration includes unrelated upstream model metadata changes.
- `packages/ai/src/providers/data/` is committed and frozen so `npm run check` and tests never drift with live provider catalogs. Builds, CI and tests use it as-is; only release builds fetch live data. To refresh it, run `npm run hydrate:model-data` and commit the result in its own PR together with any test fixes it needs. Never refresh it as a side effect of other work.

## Commands

- After code changes (not docs): `npm run check` (full output, no tail). Fix all errors, warnings, and infos before committing. Does not run tests.
- Never run `npm run build` or `npm test` unless requested by the user.
- Never run the full vitest suite directly: it includes e2e tests that activate when endpoint/auth env vars are present. For all non-e2e tests, run `./test.sh` from the repo root. Otherwise run specific tests from the package root:
  - Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/tui` (`node:test`): `node --test test/specific.test.ts`
- If you create or modify a test file, run it and iterate on test or implementation until it passes.
- For `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` + the faux provider. No real provider APIs, keys, or paid tokens.
- When regressions tests for fixing a github issue, add a comment with the github issue number next to the test.
- For ad-hoc scripts, `write` them to a temp file (e.g. `/tmp`), run, edit if needed, remove when done. Don't embed multi-line scripts in `bash` commands.
- Never commit unless the user asks.

## Dependency and Install Security

- Treat npm dep and lockfile changes as reviewed code. Direct registry deps, including internal workspace deps, stay pinned to exact versions.
- When updating `undici`, you MUST read its changelog/release notes for the target version and evaluate whether any changes may affect functionality before applying the update.
- Hydrate/update locally with `npm install --ignore-scripts`; clean/CI-style with `npm ci --ignore-scripts`. Don't run lifecycle scripts unless the user asks.
- If dep metadata changes, refresh `package-lock.json` with `npm install --package-lock-only --ignore-scripts`.
- If `packages/coding-agent/install-lock/` needs regen, run `node scripts/generate-coding-agent-install-lock.mjs` (verify with `--check` or `npm run check`). New deps with lifecycle scripts require review and an explicit allowlist entry in that script; never add one silently.
- Pre-commit blocks lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1`. Don't bypass unless the user wants the lockfile change committed.

## Git

Multiple pi sessions may be running in this cwd at the same time, each modifying different files. Git operations that touch unstaged, staged, or untracked files outside your own changes will stomp on other sessions' work. Follow these rules:

Committing:

- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` / `git add .`.
- Before committing, run `git status` and verify you are only staging your files.
- `packages/ai/src/models.generated.ts` may always be included alongside your files.
- Message format: `{feat,fix,docs}[(ai,tui,agent,coding-agent)]: <commit message> (optionally multiple lines)`. Message is informative and concise.

Never run (destroys other agents' work or bypasses checks):

- `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`.

If rebase conflicts occur:

- Resolve conflicts only in files you modified.
- If a conflict is in a file you did not modify, abort and ask the user.
- Never force push.

## Issues and PRs

See `CONTRIBUTING.md` for the contributor gate (auto-close workflows, `lgtm`/`lgtmi`, quality bar).

When reviewing PRs:

- Do not run `gh pr checkout`, `git switch`, or otherwise move the worktree to the PR branch unless the user explicitly asks.
- Use `gh pr view`, `gh pr diff`, `gh api`, and local `git show`/`git diff` against fetched refs to inspect PR metadata, commits, and patches without changing branches.
- If you need PR file contents, fetch/read them into temporary files or use `git show <ref>:<path>` without switching branches.

When creating issues:

- Add `pkg:*` labels for affected packages (`pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`); use all that apply.

When posting issue/PR comments:

- Write the comment to a temp file and post with `gh issue/pr comment --body-file` (never multi-line markdown via `--body`).
- Keep comments concise, technical, in the user's tone.
- End every AI-posted comment with the AI-generated disclaimer line specified by the originating prompt (e.g. `This comment is AI-generated by `/wr``).

When closing issues via commit:

- Include `fixes #<number>` or `closes #<number>` in the message so merging auto-closes the issue. For multiple issues, repeat the keyword per issue (`closes #1, closes #2`); a shared keyword (`closes #1, #2`) only closes the first.

## Testing pi Interactive Mode with tmux

For testing pi's interactive mode, load and follow [.pi/skills/interactive-testing.md](.pi/skills/interactive-testing.md).

## Changelog

Location: `packages/*/CHANGELOG.md` (one per package).

Sections under `## [Unreleased]`: `### Breaking Changes` (API changes requiring migration), `### Added`, `### Changed`, `### Fixed`, `### Removed`.

Rules:

- All new entries go under `## [Unreleased]`. Read the full section first and append to existing subsections; never duplicate them.
- Released version sections (e.g. `## [0.12.2]`) are immutable; never modify them.
- Do not create changelog entries when working on a branch other than `main` or pull request

Attribution:

- Internal (from issues): `Fixed foo bar ([#123](https://github.com/earendil-works/pi/issues/123))`
- External contributions: `Added feature X ([#456](https://github.com/earendil-works/pi/pull/456) by [@username](https://github.com/username))`

## Releasing

**This fork does not publish to any package registry.** phi ships as a prebuilt binary through the Forca feed. Upstream's npm path does not exist here: the fork removed upstream's workflows in `2976043a2`, so there is no `.github/workflows/build-binaries.yml` and no `publish-npm` job, and nothing consumes `packages/coding-agent/install-lock` at install time. Do not run `npm run release:patch` / `release:minor` / `release:major` / `publish` — those are upstream's registry flow and would tag `vX.Y.Z` and attempt a publish. The authoritative process is [We own phi — change it, then ship it](docs/fork/ownership-and-shipping.md); the user-facing side is [Install phi](docs/install.md). Upstream's `.pi/skills/release.md` describes that registry flow too and does not apply here.

**Lockstep versioning**: all packages share one version; every release updates all together. `patch` = fixes + additions, `minor` = breaking changes. No major releases. `scripts/generate-coding-agent-install-lock.mjs` enforces this — every `@earendil-works/pi-*` entry must equal the installer version, so bumping one package alone fails `npm run check`.

**Fork versions carry an `-exo.N` suffix** — upstream's number, then our build on top (first use: `0.83.0-exo.1`). Two consequences worth knowing before you bump:

- **Move the internal ranges with the versions.** npm excludes prereleases from caret ranges: `^0.83.0` does **not** match `0.83.0-exo.1`. So the `"@earendil-works/pi-*"` dependency ranges must become `^X.Y.Z-exo.N` too. Leave them and npm quietly stops linking the workspaces and resolves those packages from the **public registry** instead — building against upstream's published code, not this fork's source. After regenerating the locks, confirm every internal entry in `package-lock.json` still has `"link": true`.
- **Expect upstream-sync conflicts** on both the version fields and those ranges. Mechanical to resolve: take upstream's number, re-apply the suffix.

1. **Update CHANGELOGs**: ask the user whether they ran the `/cl` prompt on the latest commit on `main`. If not, they must run `/cl` first to audit and update each package's `[Unreleased]` section before releasing.

2. **Local smoke test**: build an unpublished release and smoke test from outside the repo (so it can't resolve workspace files):
   ```bash
   npm run release:local -- --out /tmp/pi-local-release --force
   cd /tmp

   # Node package install smoke tests
   /tmp/pi-local-release/node/pi --help
   /tmp/pi-local-release/node/pi --version
   /tmp/pi-local-release/node/pi --list-models
   /tmp/pi-local-release/node/pi -p "Say exactly: ok"
   /tmp/pi-local-release/node/pi

   # Bun binary smoke tests
   /tmp/pi-local-release/bun/pi --help
   /tmp/pi-local-release/bun/pi --version
   /tmp/pi-local-release/bun/pi --list-models
   /tmp/pi-local-release/bun/pi -p "Say exactly: ok"
   /tmp/pi-local-release/bun/pi
   ```
   Verify both Node and Bun startup, model/account listing, interactive startup, and at least one real prompt with the intended default provider. The bare commands `/tmp/pi-local-release/node/pi` and `/tmp/pi-local-release/bun/pi` start interactive mode; run each in tmux, submit a prompt, and wait for the model reply before considering the interactive smoke test passed. Failures are release blockers unless the user explicitly accepts the risk.

3. **Bump the version by hand** when the build needs to be installable alongside an already-promoted one: every workspace `package.json` plus the internal ranges, per the `-exo.N` rules above. Then regenerate `node scripts/generate-coding-agent-shrinkwrap.mjs`, `node scripts/generate-coding-agent-install-lock.mjs`, and `npm install --package-lock-only --ignore-scripts`, and audit the lock diff for third-party movement (there should be none).

4. **Merge to `main`.** The Roadrunner release pipeline (`.woodpecker/release.yaml`, `scripts/roadrunner-release.sh`) builds and archives an immutable candidate at `https://forca.apps.exowatt.com/archive/phi/<release_id>/downloads/`, where `release_id` is `<version>+<sha12>.r<UTC YYYYMMDDHHMMSS>.<pipeline number>`. The run component is the pipeline's creation time so it sorts after the GitHub Actions run ids (~4.3e10) of older installs; the updater refuses a smaller one. Follow it with `gh rr watch <sha>`; the `upload` step log prints the release id, archive URL, and a temp-install command. This does **not** change what the team installs.

5. **Dogfood that candidate** at its archive URL before promoting:
   ```bash
   BASE="https://forca.apps.exowatt.com/archive/phi/<release_id>/downloads"
   curl -fsS "$BASE/phi-install.sh" -o /tmp/inst.sh
   PHI_INSTALL_DIR=/tmp/phi-try PHI_BIN_DIR=/tmp/phi-try/bin PHI_INSTALL_BASE_URL="$BASE" sh /tmp/inst.sh
   ```
   Pass **both** directory variables. The bin variable is `PHI_BIN_DIR`, not `PHI_INSTALL_BIN_DIR`; get the name wrong and it silently defaults to `~/.local/bin`, re-pointing the real `phi` and `pi` symlinks at your throwaway prefix.

6. **Promote**: push an annotated tag on the exact release commit: `git tag -a lkg/phi/v<VERSION> -m "phi <VERSION>" <sha> && git push origin lkg/phi/v<VERSION>`. The tag push runs the Roadrunner promote pipeline (`.woodpecker/promote.yaml`, `scripts/roadrunner-promote.sh`): it checks the tag is exactly `lkg/phi/v<package version>`, annotated, and on that commit, refuses unless that commit's Roadrunner CI is green (GitHub status `ci/woodpecker/push/ci` success; emergency override `PROMOTE_IGNORE_CI=1` on a manual run, logged, see the script header), finds that commit's archived candidate in the feed catalog (the on-`main` proof, since candidates are built only from `main`), and promotes it with no rebuild. If CI or the candidate was still running, rerun the promote pipeline once it lands (`gh rr rerun <pipeline#>`). Only this changes what the curl installer and `/upgrade` serve.

**A promoted LKG tag cannot be reused.** The feed binds each tag to one release id and answers `409 {"detail":"Tag is already used by another release"}`; `scripts/upload-to-forca-feed.mjs` has no rebind flag, and re-pointing the git tag does not help. So a second shippable build at an already-promoted version requires the next `-exo.N`, and rollback means *installing* a prior archive rather than re-promoting it.

## User Override

If the user's instructions conflict with any rule in this document, ask for explicit confirmation before overriding. Only then execute their instructions.

## CI/CD

Everything runs on **Roadrunner** (Exowatt's Woodpecker + Dagger CI, `.woodpecker/`); never add or run GitHub Actions for this repo. `ci.yaml` is CI (PRs and `main`), `docs.yaml` publishes https://phi.docs.exowatt.com from `main` (the only docs path; there is no emergency GitHub workflow), `release.yaml` archives a Forca-feed candidate on every non-docs push to `main` and on manual runs, `promote.yaml` promotes on a pushed `lkg/phi/v*` tag, and `windows-installer.yaml` runs the Windows installer's .NET tests and cross-compiles its projects on Linux for PRs and pushes that touch `installer/windows/` (build the unsigned candidate locally: `installer/windows/README.md`). The release and promote steps run on the engine VM (`image: bash`) with the repo secret `forca_feed_upload_token` (events push, manual, tag), which never enters a Dagger container. Check builds with `gh rr status`, `gh rr watch`, `gh rr logs`, `gh rr rerun` (install: `gh extension install Exowatt-Labs/gh-roadrunner && gh alias set rr roadrunner --clobber`) — `gh run` only sees GitHub Actions. Console: https://cicd.apps.exowatt.com.
