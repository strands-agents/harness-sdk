# Ink 8 patch for Strands

The CLI builds its private `#ink` import from the pinned upstream Ink dev dependency and ships that renderer under
`dist/ink` with its MIT license. npm and Yarn resolve the same files, including with install scripts disabled.
React and Ink's runtime dependencies install normally, so consumers can pick up compatible dependency updates.

The CLI maintainers own the pinned Ink copy. When updating it, check upstream releases and advisories, update the CLI's
dependency ranges to match Ink's, and remove each patch when its fix ships upstream. The build checks those ranges and
applies the patch to a fresh copy of Ink. Source builds require Git.

- Text measurement and wrapping each cache up to 1,000 entries and 1,048,576 UTF-16 code units of keys and string
  values. The cache copies short excerpts so they can release the original transcript.
- Complete SGR mouse reports reach the CLI's terminal input handler. Ink handles chunking and bracketed paste.
- Text writes outside the viewport or vertical clip are skipped before ANSI parsing. This backports the visibility check
  from [Ink #1043](https://github.com/vadimdemedes/ink/pull/1043).
- Resize events share a deferred render so size subscribers can commit their new dimensions before Ink writes a frame.

Run `npm run build`, `npm run test:tui-integration`, and `npm run test:package-install` after updating the patch.
