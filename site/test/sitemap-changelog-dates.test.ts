import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readChangelogFrontmatterDates } from '../src/plugins/sitemap-lastmod'

let root: string | undefined
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

function fixture(files: Record<string, string>): string {
  root = mkdtempSync(join(tmpdir(), 'changelog-dates-'))
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, body)
  }
  return root
}

describe('readChangelogFrontmatterDates', () => {
  it('returns [] for a missing directory', () => {
    expect(readChangelogFrontmatterDates('/does/not/exist')).toEqual([])
  })

  it('reads string dates from frontmatter', () => {
    const dir = fixture({
      'sdk/python-v1.0.0.md': '---\nsdk: sdk\ndate: 2026-05-21\n---\n',
    })
    expect(readChangelogFrontmatterDates(dir)).toEqual([
      ['sdk/python-v1.0.0.md', new Date('2026-05-21').toISOString()],
    ])
  })

  it('reads unquoted YAML Date values', () => {
    // js-yaml decodes bare ISO date scalars as Date objects.
    const dir = fixture({
      'box/v0.1.0.md': '---\nsdk: box\ndate: 2026-11-04\n---\n',
    })
    const [[name, iso]] = readChangelogFrontmatterDates(dir)
    expect(name).toBe('box/v0.1.0.md')
    expect(iso.startsWith('2026-11-04')).toBe(true)
  })

  it('skips files whose date is unparseable', () => {
    const dir = fixture({
      'cli/v0.1.0.md': '---\nsdk: cli\ndate: "not-a-date"\n---\n',
      'cli/v0.2.0.md': '---\nsdk: cli\ndate: 2026-05-21\n---\n',
    })
    expect(readChangelogFrontmatterDates(dir).map(([n]) => n)).toEqual(['cli/v0.2.0.md'])
  })

  it('skips files with no frontmatter fence', () => {
    const dir = fixture({
      'cli/bad.md': 'no frontmatter here',
      'cli/good.md': '---\ndate: 2026-05-21\n---\n',
    })
    expect(readChangelogFrontmatterDates(dir).map(([n]) => n)).toEqual(['cli/good.md'])
  })
})
