import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import type { Loader, LoaderContext } from 'astro/loaders'
import { getCollection } from 'astro:content'
import { afterEach, describe, expect, it } from 'vitest'

import {
  folderMetaFor,
  mergeFolderMeta,
  parseFolderMeta,
  withFolderMeta,
  type FolderMeta,
} from '../src/util/folder-meta'

describe('parseFolderMeta', () => {
  it('reads allowed keys', () => {
    expect(parseFolderMeta('pageType: api\n', 'docs/api/_meta.yml')).toEqual({ pageType: 'api' })
  })

  it('treats an empty file as no values', () => {
    expect(parseFolderMeta('# only a comment\n', 'docs/_meta.yml')).toEqual({})
  })

  it('rejects a key a folder may not set, naming the file', () => {
    expect(() => parseFolderMeta('title: Everything\n', 'docs/api/_meta.yml')).toThrow(/docs\/api\/_meta\.yml: .*title/)
  })

  it('rejects a value outside the schema', () => {
    expect(() => parseFolderMeta('pageType: apu\n', 'docs/api/_meta.yml')).toThrow(/docs\/api\/_meta\.yml: pageType/)
  })

  it('rejects a document that is not a mapping', () => {
    expect(() => parseFolderMeta('- api\n', 'docs/_meta.yml')).toThrow(/must be a mapping/)
  })
})

describe('folderMetaFor', () => {
  const metas = new Map<string, FolderMeta>([
    ['', { pageType: 'api' }],
    ['docs/user-guide', {}],
    ['docs/api', { pageType: 'api' }],
  ])

  it('applies a folder to pages in its subfolders', () => {
    expect(folderMetaFor('docs/api/python/strands.agent.mdx', metas)).toEqual({ pageType: 'api' })
  })

  it('lets the nearest folder win', () => {
    const nested = new Map<string, Record<string, unknown>>([
      ['docs', { pageType: 'outer', keep: 1 }],
      ['docs/api', { pageType: 'inner' }],
    ]) as unknown as Map<string, FolderMeta>
    expect(folderMetaFor('docs/api/index.mdx', nested)).toEqual({ pageType: 'inner', keep: 1 })
  })

  it('does not apply a sibling folder', () => {
    expect(folderMetaFor('docs/user-guide/quickstart.mdx', new Map([['docs/api', { pageType: 'api' }]]))).toEqual({})
  })

  it('does not match a folder by name prefix', () => {
    expect(folderMetaFor('docs/apis/index.mdx', new Map([['docs/api', { pageType: 'api' }]]))).toEqual({})
  })
})

describe('mergeFolderMeta', () => {
  it('keeps a value the page sets itself', () => {
    expect(mergeFolderMeta({ title: 'T', pageType: 'other' }, { pageType: 'api' })).toEqual({
      title: 'T',
      pageType: 'other',
    })
  })
})

