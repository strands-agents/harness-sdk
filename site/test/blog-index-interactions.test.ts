import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

const html = readFileSync(new URL('../dist/blog/index.html', import.meta.url), 'utf8')
const tagPageHtml = readFileSync(new URL('../dist/blog/tags/open-source/index.html', import.meta.url), 'utf8')
const sourceDocument = new JSDOM(html).window.document
const interactionScript =
  Array.from(sourceDocument.querySelectorAll<HTMLScriptElement>('script[type="module"]')).find((script) =>
    script.textContent.includes('data-blog-index')
  )?.textContent ?? ''

function loadPage(search = '', prepare?: (document: Document) => void) {
  const { window } = new JSDOM(html, {
    pretendToBeVisual: true,
    runScripts: 'outside-only',
    url: `https://example.test/blog/${search}`,
  })
  Object.defineProperty(window.Element.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  prepare?.(window.document)
  window.eval(interactionScript)

  const { document } = window
  const one = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!
  const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector))
  const click = (element: Element) => element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))

  return {
    window,
    root: one('[data-blog-index]'),
    cards: all('[data-blog-card]'),
    headings: all('[data-blog-heading]'),
    featured: one('[data-blog-featured]'),
    empty: one('[data-blog-empty]'),
    more: one('[data-blog-more]'),
    count: one('[data-blog-count]'),
    results: one('[data-blog-results]'),
    pill: (key: string) => one(`[data-blog-product="${key}"]`),
    visibleCards: () => all('[data-blog-card]').filter((card) => !card.hidden),
    click,
    search(query: string) {
      const input = one<HTMLInputElement>('[data-blog-search]')
      input.value = query
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    },
    showAll() {
      const more = one('[data-blog-more]')
      while (!more.hidden) click(more)
    },
  }
}

const products = (card: HTMLElement) => (card.dataset.products ?? '').split(' ')

