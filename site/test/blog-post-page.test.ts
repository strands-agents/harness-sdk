import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

const page = (path: string) =>
  new JSDOM(readFileSync(new URL(`../dist/blog/${path}index.html`, import.meta.url), 'utf8')).window.document

describe('blog post page', () => {
  // A post with two products: harness (orange) leads, harness-sdk (teal) follows.
  const post = page('strands-agents-rust-harness-sdk/')

  it('labels the post with each product, linked to the index filtered by it', () => {
    const labels = Array.from(post.querySelectorAll('.blog-post-header a.blog-product-slug'))

    expect(
      labels.map((label) => ({
        text: label.textContent?.trim(),
        name: label.getAttribute('aria-label'),
        href: label.getAttribute('href'),
        accent: label.getAttribute('data-accent'),
      }))
    ).toEqual([
      { text: '/harness', name: 'All Harness posts', href: '/blog/?product=harness', accent: 'orange' },
      { text: '/harness-sdk', name: 'All Harness SDK posts', href: '/blog/?product=harness-sdk', accent: 'teal' },
    ])
  })

  // No post sets coverImage today, so the branch that shows the image and omits the cover art has no page to assert.
  it('opens with the cover art of its lead product', () => {
    const cover = post.querySelector('.blog-post-header .blog-cover.blog-dots')

    expect(post.querySelector('.blog-post-header')?.getAttribute('data-accent')).toBe('orange')
    expect(cover?.textContent?.trim()).toBe('/harness')
    expect(cover?.getAttribute('aria-hidden')).toBe('true')
    expect(post.querySelector('.blog-post-band')).toBeNull()
  })

  it('uses the same cover art as the index featured post', () => {
    expect(page('').querySelector('.blog-featured .blog-cover.blog-dots')).not.toBeNull()
  })
})
