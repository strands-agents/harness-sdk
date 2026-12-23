import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  inSitemap,
  laterDate,
  loadChangelogDates,
  newestDateForSources,
  newestDateUnder,
  urlToContentPaths,
} from '../src/plugins/sitemap-lastmod'

// The sitemap lastmod lookup matches URLs against keys produced by
// `git log --name-only`, which are repo-root-relative with forward slashes
// (e.g. `site/src/content/...` when the build runs from `site/`). These cases
// lock in that path space so a future change can't silently reintroduce the
// prefix/separator mismatch this plugin exists to avoid.
describe('urlToContentPaths', () => {
  it('builds repo-root-relative candidates with the git prefix', () => {
    expect(urlToContentPaths('/docs/user-guide/quickstart/python/', 'src/content', 'site/')).toEqual([
      'site/src/content/docs/user-guide/quickstart/python.mdx',
      'site/src/content/docs/user-guide/quickstart/python.md',
      'site/src/content/docs/user-guide/quickstart/python/index.mdx',
      'site/src/content/docs/user-guide/quickstart/python/index.md',
      'site/src/content/docs/user-guide/quickstart/python/README.mdx',
      'site/src/content/docs/user-guide/quickstart/python/README.md',
    ])
  })

  it('omits the prefix when built from the repo root (empty gitPrefix)', () => {
    expect(urlToContentPaths('/changelog/sdk/python-v1.43.0/', 'src/content', '')).toEqual([
      'src/content/changelog/sdk/python-v1.43.0.mdx',
      'src/content/changelog/sdk/python-v1.43.0.md',
      'src/content/changelog/sdk/python-v1.43.0/index.mdx',
      'src/content/changelog/sdk/python-v1.43.0/index.md',
      'src/content/changelog/sdk/python-v1.43.0/README.mdx',
      'src/content/changelog/sdk/python-v1.43.0/README.md',
    ])
  })

  it('always emits forward slashes regardless of platform', () => {
    // path.posix.join keeps `/` so candidates match git output on Windows too.
    for (const candidate of urlToContentPaths('/docs/a/b/', 'src/content', 'site/')) {
      expect(candidate).not.toContain('\\')
    }
  })
})

describe('newestDateUnder', () => {
  it('compares dates numerically across mixed UTC offsets', () => {
    // git log %cI emits committer-local offsets: 09:00+09:00 is 00:00 UTC,
    // so the -07:00 entry is newer despite sorting earlier as a string.
    const map = new Map([
      ['site/src/content/blog/a.mdx', '2026-07-10T09:00:00+09:00'],
      ['site/src/content/blog/b.mdx', '2026-07-10T08:00:00-07:00'],
    ])

    expect(newestDateUnder(map, 'site/src/content/blog/')).toBe('2026-07-10T08:00:00-07:00')
  })

  it('only considers entries under the prefix', () => {
    const map = new Map([
      ['site/src/content/blog/a.mdx', '2026-07-01T00:00:00Z'],
      ['site/src/content/changelog/b.md', '2026-07-15T00:00:00Z'],
    ])

    expect(newestDateUnder(map, 'site/src/content/blog/')).toBe('2026-07-01T00:00:00Z')
  })

  it('returns undefined when nothing matches or dates are unparseable', () => {
    const map = new Map([['site/src/content/blog/a.mdx', 'not-a-date']])

    expect(newestDateUnder(map, 'site/src/content/blog/')).toBeUndefined()
    expect(newestDateUnder(new Map(), 'site/src/content/')).toBeUndefined()
  })
})

describe('newestDateForSources', () => {
  it('uses exact files and directory prefixes to date a standalone page', () => {
    const map = new Map([
      ['site/src/pages/box.astro', '2026-07-01T00:00:00Z'],
      ['site/src/config/box-landing.ts', '2026-07-03T00:00:00Z'],
      ['site/src/components/box/BoxHero.astro', '2026-07-05T00:00:00Z'],
      ['site/src/pages/box.astro-old', '2026-07-10T00:00:00Z'],
      ['site/src/components/other/Box.astro', '2026-07-12T00:00:00Z'],
    ])

    expect(
      newestDateForSources(map, [
        'site/src/pages/box.astro',
        'site/src/config/box-landing.ts',
        'site/src/components/box/',
      ])
    ).toBe('2026-07-05T00:00:00Z')
  })

  it('returns undefined when no configured source has a valid date', () => {
    const map = new Map([['site/src/pages/box.astro', 'not-a-date']])

    expect(newestDateForSources(map, ['site/src/pages/box.astro', 'site/src/components/box/'])).toBeUndefined()
  })
})

describe('loadChangelogDates', () => {
  it('keys release dates by release slug, which is also the route under /changelog/', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitemap-changelog-'))
    try {
      fs.mkdirSync(path.join(dir, 'sdk'))
      fs.writeFileSync(path.join(dir, 'sdk/python-v1.41.0.md'), '---\nsdk: sdk\ndate: 2026-05-21\n---\n')
      fs.writeFileSync(path.join(dir, 'sdk/typescript-v1.0.0.md'), '---\nsdk: sdk\ndate: "2026-06-02"\n---\n')
      fs.writeFileSync(path.join(dir, 'sdk/broken.md'), '---\nsdk: sdk\n---\n')
      fs.writeFileSync(path.join(dir, '.source.json'), '{}')

      const dates = loadChangelogDates(dir)

      expect([...dates]).toEqual(
        expect.arrayContaining([
          ['sdk/python-v1.41.0', '2026-05-21'],
          ['sdk/typescript-v1.0.0', '2026-06-02'],
        ])
      )
      expect(dates.size).toBe(2)
      expect(newestDateUnder(dates, 'sdk/python-')).toBe('2026-05-21')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns an empty map when the changelog was not fetched', () => {
    expect(loadChangelogDates(path.join(os.tmpdir(), 'does-not-exist-changelog')).size).toBe(0)
  })
})

describe('laterDate', () => {
  it('picks the later date and tolerates a missing one', () => {
    expect(laterDate('2026-05-01T10:00:00-07:00', '2026-06-01')).toBe('2026-06-01')
    expect(laterDate('2026-07-01T10:00:00-07:00', '2026-06-01')).toBe('2026-07-01T10:00:00-07:00')
    expect(laterDate(undefined, '2026-06-01')).toBe('2026-06-01')
    expect(laterDate(undefined, undefined)).toBeUndefined()
  })
})

describe('inSitemap', () => {
  it('leaves out the changelog pages that only forward, and keeps the pages under them', () => {
    expect(inSitemap('/changelog/sdk/', '')).toBe(false)
    expect(inSitemap('/changelog/harness/', '')).toBe(false)
    expect(inSitemap('/changelog/sdk/python/', '')).toBe(true)
    expect(inSitemap('/changelog/sdk/python-v1.69.0/', '')).toBe(true)
    expect(inSitemap('/changelog/box/', '')).toBe(true)
    expect(inSitemap('/preview/changelog/sdk/', '/preview')).toBe(false)
  })

  it('leaves out excluded route prefixes', () => {
    expect(inSitemap('/blog/tags/agents/', '')).toBe(false)
    expect(inSitemap('/blog/', '')).toBe(true)
  })
})
