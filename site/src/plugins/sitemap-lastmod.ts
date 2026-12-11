/**
 * Sitemap lastmod plugin
 *
 * Adds <lastmod> dates to the XML sitemap by looking up each page's
 * last git commit date. Runs a single `git log` command at config time
 * across the site source tree to build a map of file paths to ISO dates,
 * then injects them via the @astrojs/sitemap `serialize` callback.
 *
 * Dynamically-generated routes have no backing content file, so they
 * derive lastmod from the content that feeds them:
 *   - homepage        → newest commit across all of src/content, or the
 *                       newest release date if that is later
 *   - /blog/          → newest blog post commit
 *   - /changelog/**   → release dates from the changelog files. Those are
 *                       fetched from the data/changelog branch into
 *                       .build/changelog, so main's git history has no
 *                       commits for them.
 *   - /docs/api/**    → newest release date for the matching SDK stream
 *                       (API docs are regenerated per release)
 *
 * Blog tag and author archive pages are noindexed (thin near-duplicate
 * content), so the `filter` option drops them from the sitemap entirely.
 *
 * When Starlight sees @astrojs/sitemap already in the integrations
 * array, it skips adding its own — so this replaces the default
 * sitemap with one that includes lastmod.
 */
import fs from 'node:fs'
import path from 'node:path'
import sitemap from '@astrojs/sitemap'
import { INDEXABLE_STANDALONE_PAGES } from '../config/standalone-pages'
import { loadGeneratedExternalDocsNavigation } from '../external-docs-navigation'
import type { SitemapItem } from '@astrojs/sitemap'
import { buildLastModMap, getGitPrefix } from '../util/git-dates'
import {
  changelogProductPath,
  changelogStreamPath,
  changelogStreams,
  hasLanguageStreams,
  SDK_META,
  type Sdk,
} from '../config/changelog'

/**
 * Convert a URL path to likely content file paths.
 * e.g., /docs/user-guide/quickstart/python/ → site/src/content/docs/user-guide/quickstart/python.mdx
 *
 * `gitPrefix` is prepended so candidates match the repo-root-relative paths
 * that `git log --name-only` produces. Uses `path.posix.join` (not `path.join`)
 * because both the git paths and `gitPrefix` use forward slashes — joining with
 * the OS-native separator would reintroduce a separator mismatch on Windows,
 * the same bug class this lookup is built to avoid.
 */