describe('blog index interactions', () => {
  it('starts in the default view without repeating the featured posts', () => {
    const page = loadPage()

    expect(interactionScript).not.toBe('')
    expect(page.root.dataset.blogMode).toBe('default')
    expect(page.visibleCards().length).toBeGreaterThan(0)
    expect(page.visibleCards().some((card) => card.hasAttribute('data-in-featured'))).toBe(false)
    expect(page.pill('').getAttribute('aria-pressed')).toBe('true')
  })

  it('shows group headings without post counts', () => {
    const page = loadPage()

    expect(page.headings.length).toBeGreaterThan(0)
    for (const heading of page.headings) {
      expect(heading.textContent).not.toMatch(/\d+ posts?/)
    }
  })

  it('falls back to all posts for an unknown product in the URL', () => {
    for (const search of ['?product=toString', '?product=nope']) {
      const page = loadPage(search)

      expect(page.root.dataset.blogMode).toBe('default')
      expect(page.pill('').getAttribute('aria-pressed')).toBe('true')
    }
  })

  it('filters by product, lists the featured post under its pill, and toggles off', () => {
    const page = loadPage()
    const featuredCard = page.cards.find((card) => card.hasAttribute('data-in-featured'))!
    const key = products(featuredCard)[0]!

    page.click(page.pill(key))
    page.showAll()

    expect(page.root.dataset.blogMode).toBe('filtered')
    expect(page.featured.hidden).toBe(true)
    expect(page.visibleCards()).toContain(featuredCard)
    expect(page.visibleCards().every((card) => products(card).includes(key))).toBe(true)
    expect(page.window.location.search).toBe(`?product=${key}`)

    page.click(page.pill(key))

    expect(page.root.dataset.blogMode).toBe('default')
    expect(page.featured.hidden).toBe(false)
    expect(page.window.location.search).toBe('')
  })

  it('lists a multi-product post under each of its pills', () => {
    const page = loadPage()
    const multi = page.cards.find((card) => products(card).length > 1)!

    for (const key of products(multi)) {
      page.click(page.pill(key))
      page.showAll()
      expect(page.visibleCards()).toContain(multi)
      page.click(page.pill(key))
    }
  })

  it('shows only the empty message when nothing matches', () => {
    const page = loadPage()

    page.search('zzzzqqqq')

    expect(page.root.dataset.blogMode).toBe('search')
    expect(page.visibleCards()).toEqual([])
    expect(page.empty.hidden).toBe(false)
    expect(page.more.hidden).toBe(true)
    expect(page.count.textContent).toBe('')
    expect(page.headings.every((heading) => heading.hidden)).toBe(true)
  })

  it('matches search terms that are not adjacent', () => {
    const page = loadPage()
    const target = page.cards[page.cards.length - 1]!
    const words = (target.dataset.search ?? '').split(' ').filter((word) => /^[a-z]{4,}$/.test(word))

    page.search(`${words[words.length - 1]} ${words[0]}`)
    page.showAll()

    expect(page.visibleCards()).toContain(target)
    expect(page.results.textContent).toMatch(/^\d+ results? for "/)
  })

  it('keeps unrelated URL parameters', () => {
    const page = loadPage('?utm_source=test')
    const key = products(page.cards[0]!)[0]!

    expect(page.window.location.search).toBe('?utm_source=test')

    page.click(page.pill(key))

    expect(page.window.location.search).toBe(`?utm_source=test&product=${key}`)
  })

  it('moves focus to the first newly shown post after Show more', () => {
    const page = loadPage()
    const before = new Set(page.visibleCards())

    expect(page.more.hidden).toBe(false)
    page.click(page.more)

    const firstNew = page.visibleCards().find((card) => !before.has(card))
    expect(firstNew).toBeDefined()
    expect(page.window.document.activeElement).toBe(firstNew?.querySelector('a'))
  })

  it('pages in whole rows of six', () => {
    const page = loadPage()
    const listed = page.cards.filter((card) => !card.hasAttribute('data-in-featured')).length

    expect(page.visibleCards().length).toBe(Math.min(6, listed))

    page.click(page.more)

    expect(page.visibleCards().length).toBe(Math.min(12, listed))
  })

  it('heads the default view by month and a filtered view by year', () => {
    const page = loadPage()
    const shownKinds = () =>
      new Set(page.headings.filter((heading) => !heading.hidden).map((h) => h.dataset.blogHeading))

    expect(shownKinds().has('year')).toBe(false)
    expect(shownKinds().has('month')).toBe(true)

    page.click(page.pill(products(page.cards[0]!)[0]!))

    expect([...shownKinds()]).toEqual(['year'])
  })

  it('finds posts by tag', () => {
    const page = loadPage()
    const shelfLinks = Array.from(page.window.document.querySelectorAll('.blog-shelf-item')).map((link) =>
      link.getAttribute('href')
    )

    page.search('customer story')
    page.showAll()

    const found = page.visibleCards().map((card) => card.querySelector('a')?.getAttribute('href'))
    expect(shelfLinks.length).toBeGreaterThan(0)
    expect(found).toEqual(expect.arrayContaining(shelfLinks))
  })

  it('hides the empty message when every post is in the featured panel', () => {
    const page = loadPage('', (document) => {
      document.querySelectorAll('[data-blog-card]:not([data-in-featured])').forEach((card) => card.remove())
    })

    expect(page.visibleCards()).toEqual([])
    expect(page.featured.hidden).toBe(false)
    expect(page.empty.hidden).toBe(true)
  })

  it('announces search results in a level-two heading above the cards', () => {
    const page = loadPage()

    page.search('strands')

    expect(page.results.tagName).toBe('H2')
    expect(page.results.hidden).toBe(false)
  })
})

describe('blog index markup', () => {
  const { document } = new JSDOM(html).window

  it('colors each card by its first product', () => {
    const links = Array.from(document.querySelectorAll('[data-blog-card] a.blog-card'))

    expect(links.length).toBeGreaterThan(0)
    for (const link of links) {
      const firstSlug = link.querySelector('.blog-product-slug')
      expect(link.getAttribute('data-accent')).toBe(firstSlug?.getAttribute('data-accent') ?? null)
    }
  })

  it('names the featured post products once, where screen readers can reach them', () => {
    const featuredCard = document.querySelector<HTMLElement>('[data-blog-card][data-in-featured]')
    const severalProducts = (featuredCard?.dataset.products ?? '').split(' ').length > 1
    const cover = document.querySelector('.blog-featured-cover--generated')

    expect(cover).not.toBeNull()
    expect(document.querySelector('.blog-featured-body .blog-product-slug') !== null).toBe(severalProducts)
    expect(cover?.hasAttribute('aria-hidden')).toBe(severalProducts)
  })

  it('shows the also-new posts as ordinary cards under the featured box', () => {
    const cards = Array.from(document.querySelectorAll('[data-blog-featured] .blog-also-new a.blog-card'))

    expect(cards.length).toBeGreaterThan(0)
    expect(cards.length).toBeLessThanOrEqual(3)
    expect(cards.every((card) => card.querySelector('.blog-card-title, .blog-card-description') !== null)).toBe(true)
    expect(document.querySelector('.blog-featured .blog-card')).toBeNull()
    expect(document.querySelector('[data-blog-featured] [data-blog-card]')).toBeNull()
  })

  it('hides the search box and pills when scripts are disabled', () => {
    const noscript = Array.from(document.head.querySelectorAll('noscript')).map((element) => element.textContent)

    expect(noscript.some((content) => content?.includes('[data-blog-js-only]'))).toBe(true)
    expect(document.querySelector('.blog-search')?.hasAttribute('data-blog-js-only')).toBe(true)
    expect(document.querySelector('.blog-pills')?.hasAttribute('data-blog-js-only')).toBe(true)
  })

  it('keeps filter data off tag pages', () => {
    const tagPage = new JSDOM(tagPageHtml).window.document

    expect(tagPage.querySelectorAll('a.blog-card').length).toBeGreaterThan(0)
    expect(tagPage.querySelector('[data-search], [data-products], [data-in-featured]')).toBeNull()
  })
})
