import { afterEach, describe, it, expect, vi } from 'vitest'
import { getBlogPostPages, getPublishedPosts, tagToSlug, slugToTag, formatDate } from '../src/util/blog'
import { blogSchema } from '../src/content.config'

vi.mock('astro:content', async (importOriginal) => {
  const content = await importOriginal<typeof import('astro:content')>()
  return {
    ...content,
    getCollection: (_collection: string, filter: (entry: { data: { draft: boolean; preview?: boolean } }) => boolean) =>
      Promise.resolve(
        [
          { id: 'published', data: { draft: false, date: new Date('2026-12-01') } },
          { id: 'preview-draft', data: { draft: true, preview: true, date: new Date('2026-12-02') } },
          { id: 'private-draft', data: { draft: true, date: new Date('2026-12-03') } },
        ].filter(filter)
      ),
  }
})

describe('blog post visibility', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('generates an opt-in draft page only in the PR preview build and omits it from listings', async () => {
    vi.stubEnv('PROD', true)
    vi.stubEnv('BASE_URL', '/pr-cms-123/')
    expect((await getBlogPostPages()).map(({ id }) => id)).toEqual(['published', 'preview-draft'])
    expect((await getPublishedPosts()).map(({ id }) => id)).toEqual(['published'])

    vi.stubEnv('BASE_URL', '/')
    expect((await getBlogPostPages()).map(({ id }) => id)).toEqual(['published'])
  })
})

describe('tagToSlug', () => {
  it('converts tags to URL-safe slugs', () => {
    expect(tagToSlug('Open Source')).toBe('open-source')
    expect(tagToSlug('Case Studies')).toBe('case-studies')
    expect(tagToSlug('Architecture')).toBe('architecture')
    expect(tagToSlug('Tutorials')).toBe('tutorials')
  })

  it('handles multiple spaces', () => {
    expect(tagToSlug('Some  Tag')).toBe('some-tag')
  })

  it('handles single word', () => {
    expect(tagToSlug('Benchmarks')).toBe('benchmarks')
  })
})

describe('slugToTag', () => {
  const allTags = ['Architecture', 'Tutorials', 'Production', 'Benchmarks', 'Open Source', 'Case Studies']

  it('finds original tag from slug', () => {
    expect(slugToTag('open-source', allTags)).toBe('Open Source')
    expect(slugToTag('case-studies', allTags)).toBe('Case Studies')
    expect(slugToTag('architecture', allTags)).toBe('Architecture')
    expect(slugToTag('tutorials', allTags)).toBe('Tutorials')
    expect(slugToTag('production', allTags)).toBe('Production')
    expect(slugToTag('benchmarks', allTags)).toBe('Benchmarks')
  })

  it('returns undefined for unknown slugs', () => {
    expect(slugToTag('nonexistent', allTags)).toBeUndefined()
  })
})

describe('formatDate', () => {
  it('formats dates in readable US format', () => {
    const date = new Date('2026-02-20T00:00:00Z')
    const result = formatDate(date)
    expect(result).toContain('February')
    expect(result).toContain('2026')
    expect(result).toContain('20')
  })

  it('handles different months', () => {
    const date = new Date('2025-12-15T12:00:00Z')
    const result = formatDate(date)
    expect(result).toContain('December')
    expect(result).toContain('2025')
  })
})

describe('blogSchema product', () => {
  const base = { title: 't', date: '2026-12-01', description: 'd', authors: ['strands-team'] }

  it('accepts one or more kebab-case keys, including new ones', () => {
    expect(blogSchema.parse({ ...base, product: ['box'] }).product).toEqual(['box'])
    expect(blogSchema.parse({ ...base, product: ['harness', 'harness-sdk'] }).product).toEqual([
      'harness',
      'harness-sdk',
    ])
    expect(blogSchema.safeParse({ ...base, product: ['factory'] }).success).toBe(true)
  })

  it('rejects a repeated product key', () => {
    expect(blogSchema.safeParse({ ...base, product: ['box', 'box'] }).success).toBe(false)
  })

  it('rejects a post without authors', () => {
    expect(blogSchema.safeParse({ ...base, authors: [], product: ['box'] }).success).toBe(false)
  })

  it('rejects a missing, empty or non-kebab-case product', () => {
    expect(blogSchema.safeParse(base).success).toBe(false)
    expect(blogSchema.safeParse({ ...base, product: [] }).success).toBe(false)
    expect(blogSchema.safeParse({ ...base, product: ['Strands Box'] }).success).toBe(false)
  })
})
