import { readdirSync, readFileSync } from 'node:fs'
import { parse } from 'node-html-parser'
import { describe, expect, it } from 'vitest'

const dist = new URL('../dist/', import.meta.url)
const page = (path: string) => parse(readFileSync(new URL(`.${path}index.html`, dist), 'utf8'))

function facets(path: string) {
  const values = page(path)
    .querySelectorAll('[data-pagefind-body] [data-pagefind-filter]')
    .map((tag) => tag.getAttribute('data-pagefind-filter')!.split(':'))
  const of = (key: string) => values.filter(([name]) => name === key).map(([, value]) => value)
  return { product: of('product'), language: of('language') }
}

const selectedProducts = (path: string) =>
  page(path)
    .querySelectorAll('strands-search [data-search-product][aria-pressed="true"]')
    .map((chip) => chip.getAttribute('data-search-product'))

describe('site search on built pages', () => {
  it('tags docs, landing, changelog and blog pages for the search filters', () => {
    expect(facets('/docs/user-guide/sdk/quickstart/python/')).toEqual({
      product: ['Harness SDK'],
      language: ['Python'],
    })
    expect(facets('/docs/user-guide/box/how-box-works/')).toEqual({
      product: ['Box'],
      language: ['Python', 'TypeScript', 'Rust'],
    })
    expect(facets('/box/').product).toEqual(['Box'])
    expect(facets('/changelog/sdk/typescript/')).toEqual({ product: ['Harness SDK'], language: ['TypeScript'] })
    expect(facets('/blog/strands-box-cli/').product).toEqual(['Blog', 'Box'])
  })

  it('starts the dialog with the page product selected', () => {
    expect(selectedProducts('/docs/user-guide/sdk/tools/')).toEqual(['Harness', 'Harness SDK'])
    expect(selectedProducts('/docs/user-guide/box/how-box-works/')).toEqual(['Box'])
    expect(selectedProducts('/blog/strands-box-cli/')).toEqual(['Blog'])
    expect(selectedProducts('/')).toEqual([])
  })

  it('ships no Pagefind UI stylesheet, whose global rules restyle the pages around it', () => {
    const css = readdirSync(new URL('_astro/', dist)).filter((file) => file.endsWith('.css'))
    const offenders = css.filter((file) =>
      /pagefind-ui|\.pf-/.test(readFileSync(new URL(`_astro/${file}`, dist), 'utf8'))
    )
    expect(offenders).toEqual([])
  })
})
