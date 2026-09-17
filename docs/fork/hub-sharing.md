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
materialized into an isolated store under your agent dir and, when it ships
resources pi can load as a package, linked with exactly one entry:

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

| Operation | Loadable bundle | Hub-only bundle |
|---|---|---|
| `import` | Store dir written; one `packages` entry added | Store dir and state row written; no link |
| `disable` | Entry removed; files, state, and version stay | State disabled; files and version stay |
| `enable` | Entry added back | State enabled; no link |
| `remove` | Entry removed, store dir deleted, state row dropped | Store dir deleted, state row dropped |
| upgrade (`update`, re-`import`) | New version written, entry repointed, old version deleted | New version written, state repointed, old version deleted |

### Hub-only bundles are state-loaded and never linked

Only four bundle kinds are pi resources that a `packages` entry can resolve:
`skills/`, `extensions/`, `prompts/`, `themes/`. The other three — `models/`,
`instructions/`, `settings/` — are **hub-only kinds** with their own loaders,
which read `hub/state.json` directly.

So a bundle carrying **only** hub-only kinds is imported, enabled, and fully
functional with **no `packages` entry at all**. `/hub` reports it as
`no packages link needed`, and that is the correct state, not a failed import.
A mixed bundle (say `models/` plus `skills/`) is linked on the strength of its
one loadable kind.

The reason this matters: a `packages` entry points at the bundle *root*, and pi
resolves it by looking for those four directories beneath it. A root with none
of them is not a package — the resolver falls back to treating the directory
itself as an extension, and the extension loader then fails to import a
directory. Linking a models-only bundle therefore produced a
`Failed to load extension` error on **every** session start.

Earlier clients did link every bundle root. If yours has such an entry, a
**synchronous startup migration removes it before packages are discovered** —
that ordering is the whole point, since a repair that ran after resolution would
report the error rather than prevent it. It therefore runs ahead of `pi package`
and `pi config` too, which resolve packages of their own before the normal
migration phase. The bundle stays enabled and keeps loading from hub state; an
interactive session shows one startup notice naming what was unlinked, while
`-p` and RPC sessions heal silently rather than print into their output. The
migration is idempotent, only ever subtractive, and silently does nothing if
`hub/state.json` or `settings.json` is missing or malformed — a hub problem must
never stop phi from starting. A single row too damaged to state whether it is
enabled is left linked exactly as it is: unlinking is the destructive direction,
so an unreadable row never provokes it. `/hub sync` repairs drift in both directions,
including relinking a loadable bundle whose entry you deleted by hand.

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
| `/hub install <owner>/<slug>` | Install and follow new versions |
| `/hub import <owner>/<slug>[@v]` | Import, linking only what needs it; `@v` pins, no `@v` follows |
| `/hub update [ref]` | Move every bundle that follows the hub to its newest version |
| `/hub push` | Pick local resources, name the bundle, publish a version |
| `/hub enable\|disable\|remove <ref>` | The lifecycle above |
| `/hub apply-settings <ref>` | Review and merge a bundle's settings fragment |
| `/hub revert-settings` | Restore the newest backup |
| `/hub sync` | Repair link drift and report newer versions |

Resource changes take effect on the next `/reload` or restart, because pi
discovers packages at startup.

## Install vs import: tracking

Every installed bundle carries a **track**:

| How you got it | Track | What `/hub update` does |
|---|---|---|
| `/hub install owner/slug` | `latest` | Moves it to the newest version |
| `/hub import owner/slug` | `latest` | Moves it to the newest version |
| `/hub import owner/slug@latest` | `latest` | Moves it to the newest version |
| `/hub import owner/slug@3` | `pinned` | Nothing — the pin is the point |

`install` is the everyday verb and refuses an `@N` ref outright; pinning is a
deliberate act, so it lives on `import`. Re-importing switches the track: a
pinned bundle starts following again the moment you import it without `@v`.

`/hub` and `hub_status` show the track next to each bundle. Bundles imported
before tracking existed have no track recorded and are read as **pinned**, so an
upgrade of phi never silently moves a bundle you already had. Run
`/hub import <ref>` (no `@v`) once to opt those into following the hub.

An update reuses the import path exactly: new version dir, old version dir
deleted, and the `packages` entry brought in line with what the new version
ships — repointed for a loadable bundle, left absent for a hub-only one, and
added or dropped outright when a new version gains or loses its last loadable
kind. Nothing else moves.

