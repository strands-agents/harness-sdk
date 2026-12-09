# data/changelog

Generated release notes for the [strandsagents.com changelog](https://strandsagents.com/changelog/), one file per published release at `changelog/<product>/<release>.md`.

The `Changelog: Sync` workflow writes this branch. After each release and every 2 hours, it adds a file for each release of harness-sdk, evals, box and shell that doesn't have one yet, built from the GitHub compare API and each PR's labels and changed files. Don't edit these files by hand. To regenerate one, dispatch `Changelog: Sync` with the release's tag.

The `changelog/sdk/typescript-v0.1.0.md` through `typescript-v1.3.0.md` files are releases of the pre-monorepo [strands-agents/sdk-typescript](https://github.com/strands-agents/sdk-typescript) repository, copied from `main`. The sync doesn't read that repository, so it can't regenerate them.

See [`.github/workflows/CHANGELOG-SYNC.md`](https://github.com/strands-agents/harness-sdk/blob/main/.github/workflows/CHANGELOG-SYNC.md) on `main` for how the site reads this branch and how to add highlights to a release.
