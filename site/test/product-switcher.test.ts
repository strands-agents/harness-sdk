import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import { products } from '../src/config/navbar'

function switcherFor(route: string): HTMLElement {
  const html = readFileSync(new URL(`../dist/${route}/index.html`, import.meta.url), 'utf8')
  const switcher = new JSDOM(html).window.document.querySelector<HTMLElement>('.product-switcher')
  if (!switcher) throw new Error(`Missing product switcher on ${route}`)
  return switcher
}

function menuLinks(switcher: HTMLElement): HTMLAnchorElement[] {
  return [...switcher.querySelectorAll<HTMLAnchorElement>('.product-switcher__item')]
}

describe('sidebar product switcher', () => {
  it("lists every product's docs home in navigation order, marking the current product", () => {
    const switcher = switcherFor('docs/user-guide/harness/configure/context-and-caching')
    const links = menuLinks(switcher)

    expect(links.map((a) => a.textContent?.trim())).toEqual(products.map((p) => p.slug))
    expect(links.map((a) => a.getAttribute('href'))).toEqual(products.map((p) => p.docsHref ?? p.href))
    expect(links.filter((a) => a.getAttribute('aria-current') === 'true').map((a) => a.textContent?.trim())).toEqual([
      '/harness',
    ])
  })

  it('keeps the slug itself linked to the product landing page', () => {
    const switcher = switcherFor('docs/user-guide/sdk')
    expect(switcher.querySelector('a.product-switcher__btn')?.getAttribute('href')).toBe('/harness-sdk/')
  })

  it('offers the menu on non-product sections with no product marked current', () => {
    const switcher = switcherFor('docs/contribute')
    const links = menuLinks(switcher)

    expect(switcher.querySelector('.product-switcher__slug')?.textContent?.trim()).toBe('/contribute')
    expect(links).toHaveLength(products.length)
    expect(links.some((a) => a.hasAttribute('aria-current'))).toBe(false)
  })
})
