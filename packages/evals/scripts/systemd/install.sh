#!/usr/bin/env bash
# Install the nightly core-skill eval timer for the current user (devbox). Idempotent.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="${PHI_REPO:-$HOME/github/workspaces/dev-tools/phi}"
worktree="$HOME/github/workspaces/dev-tools/phi-skill-evals-nightly"
# The service runs the script from a detached worktree at origin/main that each run refreshes.
git -C "$repo" fetch --quiet origin main
[ -e "$worktree/.git" ] || git -C "$repo" worktree add --quiet --detach "$worktree" origin/main
dest="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$dest"
install -m 0644 "$here/phi-skill-evals.service" "$here/phi-skill-evals.timer" "$dest/"
systemctl --user daemon-reload
systemctl --user enable --now phi-skill-evals.timer
systemctl --user list-timers phi-skill-evals.timer --no-pager
