import { describe, expect, it } from 'vitest'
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
  it('lists All, Harness + SDK, the navbar products in order, then Blog', () => {
    expect(searchProductOptions().map((option) => option.label)).toEqual([
      ALL_SEARCH_OPTION,
      HARNESS_SEARCH_OPTION,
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

  it('searches every product for All and both Harness products for Harness + SDK', () => {
    const products = (label: string) => searchProductOptions().find((option) => option.label === label)?.products
    expect(products(ALL_SEARCH_OPTION)).toEqual([])
    expect(products(HARNESS_SEARCH_OPTION)).toEqual(['Harness', 'Harness SDK'])
    expect(products('Box')).toEqual(['Box'])
  })

  it('offers a language filter only for entries that search Harness or Harness SDK', () => {
    const withLanguages = searchProductOptions().filter((option) => option.hasLanguages)
    expect(withLanguages.map((option) => option.label)).toEqual([HARNESS_SEARCH_OPTION, 'Harness', 'Harness SDK'])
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
