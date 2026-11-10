#!/usr/bin/env bash
# The Roadrunner LKG promotion (.woodpecker/promote.yaml), run for a pushed tag lkg/phi/v<VERSION>:
#   FORCA_FEED_UPLOAD_TOKEN=... scripts/roadrunner-promote.sh   # promote; never builds or uploads bytes
#   scripts/roadrunner-promote.sh --dry-run                     # resolve and print the request only
# Reads CI_COMMIT_TAG (or CI_COMMIT_REF) and CI_COMMIT_SHA, which Woodpecker sets on tag events.
#
# Checks, in order (any failure refuses the promotion):
#   1. the tag is lkg/phi/v<VERSION> and packages/coding-agent/package.json at CI_COMMIT_SHA
#      says VERSION, i.e. the tag is exactly lkg/phi/v<package version>;
#   2. the checkout is CI_COMMIT_SHA, and when the clone has the tag object (Woodpecker fetches
#      tags for tag events) it is an annotated tag that peels to CI_COMMIT_SHA. A clone without
#      it is not an error: Woodpecker's tag event already names the tagged commit;
#   3. Roadrunner CI of CI_COMMIT_SHA is green: its GitHub commit status ci/woodpecker/push/ci
#      (or ci/woodpecker/manual/ci, a manual CI run of that commit) is success. Pending, failed,
#      missing, or unreadable all refuse; for pending, wait for CI and rerun this pipeline. Read
#      with GITHUB_TOKEN/GH_TOKEN when set, else with GH_CI_STATUS_APP_KEY (repo secret
#      gh_ci_status_app_key, events tag: the exowatt-ci-failsafe App's PEM, exchanged for a
#      statuses:read token on this one repo); see roadrunner-release.mjs ci-status;
#   4. the Forca catalog has an archived phi build of VERSION at CI_COMMIT_SHA (newest
#      published_at wins; a tag the feed already bound keeps its release). Candidates are built
#      only from main pushes, so this is also the proof the commit is on main.
# Then upload-to-forca-feed.mjs --promote-lkg moves that archive into the flat /downloads aliases.
#
# Emergency override of check 3 ONLY: PROMOTE_IGNORE_CI=1 (exactly "1"; any other non-empty
# value refuses). The CI state is still read and printed, and the override is logged in the step
# log and in the promotion summary. Use it on a manual run, never in promote.yaml:
#   - from a maintainer machine: PROMOTE_IGNORE_CI=1 CI_COMMIT_TAG=lkg/phi/v<V> CI_COMMIT_SHA=<sha> \
#       FORCA_FEED_UPLOAD_TOKEN=... scripts/roadrunner-promote.sh   (in a checkout of <sha>), or
#   - by restarting the tag's promote pipeline with the variable:
#       woodpecker-cli pipeline start Exowatt-Labs/phi <pipeline#> --param PROMOTE_IGNORE_CI=1
set -euo pipefail

dry_run=0
case "${1:-}" in
"") ;;
--dry-run) dry_run=1 ;;
*)
	echo "usage: roadrunner-promote.sh [--dry-run]" >&2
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

if git rev-parse --git-dir >/dev/null 2>&1; then
	head=$(git rev-parse HEAD)
	[ "$head" = "$commit" ] || die "refusing: checkout is $head, not the tagged commit $commit"
	if git cat-file -e "refs/tags/$tag" 2>/dev/null; then
		[ "$(git cat-file -t "refs/tags/$tag")" = tag ] || die "refusing: $tag is a lightweight tag; push an annotated tag (git tag -a)"
		tag_commit=$(git rev-parse "refs/tags/$tag^{commit}")
		[ "$tag_commit" = "$commit" ] || die "refusing: $tag peels to $tag_commit, not $commit"
		echo "Verified annotated $tag -> $commit"
	else
		echo "note: the clone has no refs/tags/$tag; annotated-tag check skipped (the tag event names $commit)"
	fi
else
	echo "note: no git checkout; tag object checks skipped"
fi

ignore_ci=${PROMOTE_IGNORE_CI:-}
case "$ignore_ci" in
"" | 0) ignore_ci=0 ;;
1) ;;
*) die "refusing: PROMOTE_IGNORE_CI must be 1 (override the CI check) or unset, got '$ignore_ci'" ;;
esac
ci_note="green"
if ! node scripts/roadrunner-release.mjs ci-status --commit "$commit"; then
	[ "$ignore_ci" = 1 ] || die "refusing: Roadrunner CI of $commit is not green (see above); fix or rerun CI first (emergency override: PROMOTE_IGNORE_CI=1, see this script's header)"
	ci_note="NOT green; promoted anyway with PROMOTE_IGNORE_CI=1"
	echo "WARNING: PROMOTE_IGNORE_CI=1: promoting $tag ($commit) WITHOUT green Roadrunner CI" >&2
elif [ "$ignore_ci" = 1 ]; then
	echo "note: PROMOTE_IGNORE_CI=1 is set, but CI is green; the override changed nothing"
fi

release_id=$(node scripts/roadrunner-release.mjs find-release --version "$version" --commit "$commit" --tag "$tag")

if [ $dry_run = 1 ]; then
	echo "Dry run: would send (with the x-upload-token header):"
	node scripts/roadrunner-release.mjs promote-request --release-id "$release_id" --tag "$tag"
	exit 0
fi

trim_token
# The feed copies the archived downloads target into the flat downloads names. Nothing is
# built or uploaded here.
node scripts/upload-to-forca-feed.mjs \
	--base-url "$FEED_URL" \
	--promote-lkg \
	--product phi \
	--release-id "$release_id" \
	--tag "$tag" \
	--mapping downloads:downloads

cat <<EOF

### phi LKG promoted

- release id: $release_id
- version: $version
- tag: $tag
- commit: $commit
- CI: $ci_note
- downloads: archived downloads -> flat current/LKG download aliases
  ($FEED_URL/downloads/phi-install.sh, versions.json and the four tarballs)
EOF
