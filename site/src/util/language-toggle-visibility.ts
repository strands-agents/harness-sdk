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
import { SDK_LANGUAGE_LABEL_LIST, sdkLanguageFromPath } from '../config/languages'
import { getBase } from './links'

const SDK_TAB = new RegExp(`<Tab\\s+label=["'](?:${SDK_LANGUAGE_LABEL_LIST.join('|')})["']`)

/**
 * Whether MDX source has SDK language tabs (`<Tab label="Python">`). Pages in a
 * hidden section, such as a blog post with Python and TypeScript examples, use
 * it to keep the toggle.
 */
export function hasSdkLanguageTabs(source: string): boolean {
  return SDK_TAB.test(source)
}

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
  // A page for one SDK, such as a Box `reference/python/` page, needs the toggle:
  // it carries the page language that drives the "<Lang> version" notes.
  // Changelog release routes also name a language, but filter with their own control.
  if (pathname.startsWith('/docs/') && sdkLanguageFromPath(pathname)) return true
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
  // A layout's override (e.g. a blog post with SDK tabs) wins over page frontmatter.
  if (typeof locals.languageToggle === 'boolean') return locals.languageToggle
  return showLanguageToggle(pathname, frontmatter)
}
