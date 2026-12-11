# Changelog Sync — operations

`changelog-sync.yml` keeps the `data/changelog` branch current with every
published release across harness-sdk, evals, box, and shell. The site reads
release files from that branch at build time (via `npm run changelog:fetch`,
chained into the site's `prebuild`/`predev`), so there is no PR to merge and
nothing is committed to main.

Triggers:

- `release: published` — the harness-sdk release workflows dispatch sync
  directly after creating a GitHub release (a `GITHUB_TOKEN`-created release
  does not emit a `release` event).
- `schedule: '17 */2 * * *'` — a 2-hourly backstop. Evals, box, and shell
  release from separate repositories and cannot dispatch this workflow with
  their `GITHUB_TOKEN`, so the cron is the only same-day path for them.
- `workflow_dispatch` — manual dispatch (optional `tag` input re-renders a
  single tag's file even if it already exists).

## The `data/changelog` branch

Each run generates every release still missing from the branch and pushes new
files to `changelog/<product>/<release>.md`. `generate-data` builds them with a
read-only token; `push-data`, which installs nothing, pushes directly with
`GITHUB_TOKEN`. A release reaches the branch within one sync run.

- The "data/** — bot commits only" ruleset allows only `github-actions[bot]`
  commits on `data/**`; repository admins can bypass it.
- The branch is seeded with main's release files. The job only adds releases
  the branch is missing, so if the branch is deleted, re-create it from a prior
  checkout before the next run or the job regenerates every release (thousands
  of API calls).
- If someone else pushes to the branch while `push-data` runs, its push fails
  as non-fast-forward. The next run checks out the new tip and pushes whatever
  is still missing.
- To read it, fetch one branch: `git fetch --depth=1
  https://github.com/strands-agents/harness-sdk data/changelog`. No token or API
  calls required.

## Release process

1. Run the release workflow. It dispatches `Changelog: Sync` on release publish.
2. Run `Docs: Deploy to GitHub Pages`. Its changelog-check step clones
   `data/changelog` and fails if any published release has no file on it; if
   that fails, dispatch `Changelog: Sync` and retry the deploy.

## `highlights:` edits

The old PR flow let a maintainer add a curated `highlights:` block before a
file landed on main. Highlights now live on the `data/changelog` branch itself,
edited by hand on the branch:

```
git clone --branch data/changelog https://github.com/strands-agents/harness-sdk /tmp/cl
# edit /tmp/cl/changelog/<product>/<release>.md, add `highlights: |` block
git -C /tmp/cl commit -am "changelog: add highlights for <tag>" && git -C /tmp/cl push
```

The ruleset on `data/**` allows only `github-actions[bot]` commits; repo admins
bypass it when needed. Later sync runs preserve edits made directly on the
branch.

## Recovery

- **Missed release**: dispatch `Changelog: Sync`, or wait for the cron
  backstop (every 2 hours at :17).
- **Re-render a synced release**: dispatch `Changelog: Sync` with its tag.
  Curated `highlights:` are preserved.
- **Deploy failing on the changelog check**: dispatch `Changelog: Sync` (to
  catch the missing release) and retry the deploy.
- **Bad commit on `data/changelog`**: the sync job runs `changelog:validate`
  before every push, so a malformed generator output never lands. If something
  slips through anyway (admin bypass edit, schema change) and `docs-ci.yml`
  starts failing on every open PR, an admin reverts the branch tip:

  ```
  git clone --branch data/changelog https://github.com/strands-agents/harness-sdk /tmp/cl
  git -C /tmp/cl revert --no-edit HEAD
  git -C /tmp/cl push origin data/changelog
  ```

  The "data/** — bot commits only" ruleset allows admin bypass. The next sync
  run will regenerate anything that revert removed.
