# Upstream sync

Upstream `earendil-works/pi` moves fast (tens of commits per week). The fork tracks it by
regular merge, not rebase — rebasing a shared fork would rewrite history under everyone's feet.

## Remotes

Every clone should carry both remotes:

```bash
git remote add upstream https://github.com/earendil-works/pi.git   # once
git fetch upstream
```

From the [dev-tools workspace](https://github.com/Exowatt-Labs/dev-tools), `task upstream:fetch`
fetches and reports divergence for phi, forca, and feads in one pass.

## Sync procedure

1. `git fetch upstream`
2. Create a sync branch from main: `git checkout -b sync/upstream-YYYY-MM-DD main`
3. `git merge upstream/main` — resolve conflicts (the smaller our delta, the rarer these are;
   see [Exowatt delta](exowatt-delta.md) for what we own).
4. Build + smoke-test the coding agent locally. If upstream tests reference models missing from the committed
   `packages/ai/src/providers/data/`, run `npm run hydrate:model-data` and commit the refreshed data in the sync PR.
5. PR to `main` as usual. Title it `sync: upstream YYYY-MM-DD (<n> commits)`.

## Cadence

Weekly by default, or on demand when upstream lands something we want. Long gaps make merges
strictly harder — prefer small frequent syncs.
