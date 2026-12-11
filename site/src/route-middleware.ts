import { defineRouteMiddleware, type StarlightRouteData } from '@astrojs/starlight/route-data'
import { getCollection } from 'astro:content'
import {
  buildPythonApiSidebar,
  buildTypeScriptApiSidebar,
  buildCourseSidebar,
  getPrevNextLinks,
  type DocInfo,
} from './dynamic-sidebar'
import { getBase, pathWithBase } from './util/links'
import { navLinks, type NavLink } from './config/navbar'
import { isNew, NEW_BADGE } from './util/new-badge'
import { buildIntegrationsSidebar } from './util/integrations-sidebar'
import { changelogReleaseStreamPath } from './util/changelog-nav'
import { buildLastModMap, getGitPrefix } from './util/git-dates'
import { isSampleGuidePath } from './util/sample-guides'

type SidebarEntry = StarlightRouteData['sidebar'][number]
type SidebarGroup = Extract<SidebarEntry, { type: 'group' }>

function isSidebarGroup(entry: SidebarEntry): entry is SidebarGroup {
  return entry.type === 'group'
}

function getNavBasePaths(link: NavLink): string[] {
  const basePath = link.basePath || link.href
  return Array.isArray(basePath) ? basePath : [basePath]
}

/**
 * Find which nav section the current page belongs to based on URL path.
 * Matches the most specific basePath (longest match wins).
 */
export function findCurrentNavSection(currentPath: string, links: NavLink[]): NavLink | undefined {
  let bestMatch: NavLink | undefined
  let bestMatchLength = 0

  for (const link of links) {
    if (link.external) continue
    for (const bp of getNavBasePaths(link)) {
      if (currentPath.startsWith(bp) && bp.length > bestMatchLength) {
        bestMatch = link
        bestMatchLength = bp.length
      }
    }
  }

  return bestMatch
}

/**
 * Filter sidebar entries to the current navigation section.
 * If the result is a single top-level group, unwrap it to return just its entries.
 */
export function filterSidebar(entries: SidebarEntry[], matchesSection: (href: string) => boolean): SidebarEntry[] {
  const isExternal = (href: string) => /^https?:\/\//.test(href)

  // Whether this level has a direct section match. External links (a project
  // repo, say) ride along with a sibling section landing page, but not with a
  // match nested inside another product's subgroup.
  const anchored = entries.some((entry) => entry.type === 'link' && matchesSection(entry.href))

  const filtered = entries
    .map((entry) => {
      if (entry.type === 'link') {
        return matchesSection(entry.href) || (anchored && isExternal(entry.href)) ? entry : null
      }
      if (entry.type === 'group') {
        const filteredEntries = filterSidebar(entry.entries, matchesSection)
        return filteredEntries.length > 0 ? { ...entry, entries: filteredEntries } : null
      }
      return null
    })
    .filter((entry): entry is SidebarEntry => entry !== null)

  // If we have a single top-level group, unwrap it to show its entries directly
  const firstEntry = filtered[0]
  if (filtered.length === 1 && firstEntry && isSidebarGroup(firstEntry)) {
    return firstEntry.entries
  }

  return filtered
}

/**
 * Apply collapse behavior to all sidebar groups.
 * Starlight normalizes all unset collapsed values to false before the middleware
 * runs, making collapsed: false indistinguishable from "not set". Only an explicit
 * collapsed: true in navigation.yml can override the depth-based default.
 */
export function applyCollapse(items: SidebarEntry[], depth: number = 0): SidebarEntry[] {
  return items.map((item) => {
    if (item.type === 'group') {
      const collapsed = item.collapsed === true ? true : depth >= 1
      return { ...item, collapsed, entries: applyCollapse(item.entries, depth + 1) }
    }
    return item
  })
}

/**
 * Add a "New" badge to sidebar links whose page is within the new-badge window.
 * An explicit badge from frontmatter (e.g. Experimental) wins over the derived one.
 */
export function applyNewBadges(items: SidebarEntry[], newHrefs: Set<string>): SidebarEntry[] {
  if (newHrefs.size === 0) return items
  return items.map((item) => {
    if (item.type === 'group') {
      return { ...item, entries: applyNewBadges(item.entries, newHrefs) }
    }
    if (item.badge === undefined && newHrefs.has(item.href)) {
      return { ...item, badge: NEW_BADGE }
    }
    return item
  })
}

