# Distribution & updates

How a change merged to `main` in **phi** or **forca** reaches everyone else's machine: what
builds, where it publishes, and what (if anything) a teammate has to do to pick it up.

Everything ships through one internal feed — **`forca.apps.exowatt.com`** — served by the
[`Exowatt-Labs/forca-updates`](https://github.com/Exowatt-Labs/forca-updates) app. That hostname
is **internal-only DNS**: you must be on the Exowatt network to download or update anything.
Nothing is ever published to public npm, GitHub Releases, or any external host.

## TL;DR

| | phi (CLI) | forca (desktop app) |
|---|---|---|
| Ships when | every push to `main` | every push to `main` (dev) · manual dispatch (signed) |
| Built by | `.github/workflows/release-binaries.yml` in [phi](https://github.com/Exowatt-Labs/phi) | `.github/workflows/release.yml` in [forca](https://github.com/Exowatt-Labs/forca) |
| Published to | immutable candidate archive; explicit promotion to `/downloads` LKG | `/downloads` (dev) · `/updates/{stable,rc}` + `/downloads` (signed) |
| Teammate gets it by | re-running the install one-liner after LKG promotion | re-downloading the DMG (today) · in-app auto-update (once signing lands) |
| Latency after merge | one CI run to archive; manual promotion after testing | one CI run (~macOS build + upload) |

## phi — the CLI

**Pipeline** (`release-binaries.yml`, triggers on push to `main`; docs- and markdown-only pushes
are skipped):

1. **Build** — a GitHub-hosted runner cross-compiles single-binary builds with bun for
   `darwin-arm64`, `darwin-x64`, `linux-x64`, and `linux-arm64`.
2. **Archive candidate** — the internal `[self-hosted, app-deploy]` runner pool uploads the
   tarballs, `phi-install.sh`, and `versions.json` with release metadata. The feed archives them
   under an immutable release URL and does **not** update flat `/downloads` current/LKG aliases.
   Older in-flight builds are cancelled.
3. **Promote explicitly** — after candidate testing, the manual `promote-lkg.yml` workflow checks
   the exact `lkg/phi/v<VERSION>` tag and commit ancestry, then promotes the archived files to the
   flat names without rebuilding. This is the only step that changes what teammates install.

**Getting it / updating it** — the same command both times:

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

Idempotent, no sudo, swaps the installed tree atomically, leaves `~/.pi/` (your config and
sessions) untouched. Full details, paths, and uninstall: [Install phi](install.md).

Things to know:

- **There is no auto-update.** Interactive phi shows a footer hint when the feed has a newer
  release; you take it with `phi update self` (or `/upgrade` inside phi), or by re-running the
  installer. "Latest" is the promoted LKG, not whatever `main` last built — see
  [Install phi](install.md#updating) for candidate vs LKG.
- On compiled builds `phi update self` resolves against the Forca feed, never pi.dev/npm —
  the upstream path would fetch public pi and overwrite the fork.
- `npm install -g @earendil-works/pi-coding-agent` installs **upstream pi**, not phi. Never the
  right move for the fork.

## forca — the desktop app

Two channels out of one workflow (`release.yml`):

### Dev channel — automatic, unsigned

Every push to `main` builds macOS x64 + arm64 DMGs (ad-hoc signed, **not** Apple-notarized) on
GitHub-hosted `macos-15` runners, then the internal runner pool publishes them to fixed names:

- <https://forca.apps.exowatt.com/downloads/forca-dev-macos-arm64.dmg>
- <https://forca.apps.exowatt.com/downloads/forca-dev-macos-x64.dmg>

To pick up a dev build, **download the DMG and reinstall manually**. Dev builds are never
published to `/updates/*` — on purpose: macOS clients would download an unsigned update and fail
to install it.

### Signed channel — manual, auto-updating

A maintainer runs the `Release` workflow via `workflow_dispatch`, choosing a channel (`stable` or
`rc`). The workflow bumps an `-exo.N` version, commits + tags, builds a **signed + notarized**
macOS release, and publishes the update feed (`latest-mac.yml` + artifacts) to
`/updates/{channel}` plus the DMGs to `/downloads`.

Installed apps poll their channel feed via electron-updater
(`https://forca.apps.exowatt.com/updates/stable` by default) and **update themselves** — zero
teammate action.

> **Status:** the signed path hard-requires the Apple Developer ID secrets (`MAC_CERTS`,
> `APPLE_ID`, …) and is **dormant until those land**. Until then, dev DMGs + manual reinstall is
> the only forca update path.

## Rules of the road

- **Merging to `main` archives a candidate.** For phi, a main push is not an LKG change: test the
  immutable candidate archive first, then use the explicit promotion workflow when it is ready.
  The flat installer URL remains stable throughout candidate testing.
- **Internal network required** for every download and update; off-network machines simply can't
  resolve the feed.
- **Never publish these externally** (npm, GitHub Releases, public hosts). The internal feed is
  the only distribution point, by policy.
- Feed uploads authenticate with the `FORCA_FEED_UPLOAD_TOKEN` repo secret via each repo's
  `upload-to-forca-feed.mjs`; the publish jobs must run on `[self-hosted, app-deploy]` because
  only that pool resolves the internal DNS.

## Machine-readable summary

Stable facts for agents and scripts. If this block disagrees with the workflows, the workflows
win — update this page.

```yaml
feed:
  host: forca.apps.exowatt.com          # internal-only DNS; Exowatt network required
  served_by: Exowatt-Labs/forca-updates
  upload_script: upload-to-forca-feed.mjs   # per-repo copy; auth: FORCA_FEED_UPLOAD_TOKEN secret
  publish_runner_labels: [self-hosted, app-deploy]

phi:
  repo: Exowatt-Labs/phi
  workflow: .github/workflows/release-binaries.yml
  trigger: push to main (skips docs/** and **.md) | workflow_dispatch
  platforms: [darwin-arm64, darwin-x64, linux-x64, linux-arm64]
  candidate_archive: "https://forca.apps.exowatt.com/archive/phi/<version>+<sha12>.r<run-id>.<attempt>/downloads/"
  lkg_artifacts:
    - https://forca.apps.exowatt.com/downloads/phi-darwin-arm64.tar.gz
    - https://forca.apps.exowatt.com/downloads/phi-darwin-x64.tar.gz
    - https://forca.apps.exowatt.com/downloads/phi-linux-x64.tar.gz
    - https://forca.apps.exowatt.com/downloads/phi-linux-arm64.tar.gz
    - https://forca.apps.exowatt.com/downloads/phi-install.sh
    - https://forca.apps.exowatt.com/downloads/versions.json
  install_and_update: "curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh"
  promotion_workflow: .github/workflows/promote-lkg.yml
  auto_update: false
  self_update_command: "phi update self"   # Forca feed only; never pi.dev/npm on compiled builds
  public_npm: never

forca:
  repo: Exowatt-Labs/forca
  workflow: .github/workflows/release.yml
  channels:
    dev:
      trigger: push to main (skips docs/** and **.md)
      signed: false            # ad-hoc only; never published to /updates/*
      artifacts:
        - https://forca.apps.exowatt.com/downloads/forca-dev-macos-arm64.dmg
        - https://forca.apps.exowatt.com/downloads/forca-dev-macos-x64.dmg
      update_action: manual DMG download + reinstall
    stable: &signed
      trigger: workflow_dispatch(channel)
      signed: true             # Developer ID + notarization; DORMANT until Apple secrets land
      feed: https://forca.apps.exowatt.com/updates/stable/latest-mac.yml
      versioning: "-exo.N suffix, tagged vX.Y.Z-exo.N"
      update_action: automatic (electron-updater polls the channel feed)
    rc:
      <<: *signed
      feed: https://forca.apps.exowatt.com/updates/rc/latest-mac.yml
```
