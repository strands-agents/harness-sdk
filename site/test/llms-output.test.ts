import { existsSync, readFileSync } from 'node:fs'

import { getCollection } from 'astro:content'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { parseExternalDocsConfig } from '../scripts/external-docs/schema'
import { SDK_LANGUAGES } from '../src/config/languages'
import { GET as getPageMarkdown, buildNotFoundMarkdown } from '../src/pages/[...slug]/index.md'
import { buildLlmsTxt } from '../src/pages/llms.txt'
import {
  LLMS_SCOPES,
  buildVariantLlmsTxt,
  docInScope,
  docLanguages,
  filterMarkdownToLanguage,
  llmsPath,
  llmsVariants,
  scopeById,
} from '../src/util/llms'
import { resolveHref } from '../src/util/links'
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

function docWithLanguages(
  id: string,
  title: string,
  languages?: string | string[],
  unsupportedLanguages?: string | string[]
): CollectionEntry<'docs'> {
  const entry = doc(id, title)
  return {
    ...entry,
    data: { ...entry.data, ...(languages && { languages }), ...(unsupportedLanguages && { unsupportedLanguages }) },
  } as CollectionEntry<'docs'>
}

describe('focused llms files', () => {
  const harness = scopeById('harness')
  const box = scopeById('box')

  it('lists every focused file in the root llms.txt', () => {
    const content = buildLlmsTxt([], [], [], [], [])

    expect(content).toContain('## Focused files')
    for (const variant of llmsVariants()) {
      expect(content, llmsPath(variant)).toContain(`(${llmsPath(variant)})`)
      expect(content, llmsPath(variant, true)).toContain(`(${llmsPath(variant, true)})`)
    }
  })

  it('keeps the root llms.txt section order, with the focused files first', () => {
    const sidebarDoc = doc('docs/user-guide/sdk/agents', 'Agents')
    const apiDoc = doc('docs/api/python/strands.agent', 'Agent API')
    const unlistedDoc = doc('docs/user-guide/sdk/unlisted', 'Unlisted')
    const sidebar: StarlightSidebarItem[] = [
      { label: 'Harness SDK', items: [{ label: 'Agents', slug: sidebarDoc.id }] },
    ]
    const content = buildLlmsTxt([sidebarDoc, apiDoc, unlistedDoc], sidebar, [], [], [])
    const headings = content.split('\n').filter((line) => line.startsWith('#'))

    expect(headings).toEqual([
      '# Strands Agents',
      '## Focused files',
      '## Frequently asked questions',
      '## Product landing pages',
      '## Harness SDK',
      '## Api Python',
      '## Additional documentation',
      '## Changelog',
    ])
  })

  it('combines the harness and Harness SDK, with one file per SDK language', () => {
    expect(harness.products).toEqual(['Harness', 'Harness SDK'])
    expect(llmsVariants().map((variant) => llmsPath(variant))).toEqual([
      '/harness/llms.txt',
      '/harness/python/llms.txt',
      '/harness/typescript/llms.txt',
      '/harness/rust/llms.txt',
      '/box/llms.txt',
      '/shell/llms.txt',
      '/stash/llms.txt',
      '/evals/llms.txt',
      '/decider/llms.txt',
    ])
  })

  it('assigns a page to a scope by its product', () => {
    expect(docInScope(doc('docs/user-guide/harness/quickstart', 'Harness'), harness)).toBe(true)
    expect(docInScope(doc('docs/user-guide/sdk/tools', 'Tools'), harness)).toBe(true)
    expect(docInScope(doc('docs/api/python/strands.agent', 'API'), harness)).toBe(true)
    expect(docInScope(doc('docs/integrations/tools/exa', 'Exa'), harness)).toBe(true)
    expect(docInScope(doc('docs/user-guide/box/policies', 'Policies'), harness)).toBe(false)
    expect(docInScope(doc('docs/user-guide/box/policies', 'Policies'), box)).toBe(true)
    expect(docInScope(doc('docs/labs/strands-decider/overview', 'Decider'), scopeById('decider'))).toBe(true)
    expect(docInScope(doc('docs/contribute', 'Contribute'), harness)).toBe(false)
  })

  it('reads a page language from its path, then frontmatter, then unsupported languages', () => {
    expect(docLanguages(doc('docs/user-guide/sdk/quickstart/rust', 'Rust'))).toEqual(['rust'])
    expect(docLanguages(docWithLanguages('docs/user-guide/sdk/a', 'A', 'Python'))).toEqual(['python'])
    expect(docLanguages(docWithLanguages('docs/user-guide/sdk/b', 'B', undefined, ['rust']))).toEqual([
      'python',
      'typescript',
    ])
    expect(docLanguages(doc('docs/user-guide/sdk/c', 'C'))).toEqual(['python', 'typescript', 'rust'])
  })

  it('keeps only the scope and language pages in a focused llms.txt', () => {
    const sdkAll = doc('docs/user-guide/sdk/agents', 'Agents')
    const sdkPython = docWithLanguages('docs/user-guide/sdk/python-only', 'Python only', 'Python')
    const boxDoc = doc('docs/user-guide/box/policies', 'Policies')
    const sidebar: StarlightSidebarItem[] = [
      { label: 'Harness SDK', items: [{ label: 'Agents', slug: sdkAll.id }] },
      {
        label: 'Box',
        items: [
          { label: 'Policies', slug: boxDoc.id },
          { label: 'Box home', link: '/box/' },
        ],
      },
    ]
    const docs = [sdkAll, sdkPython, boxDoc]

    const all = buildVariantLlmsTxt({ scope: harness }, docs, sidebar, [], [])
    expect(all).toContain(`/${sdkAll.id}/index.md`)
    expect(all).toContain(`/${sdkPython.id}/index.md`)
    expect(all).not.toContain(`/${boxDoc.id}/index.md`)
    expect(all).not.toContain('## Box')
    expect(all).toContain('## Language-specific files')
    expect(all).toContain('/harness/typescript/llms.txt')
    expect(all).not.toContain('## Frequently asked questions')
    expect(all).toContain('/harness/index.md')
    expect(all).toContain('/harness-sdk/index.md')
    expect(all).not.toContain('/box/index.md')

    const typescript = buildVariantLlmsTxt({ scope: harness, language: 'typescript' }, docs, sidebar, [], [])
    expect(typescript).toContain(`/${sdkAll.id}/index.md`)
    expect(typescript).not.toContain(`/${sdkPython.id}/index.md`)
    expect(typescript).toContain('/harness/llms.txt')
    expect(typescript).not.toContain('## Language-specific files')
  })
})

