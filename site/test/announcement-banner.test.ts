import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

function banners(route: string): Element[] {
  const html = readFileSync(new URL(`../dist/${route}index.html`, import.meta.url), 'utf8')
  return [...new JSDOM(html).window.document.querySelectorAll('.announcement')]
}

describe('announcement banner', () => {
  const [homepageBanner] = banners('')

  it.each([
    ['', 'BODY'],
    ['box/', 'BODY'],
    ['decider/', 'BODY'],
    ['docs/user-guide/sdk/', 'MAIN'],
    ['blog/', 'MAIN'],
    ['changelog/', 'MAIN'],
    ['integrations/', 'MAIN'],
    ['faq/', 'MAIN'],
    ['examples/', 'MAIN'],
  ])('renders the homepage announcement once on "%s", directly in <%s>', (route, parent) => {
    const found = banners(route)

    expect(found).toHaveLength(1)
    expect(found[0]?.parentElement?.tagName).toBe(parent)
    expect(found[0]?.outerHTML).toBe(homepageBanner?.outerHTML)
    expect(found[0]?.hasAttribute('data-pagefind-ignore')).toBe(true)
  })
})
