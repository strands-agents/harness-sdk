/**
 * Multi-language pages: the parts of the site whose content changes with the reader's SDK language. Only
 * these pages have a page language, show the language toggle, and gate their body on the
 * selected language. Every other page (Box, Stash, Decider, the blog, standalone pages) reads
 * the same for every reader, even when a path segment such as Box's `reference/python/` names a
 * language.
 *
 * Build-time only: it reads navigation.yml from disk.
 */
import path from 'node:path'

import {
  isSdkLanguage,
  sdkLanguageAvailability,
  type SdkLanguage,
  type SdkLanguageAvailability,
} from '../config/languages'
import { loadNavbarFromConfig, loadProductsFromConfig } from '../sidebar'
import { getBase } from './links'

/** Products that support several SDK languages. Their docs and landing pages all have the language toggle. */
export const MULTI_LANGUAGE_PRODUCTS = ['Harness', 'Harness SDK', 'Shell', 'Evals'] as const

/** Sections outside the navbar products whose pages vary by SDK language. */
const MULTI_LANGUAGE_SECTIONS = [
  '/examples/',
  '/integrations/',
  '/docs/integrations/',
  '/docs/learning/',
  '/docs/contribute/',
]

// Raw navbar entries, so prefixes stay base-free whatever BASE_URL is when this is called.
const configPath = path.resolve('./src/config/navigation.yml')
const navbar = loadNavbarFromConfig(configPath)
const productLabels = new Set<string>(MULTI_LANGUAGE_PRODUCTS)
const landingPages = new Set(
  loadProductsFromConfig(configPath)
    .filter((product) => productLabels.has(product.label))
    .map((product) => product.href)
)

// Every product's docs prefixes, so the longest match decides (as currentProduct does).
const productPrefixes = navbar.flatMap((link) =>
  link.external || !link.basePath
    ? []
    : (Array.isArray(link.basePath) ? link.basePath : [link.basePath]).map((prefix) => ({ prefix, label: link.label }))
)

/** `pathname` without the site base (e.g. a preview's `/pr-cms-42`), with a trailing slash. */
function sitePath(pathname: string): string {
  const base = getBase()
  const stripped =
    base && (pathname === base || pathname.startsWith(`${base}/`)) ? pathname.slice(base.length) : pathname
  const withSlash = stripped.endsWith('/') ? stripped : `${stripped}/`
  return withSlash.startsWith('/') ? withSlash : `/${withSlash}`
}

/** Whether a page (path with or without the site base) is a multi-language page. */
export function isMultiLanguagePage(pathname: string): boolean {
  const page = sitePath(pathname)
  if (page === '/') return true
  if (MULTI_LANGUAGE_SECTIONS.some((section) => page.startsWith(section))) return true
  if (landingPages.has(page)) return true
  let best: { prefix: string; label: string } | undefined
  for (const entry of productPrefixes) {
    if (page.startsWith(entry.prefix) && entry.prefix.length > (best?.prefix.length ?? 0)) best = entry
  }
  return best !== undefined && productLabels.has(best.label)
}

/**
 * The SDK language a page is written for, from a language segment in its path (e.g.
 * `quickstart/python`), on multi-language pages only. Changelog pages are not multi-language pages:
 * `/changelog/sdk/python/` names the release stream it lists.
 */
export function sdkLanguageFromPath(pathname: string): SdkLanguage | undefined {
  if (!isMultiLanguagePage(pathname)) return undefined
  return sitePath(pathname)
    .split('/')
    .map((segment) => segment.trim().toLowerCase())
    .find(isSdkLanguage)
}

/**
 * Whether `language` can show a page's body. Outside multi-language pages every language can, so
 * `languages` or `unsupportedLanguages` frontmatter never hides the body there.
 */
export function pageLanguageAvailability(
  pathname: string,
  language: SdkLanguage,
  documentedLanguages: readonly SdkLanguage[],
  unsupportedLanguages: readonly SdkLanguage[],
  hasSwitchTarget = false
): SdkLanguageAvailability {
  if (!isMultiLanguagePage(pathname)) return 'available'
  return sdkLanguageAvailability(language, documentedLanguages, unsupportedLanguages, hasSwitchTarget)
}

/** Whether a page shows the language support aside for its `languages` / `unsupportedLanguages` frontmatter. */
export function showLanguageSupportAside(
  pathname: string,
  languages?: unknown,
  unsupportedLanguages?: unknown
): boolean {
  return Boolean(languages || unsupportedLanguages) && isMultiLanguagePage(pathname) && !sdkLanguageFromPath(pathname)
}
