# Ink 8 patch for Strands

`npm run build` copies the pinned `ink` dev dependency to `dist/ink`, applies `ink.patch`, and adds the `.js` files of
this folder. The CLI imports the result as `#ink` and ships it.

To upgrade Ink, pin the new version in `package.json` and `scripts/patch-ink.mjs`, match the CLI's dependency ranges to
Ink's, and drop each change below that the new version has. Then run `npm run build`, `npm run test:tui-integration`,
and `npm run test:package-install`.

What the patch changes, by file in `build/`:

- `components/App.js`: SGR mouse reports reach the CLI's input handler.
- `parse-keypress.js`: Ctrl shortcuts work on non-Latin keyboard layouts, shifted text is right in WezTerm, and
  Shift+Enter is read from terminals that send the xterm "modify other keys" form (`CSI 27;2;13~`).
- `colorize.js`: on 256-color terminals, as in tmux or over SSH, hex colors use the closest palette entry
  (`ansi256.js`). Chalk turns near-black backgrounds bright green, teal, or gray.
- `wrap-text.js`: the space that a row breaks at does not start the next row. The global cache is gone, as in
  `measure-text.js`, because it holds thousands of versions of a reply that streams in.
- `line-update.js`: a changed line whose unchanged start is not ASCII is written whole, because terminals disagree on
  its width.
- `ink.js`: a resize draws one frame, after the components have measured themselves, and replaces a fullscreen frame row
  by row, so the screen is never blank. `throttle` comes from its own es-toolkit file, because the `compat` index loads
  about 400 modules.
- `dom.js`, `render-node-to-output.js`: the text of a node is wrapped and measured once until it changes
  (`node-text.js`).
- `render-node-to-output.js`: nodes outside the box that clips them are not visited.
- `reconciler.js`: the tree is searched for a `<Static>` only once there was one.
- `output.js`: rows that did not change are not parsed again (`row-cache.js`), and text outside the viewport is skipped.
  The second is from [Ink #1043](https://github.com/vadimdemedes/ink/pull/1043), which is newer than 8.0.0.

`element-text.js` is not part of Ink. It reads the rows that an element paints, for copying a selection.
