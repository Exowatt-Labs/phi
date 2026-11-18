#!/bin/sh
#
# phi installer — Exowatt's internal build of the pi coding agent.
#
#   curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
#
# Installs the compiled binary tree into ~/.local/share/phi and symlinks both
# `phi` and `pi` into ~/.local/bin. Re-running updates in place (idempotent).
# Never uses sudo. Requires the Exowatt network (forca.apps.exowatt.com is
# internal-only DNS).
#
# This file is published verbatim to the Forca feed by the Roadrunner release
# (.woodpecker/release.yaml) — keep it dependency-free POSIX sh.

set -eu

BASE_URL="${PHI_INSTALL_BASE_URL:-https://forca.apps.exowatt.com/downloads}"
INSTALL_DIR="${PHI_INSTALL_DIR:-$HOME/.local/share/phi}"
BIN_DIR="${PHI_BIN_DIR:-$HOME/.local/bin}"

die() {
	printf 'phi-install: %s\n' "$1" >&2
	exit 1
}

info() {
	printf '==> %s\n' "$1"
}

detect_platform() {
	os="$(uname -s)"
	arch="$(uname -m)"

	case "$os" in
	Darwin) os_slug="darwin" ;;
	Linux) os_slug="linux" ;;
	*)
		die "unsupported operating system: $os (phi ships darwin and linux builds only; on Windows use WSL)"
		;;
	esac

	case "$arch" in
	arm64 | aarch64) arch_slug="arm64" ;;
	x86_64 | amd64) arch_slug="x64" ;;
	*)
		die "unsupported CPU architecture: $arch (phi ships arm64 and x64 builds only)"
		;;
	esac

	# Only the platforms the release pipeline actually publishes.
	case "$os_slug-$arch_slug" in
	darwin-arm64 | darwin-x64 | linux-x64 | linux-arm64) ;;
	*)
		die "no published phi build for $os_slug-$arch_slug — ask in #apps-help to have it added to the release matrix"
		;;
	esac

	PLATFORM="$os_slug-$arch_slug"
}

main() {
	command -v curl >/dev/null 2>&1 || die "curl is required"
	command -v tar >/dev/null 2>&1 || die "tar is required"

	detect_platform
	archive="phi-$PLATFORM.tar.gz"
	url="$BASE_URL/$archive"

	tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/phi-install.XXXXXX")"
	# shellcheck disable=SC2064 # expand tmp_dir now: the trap must not depend on later state.
	trap "rm -rf '$tmp_dir'" EXIT INT TERM

	info "Downloading $url"
	curl -fsSL "$url" -o "$tmp_dir/$archive" ||
		die "download failed — are you on the Exowatt network? ($url)"

	info "Extracting"
	tar -xzf "$tmp_dir/$archive" -C "$tmp_dir"
	[ -x "$tmp_dir/phi/phi" ] || die "archive layout unexpected: $tmp_dir/phi/phi is missing"

	# Swap the whole tree so a failed download can never leave a half-installed phi.
	mkdir -p "$(dirname "$INSTALL_DIR")"
	previous_dir="$INSTALL_DIR.previous.$$"
	if [ -e "$INSTALL_DIR" ]; then
		mv "$INSTALL_DIR" "$previous_dir"
	fi
	if mv "$tmp_dir/phi" "$INSTALL_DIR"; then
		rm -rf "$previous_dir"
	else
		[ -e "$previous_dir" ] && mv "$previous_dir" "$INSTALL_DIR"
		die "could not install into $INSTALL_DIR"
	fi

	# Both names point at the same binary: `phi` is the brand, `pi` keeps older
	# docs, wrappers, and muscle memory working.
	mkdir -p "$BIN_DIR"
	ln -sf "$INSTALL_DIR/phi" "$BIN_DIR/phi"
	ln -sf "$INSTALL_DIR/phi" "$BIN_DIR/pi"

	version="$("$INSTALL_DIR/phi" --version 2>/dev/null || echo unknown)"
	info "Installed phi $version to $INSTALL_DIR"
	info "Linked $BIN_DIR/phi and $BIN_DIR/pi"

	case ":$PATH:" in
	*":$BIN_DIR:"*) ;;
	*)
		printf '\n'
		printf '%s is not on your PATH. Add it to your shell profile:\n' "$BIN_DIR"
		printf '\n'
		# shellcheck disable=SC2016 # $PATH must stay literal: it is shell-profile text, not a value to expand here.
		printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
		printf '\n'
		;;
	esac

	printf 'Next: run "phi" to start. Docs: https://phi.docs.exowatt.com/install/\n'
}

main "$@"
