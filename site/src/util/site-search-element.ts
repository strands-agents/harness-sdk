/**
 * The `<strands-search>` element behind SiteSearch.astro. Pagefind is passed in, so tests can drive
 * the dialog with a fake index.
 */
import { normalizeSdkLanguage, sdkLanguageLabel } from '../config/languages'
import {
  appendExcerpt,
  filterLabels,
  resultSections,
  searchFilters,
  searchSummary,
  type PagefindFilters,
  type StrandsSearchElement,
} from './site-search'

export interface PagefindResultData {
  url: string
  excerpt: string
  meta: { title?: string }
  filters: Record<string, string[] | undefined>
  sub_results: { title: string; url: string; excerpt: string; locations: number[] }[]
}

export interface PagefindSearch {
  results: { data(): Promise<PagefindResultData> }[]
  unfilteredResultCount: number
  totalFilters: Record<string, Record<string, number> | undefined>
}

/** The parts of Pagefind's browser API the dialog uses. */
export interface Pagefind {
  search(term: string, options: { filters: PagefindFilters }): Promise<PagefindSearch>
  /** Resolves to null when a later call supersedes this one. */
  debouncedSearch(
    term: string,
    options: { filters: PagefindFilters },
    timeoutMs: number
  ): Promise<PagefindSearch | null>
}

export interface SiteSearchOptions {
  /** Loads the search index; rejects when it can't load. */
  loadPagefind: () => Promise<Pagefind>
  /** Message shown when the index can't load. */
  unavailableMessage: string
}

const PAGE_SIZE = 10
const SECTION_LIMIT = 3
const DEBOUNCE_MS = 150
export const LOAD_ERROR = 'Search could not load. Check your connection and try again.'

interface ProductOption {
  button: HTMLButtonElement
  label: string
  products: string[]
  hasLanguages: boolean
}

function readOption(button: HTMLButtonElement): ProductOption {
  return {
    button,
    label: button.dataset.searchOption!,
    products: JSON.parse(button.dataset.searchProducts!) as string[],
    hasLanguages: button.hasAttribute('data-has-languages'),
  }
}

/** An entry's count from Pagefind's facet counts, which ignore every filter; undefined for several products. */
function facetCount(option: ProductOption, search: PagefindSearch): number | undefined {
  if (option.products.length === 0) return search.unfilteredResultCount
  if (option.products.length === 1) return search.totalFilters.product?.[option.products[0]!] ?? 0
  return undefined
}

/** The next page's results that loaded and how many it tried; rejects only when none loaded. */
async function loadPage(search: PagefindSearch, start: number) {
  const settled = await Promise.allSettled(
    search.results.slice(start, start + PAGE_SIZE).map((result) => result.data())
  )
  const loaded = settled.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []))
  if (settled.length > 0 && loaded.length === 0) throw new Error('No results loaded')
  return { loaded, tried: settled.length }
}

function element<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className: string, text?: string) {
  const node = doc.createElement(tag)
  node.className = className
  if (text) node.textContent = text
  return node
}

function link(doc: Document, href: string, className: string, text: string) {
  const anchor = element(doc, 'a', className, text)
  anchor.href = href
  return anchor
}

function excerptParagraph(doc: Document, className: string, excerpt: string) {
  const paragraph = element(doc, 'p', className)
  appendExcerpt(paragraph, excerpt)
  return paragraph
}

function resultItem(doc: Document, data: PagefindResultData, products: string) {
  const item = element(doc, 'li', 'result')
  const title = element(doc, 'div', 'result-title')
  title.append(link(doc, data.url, 'result-link', data.meta.title ?? data.url))
  if (products) title.append(element(doc, 'span', 'result-products', products))
  item.append(title, excerptParagraph(doc, 'result-excerpt', data.excerpt))
  for (const section of resultSections(data.url, data.sub_results, SECTION_LIMIT)) {
    const entry = element(doc, 'div', 'result-section')
    entry.append(
      link(doc, section.url, 'result-link', section.title),
      excerptParagraph(doc, 'result-excerpt', section.excerpt)
    )
    item.append(entry)
  }
  return item
}

