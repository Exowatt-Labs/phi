# Check Your Config

`phi config check` answers one question before you start phi: would phi complain about this configuration? It works like `nginx -t`. It runs the same loaders and validators phi runs at startup, prints what they would report, and ends with a verdict.

```text
$ phi config check
checked 74 skills, 8 prompts, 11 extension paths, 1 settings file, models.json, mcp.json, 21 hub bundles
phi config: test is successful
```

Why it exists: phi reports a broken skill only in the `[Skill conflicts]` block at startup, and skips the skill. A broken hub bundle can therefore reach every machine before anyone reads that block. The checker turns the same diagnostics into findings with a file, a line and an exit code that scripts and the hub can act on.

The check only reads files. It installs no packages, clones nothing, starts no MCP server, runs no extension code and makes no network request. It does not even take the settings lock.

## What it checks

| Config | Errors | Warnings |
|---|---|---|
| Skills: `~/.pi/agent/skills`, `.pi/skills`, `~/.agents/skills` and project `.agents/skills`, `skills` settings entries, packages and hub bundles | Invalid YAML frontmatter, missing description, description over 1024 characters, invalid name, unreadable file | Two valid skills with the same name (the second is skipped) |
| Prompt templates | Invalid YAML frontmatter, unreadable file | Two templates with the same name |
| Themes | Invalid JSON, a theme that fails the theme schema (for example missing color tokens) | Two themes with the same name |
| `settings.json` (global and project) | Invalid JSON (phi then runs on defaults); a `skills`, `prompts`, `themes` or `extensions` entry, or a local `packages` entry, that does not exist | A value that does not match the [settings](settings.md) schema; an npm or git package that is not installed yet, so its resources could not be checked |
| `models.json`, plus `models/models.json` of every enabled hub model bundle | Invalid JSON or a schema error, exactly as phi reports it | |
| `keybindings.json` | Invalid JSON: phi silently ignores the whole file | A value that is not a key or list of keys: phi silently ignores that binding |
| `mcp.json` and the project `.pi/mcp.json` overlay | A file phi cannot use at all, so no MCP server starts | A malformed server entry, an unknown `toolMode`, an invalid project overlay, a file readable by other users (`chmod 600` advice) |
| `hub/state.json` | Invalid JSON; a bundle row whose `path` does not exist | |
| Extensions | An enabled extension path that does not exist | |

Discovery matches startup: user and project resources, settings entries, and every package listed in `packages`, which is how hub bundles are linked. Project config (`.pi/` in the current directory) is checked even when the project is not trusted, because reading a file executes nothing. Use `--no-project` to leave it out.

What it cannot find: anything that needs code to run. Extension code is never imported, so an extension that throws on load, or a tool name conflict between extensions, still shows up only at startup. Provider credentials are not checked.

## Usage

```text
phi config check [paths...] [--json] [--strict] [-q|--quiet] [--no-project]
```

| Option | Effect |
|---|---|
| `--json` | Print the result as JSON instead of text. |
| `--strict` | Fail on warnings too. |
| `-q`, `--quiet` | Print only the findings and the verdict. |
| `--no-project` | Skip project config in the current directory. |

Without paths, phi checks everything it would load in the current directory. With paths, it checks only those, relative to the current directory:

- a `SKILL.md` anywhere, for example one you are writing in a repository;
- any file inside a skill directory, such as `scripts/build.sh`: its `SKILL.md` is checked;
- a skills, prompts or themes directory: every resource in it;
- a hub bundle version directory (`~/.pi/agent/hub/bundles/<owner>/<slug>/v<N>`) or any package root: every skill, prompt template, theme, extension path, `models/models.json` and `settings/` fragment in it;
- `settings.json`, `models.json`, `keybindings.json`, `mcp.json` or `hub/state.json`;
- `~/.pi/agent` or `.pi` itself: every config file and resource directory directly in it.

A path checked on its own is never reported as colliding with the rest of your config. A path that does not exist is an error. A path that is not phi config is ignored.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | The test is successful. Warnings are allowed unless `--strict` is set. |
| `1` | The test failed. |
| `2` | Usage error, such as an unknown option. |

## Read the output

Each finding is one line: a mark (`✗` error, `!` warning), the file with `:line:column` when known, and the message phi itself would print. Then a summary of what was checked, then the verdict:

```text
$ phi config check
  ✗ ~/.pi/agent/hub/bundles/acme/tools/v3/skills/inline-display/SKILL.md:3:14  Nested mappings are not allowed in compact mappings at line 2, column 14
  ✗ ~/.pi/agent/skills/long-skill/SKILL.md:3:14  description exceeds 1024 characters (1036)
  ! ~/.pi/agent/settings.json:4:3  quietStartup: must be boolean or "header"
checked 74 skills, 8 prompts, 11 extension paths, 1 settings file, models.json, mcp.json, 21 hub bundles
phi config: test failed (2 errors, 1 warning)
```

Line and column are positions in the file. For a YAML error the message keeps phi's own wording, which counts lines from the start of the frontmatter, so it says `line 2` where the file position says line 3.

The two errors above have the shape of the real bugs that motivated the checker: two hub skills that phi skipped on every machine that installed them.

The first description contained an unquoted `: ` (`... ("local web"): one script builds ...`). In YAML that starts a nested mapping, so the frontmatter does not parse. Quote the value, or use a folded block:

```yaml
---
name: inline-display
description: >-
  Show a one-off graphical terminal UI inline. For turning such a TUI into a web
  page ("local web"): one script builds a self-contained HTML file.
---
```

The second description was 1036 characters long; the [Agent Skills](skills.md) limit is 1024.

With `--json`, the same result is printed as one object:

```json
{
  "findings": [
    {
      "severity": "error",
      "kind": "skill",
      "path": "/Users/me/.pi/agent/skills/long-skill/SKILL.md",
      "message": "description exceeds 1024 characters (1036)",
      "line": 3,
      "column": 14
    }
  ],
  "checked": [{ "kind": "skill", "path": "/Users/me/.pi/agent/skills/long-skill/SKILL.md" }],
  "errorCount": 1,
  "warningCount": 0
}
```

## Automatic checks

phi also runs the check for you at the points where broken config gets in:

- **After a tool touches config.** When a `write` or `edit` tool call, or a `bash` command, touches a phi config file, phi runs the same check on that file and appends the result to the tool result: `✓ phi config check: skill ok`, or the findings. The model sees the problem in the same turn and can fix it. Set `PHI_CONFIG_GUARD=0` to turn this off.
- **Before publishing to the hub.** `hub_publish` and `/hub push` refuse to publish a bundle whose skills, prompt templates, themes or `models.json` have errors. Set `PHI_SKIP_CONFIG_CHECK=1` to publish anyway. When the bundle is clean enough to publish, its warnings are shown after the upload, together with a skill authoring lint that only runs here (never in `phi config check` or the write/edit guard, where it would be noise): a `SKILL.md` body over 500 lines, no error-recovery section (a Troubleshooting / Errors / Gotchas heading listing failures and their fixes), and relative links to files that do not exist. These never block a publish; fix them in the next version.
- **After installing from the hub.** `/hub import`, `/hub install` and `/hub update` report the findings for the version they installed.

All of these use the same code as the command, `src/core/config-check.ts`: `checkConfig()` for a full scan, `checkConfigPaths()` for specific paths, `classifyConfigPath()` to tell whether a path is phi config, and `formatConfigCheck()` for the text report.
