#!/usr/bin/env bash
# Nightly core-skill evals: refresh a detached phi worktree at origin/main, then run the suite
# against the default models and write the summary to the shared reports directory.
# Installed as a systemd --user timer by scripts/systemd/install.sh. Extra args go to run.ts.
# The timer runs the copy of this script inside the nightly worktree, which the script itself
# refreshes, so the whole body is one function: bash parses it before the checkout changes it.
set -euo pipefail

main() {
REPO="${PHI_REPO:-$HOME/github/workspaces/dev-tools/phi}"
WORKTREE="${SKILL_EVAL_WORKTREE:-$HOME/github/workspaces/dev-tools/phi-skill-evals-nightly}"

git -C "$REPO" fetch --quiet origin main
if [ ! -e "$WORKTREE/.git" ]; then
	git -C "$REPO" worktree add --quiet --detach "$WORKTREE" origin/main
fi
git -C "$WORKTREE" checkout --quiet --detach --force origin/main

cd "$WORKTREE"
stamp="node_modules/.skill-evals-lock"
if [ ! -f "$stamp" ] || ! cmp -s package-lock.json "$stamp"; then
	npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
	cp package-lock.json "$stamp"
fi

echo "skill evals at $(git rev-parse --short HEAD)"
cd packages/evals
exec node --experimental-strip-types src/skills/run.ts "$@"
}

main "$@"
