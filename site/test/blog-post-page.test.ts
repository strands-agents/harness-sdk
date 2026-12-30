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

  // No post sets coverImage today, so the branch that shows the image and omits the hero has no page to assert.
  it('opens with a full-width hero in the lead product color behind the header', () => {
    const header = post.querySelector('.blog-post-header')

    expect(header?.classList.contains('blog-post-header--hero')).toBe(true)
    expect(header?.getAttribute('data-accent')).toBe('orange')
    expect(header?.querySelector(':scope > .blog-post-hero')?.getAttribute('aria-hidden')).toBe('true')
  })

  it('shares the dot pattern with the index featured cover', () => {
    expect(post.querySelector('.blog-post-header > .blog-post-hero.blog-dots')).not.toBeNull()
    expect(page('').querySelector('.blog-featured-cover--generated.blog-dots')).not.toBeNull()
  })
})
