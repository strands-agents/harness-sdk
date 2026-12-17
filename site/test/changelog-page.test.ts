import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import { forwardToLanguagePage, initChangelogPage } from '../src/util/changelog-page'
import { LANGUAGE_STORAGE_KEY } from '../src/util/language-preference'

interface PageOptions {
  hash?: string
  search?: string
  language?: string
  sheet?: boolean
}

function builtHtml(route: string): string {
  return readFileSync(new URL(`../dist/${route}index.html`, import.meta.url), 'utf8')
}

function builtPage(route: string): Document {
  return new JSDOM(builtHtml(route)).window.document
}

function pageWindow(route: string, { hash = '', search = '', language, sheet = false }: PageOptions) {
  const dom = new JSDOM(builtHtml(route), {
    url: `https://strandsagents.com/${route}${search}${hash}`,
    pretendToBeVisual: true,
  })
  const win = dom.window as unknown as Window & typeof globalThis
  if (language) win.localStorage.setItem(LANGUAGE_STORAGE_KEY, language)
  win.matchMedia = ((query: string) => ({ matches: sheet, media: query })) as typeof win.matchMedia
  win.HTMLElement.prototype.scrollIntoView = function () {}
  const replaced: string[] = []
  const navigate = (url: string) => void replaced.push(url)
  return { win, replaced, navigate }
}

// A built stream page with its controller running and the browser APIs JSDOM lacks stubbed.
function openPage(route: string, options: PageOptions = {}) {
  const { win, replaced, navigate } = pageWindow(route, options)
  initChangelogPage(win, navigate)
  const doc = win.document
  const shown = () => [...doc.querySelectorAll<HTMLElement>('.cl-version')].filter((v) => !v.hidden)
  const click = (selector: string) => doc.querySelector<HTMLElement>(selector)!.click()
  const key = (k: string, init: KeyboardEventInit = {}) =>
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true, ...init }))
  return { win, doc, shown, click, key, replaced }
}

const sidebarLinks = (doc: Document) =>
  [...doc.querySelectorAll<HTMLAnchorElement>('.sidebar-content a')]
    .filter((a) => !a.closest('.product-switcher'))
    .map((a) => a.textContent?.trim())

describe('changelog overview', () => {
  it('links every stream with its latest version from a card', () => {
    const doc = builtPage('changelog/')
    const cards = [...doc.querySelectorAll<HTMLAnchorElement>('.cl-overview a')]
    const hrefs = cards.map((a) => a.getAttribute('href'))

    expect(hrefs).toEqual(
      expect.arrayContaining(['/changelog/sdk/python/', '/changelog/harness/rust/', '/changelog/box/'])
    )
    expect([...doc.querySelectorAll('.cl-overview h2')].map((h) => h.textContent)).toEqual([
      'SDK',
      'Harness',
      'Other products',
    ])
    const sdkCards = doc.querySelectorAll('.cl-overview-section')[0]!.querySelectorAll('a')
    expect([...sdkCards].map((a) => a.textContent?.trim().split(/\s/)[0])).toEqual(['Python', 'TypeScript', 'Rust'])
    expect(doc.querySelector('.cl-overview')?.textContent).toMatch(/Python[\s\S]*v\d+\.\d+\.\d+/)
  })

  it('lists Overview and every stream in the sidebar, with SDK and Harness open', () => {
    const doc = builtPage('changelog/')

    expect(sidebarLinks(doc)).toEqual([
      'Overview',
      'Python',
      'TypeScript',
      'Rust',
      'Python',
      'TypeScript',
      'Rust',
      'Harness CLI',
      'Evals',
      'Box',
      'Shell',
    ])
    const groups = [...doc.querySelectorAll<HTMLDetailsElement>('.sidebar-content details')].filter(
      (d) => !d.closest('.product-switcher')
    )
    expect(groups.length).toBeGreaterThan(0)
    expect(groups.every((g) => g.open)).toBe(true)
  })
})