/**
 * Collect hrefs of docs pages whose frontmatter addedDate falls within the
 * new-badge window at build time.
 */
async function buildNewPageHrefs(buildDate: Date): Promise<Set<string>> {
  const docs = await getCollection('docs')
  const hrefs = new Set<string>()
  for (const doc of docs) {
    const addedDate = doc.data.addedDate as Date | undefined
    if (addedDate && isNew(addedDate, buildDate)) {
      hrefs.add(pathWithBase(`/${doc.id}/`))
    }
  }
  return hrefs
}

async function loadDocInfos(): Promise<DocInfo[]> {
  const docs = await getCollection('docs')
  return docs.map((doc: { id: string; data: { title: unknown; category?: unknown } }) => ({
    id: doc.id,
    title: doc.data.title as string,
    category: doc.data.category as string | undefined,
  }))
}

async function buildTitlesByHref(): Promise<Map<string, string>> {
  const docs = await getCollection('docs')
  const map = new Map<string, string>()
  for (const doc of docs) {
    if (doc.data.title) {
      map.set(pathWithBase(`/${doc.id}/`), doc.data.title as string)
    }
  }
  return map
}

// Docs "Last updated" dates from one `git log` over the docs content, shared by
// every page render. Starlight's `lastUpdated` option stays off: its build-time
// git data nearly doubled peak build memory. Deploy checkouts use
// fetch-depth: 0, so these dates are accurate in CI.
let docsLastUpdated: { prefix: string; dates: Map<string, string> } | undefined

function lastUpdatedFor(filePath: string): Date | undefined {
  docsLastUpdated ??= { prefix: getGitPrefix(), dates: buildLastModMap('src/content/docs') }
  const date = docsLastUpdated.dates.get(docsLastUpdated.prefix + filePath)
  return date ? new Date(date) : undefined
}

/** Mark the sidebar link to `href` current, for a page that lives under it. */
function markCurrent(entries: SidebarEntry[], href: string): SidebarEntry[] {
  return entries.map((entry) =>
    entry.type === 'group'
      ? { ...entry, entries: markCurrent(entry.entries, href) }
      : { ...entry, isCurrent: entry.href === href }
  )
}

