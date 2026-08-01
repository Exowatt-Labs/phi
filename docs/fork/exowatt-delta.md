# Exowatt delta

What this fork changes relative to [earendil-works/pi](https://github.com/earendil-works/pi).
The policy is to keep the delta **small, additive, and enumerable** — anything generally useful
should be offered upstream instead of growing private divergence.

## Current delta

| Change | Commit / PR | Why |
|---|---|---|
| Removed all upstream GitHub Actions workflows | `2976043` | Upstream CI (release, publish, skill round-trip matrix) isn't applicable to the private fork; it ran red and consumed runners. Exowatt adds back only what we need (docs deploy). |
| Added Exowatt docs site (`mkdocs.yml`, `docs/`, `Taskfile.yml`, `docs-requirements.txt`, deploy workflow) | this repo | House-standard docs + proposals home at [phi.docs.exowatt.com](https://phi.docs.exowatt.com). |

## Planned delta

Tracked as proposals and feads beads (forca board):

- Hardening: stop pi.dev phone-home surfaces and disable/redirect the public `/share` upload (bead `forca-hte`).
- LiteLLM-gateway provider defaults, shared team config, feads integration — see the
  [phi agent harness proposal](../proposals/phi-agent-harness.md).

## Rules of the road

- New Exowatt-only files (like these docs) are preferred over edits to upstream files — they merge cleanly forever.
- Where an upstream file must be changed, keep the change minimal and note it in the table above.
- Never remove this page's history: it is the fork's audit trail.
