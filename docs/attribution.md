# Spend attribution and telemetry

phi labels every LLM request it sends through the Exowatt LiteLLM gateway, and every telemetry
signal it exports, with who, where and which session, so spend can be split below
person × day × model: by repo, P3 project and thread, phi session (main or subagent, rolled up
to its root), host and client surface.

Before this, a gateway SpendLogs row carried only the key alias, model, tokens, IP and
User-Agent. `session_id` was a fresh random value per request, and `request_tags` held only the
User-Agent auto-tags. The out-of-tree `phi-otel` extension keyed people by the cwd's git email
(one person showed up as four users), reported P3 sessions as `print`, and had no project or
thread labels.

## One context, two consumers

`packages/coding-agent/src/core/attribution.ts` computes the context once per process. The
gateway headers and the built-in `telemetry` extension both read it.

| Field | Source |
|---|---|
| `repo` | `owner/name` from the cwd repo's `origin` remote (a linked worktree resolves to its parent repo); else the main checkout's directory name. Credentials or hosts in the URL never survive. |
| `branch` | Current branch; unset on a detached HEAD. |
| `project` | `P3_PROJECT_ID`, when the host sets it. |
| `p3_thread` | `P3_THREAD_ID`, when the host sets it. |
| `session` | This phi session id. |
| `root_session` | The top-level session. A parent passes it to its subagents as `PHI_ROOT_SESSION_ID`. |
| `agent` | `main`, or `subagent` when `PI_SUBAGENT_ID` is set. |
| `subagent_name` | `PI_SUBAGENT_NAME` (subagents only). |
| `client` | `PHI_CLIENT` (P3 sets `p3`; a parent passes its own to subagents), else `forca` under Forca/Orca, else `tui` / `rpc` / `print` from the app mode. |
| `host` | `os.hostname()`. |
| `user` | `PHI_USER_EMAIL`, else the legacy `PHI_OTEL_USER`, else the `/hub login` email when it is `@exowatt.com`, else an `@exowatt.com` git `user.email` from any config scope, else the effective git email, else `$USER`. Lower-cased. |

No prompt or content data, absolute paths or secrets are part of the context. Values are reduced
to printable ASCII and capped at 128 characters. Resolution fails open: a missing git, an
unreadable `hub.json` or a timeout leaves the field unset. The first lookup for a working
directory runs three synchronous `git` calls (1.5 s timeout each, normally a few milliseconds),
which can delay the request doing that lookup; later requests reuse the cached result.

## Gateway labels

Requests whose base URL origin is exactly `https://llm.dev.exowatt.com` get three headers. Direct
Anthropic, OpenAI, local and every other provider get none. `PHI_GATEWAY_ATTRIBUTION=0` turns
them off. A header the caller already set wins. These headers work on LiteLLM 1.95.0 with no
gateway config change (`litellm/proxy/litellm_pre_call_utils.py`):

