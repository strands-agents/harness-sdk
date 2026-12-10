/**
 * Decides whether a page shows the SDK language toggle. The toggle only means
 * something on pages whose content changes with the SDK language: SDK docs with
 * language tabs or counterpart pages, the homepage, examples, and the catalog.
 * Pages written once for every reader hide it: the blog, the changelog (which
 * has its own language filter), standalone pages, and products whose docs are
 * not per SDK language.
 *
 * Hiding removes only the visible control. The language preference script
 * still runs, so the sidebar, menus, and tabs keep following the stored choice.
 */
import { getBase } from './links'

/** Standalone pages that are the same for every SDK language. */
const HIDDEN_PAGES = new Set(['/box/', '/decider/', '/evals/', '/faq/', '/frogs/', '/shell/', '/stash/'])

/** Sections whose pages are the same for every SDK language. */
const HIDDEN_SECTIONS = [
  '/blog/',
  '/changelog/',
  '/docs/labs/strands-decider/',
  '/docs/user-guide/box/',
  '/docs/user-guide/stash/',
]

export interface LanguageToggleFrontmatter {
  /** Overrides the path rules: `true` shows the toggle, `false` hides it. */
  languageToggle?: boolean | undefined
}

/**
 * @param pathname Page path without the site base, e.g. `/blog/some-post/`.
 * @param frontmatter Page frontmatter, when the page has one.
 */
export function showLanguageToggle(pathname: string, frontmatter?: LanguageToggleFrontmatter): boolean {
  if (typeof frontmatter?.languageToggle === 'boolean') return frontmatter.languageToggle
  const path = pathname.endsWith('/') ? pathname : `${pathname}/`
  if (HIDDEN_PAGES.has(path)) return false
  return !HIDDEN_SECTIONS.some((section) => path.startsWith(section))
}

/** `showLanguageToggle` for the page being rendered, from a component's `Astro.url` and `Astro.locals`. */
export function languageToggleVisible(url: URL, locals: App.Locals): boolean {
  const base = getBase()
  const rawPath = url.pathname
  const pathname = base && rawPath.startsWith(base) ? rawPath.slice(base.length) || '/' : rawPath
  // `starlightRoute` is a getter that throws off non-Starlight pages.
  let frontmatter: LanguageToggleFrontmatter | undefined
  try {
    frontmatter = locals.starlightRoute?.entry.data
  } catch {
    frontmatter = undefined
  }
  return showLanguageToggle(pathname, frontmatter)
}
