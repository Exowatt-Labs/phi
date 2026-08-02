# Exowatt delta

What this fork changes relative to [earendil-works/pi](https://github.com/earendil-works/pi).
The policy is to keep the delta **small, additive, and enumerable** — anything generally useful
should be offered upstream instead of growing private divergence.

## Current delta

| Change | Commit / PR | Why |
|---|---|---|
| Removed all upstream GitHub Actions workflows | `2976043` | Upstream CI (release, publish, skill round-trip matrix) isn't applicable to the private fork; it ran red and consumed runners. Exowatt adds back only what we need (docs deploy). |
| Added Exowatt docs site (`mkdocs.yml`, `docs/`, `Taskfile.yml`, `docs-requirements.txt`, deploy workflow) | this repo | House-standard docs + proposals home at [phi.docs.exowatt.com](https://phi.docs.exowatt.com). |
| Rebranded the CLI to **phi** (`piConfig.name`, `bin: {phi, pi}`, hardcoded display strings → `APP_NAME`) | this repo | The product name at Exowatt. Storage and protocol identity stay `pi`-shaped — the rule and the full display/functional table live in [Branding](branding.md). |
| `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` kept working alongside the derived `PHI_*` names (`config.ts` helpers `getEnvAgentDir()` / `getEnvSessionDir()`) | this repo | The rename flips the derived env-var names; Forca and existing docs set the `PI_*` spellings. |
| Internal binary distribution (`.github/workflows/release-binaries.yml`, `scripts/phi-install.sh`, `scripts/upload-to-forca-feed.mjs`, `BIN_NAME` in `scripts/build-binaries.sh`) | this repo | Ship phi to the team without public npm — see [Install phi](../install.md). |
| Built-in `hub` extension (`packages/coding-agent/src/extensions/hub/`, one line in `src/extensions/index.ts`) | this repo | Every phi binary can export/import/share agent configuration from minute 0 against [phi-hub](https://github.com/Exowatt-Labs/phi-hub). Ships built-in rather than as an installable package precisely because a config-sharing tool you must first install solves nothing. Imports stay isolated behind a single `packages` entry — see [Sharing config with the phi hub](hub-sharing.md). |

## Planned delta

Tracked as proposals and feads beads (forca board):

- Hardening: stop pi.dev phone-home surfaces and disable/redirect the public `/share` upload (bead `forca-hte`).
- LiteLLM-gateway provider defaults, shared team config, feads integration — see the
  [phi agent harness proposal](../proposals/phi-agent-harness.md).

## Rules of the road

- New Exowatt-only files (like these docs) are preferred over edits to upstream files — they merge cleanly forever.
- Where an upstream file must be changed, keep the change minimal and note it in the table above.
- Never remove this page's history: it is the fork's audit trail.
