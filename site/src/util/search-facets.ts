/**
 * Search facets: which product and SDK languages each indexed page is tagged with, and which products
 * the search dialog offers. Products come from the navbar config, so a new product needs no change here.
 */
import { PRODUCT_RELEASE_STREAM } from '../config/changelog'
import {
  SDK_LANGUAGES,
  isSdkLanguage,
  sdkLanguageFromPath,
  sdkLanguageLabel,
  type SdkLanguage,
  type SdkLanguageLabel,
} from '../config/languages'
import { products } from '../config/navbar'
import { currentProduct } from './current-product'
import { getBase } from './links'

/** Search-only product for blog posts and the blog index. */
export const BLOG_SEARCH_PRODUCT = 'Blog'

/** Products whose pages differ by SDK language. Searching either selects both by default. */
const LANGUAGE_PRODUCTS = ['Harness', 'Harness SDK']

export interface SearchProductOption {
  label: string
  /** Whether the dialog offers a language filter while this product is selected. */
  hasLanguages: boolean
}

export function searchProductOptions(): SearchProductOption[] {
  return [...products.map((product) => product.label), BLOG_SEARCH_PRODUCT].map((label) => ({
    label,
    hasLanguages: LANGUAGE_PRODUCTS.includes(label),
  }))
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
  const product = currentProduct(pathname) ?? products.find((candidate) => candidate.href === pathname)
  return product ? [product.label] : []
}

/**
 * SDK languages a page is tagged with: the language in its path (`quickstart/python`,
 * `/docs/api/typescript/`, `/changelog/sdk/rust/`), else every language it documents. Pages that
 * don't vary by language get every language, so a language filter keeps them.
 */
export function pageSearchLanguages(
  pathname: string,
  documented: readonly SdkLanguage[] = SDK_LANGUAGES
): SdkLanguageLabel[] {
  const segments = pathSegments(pathname)
  const changelogLanguage = segments[0] === 'changelog' ? segments.slice(2).find(isSdkLanguage) : undefined
  const pathLanguage = changelogLanguage ?? sdkLanguageFromPath(pathname)
  return (pathLanguage ? [pathLanguage] : documented).map(sdkLanguageLabel)
}

/** Products the dialog starts with selected on a page tagged with `pageProducts`. */
export function defaultSearchProducts(pageProducts: readonly string[]): string[] {
  const [primary] = pageProducts
  if (!primary) return []
  return LANGUAGE_PRODUCTS.includes(primary) ? [...LANGUAGE_PRODUCTS] : [primary]
}
