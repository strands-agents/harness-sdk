import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { PRODUCT_LANDINGS } from '../src/config/product-landing'
import { products } from '../src/config/navbar'
import { siteLink } from '../src/util/links'

function readOutput(path: string) {
  return readFileSync(new URL(`../dist/${path}`, import.meta.url), 'utf8')
}

describe('single-example product landings', () => {
  it('publishes each standalone page and its highlighted example', () => {
    const homepage = readOutput('index.md')
    const llms = readOutput('llms.txt')
    const llmsFull = readOutput('llms-full.txt')
    const sitemap = readOutput('sitemap-0.xml')

    for (const { slug, headline, example, install, features } of PRODUCT_LANDINGS) {
      const path = `${slug}/index.md`
      const page = new JSDOM(readOutput(`${slug}/index.html`)).window.document
      const panel = page.querySelector(`[data-fixed-code] [data-lang-code="${example.language}"]`)
      const lines = panel?.querySelectorAll('.toolkit__card-terminal-line') ?? []
      const fencedExample = `\`\`\`${example.language}\n${example.source}\n\`\`\``
      const product = products.find((item) => item.slug === `/${slug}`)

      expect(page.querySelector('main h1')?.textContent, slug).toBe(headline)
      expect(page.querySelector('main [data-command-pill]')?.getAttribute('data-command'), slug).toBe(install)
      expect(page.querySelectorAll('main .product-feature'), slug).toHaveLength(features.length)
      expect(page.querySelector('main language-toggle'), slug).toBeNull()
      expect(panel?.hasAttribute('hidden'), slug).toBe(false)
      expect(panel?.querySelector('[style*="light-dark("]'), slug).not.toBeNull()
      expect(Array.from(lines, (line) => line.textContent).join('\n'), slug).toBe(example.source)
      expect(product?.href, slug).toMatch(new RegExp(`/${slug}/$`))
      expect(readOutput(path), slug).toContain(fencedExample)
      expect(homepage, slug).toContain(siteLink(`/${path}`))
      expect(llms, slug).toContain(siteLink(`/${path}`))
      expect(llmsFull, slug).toContain(fencedExample)
      expect(llmsFull, slug).toContain(`Source: ${siteLink(`/${path}`)}`)
      expect(sitemap, slug).toContain(`${siteLink(`/${slug}/`)}</loc>`)
    }
  })
})
