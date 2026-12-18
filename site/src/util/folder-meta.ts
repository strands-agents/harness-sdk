import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Loader, LoaderContext } from 'astro/loaders'
import { z } from 'astro/zod'
import fastGlob from 'fast-glob'
import yaml from 'js-yaml'

/**
 * Folder metadata: a `_meta.yml` in a content folder gives every page in that
 * folder and its subfolders the same frontmatter values. The nearest
 * `_meta.yml` wins over ones higher up, and a page's own frontmatter wins over
 * all of them. See "Folder metadata" in SITE-ARCHITECTURE.md.
 */
export const FOLDER_META_FILE = '_meta.yml'

/** What kind of page this is, for code that would otherwise guess from the URL. */
export const pageTypeSchema = z.enum(['api'])
export type PageType = z.infer<typeof pageTypeSchema>

/**
 * Keys a `_meta.yml` may set. Strict, so a typo or a page-only key such as
 * `title` or `slug` fails the build instead of being ignored.
 */
export const folderMetaSchema = z.object({ pageType: pageTypeSchema.optional() }).strict()
export type FolderMeta = z.infer<typeof folderMetaSchema>

/** Parsed `_meta.yml` files, keyed by folder relative to the collection base ('' for the base itself). */
export type FolderMetaMap = ReadonlyMap<string, FolderMeta>

/**
 * Parse one `_meta.yml`. Throws with the file's path on invalid YAML, a
 * non-mapping document, or a key or value the schema doesn't allow.
 */
export function parseFolderMeta(contents: string, file: string): FolderMeta {
  let raw: unknown
  try {
    raw = yaml.load(contents)
  } catch (error) {
    throw new Error(`[folder-meta] ${file}: invalid YAML: ${(error as Error).message}`)
  }
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`[folder-meta] ${file}: must be a mapping of frontmatter keys`)
  }
  const parsed = folderMetaSchema.safeParse(raw)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
      .join('; ')
    throw new Error(`[folder-meta] ${file}: ${issues}`)
  }
  return parsed.data
}

/**
 * The folder values for a page, merged from the collection base down to the
 * page's own folder so the nearest `_meta.yml` wins.
 *
 * @param entry Page path relative to the collection base, with `/` separators.
 */
export function folderMetaFor(entry: string, metas: FolderMetaMap): FolderMeta {
  const folders = entry.split('/').slice(0, -1)
  let merged: FolderMeta = { ...metas.get('') }
  for (let depth = 1; depth <= folders.length; depth++) {
    const meta = metas.get(folders.slice(0, depth).join('/'))
    if (meta) merged = { ...merged, ...meta }
  }
  return merged
}

/** Page frontmatter on top of the folder values: a key the page sets always wins. */
export function mergeFolderMeta<T extends Record<string, unknown>>(data: T, folder: FolderMeta): T {
  // Only adds keys the page leaves unset; the collection schema checks the result.
  return { ...folder, ...data }
}

interface LoadedFolderMeta {
  metas: FolderMetaMap
  /** Changes whenever any `_meta.yml` is added, removed or edited. */
  digest: string
}

function loadFolderMeta(baseDir: string, scope: string): LoadedFolderMeta {
  const files = fastGlob
    .sync(`${scope}/**/${FOLDER_META_FILE}`, { cwd: baseDir, followSymbolicLinks: true, onlyFiles: true })
    .sort()
  const metas = new Map<string, FolderMeta>()
  const hash = createHash('sha256')
  for (const file of files) {
    const contents = readFileSync(path.join(baseDir, file), 'utf-8')
    const folder = path.posix.dirname(file)
    metas.set(folder === '.' ? '' : folder, parseFolderMeta(contents, file))
    hash.update(`${file}\0${contents}\0`)
  }
  return { metas, digest: files.length > 0 ? hash.digest('hex') : '' }
}

function toEntry(baseDir: string, filePath: string): string {
  return path.relative(baseDir, filePath).split(path.sep).join('/')
}

type Watcher = NonNullable<LoaderContext['watcher']>
type ChangeListener = (changedPath: string) => unknown

/**
 * Wrap a `glob()` loader so each page's frontmatter starts from its folders'
 * `_meta.yml` values.
 *
 * - The values are merged in `parseData`, before the collection schema runs,
 *   so they're validated and land in `entry.data` like hand-written frontmatter.
 * - A hash of every `_meta.yml` is mixed into each page's digest. Astro reuses
 *   a cached page whose digest is unchanged, so without it an edited
 *   `_meta.yml` wouldn't reach pages on the next build.
 * - In `astro dev`, editing a `_meta.yml` re-syncs the pages below it through
 *   the glob loader's own change handler.
 *
 * @param loader The `glob()` loader to wrap.
 * @param base The same `base` the glob loader was given, relative to the project root.
 * @param scope The folder under `base` whose `_meta.yml` files apply (e.g. `docs`). Other
 *   collections under `base` would load a `_meta.yml` as one of their own entries.
 */
export function withFolderMeta(loader: Loader, base: string, scope: string): Loader {
  return {
    ...loader,
    async load(context) {
      const baseDir = fileURLToPath(new URL(base.endsWith('/') ? base : `${base}/`, context.config.root))
      let loaded = loadFolderMeta(baseDir, scope)
      let globOnChange: ChangeListener | undefined

      const watcher: Watcher | undefined = context.watcher
        ? new Proxy(context.watcher, {
            get(target, property) {
              if (property === 'on') {
                return (event: string, listener: ChangeListener) => {
                  if (event === 'change') globOnChange = listener
                  target.on(event as 'change', listener)
                  return watcher
                }
              }
              const value = Reflect.get(target, property, target)
              return typeof value === 'function' ? value.bind(target) : value
            },
          })
        : undefined

      await loader.load({
        ...context,
        ...(watcher && { watcher }),
        parseData: (props) => {
          const entry = props.filePath ? toEntry(baseDir, props.filePath) : ''
          return context.parseData({ ...props, data: mergeFolderMeta(props.data, folderMetaFor(entry, loaded.metas)) })
        },
        generateDigest: (data) =>
          loaded.digest && typeof data === 'string'
            ? context.generateDigest(`${data}\0${loaded.digest}`)
            : context.generateDigest(data),
      })

      if (!context.watcher) return
      const onMetaChange = async (changedPath: string) => {
        if (path.basename(changedPath) !== FOLDER_META_FILE) return
        if (!toEntry(baseDir, changedPath).startsWith(`${scope}/`)) return
        const folder = path.dirname(changedPath)
        try {
          loaded = loadFolderMeta(baseDir, scope)
        } catch (error) {
          context.logger.error((error as Error).message)
          return
        }
        if (!globOnChange) return
        // The glob loader's handler skips files outside its patterns, and the
        // new digest makes it re-parse the rest.
        const files = await fastGlob('**/*', {
          cwd: folder,
          absolute: true,
          followSymbolicLinks: true,
          onlyFiles: true,
        })
        for (const file of files) await globOnChange(file)
        context.logger.info(`Reloaded folder metadata from ${toEntry(baseDir, changedPath)}`)
      }
      context.watcher.on('change', onMetaChange)
      context.watcher.on('add', onMetaChange)
      context.watcher.on('unlink', onMetaChange)
    },
  }
}