describe('withFolderMeta', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function fixture(files: Record<string, string>): string {
    const root = mkdtempSync(path.join(os.tmpdir(), 'folder-meta-'))
    dirs.push(root)
    for (const [file, contents] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, 'content', file)), { recursive: true })
      writeFileSync(path.join(root, 'content', file), contents)
    }
    return root
  }

  /** A stand-in for glob(): parses each page and registers a change handler, as Astro's does. */
  function fakeGlob(pages: string[], changed: string[]): Loader {
    return {
      name: 'fake-glob',
      async load(context) {
        for (const page of pages) {
          const filePath = path.join(fileURLToPath(context.config.root), page)
          await context.parseData({ id: page, data: { title: page }, filePath })
        }
        context.watcher?.on('change', (file: string) => changed.push(file))
      },
    }
  }

  function context(root: string, parsed: Record<string, unknown>[], watcher?: EventEmitter): LoaderContext {
    return {
      config: { root: pathToFileURL(`${root}/`) },
      logger: { info() {}, error() {}, warn() {} },
      watcher,
      parseData: async ({ data }: { data: Record<string, unknown> }) => {
        parsed.push(data)
        return data
      },
      generateDigest: (data: string) => `digest:${data}`,
    } as unknown as LoaderContext
  }

  it('merges folder values into each page before parseData', async () => {
    const root = fixture({ 'docs/api/_meta.yml': 'pageType: api\n' })
    const parsed: Record<string, unknown>[] = []
    const pages = ['content/docs/api/python/a.mdx', 'content/docs/user-guide/b.mdx']
    await withFolderMeta(fakeGlob(pages, []), 'content', 'docs').load(context(root, parsed))
    expect(parsed).toEqual([{ title: pages[0], pageType: 'api' }, { title: pages[1] }])
  })

  it('changes page digests when a _meta.yml changes', async () => {
    const digestWith = async (meta: string) => {
      const root = fixture({ 'docs/api/_meta.yml': meta })
      let digest = ''
      const loader: Loader = {
        name: 'digest',
        load: async (ctx) => {
          digest = String(ctx.generateDigest('page body'))
        },
      }
      await withFolderMeta(loader, 'content', 'docs').load(context(root, []))
      return digest
    }
    expect(await digestWith('pageType: api\n')).not.toBe(await digestWith('# none\n'))
  })

  it('leaves digests alone when there is no _meta.yml', async () => {
    const root = fixture({ 'docs/page.mdx': '' })
    let digest = ''
    const loader: Loader = {
      name: 'digest',
      load: async (ctx) => {
        digest = String(ctx.generateDigest('page body'))
      },
    }
    await withFolderMeta(loader, 'content', 'docs').load(context(root, []))
    expect(digest).toBe('digest:page body')
  })

  describe('in dev', () => {
    const apiPage = 'content/docs/api/python/a.mdx'
    const otherPage = 'content/docs/user-guide/b.mdx'

    /**
     * A stand-in for glob() whose change handler re-parses the page, as Astro's
     * does. Resolves `resynced` once the API page has been re-parsed.
     */
    async function devLoad(root: string, watcher: EventEmitter) {
      const reparsed = new Map<string, Record<string, unknown>>()
      let done: () => void = () => {}
      const resynced = new Promise<void>((resolve) => (done = resolve))
      const loader: Loader = {
        name: 'fake-glob',
        async load(ctx) {
          ctx.watcher?.on('change', async (file: string) => {
            const entry = path.relative(root, file)
            reparsed.set(entry, await ctx.parseData({ id: entry, data: { title: entry }, filePath: file }))
            if (entry === apiPage) done()
          })
        },
      }
      await withFolderMeta(loader, 'content', 'docs').load(context(root, [], watcher))
      return { reparsed, resynced }
    }

    function pages(meta?: string) {
      return fixture({
        ...(meta && { 'docs/api/_meta.yml': meta }),
        'docs/api/python/a.mdx': '',
        'docs/user-guide/b.mdx': '',
      })
    }

    it('re-parses the pages under a changed _meta.yml with its new values', async () => {
      const root = pages('pageType: api\n')
      const watcher = new EventEmitter()
      const { reparsed, resynced } = await devLoad(root, watcher)

      writeFileSync(path.join(root, 'content/docs/api/_meta.yml'), '# none\n')
      watcher.emit('change', path.join(root, 'content/docs/api/_meta.yml'))
      await resynced

      expect(reparsed.get(apiPage)).toEqual({ title: apiPage })
      expect(reparsed.has(otherPage)).toBe(false)
    })

    it('applies a newly added _meta.yml', async () => {
      const root = pages()
      const watcher = new EventEmitter()
      const { reparsed, resynced } = await devLoad(root, watcher)

      writeFileSync(path.join(root, 'content/docs/api/_meta.yml'), 'pageType: api\n')
      watcher.emit('add', path.join(root, 'content/docs/api/_meta.yml'))
      await resynced

      expect(reparsed.get(apiPage)).toEqual({ title: apiPage, pageType: 'api' })
    })

    it('drops the values of a deleted _meta.yml', async () => {
      const root = pages('pageType: api\n')
      const watcher = new EventEmitter()
      const { reparsed, resynced } = await devLoad(root, watcher)

      rmSync(path.join(root, 'content/docs/api/_meta.yml'))
      watcher.emit('unlink', path.join(root, 'content/docs/api/_meta.yml'))
      await resynced

      expect(reparsed.get(apiPage)).toEqual({ title: apiPage })
    })

    it('ignores a _meta.yml outside the scope folder', async () => {
      const root = pages('pageType: api\n')
      mkdirSync(path.join(root, 'content/blog'))
      writeFileSync(path.join(root, 'content/blog/post.mdx'), '')
      writeFileSync(path.join(root, 'content/blog/_meta.yml'), 'pageType: api\n')
      const watcher = new EventEmitter()
      const { reparsed, resynced } = await devLoad(root, watcher)

      watcher.emit('change', path.join(root, 'content/blog/_meta.yml'))
      watcher.emit('change', path.join(root, 'content/docs/api/_meta.yml'))
      await resynced

      // The fake handler also sees the _meta.yml events, which the real glob loader skips.
      expect([...reparsed.keys()].filter((entry) => entry.endsWith('.mdx'))).toEqual([apiPage])
    })
  })

  it('reads _meta.yml files only inside the scope folder', async () => {
    // Read outside the scope, this would fail the load: title isn't an allowed key.
    const root = fixture({ '_meta.yml': 'title: Everything\n', 'blog/_meta.yml': 'title: Blog\n' })
    const parsed: Record<string, unknown>[] = []
    await withFolderMeta(fakeGlob(['content/docs/a.mdx'], []), 'content', 'docs').load(context(root, parsed))
    expect(parsed).toEqual([{ title: 'content/docs/a.mdx' }])
  })

  it('fails the load on an invalid _meta.yml', async () => {
    const root = fixture({ 'docs/_meta.yml': 'slug: nope\n' })
    await expect(withFolderMeta(fakeGlob([], []), 'content', 'docs').load(context(root, []))).rejects.toThrow(
      /docs\/_meta\.yml: .*slug/
    )
  })
})

describe('docs collection', () => {
  it('marks exactly the docs/api/ pages as API pages', async () => {
    const docs = await getCollection('docs')
    const api = docs.filter((doc) => doc.id.startsWith('docs/api/'))
    expect(api.length).toBeGreaterThan(0)
    expect(api.filter((doc) => doc.data.pageType !== 'api').map((doc) => doc.id)).toEqual([])
    expect(docs.filter((doc) => !doc.id.startsWith('docs/api/') && doc.data.pageType).map((doc) => doc.id)).toEqual([])
  })
})
