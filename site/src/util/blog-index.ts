/**
 * Pure selection, grouping and filter logic for the blog index. Kept free of
 * DOM access so the page script can import it and vitest can test it directly.
 */

const ALSO_NEW_WINDOW_DAYS = 30
const ALSO_NEW_MAX = 3
export const PAGE_SIZE = 6
export const SEARCH_PAGE_SIZE = 12

const DAY_MS = 86_400_000

/** Expects posts sorted newest first. */
export function splitFeatured<T>(posts: T[], dateOf: (post: T) => Date): { featured: T | undefined; alsoNew: T[] } {
  const [featured, ...others] = posts
  if (!featured) return { featured: undefined, alsoNew: [] }
  const cutoff = dateOf(featured).getTime() - ALSO_NEW_WINDOW_DAYS * DAY_MS
  const alsoNew = others.filter((post) => dateOf(post).getTime() >= cutoff).slice(0, ALSO_NEW_MAX)
  return { featured, alsoNew }
}

export function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7)
}

/** The latest year groups by month; earlier years, and any filtered view, group by year. */
export function groupKey(month: string, latestYear: string, byYear: boolean): string {
  const year = month.slice(0, 4)
  return !byYear && year === latestYear ? month : year
}

export function groupLabel(key: string): string {
  if (key.length === 4) return key
  return new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  })
}

const isMonthKey = (key: string | undefined) => key?.length === 7

/** How many items to show. A page finishes the month it ends in; year groups page freely. */
export function pageEnd(keys: string[], target: number): number {
  let end = Math.min(target, keys.length)
  while (end > 0 && end < keys.length && isMonthKey(keys[end]) && keys[end] === keys[end - 1]) end++
  return end
}

export function summarizeNames(names: string[]): string {
  const [first, ...others] = names
  if (!first) return ''
  return others.length > 0 ? `${first} +${others.length}` : first
}

export function postCountLabel(count: number): string {
  return `${count} post${count === 1 ? '' : 's'}`
}

export interface BlogFilterState {
  /** Empty string means every product. */
  product: string
  search: string
}

export interface BlogCardData {
  search: string
  products: string[]
}

export function matchesPost(card: BlogCardData, state: BlogFilterState): boolean {
  if (state.product && !card.products.includes(state.product)) return false
  const terms = state.search.toLowerCase().split(/\s+/).filter(Boolean)
  return terms.every((term) => card.search.includes(term))
}

/** Write the state into a query string, leaving unrelated parameters in place. */
export function stateToQuery(state: BlogFilterState, current = ''): string {
  const params = new URLSearchParams(current)
  params.delete('product')
  params.delete('q')
  if (state.product) params.set('product', state.product)
  if (state.search.trim()) params.set('q', state.search.trim())
  return params.toString()
}

/** Parse a query string into filter state, silently dropping unknown products. */
export function queryToState(query: string, knownProducts: Set<string>): BlogFilterState {
  const params = new URLSearchParams(query)
  const product = params.get('product') ?? ''
  return {
    product: knownProducts.has(product) ? product : '',
    search: (params.get('q') ?? '').trim(),
  }
}

interface NavProduct {
  label: string
  slug: string
  accent?: string
}

export interface BlogProductMeta {
  key: string
  label: string
  slug: string
  accent?: string | undefined
}

const BLOG_ONLY_PRODUCTS = new Map<string, { label: string; accent?: string }>([
  ['labs', { label: 'Labs', accent: 'blue' }],
  ['community', { label: 'Community' }],
])

const navKey = (product: NavProduct) => product.slug.replace(/^\//, '')

const titleCase = (key: string) =>
  key
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')

/** Keys without a nav or blog-only entry still resolve, so a new product needs no config. */
export function blogProductMeta(key: string, navProducts: NavProduct[]): BlogProductMeta {
  const nav = navProducts.find((product) => navKey(product) === key)
  if (nav) return { key, label: nav.label, slug: nav.slug, accent: nav.accent }
  const blogOnly = BLOG_ONLY_PRODUCTS.get(key)
  return { key, label: blogOnly?.label ?? titleCase(key), slug: `/${key}`, accent: blogOnly?.accent }
}

/** Nav order, then blog-only products, then new keys alphabetically. */
export function orderProductKeys(keys: Iterable<string>, navProducts: NavProduct[]): string[] {
  const present = new Set(keys)
  const known = [...navProducts.map(navKey), ...BLOG_ONLY_PRODUCTS.keys()].filter((key) => present.has(key))
  const added = [...present].filter((key) => !known.includes(key)).sort()
  return [...known, ...added]
}
