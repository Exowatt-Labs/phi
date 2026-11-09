#!/usr/bin/env bash
# The Roadrunner release (.woodpecker/release.yaml). Runs on the Woodpecker local backend (the
# engine VM itself) or any Linux x64/arm64 box:
#   scripts/roadrunner-release.sh build [platform...]   # dist/roadrunner/upload: tarballs, phi-install.sh, versions.json
#   FORCA_FEED_UPLOAD_TOKEN=... scripts/roadrunner-release.sh upload   # archive them as a phi CANDIDATE
#   scripts/roadrunner-release.sh clean [--all]          # drop dist/roadrunner (--all: node_modules, packages/*/dist)
# build needs CI_COMMIT_SHA and CI_PIPELINE_NUMBER (Woodpecker sets them; CI_PIPELINE_CREATED
# is optional); with no platforms it builds darwin-arm64, darwin-x64, linux-x64 and linux-arm64,
# and upload refuses anything less. Node, npm and bun are pinned by version + sha256 under
# dist/roadrunner/tools; HOME, XDG and npm/bun caches stay there too. Nothing is installed
# system-wide. scripts/roadrunner-promote.sh sources this file for setup_node.
set -euo pipefail

NODE_VERSION=22.23.4 # Node 22, as the GitHub Actions release used
NPM_VERSION=11.16.0  # node 22's npm 10 fails the build install ("reading 'edgesOut'")
BUN_VERSION=1.4.4    # the bun of the last GitHub Actions release
NPM_SHA=30fc15697c771002878665c29f49dddde9aa8667fa5719854b2f52d3cd19230b
NPM_REGISTRY=https://npm.dev.exowatt.com/
PUBLIC_NPM_REGISTRY=https://registry.npmjs.org/
ALL_PLATFORMS=(darwin-arm64 darwin-x64 linux-x64 linux-arm64)
UPLOAD_FILES=(phi-darwin-arm64.tar.gz phi-darwin-x64.tar.gz phi-linux-x64.tar.gz phi-linux-arm64.tar.gz phi-install.sh versions.json)
FEED_URL=${FORCA_FEED_BASE_URL:-https://forca.apps.exowatt.com} # override only to test against a stub feed

cd "$(dirname "${BASH_SOURCE[0]}")/.."
root=$PWD
work="$root/dist/roadrunner"
tools="$work/tools"
binaries="$work/binaries"
upload_dir="$work/upload"

die() {
	echo "roadrunner-release: $*" >&2
	exit 1
}

# Pinned tools exist for Linux hosts only. Elsewhere (a maintainer's Mac running the promote
# dry run) setup_node falls back to the node on PATH and build refuses.
node_arch='' host_platform='' bun_pkg='' node_sha='' bun_sha=''
case "$(uname -s)-$(uname -m)" in
Linux-x86_64)
	node_arch=x64 host_platform=linux-x64 bun_pkg=bun-linux-x64-baseline
	node_sha=b8492284c76a54baf58d61668dd0e41ee0fc98adabf9503d30f05d08f55b4406
	bun_sha=2ce69fadd00b741513c52adb8aad3fbee93170d0abaa3b6d04df47ca8659bd40
	;;
Linux-aarch64 | Linux-arm64)
	node_arch=arm64 host_platform=linux-arm64 bun_pkg=bun-linux-aarch64
	node_sha=f7a1e486dbc8b286847815b477d4fb5e9fb963ed4489c3e1588853d685f589f9
	bun_sha=ab95e7e692a53d25a1baa98ee395a17f5f264aedfb3cb15811432d54142f70eb
	;;
Linux-*) die "unsupported machine $(uname -m)" ;;
esac
node_dir="$tools/node-v$NODE_VERSION-linux-$node_arch"

mkdir -p "$tools/home"
# Keep every cache and dotfile in the checkout, not in the shared agent's home.
export HOME="$tools/home" XDG_CACHE_HOME="$tools/cache" XDG_CONFIG_HOME="$tools/config" \
	XDG_DATA_HOME="$tools/data" XDG_STATE_HOME="$tools/state"
