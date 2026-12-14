# External-tool access to the gateway token

External tools that need to call the Exowatt LiteLLM gateway can obtain the
currently configured gateway key on demand:

```sh
phi auth token
```

This is the sanctioned credential contract for scripts, wrappers, and other
integrations. An Exowatt app that embeds phi as its in-app agent should
follow [Embedding phi in an app](embedding-phi-in-an-app.md), which builds on
this command. It is deliberately separate from the human setup and backup
workflow for [`~/.pi/agent/auth.json`](install.md#configuring-the-exowatt-gateway).

## Command contract

`phi auth token` writes the gateway API key to standard output. Use `--json`
when a consumer needs a stable machine-readable response:

```sh
phi auth token --json
```

The JSON object has this schema:

| Field | Type | Meaning |
|---|---|---|
| `schemaVersion` | number | Version of this response schema. |
| `token` | string | The Exowatt LiteLLM gateway API key. |
| `provider` | string | Always `exowatt`. |
| `baseUrl` | string | Always `https://llm.dev.exowatt.com`. |
| `expiresAt` | null | Always `null` in schema version 1; this command does not inspect or refresh expiry metadata. |

The guarantee is exact: this command returns **only the Exowatt LiteLLM gateway
API key**. It never returns an upstream OAuth access token or refresh token, and
it never exposes those upstream credentials through this interface. It reads only
the top-level `exowatt` provider entry from phi's global `auth.json` credential
store contract. Provider/model configuration-only credentials are not eligible:
project configuration can be untrusted, so this command never loads it as a
credential source. A command-backed API-key reference whose value starts with
`!` is also not executed and returns exit code `2`.

The command does not inject the resolved token into child environments. If the
credential is an environment reference such as `$GATEWAY_KEY`, and that variable
already exists in phi's process environment, ordinary process-environment
inheritance means child processes receive `GATEWAY_KEY` naturally. The command
neither adds nor removes that variable; a literal key in `auth.json` is printed
only when requested.

For safety, output to a TTY is refused by default. `--force` is an explicit
acknowledgement that the caller wants to allow token output to a TTY:

```sh
phi auth token --force
phi auth token --json --force
```

The stable exit statuses are:

| Exit | Meaning |
|---:|---|
| `0` | Success. |
| `1` | Invalid usage, including an unsupported option or argument. |
| `2` | Not logged in or no gateway credential is configured. |
| `3` | The credential store is malformed or unreadable. |
| `4` | Output was refused because standard output is a TTY and `--force` was not supplied. |

## Safe subprocess use

Capture the output directly into a protected pipe, pass it only to the request
that needs it, and avoid shell tracing. Do not put the token in a subprocess's
arguments. For example, curl can read the header from standard input:

```bash
set +x
set -o pipefail
{ printf 'Authorization: Bearer '; phi auth token; } |
  curl --fail --silent --show-error \
    --header @- \
    https://llm.dev.exowatt.com/v1/models
```

Do not log the command's output, include it in diagnostics, write it to a
transcript, or persist it in a file. Prefer `--json` only when the consumer
needs the other response fields; if it uses the JSON form, parse it without
printing the `token` field.

The command does not arrange a new token variable for bash tools, subagents,
MCP stdio children, or other child processes. Consumers should invoke
`phi auth token` on demand and scope the captured output to the single request
that needs it; any variables already present in phi's environment remain subject
to normal child-process inheritance.

## Credential-store boundary

Direct reads of `~/.pi/agent/auth.json` are unsupported. Its location and shape
may change, so external tools must use `phi auth token` rather than parsing the
file. Humans may still use `auth.json` for local setup and backup as described
in [Install phi](install.md#configuring-the-exowatt-gateway); the hub likewise
never exports it — see [Sharing config with the phi hub](fork/hub-sharing.md#what-hub-push-will-and-will-not-export).
