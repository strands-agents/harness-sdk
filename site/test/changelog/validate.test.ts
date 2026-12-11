import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateDir } from '../../scripts/changelog/validate'

let root: string | undefined
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

function dataDirWith(files: Record<string, string>): string {
  root = mkdtempSync(join(tmpdir(), 'validate-'))
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, 'changelog', rel)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, body)
  }
  return root
}

const validFile = [
  '---',
  'sdk: box',
  'version: "0.1.0"',
  'tag: v0.1.0',
  'date: 2026-05-21',
  'releaseUrl: https://github.com/strands-agents/box/releases/tag/v0.1.0',
  'packageUrl: https://pypi.org/project/strands-agents-box/0.1.0/',
  'entries: []',
  '---',
  '',
].join('\n')

describe('validateDir', () => {
  it('reports no errors for a schema-valid file', () => {
    const dir = dataDirWith({ 'box/v0.1.0.md': validFile })
    const result = validateDir(dir)
    expect(result).toEqual({ total: 1, errors: [] })
  })

  it('throws when the changelog/ folder is missing', () => {
    root = mkdtempSync(join(tmpdir(), 'validate-'))
    expect(() => validateDir(root!)).toThrow(/no changelog\/ folder/)
  })

  it('reports a schema failure (bad sdk value)', () => {
    const dir = dataDirWith({
      'bogus/v0.1.0.md': validFile.replace('sdk: box', 'sdk: not-an-sdk'),
    })
    const result = validateDir(dir)
    expect(result.errors.length).toBeGreaterThan(0)
    expect(result.errors[0].path).toBe('sdk')
  })

  it('reports a missing frontmatter fence', () => {
    const dir = dataDirWith({ 'box/v0.2.0.md': 'no fence here' })
    const result = validateDir(dir)
    expect(result.errors).toEqual([expect.objectContaining({ message: 'no frontmatter fence' })])
  })

  it('reports an unterminated frontmatter fence', () => {
    const dir = dataDirWith({ 'box/v0.3.0.md': '---\nsdk: box\n' })
    const result = validateDir(dir)
    expect(result.errors).toEqual([expect.objectContaining({ message: 'unterminated frontmatter' })])
  })
})
