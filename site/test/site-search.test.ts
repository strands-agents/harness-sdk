import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { appendExcerpt, filterLabels, resultSections, searchFilters, searchSummary } from '../src/util/site-search'

const languageProducts = new Set(['Harness', 'Harness SDK'])

describe('searchFilters', () => {
  it('searches everything when nothing is selected', () => {
    expect(searchFilters({ products: [], language: 'Python' }, languageProducts)).toEqual({})
  })

  it('matches any of the selected products', () => {
    expect(searchFilters({ products: ['Harness', 'Harness SDK'] }, languageProducts)).toEqual({
      product: { any: ['Harness', 'Harness SDK'] },
    })
  })

  it('applies the language only while a product with languages is selected', () => {
    expect(searchFilters({ products: ['Box', 'Harness SDK'], language: 'Rust' }, languageProducts)).toEqual({
      product: { any: ['Box', 'Harness SDK'] },
      language: 'Rust',
    })
    expect(searchFilters({ products: ['Box'], language: 'Rust' }, languageProducts)).toEqual({
      product: { any: ['Box'] },
    })
  })
})

describe('filterLabels', () => {
  it('lists each filter value as key:value', () => {
    expect(filterLabels({ product: { any: ['Harness', 'Harness SDK'] }, language: 'Python' })).toEqual([
      'product:Harness',
      'product:Harness SDK',
      'language:Python',
    ])
    expect(filterLabels({})).toEqual([])
  })
})

describe('searchSummary', () => {
  it('counts results, naming the language filter when one is applied', () => {
    expect(searchSummary({ term: 'agent', count: 1, unfilteredCount: 9 })).toBe('1 result for agent')
    expect(searchSummary({ term: 'ollama', count: 12, unfilteredCount: 90, language: 'TypeScript' })).toBe(
      '12 TypeScript results for ollama'
    )
  })

  it('names the language filter when it leaves nothing', () => {
    expect(searchSummary({ term: 'bedrock', count: 0, unfilteredCount: 12, language: 'TypeScript' })).toBe(
      'No TypeScript results for bedrock. Choose All languages to search every language.'
    )
  })

  it('points to All when only the product filter leaves nothing', () => {
    expect(searchSummary({ term: 'bedrock', count: 0, unfilteredCount: 12 })).toBe(
      'No results in the selected filters. Choose All to see 12.'
    )
    expect(searchSummary({ term: 'zzz', count: 0, unfilteredCount: 0 })).toBe('No results for zzz')
  })

  it("doesn't blame the language when nothing matches anywhere", () => {
    expect(searchSummary({ term: 'zzz', count: 0, unfilteredCount: 0, language: 'TypeScript' })).toBe(
      'No results for zzz'
    )
  })
})

describe('resultSections', () => {
  it('drops the page itself and its title heading', () => {
    const page = '/docs/user-guide/box/guides/run-strands-harness/'
    const sections = [
      { url: page, locations: [1, 2, 3] },
      { url: `${page}#_top`, locations: [1, 2] },
      { url: `${page}#install`, locations: [9] },
    ]
    expect(resultSections(page, sections, 3)).toEqual([{ url: `${page}#install`, locations: [9] }])
  })

  it('lists the sections with the most hits in page order', () => {
    const page = '/docs/user-guide/sdk/agent-loop/'
    const section = (id: string, hits: number) => ({
      url: `${page}#${id}`,
      locations: Array.from({ length: hits }, (_, i) => i),
    })
    const sections = [
      section('why', 1),
      section('loop', 4),
      section('tools', 2),
      section('code', 5),
      section('next', 3),
    ]
    expect(resultSections(page, sections, 3).map((s) => s.url.split('#')[1])).toEqual(['loop', 'code', 'next'])
  })
})

describe('appendExcerpt', () => {
  const document = new JSDOM('<p></p>').window.document

  function render(excerpt: string) {
    const target = document.createElement('p')
    appendExcerpt(target, excerpt)
    return target
  }

  it('keeps Pagefind highlights as mark elements', () => {
    const target = render('Use a <mark>policy</mark> to limit <mark>writes</mark>.')
    expect(target.innerHTML).toBe('Use a <mark>policy</mark> to limit <mark>writes</mark>.')
  })

  it('renders any other markup as text', () => {
    const target = render('&lt;img src=x onerror=alert(1)&gt; <mark>&lt;b&gt;</mark>')
    expect(target.querySelector('img, b')).toBeNull()
    expect(target.textContent).toBe('<img src=x onerror=alert(1)> <b>')
  })

  it('keeps unescaped markup outside highlights as text', () => {
    const target = render('<img src=x onerror=alert(1)> <mark>policy</mark>')
    expect(target.querySelector('img')).toBeNull()
    expect(target.textContent).toBe('<img src=x onerror=alert(1)> policy')
  })
})
