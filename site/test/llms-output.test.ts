import { existsSync, readFileSync } from 'node:fs'

import { getCollection } from 'astro:content'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { parseExternalDocsConfig } from '../scripts/external-docs/schema'
import { SDK_LANGUAGES } from '../src/config/languages'
import { GET as getPageMarkdown, buildNotFoundMarkdown } from '../src/pages/[...slug]/index.md'
import { buildLlmsTxt } from '../src/pages/llms.txt'
import type { CollectionEntry } from 'astro:content'
import { leafSlugs, type GeneratedExternalDocsNavigation } from '../src/external-docs-navigation'
import type { StarlightSidebarItem } from '../src/sidebar'

function doc(id: string, title: string, status?: 'preview' | 'stable'): CollectionEntry<'docs'> {
  return {
    id,
    collection: 'docs',
    data: {
      title,
      description: `${title} description`,
      draft: false,
      ...(status && {
        externalDocs: {
          product: 'Fixture',
          productId: 'fixture',
          status,
          repository: 'https://github.com/example/fixture',
          ref: 'main',
          revision: '1234567890abcdef1234567890abcdef12345678',
          source: `docs/user/${id.split('/').pop()}.md`,
        },
      }),
    },
  } as unknown as CollectionEntry<'docs'>
}

function occurrences(content: string, value: string): number {
  return content.split(value).length - 1
}

describe('llms.txt builder', () => {
  it('excludes preview docs from sidebar and fallback sections', () => {
    const sidebarDoc = doc('docs/preview/sidebar', 'Sidebar preview', 'preview')
    const unlistedDoc = doc('docs/preview/unlisted', 'Unlisted preview', 'preview')
    const sidebar: StarlightSidebarItem[] = [
      {
        label: 'Preview product',
        items: [{ label: 'Sidebar preview', slug: sidebarDoc.id }],
      },
    ]

    const content = buildLlmsTxt([sidebarDoc, unlistedDoc], sidebar, [], [], [])

    expect(content).not.toContain(`/${sidebarDoc.id}/index.md`)
    expect(content).not.toContain(`/${unlistedDoc.id}/index.md`)
    expect(content).not.toContain('## Preview product')
    expect(content).not.toContain('## Additional documentation')
  })

  it('appends an unlisted live doc exactly once', () => {
    const unlistedDoc = doc('docs/live/unlisted', 'Unlisted')
    const path = `/${unlistedDoc.id}/index.md`
    const content = buildLlmsTxt([unlistedDoc], [], [], [], [])

    expect(content).toContain('## Additional documentation')
    expect(occurrences(content, path)).toBe(1)
  })

  it('does not duplicate sidebar or API docs in the fallback section', () => {
    const sidebarDoc = doc('docs/live/sidebar', 'Sidebar')
    const apiDoc = doc('docs/api/python/example', 'API')
    const sidebar: StarlightSidebarItem[] = [
      {
        label: 'Product',
        items: [{ label: 'Sidebar', slug: sidebarDoc.id }],
      },
    ]

    const content = buildLlmsTxt([sidebarDoc, apiDoc], sidebar, [], [], [])

    expect(occurrences(content, `/${sidebarDoc.id}/index.md`)).toBe(1)
    expect(occurrences(content, `/${apiDoc.id}/index.md`)).toBe(1)
    expect(content).not.toContain('## Additional documentation')
  })

  it('groups an SDK API landing page with its language', () => {
    const rustApi = doc('docs/api/rust', 'Rust API')
    const content = buildLlmsTxt([rustApi], [], [], [], [])

    expect(content).toContain('## Api Rust')
    expect(occurrences(content, `/${rustApi.id}/index.md`)).toBe(1)
    expect(content).not.toContain('## Additional documentation')
  })

  it('does not duplicate an API landing page already included in the sidebar', () => {
    const rustApi = doc('docs/api/rust', 'Rust API')
    const sidebar: StarlightSidebarItem[] = [
      {
        label: 'SDK',
        items: [{ label: 'Rust API', slug: rustApi.id }],
      },
    ]
    const content = buildLlmsTxt([rustApi], sidebar, [], [], [])

    expect(occurrences(content, `/${rustApi.id}/index.md`)).toBe(1)
    expect(content).not.toContain('## Api Rust')
    expect(content).not.toContain('## Additional documentation')
  })

  it('links the standalone product landing pages', () => {
    const content = buildLlmsTxt([], [], [], [], [])

    expect(content).toContain('## Product landing pages')
    expect(occurrences(content, '/harness/index.md')).toBe(1)
    expect(occurrences(content, '/harness-sdk/index.md')).toBe(1)
    expect(occurrences(content, '/box/index.md')).toBe(1)
    expect(occurrences(content, '/decider/index.md')).toBe(1)
  })
})

