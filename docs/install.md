# Install phi

phi ships as a single compiled binary from Exowatt's internal feed. One command installs it:

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

You must be on the Exowatt network — `forca.apps.exowatt.com` is internal-only DNS. No sudo is
involved at any point.

Supported platforms: **macOS arm64**, **macOS x64**, **Linux x64**. Anything else (Windows,
Linux arm64) exits with a clear message; ask in `#apps-help` and we will add it to the release
matrix.

## What it installs

| Path | What |
|---|---|
| `~/.local/share/phi/` | The binary and its runtime assets (themes, docs, examples, native helpers). |
| `~/.local/bin/phi` | Symlink to the binary — the name to use. |
| `~/.local/bin/pi` | Symlink to the *same* binary, so older docs, wrappers, and muscle memory keep working. |

Your configuration and sessions live in `~/.pi/` and are untouched by install and update, by
design — see [Branding](fork/branding.md) for why storage stays `pi`-shaped.

If `~/.local/bin` is not on your `PATH`, the installer prints the line to add to your shell
profile.

Check it worked:

```sh
phi --version
phi --help    # header says phi
```

The binary includes the stall guard and subagent watchdog. Their behavior is documented in
[Stall guard v4](fork/stall-guard.md) and [Subagents and watchdog](fork/subagents.md); updating
phi updates these runtime safeguards together with the rest of the binary.

## Updating

When a newer internal build is available, interactive phi shows a yellow footer hint:

```text
newer phi available (0.83.0-exo.2+abc123def456.r123456789.1) · upgrade with /upgrade or `phi update self`
```

Run `/upgrade` inside phi, or `phi update self` from a shell (a bare `phi update` is the same
thing; `phi update --all` also refreshes your extension packages). Both take the same path: before installing, phi verifies that the
flat feed names a strictly newer, consistently ordered release. It then pins the install to that
release's immutable archive, so a feed change between the check and download cannot move the
laptop backward. Older, malformed, or incomparable metadata is refused. The currently running
process keeps using its already-loaded binary until restart.

```text
$ phi update self
Updating phi 0.83.0-exo.38+f1beaa8bff61.r34243445408.1 → 0.83.0-exo.39+4bc6e95d5c3a.r34310000000.1...
==> Downloading https://forca.apps.exowatt.com/archive/phi/.../phi-darwin-arm64.tar.gz
...
Updated phi from 0.83.0-exo.38+… to 0.83.0-exo.39+…. Restart phi to use it.
```

`phi update self --force` reinstalls whatever the feed currently names, even when you already have
it. If the feed cannot be reached (off the Exowatt network) the command fails with the reason and
exit code 1; a binary that was copied into place without the installer (no `phi-version.json`
beside it) is refused and told to run the one-liner below instead.

You can also re-run the one-liner directly. Unlike `/upgrade`, this is an explicit reinstall of
whatever the flat LKG currently serves, so maintainers can still use it for an intentional recovery.
It downloads the current build, swaps the whole tree atomically, and refreshes the symlinks.

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

The release workflow publishes `versions.json` beside the installer and embeds a
`phi-version.json` release identity into every archive. The identity includes the package version,
git SHA, workflow run, and attempt. Phi orders the fork's versions as
`X.Y.Z < X.Y.Z-exo.1 < X.Y.Z-exo.2`, then uses the workflow run and attempt to order builds of the
same version. Contradictory signals fail closed.

