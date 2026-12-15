import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

// Top-level tables and images widen past the text column through CSS rules that cap them at
// calc(100cqw + 2 * var(--wide-grow)) (custom.css, BlogPostLayout.astro). Those rules have stopped
// matching twice without any test failing: when #6663 wrapped page bodies in
// [data-language-page-content], and from the start for docs images, whose selector asked for an img
// whose parent was both the <p> and the zoom control. These checks load each page's built CSS and
// assert that every top-level table and image on it is matched by a widening rule. They check
// matching only, not the cascade: a later or more specific rule that resets max-width still passes,
// so a green run doesn't prove an element renders wide.

const dist = (path: string) => new URL(`../dist/${path}`, import.meta.url)

function builtPage(route: string): Document {
  const document = new JSDOM(readFileSync(dist(`${route}/index.html`), 'utf8')).window.document
  // JSDOM does not fetch stylesheets, so inline the site's own ones.
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    const href = link.getAttribute('href') ?? ''
    const start = href.indexOf('_astro/')
    if (/^https?:/.test(href) || start < 0 || link.media === 'print') continue
    const style = document.createElement('style')
    style.textContent = readFileSync(dist(href.slice(start)), 'utf8')
    document.head.append(style)
  }
  return document
}

// Selectors of every rule that lets an element grow with --wide-grow.
function wideSelectors(document: Document): string[] {
  const selectors: string[] = []
  const walk = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if ('cssRules' in rule && !('selectorText' in rule)) walk((rule as CSSGroupingRule).cssRules)
      else if ('selectorText' in rule && /max-width:[^;]*var\(--wide-grow\)/.test(rule.cssText))
        selectors.push((rule as CSSStyleRule).selectorText)
    }
  }
  for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules)
  return selectors
}

function unwidened(document: Document, candidates: string): string[] {
  const selectors = wideSelectors(document)
  expect(selectors.length).toBeGreaterThan(0)
  const elements = Array.from(document.querySelectorAll(candidates))
  expect(elements.length).toBeGreaterThan(0)
  return elements
    .filter((element) => !selectors.some((selector) => element.matches(selector)))
    .map((element) => element.getAttribute('alt') ?? element.outerHTML.slice(0, 80))
}

const docsBody = ':is(.sl-markdown-content, .sl-markdown-content > [data-language-page-content])'

describe('wide tables and images', () => {
  it('widens docs images, including the ones image zoom wraps', () => {
    const page = builtPage('docs/user-guide/sdk/observability-evaluation/traces')

    expect(page.querySelector(`${docsBody} > p > starlight-image-zoom-zoomable > img`)).not.toBeNull()
    expect(unwidened(page, `${docsBody} > p > img, ${docsBody} > p > starlight-image-zoom-zoomable > img`)).toEqual([])
  })

  it('widens top-level docs tables', () => {
    const page = builtPage('docs/user-guide/sdk/observability-evaluation/traces')

    expect(unwidened(page, `${docsBody} > table:not(.not-content *)`)).toEqual([])
  })

  it('widens blog post images', () => {
    const page = builtPage('blog/introducing-harness-optimizer')
    const body = '.blog-post-content'

    expect(
      unwidened(
        page,
        `${body} > p > img, ${body} > p > starlight-image-zoom-zoomable > img, ${body} > starlight-image-zoom-zoomable > img, ${body} > img`
      )
    ).toEqual([])
  })
})