describe('filterMarkdownToLanguage', () => {
  const markdown = [
    'Intro',
    '',
    '(( tab "Python" ))',
    'py code',
    '(( /tab "Python" ))',
    '',
    '(( tab "TypeScript" ))',
    'ts code',
    '(( /tab "TypeScript" ))',
    '',
    '(( tab "OpenAI" ))',
    'provider text',
    '(( /tab "OpenAI" ))',
    '',
    'Outro',
    '',
    '## Implementation',
    '',
    '### Python',
    '',
    '- [repo/a.py](https://example.com/a.py)',
    '',
    '### TypeScript',
    '',
    '- [repo/a.ts](https://example.com/a.ts)',
    '',
  ].join('\n')

  it('drops other languages and unwraps the kept language', () => {
    expect(filterMarkdownToLanguage(markdown, 'python')).toBe(
      [
        'Intro',
        '',
        'py code',
        '',
        '(( tab "OpenAI" ))',
        'provider text',
        '(( /tab "OpenAI" ))',
        '',
        'Outro',
        '',
        '## Implementation',
        '',
        '### Python',
        '',
        '- [repo/a.py](https://example.com/a.py)',
        '',
      ].join('\n')
    )
  })

  it('drops sections headed by another language, but not code comments', () => {
    const landing = [
      '## Run your first agent',
      '',
      '### Python',
      '',
      '```python',
      '# TypeScript',
      'agent = create_harness()',
      '```',
      '',
      '### TypeScript',
      '',
      '```typescript',
      'const agent = await createHarness()',
      '```',
      '',
      '## Capabilities',
      '',
      'Tools.',
    ].join('\n')

    expect(filterMarkdownToLanguage(landing, 'python')).toBe(
      [
        '## Run your first agent',
        '',
        '### Python',
        '',
        '```python',
        '# TypeScript',
        'agent = create_harness()',
        '```',
        '',
        '## Capabilities',
        '',
        'Tools.',
      ].join('\n')
    )
  })

  it('drops the Implementation section when no source matches the language', () => {
    expect(filterMarkdownToLanguage(markdown, 'rust')).toBe(
      ['Intro', '', '(( tab "OpenAI" ))', 'provider text', '(( /tab "OpenAI" ))', '', 'Outro', ''].join('\n')
    )
  })
})