On compiled builds `phi update self` never consults pi.dev or npm: that upstream package-manager
path would fetch public pi rather than the internal compiled fork, so the fork routes it to the
Forca feed instead. (npm/pnpm/bun source installs keep upstream's behaviour.)

Every push to `main` archives a fresh **candidate** under an immutable release URL
(`.github/workflows/release-binaries.yml`). Candidate publication does not change the flat
`/downloads` files. The flat files are the current **LKG** (last known good) and change only when
the manual `Promote phi LKG` workflow passes the exact tag and ancestry checks. This keeps a
main build available for testing without making an unverified build the version that the team
installs.

## Testing a candidate archive

The candidate workflow summary prints the immutable archive URL and an isolated install/test
command. The same shape can be run manually by replacing `<release-id>`; the release id is
`<version>+<sha12>.r<run-id>.<attempt>` in the path, so a deliberate rebuild of
the same commit remains a separate immutable candidate:

```sh
tmp_dir="$(mktemp -d)"
export PHI_INSTALL_BASE_URL="https://forca.apps.exowatt.com/archive/phi/<version>+<sha12>.r<run-id>.<attempt>/downloads"
export PHI_INSTALL_DIR="$tmp_dir/share/phi"
export PHI_BIN_DIR="$tmp_dir/bin"
curl -fsSL "$PHI_INSTALL_BASE_URL/phi-install.sh" | sh
"$PHI_INSTALL_DIR/phi" --version
rm -rf "$tmp_dir"
```

Using `PHI_INSTALL_BASE_URL` is important: it makes the unchanged installer fetch all platform
artifacts from the immutable candidate archive instead of the flat LKG directory. The candidate
archive contains the tarballs, installer, and internally consistent `versions.json`. The curl
one-liner consumes the flat LKG directly; `/upgrade` checks the flat `versions.json` and then
installs the exact approved release from its immutable archive.

## Promoting or recovering LKG

A maintainer promotes a tested candidate by running `Promote phi LKG` with its package version and
full commit SHA. The workflow requires `lkg/phi/v<VERSION>` to resolve exactly to that commit and
requires the commit to be reachable from `origin/main`. It then promotes the archived tarballs,
installer, and `versions.json` into the flat `/downloads` names without rebuilding. The ordinary
team command remains unchanged:

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

To recover from a bad LKG, select any prior archived release, verify its version and commit, and
run the same promotion workflow after the exact LKG tag has been authorized for that commit. This
rolls the flat aliases back to the prior archive; no rebuild is required. Candidate archives are
therefore the recovery history as well as the testing channel.

## Configuring the Exowatt gateway

**Easy path:** Forca → **Settings → Agents → phi**. Forca writes the gateway credentials and model
list for you, and its managed extensions and per-pane overlays are already wired to `~/.pi`.

**Shared-catalog path:** sign in with `/hub login`, then run:

```text
/hub install farce/phi-config
```

That bundle includes the credential-free Exowatt catalog for the bare `sol`, `terra`, and `luna`
routes. Those GPT-5.6 aliases use AWS Bedrock Mantle through the native Responses path, a 1M-token
context window, request-wide long-context pricing above 272K input tokens, and explicit 30-minute
prompt caching. phi derives the cache key from the session and places the breakpoint at the end of
the stable instruction prefix. Set the environment variable referenced by the catalog or provide
recipient-local auth; the hub never distributes API keys. An existing
`~/.pi/agent/models.json` has higher precedence than imported catalogs. See
[Sharing config with the phi hub](fork/hub-sharing.md#sharing-model-catalogs-safely).

**Manual path:** edit the files under `~/.pi/agent/`:

- `models.json` — provider/model definitions (point them at the internal LiteLLM gateway)
- [`auth.json`](auth-token.md#credential-store-boundary) — the gateway API key

Both are plain JSON files in the agent directory for human setup and backup. External tools must not read `auth.json` directly; use [`phi auth token`](auth-token.md) instead. `phi --help` lists the env-var
overrides, including `PHI_CODING_AGENT_DIR` (and the still-supported `PI_CODING_AGENT_DIR`) if you
want a non-default agent directory.

On the GPT-5.6 aliases (`sol` / `terra` / `luna`) you can also trade money for latency — Fast mode
is up to 2.5× faster at 2× the price, Flex is cheaper and slower. See
[Service tiers (Fast mode)](fork/service-tiers.md).

## Uninstalling

```sh
rm -rf ~/.local/share/phi
rm -f ~/.local/bin/phi ~/.local/bin/pi
```

Add `rm -rf ~/.pi` only if you also want to discard your config, sessions, and installed
extensions.

## Note on npm

`npm install -g @earendil-works/pi-coding-agent` installs **upstream pi** — unbranded, no Exowatt
defaults, and not this fork. We never publish phi to public npm. The phi-branded builds come from
the internal feed above, and nothing else.
