/**
 * Search facets: which product and SDK languages each indexed page is tagged with, and which products
 * the search dialog offers. Products come from the navbar config, so a new product needs no change here.
 */
import { PRODUCT_RELEASE_STREAM } from '../config/changelog'
import {
  SDK_LANGUAGES,
  isSdkLanguage,
  sdkLanguageLabel,
  type SdkLanguage,
  type SdkLanguageLabel,
} from '../config/languages'
import { products } from '../config/navbar'
import { currentProduct } from './current-product'
import { getBase } from './links'
import { isMultiLanguagePage, sdkLanguageFromPath } from './multi-language-pages'

/** Search-only product for blog posts and the blog index. */
export const BLOG_SEARCH_PRODUCT = 'Blog'

/** The Harness stack, which the dialog offers as one entry with a language filter. */
const LANGUAGE_PRODUCTS = ['Harness', 'Harness SDK']

/** Sections outside every navbar product that search still files under one, by their leading path. */
const SECTION_PRODUCTS: Record<string, string> = {
  'docs/learning': 'Harness SDK',
  'docs/integrations': 'Harness SDK',
  examples: 'Harness SDK',
}

export const ALL_SEARCH_OPTION = 'All'
export const HARNESS_SEARCH_OPTION = 'Harness + SDK'

/** One entry in the dialog's product list. Entries are single-select. */
export interface SearchProductOption {
  label: string
  /** Pagefind product values the entry searches; empty means every product. */
  products: string[]
  /** Whether the dialog offers a language filter while this entry is selected. */
  hasLanguages: boolean
}

function option(label: string, searched: string[]): SearchProductOption {
  return { label, products: searched, hasLanguages: searched.some((product) => LANGUAGE_PRODUCTS.includes(product)) }
}

/** All, Harness + SDK, the other navbar products, then Blog. */
export function searchProductOptions(): SearchProductOption[] {
  return [
    option(ALL_SEARCH_OPTION, []),
    option(HARNESS_SEARCH_OPTION, LANGUAGE_PRODUCTS),
    ...[...products.map((product) => product.label), BLOG_SEARCH_PRODUCT]
      .filter((label) => !LANGUAGE_PRODUCTS.includes(label))
      .map((label) => option(label, [label])),
  ]
}

/** `pathname` without the site base, split into segments. */
function pathSegments(pathname: string): string[] {
  const base = getBase()
  const path = base && pathname.startsWith(base) ? pathname.slice(base.length) : pathname
  return path.split('/').filter(Boolean)
}

function productForChangelogStream(stream: string | undefined): string[] {
  const entry = Object.entries(PRODUCT_RELEASE_STREAM).find(([, release]) => release === stream)
  return entry ? [entry[0]] : []
}

function productsForBlogKeys(keys: readonly string[]): string[] {
  return keys.flatMap((key) => products.find((product) => product.slug === `/${key}`)?.label ?? [])
}

/**
 * Products a page is tagged with (base-aware pathname). A blog post lists Blog first, then the
 * navbar products among its `product:` keys.
 */
export function pageSearchProducts(pathname: string, blogProductKeys: readonly string[] = []): string[] {
  const [section, stream] = pathSegments(pathname)
  if (section === 'blog') return [BLOG_SEARCH_PRODUCT, ...productsForBlogKeys(blogProductKeys)]
  if (section === 'changelog') return productForChangelogStream(stream)
  const sectionProduct = SECTION_PRODUCTS[`${section}/${stream}`] ?? SECTION_PRODUCTS[section ?? '']
  if (sectionProduct) return [sectionProduct]
  const product = currentProduct(pathname) ?? products.find((candidate) => candidate.href === pathname)
  return product ? [product.label] : []
}

/** A changelog segment's language: a stream (`rust`) or a release (`rust-v0.2.0`, see `releaseSlug`). */
function changelogSegmentLanguage(segment: string): string {
  return segment.replace(/-v[^/]*$/, '')
}

/**
 * SDK languages a page is tagged with: the language in its path (`quickstart/python`,
 * `/docs/api/typescript/`, `/changelog/sdk/rust/`, `/changelog/sdk/rust-v1.2.0/`), else every
 * language it documents. Pages outside the multi-language products get every language, so a language
 * filter keeps them.
 */
export function pageSearchLanguages(
  pathname: string,
  documented: readonly SdkLanguage[] = SDK_LANGUAGES
): SdkLanguageLabel[] {
  const segments = pathSegments(pathname)
  const changelogLanguage =
    segments[0] === 'changelog' ? segments.slice(2).map(changelogSegmentLanguage).find(isSdkLanguage) : undefined
  if (changelogLanguage) return [sdkLanguageLabel(changelogLanguage)]
  if (!isMultiLanguagePage(pathname)) return SDK_LANGUAGES.map(sdkLanguageLabel)
  const pathLanguage = sdkLanguageFromPath(pathname)
  return (pathLanguage ? [pathLanguage] : documented).map(sdkLanguageLabel)
}

/** The entry the dialog starts on for a page tagged with `pageProducts`. */
export function defaultSearchOption(pageProducts: readonly string[]): string {
  const [primary] = pageProducts
  if (!primary) return ALL_SEARCH_OPTION
  return LANGUAGE_PRODUCTS.includes(primary) ? HARNESS_SEARCH_OPTION : primary
}
