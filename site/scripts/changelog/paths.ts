// Where changelog release files are written. The site builds from
// site/src/content/changelog on main; the sync workflow also publishes the
// same files to the `data/changelog` branch (see CHANGELOG-SYNC.md).

/** Branch the sync workflow publishes release files to. */
export const DATA_BRANCH = 'data/changelog'

/**
 * Folder that holds `<sdk>/<file>.md` release files, relative to a changelog
 * root: `site/src/content` on main, or the root of a `data/changelog` checkout.
 */
export const DATA_SUBDIR = 'changelog'

/** Changelog root on main, relative to the site root. */
export const CONTENT_ROOT = 'src/content'
