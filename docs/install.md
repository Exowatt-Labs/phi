# Install phi

phi ships as a single compiled binary from Exowatt's internal feed. One command installs it:

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

You must be on the Exowatt network — `forca.apps.exowatt.com` is internal-only DNS. No sudo is
involved at any point.

Supported platforms: **macOS arm64**, **macOS x64**, **Linux x64**. Anything else (Windows,
Linux arm64) exits with a clear message; ask in `#apps-help` and we will add it to the release
matrix.

## What it installs

| Path | What |
|---|---|
| `~/.local/share/phi/` | The binary and its runtime assets (themes, docs, examples, native helpers). |
| `~/.local/bin/phi` | Symlink to the binary — the name to use. |
| `~/.local/bin/pi` | Symlink to the *same* binary, so older docs, wrappers, and muscle memory keep working. |

Your configuration and sessions live in `~/.pi/` and are untouched by install and update, by
design — see [Branding](fork/branding.md) for why storage stays `pi`-shaped.

If `~/.local/bin` is not on your `PATH`, the installer prints the line to add to your shell
profile.

Check it worked:

```sh
phi --version
phi --help    # header says phi
```

## Updating

Re-run the one-liner. It is idempotent: it downloads the current build, swaps the whole tree
atomically, and refreshes the symlinks.

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

`phi update --self` does **not** work for these builds, and that is deliberate: compiled binaries
cannot self-update, and letting them try would fetch upstream pi and overwrite the fork. phi tells
you to re-run the installer instead.

Every push to `main` publishes a fresh build under the same filenames
(`.github/workflows/release-binaries.yml`), so "latest" is whatever main last built.

## Configuring the Exowatt gateway

**Easy path:** Forca → **Settings → Agents → phi**. Forca writes the gateway credentials and model
list for you, and its managed extensions and per-pane overlays are already wired to `~/.pi`.

**Manual path:** edit the files under `~/.pi/agent/`:

- `models.json` — provider/model definitions (point them at the internal LiteLLM gateway)
- `auth.json` — the gateway API key

Both are plain JSON read straight from the agent directory. `phi --help` lists the env-var
overrides, including `PHI_CODING_AGENT_DIR` (and the still-supported `PI_CODING_AGENT_DIR`) if you
want a non-default agent directory.

On the GPT-5.6 aliases (`sol` / `terra` / `luna`) you can also trade money for latency — Fast mode
is up to 2.5× faster at 2× the price, Flex is cheaper and slower. See
[Service tiers (Fast mode)](fork/service-tiers.md).

## Uninstalling

```sh
rm -rf ~/.local/share/phi
rm -f ~/.local/bin/phi ~/.local/bin/pi
```

Add `rm -rf ~/.pi` only if you also want to discard your config, sessions, and installed
extensions.

## Note on npm

`npm install -g @earendil-works/pi-coding-agent` installs **upstream pi** — unbranded, no Exowatt
defaults, and not this fork. We never publish phi to public npm. The phi-branded builds come from
the internal feed above, and nothing else.
