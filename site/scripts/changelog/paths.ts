// Where changelog data lives. Generated release files are not committed to
// main: the sync workflow writes them to the `data/changelog` branch, and the
// site build fetches that branch (see fetch.ts and CHANGELOG-SYNC.md).
// Hand-written highlights and notes stay on main, under CURATED_DIR, and are
// laid over the generated files at fetch time (see curate.ts).

/** Branch that holds the generated release files. */
export const DATA_BRANCH = 'data/changelog'

/** Folder on the data branch that holds `<sdk>/<file>.md` release files. */
export const DATA_SUBDIR = 'changelog'

/** Repository whose data branch the site reads when nothing else is configured. */
export const UPSTREAM_REPOSITORY = 'strands-agents/harness-sdk'

// The paths below are relative to the site root (`site/`).

/** Checkout of the data branch made by fetch.ts, and the sync script's default output. */
export const DATA_CHECKOUT_DIR = '.build/changelog-data'

/** Release files with curation applied: the `changelog` content collection reads this. */
export const CONTENT_DIR = '.build/changelog'

/** Hand-written highlights and notes, one file per release, mirroring the data layout. */
export const CURATED_DIR = 'src/content/changelog-curated'

/** Written next to the release files: which repository and commit they came from. */
export const SOURCE_FILE = '.source.json'
