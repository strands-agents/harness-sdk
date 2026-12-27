import { readdirSync, readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

const dist = new URL('../dist/', import.meta.url)
const pages = readdirSync(dist, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.html'))
const EXPECT_LINK = /<link rel="expect" href="#([^"]+)" blocking="render"\s*\/?>/

describe('render-blocking link', () => {
  const blocked = pages
    .map((file) => ({ file, html: readFileSync(new URL(file, dist), 'utf8') }))
    .filter(({ html }) => EXPECT_LINK.test(html))

  it('is on the docs pages', () => {
    expect(blocked.map(({ file }) => file)).toContain('docs/user-guide/sdk/plugins/index.html')
  })

  // A missing target holds the first paint until the whole page is parsed.
  it('points at an element every page has', () => {
    const missing = blocked
      .filter(({ html }) => !html.includes(`id="${EXPECT_LINK.exec(html)?.[1]}"`))
      .map(({ file }) => file)

    expect(missing).toEqual([])
  })
})