describe('llms.txt output', () => {
  it('publishes a useful Markdown body for the 404 page artifact', async () => {
    const notFound = readFileSync(new URL('../dist/404/index.md', import.meta.url), 'utf8')
    const response = await getPageMarkdown({ props: { entry: { id: '404' } } } as never)

    expect(response).toBeInstanceOf(Response)
    expect(response?.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(notFound).toBe(buildNotFoundMarkdown())
    expect(notFound).toContain('/llms.txt')
    expect(notFound).toContain('/sitemap-index.xml')
    expect(notFound.length).toBeGreaterThan(20)
  })

  it('publishes product landing pages across machine-readable indexes', () => {
    const homepage = readFileSync(new URL('../dist/index.md', import.meta.url), 'utf8')
    const llms = readFileSync(new URL('../dist/llms.txt', import.meta.url), 'utf8')
    const llmsFull = readFileSync(new URL('../dist/llms-full.txt', import.meta.url), 'utf8')
    const sitemap = readFileSync(new URL('../dist/sitemap-0.xml', import.meta.url), 'utf8')

    for (const [slug, title] of [
      ['box', 'Strands Box'],
      ['decider', 'Strands Decider'],
      ['harness', 'Strands harness'],
      ['harness-sdk', 'Strands Harness SDK'],
    ]) {
      const markdown = `/${slug}/index.md`
      expect(homepage).toContain(markdown)
      expect(llms).toContain(markdown)
      expect(llmsFull).toContain(`## ${title}`)
      expect(llmsFull).toMatch(new RegExp(`Source: .*/${slug}/index\\.md`))
      expect(existsSync(new URL(`../dist${markdown}`, import.meta.url))).toBe(true)
      expect(sitemap).toMatch(new RegExp(`<loc>[^<]*/${slug}/</loc>`))
    }
  })

  it.each(['harness', 'harness-sdk'])('publishes the same examples across %s surfaces', (slug) => {
    const html = readFileSync(new URL(`../dist/${slug}/index.html`, import.meta.url), 'utf8')
    const document = new JSDOM(html).window.document
    const markdown = readFileSync(new URL(`../dist/${slug}/index.md`, import.meta.url), 'utf8')
    const llmsFull = readFileSync(new URL('../dist/llms-full.txt', import.meta.url), 'utf8')

    for (const language of SDK_LANGUAGES) {
      const lines = document.querySelectorAll(`[data-lang-code="${language}"] .toolkit__card-terminal-line`)
      expect(lines.length).toBeGreaterThan(0)
      const snippet = Array.from(lines, (line) => line.textContent).join('\n')
      const fenced = `\`\`\`${language}\n${snippet}\n\`\`\``
      expect(snippet).not.toContain('--8<--')
      expect(markdown).toContain(fenced)
      expect(llmsFull).toContain(fenced)
    }
  })

  it.each([
    ['harness', 'strands-harness', 'harness', 'strands-harness'],
    ['harness-sdk', 'strands-agents', 'sdk', 'strands'],
  ])('keeps %s package links intact in HTML and Markdown', (slug, python, npm, rust) => {
    const html = readFileSync(new URL(`../dist/${slug}/index.html`, import.meta.url), 'utf8')
    const document = new JSDOM(html).window.document
    const markdown = readFileSync(new URL(`../dist/${slug}/index.md`, import.meta.url), 'utf8')
    const links = Array.from(document.querySelectorAll('ul[aria-label$=" packages"] a'), (link) =>
      link.getAttribute('href')
    )

    expect(links).toEqual([
      `https://pypi.org/project/${python}/`,
      `https://www.npmjs.com/package/@strands-agents/${npm}`,
      `https://crates.io/crates/${rust}`,
    ])
    for (const link of links) expect(markdown).toContain(`](${link})`)
  })

  it('keeps external FAQ sources valid in llms-full.txt', () => {
    const llmsFull = readFileSync(new URL('../dist/llms-full.txt', import.meta.url), 'utf8')

    expect(llmsFull).toContain('](https://github.com/strands-labs/robots)')
    expect(llmsFull).not.toContain('/https://github.com/strands-labs/')
  })

  it('publishes every live documentation page in llms.txt automatically', async () => {
    const llms = readFileSync(new URL('../dist/llms.txt', import.meta.url), 'utf8')
    const docs = await getCollection('docs', ({ id, data }) => id !== '404' && !data.draft)
    const missing = docs
      .filter((entry) => existsSync(new URL(`../dist/${entry.id}/index.md`, import.meta.url)))
      .filter((entry) => !llms.includes(`/${entry.id}/index.md`))
      .map((entry) => entry.id)

    expect(missing).toEqual([])
  })

  it('matches each external product publication status on indexed surfaces', () => {
    const config = parseExternalDocsConfig(
      JSON.parse(readFileSync(new URL('../external-docs.config.json', import.meta.url), 'utf8'))
    )
    const llms = readFileSync(new URL('../dist/llms.txt', import.meta.url), 'utf8')
    const llmsFull = readFileSync(new URL('../dist/llms-full.txt', import.meta.url), 'utf8')
    const sitemap = readFileSync(new URL('../dist/sitemap-0.xml', import.meta.url), 'utf8')

    for (const product of config.products) {
      const navigation = JSON.parse(
        readFileSync(new URL(`../.build/external-docs/${product.id}/navigation.json`, import.meta.url), 'utf8')
      ) as GeneratedExternalDocsNavigation
      const published = product.publicationStatus === 'stable'

      expect(navigation.product.status, product.id).toBe(product.publicationStatus)
      for (const slug of navigation.groups.flatMap((group) => leafSlugs(group.items))) {
        const markdownPath = `/${slug}/index.md`
        const html = readFileSync(new URL(`../dist/${slug}/index.html`, import.meta.url), 'utf8')

        expect(html.includes('noindex, nofollow'), slug).toBe(!published)
        expect(html.includes('data-pagefind-body'), slug).toBe(published)
        expect(new RegExp(`<loc>[^<]*/${slug}/</loc>`).test(sitemap), slug).toBe(published)
        expect(llms.includes(markdownPath), slug).toBe(published)
        expect(llmsFull.includes(markdownPath), slug).toBe(published)
        expect(existsSync(new URL(`../dist/${slug}/index.md`, import.meta.url)), slug).toBe(published)
      }
    }
  })
})
