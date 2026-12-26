import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

const homeHtml = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8')
const docsHtml = readFileSync(new URL('../dist/docs/user-guide/quickstart/index.html', import.meta.url), 'utf8')

function decorationsScript(html: string): string {
  const script = [...new JSDOM(html).window.document.querySelectorAll('script:not([src])')].find((candidate) =>
    candidate.textContent?.includes("STORAGE_KEY = 'strands-snow'")
  )?.textContent
  if (!script) throw new Error('Missing holiday decorations script')
  return script
}

interface LoadOptions {
  html?: string
  date: string
  url?: string
  reducedMotion?: boolean
  storedOff?: boolean
}

async function load({
  html = homeHtml,
  date,
  url = 'https://example.test/',
  reducedMotion = false,
  storedOff = false,
}: LoadOptions) {
  const { window } = new JSDOM(html, { runScripts: 'outside-only', url })
  const time = new Date(date).getTime()
  window.eval(
    `{ const RealDate = Date; Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [${time}])) } static now() { return ${time} } } }`
  )
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: reducedMotion, addEventListener: () => {} }),
  })
  Object.defineProperty(window, 'requestIdleCallback', { configurable: true, value: (run: () => void) => run() })
  if (storedOff) window.localStorage.setItem('strands-snow', 'off')
  window.eval(decorationsScript(html))
  if (window.document.readyState !== 'complete') {
    await new Promise((resolve) => window.addEventListener('load', resolve, { once: true }))
  }
  const document = window.document
  return {
    window,
    document,
    festive: document.documentElement.dataset.festive,
    flakes: document.querySelectorAll('.strands-snow__flake').length,
    bulbs: document.querySelectorAll('.strands-festive-bulb').length,
    cap: document.querySelector('.strands-festive-cap'),
    toggles: [...document.querySelectorAll<HTMLButtonElement>('.strands-festive-toggle')],
  }
}

describe('holiday decorations', () => {
  it('shows from December 1 to January 6 in local time', async () => {
    for (const date of ['2026-12-01T00:01', '2026-12-24T10:00', '2027-01-06T23:00']) {
      const page = await load({ date })
      expect(page.festive, date).toBe('on')
      expect(page.cap, date).not.toBeNull()
      expect(page.bulbs, date).toBeGreaterThan(0)
      expect(page.flakes, date).toBeGreaterThan(0)
    }
  })

  it('adds nothing outside the season or inside an embed', async () => {
    for (const page of [
      await load({ date: '2026-11-30T23:59' }),
      await load({ date: '2027-01-07T00:01' }),
      await load({ date: '2026-12-24T10:00', url: 'https://example.test/?embed' }),
    ]) {
      expect(page.festive).toBeUndefined()
      expect(page.cap).toBeNull()
      expect(page.toggles).toHaveLength(0)
      expect(page.document.querySelector('.strands-snow')).toBeNull()
    }
  })

  it('puts a toggle in both header layouts, next to the theme toggle and the menu button', async () => {
    const { toggles } = await load({ date: '2026-12-24T10:00' })
    expect(toggles.map((button) => button.nextElementSibling?.className)).toEqual([
      expect.stringContaining('strands-nav__theme-toggle'),
      expect.stringContaining('strands-nav__hamburger'),
    ])
    for (const button of toggles) {
      expect(button.getAttribute('aria-label')).toBe('Falling snow')
      expect(button.getAttribute('aria-pressed')).toBe('true')
      expect(button.closest('.strands-festive-lights')).toBeNull()
    }
  })

  it('stops and restarts the motion from the toggle and remembers the choice', async () => {
    const { window, document, toggles } = await load({ date: '2026-12-24T10:00' })

    toggles[0].click()
    expect(document.documentElement.dataset.festive).toBe('still')
    expect(window.localStorage.getItem('strands-snow')).toBe('off')
    expect(toggles.map((button) => button.getAttribute('aria-pressed'))).toEqual(['false', 'false'])

    toggles[1].click()
    expect(document.documentElement.dataset.festive).toBe('on')
    expect(window.localStorage.getItem('strands-snow')).toBeNull()
    expect(toggles.map((button) => button.getAttribute('aria-pressed'))).toEqual(['true', 'true'])
  })

  it('starts still when the visitor turned the snow off on an earlier page', async () => {
    const page = await load({ date: '2026-12-24T10:00', storedOff: true })
    expect(page.festive).toBe('still')
    expect(page.toggles.every((button) => button.getAttribute('aria-pressed') === 'false')).toBe(true)
  })

  it('keeps the lights and snow cap but adds no snow for reduced motion', async () => {
    const page = await load({ date: '2026-12-24T10:00', reducedMotion: true })
    expect(page.cap).not.toBeNull()
    expect(page.bulbs).toBeGreaterThan(0)
    expect(page.document.querySelector('.strands-snow')).toBeNull()
  })

  it('puts about a third as much snow on docs pages', async () => {
    const home = await load({ date: '2026-12-24T10:00' })
    const docs = await load({ html: docsHtml, date: '2026-12-24T10:00' })
    expect(docs.flakes).toBeLessThan(home.flakes / 2)
    expect(docs.flakes).toBeGreaterThan(0)
  })

  it('redraws the header decorations only when the header width changes', async () => {
    const { window, document } = await load({ date: '2026-12-24T10:00' })
    const nav = document.querySelector<HTMLElement>('.strands-nav')!
    let width = 1024
    Object.defineProperty(nav, 'clientWidth', { configurable: true, get: () => width })
    const capShape = () => document.querySelector('.strands-festive-cap')!.innerHTML
    const settle = () => new Promise((resolve) => window.setTimeout(resolve, 200))

    window.dispatchEvent(new window.Event('resize'))
    await settle()
    const shape = capShape()

    window.dispatchEvent(new window.Event('resize'))
    await settle()
    expect(capShape()).toBe(shape)

    width = 800
    window.dispatchEvent(new window.Event('resize'))
    await settle()
    expect(capShape()).not.toBe(shape)
  })
})
