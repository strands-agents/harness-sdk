import { describe, it, expect } from 'vitest'
import path from 'node:path'
import { loadNavbarFromConfig, loadProductsFromConfig } from '../src/sidebar'
import { PRODUCT_RELEASE_STREAM } from '../src/config/changelog'
import {
  changelogHrefForProduct,
  documentationIssueHref,
  issueRepositoryForProduct,
  PRODUCT_ISSUE_REPOSITORY,
} from '../src/config/footer'

const configPath = path.resolve('./src/config/navigation.yml')

// currentProduct() resolves a page to its product by matching the navbar
// entry's label against products[].label. If those drift (a rename touches
// one but not the other), that product silently loses its hub hero and sidebar
// box, with no build error. These tests make that drift loud.
describe('product identity wiring', () => {
  const navbar = loadNavbarFromConfig(configPath)
  const products = loadProductsFromConfig(configPath)

  it('every product has a matching navbar entry with a basePath', () => {
    for (const p of products) {
      const nav = navbar.find((l) => l.label === p.label)
      expect(nav, `navbar entry for product label "${p.label}"`).toBeDefined()
      expect(nav?.basePath, `basePath for "${p.label}"`).toBeTruthy()
    }
  })

  it('every product has a release-stream entry for the docs footer', () => {
    for (const p of products) {
      expect(PRODUCT_RELEASE_STREAM, `PRODUCT_RELEASE_STREAM entry for "${p.label}"`).toHaveProperty([p.label])
    }
    expect(PRODUCT_RELEASE_STREAM).toEqual({
      Harness: 'harness',
      'Harness SDK': 'sdk',
      Shell: 'shell',
      Box: 'box',
      Stash: null,
      Evals: 'evals',
      Decider: null,
    })
  })

  it('every product routes issues to its owning repository', () => {
    for (const p of products) {
      expect(PRODUCT_ISSUE_REPOSITORY, `PRODUCT_ISSUE_REPOSITORY entry for "${p.label}"`).toHaveProperty([p.label])
    }
    expect(PRODUCT_ISSUE_REPOSITORY).toEqual({
      Harness: 'harness-sdk',
      'Harness SDK': 'harness-sdk',
      Shell: 'shell',
      Box: 'box',
      Stash: 'stash',
      Evals: 'evals',
      Decider: 'strands-agents/strands-decider',
    })
  })

  it('every product has a display name and a slash slug', () => {
    for (const p of products) {
      expect(p.name, `name for "${p.label}"`).toMatch(/^Strands /)
      expect(p.slug, `slug for "${p.label}"`).toMatch(/^\/[a-z-]+$/)
    }
  })

  it('places Stash directly after Decider in the Docs dropdown', () => {
    const labels = products.map((product) => product.label)
    expect(labels.indexOf('Stash')).toBe(labels.indexOf('Decider') + 1)
    expect(products.find((product) => product.label === 'Stash')).toMatchObject({
      accent: 'cyan',
      navDescription: 'Mount agent context sources as files.',
    })
  })

  it('every product resolves from its docs hub href', async () => {
    const { currentProduct } = await import('../src/util/current-product')
    for (const p of products) {
      const docsHref = p.docsHref ?? p.href
      const resolved = currentProduct(docsHref)
      expect(resolved?.label, `currentProduct("${docsHref}")`).toBe(p.label)
    }
    expect(currentProduct('/docs/learning/how-agents-really-work/')).toBeUndefined()
  })

  it('keeps product landing pages separate from their docs hubs', () => {
    const box = products.find((product) => product.label === 'Box')
    expect(box?.href).toBe('/box/')
    expect(box?.docsHref).toBe('/docs/user-guide/box/')

    const decider = products.find((product) => product.label === 'Decider')
    expect(decider?.href).toBe('/decider/')
    expect(decider?.docsHref).toBe('/docs/user-guide/strands-decider/quickstart/')
  })
})

describe('docs footer links', () => {
  it('links to the product changelog page and leaves site-wide links generic', () => {
    expect(changelogHrefForProduct('/changelog/', 'box')).toBe('/changelog/box/')
    expect(changelogHrefForProduct('/changelog/', 'sdk')).toBe('/changelog/sdk/')
    expect(changelogHrefForProduct('/preview/changelog/', 'shell')).toBe('/preview/changelog/shell/')
    expect(changelogHrefForProduct('/changelog/', undefined)).toBe('/changelog/')
  })

  it('uses the documentation form in harness-sdk', () => {
    const pageUrl = 'https://strandsagents.com/docs/user-guide/sdk/'
    const url = new URL(documentationIssueHref(issueRepositoryForProduct('Harness SDK'), pageUrl))
    expect(url.pathname).toBe('/strands-agents/harness-sdk/issues/new')
    expect(url.searchParams.get('template')).toBe('documentation_improvement.yml')
    expect(url.searchParams.get('documentation-section')).toBe(pageUrl)
    expect(issueRepositoryForProduct(undefined)).toBe('harness-sdk')
  })

  it('prefills a generic issue in product repositories without the documentation form', () => {
    const pageUrl = 'https://strandsagents.com/docs/user-guide/box/'
    const url = new URL(documentationIssueHref(issueRepositoryForProduct('Box'), pageUrl))
    expect(url.pathname).toBe('/strands-agents/box/issues/new')
    expect(url.searchParams.get('template')).toBeNull()
    expect(url.searchParams.get('title')).toBe('Documentation issue')
    expect(url.searchParams.get('body')).toContain(pageUrl)
  })

  it('routes Decider issues to the strands-labs repository', () => {
    const pageUrl = 'https://strandsagents.com/docs/user-guide/strands-decider/quickstart/'
    const url = new URL(documentationIssueHref(issueRepositoryForProduct('Decider'), pageUrl))
    expect(url.pathname).toBe('/strands-agents/strands-decider/issues/new')
    expect(url.searchParams.get('body')).toContain(pageUrl)
  })
})
