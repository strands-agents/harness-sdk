import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

function builtPage(route: string): Document {
  const html = readFileSync(new URL(`../dist/${route}index.html`, import.meta.url), 'utf8')
  return new JSDOM(html).window.document
}

function linkTargets(banner: Element | null): (string | null)[] {
  return [...(banner?.querySelectorAll('a') ?? [])].map((link) => link.getAttribute('href'))
}

describe('announcement banner', () => {
  const homepageTargets = linkTargets(builtPage('').querySelector('.announcement'))

  it('renders on the homepage', () => {
    expect(homepageTargets).not.toEqual([])
  })

  it.each(['docs/user-guide/sdk/', 'blog/', 'changelog/', 'integrations/', 'faq/', 'examples/'])(
    'repeats the homepage announcement on %s without adding it to the search index',
    (route) => {
      const banner = builtPage(route).querySelector('main > .announcement')

      expect(linkTargets(banner)).toEqual(homepageTargets)
      expect(banner?.hasAttribute('data-pagefind-ignore')).toBe(true)
    }
  )
})
