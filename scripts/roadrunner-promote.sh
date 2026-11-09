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
#   3. the Forca catalog has an archived phi build of VERSION at CI_COMMIT_SHA (newest
#      published_at wins; a tag the feed already bound keeps its release). Candidates are built
#      only from main pushes, so this is also the proof the commit is on main.
# Then upload-to-forca-feed.mjs --promote-lkg moves that archive into the flat /downloads aliases.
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
- downloads: archived downloads -> flat current/LKG download aliases
  ($FEED_URL/downloads/phi-install.sh, versions.json and the four tarballs)
EOF