export const onRequest = defineRouteMiddleware(async (context) => {
  const { starlightRoute } = context.locals
  const filePath = starlightRoute.entry?.filePath
  if (filePath) starlightRoute.lastUpdated = lastUpdatedFor(filePath)
  const { sidebar } = starlightRoute
  const currentPath = context.url.pathname
  const currentSlug = starlightRoute.id

  // "Add Your Integration" renders inside the /integrations catalog rail (its own
  // browse sidebar) rather than sidebar-less, so it reads as part of that section.
  if (currentSlug === 'docs/integrations/get-featured') {
    starlightRoute.sidebar = applyCollapse(await buildIntegrationsSidebar(currentSlug))
    starlightRoute.pagination = { prev: undefined, next: undefined }
    return
  }

  // Integration pages hide the sidebar so they render at Starlight's sidebar-less width.
  if (currentSlug === 'docs/integrations' || currentSlug.startsWith('docs/integrations/')) {
    starlightRoute.hasSidebar = false
    starlightRoute.sidebar = []
    starlightRoute.pagination = { prev: undefined, next: undefined }
    return
  }

  // Examples read as a self-contained gallery — hide the sidebar (overview and
  // every example page) so they render full-width like the integrations page.
  if (currentSlug === 'docs/examples' || currentSlug.startsWith('docs/examples/')) {
    starlightRoute.hasSidebar = false
    starlightRoute.sidebar = []
    starlightRoute.pagination = { prev: undefined, next: undefined }
    return
  }

  // Generated sample guides supply their own language/category sidebar.
  if (isSampleGuidePath(currentPath)) return

  // The /integrations/ catalog page supplies its own sidebar: a single group of
  // type filters. Keep that group intact (skipping the base-path filter that
  // would otherwise unwrap a lone top-level group into headerless links) so it
  // renders with a section header and indented items like the product rails.
  if (currentPath === pathWithBase('/integrations/')) {
    starlightRoute.sidebar = applyCollapse(sidebar)
    starlightRoute.pagination = { prev: undefined, next: undefined }
    return
  }

  // Changelog pages supply their own sidebar (src/util/changelog-nav.ts): one
  // group of stream links, with SDK and Harness kept open. Skip the base-path
  // filter and the depth-based collapse, and on a release page mark its
  // stream's link current.
  if (currentPath.startsWith(pathWithBase('/changelog/'))) {
    const streamPath = changelogReleaseStreamPath(currentPath.slice(getBase().length))
    starlightRoute.sidebar = streamPath ? markCurrent(sidebar, pathWithBase(streamPath)) : sidebar
    starlightRoute.pagination = { prev: undefined, next: undefined }
    return
  }

  if (currentSlug.startsWith('docs/api/python') || currentSlug.startsWith('docs/api/typescript')) {
    const docInfos = await loadDocInfos()

    const isPython = currentSlug.startsWith('docs/api/python')
    const apiSidebar = isPython
      ? buildPythonApiSidebar(docInfos, currentSlug)
      : buildTypeScriptApiSidebar(docInfos, currentSlug)

    const overviewHref = isPython ? '/docs/api/python/' : '/docs/api/typescript/'
    const overviewSlug = isPython ? 'docs/api/python' : 'docs/api/typescript'
    apiSidebar.unshift({
      type: 'link',
      label: 'Overview',
      href: pathWithBase(overviewHref),
      isCurrent: currentSlug === overviewSlug,
      badge: undefined,
      attrs: {},
    })

    const titlesByHref = await buildTitlesByHref()
    starlightRoute.sidebar = apiSidebar
    starlightRoute.pagination = getPrevNextLinks(apiSidebar, titlesByHref)
    return
  }

  if (currentSlug.startsWith('docs/learning/')) {
    const courses = await getCollection('courses')
    // YAML hrefs are site-relative — compare raw slug, not pathWithBase.
    const currentHref = `/${currentSlug}/`

    const matchedCourse = courses
      .map((entry) => entry.data)
      .find((course) => course.lessons?.some((lesson) => lesson.href === currentHref))

    if (matchedCourse) {
      const docInfos = await loadDocInfos()
      const lessonIds = (matchedCourse.lessons ?? []).map((lesson) => lesson.href.replace(/^\/|\/$/g, ''))

      const courseSidebar = buildCourseSidebar(docInfos, currentSlug, {
        title: matchedCourse.title,
        lessonIds,
      })

      const lessonGroup = courseSidebar.find((entry) => entry.type === 'group')
      const lessonsOnly: SidebarEntry[] = lessonGroup?.type === 'group' ? lessonGroup.entries : []
      const titlesByHref = await buildTitlesByHref()

      starlightRoute.sidebar = courseSidebar
      starlightRoute.pagination = getPrevNextLinks(lessonsOnly, titlesByHref)
      return
    }
  }

  const currentNav = findCurrentNavSection(currentPath, navLinks)

  // If no matching nav section, show empty sidebar
  if (!currentNav || currentNav.label == 'Home') {
    starlightRoute.sidebar = []
    return
  }

  const basePaths = getNavBasePaths(currentNav)
  const matchesSection = (href: string) =>
    basePaths.some((basePath) => href.startsWith(basePath)) &&
    (!currentNav.excludeNestedSections || findCurrentNavSection(href, navLinks) === currentNav)
  const filteredSidebar = filterSidebar(sidebar, matchesSection)
  starlightRoute.sidebar = applyNewBadges(applyCollapse(filteredSidebar), await buildNewPageHrefs(new Date()))

  // Starlight pre-computes pagination before middleware; prune links outside the current nav section.
  const titlesByHref = await buildTitlesByHref()
  const { prev, next } = starlightRoute.pagination
  starlightRoute.pagination = {
    prev: prev && matchesSection(prev.href) ? { ...prev, label: titlesByHref.get(prev.href) ?? prev.label } : undefined,
    next: next && matchesSection(next.href) ? { ...next, label: titlesByHref.get(next.href) ?? next.label } : undefined,
  }
})
