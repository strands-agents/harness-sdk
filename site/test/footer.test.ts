import { readFileSync } from 'node:fs'

import { getCollection } from 'astro:content'
import { JSDOM } from 'jsdom'
import { beforeAll, describe, expect, it } from 'vitest'

import { bindFooterLanguage, showFooterLanguage } from '../src/util/footer'
import { sampleGuidePath, sortSampleGuides, type SampleGuideEntry } from '../src/util/sample-guides'

const SITE_ORIGIN = 'https://strandsagents.com'
let sampleGuide: SampleGuideEntry | undefined

beforeAll(async () => {
  sampleGuide = sortSampleGuides(await getCollection('sampleGuides'))[0]
})

function builtPage(route: string): Document {
  const html = readFileSync(new URL(`../dist/${route}/index.html`, import.meta.url), 'utf8')
  return new JSDOM(html).window.document
}

function footerFor(route: string): HTMLElement {
  const footer = builtPage(route).querySelector<HTMLElement>('.site-footer')
  if (!footer) throw new Error(`Missing compact footer on ${route}`)
  return footer
}

function linkByText(root: ParentNode, text: string): HTMLAnchorElement {
  const link = [...root.querySelectorAll<HTMLAnchorElement>('a')].find(
    (candidate) => candidate.textContent?.trim() === text
  )
  if (!link) throw new Error(`Missing "${text}" link`)
  return link
}

function expectDocumentationIssue(link: HTMLAnchorElement, repository: string, pagePath: string): void {
  const href = new URL(link.href)
  expect(href.pathname).toBe(`/strands-agents/${repository}/issues/new`)

  const pageUrl = `${SITE_ORIGIN}/${pagePath}/`
  if (repository === 'harness-sdk') {
    expect(href.searchParams.get('template')).toBe('documentation_improvement.yml')
    expect(href.searchParams.get('documentation-section')).toBe(pageUrl)
  } else {
    expect(href.searchParams.get('body')).toContain(`Page: ${pageUrl}`)
  }
}

describe('compact docs footer output', () => {
  it('shows all SDK language streams and links to the SDK changelog and issue tracker', () => {
    const footer = footerFor('docs/user-guide/sdk')
    const releases = [...footer.querySelectorAll<HTMLElement>('.site-footer__release')]
    const byLanguage = Object.fromEntries(releases.map((release) => [release.dataset.releaseLang, release]))

    expect(Object.keys(byLanguage).sort()).toEqual(['Python', 'Rust', 'TypeScript'])
    expect(byLanguage.Python?.textContent?.trim()).toEqual(expect.stringMatching(/^SDK Python v\S+.+$/))
    expect(byLanguage.Rust?.textContent?.trim()).toEqual(expect.stringMatching(/^SDK Rust v\S+.+$/))
    expect(byLanguage.TypeScript?.textContent?.trim()).toEqual(expect.stringMatching(/^SDK TypeScript v\S+.+$/))
    expect(byLanguage.Python?.querySelector('a')?.getAttribute('href')).toMatch(/^\/changelog\/sdk\/python-v[^/]+\/$/)
    expect(byLanguage.Rust?.querySelector('a')?.getAttribute('href')).toMatch(/^\/changelog\/sdk\/rust-v[^/]+\/$/)
    expect(byLanguage.TypeScript?.querySelector('a')?.getAttribute('href')).toMatch(
      /^\/changelog\/sdk\/typescript-v[^/]+\/$/
    )
    expect(linkByText(footer, 'Changelog →').getAttribute('href')).toBe('/changelog/?sdk=sdk')
    expectDocumentationIssue(linkByText(footer, 'Open an issue'), 'harness-sdk', 'docs/user-guide/sdk')
  })

  it.each([
    ['Box', 'box'],
    ['Shell', 'shell'],
  ])('shows the single %s stream and links to its changelog and issue tracker', (label, slug) => {
    const footer = footerFor(`docs/user-guide/${slug}`)
    const releases = [...footer.querySelectorAll<HTMLElement>('.site-footer__release')]

    expect(releases).toHaveLength(1)
    expect(releases[0]?.hasAttribute('data-release-lang')).toBe(false)
    expect(releases[0]?.textContent?.trim()).toEqual(expect.stringMatching(new RegExp(`^${label} v\\S+.+$`)))
    expect(releases[0]?.querySelector('a')?.getAttribute('href')).toMatch(new RegExp(`^/changelog/${slug}/v[^/]+/$`))
    expect(linkByText(footer, 'Changelog →').getAttribute('href')).toBe(`/changelog/?sdk=${slug}`)
    expectDocumentationIssue(linkByText(footer, 'Open an issue'), slug, `docs/user-guide/${slug}`)
  })

  it('omits releases for Stash and links to its issue tracker', () => {
    const route = 'docs/user-guide/stash'
    const footer = footerFor(route)

    expect(footer.querySelector('.site-footer__release')).toBeNull()
    expectDocumentationIssue(linkByText(footer, 'Open an issue'), 'stash', route)
  })

  it('routes generated sample guides to the Samples issue tracker', () => {
    if (!sampleGuide) return
    const route = sampleGuidePath(sampleGuide).replace(/^\/|\/$/g, '')
    const footer = footerFor(route)

    expect(footer.querySelector('.site-footer__release')).toBeNull()
    expectDocumentationIssue(linkByText(footer, 'Open an issue'), 'samples', route)
  })

  it('omits releases on non-product docs and uses the site issue tracker', () => {
    const footer = footerFor('docs/contribute')

    expect(footer.querySelector('.site-footer__release')).toBeNull()
    expect(footer.querySelector('.site-footer__more')).toBeNull()
    expectDocumentationIssue(linkByText(footer, 'Open an issue'), 'harness-sdk', 'docs/contribute')
  })

  it('omits the release row on the changelog itself', () => {
    const footer = footerFor('changelog')

    expect(footer.querySelector('.site-footer__release')).toBeNull()
    expect(footer.querySelector('.site-footer__more')).toBeNull()
    expectDocumentationIssue(linkByText(footer, 'Open an issue'), 'harness-sdk', 'changelog')
  })
})

