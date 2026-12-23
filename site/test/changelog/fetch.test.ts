import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildContent,
  candidateRepositories,
  hasLocalChanges,
  repositoryUrl,
  resolveSource,
} from '../../scripts/changelog/fetch'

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

describe('buildContent curated-file checks', () => {
  let tmp: string
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true })
    fs.writeFileSync(path.join(tmp, rel), text)
  }
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-curated-'))
    write('data/changelog/box/v0.1.0.md', generated('0.1.0'))
    write('out/box/v0.1.0.md', 'previous output')
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it('rejects invalid YAML in curation for a release that has not synced yet, naming the file', () => {
    write('curated/box/v9.9.9.md', '---\nhighlights: Adds X: now faster\n---\n')

    expect(() => buildContent(path.join(tmp, 'data'), path.join(tmp, 'curated'), path.join(tmp, 'out'))).toThrow(
      /changelog-curated\/box\/v9\.9\.9\.md: invalid YAML frontmatter/
    )
    // The earlier output is left alone.
    expect(fs.readFileSync(path.join(tmp, 'out/box/v0.1.0.md'), 'utf8')).toBe('previous output')
  })

  it('rejects a frontmatter fence that is never closed', () => {
    write('curated/box/v0.1.0.md', '---\nhighlights: First release.\n')

    expect(() => buildContent(path.join(tmp, 'data'), path.join(tmp, 'curated'), path.join(tmp, 'out'))).toThrow(
      /frontmatter is not closed/
    )
  })

  it('reads curation saved with CRLF line endings', () => {
    write('curated/box/v0.1.0.md', '---\r\nhighlights: First release.\r\n---\r\n')

    buildContent(path.join(tmp, 'data'), path.join(tmp, 'curated'), path.join(tmp, 'out'))

    expect(fs.readFileSync(path.join(tmp, 'out/box/v0.1.0.md'), 'utf8')).toContain('highlights: |\n  First release.\n')
  })
})

describe('resolveSource', () => {
  let tmp: string
  let savedConfig: string | undefined
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-source-'))
    savedConfig = process.env.GIT_CONFIG_GLOBAL
    const seed = path.join(tmp, 'seed')
    fs.mkdirSync(path.join(seed, 'changelog/box'), { recursive: true })
    fs.writeFileSync(path.join(seed, 'changelog/box/v0.1.0.md'), generated('0.1.0'))
    git(tmp, 'init', '-q', seed)
    git(seed, 'add', '-A')
    git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'seed')
    git(seed, 'branch', '-q', '-M', 'data/changelog')
  })
  afterEach(() => {
    if (savedConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedConfig
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('checks the branch out with LF line endings even when git is set to convert them', () => {
    fs.writeFileSync(path.join(tmp, 'gitconfig'), '[core]\n\tautocrlf = true\n')
    process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'gitconfig')
    const checkout = path.join(tmp, 'checkout')

    resolveSource({ CHANGELOG_DATA_REPOSITORY: `file://${path.join(tmp, 'seed')}` }, checkout)

    expect(fs.readFileSync(path.join(checkout, 'changelog/box/v0.1.0.md'), 'utf8')).not.toContain('\r')
    expect(hasLocalChanges(checkout)).toBe(false)
  })

  it('keeps a checkout with files a local sync wrote instead of fetching over it', () => {
    const checkout = path.join(tmp, 'checkout')
    const env = { CHANGELOG_DATA_REPOSITORY: `file://${path.join(tmp, 'seed')}` }
    resolveSource(env, checkout)
    fs.writeFileSync(path.join(checkout, 'changelog/box/v0.2.0.md'), generated('0.2.0'))

    resolveSource(env, checkout)

    expect(fs.existsSync(path.join(checkout, 'changelog/box/v0.2.0.md'))).toBe(true)
  })
})

describe('buildContent with highlights or a body on the data branch', () => {
  it('drops them, because only curated files on main are reviewed', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-untrusted-'))
    try {
      const withBody = generated('0.1.0').replace(
        'entries: []\n---\n',
        'highlights: |\n  <b>x</b>\nentries: []\n---\n\n<script>alert(1)</script>\n'
      )
      fs.mkdirSync(path.join(tmp, 'data/changelog/box'), { recursive: true })
      fs.writeFileSync(path.join(tmp, 'data/changelog/box/v0.1.0.md'), withBody)

      buildContent(path.join(tmp, 'data'), path.join(tmp, 'curated'), path.join(tmp, 'out'))

      expect(fs.readFileSync(path.join(tmp, 'out/box/v0.1.0.md'), 'utf8')).toBe(generated('0.1.0'))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
