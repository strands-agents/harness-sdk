import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { invalidRustApiLinks } from '../scripts/rust-api-links'

describe('Rust API links', () => {
  it('target generated rustdoc pages and anchors', () => {
    const errors = invalidRustApiLinks(resolve('src/content/docs'), resolve('public/docs/api/rust/reference'))

    expect(errors).toEqual([])
  })
})
