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
 *   - homepage        → newest commit across all of src/content
 *   - /blog/          → newest blog post commit
 *   - /changelog/     → newest changelog entry commit
 *   - /docs/api/**    → newest changelog commit for the matching SDK
 *                       stream (API docs are regenerated per release,
 *                       and each release lands a changelog file)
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
import yaml from 'js-yaml'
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
}

export function sitemapWithLastmod({ contentDir = 'src/content', sourceRoot = 'src' }: SitemapLastmodOptions = {}) {
  const gitPrefix = getGitPrefix()
  const lastModMap = buildLastModMap(sourceRoot)
  console.log(`[sitemap-lastmod] Loaded ${lastModMap.size} git dates`)

  const contentPrefix = (rel: string) => gitPrefix + path.posix.join(contentDir, rel)

  // Changelog release files live on the data/changelog branch, not on main,
  // so `git log` under src/ never sees them. Fold each release's frontmatter
  // `date:` into lastModMap under its would-be content path so the existing
  // prefix lookups (/changelog/, stream pages, /api/{python,typescript}/)
  // return a current date. See .github/workflows/CHANGELOG-SYNC.md.
  for (const [rel, date] of readChangelogFrontmatterDates('.build/changelog-data/changelog')) {
    lastModMap.set(contentPrefix(`changelog/${rel}`), date)
  }
  const excludedRoutes = [...EXCLUDED_ROUTES, ...loadPreviewExternalDocsRoutes(path.resolve('.build/external-docs'))]

  // Precompute lastmod dates for route classes with no backing content file.
  // Homepage uses the newest content commit overall — never the build date,
  // which would advertise fake freshness on every deploy. Keys are anchored to
  // the deploy base path, like the filter below, so subpath builds still match.
  const indexDates: Record<string, string | undefined> = {
    [`${basePath}/`]: newestDateUnder(lastModMap, contentPrefix('')),
    [`${basePath}/blog/`]: newestDateUnder(lastModMap, contentPrefix('blog/')),
    [`${basePath}/changelog/`]: newestDateUnder(lastModMap, contentPrefix('changelog/')),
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
  // API reference pages are regenerated from SDK source at each release, and
  // every release commits a changelog file — its commit date approximates the
  // release date for the matching stream.
  const apiDates: Array<[urlPattern: string, date: string | undefined]> = [
    ['/api/python/', newestDateUnder(lastModMap, contentPrefix('changelog/sdk/python-'))],
    ['/api/typescript/', newestDateUnder(lastModMap, contentPrefix('changelog/sdk/typescript-'))],
  ]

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

/**
 * Walk a `data/changelog`-shaped directory and yield `<sdk>/<file>.md` → ISO
 * date pairs read from each file's frontmatter `date:`. Dates emit in
 * YYYY-MM-DD form (per the release-file schema); normalize to midnight UTC
 * ISO so they compare numerically against the git-derived dates in the same
 * map. Returns [] when the dir is absent (e.g. clean build with no fetch).
 */
export function readChangelogFrontmatterDates(dataRoot: string): Array<[string, string]> {
  if (!fs.existsSync(dataRoot)) return []
  const out: Array<[string, string]> = []
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), prefix + entry.name + '/')
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const date = readFrontmatterDate(path.join(dir, entry.name))
        if (date) out.push([prefix + entry.name, date])
      }
    }
  }
  walk(dataRoot, '')
  return out
}

function readFrontmatterDate(file: string): string | undefined {
  const content = fs.readFileSync(file, 'utf8')
  if (!content.startsWith('---\n')) return undefined
  const end = content.indexOf('\n---', 4)
  if (end < 0) return undefined
  try {
    const data = yaml.load(content.slice(4, end)) as { date?: unknown }
    if (data?.date instanceof Date) return data.date.toISOString()
    if (typeof data?.date === 'string') {
      const parsed = new Date(data.date)
      return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString()
    }
  } catch {
    // A malformed file already fails the content loader's schema check later
    // in the build. Skip it here so a stray bad file doesn't crash the
    // sitemap step; the real error surfaces where it's actionable.
  }
  return undefined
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
