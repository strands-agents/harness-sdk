/**
 * Browser-safe helpers for the site search dialog (SiteSearch.astro). Page tagging, which reads the
 * navigation config at build time, lives in search-facets.ts.
 */

/** The `<strands-search>` element that SiteSearch.astro defines. */
export interface StrandsSearchElement extends HTMLElement {
  open(): void
  /** Starts loading the search index; rejects when it can't load. */
  preload(): Promise<unknown>
}

declare global {
  interface HTMLElementTagNameMap {
    'strands-search': StrandsSearchElement
  }
}

/** Pagefind filter keys. Pages are tagged with them in SearchFacets.astro. */
export const PRODUCT_FILTER = 'product'
export const LANGUAGE_FILTER = 'language'

/** The filters chosen in the dialog. */
export interface SearchSelection {
  /** Selected products; empty means every product. */
  products: readonly string[]
  /** Selected SDK language label; undefined means every language. */
  language?: string | undefined
}

export type PagefindFilters = Record<string, string | { any: string[] }>

/**
 * Pagefind filters for a selection. The language applies only while a product with language-specific
 * pages is selected, since only those products have pages that differ by language.
 */
export function searchFilters(selection: SearchSelection, languageProducts: ReadonlySet<string>): PagefindFilters {
  const { products, language } = selection
  const filters: PagefindFilters = {}
  if (products.length > 0) filters[PRODUCT_FILTER] = { any: [...products] }
  if (language && products.some((product) => languageProducts.has(product))) filters[LANGUAGE_FILTER] = language
  return filters
}

/** A search's filters as `key:value` labels for analytics, e.g. `product:Box`. */
export function filterLabels(filters: PagefindFilters): string[] {
  return Object.entries(filters).flatMap(([key, value]) =>
    (typeof value === 'string' ? [value] : value.any).map((item) => `${key}:${item}`)
  )
}

/**
 * The status line for a finished search. It names the language filter whenever one is applied, since
 * the dialog picks it from the header toggle rather than the reader picking it here.
 */
export function searchSummary(summary: {
  term: string
  count: number
  unfilteredCount: number
  language?: string | undefined
}): string {
  const { term, count, unfilteredCount, language } = summary
  if (count > 0) return `${count} ${language ? `${language} ` : ''}${count === 1 ? 'result' : 'results'} for ${term}`
  if (unfilteredCount === 0) return `No results for ${term}`
  if (language) return `No ${language} results for ${term}. Choose All languages to search every language.`
  if (unfilteredCount > 0) return `No results in the selected filters. Choose All to see ${unfilteredCount}.`
  return `No results for ${term}`
}

/**
 * The `limit` sections with the most hits, in page order, as Pagefind's UI lists them. Pagefind also
 * returns the page itself and its title heading (`#_top`), which would repeat the title.
 */
export function resultSections<T extends { url: string; locations: readonly number[] }>(
  pageUrl: string,
  sections: readonly T[],
  limit: number
): T[] {
  const listed = sections.filter((section) => section.url !== pageUrl && !section.url.endsWith('#_top'))
  const top = new Set([...listed].sort((a, b) => b.locations.length - a.locations.length).slice(0, limit))
  return listed.filter((section) => top.has(section))
}

/**
 * Appends a Pagefind excerpt to `target`. Pagefind escapes page text and wraps matches in `<mark>`;
 * only those marks become elements, and everything else is decoded and added as text.
 */
export function appendExcerpt(target: Element, excerpt: string): void {
  const document = target.ownerDocument
  const decoder = document.createElement('textarea')
  excerpt.split(/<\/?mark>/).forEach((part, index) => {
    decoder.innerHTML = part
    const text = document.createTextNode(decoder.value)
    if (index % 2 === 0) {
      target.append(text)
      return
    }
    const mark = document.createElement('mark')
    mark.append(text)
    target.append(mark)
  })
}
