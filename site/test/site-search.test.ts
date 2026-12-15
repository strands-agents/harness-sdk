import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { appendExcerpt, clickProduct, filterLabels, resultSections, searchFilters } from '../src/util/site-search'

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

describe('clickProduct', () => {
  const order = ['Harness', 'Harness SDK', 'Box']

  it('selects only the clicked product', () => {
    expect(clickProduct(['Harness', 'Harness SDK'], 'Box', order, false)).toEqual(['Box'])
    expect(clickProduct(['Harness', 'Harness SDK'], 'Harness', order, false)).toEqual(['Harness'])
  })

  it('adds or removes the product with Shift, keeping filter order', () => {
    expect(clickProduct(['Box'], 'Harness', order, true)).toEqual(['Harness', 'Box'])
    expect(clickProduct(['Harness', 'Box'], 'Box', order, true)).toEqual(['Harness'])
  })
})

describe('resultSections', () => {
  it('drops the page itself and its title heading', () => {
    const page = '/docs/user-guide/box/guides/run-strands-harness/'
    const sections = [{ url: page }, { url: `${page}#_top` }, { url: `${page}#install` }]
    expect(resultSections(page, sections)).toEqual([{ url: `${page}#install` }])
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
})