export function urlToContentPaths(urlPath: string, contentDir: string, gitPrefix: string): string[] {
  const slug = urlPath.replace(/^\//, '').replace(/\/$/, '')

  // README.* is included because the content loader maps a directory's README
  // to its index route (e.g. docs/examples/README.mdx → /docs/examples/).
  return [
    `${slug}.mdx`,
    `${slug}.md`,
    path.posix.join(slug, 'index.mdx'),
    path.posix.join(slug, 'index.md'),
    path.posix.join(slug, 'README.mdx'),
    path.posix.join(slug, 'README.md'),
  ].map((rel) => gitPrefix + path.posix.join(contentDir, rel))
}

/**
 * Newest commit date among map entries whose file path starts with `pathPrefix`.
 * Dates are compared numerically (via Date.parse) rather than lexically because
 * git emits committer-local UTC offsets, so ISO strings aren't sortable as text.
 */
export function newestDateUnder(lastModMap: Map<string, string>, pathPrefix: string): string | undefined {
  let newest: string | undefined
  let newestMs = -Infinity
  for (const [file, date] of lastModMap) {
    if (!file.startsWith(pathPrefix)) continue
    const ms = Date.parse(date)
    if (!Number.isNaN(ms) && ms > newestMs) {
      newestMs = ms
      newest = date
    }
  }
  return newest
}

/**
 * Release date of each changelog file under `changelogDir`, keyed by its
 * release slug (`sdk/python-v1.41.0`, the path without `.md`), which is also
 * its route under /changelog/. A missing directory or an unparseable date is
 * skipped, so a build without changelog data still gets a sitemap.
 */
export function loadChangelogDates(changelogDir: string): Map<string, string> {
  const dates = new Map<string, string>()
  if (!fs.existsSync(changelogDir)) return dates
  for (const entry of fs.readdirSync(changelogDir, { recursive: true }) as string[]) {
    const rel = entry.split(path.sep).join('/')
    if (!rel.endsWith('.md')) continue
    const frontmatter = fs.readFileSync(path.join(changelogDir, entry), 'utf8').match(/^---\n([\s\S]*?)\n---/)
    const date = frontmatter?.[1]?.match(/^date:\s*["']?(\d{4}-\d{2}-\d{2})["']?\s*$/m)?.[1]
    if (date && !Number.isNaN(Date.parse(date))) dates.set(rel.slice(0, -'.md'.length), date)
  }
  return dates
}

/** The later of two dates, either of which may be missing. */
export function laterDate(a: string | undefined, b: string | undefined): string | undefined {
  if (!a || !b) return a ?? b
  return Date.parse(b) > Date.parse(a) ? b : a
}

/**
 * Newest commit date among exact files and directory prefixes.
 *
 * A source ending in `/` represents a directory; every other source is an
 * exact file path. This prevents a file such as `box.astro-old` from
 * accidentally contributing to the `/box/` route.
 */
export function newestDateForSources(lastModMap: Map<string, string>, sources: string[]): string | undefined {
  let newest: string | undefined
  let newestMs = -Infinity

  for (const source of sources) {
    const date = source.endsWith('/') ? newestDateUnder(lastModMap, source) : lastModMap.get(source)
    if (!date) continue

    const ms = Date.parse(date)
    if (!Number.isNaN(ms) && ms > newestMs) {
      newestMs = ms
      newest = date
    }
  }

  return newest
}

// Blog tag/author archives are noindexed thin content — keep them out of the
// sitemap so it only lists indexable URLs. Anchored to the deploy base path
// (subpath previews) so a content page like /docs/blog/tags/ can't be caught.
const EXCLUDED_ROUTES = ['blog/tags/', 'blog/authors/', 'frogs/']
// Pages left out by exact path because their path prefixes indexed pages: the
// SDK and Harness changelog pages only forward to a language page.
const EXCLUDED_EXACT_ROUTES = (Object.keys(SDK_META) as Sdk[])
  .filter(hasLanguageStreams)
  .map((sdk) => changelogProductPath(sdk).slice(1))

/** Whether a page belongs in the sitemap, given its pathname and the deploy base path. */
export function inSitemap(
  pathname: string,
  base: string,
  excludedRoutes: readonly string[] = EXCLUDED_ROUTES
): boolean {
  if (EXCLUDED_EXACT_ROUTES.some((route) => pathname === `${base}/${route}`)) return false
  return !excludedRoutes.some((route) => pathname.startsWith(`${base}/${route}`))
}
const basePath = (process.env.ASTRO_BASE_PATH || '/').replace(/\/+$/, '')

interface SitemapLastmodOptions {
  /** Content directory used to resolve generated routes to source files. */
  contentDir?: string
  /** Git-log scope covering content and every standalone page's lastmod sources. */
  sourceRoot?: string
  /** Fetched changelog files (see scripts/changelog/fetch.ts). */
  changelogDir?: string
}

export function sitemapWithLastmod({
  contentDir = 'src/content',
  sourceRoot = 'src',
  changelogDir = '.build/changelog',
}: SitemapLastmodOptions = {}) {
  const gitPrefix = getGitPrefix()
  const lastModMap = buildLastModMap(sourceRoot)
  const changelogDates = loadChangelogDates(path.resolve(changelogDir))
  console.log(`[sitemap-lastmod] Loaded ${lastModMap.size} git dates and ${changelogDates.size} release dates`)

  const contentPrefix = (rel: string) => gitPrefix + path.posix.join(contentDir, rel)
  const excludedRoutes = [...EXCLUDED_ROUTES, ...loadPreviewExternalDocsRoutes(path.resolve('.build/external-docs'))]

  // Precompute lastmod dates for route classes with no backing content file.
  // Homepage uses the newest content commit overall — never the build date,
  // which would advertise fake freshness on every deploy. Keys are anchored to
  // the deploy base path, like the filter below, so subpath builds still match.
  const indexDates: Record<string, string | undefined> = {
    [`${basePath}/`]: laterDate(newestDateUnder(lastModMap, contentPrefix('')), newestDateUnder(changelogDates, '')),
    [`${basePath}/blog/`]: newestDateUnder(lastModMap, contentPrefix('blog/')),
    [`${basePath}/changelog/`]: newestDateUnder(changelogDates, ''),
  }
  // Each changelog stream page lists the releases of one stream.
  for (const { sdk, language } of changelogStreams()) {
    const files = language ? `changelog/${sdk}/${language}-` : `changelog/${sdk}/`
    indexDates[`${basePath}${changelogStreamPath(sdk, language)}`] = newestDateUnder(lastModMap, contentPrefix(files))
  }
  for (const page of INDEXABLE_STANDALONE_PAGES) {
    if (!page.lastmodSources) continue
    indexDates[`${basePath}/${page.slug}/`] = newestDateForSources(
      lastModMap,
      page.lastmodSources.map((source) => gitPrefix + source)
    )
  }
  // API reference pages are regenerated from SDK source at each release, so
  // the stream's newest release date stands in for them.
  const apiDates: Array<[urlPattern: string, date: string | undefined]> = [
    ['/api/python/', newestDateUnder(changelogDates, 'sdk/python-')],
    ['/api/typescript/', newestDateUnder(changelogDates, 'sdk/typescript-')],
  ]
  const changelogRoute = `${basePath}/changelog/`

  return sitemap({
    filter: (page: string) => inSitemap(new URL(page).pathname, basePath, excludedRoutes),
    serialize(item: SitemapItem) {
      const url = new URL(item.url)
      const pathname = url.pathname

      // Dynamically-generated index routes: derive lastmod from the newest
      // commit to the content that feeds them.
      if (pathname in indexDates) {
        const date = indexDates[pathname]
        if (date) item.lastmod = date
        return item
      }

      // Per-release changelog pages: the release date.
      if (pathname.startsWith(changelogRoute)) {
        const date = changelogDates.get(pathname.slice(changelogRoute.length).replace(/\/$/, ''))
        if (date) item.lastmod = date
        return item
      }

      // Content-backed pages: look up the page's own file commit date.
      // Curated API landing pages (e.g. /docs/api/python/ → index.mdx) are
      // git-tracked and resolve here; generated API pages fall through.
      const candidates = urlToContentPaths(pathname, contentDir, gitPrefix)
      for (const candidate of candidates) {
        const date = lastModMap.get(candidate)
        if (date) {
          item.lastmod = date
          return item
        }
      }

      // Generated API reference pages: use the stream's latest release date.
      for (const [urlPattern, date] of apiDates) {
        if (date && pathname.includes(urlPattern)) {
          item.lastmod = date
          return item
        }
      }

      return item
    },
  })
}

export function loadPreviewExternalDocsRoutes(externalDocsDir: string): string[] {
  if (!fs.existsSync(externalDocsDir)) return []

  const routes: string[] = []
  for (const entry of fs.readdirSync(externalDocsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const navigation = loadGeneratedExternalDocsNavigation(externalDocsDir, entry.name)
    if (navigation?.product.status === 'preview') routes.push(`${navigation.routePrefix}/`)
  }
  return routes
}
