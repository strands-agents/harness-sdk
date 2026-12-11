import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import { changelogFeedPath, changelogStreamPath, changelogStreams } from '../src/config/changelog'

function built(path: string): string {
  return readFileSync(new URL(`../dist${path}`, import.meta.url), 'utf8')
}

function feedItems(path: string) {
  const doc = new JSDOM(built(path), { contentType: 'text/xml' }).window.document
  return {
    title: doc.querySelector('channel > title')?.textContent,
    items: [...doc.querySelectorAll('item')].map((item) => ({
      title: item.querySelector('title')?.textContent ?? '',
      link: item.querySelector('link')?.textContent ?? '',
    })),
  }
}

function page(path: string): Document {
  return new JSDOM(built(`${path}index.html`)).window.document
}

describe('changelogFeedPath', () => {
  it('puts each stream feed next to its page, and the site-wide feed at /changelog/', () => {
    expect(changelogFeedPath()).toBe('/changelog/feed.xml')
    expect(changelogFeedPath('sdk', 'python')).toBe('/changelog/sdk/python/feed.xml')
    expect(changelogFeedPath('harness', 'rust')).toBe('/changelog/harness/rust/feed.xml')
    expect(changelogFeedPath('box')).toBe('/changelog/box/feed.xml')
  })
})

describe('changelog feeds', () => {
  it('builds a feed for every stream that holds only that stream', () => {
    for (const { sdk, language } of changelogStreams()) {
      const feed = feedItems(changelogFeedPath(sdk, language))
      const prefix = `/changelog/${sdk}/${language ? `${language}-` : ''}v`

      expect(feed.items.length, `${sdk} ${language ?? ''}`).toBeGreaterThan(0)
      expect(feed.items.filter((i) => !new URL(i.link).pathname.startsWith(prefix))).toEqual([])
    }
  })

  it('names the stream in the feed title', () => {
    expect(feedItems('/changelog/sdk/python/feed.xml').title).toBe('Strands Agents SDK Python changelog')
    expect(feedItems('/changelog/box/feed.xml').title).toBe('Strands Agents Box changelog')
  })

  it('splits the site-wide feed into the stream feeds, each release in exactly one', () => {
    const links = (path: string) => feedItems(path).items.map((i) => i.link)
    const streamLinks = changelogStreams().flatMap(({ sdk, language }) => links(changelogFeedPath(sdk, language)))

    expect(streamLinks.sort()).toEqual(links('/changelog/feed.xml').sort())
  })
})

describe('changelog feed links', () => {
  const feedLinks = (doc: Document) => ({
    action: doc.querySelector('[data-page-action="rss"]')?.getAttribute('href'),
    alternate: doc.querySelector('link[rel="alternate"][type="application/rss+xml"]')?.getAttribute('href'),
  })

  it('links a stream page to its own feed', () => {
    for (const { sdk, language } of changelogStreams()) {
      const links = feedLinks(page(changelogStreamPath(sdk, language)))
      expect(links).toEqual({ action: changelogFeedPath(sdk, language), alternate: changelogFeedPath(sdk, language) })
    }
  })

  it("links a release page to its stream's feed", () => {
    expect(feedLinks(page('/changelog/sdk/rust-v0.1.0/')).alternate).toBe('/changelog/sdk/rust/feed.xml')
  })

  it('links the Overview to the site-wide feed', () => {
    expect(feedLinks(page('/changelog/'))).toEqual({ action: '/changelog/feed.xml', alternate: '/changelog/feed.xml' })
  })
})
