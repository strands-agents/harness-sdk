import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import { initChangelogPage } from '../src/util/changelog-page'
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

// A built product page with its controller running and the browser APIs JSDOM lacks stubbed.
function openPage(route: string, { hash = '', search = '', language, sheet = false }: PageOptions = {}) {
  const dom = new JSDOM(builtHtml(route), {
    url: `https://strandsagents.com/${route}${search}${hash}`,
    pretendToBeVisual: true,
  })
  const win = dom.window as unknown as Window & typeof globalThis
  if (language) win.localStorage.setItem(LANGUAGE_STORAGE_KEY, language)
  win.matchMedia = ((query: string) => ({ matches: sheet, media: query })) as typeof win.matchMedia
  win.HTMLElement.prototype.scrollIntoView = function () {}
  initChangelogPage(win)
  const doc = win.document
  const shown = () => [...doc.querySelectorAll<HTMLElement>('.cl-version')].filter((v) => !v.hidden)
  const click = (selector: string) => doc.querySelector<HTMLElement>(selector)!.click()
  const key = (k: string, init: KeyboardEventInit = {}) =>
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true, ...init }))
  return { win, doc, shown, click, key }
}

describe('changelog product page', () => {
  it('shows a deep-linked Evals release even when the stored language is TypeScript', () => {
    const { win, doc, shown } = openPage('changelog/evals/', { hash: '#evals-v1.13.2', language: 'TypeScript' })

    expect(doc.getElementById('evals-v1.13.2')?.hidden).toBe(false)
    expect(shown().length).toBeGreaterThan(0)
    expect(doc.querySelector<HTMLElement>('[data-cl-unsupported-lang]')?.hidden).toBe(true)
    expect(win.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('TypeScript')
  })

  it('switches to the language of a deep-linked SDK release without changing the stored language', () => {
    const { win, doc } = openPage('changelog/', { hash: '#sdk-python-v1.69.0', language: 'TypeScript' })

    expect(doc.getElementById('sdk-python-v1.69.0')?.hidden).toBe(false)
    expect(doc.querySelector('[data-cl-lang-btn="python"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(win.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('TypeScript')
  })

  it('filters by area, shows a removable pill, and keeps the filter in the URL', () => {
    const { win, doc, shown, click } = openPage('changelog/', { language: 'Python' })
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
    const { win, doc } = openPage('changelog/', { search: '?area=mcp,nope&q=retry', language: 'Python' })

    expect(win.location.search).toBe('?area=mcp&q=retry')
    expect(doc.querySelector<HTMLInputElement>('[data-sidebar-search]')?.value).toBe('retry')
  })

  it('closes the desktop panel on Escape and returns focus to the Area button', () => {
    const { doc, click, key } = openPage('changelog/')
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
    const { doc, click, key } = openPage('changelog/', { sheet: true })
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

  it('gives Box no filter row and no language buttons', () => {
    const { doc, shown } = openPage('changelog/box/')

    expect(doc.querySelector('.cl-facets')).toBeNull()
    expect(shown().length).toBeGreaterThan(0)
  })

  it('forwards /changelog/sdk/ to /changelog/ with its filters and anchor', () => {
    const html = builtHtml('changelog/sdk/')

    expect(html).toContain('location.replace(home + location.search + location.hash)')
    expect(html).toContain('<noscript><meta http-equiv="refresh" content="0;url=/changelog/">')
  })
})
