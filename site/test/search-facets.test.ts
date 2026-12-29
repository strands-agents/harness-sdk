import { afterEach, describe, expect, it, vi } from 'vitest'
import { SDK_LANGUAGES } from '../src/config/languages'
import {
  ALL_SEARCH_OPTION,
  BLOG_SEARCH_PRODUCT,
  HARNESS_SEARCH_OPTION,
  defaultSearchOption,
  pageSearchLanguages,
  pageSearchProducts,
  searchProductOptions,
} from '../src/util/search-facets'

describe('searchProductOptions', () => {
  it('lists All, Harness + SDK, the other navbar products in order, then Blog', () => {
    expect(searchProductOptions().map((option) => option.label)).toEqual([
      ALL_SEARCH_OPTION,
      HARNESS_SEARCH_OPTION,
      'Box',
      'Shell',
      'Evals',
      'Decider',
      'Stash',
      BLOG_SEARCH_PRODUCT,
    ])
  })

  it('searches every product for All and both Harness products for Harness + SDK', () => {
    const products = (label: string) => searchProductOptions().find((option) => option.label === label)?.products
    expect(products(ALL_SEARCH_OPTION)).toEqual([])
    expect(products(HARNESS_SEARCH_OPTION)).toEqual(['Harness', 'Harness SDK'])
    expect(products('Box')).toEqual(['Box'])
  })

  it('offers a language filter only for Harness + SDK', () => {
    const withLanguages = searchProductOptions().filter((option) => option.hasLanguages)
    expect(withLanguages.map((option) => option.label)).toEqual([HARNESS_SEARCH_OPTION])
  })
})

describe('pageSearchProducts', () => {
  it.each([
    ['/docs/user-guide/harness/quickstart/', ['Harness']],
    ['/docs/user-guide/sdk/tools/', ['Harness SDK']],
    ['/docs/api/python/strands.agent/', ['Harness SDK']],
    ['/docs/user-guide/box/policies/', ['Box']],
    ['/docs/user-guide/strands-decider/quickstart/', ['Decider']],
    ['/docs/learning/how-agents-really-work/', ['Harness SDK']],
    ['/box/', ['Box']],
    ['/harness-sdk/', ['Harness SDK']],
    ['/changelog/sdk/python/', ['Harness SDK']],
    ['/changelog/box/v0.4.0/', ['Box']],
    ['/blog/', [BLOG_SEARCH_PRODUCT]],
    ['/docs/integrations/model-providers/cohere/', ['Harness SDK']],
    ['/examples/python/agents-workflows/', ['Harness SDK']],
    ['/docs/contribute/', []],
    ['/changelog/cli/', []],
  ])('tags %s with %j', (pathname, expected) => {
    expect(pageSearchProducts(pathname)).toEqual(expected)
  })

  it('tags a blog post with Blog first, then its products', () => {
    expect(pageSearchProducts('/blog/launch/', ['box', 'harness-sdk', 'community'])).toEqual([
      BLOG_SEARCH_PRODUCT,
      'Box',
      'Harness SDK',
    ])
  })
})

describe('pageSearchLanguages', () => {
  it('tags a page written for one language with that language', () => {
    expect(pageSearchLanguages('/docs/user-guide/sdk/quickstart/python/', SDK_LANGUAGES)).toEqual(['Python'])
    expect(pageSearchLanguages('/docs/api/typescript/Agent/', SDK_LANGUAGES)).toEqual(['TypeScript'])
    expect(pageSearchLanguages('/changelog/sdk/rust/', SDK_LANGUAGES)).toEqual(['Rust'])
    expect(pageSearchLanguages('/changelog/sdk/python-v1.23.0/', SDK_LANGUAGES)).toEqual(['Python'])
    expect(pageSearchLanguages('/changelog/harness/typescript-v0.2.0/', SDK_LANGUAGES)).toEqual(['TypeScript'])
  })

  it('tags a page with every language it documents', () => {
    expect(pageSearchLanguages('/docs/user-guide/sdk/memory/', ['python', 'typescript'])).toEqual([
      'Python',
      'TypeScript',
    ])
    expect(pageSearchLanguages('/docs/user-guide/box/policies/', SDK_LANGUAGES)).toEqual([
      'Python',
      'TypeScript',
      'Rust',
    ])
  })

  it('tags pages outside the multi-language products with every language', () => {
    expect(pageSearchLanguages('/docs/user-guide/box/reference/python/', ['python'])).toEqual([
      'Python',
      'TypeScript',
      'Rust',
    ])
  })
})

describe('defaultSearchOption', () => {
  it('starts on the page product', () => {
    expect(defaultSearchOption(['Box'])).toBe('Box')
  })

  it('starts on Harness + SDK from either Harness product', () => {
    expect(defaultSearchOption(['Harness'])).toBe(HARNESS_SEARCH_OPTION)
    expect(defaultSearchOption(['Harness SDK'])).toBe(HARNESS_SEARCH_OPTION)
  })

  it('starts on Blog on a blog post, whatever the post is about', () => {
    expect(defaultSearchOption([BLOG_SEARCH_PRODUCT, 'Harness SDK'])).toBe(BLOG_SEARCH_PRODUCT)
  })

  it('starts on All on a page without a product', () => {
    expect(defaultSearchOption([])).toBe(ALL_SEARCH_OPTION)
  })
})

describe('under a non-root site base', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('strips the base before reading changelog and blog paths', () => {
    vi.stubEnv('BASE_URL', '/pr-cms-42/')
    expect(pageSearchProducts('/pr-cms-42/changelog/sdk/python/')).toEqual(['Harness SDK'])
    expect(pageSearchLanguages('/pr-cms-42/changelog/sdk/python/')).toEqual(['Python'])
    expect(pageSearchProducts('/pr-cms-42/blog/launch/', ['box'])).toEqual([BLOG_SEARCH_PRODUCT, 'Box'])
  })

  it('reads SDK routes and ignores language segments outside the multi-language products', () => {
    vi.stubEnv('BASE_URL', '/pr-cms-42/')
    expect(pageSearchLanguages('/pr-cms-42/docs/user-guide/sdk/quickstart/python/')).toEqual(['Python'])
    expect(pageSearchLanguages('/pr-cms-42/examples/typescript/workshop/')).toEqual(['TypeScript'])
    expect(pageSearchLanguages('/pr-cms-42/docs/user-guide/box/reference/python/')).toEqual([
      'Python',
      'TypeScript',
      'Rust',
    ])
    expect(pageSearchLanguages('/pr-cms-42/blog/tags/rust/')).toEqual(['Python', 'TypeScript', 'Rust'])
  })
})
