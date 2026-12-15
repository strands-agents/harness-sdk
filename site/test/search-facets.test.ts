import { describe, expect, it } from 'vitest'
import { SDK_LANGUAGES } from '../src/config/languages'
import {
  BLOG_SEARCH_PRODUCT,
  defaultSearchProducts,
  pageSearchLanguages,
  pageSearchProducts,
  searchProductOptions,
} from '../src/util/search-facets'

describe('searchProductOptions', () => {
  it('lists the navbar products in order, then Blog', () => {
    expect(searchProductOptions().map((option) => option.label)).toEqual([
      'Harness',
      'Harness SDK',
      'Box',
      'Shell',
      'Evals',
      'Decider',
      'Stash',
      BLOG_SEARCH_PRODUCT,
    ])
  })

  it('offers a language filter for Harness and Harness SDK only', () => {
    const withLanguages = searchProductOptions().filter((option) => option.hasLanguages)
    expect(withLanguages.map((option) => option.label)).toEqual(['Harness', 'Harness SDK'])
  })
})

describe('pageSearchProducts', () => {
  it.each([
    ['/docs/user-guide/harness/quickstart/', ['Harness']],
    ['/docs/user-guide/sdk/tools/', ['Harness SDK']],
    ['/docs/api/python/strands.agent/', ['Harness SDK']],
    ['/docs/user-guide/box/policies/', ['Box']],
    ['/docs/labs/strands-decider/overview/', ['Decider']],
    ['/box/', ['Box']],
    ['/harness-sdk/', ['Harness SDK']],
    ['/changelog/sdk/python/', ['Harness SDK']],
    ['/changelog/box/v0.4.0/', ['Box']],
    ['/blog/', [BLOG_SEARCH_PRODUCT]],
    ['/docs/integrations/tools/', []],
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
    expect(pageSearchLanguages('/changelog/harness/rust/v0.2.0/', SDK_LANGUAGES)).toEqual(['Rust'])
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
})

describe('defaultSearchProducts', () => {
  it('selects the page product', () => {
    expect(defaultSearchProducts(['Box'])).toEqual(['Box'])
  })

  it('selects Harness and Harness SDK together from either', () => {
    expect(defaultSearchProducts(['Harness'])).toEqual(['Harness', 'Harness SDK'])
    expect(defaultSearchProducts(['Harness SDK'])).toEqual(['Harness', 'Harness SDK'])
  })

  it('selects Blog on a blog post, whatever the post is about', () => {
    expect(defaultSearchProducts([BLOG_SEARCH_PRODUCT, 'Harness SDK'])).toEqual([BLOG_SEARCH_PRODUCT])
  })

  it('selects nothing (every product) on a page without a product', () => {
    expect(defaultSearchProducts([])).toEqual([])
  })
})
