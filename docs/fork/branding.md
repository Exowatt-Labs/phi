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
