# Ink 8 patch for Strands

The CLI pins the official `ink@8.0.0` npm release. In a source checkout, `npm install` / `npm ci`
and `npm run build` apply this patch to the installed dependency using Git. The published CLI bundles the result and React,
so consumers receive finished JavaScript, including when installed with `--ignore-scripts`.
The published CLI performs no Ink patching at installation or startup. Ink's MIT license and attribution remain unchanged.

The CLI explicitly marks `tsx`'s `fsevents` dependency as optional because npm otherwise treats its failed native
installation as fatal alongside bundled dependencies on macOS.

Two changes are maintained here:

- `text-cache.js` preserves the CLI's cache limits: 1,000 entries and
  1,048,576 UTF-16 code units of keys and string values **per cache**. Oversized entries are not retained.
  A cache is cleared when its next entry would exceed either limit.
  Retained strings are copied so a small excerpt cannot keep a large original transcript alive.
  This bounds cached text, not the process heap. Upstream's entry-count limit alone retains large streaming revisions.
- `ink.patch` lets complete SGR mouse reports reach `useInput`, preserving the CLI's mouse interaction.
  Ink's parser still owns chunking, bracketed paste, and input suspension. Other unknown control sequences
  remain ignored. The CLI's input wrapper filters mouse reports out of text fields.

After editing the patch or upgrading Ink, run `npm ci` to start from a fresh dependency.
The patch script checks Ink's version and fails if the patch no longer applies.
Repeated builds leave an already-applied patch in place and refresh the cache files.

Upstream release: https://github.com/vadimdemedes/ink/releases/tag/v8.0.0

Remove this patch once upstream supports both a text-size cache bound and mouse input.
Upgrading to an unmodified Ink release before then loses those protections/features.