/** Defines `<strands-search>` in `win`, upgrading the element SiteSearch.astro rendered. */
export function defineSiteSearch(
  win: Window & typeof globalThis,
  { loadPagefind, unavailableMessage }: SiteSearchOptions
) {
  class StrandsSearch extends win.HTMLElement implements StrandsSearchElement {
    readonly #doc = this.ownerDocument
    readonly #dialog = this.querySelector('dialog')!
    readonly #input = this.querySelector<HTMLInputElement>('[data-search-input]')!
    readonly #clearButton = this.querySelector<HTMLButtonElement>('[data-search-clear]')!
    readonly #status = this.querySelector<HTMLElement>('[data-search-status]')!
    readonly #results = this.querySelector<HTMLElement>('[data-search-results]')!
    readonly #main = this.querySelector<HTMLElement>('[data-search-main]')!
    readonly #more = this.querySelector<HTMLButtonElement>('[data-search-more]')!
    readonly #options = [...this.querySelectorAll<HTMLButtonElement>('[data-search-option]')].map(readOption)
    readonly #languageGroup = this.querySelector<HTMLElement>('[data-search-languages]')!
    readonly #languageFilters = [...this.querySelectorAll<HTMLButtonElement>('[data-search-language]')]
    /** Product values in sidebar order, for each result's product line. */
    readonly #order = [...new Set(this.#options.flatMap((option) => option.products))]
    readonly #languageProducts = new Set(
      this.#options.flatMap((option) => (option.hasLanguages ? option.products : []))
    )
    #selected =
      this.#options.find((option) => option.button.getAttribute('aria-pressed') === 'true') ?? this.#options[0]!
    #language: string | undefined
    /** Set once the reader picks a language here; until then the dialog follows the site's language. */
    #languageChosen = false
    #pagefind: Promise<Pagefind> | undefined
    #pagefindReady = false
    #search: PagefindSearch | null = null
    #shown = 0
    #loadingMoreFor: number | undefined
    /** Bumped by every search, so a slower, older one never renders over a newer one. */
    #generation = 0

    connectedCallback() {
      this.#input.addEventListener('input', () => this.#run())
      for (const option of this.#options) option.button.addEventListener('click', () => this.#selectOption(option))
      for (const filter of this.#languageFilters) {
        filter.addEventListener('click', () => {
          this.#languageChosen = true
          const language = filter.dataset.searchLanguage || undefined
          this.#selectLanguage(language, language ?? 'All languages')
        })
      }
      this.#more.addEventListener('click', () => this.#showMore())
      this.querySelector('[data-search-close]')!.addEventListener('click', () => this.close())
      this.#clearButton.addEventListener('click', () => {
        this.#input.value = ''
        this.#input.focus()
        // An input event, as typing would fire, so listeners such as analytics see the clear.
        this.#input.dispatchEvent(new win.Event('input', { bubbles: true }))
      })
      // A click on the backdrop targets the dialog itself; following a result closes it too.
      this.#dialog.addEventListener('click', (event) => {
        if (event.target === this.#dialog || (event.target as Element).closest('a')) this.close()
      })
      this.#dialog.addEventListener('close', () => this.#doc.body.removeAttribute('data-search-open'))
      win.addEventListener('keydown', (event) => {
        if (!(event.metaKey || event.ctrlKey) || event.key !== 'k') return
        event.preventDefault()
        if (this.#dialog.open) this.close()
        else this.open()
      })
    }

    /** Starts loading the search index without opening the dialog. */
    preload(): Promise<Pagefind> {
      this.#pagefind ??= loadPagefind().then((pagefind) => {
        this.#pagefindReady = true
        return pagefind
      })
      return this.#pagefind
    }

    open() {
      this.preload().catch(() => {})
      if (!this.#languageChosen) this.#followSiteLanguage()
      // Lets the nav close its mobile menu first, which would otherwise leave the dialog inert.
      this.#doc.dispatchEvent(new win.CustomEvent('strands:search-open'))
      this.#dialog.showModal()
      this.#doc.body.setAttribute('data-search-open', '')
      this.#input.focus()
      this.#input.select()
    }

    close() {
      this.#dialog.close()
    }

    #selectOption(selected: ProductOption) {
      this.#selected = selected
      for (const option of this.#options) option.button.setAttribute('aria-pressed', String(option === selected))
      this.#languageGroup.hidden = !selected.hasLanguages
      this.#revealSelected()
      this.#run(selected.label)
    }

    /** Scrolls each phone filter row so its selected filter shows; the sidebar already shows them all. */
    #revealSelected() {
      for (const filter of this.#dialog.querySelectorAll('.search-filter[aria-pressed="true"]')) {
        filter.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }

    /** Selects the language the header's language toggle shows, if the page has one. */
    #followSiteLanguage() {
      const slug = normalizeSdkLanguage(this.#doc.documentElement.dataset.sdkLanguage ?? '')
      const language = slug && sdkLanguageLabel(slug)
      if (language !== this.#language) this.#selectLanguage(language)
    }

    /** `clicked` names the filter the reader clicked, when the change came from one. */
    #selectLanguage(language: string | undefined, clicked?: string) {
      this.#language = language
      for (const filter of this.#languageFilters) {
        filter.setAttribute('aria-pressed', String((filter.dataset.searchLanguage || undefined) === language))
      }
      this.#run(clicked)
    }

    /** Searches the current input; `clickedFilter` names the filter click that started it, if any. */
    async #run(clickedFilter?: string) {
      const generation = ++this.#generation
      const isCurrent = () => generation === this.#generation
      const term = this.#input.value.trim()
      this.#more.hidden = true
      const filtersShown = this.#dialog.hasAttribute('data-has-query')
      this.#dialog.toggleAttribute('data-has-query', term !== '')
      if (term && !filtersShown) this.#revealSelected()
      this.#clearButton.hidden = term === ''
      if (!term) return this.#clear()

      // Earlier results stay up, dimmed, until the new page replaces them in one step.
      this.#results.setAttribute('aria-busy', 'true')
      try {
        const pagefind = await this.#loadedPagefind()
        if (!pagefind || !isCurrent()) return
        if (!this.#search) this.#status.textContent = 'Searching…'
        const filters = searchFilters(
          { products: this.#selected.products, language: this.#language },
          this.#languageProducts
        )
        const search = await pagefind.debouncedSearch(term, { filters }, DEBOUNCE_MS)
        if (!search || !isCurrent()) return
        const page = await loadPage(search, 0)
        if (!isCurrent()) return

        this.#search = search
        this.#shown = 0
        this.#render(page)
        this.#showCounts(pagefind, term, search, isCurrent)
        this.#status.textContent = searchSummary({
          term,
          count: search.results.length,
          unfilteredCount: search.unfilteredResultCount,
          language: typeof filters.language === 'string' ? filters.language : undefined,
        })
        const detail = { term, resultCount: search.results.length, filters: filterLabels(filters), clickedFilter }
        this.#doc.dispatchEvent(new win.CustomEvent('strands:search', { detail }))
      } catch {
        if (isCurrent()) this.#fail()
      } finally {
        if (isCurrent()) this.#results.removeAttribute('aria-busy')
      }
    }

    async #showMore() {
      const generation = this.#generation
      const search = this.#search
      // Tracked per search rather than with `disabled`, which would drop keyboard focus from the button.
      if (!search || this.#loadingMoreFor === generation) return
      this.#loadingMoreFor = generation
      try {
        const page = await loadPage(search, this.#shown)
        if (generation === this.#generation) this.#render(page)
      } catch {
        // A failed Load more keeps the results already shown.
      } finally {
        if (this.#loadingMoreFor === generation) this.#loadingMoreFor = undefined
      }
    }

    /** Shows a page of results: the first page replaces the previous search's, later ones append. */
    #render({ loaded, tried }: { loaded: PagefindResultData[]; tried: number }) {
      const items = loaded.map((data) => resultItem(this.#doc, data, this.#productNames(data)))
      if (this.#shown === 0) {
        this.#main.scrollTop = 0
        this.#results.replaceChildren(...items)
      } else {
        this.#results.append(...items)
      }
      this.#shown += tried
      this.#more.hidden = this.#shown >= (this.#search?.results.length ?? 0)
    }

    #fail() {
      this.#results.removeAttribute('aria-busy')
      this.#search = null
      this.#shown = 0
      this.#results.replaceChildren()
      this.#more.hidden = true
      this.#status.textContent = LOAD_ERROR
    }

    /** The index, or undefined (with a message) when it can't load. */
    async #loadedPagefind(): Promise<Pagefind | undefined> {
      if (!this.#pagefindReady) this.#status.textContent = 'Loading search…'
      try {
        return await this.preload()
      } catch {
        this.#pagefind = undefined
        this.#status.textContent = unavailableMessage
        return undefined
      }
    }

    #productNames(data: PagefindResultData) {
      const tagged = data.filters.product ?? []
      return this.#order.filter((product) => tagged.includes(product)).join(' · ')
    }

    /**
     * Each entry's hit count: what selecting it would show. Counts from this search show at once;
     * entries that need a search of their own (Harness + SDK, or any entry with the language
     * applied) clear and fill in when it returns, or stay blank if it fails.
     */
    #showCounts(pagefind: Pagefind, term: string, search: PagefindSearch, isCurrent: () => boolean) {
      const language = this.#language
      for (const option of this.#options) {
        const count = this.#knownCount(option, search, language)
        this.#setCount(option.button, count)
        if (count !== undefined) continue
        const filters = searchFilters({ products: option.products, language }, this.#languageProducts)
        pagefind.search(term, { filters }).then(
          (result) => isCurrent() && this.#setCount(option.button, result.results.length),
          () => {}
        )
      }
    }

    /** An entry's count from this search alone, or undefined when it needs a search of its own. */
    #knownCount(option: ProductOption, search: PagefindSearch, language: string | undefined) {
      if (option === this.#selected) return search.results.length
      if (language && option.hasLanguages) return undefined
      return facetCount(option, search)
    }

    #setCount(filter: HTMLElement, count: number | undefined) {
      filter.querySelector('[data-search-count]')!.textContent = count === undefined ? '' : String(count)
      filter.toggleAttribute('data-empty', count === 0)
    }

    #clear() {
      this.#results.removeAttribute('aria-busy')
      this.#search = null
      this.#shown = 0
      this.#results.replaceChildren()
      this.#more.hidden = true
      this.#status.textContent = ''
      for (const option of this.#options) this.#setCount(option.button, undefined)
    }
  }

  win.customElements.define('strands-search', StrandsSearch)
}
