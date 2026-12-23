import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

function builtPage(route: string): Document {
  const html = readFileSync(new URL(`../dist/${route}index.html`, import.meta.url), 'utf8')
  return new JSDOM(html).window.document
}

describe('announcement banner', () => {
  const homepageBanner = builtPage('').querySelector('.announcement')

  it.each([
    '',
    'box/',
    'decider/',
    'docs/user-guide/sdk/',
    'blog/',
    'changelog/',
    'integrations/',
    'faq/',
    'examples/',
  ])('renders the homepage announcement once, above the navigation, on "%s"', (route) => {
    const page = builtPage(route)
    const inOrder = [...page.querySelectorAll('.announcement, .strands-nav')]

    expect(inOrder.map((element) => element.classList[0])).toEqual(['announcement', 'strands-nav'])
    expect(inOrder[0]?.outerHTML).toBe(homepageBanner?.outerHTML)
  })
})
