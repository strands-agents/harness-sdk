import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import {
  defineSiteSearch,
  LOAD_ERROR,
  type Pagefind,
  type PagefindResultData,
  type PagefindSearch,
} from '../src/util/site-search-element'
import type { PagefindFilters } from '../src/util/site-search'

interface FakePage {
  url: string
  product: string
  language: string[]
}

const ALL_LANGUAGES = ['Python', 'TypeScript', 'Rust']
const PAGES: FakePage[] = [
  ...Array.from({ length: 14 }, (_, i) => ({
    url: `/docs/user-guide/sdk/p${i}/`,
    product: 'Harness SDK',
    language: ['Python'],
  })),
  ...Array.from({ length: 4 }, (_, i) => ({
    url: `/docs/api/typescript/t${i}/`,
    product: 'Harness SDK',
    language: ['TypeScript'],
  })),
  ...Array.from({ length: 3 }, (_, i) => ({
    url: `/docs/user-guide/harness/h${i}/`,
    product: 'Harness',
    language: ALL_LANGUAGES,
  })),
  ...Array.from({ length: 5 }, (_, i) => ({
    url: `/docs/user-guide/box/b${i}/`,
    product: 'Box',
    language: ALL_LANGUAGES,
  })),
]

function matches(page: FakePage, filters: PagefindFilters) {
  const product = filters.product
  const language = filters.language
  const productOk = !product || (typeof product === 'string' ? [product] : product.any).includes(page.product)
  const languageOk = typeof language !== 'string' || page.language.includes(language)
  return productOk && languageOk
}

/** Runs before a result's data loads: await to delay it, throw to fail it. */
type BeforeData = (index: number) => Promise<void> | void

/** A Pagefind search over PAGES: every page matches the term; facet counts ignore the filters, as Pagefind's do. */
function fakeSearch(term: string, filters: PagefindFilters, beforeData?: BeforeData): PagefindSearch {
  const totals: Record<string, number> = {}
  for (const page of PAGES) totals[page.product] = (totals[page.product] ?? 0) + 1
  const data = (page: FakePage): PagefindResultData => ({
    url: page.url,
    excerpt: `${term} on <mark>${page.url}</mark>`,
    meta: { title: `${term} ${page.url}` },
    filters: { product: [page.product], language: page.language },
    sub_results: [],
  })
  return {
    results: PAGES.filter((page) => matches(page, filters)).map((page, index) => ({
      data: async () => {
        await beforeData?.(index)
        return data(page)
      },
    })),
    unfilteredResultCount: PAGES.length,
    totalFilters: { product: totals },
  }
}

interface Call {
  term: string
  filters: PagefindFilters
  /** Answers the search; `beforeData` can delay or fail each result's data. */
  answer: (beforeData?: BeforeData) => void
  fail: () => void
}

function fakePagefind({ failCounts = false, countGate }: { failCounts?: boolean; countGate?: Promise<void> } = {}) {
  const calls: Call[] = []
  const pagefind: Pagefind = {
    debouncedSearch: (term, { filters }) =>
      new Promise((resolve, reject) => {
        calls.push({
          term,
          filters,
          answer: (beforeData) => resolve(fakeSearch(term, filters, beforeData)),
          fail: () => reject(new Error('fetch failed')),
        })
      }),
    search: async (term, { filters }) => {
      await countGate
      if (failCounts) throw new Error('fetch failed')
      return fakeSearch(term, filters)
    },
  }
  return { pagefind, calls }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function openDialog(
  path: string,
  { language, ...fakeOptions }: { language?: string; failCounts?: boolean; countGate?: Promise<void> } = {}
) {
  const html = readFileSync(new URL(`../dist${path}index.html`, import.meta.url), 'utf8')
  const { window } = new JSDOM(html, {
    pretendToBeVisual: true,
    runScripts: 'outside-only',
    url: `https://example.test${path}`,
  })
  const { document } = window
  window.HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true
  }
  window.HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false
  }
  const revealed: string[] = []
  const searches: { term: string; clickedFilter?: string }[] = []
  document.addEventListener('strands:search', (event) => searches.push((event as CustomEvent).detail))
  window.Element.prototype.scrollIntoView = function (this: HTMLElement) {
    revealed.push(this.dataset.searchOption ?? this.dataset.searchLanguage ?? '')
  }
  if (language) document.documentElement.dataset.sdkLanguage = language
  const fake = fakePagefind(fakeOptions)
  defineSiteSearch(window as unknown as Window & typeof globalThis, {
    loadPagefind: async () => fake.pagefind,
    unavailableMessage: LOAD_ERROR,
  })
  document.querySelector('strands-search')!.open()

  const one = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!
  const input = one<HTMLInputElement>('[data-search-input]')
  return {
    ...fake,
    revealed,
    searches,
    one,
    type: async (term: string) => {
      input.value = term
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
      await settle()
    },
    click: async (selector: string) => {
      one(selector).click()
      await settle()
    },
    status: () => one('[data-search-status]').textContent,
    results: () => Array.from(document.querySelectorAll('.result-title .result-link')).map((link) => link.textContent),
    selected: () =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-search-option][aria-pressed="true"]')).map(
        (option) => option.dataset.searchOption
      ),
    count: (option: string) => one(`[data-search-option="${option}"] [data-search-count]`).textContent,
    languageGroupHidden: () => one('[data-search-languages]').hidden,
    pressedLanguage: () => one<HTMLElement>('[data-search-language][aria-pressed="true"]').dataset.searchLanguage,
    dialogOpen: () => one<HTMLDialogElement>('strands-search dialog').open,
    moreHidden: () => one('[data-search-more]').hidden,
  }
}

