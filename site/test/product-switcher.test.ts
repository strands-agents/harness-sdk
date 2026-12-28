import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import { products } from '../src/config/navbar'

const builtHtml = (route: string) => readFileSync(new URL(`../dist/${route}/index.html`, import.meta.url), 'utf8')

function switcherFor(route: string): HTMLElement {
  const switcher = new JSDOM(builtHtml(route)).window.document.querySelector<HTMLElement>('.product-switcher')
  if (!switcher) throw new Error(`Missing product switcher on ${route}`)
  return switcher
}

const menuShape = (switcher: HTMLElement) =>
  [...switcher.querySelectorAll<HTMLAnchorElement>('.product-switcher__item')].map((a) => ({
    slug: a.textContent?.trim(),
    href: a.getAttribute('href'),
    current: a.getAttribute('aria-current'),
  }))

const expectedShape = (currentSlug?: string) =>
  products.map((p) => ({ slug: p.slug, href: p.docsHref ?? p.href, current: p.slug === currentSlug ? 'true' : null }))

function loadInteractivePage(route: string) {
  const html = builtHtml(route)
  const script =
    [...new JSDOM(html).window.document.querySelectorAll<HTMLScriptElement>('script[type="module"]')].find((s) =>
      s.textContent.includes('.product-switcher__menu')
    )?.textContent ?? ''
  const { window } = new JSDOM(html, { pretendToBeVisual: true, runScripts: 'outside-only' })
  window.eval(script)
  const menu = window.document.querySelector<HTMLDetailsElement>('.product-switcher__menu')
  if (!script || !menu) throw new Error(`Missing product switcher script or menu on ${route}`)
  return { window, menu, summary: menu.querySelector('summary') as HTMLElement }
}

const pressEscape = (window: JSDOM['window'], target: EventTarget) =>
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

describe('sidebar product switcher', () => {
  it("lists every product's docs home in navigation order, marking the current product", () => {
    expect(menuShape(switcherFor('docs/user-guide/harness/configure/context-and-caching'))).toEqual(
      expectedShape('/harness')
    )
  })

  it('keeps the slug itself linked to the product landing page', () => {
    const switcher = switcherFor('docs/user-guide/sdk')
    expect(switcher.querySelector('a.product-switcher__btn')?.getAttribute('href')).toBe('/harness-sdk/')
  })

  it('offers the menu on non-product sections with no product marked current', () => {
    const switcher = switcherFor('docs/contribute')
    expect(switcher.querySelector('.product-switcher__slug')?.textContent?.trim()).toBe('/contribute')
    expect(menuShape(switcher)).toEqual(expectedShape())
  })
})

describe('sidebar product switcher interactions', () => {
  const route = 'docs/user-guide/harness/configure/context-and-caching'

  it('closes on a click outside the menu but not inside it', () => {
    const { window, menu } = loadInteractivePage(route)
    menu.open = true

    menu.querySelector('ul')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    expect(menu.open).toBe(true)

    window.document.body.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    expect(menu.open).toBe(false)
  })

  it('closes on Esc and returns focus to the caret when focus was in the menu', () => {
    const { window, menu, summary } = loadInteractivePage(route)
    menu.open = true
    const item = menu.querySelector<HTMLAnchorElement>('.product-switcher__item')
    item?.focus()

    pressEscape(window, item as HTMLElement)

    expect(menu.open).toBe(false)
    expect(window.document.activeElement).toBe(summary)
  })

  it('closes on Esc without taking focus from elsewhere in the sidebar', () => {
    const { window, menu } = loadInteractivePage(route)
    menu.open = true
    const search = window.document.querySelector<HTMLInputElement>('[data-sidebar-search]')
    search?.focus()

    pressEscape(window, search as HTMLElement)

    expect(menu.open).toBe(false)
    expect(window.document.activeElement).toBe(search)
  })
})
