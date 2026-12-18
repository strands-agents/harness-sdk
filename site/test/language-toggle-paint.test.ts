import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import { LANGUAGE_STORAGE_KEY } from '../src/util/language-preference'

// The toggle must show the reader's language on its first paint. The browser can
// paint the header while the rest of the page is still parsing, so the selected
// option has to be marked by the script right after each toggle, not on
// DOMContentLoaded.
const pageHtml = readFileSync(
  new URL('../dist/docs/user-guide/harness/tools/todos-and-environment/index.html', import.meta.url),
  'utf8'
)
const source = new JSDOM(pageHtml).window.document
const toggleScript =
  [...source.querySelectorAll<HTMLScriptElement>('script:not([src])')].find((script) =>
    script.textContent.includes('__strandsLanguageToggleInit')
  )?.textContent ?? ''

function checked(toggle: Element): string[] {
  return [...toggle.querySelectorAll<HTMLElement>('.lang-option[aria-checked="true"]')].map(
    (option) => option.dataset.lang ?? ''
  )
}

describe('language toggle first paint', () => {
  it('marks each toggle as soon as its own script runs, while the page is still loading', () => {
    const toggles = [...source.querySelectorAll('language-toggle')]
    expect(toggles.length).toBeGreaterThan(1)
    expect(toggleScript).not.toBe('')

    const { window } = new JSDOM('<!doctype html><body></body>', {
      runScripts: 'outside-only',
      url: 'https://example.test/docs/user-guide/harness/tools/todos-and-environment/',
    })
    Object.defineProperty(window.document, 'readyState', { configurable: true, get: () => 'loading' })
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'Python')

    // Replay parsing: each toggle, then the inline script that follows it.
    for (const toggle of toggles) {
      const instance = window.document.importNode(toggle, true)
      window.document.body.append(instance)
      window.eval(toggleScript)
      expect(checked(instance)).toEqual(['Python'])
    }
    expect(window.document.documentElement.dataset.langPref).toBe('python')

    // Every instance marks its toggle, but listeners are wired once per page.
    const events: unknown[] = []
    window.addEventListener('lang-change', (event) => events.push((event as CustomEvent).detail))
    window.document.querySelector<HTMLElement>('.lang-option[data-lang="TypeScript"]')?.click()
    expect(events).toEqual(['TypeScript'])
  })
})
