# Sharing config with the phi hub

Every phi binary ships a built-in `hub` extension. It is the client side of the
[phi hub](https://github.com/Exowatt-Labs/phi-hub) — an org-internal registry
where you publish **bundles** of agent configuration (skills, extensions,
prompt templates, themes, global instructions, settings fragments) and install
other people's.

There is no install step and no setup: `/hub` works from minute 0.

## The isolation model

The one thing to understand about the hub is what an import *does not* do.

An imported bundle is **never merged into your own configuration**. It is
materialized into an isolated store under your agent dir and linked with
exactly one entry:

```
~/.pi/agent/
├── hub.json                                   # url + token + your handle (chmod 600)
├── hub/
│   ├── state.json                             # what is imported, at which version, enabled or not
│   ├── backups/<ts>-settings.json             # pre-apply settings snapshots
│   └── bundles/<owner>/<slug>/v<N>/           # the bundle's files, isolated
└── settings.json                              # gains ONE absolute path in "packages"
```

That single `packages` entry is pi's own local-package mechanism, so the
bundle's skills, extensions, prompts, and themes load namespaced from the store
and are visible to `pi config` like any other package.

The consequences are what make this safe:

| Operation | What changes |
|---|---|
| `import` | Store dir written, one `packages` entry added |
| `disable` | That one entry removed. Files, state, and version stay |
| `enable` | That one entry added back |
| `remove` | Entry removed, store dir deleted, state row dropped |
| upgrade (re-`import`) | New version dir written, entry repointed, old version dir deleted |

Your own `~/.pi/agent/skills/`, `extensions/`, `prompts/`, `themes/` and every
settings key other than `packages` are never written to by import, enable, or
disable. Uninstalling a bundle leaves no residue.

## Commands

| Command | What it does |
|---|---|
| `/hub` | Status plus an interactive list of installed bundles (enable / disable / remove / apply settings) |
| `/hub login` | Device flow: opens the hub in your browser, shows a code, waits for approval |
| `/hub login phk_…` | Use a token minted in the hub UI instead |
| `/hub whoami` | Show the signed-in profile |
| `/hub search <query>` | Search the registry |
| `/hub import <owner>/<slug>[@v]` | Import and link, pinned or latest |
| `/hub push` | Pick local resources, name the bundle, publish a version |
| `/hub enable\|disable\|remove <ref>` | The lifecycle above |
| `/hub apply-settings <ref>` | Review and merge a bundle's settings fragment |
| `/hub revert-settings` | Restore the newest backup |
| `/hub sync` | Repair link drift and report newer versions |

Resource changes take effect on the next `/reload` or restart, because pi
discovers packages at startup.

## Agent tools

The same operations are available to the model as `hub_status`, `hub_search`,
`hub_import`, `hub_toggle`, and `hub_publish`, so "grab Felipe's routing setup"
works conversationally. `hub_publish` takes an explicit list of item ids — it
never guesses what to upload.

## Instructions bundles

A bundle may ship `instructions/*.md` (typically someone's global `AGENTS.md`).
While the bundle is enabled, that content is appended to the system prompt for
each turn under a **Shared instructions (phi hub)** heading.

This is deliberately a per-turn append and not a stored message: nothing is
written into your session, so the turn after you disable the bundle simply no
longer contains it. There is nothing to clean up.

## Settings fragments are never auto-applied

A bundle may also ship `settings/settings.json` and `settings/keybindings.json`
fragments. Importing such a bundle changes **nothing** about your settings.

`/hub apply-settings <ref>` shows a key-by-key diff, writes a timestamped
backup to `hub/backups/`, and only then deep-merges. `/hub revert-settings`
restores the newest backup. Plain pi ignores `instructions/` and `settings/`
entirely, so an imported bundle is inert on that front until you say otherwise.

## What `/hub push` will and will not export

Exportable:

- Anything in your global `extensions/`, `skills/`, `prompts/`, `themes/`
- Your global `AGENTS.md` (published as `instructions/AGENTS.md`)
- A whitelisted slice of `settings.json`: `theme`, `defaultThinkingLevel`,
  `compaction`, `retry`, `enabledModels`, `steeringMode`, `followUpMode`
- Your `keybindings.json`

Never exportable:

- `models.json`, `auth.json`, `hub.json`, `credentials*`, `.env*`
- `packages`, resource path arrays, `npmCommand`, provider configuration —
  machine-local plumbing that would break on someone else's laptop
- Any file whose content matches a credential pattern (`sk-ant-`, `sk-proj-`,
  `AKIA…`, private-key blocks, `xox[bap]-`, `ghp_`, `phk_`)

The guard runs client-side before upload and again server-side on publish.

## Configuration

- Default hub: `https://phi.apps.exowatt.com`
- `PHI_HUB_URL` overrides it (useful against a local hub during development)
- The agent dir honours `PHI_CODING_AGENT_DIR` / `PI_CODING_AGENT_DIR`, so the
  whole hub store follows a relocated config dir

If the hub is unreachable, hub commands report it and suggest checking your
VPN. Nothing about the hub runs at phi startup, so an unreachable hub can never
slow down or break a session.