## Automatic updates

Once every six hours, at session start, phi asks the hub in one round trip
whether any bundle tracking `latest` has a newer version. The check is
asynchronous and never delays startup, the timestamp lives in `hub/state.json`,
and every failure — hub down, off VPN, signed out — is silent.

What happens next is the `hubAutoUpdate` setting in your global `settings.json`:

| Value | Behaviour |
|---|---|
| `"org"` (default) | Org-owned bundles update themselves; personal ones only notify |
| `"all"` | Every bundle tracking latest updates itself |
| `"off"` | Nothing updates itself; the check only notifies |

```json
{ "hubAutoUpdate": "org" }
```

Either way you get one notification and a status line —
`hub: updated 2 bundle(s)` or `hub: 3 update(s) available — /hub update`.
An auto-updated bundle is already materialized and linked, but pi discovers
packages at startup, so its resources are live in your **next** session.

The trust model behind the default: an org bundle (owner profile with
`is_org`, e.g. `exowatt`) can only be published by that org's publishers, so
following it is the same bargain as a Claude Code marketplace refresh — you
trust the publisher list, not each individual release. Personal bundles have no
such gate, so they are never upgraded behind your back. Ownership comes from the
hub's update-check response, or from bundle metadata when the response does not
say; **unknown ownership counts as personal**, so a hub that reports nothing
never triggers an automatic update.

Bundles that disappeared from the hub (deleted or renamed) are reported as
missing and left exactly where they are — updates never uninstall anything.

## Agent tools

The same operations are available to the model as `hub_status`, `hub_search`,
`hub_install`, `hub_import`, `hub_update`, `hub_toggle`, and `hub_publish`, so
"grab Felipe's routing setup" works conversationally. `hub_install` is the
default install path (it tracks latest); `hub_import` is for pinning.
`hub_publish` takes an explicit list of item ids — it never guesses what to
upload. A model bundle is published by passing `models/models.json` in that
list, and `hub_search kind=models` finds them.

## Instructions bundles

