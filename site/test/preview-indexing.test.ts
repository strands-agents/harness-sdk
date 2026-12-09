import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { parse } from 'node-html-parser'
import { describe, expect, it } from 'vitest'
import { isPrPreviewBase, PRODUCTION_ORIGIN } from '../src/config/deployment'
import { previewPageHtml } from '../src/plugins/preview-indexing'
import { expectedCanonical } from './site-metadata'

const base = '/pr-cms-42/'

describe('PR preview indexing', () => {
  it('recognizes the base path the preview workflow passes to the site build', () => {
    const file = new URL('../../.github/workflows/docs-deploy-preview.yml', import.meta.url)
    const workflow = yaml.load(readFileSync(file, 'utf8')) as {
      jobs: {
        'build-and-deploy': { env: { S3_PATH: string }; steps: { env?: { ASTRO_BASE_PATH?: string } }[] }
      }
    }
    const { env, steps } = workflow.jobs['build-and-deploy']
    const path = env.S3_PATH.replace('${{ github.event.pull_request.number }}', '42')
    const build = steps.find((step) => step.env?.ASTRO_BASE_PATH)
    const buildBase = build?.env?.ASTRO_BASE_PATH?.replace('${{ env.S3_PATH }}', path)
    expect(isPrPreviewBase(buildBase ?? '')).toBe(true)
    expect(isPrPreviewBase('/')).toBe(false)
    expect(isPrPreviewBase('/docs/')).toBe(false)
  })

  it('keeps the legacy redirect destination as canonical and leaves the preview navigation and body intact', () => {
    const href = `${PRODUCTION_ORIGIN}${base}docs/state/?a=1&amp;b=2`
    const canonical = `<link rel="canonical" href="${href}">`
    const robots = '<meta name="robots" content="index, nofollow">'
    const html = `<!doctype html><html><head><base href="${base}docs/state/"><meta http-equiv="refresh" content="0;url=${base}docs/state/">${canonical}${robots}<script>location.replace("${base}docs/state/")</script></head><body><!-- keep --><pre>&lt;meta&gt;</pre></body></html>`
    expect(previewPageHtml(html, 'latest/state/index.html', base, PRODUCTION_ORIGIN)).toBe(
      html
        .replace(href, `${PRODUCTION_ORIGIN}/docs/state/?a=1&amp;b=2`)
        .replace(robots, '<meta name="robots" content="noindex, nofollow">')
    )
  })

  it.each([
    ['index.html', '/'],
    ['docs/guide/index.html', '/docs/guide/'],
    ['docs/api/rust/reference/struct.Agent.html', '/docs/api/rust/reference/struct.Agent.html'],
  ])('adds metadata to raw HTML at %s', (file, route) => {
    const html = '<html><head><title>API</title></head><body>Text</body></html>'
    const updated = previewPageHtml(html, file, base, 'https://preview.example')
    expect(updated).toBe(
      `<html><head><title>API</title><meta name="robots" content="noindex"><link rel="canonical" href="${PRODUCTION_ORIGIN}${route}"></head><body>Text</body></html>`
    )
    expect(previewPageHtml(updated, file, base, 'https://preview.example')).toBe(updated)
  })

  it('preserves external canonical URLs and robots directives in Astro redirect stubs', () => {
    const html =
      '<!doctype html><title>Redirect</title><meta http-equiv="refresh" content="0;url=https://example.org/"><meta name="robots" content="noindex"><link rel="canonical" href="https://example.org"><body>Redirecting</body>'
    expect(previewPageHtml(html, 'community/index.html', base, PRODUCTION_ORIGIN)).toBe(html)
  })

  it.each([
    '0;URL=../../strands_harness/enum.State.html',
    " 0; url='../../strands_harness/enum.State.html' ",
    '0; URL=&quot;../../strands_harness/enum.State.html&quot;',
  ])('resolves an immediate refresh relative to the file (%s)', (content) => {
    const refresh = `<meta http-equiv="refresh" content="${content}">`
    const html = `<html><head>${refresh}</head><body>Redirecting</body></html>`
    const file = 'docs/api/rust/reference/strands/types/enum.State.html'
    const target = `${PRODUCTION_ORIGIN}/docs/api/rust/reference/strands_harness/enum.State.html`
    expect(previewPageHtml(html, file, base, PRODUCTION_ORIGIN)).toBe(
      `<html><head>${refresh}<meta name="robots" content="noindex"><link rel="canonical" href="${target}"></head><body>Redirecting</body></html>`
    )
  })

  it.each([
    ['/pr-cms-42/docs/', '/docs/'],
    ['/pr-cms-42//docs/', '//docs/'],
    ['/pr-cms-42', '/'],
    ['/pr-cms-420/docs/', '/pr-cms-420/docs/'],
  ])('rewrites the configured preview origin and maps %s to %s', (previewPath, publishedPath) => {
    const site = 'http://localhost:4321'
    const queryAndFragment = '?lang=ts&amp;page=2#agent'
    const html = `<html><head><link rel="canonical" href="${site}${previewPath}${queryAndFragment}"></head></html>`
    expect(previewPageHtml(html, 'docs/index.html', base, site)).toBe(
      `<html><head><link rel="canonical" href="${PRODUCTION_ORIGIN}${publishedPath}${queryAndFragment}"><meta name="robots" content="noindex"></head></html>`
    )
  })
})

it('publishes the conversation management guide with the indexing metadata for this build', () => {
  const route = '/docs/user-guide/sdk/agents/conversation-management/'
  const html = readFileSync(new URL(`../dist${route}index.html`, import.meta.url), 'utf8')
  const head = parse(html).querySelector('head')!
  const site = (process.env.SITE_DOMAIN ?? PRODUCTION_ORIGIN).replace(/\/$/, '')
  const base = process.env.ASTRO_BASE_PATH ?? '/'
  const href = new URL(base.replace(/\/$/, '') + route, site).href
  expect(head.querySelectorAll('link[rel="canonical"]').map((tag) => tag.getAttribute('href'))).toEqual([
    expectedCanonical(route, href),
  ])
  const shouldNoindex = site !== PRODUCTION_ORIGIN || isPrPreviewBase(base)
  expect(head.querySelector('meta[name="robots"]')?.getAttribute('content')?.includes('noindex') ?? false).toBe(
    shouldNoindex
  )
})
