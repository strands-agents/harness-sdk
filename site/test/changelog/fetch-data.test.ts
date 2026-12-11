import { describe, expect, it } from 'vitest'
import { parseRepo } from '../../scripts/changelog/fetch-data'

describe('parseRepo', () => {
  it('accepts a bare owner/repo', () => {
    expect(parseRepo('strands-agents/harness-sdk')).toBe('strands-agents/harness-sdk')
  })

  it('accepts dots, dashes, underscores in both segments', () => {
    expect(parseRepo('My.Org_1/my-repo.name_2')).toBe('My.Org_1/my-repo.name_2')
  })

  it('returns null for an unset value', () => {
    expect(parseRepo(undefined)).toBeNull()
    expect(parseRepo('')).toBeNull()
  })

  it('rejects embedded shell metacharacters', () => {
    expect(() => parseRepo('strands-agents/harness-sdk; rm -rf /')).toThrow()
    expect(() => parseRepo('strands-agents/harness-sdk$(id)')).toThrow()
    expect(() => parseRepo('strands-agents/harness-sdk\nmain')).toThrow()
  })

  it('rejects a slug without a slash', () => {
    expect(() => parseRepo('harness-sdk')).toThrow()
  })

  it('rejects path traversal', () => {
    expect(() => parseRepo('strands-agents/../..')).toThrow()
    expect(() => parseRepo('strands-agents/harness/sdk')).toThrow()
  })
})