describe('focused llms links in docs', () => {
  const page = '/docs/user-guide/build-with-ai/'

  it.each([
    ['/harness/python/llms.txt', '/harness/python/llms.txt'],
    ['/box/llms-full.txt', '/box/llms-full.txt'],
    ['/llms.txt', '/llms.txt'],
    ['llms.txt', '/llms.txt'],
    ['../../llms-full.txt', '/llms-full.txt'],
    ['../../../harness/python/llms.txt', '/harness/python/llms.txt'],
    ['../../../box/llms.txt', '/box/llms.txt'],
  ])('resolves %s to %s', (href, expected) => {
    expect(resolveHref(href, page, new Set())).toEqual({ resolvedHref: expected, found: true })
  })

  it.each(['https://strandsagents.com/box/llms.txt', 'https://example.com/llms.txt'])(
    'leaves the full URL %s unchanged',
    (href) => {
      expect(resolveHref(href, page, new Set())).toEqual({ resolvedHref: href, found: true })
    }
  )
})

describe('focused llms output', () => {
  const read = (path: string) => readFileSync(new URL(`../dist${path}`, import.meta.url), 'utf8')

  it('publishes every focused file', () => {
    for (const variant of llmsVariants()) {
      expect(existsSync(new URL(`../dist${llmsPath(variant)}`, import.meta.url)), llmsPath(variant)).toBe(true)
      expect(existsSync(new URL(`../dist${llmsPath(variant, true)}`, import.meta.url)), llmsPath(variant, true)).toBe(
        true
      )
    }
  })

  it('lists every live page of a product in its focused llms.txt', async () => {
    const docs = await getCollection('docs', ({ id, data }) => id !== '404' && !data.draft)
    for (const scope of LLMS_SCOPES) {
      const llms = read(llmsPath({ scope }))
      const missing = docs
        .filter((entry) => docInScope(entry, scope))
        .filter((entry) => existsSync(new URL(`../dist/${entry.id}/index.md`, import.meta.url)))
        .filter((entry) => !llms.includes(`/${entry.id}/index.md`))
        .map((entry) => entry.id)
      expect(missing, scope.id).toEqual([])
    }
  })

  it('keeps only one SDK language in each harness language file', () => {
    for (const language of scopeById('harness').languages) {
      const full = read(`/harness/${language}/llms-full.txt`)
      expect(full.length, language).toBeGreaterThan(10_000)
      for (const label of ['Python', 'TypeScript', 'Rust']) {
        expect(full, `${language}: ${label} tab marker`).not.toContain(`(( tab "${label}" ))`)
      }
    }
  })

  it('links every focused file from the AI coding agents page', () => {
    const markdown = read('/docs/user-guide/build-with-ai/index.md')
    for (const variant of llmsVariants()) {
      expect(markdown, llmsPath(variant)).toContain(`(${llmsPath(variant)})`)
      expect(markdown, llmsPath(variant, true)).toContain(`(${llmsPath(variant, true)})`)
    }
  })

  it('points the root files and the harness landing pages to the language files', () => {
    for (const path of [
      '/llms.txt',
      '/llms-full.txt',
      '/harness/index.md',
      '/harness-sdk/index.md',
      '/harness/llms.txt',
    ]) {
      const content = read(path)
      for (const language of ['python', 'typescript', 'rust']) {
        expect(content, `${path}: ${language}`).toContain(`/harness/${language}/llms.txt`)
      }
    }
    for (const slug of ['box', 'shell', 'stash', 'evals', 'decider']) {
      expect(read(`/${slug}/index.md`), slug).toContain(`/${slug}/llms.txt`)
    }
  })
})
