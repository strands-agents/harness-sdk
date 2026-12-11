import { describe, it, expect } from 'vitest'
import { applyCuration, parseCuratedFile, parseReleaseFile, renderReleaseFile } from '../../scripts/changelog/curate'
import { renderMarkdown } from '../../scripts/changelog/render-markdown'
import type { ReleaseFile } from '../../scripts/changelog/types'

const release: ReleaseFile = {
  sdk: 'box',
  version: '0.1.0',
  tag: 'v0.1.0',
  date: '2026-10-07',
  releaseUrl: 'https://github.com/strands-agents/box/releases/tag/v0.1.0',
  packageUrl: 'https://github.com/strands-agents/box/releases/tag/v0.1.0',
  entries: [],
  newContributors: [],
}

describe('applyCuration', () => {
  it('produces what renderMarkdown would with the same highlights and body', () => {
    const curated = '---\nhighlights: |\n  First release.\n\n  Second paragraph.\n---\n\n## Notes\n\nBody text.\n'
    const expected = renderMarkdown(
      { ...release, highlights: 'First release.\n\nSecond paragraph.' },
      '## Notes\n\nBody text.'
    )
    expect(applyCuration(renderMarkdown(release), curated)).toBe(expected)
  })

  it('drops highlights from the generated file in any YAML form', () => {
    for (const form of ['highlights: "<b>quoted</b>"', 'highlights: plain text', 'highlights: >\n  folded\n  text']) {
      const generated = renderMarkdown(release).replace('entries: []', `${form}\nentries: []`)
      expect(applyCuration(generated, null)).toBe(renderMarkdown(release))
    }
  })

  it('refuses highlights written in a form the line scan cannot strip', () => {
    for (const form of [
      '"highlights": "<b>x</b>"',
      "'highlights': x",
      '? highlights\n: complex key',
      'highlights : x',
    ]) {
      const generated = renderMarkdown(release).replace('entries: []', `${form}\nentries: []`)
      expect(() => applyCuration(generated, null, 'box/v0.1.0.md')).toThrow(/box\/v0\.1\.0\.md: highlights is written/)
    }
  })

  it('never takes highlights or a body from the generated file', () => {
    const generated = renderMarkdown({ ...release, highlights: 'Generated summary.' }, '<script>x</script>')
    expect(applyCuration(generated, 'Curated body only.\n')).toBe(renderMarkdown(release, 'Curated body only.'))
    expect(applyCuration(generated, null)).toBe(renderMarkdown(release))
  })

  it('replaces generated highlights instead of adding a second block', () => {
    const generated = renderMarkdown({ ...release, highlights: 'Old.' })
    const out = applyCuration(generated, '---\nhighlights: New.\n---\n')
    expect(out.match(/^highlights:/gm)).toHaveLength(1)
    expect(out).toContain('highlights: |\n  New.\n')
  })
})

describe('parseCuratedFile', () => {
  it('refuses generated fields, which would be silently overwritten on the next sync', () => {
    expect(() => parseCuratedFile('---\nversion: "9.9.9"\n---\n', 'box/v0.1.0.md')).toThrow(
      /box\/v0.1.0.md: only "highlights" can be curated; version/
    )
  })

  it('treats a file without frontmatter as a body', () => {
    expect(parseCuratedFile('Just notes.\n')).toEqual({ highlights: null, body: 'Just notes.' })
  })
})

describe('parseReleaseFile / renderReleaseFile', () => {
  it('round-trips a generated file with highlights, contributors and a body', () => {
    const text = renderMarkdown(
      { ...release, highlights: 'Line one\n  indented', newContributors: [{ login: 'octo', pr: 7 }] },
      'Body.'
    )
    expect(renderReleaseFile(parseReleaseFile(text))).toBe(text)
  })

  it('rejects a file without frontmatter', () => {
    expect(() => parseReleaseFile('no fences', 'x.md')).toThrow(/x.md: missing YAML frontmatter/)
  })
})
