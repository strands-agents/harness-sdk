import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

const STORAGE_KEY = 'strands-announcement-scroll'
const BANNER_HEIGHT = 36

const builtHtml = readFileSync(new URL('../dist/docs/user-guide/sdk/plugins/index.html', import.meta.url), 'utf8')
const builtDocument = new JSDOM(builtHtml).window.document
const builtBanner = builtDocument.querySelector<HTMLElement>('.page > .announcement')
const restoreScript = builtBanner?.nextElementSibling
const bannerKey = builtBanner?.dataset.key ?? ''

interface Load {
  stored?: string | null
  navigationType?: string
  hash?: string
  storageThrows?: boolean
}

/** Runs the banner's inline scroll script in a page holding just the banner. */
function load({ stored = null, navigationType = 'navigate', hash = '', storageThrows = false }: Load = {}) {
  const scrolls: [number, number][] = []
  const dom = new JSDOM(
    `<!doctype html><body><div class="page">${builtBanner?.outerHTML}<script>${restoreScript?.textContent}</script></div>`,
    {
      url: `https://example.test/docs/page/${hash}`,
      runScripts: 'dangerously',
      beforeParse(window) {
        let scrollY = 0
        Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', { get: () => BANNER_HEIGHT })
        window.HTMLElement.prototype.getBoundingClientRect = function () {
          return { top: -scrollY, bottom: BANNER_HEIGHT - scrollY } as DOMRect
        }
        Object.defineProperty(window, 'scrollY', { get: () => scrollY })
        window.scrollTo = ((x: number, y: number) => {
          scrolls.push([x, y])
          scrollY = y
        }) as typeof window.scrollTo
        window.performance.getEntriesByType = (() => [{ type: navigationType }]) as never
        if (stored !== null) window.sessionStorage.setItem(STORAGE_KEY, stored)
        if (storageThrows) {
          Object.defineProperty(window, 'sessionStorage', {
            get: () => {
              throw new Error('blocked')
            },
          })
        }
      },
    }
  )
  const { window } = dom
  const scrollTo = (y: number) => {
    window.scrollTo(0, y)
    window.dispatchEvent(new window.Event('scroll'))
  }
  const saved = () => JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? 'null')
  return { window, scrolls, scrollTo, saved, minHeight: () => window.document.documentElement.style.minHeight }
}

const storedHidden = (hidden: number, key = bannerKey) => JSON.stringify({ key, hidden })

describe('announcement banner scroll', () => {
  it('follows the banner in the built page', () => {
    expect(restoreScript?.tagName).toBe('SCRIPT')
    expect(restoreScript?.textContent).toContain(STORAGE_KEY)
    expect(bannerKey).not.toBe('')
  })

  it('opens a clicked page with the banner hidden as far as it was', () => {
    const page = load({ stored: storedHidden(BANNER_HEIGHT) })

    expect(page.scrolls).toEqual([[0, BANNER_HEIGHT]])
    // JSDOM reorders the calc() terms.
    expect(page.minHeight()).toMatch(
      new RegExp(`^calc\\((100vh \\+ ${BANNER_HEIGHT}px|${BANNER_HEIGHT}px \\+ 100vh)\\)$`)
    )
  })

  it('keeps a partly hidden banner partly hidden', () => {
    expect(load({ stored: storedHidden(20) }).scrolls).toEqual([[0, 20]])
  })

  it('never scrolls further than the banner is tall', () => {
    expect(load({ stored: storedHidden(500) }).scrolls).toEqual([[0, BANNER_HEIGHT]])
  })

  it.each([
    ['no saved state', { stored: null }],
    ['the banner was in view', { stored: storedHidden(0) }],
    ['a different announcement', { stored: storedHidden(BANNER_HEIGHT, 'an older announcement') }],
    ['a reload', { stored: storedHidden(BANNER_HEIGHT), navigationType: 'reload' }],
    ['back or forward', { stored: storedHidden(BANNER_HEIGHT), navigationType: 'back_forward' }],
    ['a #anchor link', { stored: storedHidden(BANNER_HEIGHT), hash: '#install' }],
    ['unreadable saved state', { stored: '{not json' }],
  ])('leaves the page at the top after %s', (_, options) => {
    const page = load(options)

    expect(page.scrolls).toEqual([])
    expect(page.minHeight()).toBe('')
  })

  it('does not throw when session storage is blocked', () => {
    expect(load({ storageThrows: true }).scrolls).toEqual([])
  })

  it('saves how much of the banner is out of view as the reader scrolls', () => {
    const page = load()
    expect(page.saved()).toEqual({ key: bannerKey, hidden: 0 })

    page.scrollTo(12)
    expect(page.saved()).toEqual({ key: bannerKey, hidden: 12 })

    page.scrollTo(900)
    expect(page.saved()).toEqual({ key: bannerKey, hidden: BANNER_HEIGHT })
  })

  it('drops the extra page height once the banner is back in view', () => {
    const page = load({ stored: storedHidden(BANNER_HEIGHT) })

    page.scrollTo(0)

    expect(page.minHeight()).toBe('')
    expect(page.saved()).toEqual({ key: bannerKey, hidden: 0 })
  })
})
