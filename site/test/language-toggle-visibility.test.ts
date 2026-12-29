import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { parse } from 'node-html-parser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_LANGUAGE_LABEL, LANGUAGE_STORAGE_KEY } from '../src/util/language-preference'
import { hasSdkLanguageTabs, languageToggleVisible, showLanguageToggle } from '../src/util/language-toggle-visibility'

const visibleToggles = (page: ReturnType<typeof parse>) => page.querySelectorAll('language-toggle:not([hidden])')

const builtPage = (path: string) => parse(readFileSync(new URL(`../dist${path}index.html`, import.meta.url), 'utf8'))

describe('showLanguageToggle', () => {
  it.each([
    '/',
    '/examples/',
    '/integrations/',
    '/harness/',
    '/harness-sdk/',
    '/shell/',
    '/evals/',
    '/docs/user-guide/sdk/quickstart/python/',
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
    '/stash/',
    '/docs/user-guide/box/',
    '/docs/user-guide/box/getting-started/',
    '/docs/user-guide/box/reference/python/',
    '/docs/user-guide/stash/',
    '/docs/user-guide/strands-decider/',
  ])('hides the toggle on %s', (path) => {
    expect(showLanguageToggle(path)).toBe(false)
  })

  it('matches paths with or without a trailing slash', () => {
    expect(showLanguageToggle('/faq')).toBe(false)
    expect(showLanguageToggle('/blog')).toBe(false)
  })

  it('does not treat a shared prefix as the same section', () => {
    expect(showLanguageToggle('/docs/user-guide/sdk-other/')).toBe(false)
    expect(showLanguageToggle('/examplesx/')).toBe(false)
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

  it.each([
    ['/docs/user-guide/box/reference/python/', null],
    ['/docs/user-guide/box/reference/python/', 'Python'],
    ['/docs/user-guide/box/reference/python/', 'TypeScript'],
    ['/docs/user-guide/box/reference/python/', 'Rust'],
    ['/blog/tags/rust/', null],
    ['/blog/tags/rust/', 'Python'],
    ['/blog/tags/rust/', 'TypeScript'],
    ['/blog/tags/typescript/', 'Rust'],
  ])('opens %s with %s stored, body visible and toggle hidden', (path, storedLanguage) => {
    const html = readFileSync(new URL(`../dist${path}index.html`, import.meta.url), 'utf8')
    const { window } = new JSDOM(html, { runScripts: 'outside-only', url: `https://example.test${path}` })
    const { document } = window
    const script = [...document.querySelectorAll('script')].find((candidate) =>
      candidate.textContent.includes('__strandsLanguageToggleInit')
    )

    expect(script).toBeDefined()
    if (storedLanguage) window.localStorage.setItem(LANGUAGE_STORAGE_KEY, storedLanguage)
    window.eval(script!.textContent)

    expect(document.querySelector('language-toggle:not([hidden])')).toBeNull()
    expect(document.querySelector('language-toggle[hidden]')).not.toBeNull()
    expect(document.querySelector('language-toggle')?.hasAttribute('data-page-language')).toBe(false)
    expect(document.documentElement.dataset.sdkLanguage).toBe((storedLanguage ?? DEFAULT_LANGUAGE_LABEL).toLowerCase())
    expect(document.documentElement.dataset.sdkLanguageAvailability).toBe('available')
    expect(document.querySelector('[data-route-language-support-for]')).toBeNull()
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe(storedLanguage)
    window.close()
  })

  it('keeps the toggle and the page language on SDK pages written for one language', () => {
    const page = builtPage('/docs/user-guide/sdk/quickstart/python/')
    expect(visibleToggles(page).length).toBeGreaterThan(0)
    expect(page.querySelector('language-toggle')?.getAttribute('data-page-language')).toBe('python')
  })

  it('keeps the toggle on the homepage', () => {
    expect(visibleToggles(builtPage('/')).length).toBeGreaterThan(0)
  })

  it('hides the toggle on the 404 page, which belongs to no product', () => {
    const page = parse(readFileSync(new URL('../dist/404.html', import.meta.url), 'utf8'))
    expect(page.querySelector('language-toggle')).not.toBeNull()
    expect(visibleToggles(page).length).toBe(0)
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

describe('languageToggleVisible', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('removes the site base once, even when the base is also a route prefix', () => {
    vi.stubEnv('BASE_URL', '/docs/')
    const locals = {} as App.Locals
    const visible = (path: string) => languageToggleVisible(new URL(`https://example.test${path}`), locals)
    expect(visible('/docs/docs/user-guide/sdk/quickstart/python/')).toBe(true)
    expect(visible('/docs/docs/user-guide/box/reference/python/')).toBe(false)
  })
})
