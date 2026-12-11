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

    expect(labels.map((label) => label.textContent)).toEqual(['/harness', '/harness-sdk'])
    expect(labels.map((label) => label.getAttribute('href'))).toEqual([
      '/blog/?product=harness',
      '/blog/?product=harness-sdk',
    ])
    expect(labels.map((label) => label.getAttribute('data-accent'))).toEqual(['orange', 'teal'])
  })

  it('opens with a decorative dot band in the lead product color', () => {
    const band = post.querySelector('.blog-post-header .blog-post-band.blog-dots')

    expect(post.querySelector('.blog-post-header')?.getAttribute('data-accent')).toBe('orange')
    expect(band?.getAttribute('aria-hidden')).toBe('true')
  })

  it('shares the dot pattern with the index featured cover', () => {
    expect(page('').querySelector('.blog-featured-cover--generated.blog-dots')).not.toBeNull()
  })
})
