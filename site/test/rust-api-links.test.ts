import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { invalidRustApiLinks } from '../scripts/rust-api-links'

describe('Rust API links', () => {
  it('target generated rustdoc pages and anchors', () => {
    const errors = invalidRustApiLinks(resolve('src/content/docs'), resolve('public/docs/api/rust/reference'))

    expect(errors).toEqual([])
  })

  it('validates non-HTML rustdoc targets instead of silently ignoring them', () => {
    const root = mkdtempSync(join(tmpdir(), 'rust-api-links-'))
    const docs = join(root, 'docs')
    const rustdoc = join(root, 'rustdoc')

    try {
      mkdirSync(docs)
      mkdirSync(rustdoc)
      writeFileSync(join(docs, 'page.mdx'), '[missing](@api/rust/search-index.js)')

      expect(invalidRustApiLinks(docs, rustdoc)).toEqual(['page.mdx:1: missing Rust API page search-index.js'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