A bundle may ship `instructions/*.md` (typically someone's global `AGENTS.md`).
While the bundle is enabled, that content is appended to the system prompt for
each turn under a **Shared instructions (phi hub)** heading.

This is deliberately a per-turn append and not a stored message: nothing is
written into your session, so the turn after you disable the bundle simply no
longer contains it. There is nothing to clean up.

An instructions-only bundle is a hub-only bundle: it gets **no `packages` entry**
and loads from `hub/state.json` alone (see
[Hub-only bundles](#hub-only-bundles-are-state-loaded-and-never-linked)).

## Settings fragments are never auto-applied

A bundle may also ship `settings/settings.json` and `settings/keybindings.json`
fragments. Importing such a bundle changes **nothing** about your settings.

`/hub apply-settings <ref>` shows a key-by-key diff, writes a timestamped
backup to `hub/backups/`, and only then deep-merges. `/hub revert-settings`
restores the newest backup. Plain pi ignores `instructions/` and `settings/`
entirely, so an imported bundle is inert on that front until you say otherwise.

A settings-only bundle is likewise a hub-only bundle with no `packages` entry
(see [Hub-only bundles](#hub-only-bundles-are-state-loaded-and-never-linked)).

## What `/hub push` will and will not export

Exportable:

- Anything in your global `extensions/`, `skills/`, `prompts/`, `themes/`
- Your global `AGENTS.md` (published as `instructions/AGENTS.md`)
- Your global `models.json` (published as `models/models.json`), but only once
  every credential field is proven to be indirection rather than a literal — see
  [Model bundles](#model-bundles) below
- A whitelisted slice of `settings.json`: `theme`, `defaultThinkingLevel`,
  `compaction`, `retry`, `enabledModels`, `steeringMode`, `followUpMode`
- Your `keybindings.json`

Never exportable:

- [`auth.json`](../auth-token.md), `hub.json`, `credentials*`, `.env*`, `mcp.json`, and any bare or
  misplaced `models.json` (only the canonical `models/models.json` is a bundle)
- `packages`, resource path arrays, `npmCommand`, provider configuration —
  machine-local plumbing that would break on someone else's laptop
- Any file whose content matches a credential pattern (`sk-ant-`, `sk-proj-`,
  `AKIA…`, private-key blocks, `xox[bap]-`, `ghp_`, `phk_`, `glsa_`), or a
  literal bearer token in a JSON `Authorization` value

To share MCP wiring, ship an `mcp.json.example` with the header written as an
env reference (`Bearer $TOKEN`, `${TOKEN}`, `<token>`, `{{ env.TOKEN }}`) —
those publish; only a literal token is refused.

The guard runs client-side before upload and again server-side on publish.

## Model bundles

The one credential-adjacent file that *is* shareable is your `models.json`,
published as the `models` bundle kind at `models/models.json`. This is how a
team distributes a shared model catalog — gateway base URLs, model definitions,
cost tables, `compat` flags — without anyone re-typing it, and without shipping
a single secret.

**What makes it safe.** A shared `models.json` describes *which* models exist and
*how* to talk to them; it must never carry the key that authorizes the call. So
on top of the generic credential scan, a schema-aware guard parses the file and
refuses any credential-bearing field that is a **literal** rather than
indirection:

- `providers.<id>.apiKey` must be an `$ENV` / `${ENV}` reference or a `!command`,
  never a baked-in string.
- Any auth-bearing header (`Authorization`, `x-api-key`, `api-key`, or any
  header whose name contains `token`/`secret`/`auth`/`key`/`password`) on a
  provider, a model, or a `modelOverrides` entry must likewise be indirection.

A violation is refused before upload with the exact JSON field path, e.g.
`providers.gateway.apiKey is a literal apiKey; use an $ENV reference or !command`.
Non-credential fields — `baseUrl`, `api`, `models`, cost tables, `compat`,
non-secret headers like `Accept` — publish untouched.

**How the recipient gets credentials.** They never come from the bundle. When an
imported model bundle is enabled, phi layers its `models/models.json` *beneath*
your own `~/.pi/agent/models.json`, and the actual key is resolved the usual way
at request time — from [`auth.json`](../auth-token.md) (`/login`), an environment variable named by
the bundle's `$ENV` reference, or your own local `models.json`. The bundle
supplies the shape; you supply the secret.

**Merge and precedence.** Enabled model bundles are merged in a deterministic
order (by `owner/slug`), and your own `~/.pi/agent/models.json` is always the
last — highest-precedence — layer. A provider present in several layers is
merged field by field with the higher layer winning; `models` arrays merge by
`id` and `modelOverrides` merge by key. So a bundle can define ten gateway
models while your local file overrides just one field on one of them.

**When it takes effect.** Like every other bundle kind, models load at startup
and on `/reload`, because the model runtime re-reads hub state and the layered
`models.json` files each time it refreshes. Enabling, disabling, or removing a
models bundle changes what is available in your **next** session (or after
`/reload`).

**No `packages` entry.** A models-only bundle is a hub-only bundle: the model
runtime reads it from `hub/state.json`, so it is never linked into `packages`
(see [Hub-only bundles](#hub-only-bundles-are-state-loaded-and-never-linked)).

## Publishing on behalf of an org

`/hub push` asks who to publish under: blank for you, or an org handle such as
`exowatt`. `hub_publish` takes the same thing as an optional `owner`. The hub
allows it only if you are a publisher of that org, and it records you as the
author of the version either way. Publishing under an org is what makes a bundle
eligible for other people's automatic updates, so the publisher list is the
gate — treat adding a publisher as the security decision it is.

## Configuration

- Default hub: `https://phi.apps.exowatt.com`
- `PHI_HUB_URL` overrides it (useful against a local hub during development)
- `hubAutoUpdate` in global `settings.json`: `"org"` (default), `"all"`, `"off"`
- The agent dir honours `PHI_CODING_AGENT_DIR` / `PI_CODING_AGENT_DIR`, so the
  whole hub store follows a relocated config dir

If the hub is unreachable, hub commands report it and suggest checking your VPN.
Nothing at phi startup touches the network except the throttled update check,
which is fired without being awaited and swallows every failure, so an
unreachable hub can never slow down or break a session. The stale-link migration
is the one startup step that runs synchronously — it has to, to beat package
discovery — but it is purely local: two small file reads and, only when there is
something stale to drop, a single settings write that reconciles every stale
entry at once under one lock.

`hubAutoUpdate: "off"` still checks and still tells you what is available; it just
never upgrades anything for you. With no bundle tracking `latest` — the state of a
fresh install — the check does not touch the network at all.