export npm_config_cache="$tools/cache/npm" npm_config_update_notifier=false npm_config_fund=false \
	npm_config_audit=false BUN_INSTALL="$tools/bun-home" BUN_INSTALL_CACHE_DIR="$tools/cache/bun" DO_NOT_TRACK=1

# fetch <sha256> <file> <url>...: download into dist/roadrunner/tools from the first url whose
# bytes have the pinned sha256.
fetch() {
	local sha=$1 file="$tools/$2" url
	shift 2
	if [ -f "$file" ] && echo "$sha  $file" | sha256sum -c --quiet - >/dev/null 2>&1; then return; fi
	for url in "$@"; do
		rm -f "$file"
		if curl -fsSL --retry 3 --connect-timeout 20 -o "$file" "$url" &&
			echo "$sha  $file" | sha256sum -c --quiet - >/dev/null 2>&1; then
			return
		fi
		echo "roadrunner-release: $url failed or did not match sha256 $sha" >&2
	done
	rm -f "$file"
	die "could not fetch $2"
}

# Node $NODE_VERSION with npm $NPM_VERSION in place of its bundled npm (what `npm install -g
# npm@...` did on GitHub Actions, but sha256-pinned).
setup_node() {
	if [ -z "$node_arch" ]; then
		command -v node >/dev/null || die "no pinned node for $(uname -s) and no node on PATH"
		echo "roadrunner-release: not Linux; using $(command -v node) $(node --version)" >&2
		return
	fi
	if [ "$("$node_dir/bin/node" --version 2>/dev/null)" != "v$NODE_VERSION" ] ||
		[ "$("$node_dir/bin/npm" --version 2>/dev/null)" != "$NPM_VERSION" ]; then
		fetch "$node_sha" "node-v$NODE_VERSION-linux-$node_arch.tar.gz" \
			"https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$node_arch.tar.gz"
		fetch "$NPM_SHA" "npm-$NPM_VERSION.tgz" \
			"${NPM_REGISTRY}npm/-/npm-$NPM_VERSION.tgz" "${PUBLIC_NPM_REGISTRY}npm/-/npm-$NPM_VERSION.tgz"
		rm -rf "$node_dir"
		tar -xzf "$tools/node-v$NODE_VERSION-linux-$node_arch.tar.gz" -C "$tools"
		rm -rf "$node_dir/lib/node_modules/npm"
		mkdir -p "$node_dir/lib/node_modules/npm"
		tar -xzf "$tools/npm-$NPM_VERSION.tgz" -C "$node_dir/lib/node_modules/npm" --strip-components=1
	fi
	export PATH="$node_dir/bin:$PATH"
	[ "$(node --version)" = "v$NODE_VERSION" ] && [ "$(npm --version)" = "$NPM_VERSION" ] ||
		die "node/npm setup failed"
}

setup_bun() {
	[ -n "$bun_pkg" ] || die "builds run on Linux x64/arm64 only (got $(uname -s) $(uname -m))"
	local bun_dir="$tools/bun-$BUN_VERSION"
	if [ "$("$bun_dir/bin/bun" --version 2>/dev/null)" != "$BUN_VERSION" ]; then
		fetch "$bun_sha" "$bun_pkg-$BUN_VERSION.tgz" \
			"${NPM_REGISTRY}@oven/$bun_pkg/-/$bun_pkg-$BUN_VERSION.tgz" \
			"${PUBLIC_NPM_REGISTRY}@oven/$bun_pkg/-/$bun_pkg-$BUN_VERSION.tgz"
		rm -rf "$bun_dir"
		mkdir -p "$bun_dir/bin"
		tar -xzf "$tools/$bun_pkg-$BUN_VERSION.tgz" -C "$bun_dir/bin" --strip-components=2 package/bin/bun
	fi
	export PATH="$bun_dir/bin:$PATH"
	[ "$(bun --version)" = "$BUN_VERSION" ] || die "bun setup failed"
}

