# Ink 8 build for Strands

`ink-8.0.0-strands.2.tgz` pins the local dependency. The published CLI bundles the installed Ink
dependency and its dependencies, so global npm installations do not have to resolve a nested local archive.
Consumers receive finished JavaScript; no install scripts, Node loader hooks, or dependency rewriting run.
It is based on the MIT-licensed npm `ink@8.0.0` release, with its license and upstream attribution preserved.

Two changes are maintained here:

- `text-cache.js` preserves the CLI's cache limits: 1,000 entries and
  1,048,576 UTF-16 code units of keys and string values **per cache**. Oversized entries are not retained.
  A cache is cleared when its next entry would exceed either limit.
  Retained strings are copied so a small excerpt cannot keep a large original transcript alive.
  This bounds cached text, not the process heap. Upstream's entry-count limit alone retains large streaming revisions.
- `ink.patch` lets complete SGR mouse reports reach `useInput`, preserving the CLI's mouse interaction.
  Ink's parser still owns chunking, bracketed paste, and input suspension. Other unknown control sequences
  remain ignored. The CLI's input wrapper filters mouse reports out of text fields.

To regenerate, run `npm run build:ink` (requires npm, Git, and tar), then `npm install --ignore-scripts`
to refresh the lockfile if the artifact changes. The build checks the upstream npm archive's SHA-512,
applies the reviewable diff, adds the cache and declarations, and packs the result.
`npm run build:ink && git diff --exit-code -- vendor/ink/ink-8.0.0-strands.2.tgz` verifies reproduction
after the artifact is committed. Change the local version when changing its contents.

Upstream release: https://github.com/vadimdemedes/ink/releases/tag/v8.0.0

Remove this local build once upstream supports both a text-size cache bound and mouse input.
Upgrading to an unmodified Ink release before then loses those protections/features.
