# Changelog Sync — operations

The changelog pages on strandsagents.com are built from one file per release. Those files are generated, not hand-written, so they don't live on `main`:

| What | Where | Who writes it |
|---|---|---|
| Generated release files | `changelog/<product>/<release>.md` on the `data/changelog` branch | `changelog-sync.yml`, pushing directly with `GITHUB_TOKEN` |
| Curated highlights and notes | `site/src/content/changelog-curated/<product>/<release>.md` on `main` | People, in normal reviewed PRs |

Before every build and dev server, `npm run changelog:fetch` (`site/scripts/changelog/fetch.ts`) shallow-fetches the `data/changelog` branch, lays the curated files over it, and writes the result to `site/.build/changelog`, which the `changelog` content collection reads. The fetch is a plain `git fetch`, so it needs no token and doesn't count against GitHub API rate limits.

## Why generated files are cached at all

Each release file comes from the GitHub API: a compare between the release tag and the previous one, then a lookup per commit for its PR, and the PR's labels and changed files (which decide the stream, such as Python SDK or TypeScript SDK). That's about three API calls per commit. Regenerating every release on every build would need thousands of calls, well over `GITHUB_TOKEN`'s hourly limit, and past releases never change. So each release is generated once and kept on the data branch.

## When it runs

`changelog-sync.yml` generates the file for every published release of harness-sdk, evals, box, and shell that doesn't have one yet:

- after each harness-sdk release (the release workflows dispatch it),
- every 2 hours, as a backstop and to pick up evals, box, and shell releases, which can't dispatch it from their own repositories,
- at the start of every **Docs: Deploy to GitHub Pages** run, so a deploy never ships without a release's changelog.

Nothing waits on a person. To publish a release's changelog, run the docs deploy.

Each run has two jobs. `generate-data` builds the missing files with a read-only token, because it runs npm dependency code, and uploads only the files it wrote. `push-data`, which installs nothing, lays those files over the branch's current tip and pushes them with `GITHUB_TOKEN`. It is skipped when nothing was generated.

- The "unrecognized branches — block creation" ruleset excludes `refs/heads/data/**`, so `github-actions[bot]` can push to the branch without a PR.
- The "data/** — bot commits only" ruleset allows only `github-actions[bot]` commits on `data/**`; repository admins can bypass it.
- If someone else pushes to the branch while `push-data` runs, its push fails as non-fast-forward. The next run checks out the new tip and pushes whatever is still missing.
- The sync only reads harness-sdk, evals, box and shell, so it can't regenerate releases from other repositories, such as the pre-monorepo `strands-agents/sdk-typescript` releases. Those files exist only on the data branch.

## Release process

1. Run the release workflow.
2. Run **Docs: Deploy to GitHub Pages**.

## Curating a release

To add a summary or longer notes to a release, open a PR on `main` that adds `site/src/content/changelog-curated/<product>/<release>.md`, using the same path as the release file on the data branch (for example `box/v0.1.0.md`):

```markdown
---
highlights: |
  One paragraph shown above the list of changes.
---

Optional markdown notes, shown below the list of changes.
```

Both parts are optional. Only `highlights` is allowed in the frontmatter, because every other field comes from the generated file. A curated file for a release that hasn't synced yet is skipped with a warning, so it can merge ahead of the release.

Highlights and notes come only from these curated files: any `highlights:` or body on the data branch is dropped, because the page renders them as HTML and the data branch isn't reviewed. A running `npm run dev` doesn't pick up a curated edit on its own; run `npm run changelog:fetch` to see it.

## Local development

`npm run dev` and `npm run build` fetch the data branch for you. To build against a local checkout of the data branch instead:

```bash
git worktree add ../changelog-data origin/data/changelog
CHANGELOG_DATA_SOURCE=../changelog-data npm run dev
```

If the fetch fails but an earlier `.build/changelog` exists, the build keeps it and warns.

To generate files yourself, run the sync against the fetched checkout (it writes to `.build/changelog-data` unless `--data-dir` says otherwise). While that checkout has uncommitted changes, later builds use it as is instead of fetching, so the files you generated show up on the site; delete `.build/changelog-data` to fetch again.

```bash
npm run changelog:fetch
npm run changelog:sync -- --mode backfill --skip-existing --source-repo strands-agents/box
```

## Forks

The fetch reads `$GITHUB_REPOSITORY`'s `data/changelog` branch when that repository has one, then upstream's, so a fork's own builds pick up its own data branch. Set `CHANGELOG_DATA_REPOSITORY=<owner/name>` to read only one repository. The 2-hourly schedule runs only upstream; a fork can dispatch `Changelog: Sync` by hand.

## Recovery

- **Missed release**: dispatch `Changelog: Sync`, wait for the 2-hourly run, or run the docs deploy, which syncs first.
- **Re-render a synced release**: dispatch `Changelog: Sync` with its tag.
- **Bad generated file**: dispatch `Changelog: Sync` with its tag to regenerate it, or fix it with a commit to `data/changelog`. A curated file on `main` overrides its highlights and notes.
- **GitHub API down during a deploy**: run the deploy with `skip_changelog_sync` checked. It publishes whatever the data branch already has.
- **Data branch missing** (for example in a new fork): create it with one commit holding `changelog/<product>/<release>.md` files, such as a copy of upstream's branch: `git fetch https://github.com/strands-agents/harness-sdk data/changelog && git push origin FETCH_HEAD:refs/heads/data/changelog`.

## CHANGELOG_BOT_TOKEN (repo secret)

The changelog no longer uses this token. `catalog-stats.yml` still does, to open its PRs from the `strands-agent` bot fork, so keep it until that workflow moves off it too.

A classic PAT on the **`strands-agent`** account (singular -- the dedicated bot
account, not the `strands-agents` org). Required scopes:

| Scope | Why |
|---|---|
| `public_repo` | Read releases/PRs, push branches to the bot's fork, open cross-repo PRs against this repo. |
| `workflow` | Any fork operation that carries `.github/workflows/*` changes -- both the fork `merge-upstream` sync step and PR-branch pushes -- is rejected with HTTP 422 without it. Upstream workflow files change routinely, so this scope is load-bearing, not optional. |

**When rotating the token, check both boxes.** A token with only
`public_repo` works until the next time any upstream workflow file changes,
then every scheduled run fails with:

```
refusing to allow a Personal Access Token to create or update workflow
`.github/workflows/catalog-stats.yml` without `workflow` scope (HTTP 422)
```