# The internal registry first, the public one if it fails (the lockfile pins every integrity).
npm_ci() {
	npm_config_registry="$NPM_REGISTRY" npm ci --ignore-scripts && return
	echo "roadrunner-release: npm ci via $NPM_REGISTRY failed; retrying via $PUBLIC_NPM_REGISTRY" >&2
	npm_config_registry="$PUBLIC_NPM_REGISTRY" npm ci --ignore-scripts
}

ci_commit() {
	local commit=${CI_COMMIT_SHA:-}
	[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "CI_COMMIT_SHA must be a full commit SHA (got '${commit}')"
	echo "$commit"
}

manifest_field() {
	node -p "require(process.argv[1]).latest[process.argv[2]]" "$upload_dir/versions.json" "$1"
}

build() {
	local platforms=("$@") platform first=1
	[ ${#platforms[@]} -gt 0 ] || platforms=("${ALL_PLATFORMS[@]}")
	for platform in "${platforms[@]}"; do
		[[ " ${ALL_PLATFORMS[*]} " == *" $platform "* ]] || die "unknown platform $platform"
	done
	local commit
	commit=$(ci_commit)
	setup_bun
	setup_node
	echo "==> node $(node --version), npm $(npm --version), bun $(bun --version) on $(uname -m)"

	rm -rf "$binaries" "$upload_dir"
	mkdir -p "$upload_dir"
	# Model data before any install: packages/ai/src/providers/data is gitignored, the offline build
	# checks it, and the generator needs only node builtins (upstream's release order).
	npm run hydrate:model-data
	npm_ci
	# build-binaries.sh takes one --platform and wipes --out, so each target gets its own dir and
	# only the first pays for the package build.
	for platform in "${platforms[@]}"; do
		if [ $first = 1 ]; then
			./scripts/build-binaries.sh --skip-install --offline-model-data --platform "$platform" --out "$binaries/$platform"
			first=0
		else
			./scripts/build-binaries.sh --skip-install --skip-build --platform "$platform" --out "$binaries/$platform"
		fi
	done

	# Stage the candidate exactly as the GitHub Actions release did: phi-version.json inside every
	# tarball, versions.json and phi-install.sh beside them.
	local version release_id published_at
	version=$(node -p "require('./packages/coding-agent/package.json').version")
	release_id=$(node scripts/roadrunner-release.mjs release-id --version "$version" --commit "$commit")
	published_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
	for platform in "${platforms[@]}"; do
		cp "$binaries/$platform/phi-$platform.tar.gz" "$upload_dir/"
	done
	cp scripts/phi-install.sh "$upload_dir/"
	node scripts/roadrunner-release.mjs manifests --out "$upload_dir" --version "$version" \
		--release-id "$release_id" --commit "$commit" --published-at "$published_at"
	for platform in "${platforms[@]}"; do
		tar -xzf "$upload_dir/phi-$platform.tar.gz" -C "$binaries/$platform"
		cp "$upload_dir/phi-version.json" "$binaries/$platform/phi/"
		tar -czf "$upload_dir/phi-$platform.tar.gz" -C "$binaries/$platform" phi
	done
	rm -rf "$binaries"
	(cd "$upload_dir" && sha256sum -- *)

	if [[ " ${platforms[*]} " == *" $host_platform "* ]]; then
		smoke "$version" "$release_id"
	else
		echo "==> no $host_platform build to smoke on this host"
	fi
	echo "==> staged $release_id in $upload_dir"
}

# Run the staged host-platform tarball: `phi --version` and the embedded release identity.
smoke() {
	local version=$1 release_id=$2 dir="$work/smoke" out
	rm -rf "$dir"
	mkdir -p "$dir"
	tar -xzf "$upload_dir/phi-$host_platform.tar.gz" -C "$dir"
	out=$(PI_OFFLINE=1 "$dir/phi/phi" --version)
	echo "==> smoke: $host_platform phi --version: $out"
	[[ "$out" == *"$version"* ]] || die "smoke: phi --version printed '$out', expected $version"
	[ "$(node -p "require(process.argv[1]).releaseId" "$dir/phi/phi-version.json")" = "$release_id" ] ||
		die "smoke: phi-version.json does not carry $release_id"
	[ -L "$dir/phi/pi" ] || die "smoke: the pi compat symlink is missing"
	rm -rf "$dir"
}

# A secret pasted or read from a file often ends in a newline, which is not a valid header value.
trim_token() {
	: "${FORCA_FEED_UPLOAD_TOKEN:?FORCA_FEED_UPLOAD_TOKEN must be set}"
	export FORCA_FEED_UPLOAD_TOKEN="${FORCA_FEED_UPLOAD_TOKEN//[$'\r\n']/}"
}

upload() {
	trim_token
	if [ -n "${CI:-}" ] && [ "${CI_COMMIT_BRANCH:-}" != main ]; then
		die "refusing: candidates are archived from main only (branch '${CI_COMMIT_BRANCH:-}')"
	fi
	local commit file
	commit=$(ci_commit)
	for file in "${UPLOAD_FILES[@]}"; do
		[ -f "$upload_dir/$file" ] || die "missing $upload_dir/$file (run build for all platforms first)"
	done
	setup_node

	local version release_id published_at
	version=$(manifest_field version)
	release_id=$(manifest_field releaseId)
	published_at=$(manifest_field publishedAt)
	[ "$(manifest_field commit)" = "$commit" ] || die "staged versions.json is for another commit"
	[ "$version" = "$(node -p "require('./packages/coding-agent/package.json').version")" ] ||
		die "staged versions.json is for another version"

	local paths=()
	for file in "${UPLOAD_FILES[@]}"; do paths+=("$upload_dir/$file"); done
	node scripts/upload-to-forca-feed.mjs --target downloads \
		--base-url "$FEED_URL" \
		--product phi \
		--release-id "$release_id" \
		--version "$version" \
		--commit "$commit" \
		--status candidate \
		--published-at "$published_at" \
		"${paths[@]}"

	local archive="$FEED_URL/archive/phi/$release_id/downloads"
	cat <<EOF

### phi candidate archived

- version: $version
- release id: $release_id
- commit: $commit
- status: candidate (flat current/LKG aliases were not changed)

Candidate archive install/test command (uses a temporary install):

tmp_dir="\$(mktemp -d)"
export PHI_INSTALL_BASE_URL="$archive"
export PHI_INSTALL_DIR="\$tmp_dir/share/phi"
export PHI_BIN_DIR="\$tmp_dir/bin"
curl -fsSL "\$PHI_INSTALL_BASE_URL/phi-install.sh" | sh
"\$PHI_INSTALL_DIR/phi" --version
rm -rf "\$tmp_dir"

Immutable candidate archive: $archive

The flat LKG install is unchanged until the annotated tag lkg/phi/v$version is pushed on
$commit (the Roadrunner promote pipeline then promotes this archive):

curl -fsSL $FEED_URL/downloads/phi-install.sh | sh

EOF
	for file in "${UPLOAD_FILES[@]}"; do echo "- $archive/$file"; done
}

clean() {
	rm -rf "$work"
	if [ "${1:-}" = --all ]; then
		rm -rf node_modules packages/*/node_modules packages/*/*/node_modules \
			packages/coding-agent/examples/extensions/*/node_modules packages/*/dist
	fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	usage='usage: roadrunner-release.sh build [platform...] | upload | clean [--all]'
	cmd=${1:-}
	shift || true
	case "$cmd" in
	build) build "$@" ;;
	upload) upload ;;
	clean) clean "$@" ;;
	*) die "$usage" ;;
	esac
fi
