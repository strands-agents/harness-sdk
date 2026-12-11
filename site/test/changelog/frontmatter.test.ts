import { describe, expect, it } from 'vitest'
import { FrontmatterError, extractFrontmatter } from '../../scripts/changelog/frontmatter'

describe('extractFrontmatter', () => {
  it('parses a minimal frontmatter block', () => {
    const content = '---\nsdk: sdk\nversion: "1.0.0"\n---\nbody'
    expect(extractFrontmatter(content)).toEqual({ sdk: 'sdk', version: '1.0.0' })
  })

  it('accepts CRLF line endings', () => {
    const content = '---\r\nsdk: evals\r\nversion: "1.0.0"\r\n---\r\nbody'
    expect(extractFrontmatter(content)).toEqual({ sdk: 'evals', version: '1.0.0' })
  })

  it('strips a UTF-8 BOM before the fence', () => {
    const content = '﻿---\nsdk: box\n---\n'
    expect(extractFrontmatter(content)).toEqual({ sdk: 'box' })
  })

  it('rejects content without an opening fence', () => {
    expect(() => extractFrontmatter('sdk: shell\n')).toThrow(FrontmatterError)
  })

  it('rejects content whose fence never terminates', () => {
    expect(() => extractFrontmatter('---\nsdk: cli\n')).toThrow(FrontmatterError)
  })
})
