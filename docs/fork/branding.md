# Branding: display is `phi`, storage is `pi`

The fork renames what users **see** and keeps what tools **depend on**. That split is the whole
rule, and it exists because Forca, existing docs, and every wrapper script already speak the
upstream `pi` vocabulary — renaming storage or protocol identity would break them for no user
benefit.

## The rule

| Surface | Value | Why |
|---|---|---|
| CLI display name, TUI branding, help text, error prose | **`phi`** | The product name at Exowatt. Driven by `piConfig.name` in `packages/coding-agent/package.json`. |
| Binary / command name | **`phi`**, with **`pi`** kept as a second name | Muscle memory, existing wrappers, and Forca's spawn paths keep working. |
| Config directory | `~/.pi` (unchanged) | Forca's managed extensions, per-pane overlays, and AI-vault session scanning all read `~/.pi`. Moving it orphans every existing profile. |
| Agent-dir / session-dir env vars | `PHI_CODING_AGENT_DIR` / `PHI_CODING_AGENT_SESSION_DIR`, with `PI_*` as a fallback | Derived from the app name upstream, so the rename flips them. The `PI_*` spellings stay supported — see below. |
| Other `PI_*` knobs (`PI_OFFLINE`, `PI_PACKAGE_DIR`, `PI_TELEMETRY`, `PI_SHARE_VIEWER_URL`, `PI_SESSION_ID`, …) | unchanged | Functional identifiers, not branding. Some are injected into tool/bash environments and read by user scripts. |
| npm package names (`@earendil-works/pi-*`) | unchanged | We never publish this fork to npm; renaming would only break the workspace graph and upstream merges. |
| Session file format, `pi.dev` catalog/share URLs | unchanged | Protocol and functional endpoints, not display. |

## How the rename is wired

`packages/coding-agent/package.json` carries the two fork-owned fields:

```json
{
  "piConfig": { "name": "phi", "configDir": ".pi" },
  "bin": { "phi": "dist/cli.js", "pi": "dist/cli.js" }
}
```

`packages/coding-agent/src/config.ts` derives `APP_NAME`, `APP_TITLE`, `CONFIG_DIR_NAME`, and the
env-var names from those fields. Because `configDir` is pinned to `.pi`, the rename touches only
display strings — nothing on disk moves.

`bin` lists both names against the same entrypoint, and the release tarballs ship a `pi` symlink
next to the `phi` binary, so `phi` and `pi` are interchangeable however phi was installed.

## The `PI_*` env-var fallback

Upstream derives the env-var names from the app name, so `piConfig.name = "phi"` turns
`PI_CODING_AGENT_DIR` into `PHI_CODING_AGENT_DIR`. Forca sets the `PI_*` names, so `config.ts`
resolves both, in one place:

- `getEnvAgentDir()` → `PHI_CODING_AGENT_DIR`, else `PI_CODING_AGENT_DIR`
- `getEnvSessionDir()` → `PHI_CODING_AGENT_SESSION_DIR`, else `PI_CODING_AGENT_SESSION_DIR`

The `PHI_*` spelling wins when both are set. Every consumer (`getAgentDir()`, the session-dir
precedence chain in `main.ts`, the first-time-setup guard in `cli/startup-ui.ts`) goes through
those two helpers, so the fallback lives in exactly one place and cannot drift.

## When you touch an upstream file

Ask one question: **would a user read this string, or would a program parse it?**

- A user reads it → `phi`, and prefer interpolating `APP_NAME` / `APP_TITLE` over hardcoding, so
  the string survives the next upstream sync.
- A program parses it (env var, path, package name, URL, session key) → leave it alone.

Never publish this fork to public npm. `npm install -g @earendil-works/pi-coding-agent` installs
**upstream pi**, unbranded; the phi-branded builds come from the internal feed only
(see [Install phi](../install.md)).

## The logo

phi's logo is a Greek **φ** drawn from the same square blocks as upstream's π icon: a
5 × 6 grid where each block is 117.36 units, Pi's own block size. `X` is a block:

```
..X..
.XXX.
X.X.X
X.X.X
.XXX.
..X..
```

![phi logo](../assets/phi-icon.svg){ width="96" }

The glyph is 586.8 × 704.16 units (`viewBox="0 0 586.8 704.16"`); centred in a square it uses
`viewBox="-58.68 0 704.16 704.16"`. The path is:

```
M234.72 0H352.08V117.36H234.72ZM117.36 117.36H469.44V234.72H117.36ZM0 234.72H117.36V352.08H0Z
M234.72 234.72H352.08V352.08H234.72ZM469.44 234.72H586.8V352.08H469.44ZM0 352.08H117.36V469.44H0Z
M234.72 352.08H352.08V469.44H234.72ZM469.44 352.08H586.8V469.44H469.44Z
M117.36 469.44H469.44V586.8H117.36ZM234.72 586.8H352.08V704.16H234.72Z
```

Like Pi's icon it has no brand colour: fill `#F5F5F5` on dark backgrounds and `#0F0F0F` on light
ones. Where the background is unknown (favicon, Windows icon), the φ sits in a `#0F0F0F` rounded
tile.

### Licensing

The φ mark was created by Collin Rijock at Exowatt and is licensed under
Apache-2.0. The upstream `clankolas.png` artwork by Mario Zechner remains under
its original MIT license; the notice is retained in `LICENSE-MIT`.

In the terminal it is 5 cells × 3 lines of half blocks:

```
 ▄█▄
█ █ █
 ▀█▀
```

### Where it is used

| Surface | File | Notes |
|---|---|---|
| TUI startup header | `packages/coding-agent/src/modes/interactive/components/pi-logo.ts` (`phiLogoLines`), header in `interactive-mode.ts` | Drawn when `APP_NAME` is `phi`, beside `phi vX` and the key hints. Apple Terminal (`supportsPiLogo()` false) gets the `phi` text wordmark. Upstream builds (no `piConfig.name`) keep the π logo and its click animation; φ has no easter egg. |
| OAuth callback page | `packages/ai/src/utils/oauth-page.ts` (`LOGO_SVG`) | The page `/login` opens in the browser; `#F5F5F5` on its fixed dark background. `packages/ai` has no app name, so this applies to every build of the fork. |
| Docs site logo | `docs/assets/phi-logo.svg` (`theme.logo` in `mkdocs.yml`) | Bare `#F5F5F5` glyph on the gradient header. |
| Docs favicon | `docs/assets/phi-icon.svg` (`theme.favicon`) | The dark tile. |
| Windows executables and installer | `installer/windows/phi.ico`, set as `PhiIconPath` in `installer/windows/Directory.Build.props` and as `MUI_ICON`/`MUI_UNICON` in `installer/windows/package/installer.nsi` | 16–256 px, drawn per size with whole-pixel blocks so small sizes stay sharp. A build can still pass its own `-p:PhiIconPath=…`. |
| P3 Code provider icon | `phiIcon` in Exowatt-Labs/p3code `packages/provider-pi/src/client.ts` | Model picker, thread rows, settings and mobile; upstream Pi keeps Pi's icon. |

To regenerate the `.ico` after a change to the grid, draw each size with ImageMagick: a
`#0F0F0F` rounded square, then each block as a `#F5F5F5` rectangle of `size / 8` pixels,
and combine the sizes with `convert ico-16.png … ico-256.png phi.ico`.
