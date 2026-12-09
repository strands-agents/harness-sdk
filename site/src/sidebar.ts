import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { loadGeneratedExternalDocsNavigation } from './external-docs-navigation'
import { isNew, NEW_BADGE } from './util/new-badge'

// A badge rendered next to a sidebar label. A bare string is shorthand for the default variant.
type SidebarBadge = string | { text: string; variant?: 'note' | 'tip' | 'caution' | 'danger' | 'success' | 'default' }

// Starlight sidebar item types
export type StarlightSidebarItem =
  | { slug: string; label?: string; attrs?: Record<string, string> } // Internal link
  | { label: string; link: string; attrs?: Record<string, string> } // External link
  | { label: string; items: StarlightSidebarItem[]; collapsed?: boolean; badge?: SidebarBadge } // Group

// Navigation config types
interface NavConfigItem {
  label?: string
  items?: NavConfigItem[]
  slug?: string // For labeled leaf items "Adding Tools"
  href?: string // For link items pointing outside the docs collection (e.g. a project repo)
  external?: boolean // Opens the href in a new tab
  collapsed?: boolean // Explicit collapse state for groups (overrides auto-collapse)
  badge?: SidebarBadge // Badge on a group label (leaf badges come from page frontmatter)
  addedDate?: string | Date // Derives a "New" badge on a group for NEW_BADGE_DAYS; never hand-write one
  externalDocs?: string // Product id whose generated navigation expands at build time
}
type NavConfigEntry = string | NavConfigItem

export interface NavLink {
  /** Display label for the link */
  label: string
  /** URL path or full URL for external links */
  href: string
  /** Paths used for active state and sidebar filtering. Defaults to href. */
  basePath?: string | string[]
  /** Exclude sidebar and pagination links owned by a more specific nav section. */
  excludeNestedSections?: boolean
  /** Set to true for external links (opens in new tab) */
  external?: boolean
  /** Set to 'right' to push this link to the right side of the nav bar */
  align?: 'right'
}

export interface GitHubLink {
  label: string
  href: string
  icon?: string
}

export interface GitHubSection {
  title: string
  links: GitHubLink[]
}

/** A page link shown under a product in the Docs dropdown / mobile menu. */
export interface ProductLink {
  label: string
  href: string
}

/**
 * A top-level product (Shell, Strands harness, Box, Evals, …). The single source of
 * truth for the Docs dropdown and — going forward — the scoped sidebar, so the
 * nav and the docs stay aligned. Add a product here and it appears everywhere.
 */
export interface Product {
  /** Internal key; must match the navbar entry's label so scoping and lookup line up. */
  label: string
  /** Full product name shown in the hub hero and the sidebar box, e.g. "Strands harness". */
  name: string
  /** Short brand slug used in URLs and the Projects dropdown, e.g. "/shell". */
  slug: string
  /** Homepage card color key (--card-accent-* in fonts.css), e.g. "teal". */
  accent?: string
  /** Product landing page used by marketing surfaces and product switchers. */
  href: string
  /** Docs hub used to scope docs navigation when it differs from the landing page. */
  docsHref?: string
  /** Shorter description used in the desktop and mobile navigation menus. */
  navDescription?: string
  description: string
  /** Source repository URL, e.g. "https://github.com/strands-agents/shell". */
  repository: string
  /** Implementation languages, e.g. ["Rust"]. */
  languages: string[]
  pages?: ProductLink[]
}

interface NavigationConfig {
  navbar: NavLink[]
  sidebar: NavConfigItem[]
  products?: Product[]
  github: {
    sections: GitHubSection[]
  }
}

interface ConvertContext {
  contentDir: string
  externalDocsDir: string
  buildDate: Date
}

function deriveGroupBadge(item: NavConfigItem, buildDate: Date): SidebarBadge | undefined {
  if (item.badge !== undefined) return item.badge
  if (item.addedDate && isNew(new Date(item.addedDate), buildDate)) {
    return NEW_BADGE
  }
  return undefined
}

/**
 * Check if a content file exists for a given slug
 */
function contentExists(slug: string, contentDir: string): boolean {
  if (!contentDir) return true

  const candidates = [
    path.join(contentDir, `${slug}.md`),
    path.join(contentDir, `${slug}.mdx`),
    path.join(contentDir, slug, 'index.md'),
    path.join(contentDir, slug, 'index.mdx'),
  ]

  return candidates.some((p) => fs.existsSync(p))
}

