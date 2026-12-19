# We own phi — change it, then ship it

This page exists because agents (and people) keep treating this repo as
somebody else's code. It is not.

## We own this

`Exowatt-Labs/phi` **is Exowatt's.** It is our fork of
[earendil-works/pi](https://github.com/earendil-works/pi), it is the source of
the binary the whole team installs, and we change it when it needs changing.

### License

The phi project is licensed under Apache-2.0. The upstream Pi copyright and permission
notice remains in `LICENSE-MIT` and continues to apply to the portions taken from upstream;
`NOTICE` records the derivation.

The practical consequences, in order of how often they get forgotten:

1. **A problem in phi's own behavior is a phi change.** If the transcript is too
   noisy, the fix goes in `packages/coding-agent/src/`. Not into a userland
   extension in `~/.pi/agent/extensions/`, not into a hub bundle, not into a
   per-machine `settings.json` that only one laptop has. Those are workarounds
   for code you cannot edit. We can edit this.
2. **No PR ceremony for our own work.** Validate locally — `npx tsgo --noEmit`,
   the relevant `vitest` suite, `biome check` — then commit and push to `main`.
   A review round that only produces wording nits is a waste of a CI cycle.
   Open a PR when you genuinely want a second pair of eyes, not as ritual.
3. **Do not ask permission to fix our own product.** Ask when the *decision* is
   real: a default that changes everyone's screen, a new dependency, growing the
   delta by a subsystem. Not to type the patch.
4. **Keep the delta small, additive, and enumerable** — that rule from
   [Exowatt delta](exowatt-delta.md) still holds, and it is about merge pain on
   upstream sync, not about hesitancy. Prefer a new file plus one registration
   line over rewriting an upstream file. Then *record it in the delta table*.

## A change nobody can install is not shipped

The team does not run this repo. They run the binary from the Forca feed:

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

That installer replaces `~/.local/share/phi` and symlinks `~/.local/bin/{phi,pi}`.
**It never touches `~/.pi/agent/`** — no extensions, no settings, no `mcp.json`.
So:

- Landing a commit on `main` ships nothing.
- A hub bundle reaches only people who run `/hub install` — that is opt-in
  config sharing, not distribution.
- Built-in runtime behavior such as the stall guard and subagent watchdog is
  in the binary. A settings fragment or hub bundle cannot ship those changes.
- **Merging to `main` and cutting a build are one task, not two.** Every
  non-docs push to `main` runs the Roadrunner release pipeline
  (`.woodpecker/release.yaml`), which builds and archives a candidate to the
  feed so it can be tested at its immutable release URL (`gh rr watch <sha>`;
  the upload step prints the URL). Candidate publication does not change the
  flat current/LKG files consumed by the team installer. See
  [Install phi](../install.md).
- **LKG changes are explicit.** After testing the candidate, a maintainer
  pushes the annotated tag `lkg/phi/v<VERSION>` on that commit. The Roadrunner
  promote pipeline (`.woodpecker/promote.yaml`) requires the tag to match the
  package version and the commit, requires green Roadrunner CI on that commit
  (`ci/woodpecker/push/ci` success; `PROMOTE_IGNORE_CI=1` is the logged
  emergency override), requires an archived candidate of that
  commit (candidates are only built from `main`), then promotes the archived
  files into the flat `/downloads` names without a rebuild. This is the only
  path that changes what the curl command installs. No GitHub Actions are
  involved in either step. The same pipeline's `homebrew` step then copies that
  build to the GitHub release on the tag and updates the
  `exowatt-labs/exowatt/phi` Homebrew formula, so off-network installs get it too.
- **Recovery uses the archive, not a rebuild — by installing it, not by
  re-promoting it.** Every candidate stays installable forever at its own
  `PHI_INSTALL_BASE_URL`, which is the supported way to put a specific build on a
  machine. What rollback is *not* is an alias flip: the feed binds each LKG tag to
  exactly one release id and answers
  `409 {"detail":"Tag is already used by another release"}` on reuse, with no
  rebind flag in `scripts/upload-to-forca-feed.mjs`, and re-pointing the git tag
  changes nothing. Promoting anything at an already-promoted version therefore
  needs the next `-exo.N`. See [Install phi](../install.md) for the archive
  install command.

The test of "did I ship it?" is whether a coworker who runs the curl command
gets your change. Nothing else counts.

## The rule of thumb

> Can it be fixed in this repo? Then fix it here, push to `main`, and cut a
> build. Reach for an extension, a hub bundle, or a local setting only when the
> thing genuinely belongs to one machine or one person's taste.
