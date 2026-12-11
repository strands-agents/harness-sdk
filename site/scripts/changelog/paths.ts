// The `data/changelog` branch is the single source of truth for release
// files (see .github/workflows/CHANGELOG-SYNC.md). Site builds fetch it into
// .build/changelog-data/ via `npm run changelog:fetch`.

/**
 * Folder that holds `<sdk>/<file>.md` release files, relative to a changelog
 * root (the root of a `data/changelog` checkout, or `.build/changelog-data/`).
 */
export const DATA_SUBDIR = 'changelog'
