/**
 * Decides whether a page shows the SDK language toggle. The toggle shows on SDK
 * surfaces only (see util/multi-language-pages.ts): the pages whose content changes with
 * the SDK language. Elsewhere, such as Box, the blog, and the changelog (whose
 * sidebar picks the language), it is hidden.
 *
 * Hiding removes only the visible control. The language preference script
 * still runs, so the sidebar, menus, and tabs keep following the stored choice.
 */
import { SDK_LANGUAGE_LABEL_LIST } from '../config/languages'
import { getBase } from './links'
import { isMultiLanguagePage } from './multi-language-pages'

const SDK_TAB = new RegExp(`<Tab\\s+label=["'](?:${SDK_LANGUAGE_LABEL_LIST.join('|')})["']`)

/**
 * Whether MDX source has SDK language tabs (`<Tab label="Python">`). A page
 * outside the multi-language products, such as a blog post with Python and TypeScript
 * examples, uses it to keep the toggle.
 */
export function hasSdkLanguageTabs(source: string): boolean {
  return SDK_TAB.test(source)
}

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
  return isMultiLanguagePage(pathname)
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