| Header | Lands in | Content |
|---|---|---|
| `x-litellm-session-id` | `"LiteLLM_SpendLogs".session_id` | The phi session id. |
| `x-litellm-tags` | `request_tags` (and LiteLLM's daily tag spend table) | `repo:<owner/name>,client:<client>,agent:<main\|subagent>[,project:<id>]`. Low-cardinality fields only, because each tag value becomes daily aggregate rows. |
| `x-litellm-spend-logs-metadata` | `metadata->'spend_logs_metadata'` | JSON with `phi_attribution` (shape version, `1`), `repo`, `branch`, `project`, `p3_thread`, `session`, `root_session`, `agent`, `subagent_name`, `client`, `host`, `user`, `phi_version`. Absent fields are omitted. |

They cover every API phi uses through the gateway (`anthropic-messages`, `openai-responses`,
`openai-completions`) and every request that goes through the model runtime: session turns, compaction and summaries,
`/btw` and side questions, the workspace-state classifier and the cache warmer.

Spend by repo and by thread for the last 7 days:

```sql
SELECT metadata->'spend_logs_metadata'->>'repo'      AS repo,
       metadata->'spend_logs_metadata'->>'p3_thread' AS p3_thread,
       metadata->'spend_logs_metadata'->>'root_session' AS root_session,
       round(sum(spend)::numeric, 2) AS usd,
       count(*) AS requests
FROM "LiteLLM_SpendLogs"
WHERE "startTime" > now() - interval '7 days'
  AND metadata->'spend_logs_metadata'->>'phi_attribution' IS NOT NULL
GROUP BY 1, 2, 3
ORDER BY usd DESC;
```

## Telemetry (built-in `telemetry` extension)

`packages/coding-agent/src/extensions/telemetry/` is the port of `phi-otel`. It is on by default,
inert without `OTEL_EXPORTER_OTLP_ENDPOINT`, and off with `PHI_OTEL=0`.

| Env var | Default | Effect |
|---|---|---|
| `PHI_OTEL` | on | `0` disables telemetry entirely. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | Collector base URL; signals POST to `/v1/{traces,metrics,logs}`. |
| `OTEL_EXPORTER_OTLP_HEADERS` | — | `k=v,k2=v2` request headers (CF Access). |
| `OTEL_SERVICE_NAME` | `phi` | `service.name`. |
| `PHI_OTEL_LOG_PROMPTS` | off | `1` exports prompt text. |
| `PHI_OTEL_LOG_TOOL_CONTENT` | off | `1` exports tool result text. |
| `PHI_OTEL_LOG_TOOL_DETAILS` | off | `1` exports tool arguments. |
| `PHI_OTEL_METRIC_INTERVAL_MS` | `15000` | Metric export interval (minimum 1000). |

Content is opt-in only (the 2026-11-02 AI-content retention policy). It encodes OTLP/HTTP JSON
itself instead of bundling the OpenTelemetry SDK (`phi-otel` shipped 317 KB of ten
`@opentelemetry/*` packages), so phi gains no dependency. Metric names, span names, the
instrumentation scope (`phi-otel`) and the delta temporality are unchanged, so existing
dashboards keep working.

Resource attributes (Prometheus labels through the collector's
`resource_to_telemetry_conversion`; fixed per process, and `service_instance_id` is already
unique per process, so they add no series): `enduser.id`, `user.name` (canonical email),
`user.email` (the same email under Claude Code's attribute name, so `user_email` joins phi with
Claude Code telemetry and the Anthropic Analytics API; omitted when the user is not an email),
`phi.surface` and `phi.client` (`p3`, `rpc`, `forca`, `tui`, `print`), `phi.repo`, `phi.branch`,
`phi.project.id`, `phi.p3.thread_id`, `phi.agent`, `phi.subagent.name`, `phi.version`,
`host.name`, `phi.telemetry.source="builtin"`, plus `forca.*` and `feads.*` from the env.
Datapoints also carry `phi.session.id` and `phi.root_session.id`, since `/new` and `/resume`
change the session inside one process.

Token and cost metrics are labelled with the model that answered (for a virtual selection such as
`exowatt/auto`, the physical model, plus `phi.selected_model`). `phi.ai.cost_usd` is phi's own
catalogue cost (long-context tiers, one-hour cache writes, service tiers);
the gateway's `/model/info` base rates are only the fallback for a model the catalogue prices at
0 (`phi.cost.source` says which).

Skill usage. A skill counts as invoked when the model successfully `read`s its `SKILL.md` (`phi.skill.trigger="model"`)
or a user message carrying an expanded `/skill:<name>` is delivered (`"user"`), once per agent run per skill file. Names are the loaded skills' canonical (frontmatter) names.
`phi.skill.invocations` counts them; at the end of the run, `phi.skill.cost_usd` adds the run's
catalogue cost from the moment each skill loaded, and `phi.skill.tool_errors` the tool errors that
followed. Labels: `phi.skill.name`, `phi.skill.trigger`, and for a hub bundle `phi.skill.bundle`
(`owner/slug`) and `phi.skill.version`. No path, argument or content is exported. Cost per invocation
over the last 7 days:

```promql
sum by (phi_skill_name) (increase(phi_skill_cost_usd_total[7d]))
  / sum by (phi_skill_name) (increase(phi_skill_invocations_total[7d]))
```

Cost by repo and by P3 thread over the last 7 days:

```promql
sum by (phi_repo, phi_p3_thread_id) (increase(phi_ai_cost_usd_total{phi_telemetry_source="builtin"}[7d]))
```

### Retiring the out-of-tree phi-otel

phi never loads `phi-otel` next to the built-in: any extension path inside an
`extensions/phi-otel` directory, or inside a hub bundle with the slug `phi-otel`
(`hub/bundles/<owner>/phi-otel/v<N>/`), is skipped (`isLegacyPhiOtelExtensionPath` in
`core/resource-loader.ts`). On a machine that still has a copy, the built-in is the only emitter
from the first session on the new release. Older phi releases still load the old copy, so remove
it only after the machine runs this release:

1. `phi --version` shows the release with the built-in telemetry.
2. Remove the local copy: `rm -rf ~/.pi/agent/extensions/phi-otel`.
3. Remove a hub import: `/hub remove exowatt/phi-otel` (and `tchild/phi-otel`).
4. Mark the hub bundles superseded with a pointer to this page instead of unpublishing them, so
   anyone on an older release keeps a working copy.

## P3 and other hosts

A host that knows the project and thread exports `P3_PROJECT_ID` and `P3_THREAD_ID` (and
`PHI_CLIENT`) into the phi process environment. Both are optional; without them the context has
no project or thread and everything else is still labelled.
