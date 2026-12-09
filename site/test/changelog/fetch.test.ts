import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildContent, candidateRepositories, hasLocalChanges, repositoryUrl } from '../../scripts/changelog/fetch'

const generated = (version: string) =>
  [
    '---',
    'sdk: box',
    `version: "${version}"`,
    `tag: v${version}`,
    'date: 2026-10-07',
    `releaseUrl: https://github.com/strands-agents/box/releases/tag/v${version}`,
    `packageUrl: https://github.com/strands-agents/box/releases/tag/v${version}`,
    'entries: []',
    '---',
    '',
  ].join('\n')

describe('buildContent', () => {
  let tmp: string
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true })
    fs.writeFileSync(path.join(tmp, rel), text)
  }
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-fetch-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it('copies every release file and applies matching curation', () => {
    write('data/changelog/box/v0.1.0.md', generated('0.1.0'))
    write('data/changelog/box/v0.2.0.md', generated('0.2.0'))
    write('data/README.md', 'not a release')
    write('curated/box/v0.1.0.md', '---\nhighlights: First release.\n---\n')

    const result = buildContent(path.join(tmp, 'data'), path.join(tmp, 'curated'), path.join(tmp, 'out'))

    expect(result).toEqual({ releases: 2, curated: 1, warnings: [] })
    expect(fs.readFileSync(path.join(tmp, 'out/box/v0.1.0.md'), 'utf8')).toContain('highlights: |\n  First release.\n')
    expect(fs.readFileSync(path.join(tmp, 'out/box/v0.2.0.md'), 'utf8')).toBe(generated('0.2.0'))
    expect(fs.existsSync(path.join(tmp, 'out/README.md'))).toBe(false)
  })

  it('warns about curation for a release the data branch does not have yet', () => {
    write('data/changelog/box/v0.1.0.md', generated('0.1.0'))
    write('curated/box/v9.0.0.md', 'Notes ahead of the release.\n')

    const result = buildContent(path.join(tmp, 'data'), path.join(tmp, 'curated'), path.join(tmp, 'out'))

    expect(result.warnings).toEqual([
      'src/content/changelog-curated/box/v9.0.0.md has no release file on data/changelog; skipped',
    ])
  })

  it('replaces stale output from an earlier fetch', () => {
    write('out/box/v0.0.1.md', generated('0.0.1'))
    write('data/changelog/box/v0.1.0.md', generated('0.1.0'))

    buildContent(path.join(tmp, 'data'), path.join(tmp, 'curated'), path.join(tmp, 'out'))

    expect(fs.existsSync(path.join(tmp, 'out/box/v0.0.1.md'))).toBe(false)
  })
})

describe('candidateRepositories', () => {
  it('reads upstream by default', () => {
    expect(candidateRepositories({})).toEqual(['strands-agents/harness-sdk'])
  })

  it('tries a fork first in its own workflows, then upstream', () => {
    expect(candidateRepositories({ GITHUB_REPOSITORY: 'someone/harness-sdk' })).toEqual([
      'someone/harness-sdk',
      'strands-agents/harness-sdk',
    ])
  })

  it('uses only the configured repository when one is set', () => {
    expect(
      candidateRepositories({ CHANGELOG_DATA_REPOSITORY: 'someone/harness-sdk', GITHUB_REPOSITORY: 'other/x' })
    ).toEqual(['someone/harness-sdk'])
  })
})

describe('repositoryUrl', () => {
  it('expands owner/name and passes URLs through', () => {
    expect(repositoryUrl('strands-agents/harness-sdk')).toBe('https://github.com/strands-agents/harness-sdk.git')
    expect(repositoryUrl('file:///tmp/repo')).toBe('file:///tmp/repo')
  })

  it('rejects anything else, since the value is passed to git', () => {
    expect(() => repositoryUrl('--upload-pack=evil')).toThrow(/not an owner\/name repository/)
  })
})

describe('hasLocalChanges', () => {
  let tmp: string
  const git = (...args: string[]) => execFileSync('git', ['-C', tmp, ...args], { stdio: 'pipe' })
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-checkout-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it('is false when there is no checkout yet', () => {
    expect(hasLocalChanges(path.join(tmp, 'missing'))).toBe(false)
  })

  it('reports files a local sync wrote, so the next fetch keeps them', () => {
    git('init', '-q')
    fs.mkdirSync(path.join(tmp, 'changelog/box'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'changelog/box/v0.1.0.md'), 'a')
    git('add', '-A')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'seed')
    expect(hasLocalChanges(tmp)).toBe(false)

    fs.writeFileSync(path.join(tmp, 'changelog/box/v0.2.0.md'), 'b')
    expect(hasLocalChanges(tmp)).toBe(true)
  })
})
