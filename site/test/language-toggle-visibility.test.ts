import { readFileSync } from 'node:fs'

import { parse } from 'node-html-parser'
import { describe, expect, it } from 'vitest'
import { hasSdkLanguageTabs, showLanguageToggle } from '../src/util/language-toggle-visibility'

const visibleToggles = (page: ReturnType<typeof parse>) => page.querySelectorAll('language-toggle:not([hidden])')

const builtPage = (path: string) => parse(readFileSync(new URL(`../dist${path}index.html`, import.meta.url), 'utf8'))

describe('showLanguageToggle', () => {
  it.each([
    '/',
    '/examples/',
    '/integrations/',
    '/harness/',
    '/harness-sdk/',
    '/docs/user-guide/quickstart/python/',
    '/docs/user-guide/shell/configuration/',
    '/docs/user-guide/evals-sdk/quickstart/',
    '/docs/api/typescript/Agent/',
  ])('shows the toggle on %s', (path) => {
    expect(showLanguageToggle(path)).toBe(true)
  })

  it.each([
    '/blog/',
    '/blog/introducing-strands-decider-v2/',
    '/blog/tags/box/',
    '/changelog/',
    '/changelog/sdk/python/v1.0.0/',
    '/careers/',
    '/faq/',
    '/frogs/',
    '/box/',
    '/decider/',
    '/shell/',
    '/stash/',
    '/evals/',
    '/docs/user-guide/box/',
    '/docs/user-guide/box/getting-started/',
    '/docs/user-guide/stash/',
    '/docs/labs/strands-decider/',
  ])('hides the toggle on %s', (path) => {
    expect(showLanguageToggle(path)).toBe(false)
  })

  it('matches paths with or without a trailing slash', () => {
    expect(showLanguageToggle('/faq')).toBe(false)
    expect(showLanguageToggle('/blog')).toBe(false)
  })

  it('does not treat a shared prefix as the same section', () => {
    expect(showLanguageToggle('/docs/user-guide/boxes/')).toBe(true)
    expect(showLanguageToggle('/shell/extra/')).toBe(true)
  })

  it('shows the toggle on single-language docs routes inside hidden sections', () => {
    expect(showLanguageToggle('/docs/user-guide/box/reference/python/')).toBe(true)
    expect(showLanguageToggle('/changelog/sdk/python/v1.0.0/')).toBe(false)
  })

  it('lets frontmatter override the path rules', () => {
    expect(showLanguageToggle('/docs/user-guide/box/', { languageToggle: true })).toBe(true)
    expect(showLanguageToggle('/docs/user-guide/sdk/', { languageToggle: false })).toBe(false)
    expect(showLanguageToggle('/docs/user-guide/box/', {})).toBe(false)
  })
})

describe('hasSdkLanguageTabs', () => {
  it('finds SDK language tabs in MDX source', () => {
    expect(hasSdkLanguageTabs('<Tabs>\n  <Tab label="Python">')).toBe(true)
    expect(hasSdkLanguageTabs("<Tab label='Rust'>")).toBe(true)
    expect(hasSdkLanguageTabs('<Tab label="Amazon Bedrock">')).toBe(false)
    expect(hasSdkLanguageTabs('Python and TypeScript')).toBe(false)
  })
})

describe('built pages', () => {
  it('hides the toggle on a blog post but keeps it in the page for the language script', () => {
    const html = readFileSync(new URL('../dist/blog/index.html', import.meta.url), 'utf8')
    const page = parse(html)
    expect(visibleToggles(page)).toHaveLength(0)
    expect(page.querySelectorAll('language-toggle[hidden]')).toHaveLength(1)
    expect(page.querySelectorAll('.strands-nav__lang, .mobile-menu__control-lang, .toc-lang')).toHaveLength(0)
    expect(html).toContain('__strandsLanguageToggleInit')
  })

  it('keeps the toggle on blog posts with SDK language tabs', () => {
    expect(visibleToggles(builtPage('/blog/introducing-strands-harness/')).length).toBeGreaterThan(0)
  })

  it('keeps the toggle on a Box page written for one SDK', () => {
    const page = builtPage('/docs/user-guide/box/reference/python/')
    expect(page.querySelector('language-toggle')?.getAttribute('data-page-language')).toBe('python')
  })

  it('drops the toggle on frontmatter opt-out pages', () => {
    expect(visibleToggles(builtPage('/docs/labs/'))).toHaveLength(0)
  })

  it('keeps the toggle in the header, collapsed header, and mobile menu on SDK docs', () => {
    const page = builtPage('/docs/user-guide/quickstart/')
    expect(page.querySelectorAll('.strands-nav__lang language-toggle')).toHaveLength(2)
    expect(page.querySelectorAll('.mobile-menu__control-lang language-toggle')).toHaveLength(1)
    // Astro writes hidden="false" on custom elements, which still hides them.
    expect(page.querySelectorAll('language-toggle[hidden]')).toHaveLength(0)
  })
})