describe('site search dialog', () => {
  it('opens on the page entry and the header language', async () => {
    const dialog = openDialog('/docs/user-guide/sdk/tools/', { language: 'python' })
    await settle()
    expect(dialog.dialogOpen()).toBe(true)
    expect(dialog.selected()).toEqual(['Harness + SDK'])
    expect(dialog.languageGroupHidden()).toBe(false)
    expect(dialog.pressedLanguage()).toBe('Python')
  })

  it('searches with the selected filters and shows the first page with counts', async () => {
    const dialog = openDialog('/docs/user-guide/sdk/tools/', { language: 'python' })
    await dialog.type('agent')
    expect(dialog.calls.at(-1)!.filters).toEqual({ product: { any: ['Harness', 'Harness SDK'] }, language: 'Python' })
    dialog.calls.at(-1)!.answer()
    await settle()
    expect(dialog.results()).toHaveLength(10)
    expect(dialog.status()).toBe('17 Python results for agent')
    expect(dialog.count('Harness + SDK')).toBe('17')
    expect(dialog.count('Box')).toBe('5')
    expect(dialog.count('All')).toBe(String(PAGES.length))
    expect(dialog.moreHidden()).toBe(false)
  })

  it('never lets a slower, older search replace a newer one', async () => {
    const dialog = openDialog('/docs/user-guide/sdk/tools/')
    await dialog.type('old')
    await dialog.type('new')
    const [older, newer] = dialog.calls.slice(-2)
    newer!.answer()
    await settle()
    older!.answer()
    await settle()
    expect(dialog.status()).toBe('21 results for new')
    expect(dialog.results().every((title) => title!.startsWith('new '))).toBe(true)
  })

  it('drops an older search whose results load after a newer search starts', async () => {
    const dialog = openDialog('/docs/user-guide/sdk/tools/')
    let release = () => {}
    await dialog.type('old')
    const gate = new Promise<void>((resolve) => (release = resolve))
    dialog.calls.at(-1)!.answer(() => gate)
    await settle()
    await dialog.type('new')
    dialog.calls.at(-1)!.answer()
    await settle()
    release()
    await settle()
    expect(dialog.status()).toBe('21 results for new')
    expect(dialog.results().every((title) => title!.startsWith('new '))).toBe(true)
  })

  it('scrolls the selected filters into view once the filters show', async () => {
    const dialog = openDialog('/docs/user-guide/sdk/tools/', { language: 'python' })
    await settle()
    expect(dialog.revealed).toEqual([])
    await dialog.type('agent')
    await dialog.type('agents')
    expect(dialog.revealed).toEqual(['Harness + SDK', 'Python'])
  })

  it('names the clicked filter in the search event, for analytics', async () => {
    const dialog = openDialog('/docs/user-guide/sdk/tools/', { language: 'python' })
    await dialog.type('agent')
    dialog.calls.at(-1)!.answer()
    await settle()
    await dialog.click('[data-search-language=""]')
    dialog.calls.at(-1)!.answer()
    await settle()
    await dialog.click('[data-search-option="Box"]')
    dialog.calls.at(-1)!.answer()
    await settle()
    expect(dialog.searches.map((search) => search.clickedFilter)).toEqual([undefined, 'All languages', 'Box'])
  })

  it('selects only the clicked product and hides the language group', async () => {
    const dialog = openDialog('/docs/user-guide/sdk/tools/', { language: 'python' })
    await dialog.type('agent')
    dialog.calls.at(-1)!.answer()
    await settle()
    await dialog.click('[data-search-option="Box"]')
    expect(dialog.selected()).toEqual(['Box'])
    expect(dialog.languageGroupHidden()).toBe(true)
    expect(dialog.calls.at(-1)!.filters).toEqual({ product: { any: ['Box'] } })
  })

  it('loads one more page per click, ignoring clicks while one is loading', async () => {
    const dialog = openDialog('/')
    await dialog.type('agent')
    dialog.calls.at(-1)!.answer()
    await settle()
    const more = dialog.one('[data-search-more]')
    more.click()
    more.click()
    await settle()
    expect(dialog.results()).toHaveLength(20)
  })

  it('leaves only a failed count blank', async () => {
    const dialog = openDialog('/', { failCounts: true })
    await dialog.type('agent')
    dialog.calls.at(-1)!.answer()
    await settle()
    expect(dialog.count('Harness + SDK')).toBe('')
    expect(dialog.count('Box')).toBe('5')
    expect(dialog.count('All')).toBe(String(PAGES.length))
  })

  it('clears results and counts when the query is cleared', async () => {
    const dialog = openDialog('/')
    await dialog.type('agent')
    dialog.calls.at(-1)!.answer()
    await settle()
    await dialog.click('[data-search-clear]')
    expect(dialog.results()).toEqual([])
    expect(dialog.status()).toBe('')
    expect(dialog.count('Box')).toBe('')
  })

  it('shows the results that loaded when one fails', async () => {
    const dialog = openDialog('/')
    await dialog.type('agent')
    dialog.calls.at(-1)!.answer((index) => {
      if (index === 0) throw new Error('fetch failed')
    })
    await settle()
    expect(dialog.results()).toHaveLength(9)
    expect(dialog.status()).toBe(`${PAGES.length} results for agent`)
  })

  it('keeps the shown results when Load more fails', async () => {
    const dialog = openDialog('/')
    await dialog.type('agent')
    dialog.calls.at(-1)!.answer((index) => {
      if (index >= 10) throw new Error('fetch failed')
    })
    await settle()
    await dialog.click('[data-search-more]')
    expect(dialog.results()).toHaveLength(10)
    expect(dialog.status()).toBe(`${PAGES.length} results for agent`)
    expect(dialog.moreHidden()).toBe(false)
  })

  it('loads more for a new search while an older search is still loading more', async () => {
    const dialog = openDialog('/')
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    await dialog.type('old')
    dialog.calls.at(-1)!.answer((index) => (index >= 10 ? gate : undefined))
    await settle()
    await dialog.click('[data-search-more]')
    await dialog.type('new')
    dialog.calls.at(-1)!.answer()
    await settle()
    await dialog.click('[data-search-more]')
    release()
    await settle()
    expect(dialog.results()).toHaveLength(20)
    expect(dialog.results().every((title) => title!.startsWith('new '))).toBe(true)
  })

  it('drops counts that return after the query is cleared', async () => {
    let release = () => {}
    const countGate = new Promise<void>((resolve) => (release = resolve))
    const dialog = openDialog('/', { countGate })
    await dialog.type('agent')
    dialog.calls.at(-1)!.answer()
    await settle()
    await dialog.click('[data-search-clear]')
    release()
    await settle()
    expect(dialog.count('Harness + SDK')).toBe('')
  })

  it('shows the load error when a search fails', async () => {
    const dialog = openDialog('/')
    await dialog.type('agent')
    dialog.calls.at(-1)!.fail()
    await settle()
    expect(dialog.status()).toBe(LOAD_ERROR)
    expect(dialog.results()).toEqual([])
  })
})
