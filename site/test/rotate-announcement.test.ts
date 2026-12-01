// @vitest-environment jsdom
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rotateAnnouncement } from '../src/util/rotate-announcement'

function buildDOM(count: number): Document {
  const items = Array.from(
    { length: count },
    (_, i) => `<a class="announcement__item${i === 0 ? ' is-active' : ''}" href="/blog/post-${i}/">Post ${i}</a>`
  )
  return new JSDOM(`<aside class="announcement"><div class="announcement__links">${items.join('')}</div></aside>`)
    .window.document
}

const active = (document: Document) =>
  [...document.querySelectorAll('.is-active')].map((item) => item.getAttribute('href'))

describe('rotateAnnouncement', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('shows one link at a time and wraps around', () => {
    const document = buildDOM(3)
    rotateAnnouncement(document, 1000)
    expect(active(document)).toEqual(['/blog/post-0/'])

    vi.advanceTimersByTime(1000)
    expect(active(document)).toEqual(['/blog/post-1/'])
    expect(document.querySelector('.is-leaving')?.getAttribute('href')).toBe('/blog/post-0/')

    vi.advanceTimersByTime(2000)
    expect(active(document)).toEqual(['/blog/post-0/'])
  })

  it('animates only after the first rotation', () => {
    const document = buildDOM(2)
    const group = document.querySelector('.announcement__links')!
    rotateAnnouncement(document, 1000)
    expect(group.hasAttribute('data-rotating')).toBe(false)

    vi.advanceTimersByTime(1000)
    expect(group.hasAttribute('data-rotating')).toBe(true)
  })

  it('shows a focused link and holds it', () => {
    const document = buildDOM(3)
    rotateAnnouncement(document, 1000)

    document.querySelectorAll<HTMLElement>('.announcement__item')[2]!.focus()
    expect(active(document)).toEqual(['/blog/post-2/'])

    vi.advanceTimersByTime(5000)
    expect(active(document)).toEqual(['/blog/post-2/'])
  })

  it('stops for good after a press', () => {
    const document = buildDOM(3)
    rotateAnnouncement(document, 1000)

    const group = document.querySelector('.announcement__links')!
    group.dispatchEvent(new document.defaultView!.Event('pointerdown', { bubbles: true }))
    vi.advanceTimersByTime(5000)
    expect(active(document)).toEqual(['/blog/post-0/'])
  })

  it('does not rotate with reduced motion, but still shows a focused link', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }))
    const document = buildDOM(3)
    rotateAnnouncement(document, 1000)

    vi.advanceTimersByTime(5000)
    expect(active(document)).toEqual(['/blog/post-0/'])

    document.querySelectorAll<HTMLElement>('.announcement__item')[1]!.focus()
    expect(active(document)).toEqual(['/blog/post-1/'])
  })

  it('leaves a single link alone', () => {
    const document = buildDOM(1)
    rotateAnnouncement(document, 1000)

    vi.advanceTimersByTime(5000)
    expect(active(document)).toEqual(['/blog/post-0/'])
    expect(document.querySelector('.announcement__links')?.hasAttribute('data-rotating')).toBe(false)
  })
})
