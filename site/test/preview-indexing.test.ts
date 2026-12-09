import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'node-html-parser'
import { previewPageHtml } from '../src/plugins/preview-indexing'
import { expectedCanonical } from './site-metadata'

const base = '/pr-cms-42/'
const production = 'https://strandsagents.com'

describe('PR preview indexing', () => {
  it('keeps the legacy redirect destination as canonical and leaves the preview navigation and body intact', () => {
    const href = `${production}${base}docs/state/?a=1&amp;b=2`
    const canonical = `<link rel="canonical" href="${href}">`
    const robots = '<meta name="robots" content="index, nofollow">'
    const html = `<!doctype html><html><head><base href="${base}docs/state/"><meta http-equiv="refresh" content="0;url=${base}docs/state/">${canonical}${robots}<script>location.replace("${base}docs/state/")</script></head><body><!-- keep --><pre>&lt;meta&gt;</pre></body></html>`
    expect(previewPageHtml(html, 'latest/state/index.html', base, production, production)).toBe(
      html
        .replace(href, `${production}/docs/state/?a=1&amp;b=2`)
        .replace(robots, '<meta name="robots" content="noindex, nofollow">')
    )
  })

  it.each([
    ['index.html', '/'],
    ['docs/guide/index.html', '/docs/guide/'],
    ['docs/api/rust/reference/struct.Agent.html', '/docs/api/rust/reference/struct.Agent.html'],
  ])('adds metadata to raw HTML at %s', (file, route) => {
    const html = '<html><head><title>API</title></head><body>Text</body></html>'
    const updated = previewPageHtml(html, file, base, 'https://preview.example', production)
    const head = parse(updated).querySelector('head')!
    expect(head.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(production + route)
    expect(head.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe('noindex')
    expect(previewPageHtml(updated, file, base, 'https://preview.example', production)).toBe(updated)
  })

  it('preserves external canonical URLs and robots directives in Astro redirect stubs', () => {
    const html =
      '<!doctype html><title>Redirect</title><meta http-equiv="refresh" content="0;url=https://example.org/"><meta name="robots" content="noindex"><link rel="canonical" href="https://example.org"><body>Redirecting</body>'
    expect(previewPageHtml(html, 'community/index.html', base, production, production)).toBe(html)
  })

  it('resolves a rustdoc redirect relative to the file when it has no canonical tag', () => {
    const html =
      '<html><head><meta http-equiv="refresh" content="0;URL=../../strands_harness/enum.State.html"></head><body>Redirecting</body></html>'
    const file = 'docs/api/rust/reference/strands/types/enum.State.html'
    const updated = previewPageHtml(html, file, base, production, production)
    const canonical = parse(updated).querySelector('link[rel="canonical"]')?.getAttribute('href')
    expect(canonical).toBe(`${production}/docs/api/rust/reference/strands_harness/enum.State.html`)
    expect(updated).toContain('<meta http-equiv="refresh" content="0;URL=../../strands_harness/enum.State.html">')
  })

  it('rewrites same-site canonical URLs from a configured preview origin', () => {
    const html = `<html><head><link rel="canonical" href="https://preview.example${base}docs/"></head></html>`
    const updated = previewPageHtml(html, 'docs/index.html', base, 'https://preview.example', production)
    expect(parse(updated).querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(`${production}/docs/`)
  })
})

it('publishes the conversation management guide with the indexing metadata for this build', () => {
  const route = '/docs/user-guide/sdk/agents/conversation-management/'
  const html = readFileSync(new URL(`../dist${route}index.html`, import.meta.url), 'utf8')
  const head = parse(html).querySelector('head')!
  const site = (process.env.SITE_DOMAIN ?? production).replace(/\/$/, '')
  const base = process.env.ASTRO_BASE_PATH ?? '/'
  const href = new URL(base.replace(/\/$/, '') + route, site).href
  expect(head.querySelectorAll('link[rel="canonical"]').map((tag) => tag.getAttribute('href'))).toEqual([
    expectedCanonical(route, href),
  ])
  const shouldNoindex = site !== production || /^\/pr-cms-\d+\/?$/.test(base)
  expect(head.querySelector('meta[name="robots"]')?.getAttribute('content')?.includes('noindex') ?? false).toBe(
    shouldNoindex
  )
})
