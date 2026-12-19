# Install phi

phi ships as a single compiled binary from Exowatt's internal feed. One command installs it:

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

You must be on the Exowatt network — `forca.apps.exowatt.com` is internal-only DNS. No sudo is
involved at any point. Off the Exowatt network, use [Homebrew](#homebrew) instead.

Supported platforms: **macOS arm64**, **macOS x64**, **Linux x64**, **Linux arm64** (e.g. the
Graviton devboxes). Anything else (Windows) exits with a clear message; ask in `#apps-help` and
we will add it to the release matrix.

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

## Homebrew

phi is also on Homebrew, and that install works off the Exowatt network:

```sh
brew install exowatt-labs/exowatt/phi
```

It installs the same LKG build as the curl installer, from the GitHub release on the LKG tag in
`Exowatt-Labs/phi`. The formula lives in the `Exowatt-Labs/homebrew-exowatt` tap and links both
`phi` and `pi` into the Homebrew `bin`.

On a Homebrew install, `/upgrade` and `phi update self` run `brew update` and then
`brew upgrade exowatt-labs/exowatt/phi`. You can run those yourself too.

On a curl install, `/upgrade` and `phi update self` still use the Forca feed when they can reach
it. When the feed cannot be reached, they fall back to Homebrew: if the formula has a newer build,
they install it and switch that machine to the Homebrew install by re-pointing `~/.local/bin/phi`
and `~/.local/bin/pi` at it. Automatic updates never make that switch on their own.

You do not publish anything by hand. Every LKG promotion publishes the GitHub release and the
formula (the `homebrew` step of `.woodpecker/promote.yaml`).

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

The release pipeline publishes `versions.json` beside the installer and embeds a
`phi-version.json` release identity into every archive. The identity includes the package version,
git SHA, and a run component: `r<UTC YYYYMMDDHHMMSS>.<pipeline number>` for Roadrunner builds,
`r<run id>.<attempt>` for older GitHub Actions builds. Phi orders the fork's versions as
`X.Y.Z < X.Y.Z-exo.1 < X.Y.Z-exo.2`, then uses the run component to order builds of the same
version. The timestamp is larger than any GitHub run id, so Roadrunner builds sort after the old
ones. Contradictory signals fail closed.

On compiled builds `phi update self` never consults pi.dev or npm: that upstream package-manager
path would fetch public pi rather than the internal compiled fork, so the fork routes it to the
Forca feed instead. (npm/pnpm/bun source installs keep upstream's behaviour.)

Every non-docs push to `main` archives a fresh **candidate** under an immutable release URL
(the Roadrunner release pipeline, `.woodpecker/release.yaml`). Candidate publication does not
change the flat `/downloads` files. The flat files are the current **LKG** (last known good) and
change only when a pushed `lkg/phi/v<VERSION>` tag passes the promote pipeline's checks
(`.woodpecker/promote.yaml`). This keeps a main build available for testing without making an
unverified build the version that the team installs.

## Testing a candidate archive

The `upload` step log of the release pipeline (`gh rr logs upload`, or the console at
https://cicd.apps.exowatt.com) prints the immutable archive URL and an isolated install/test
command. The same shape can be run manually by replacing `<release-id>`; the release id is
`<version>+<sha12>.r<UTC YYYYMMDDHHMMSS>.<pipeline number>` in the path, so a deliberate rebuild
of the same commit remains a separate immutable candidate:

```sh
tmp_dir="$(mktemp -d)"
export PHI_INSTALL_BASE_URL="https://forca.apps.exowatt.com/archive/phi/<release-id>/downloads"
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

A maintainer promotes a tested candidate by pushing an annotated tag on its commit:

```sh
git tag -a lkg/phi/v<VERSION> -m "phi <VERSION>" <commit>
git push origin lkg/phi/v<VERSION>
```

The tag push runs the Roadrunner promote pipeline. It requires the tag to be exactly
`lkg/phi/v<package version at that commit>`, annotated, and on that commit; it requires green
Roadrunner CI on that commit (the GitHub commit status `ci/woodpecker/push/ci`, or
`ci/woodpecker/manual/ci`, is `success`: a red, pending, or missing CI result refuses); and it
requires an archived candidate of that version and commit in the feed catalog; candidates are built
only from `main`, so this is also the on-`main` check. If CI or the candidate is still running,
rerun the promote pipeline after it lands (`gh rr rerun <pipeline#>`). In an emergency,
`PROMOTE_IGNORE_CI=1` on a manual run skips only the CI requirement, and the step log and
promotion summary record it; `scripts/roadrunner-promote.sh` documents how. It then promotes the archived tarballs,
installer, and `versions.json` into the flat `/downloads` names without rebuilding. Its `homebrew`
step then copies the same files to the GitHub release on the tag and writes the Homebrew formula
(`scripts/roadrunner-homebrew.sh`, with the repo secret `github_release_token`, events tag); if
it fails, fix the cause and rerun the pipeline, since every part of it is idempotent. The ordinary
team command remains unchanged:

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

To recover from a bad LKG, install a prior archive directly with the `PHI_INSTALL_BASE_URL`
command above; no rebuild is required. The feed binds each LKG tag to exactly one release, so a
tag is never moved to another build, and a new shippable build needs the next `-exo.N`. Candidate
archives are therefore the recovery history as well as the testing channel.

## Configuring the Exowatt gateway

**Easy path:** Forca → **Settings → Agents → phi**. Forca writes the gateway credentials and model
list for you, and its managed extensions and per-pane overlays are already wired to `~/.pi`.

**Shared-catalog path:** sign in with `/hub login`, then run:

```text
/hub install exowatt/gateway-models
```

That credential-free catalog is generated from the deployed gateway configuration and republished
after every gateway apply. It includes the supported Claude, GPT role, and open-model routes with
their client metadata. Provide recipient-local auth; the hub never distributes API keys. An existing
`~/.pi/agent/models.json` has higher precedence than imported catalogs. See
[Sharing config with the phi hub](fork/hub-sharing.md#sharing-model-catalogs-safely).

For the complete guided setup—including MCP servers, per-developer secret delivery, and internal
telemetry—install `/hub install exowatt/phi-first-run-setup` and invoke that skill.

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