describe('changelog stream page', () => {
  it('holds one language stream and marks it current in the sidebar', () => {
    const { doc, shown } = openPage('changelog/sdk/python/')

    expect(doc.querySelector('h1')?.textContent).toBe('SDK Python changelog')
    expect(shown().length).toBeGreaterThan(0)
    expect(shown().every((v) => v.dataset.sdk === 'sdk' && v.dataset.language === 'python')).toBe(true)
    expect(doc.querySelector('.sidebar-content a[aria-current="page"]')?.getAttribute('href')).toBe(
      '/changelog/sdk/python/'
    )
  })

  it('shows "Latest" on the newest release only, whatever the filters', () => {
    const { doc, shown, click } = openPage('changelog/sdk/python/')
    const badges = () => [...doc.querySelectorAll<HTMLElement>('[data-cl-latest]')].filter((b) => !b.hidden)

    expect(badges()).toHaveLength(1)
    expect(badges()[0]!.closest('.cl-version')).toBe(shown()[0])
    click('[data-cl-area="mcp"]')
    expect(badges().every((b) => b.closest('.cl-version') === doc.querySelector('.cl-version'))).toBe(true)
  })

  // Rendered at build time so the badge doesn't pop in (and shift the meta column) after load.
  it('ships "Latest" visible on the newest release before any script runs', () => {
    const doc = builtPage('changelog/sdk/typescript/')
    const visible = [...doc.querySelectorAll<HTMLElement>('[data-cl-latest]')].filter((b) => !b.hidden)

    expect(visible).toHaveLength(1)
    expect(visible[0]!.closest('.cl-version')).toBe(doc.querySelector('.cl-version'))
  })

  it('counts releases, not entries, on each area option', () => {
    const { doc, shown, click } = openPage('changelog/sdk/python/')
    const option = doc.querySelector<HTMLElement>('[data-cl-area="model"]')!

    click('[data-cl-area="model"]')
    expect(option.querySelector('.cl-count')?.textContent).toBe(String(shown().length))
  })

  it('closes the phone page menu on Escape', () => {
    const { win, doc } = openPage('changelog/sdk/python/')
    const menu = doc.querySelector<HTMLDetailsElement>('[data-cl-page-menu]')!

    menu.open = true
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(menu.open).toBe(false)
  })

  it('sends a release anchor in another language to that language page', () => {
    const { replaced } = openPage('changelog/sdk/python/', { hash: '#sdk-typescript-v1.28.0' })

    expect(replaced).toEqual(['/changelog/sdk/typescript/#sdk-typescript-v1.28.0'])
  })

  it('shows a deep-linked Evals release even when the stored language is TypeScript', () => {
    const { win, doc, shown } = openPage('changelog/evals/', { hash: '#evals-v1.13.2', language: 'TypeScript' })

    expect(doc.getElementById('evals-v1.13.2')?.hidden).toBe(false)
    expect(shown().length).toBeGreaterThan(0)
    expect(doc.querySelector<HTMLElement>('[data-cl-unsupported-lang]')?.hidden).toBe(true)
    expect(win.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('TypeScript')
  })

  it('filters by area, shows a removable pill, and keeps the filter in the URL', () => {
    const { win, doc, shown, click } = openPage('changelog/sdk/python/')
    const all = shown().length

    click('[data-cl-area-toggle]')
    click('[data-cl-area="mcp"]')

    expect(shown().length).toBeLessThan(all)
    expect(win.location.search).toBe('?area=mcp')
    expect(doc.querySelector('[data-cl-active-count]')?.textContent).toBe('1')
    const pill = doc.querySelector<HTMLButtonElement>('.cl-area-pill')!
    expect(pill.getAttribute('aria-label')).toBe('Remove the mcp filter')

    pill.click()
    expect(shown().length).toBe(all)
    expect(doc.querySelectorAll('.cl-area-pill')).toHaveLength(0)
    expect(win.location.search).toBe('')
  })

  it('reads areas and search from the URL and drops areas the page does not have', () => {
    const { win, doc } = openPage('changelog/sdk/python/', { search: '?area=mcp,nope&q=retry' })

    expect(win.location.search).toBe('?area=mcp&q=retry')
    expect(doc.querySelector<HTMLInputElement>('[data-sidebar-search]')?.value).toBe('retry')
  })

  it('closes the desktop panel on Escape and returns focus to the Area button', () => {
    const { doc, click, key } = openPage('changelog/sdk/typescript/')
    const toggle = doc.querySelector<HTMLButtonElement>('[data-cl-area-toggle]')!
    const panel = doc.querySelector<HTMLElement>('[data-cl-area-panel]')!

    click('[data-cl-area-toggle]')
    expect(panel.hidden).toBe(false)
    expect(panel.getAttribute('role')).toBe('group')
    doc.querySelector<HTMLButtonElement>('[data-cl-area-clear]')!.focus()

    key('Escape')
    expect(panel.hidden).toBe(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(doc.activeElement).toBe(toggle)
  })

  it('opens the phone sheet as a modal dialog that keeps Tab inside it', () => {
    const { doc, click, key } = openPage('changelog/sdk/typescript/', { sheet: true })
    const panel = doc.querySelector<HTMLElement>('[data-cl-area-panel]')!

    click('[data-cl-area-toggle]')
    expect(panel.getAttribute('role')).toBe('dialog')
    expect(panel.hasAttribute('aria-modal')).toBe(true)
    expect(panel.contains(doc.activeElement)).toBe(true)

    const options = [...panel.querySelectorAll<HTMLButtonElement>('button')].filter((b) => !b.closest('[hidden]'))
    options.at(-1)!.focus()
    key('Tab')
    expect(doc.activeElement).toBe(options[0])
    key('Tab', { shiftKey: true })
    expect(doc.activeElement).toBe(options.at(-1))

    click('[data-cl-area-close]')
    expect(panel.hidden).toBe(true)
    expect(panel.hasAttribute('aria-modal')).toBe(false)
    expect(doc.activeElement).toBe(doc.querySelector('[data-cl-area-toggle]'))
  })

  it('picks the language from the sidebar, with no header language toggle', () => {
    const doc = builtPage('changelog/harness/python/')

    expect(doc.querySelectorAll('language-toggle:not([hidden])')).toHaveLength(0)
    expect(doc.querySelectorAll('.strands-nav__lang, .mobile-menu__control-lang, .toc-lang')).toHaveLength(0)
    expect(doc.querySelector('.sidebar-content a[href="/changelog/harness/rust/"]')).not.toBeNull()
  })

  it('reads the same whatever language the reader has picked', () => {
    // The stream's language is in the URL, but this isn't a docs page written for one
    // language: no "<Lang> version" note, and no page language to mismatch.
    const doc = builtPage('changelog/harness/typescript/')

    expect(doc.querySelector('.route-language-support')).toBeNull()
    expect(doc.querySelector('language-toggle')?.hasAttribute('data-page-language')).toBe(false)
  })

  it('gives Box no filter row', () => {
    const { doc, shown } = openPage('changelog/box/')

    expect(doc.querySelector('.cl-facets')).toBeNull()
    expect(shown().length).toBeGreaterThan(0)
  })

  it('offers every page as a link in the phone menu, with the current one marked', () => {
    const doc = builtPage('changelog/harness/rust/')
    const links = [...doc.querySelectorAll<HTMLAnchorElement>('[data-cl-page-menu] a')]

    expect(doc.querySelector('[data-cl-page-menu] select')).toBeNull()
    expect(links.map((a) => a.textContent?.trim())).toContain('SDK TypeScript')
    expect(links.find((a) => a.getAttribute('aria-current') === 'page')?.getAttribute('href')).toBe(
      '/changelog/harness/rust/'
    )
  })
})

describe('changelog product forward', () => {
  it('forwards SDK to the stored language, keeping the query and anchor', () => {
    const { win, replaced, navigate } = pageWindow('changelog/sdk/', { language: 'Rust', search: '?area=model' })
    forwardToLanguagePage(win, 'sdk', navigate)

    expect(replaced).toEqual(['/changelog/sdk/rust/?area=model'])
  })

  it('forwards a release anchor to its own language page', () => {
    const { win, replaced, navigate } = pageWindow('changelog/harness/', {
      language: 'Rust',
      hash: '#harness-python-v0.4.0',
    })
    forwardToLanguagePage(win, 'harness', navigate)

    expect(replaced).toEqual(['/changelog/harness/python/#harness-python-v0.4.0'])
  })

  it('falls back to the first language without JavaScript', () => {
    expect(builtHtml('changelog/sdk/')).toContain('<meta http-equiv="refresh" content="0;url=/changelog/sdk/python/">')
  })
})

describe('changelog release page', () => {
  it('uses the docs layout: the stream sidebar, a title, and the release links beside it', () => {
    const doc = builtPage('changelog/sdk/rust-v0.1.0/')
    const actions = [...doc.querySelectorAll<HTMLAnchorElement>('.page-actions a')].map((a) => [
      a.textContent?.trim(),
      a.getAttribute('href'),
    ])

    expect(doc.querySelectorAll('h1')).toHaveLength(1)
    expect(doc.querySelector('h1')?.textContent).toBe('SDK Rust v0.1.0')
    expect(actions).toEqual([
      ['GitHub release', expect.stringContaining('github.com')],
      ['crates.io 0.1.0', expect.stringContaining('crates.io')],
      ['View as Markdown', '/changelog/sdk/rust-v0.1.0/index.md'],
    ])
    expect(doc.querySelector('.sidebar-content a[aria-current="page"]')?.getAttribute('href')).toBe(
      '/changelog/sdk/rust/'
    )
    expect(doc.querySelector('.cl-back')?.getAttribute('href')).toBe('/changelog/sdk/rust/')
    expect(doc.querySelector('.cl-back')?.textContent?.trim()).toMatch(/All SDK Rust releases$/)
  })
})