/**
 * Convert a navigation config item to Starlight sidebar format
 */
function convertConfigItem(item: NavConfigEntry, ctx: ConvertContext): StarlightSidebarItem | null {
  // String: slug only (e.g., "docs/user-guide/quickstart/overview")
  if (typeof item === 'string') {
    if (!contentExists(item, ctx.contentDir)) return null
    return { slug: item }
  }

  // Object with label and items (group)
  if (typeof item === 'object' && item !== null) {
    if (item.externalDocs) {
      return convertExternalDocsItem(item.externalDocs, ctx)
    }

    if (item.label && item.items) {
      const children = item.items
        .map((child) => convertConfigItem(child, ctx))
        .filter((c): c is StarlightSidebarItem => c !== null)

      if (children.length === 0) return null

      const badge = deriveGroupBadge(item, ctx.buildDate)
      return {
        label: item.label,
        items: children,
        ...(typeof item.collapsed === 'boolean' && { collapsed: item.collapsed }),
        ...(badge !== undefined && { badge }),
      }
    }

    // Object with label and slug (labeled leaf item)
    if (item.label && item.slug) {
      if (!contentExists(item.slug, ctx.contentDir)) return null
      return { slug: item.slug, label: item.label }
    }

    // Object with label and href (link outside the docs collection)
    if (item.label && item.href) {
      return {
        label: item.label,
        link: item.href,
        ...(item.external && { attrs: { target: '_blank', rel: 'noopener noreferrer' } }),
      }
    }
  }

  return null
}

function convertExternalDocsItem(productId: string, ctx: ConvertContext): StarlightSidebarItem | null {
  const navigation = loadGeneratedExternalDocsNavigation(ctx.externalDocsDir, productId)
  if (!navigation) return null

  const groups = navigation.groups
    .map((group) => {
      const items = group.items
        .map((item) => convertExternalDocsNavItem(item, ctx))
        .filter((item): item is StarlightSidebarItem => item !== null)
      return { label: group.label, items }
    })
    .filter((group) => group.items.length > 0)

  if (groups.length === 0) return null
  return { label: navigation.label, items: groups }
}

function convertExternalDocsNavItem(
  item: { label: string; slug?: string; items?: unknown },
  ctx: ConvertContext
): StarlightSidebarItem | null {
  if ('slug' in item && typeof item.slug === 'string') {
    if (!contentExists(item.slug, ctx.contentDir)) return null
    return { label: item.label, slug: item.slug }
  }
  if (Array.isArray(item.items)) {
    const children = item.items
      .map((child) => convertExternalDocsNavItem(child as { label: string; slug?: string; items?: unknown }, ctx))
      .filter((child): child is StarlightSidebarItem => child !== null)
    if (children.length === 0) return null
    return { label: item.label, items: children }
  }
  return null
}

/**
 * Load navigation configuration from YAML file
 */
export function loadNavigationConfig(configPath: string): NavigationConfig {
  const content = fs.readFileSync(configPath, 'utf-8')
  return yaml.load(content) as NavigationConfig
}

/**
 * Load sidebar from navigation.yml config
 */
export function loadSidebarFromConfig(
  configPath: string,
  docsContentDir?: string,
  buildDate: Date = new Date(),
  externalDocsDir: string = path.resolve(path.dirname(configPath), '../../.build/external-docs')
): StarlightSidebarItem[] {
  const config = loadNavigationConfig(configPath)
  if (!config.sidebar) return []

  const ctx: ConvertContext = { contentDir: docsContentDir || '', externalDocsDir, buildDate }

  const items = config.sidebar
    .map((item) => convertConfigItem(item, ctx))
    .filter((i): i is StarlightSidebarItem => i !== null)

  return items
}

/**
 * Load navbar links from navigation.yml config
 */
export function loadNavbarFromConfig(configPath: string): NavLink[] {
  const config = loadNavigationConfig(configPath)
  return config.navbar || []
}

/**
 * Load GitHub sections from navigation.yml config
 */
export function loadGitHubSectionsFromConfig(configPath: string): GitHubSection[] {
  const config = loadNavigationConfig(configPath)
  return config.github?.sections || []
}

/**
 * Load the product list from navigation.yml config.
 */
export function loadProductsFromConfig(configPath: string): Product[] {
  const config = loadNavigationConfig(configPath)
  return config.products || []
}
