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

const selectedOptions = (path: string) =>
  page(path)
    .querySelectorAll('strands-search [data-search-option][aria-pressed="true"]')
    .map((option) => option.getAttribute('data-search-option'))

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

  it('tags pages with the languages their frontmatter documents', () => {
    expect(facets('/docs/user-guide/migrate/strands-agents-tools/').language).toEqual(['Python'])
    expect(facets('/docs/user-guide/shell/security/').language).toEqual(['Python', 'TypeScript'])
  })

  it('starts the dialog on one entry for the page', () => {
    expect(selectedOptions('/docs/user-guide/sdk/tools/')).toEqual(['Harness + SDK'])
    expect(selectedOptions('/docs/user-guide/box/how-box-works/')).toEqual(['Box'])
    expect(selectedOptions('/blog/strands-box-cli/')).toEqual(['Blog'])
    expect(selectedOptions('/')).toEqual(['All'])
  })

  it('ships no Pagefind UI stylesheet, whose global rules restyle the pages around it', () => {
    const css = readdirSync(new URL('_astro/', dist)).filter((file) => file.endsWith('.css'))
    const offenders = css.filter((file) =>
      /pagefind-ui|\.pf-/.test(readFileSync(new URL(`_astro/${file}`, dist), 'utf8'))
    )
    expect(offenders).toEqual([])
  })
})
