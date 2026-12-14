# phi

phi is Exowatt's fork of [earendil-works/pi](https://github.com/earendil-works/pi), a multi-model
agent harness and self-extensible coding agent. It is one leg of the SW team's dev-tooling stack
(alongside [forca](https://github.com/Exowatt-Labs/forca), the orchestrator interface, and
[feads](https://github.com/Exowatt-Labs/feads), the cross-agent coordination plane), intended to
become the shared, model-agnostic harness with shared-but-personalizable configuration, routed
through the self-hosted LiteLLM gateway.

## Start here

| If you're… | Go to |
|---|---|
| New to phi (or onboarding someone/something that is) | [Onboarding](onboarding.md) |
| Installing phi on your machine | [Install phi](install.md) |
| Wondering how merges become updates (phi & forca) | [Distribution & updates](distribution.md) |
| Wondering what we changed vs upstream pi | [Exowatt delta](fork/exowatt-delta.md) |
| Asking a side question while the agent is running | [`/btw` — non-blocking side questions](btw.md) |
| Connecting MCP servers or diagnosing MCP tools | [Native MCP](mcp.md) |
| Putting an agent inside an Exowatt app, on the person's own key | [Embedding phi in an app](embedding-phi-in-an-app.md) |
| Unsure whether a string says `pi` or `phi` | [Branding](fork/branding.md) |
| Paying for speed (or saving on batch work) on the GPT-5.6 line | [Service tiers (Fast mode)](fork/service-tiers.md) |
| Running subagents / swarms from phi | [Subagents and watchdog](fork/subagents.md) |
| Understanding turn-stall recovery | [Stall guard v4](fork/stall-guard.md) |
| Seeing what an agent is waiting on (renders, CI, replies) | [Waiting on](fork/waiting-on.md) |
| Letting the agent show charts, tables and dashboards inline in the terminal | [Inline display](inline-display.md) |
| Moving a session to another computer from the phone, queued messages, Send now | [Remote: transfer, queue, command usage](fork/remote-transfer.md) |
| Understanding context-budget checkpoints | [Context budget and checkpoints](fork/context-budget.md) |
| Pulling in upstream changes | [Upstream sync](fork/upstream-sync.md) |
| After forward-looking design and decision history | [Proposals](proposals/index.md) |

## Upstream

Upstream documentation lives at [pi.dev/docs](https://pi.dev/docs/latest) and remains the
reference for harness usage; these pages only cover what Exowatt adds, removes, or decides.
