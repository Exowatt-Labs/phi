#!/usr/bin/env bash
# The Homebrew step of the Roadrunner LKG promotion (.woodpecker/promote.yaml, step homebrew), run
# after scripts/roadrunner-promote.sh for a pushed tag lkg/phi/v<VERSION>:
#   GITHUB_TOKEN=... scripts/roadrunner-homebrew.sh   # publish the GitHub release + Homebrew formula
#   scripts/roadrunner-homebrew.sh --dry-run          # download, verify and render; print the GitHub writes only
# Reads CI_COMMIT_TAG (or CI_COMMIT_REF) and CI_COMMIT_SHA, which Woodpecker sets on tag events.
#
# It resolves the archived release the tag promotes exactly like roadrunner-promote.sh, then
# scripts/publish-homebrew.mjs copies that release's four tarballs and versions.json from the
# immutable Forca archive to the GitHub release on the tag (Exowatt-Labs/phi), writes
# Formula/phi.rb in Exowatt-Labs/homebrew-exowatt, and only then marks the release latest.
# GITHUB_TOKEN (repo secret github_release_token, events tag; GH_TOKEN also works) needs
# contents:write on both repos. Every step is idempotent: rerun the pipeline to finish a partial
# publish.
set -euo pipefail

dry_run=0
case "${1:-}" in
"") ;;
--dry-run) dry_run=1 ;;
*)
	echo "usage: roadrunner-homebrew.sh [--dry-run]" >&2
	exit 1
	;;
esac

# shellcheck source=scripts/roadrunner-release.sh
source "$(dirname "${BASH_SOURCE[0]}")/roadrunner-release.sh"

ref=${CI_COMMIT_REF:-}
tag=${CI_COMMIT_TAG:-${ref#refs/tags/}}
[[ "$tag" == lkg/phi/v* ]] || die "refusing: not an LKG tag ('$tag'); expected lkg/phi/v<VERSION>"
version=${tag#lkg/phi/v}
commit=$(ci_commit)
setup_node

package_version=$(node -p "require('./packages/coding-agent/package.json').version")
[ "$tag" = "lkg/phi/v$package_version" ] ||
	die "refusing: tag must be exactly lkg/phi/v$package_version (the package version at $commit), got $tag"

release_id=$(node scripts/roadrunner-release.mjs find-release --version "$version" --commit "$commit" --tag "$tag")

# A secret pasted or read from a file often ends in a newline, which is not a valid header value.
if [ -n "${GITHUB_TOKEN:-}" ]; then
	export GITHUB_TOKEN="${GITHUB_TOKEN//[$'\r\n']/}"
elif [ -n "${GH_TOKEN:-}" ]; then
	export GH_TOKEN="${GH_TOKEN//[$'\r\n']/}"
elif [ $dry_run = 0 ]; then
	die "GITHUB_TOKEN must be set (repo secret github_release_token)"
fi

# Under dist/roadrunner so the pipeline's clean step removes the ~220 MB of downloads.
args=(--version "$version" --release-id "$release_id" --feed-url "$FEED_URL" --work-dir "$work/homebrew")
[ $dry_run = 0 ] || args+=(--dry-run)
node scripts/publish-homebrew.mjs "${args[@]}"