describe('showFooterLanguage', () => {
  it('shows only the preferred stream and responds when the preference changes', () => {
    const document = new JSDOM(`
      <footer class="site-footer">
        <span data-release-lang="Python"></span>
        <span data-release-lang="TypeScript"></span>
        <span data-release-lang="Rust"></span>
      </footer>
    `).window.document
    const python = document.querySelector<HTMLElement>('[data-release-lang="Python"]')!
    const typescript = document.querySelector<HTMLElement>('[data-release-lang="TypeScript"]')!
    const rust = document.querySelector<HTMLElement>('[data-release-lang="Rust"]')!

    showFooterLanguage(document, 'Python')
    expect(python.hidden).toBe(false)
    expect(typescript.hidden).toBe(true)
    expect(rust.hidden).toBe(true)

    showFooterLanguage(document, 'TypeScript')
    expect(python.hidden).toBe(true)
    expect(typescript.hidden).toBe(false)
    expect(rust.hidden).toBe(true)

    showFooterLanguage(document, 'Rust')
    expect(python.hidden).toBe(true)
    expect(typescript.hidden).toBe(true)
    expect(rust.hidden).toBe(false)
  })

  it('hides every stream when the preference has no matching release', () => {
    const document = new JSDOM(`
      <footer class="site-footer">
        <span data-release-lang="Python" hidden></span>
        <span data-release-lang="TypeScript" hidden></span>
      </footer>
    `).window.document

    showFooterLanguage(document, 'Java')

    expect([...document.querySelectorAll<HTMLElement>('[data-release-lang]')].every((release) => release.hidden)).toBe(
      true
    )
  })
})

describe('bindFooterLanguage', () => {
  it('follows the effective route language as well as preference changes', () => {
    const dom = new JSDOM(`
      <footer class="site-footer">
        <span data-release-lang="Python"></span>
        <span data-release-lang="TypeScript"></span>
      </footer>
    `)
    const { document } = dom.window
    const python = document.querySelector<HTMLElement>('[data-release-lang="Python"]')!
    const typescript = document.querySelector<HTMLElement>('[data-release-lang="TypeScript"]')!
    const unbind = bindFooterLanguage(document, dom.window, 'TypeScript')

    expect(python.hidden).toBe(true)
    expect(typescript.hidden).toBe(false)

    dom.window.dispatchEvent(new dom.window.CustomEvent('lang-effective-change', { detail: 'Rust' }))
    expect(python.hidden).toBe(true)
    expect(typescript.hidden).toBe(true)

    dom.window.dispatchEvent(new dom.window.CustomEvent('lang-change', { detail: 'Python' }))
    expect(python.hidden).toBe(false)
    expect(typescript.hidden).toBe(true)

    unbind()
  })
})
