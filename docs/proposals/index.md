---
title: Proposals
---

# Proposals

Forward-looking design docs and plans for changes we're considering. Each one captures the motivation, design sketch, alternatives considered, and open questions — so colleagues can annotate and push back before anything is built.

## Status lifecycle

Proposals carry a `status` frontmatter field:

- `draft` — actively being written, open to major revision
- `under-review` — stakeholders reviewing; please annotate or comment
- `accepted` — agreed; awaiting implementation
- `accepted-with-modifications` — agreed in principle, but with material changes vs. the original; the body documents the deltas (implementation often lives elsewhere — link to it)
- `rejected` — decided against (doc stays as a record of *why*)
- `superseded` — replaced by a newer proposal (link to it in the frontmatter)
- `implemented` — shipped; doc stays as the canonical design record

## Current proposals

<!-- Active proposals (draft / under-review / accepted) get listed here by the manage-proposal skill -->

- [phi as the Exowatt agent harness — beyond the fork](phi-agent-harness.md) — `draft`
- [Phi as the FluxBots agent harness on AWS AgentCore](fluxbots-phi-agent-harness.md) — `draft`
- [OTel/OTLP observability for phi → Grafana](otel-observability.md) — `draft`
- [Composing dependent tool calls in one turn](tool-call-composition.md) — `draft` — exploratory snapshot: prior art and phi's seams for chained/code-mode tool calls, no design

## Archived

Terminal-state proposals — `implemented`, `superseded`, `rejected` — regroup here once they reach that status. They are kept as the decision record, **never deleted**. Archiving is a status + nav change only: the file stays at its original path and keeps its URL (a URL change would orphan Hypothesis annotations).

<!-- Archived proposals get listed here by the manage-proposal skill — the file is NOT moved, only its index/nav entry -->

## Writing a new proposal

Use the `/manage-proposal` skill (`docs:manage-proposal`). It handles the frontmatter, nav update, index link, status transitions, and supersede/archive moves. Once the file exists:

1. Fill in motivation, proposed solution, alternatives, open questions.
2. Merge it to `main` so reviewers can annotate: Roadrunner publishes the docs site from `main` only (`.woodpecker/docs.yaml`). `task docs:serve` previews a branch locally with the production annotations.
3. As reviews come in, have the skill move `status` (`draft` → `under-review` → `accepted` / `rejected` → `implemented`, or `superseded` when replaced). Don't delete old proposals — they regroup under Archived (file stays put) as the decision record.
