import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { LocalFileStorage } from '../local-file-storage.js'
import { QmdSearchStrategy } from '../search/qmd.js'
import type { SearchStrategy } from '../search/types.js'
import { NotASandboxLocalEnvironment } from '../../sandbox/not-a-sandbox-local-environment.js'
import { SandboxPathNotFoundError } from '../../sandbox/errors.js'
import { logger } from '../../logging/logger.js'
import { chmod, lstat, lutimes, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

// Lets a test fail or intercept one filesystem call; every other call goes to the real filesystem.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    mkdir: vi.fn(actual.mkdir),
    stat: vi.fn(actual.stat),
    writeFile: vi.fn(actual.writeFile),
  }
})

describe('LocalFileStorage', () => {
  let baseDir: string
  let storage: LocalFileStorage

  beforeEach(() => {
    baseDir = join(tmpdir(), `strands-test-${randomUUID()}`)
    storage = new LocalFileStorage(baseDir)
  })

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true })
  })

  describe('write and read', () => {
    it('round-trips bytes', async () => {
      const data = new TextEncoder().encode('hello world')
      await storage.write('test/file.txt', data)
      const result = await storage.read('test/file.txt')
      expect(result).toEqual(data)
    })

    it('creates nested directories', async () => {
      await storage.write('deep/nested/path/file.bin', new Uint8Array([1, 2, 3]))
      const info = await stat(join(baseDir, 'deep/nested/path/file.bin'))
      expect(info.isFile()).toBe(true)
    })

    it('overwrites existing values', async () => {
      await storage.write('key', new TextEncoder().encode('first'))
      await storage.write('key', new TextEncoder().encode('second'))
      const result = await storage.read('key')
      expect(new TextDecoder().decode(result!)).toBe('second')
    })

    it('returns null for missing keys', async () => {
      const result = await storage.read('nonexistent/key')
      expect(result).toBeNull()
    })

    it('writes atomically via tmp file', async () => {
      await storage.write('atomic/test', new Uint8Array([1]))
      const content = await readFile(join(baseDir, 'atomic/test'))
      expect(new Uint8Array(content)).toEqual(new Uint8Array([1]))
      await expect(stat(join(baseDir, 'atomic/test.tmp'))).rejects.toThrow()
    })

    it('writes when the directory above the storage root cannot be created, as on a Windows drive root', async () => {
      vi.mocked(mkdir).mockRejectedValueOnce(Object.assign(new Error('Not permitted'), { code: 'EPERM' }))
      const data = new TextEncoder().encode('stored')

      await storage.write('key.txt', data)

      expect(await storage.read('key.txt')).toEqual(data)
    })

    it.skipIf(process.platform === 'win32')('cleans up tmp file on rename failure', async () => {
      const { mkdir, chmod, readdir } = await import('node:fs/promises')
      const dir = join(baseDir, 'readonly')
      await mkdir(dir, { recursive: true })
      const { writeFile } = await import('node:fs/promises')
      await writeFile(join(dir, 'target'), 'original')
      await chmod(dir, 0o555)

      try {
        await expect(storage.write('readonly/target', new Uint8Array([1]))).rejects.toThrow()
        await chmod(dir, 0o755)
        const files = await readdir(dir)
        expect(files.filter((f) => f.includes('.__strands_tmp'))).toHaveLength(0)
      } finally {
        await chmod(dir, 0o755)
      }
    })
  })

  // Regression: https://github.com/strands-agents/harness-sdk/issues/6273
  describe('stale temporary file cleanup', () => {
    const staleDate = new Date(Date.now() - 2 * 60 * 60 * 1000)

    it('removes stale temporary files in the target directory on the next write and keeps fresh or unrelated files', async () => {
      const targetDir = join(baseDir, 's')
      await mkdir(targetDir, { recursive: true })
      const staleSameTarget = `snapshot.json.__strands_tmp_${randomUUID()}`
      const staleSibling = `other.json.__strands_tmp_${randomUUID()}`
      const freshSameTarget = `snapshot.json.__strands_tmp_${randomUUID()}`
      const nonUuidScratch = 'snapshot.json.__strands_tmp'
      const unrelatedTmp = 'notes.tmp'

      for (const name of [staleSameTarget, staleSibling, freshSameTarget, nonUuidScratch, unrelatedTmp]) {
        await writeFile(join(targetDir, name), 'payload')
      }
      await utimes(join(targetDir, staleSameTarget), staleDate, staleDate)
      await utimes(join(targetDir, staleSibling), staleDate, staleDate)
      await utimes(join(targetDir, nonUuidScratch), staleDate, staleDate)
      await utimes(join(targetDir, unrelatedTmp), staleDate, staleDate)

      await storage.write('s/snapshot.json', new TextEncoder().encode('{}'))

      expect((await readdir(targetDir)).sort()).toEqual(
        [freshSameTarget, nonUuidScratch, unrelatedTmp, 'snapshot.json'].sort()
      )
    })

    it.skipIf(process.platform === 'win32')(
      'does not remove symbolic links or directories matching the temporary file pattern',
      async () => {
        const targetDir = join(baseDir, 's')
        const outsidePath = join(baseDir, 'outside.txt')
        await mkdir(targetDir, { recursive: true })
        await writeFile(outsidePath, 'keep')

        const linkName = `snapshot.json.__strands_tmp_${randomUUID()}`
        const dirName = `dir.json.__strands_tmp_${randomUUID()}`
        await symlink(outsidePath, join(targetDir, linkName))
        await lutimes(join(targetDir, linkName), staleDate, staleDate)
        await mkdir(join(targetDir, dirName))
        await utimes(join(targetDir, dirName), staleDate, staleDate)

        await storage.write('s/snapshot.json', new TextEncoder().encode('{}'))

        expect((await readdir(targetDir)).sort()).toEqual([dirName, linkName, 'snapshot.json'].sort())
        expect(await readFile(outsidePath, 'utf8')).toBe('keep')
      }
    )
  })

  // Regression: https://github.com/strands-agents/harness-sdk/issues/6248
  describe.skipIf(process.platform === 'win32')('private storage', () => {
    const data = new TextEncoder().encode('stored')
    const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777
    let rootDir: string
    let outsidePath: string

    beforeEach(async () => {
      // baseDir holds the storage root and a file outside it.
      rootDir = join(baseDir, 'parent', 'root')
      storage = new LocalFileStorage(rootDir)
      await mkdir(baseDir)
      outsidePath = join(baseDir, 'outside.txt')
      await writeFile(outsidePath, 'outside')
    })

    afterEach(() => {
      vi.restoreAllMocks()
      vi.mocked(lstat).mockReset()
      vi.mocked(writeFile).mockReset()
    })

    it('creates the storage root, its directories and its files accessible to the owner only', async () => {
      await storage.write('a/b/key.txt', data)

      for (const dir of [rootDir, join(rootDir, 'a'), join(rootDir, 'a', 'b')]) {
        expect({ dir, mode: await mode(dir) }).toEqual({ dir, mode: 0o700 })
      }
      expect(await mode(join(rootDir, 'a', 'b', 'key.txt'))).toBe(0o600)
      expect(await mode(join(baseDir, 'parent'))).toBe(await mode(baseDir))
    })

    it.each([
      ['the first write is namespaced', (): LocalFileStorage => storage.namespace('a').namespace('b')],
      ['the base directory ends in a dot segment', (): LocalFileStorage => new LocalFileStorage(`${rootDir}/.`)],
    ])('creates the storage root accessible to the owner only when %s', async (_, create) => {
      await create().write('key.txt', data)

      expect(await mode(rootDir)).toBe(0o700)
      expect(await mode(join(baseDir, 'parent'))).toBe(await mode(baseDir))
    })

    it('leaves the mode of an existing storage root unchanged', async () => {
      await mkdir(rootDir, { recursive: true, mode: 0o755 })
      await chmod(rootDir, 0o755)

      await storage.write('key.txt', data)

      expect(await mode(rootDir)).toBe(0o755)
    })

    it.each([
      ['group', 0o750],
      ['others', 0o705],
    ])('warns once when an existing storage root is accessible by %s', async (_, rootMode) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      await mkdir(rootDir, { recursive: true })
      await chmod(rootDir, rootMode)
      const views = [storage.namespace('a'), storage.namespace('b')]

      await storage.read('missing.txt')
      for (const target of [...views, storage]) {
        await target.write('key.txt', data)
      }
      const rootStats = vi.mocked(stat).mock.calls.filter(([path]) => path === rootDir)
      await new LocalFileStorage(rootDir).write('key.txt', data)

      expect(warn.mock.calls).toEqual([
        [
          `path=<${rootDir}>, mode=<${rootMode.toString(8)}> | storage directory is accessible by group or others | restrict it with chmod 700`,
        ],
      ])
      expect(rootStats).toHaveLength(1)
      expect(await mode(rootDir)).toBe(rootMode)
    })

    it.each(['private', 'missing', 'sandbox-bound'])('does not warn when the storage root is %s', async (root) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      if (root !== 'missing') {
        await mkdir(rootDir, { recursive: true })
        await chmod(rootDir, root === 'private' ? 0o700 : 0o755)
      }
      const target =
        root === 'sandbox-bound' ? storage.forSandbox(new NotASandboxLocalEnvironment()) : new LocalFileStorage(rootDir)

      await target.write('key.txt', data)

      expect(warn).not.toHaveBeenCalled()
    })

    it('refuses to read through a symbolic link swapped in after the check', async () => {
      await mkdir(rootDir, { recursive: true })
      await symlink(outsidePath, join(rootDir, 'key.txt'))
      vi.mocked(lstat).mockRejectedValueOnce(Object.assign(new Error('Not found'), { code: 'ENOENT' }))

      await expect(storage.read('key.txt')).rejects.toMatchObject({
        name: 'StorageError',
        message: "Refusing to read 'key.txt' through a symbolic link in local storage",
        cause: expect.objectContaining({ code: 'ELOOP' }),
      })
    })

    it('does not write through a symbolic link planted at the scratch path', async () => {
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
      vi.mocked(writeFile).mockImplementationOnce(async (path, ...rest) => {
        await symlink(outsidePath, path as string)
        await actual.writeFile(path, ...rest)
      })

      await expect(storage.write('key.txt', data)).rejects.toMatchObject({
        name: 'StorageError',
        cause: expect.objectContaining({ code: 'EEXIST' }),
      })
      expect(await readFile(outsidePath, 'utf8')).toBe('outside')
      expect(await readdir(rootDir)).toEqual([expect.stringMatching(/^key\.txt\.__strands_tmp_/)])
    })

    describe('with a symbolic link', () => {
      let outsideDir: string
      const links = [
        [
          'at the key',
          'ns/key.txt',
          (): [string, string] => [join(outsideDir, 'secret.txt'), join(rootDir, 'ns', 'key.txt')],
        ],
        [
          'on a directory below the root',
          'ns/linked/secret.txt',
          (): [string, string] => [outsideDir, join(rootDir, 'ns', 'linked')],
        ],
      ] as const
      const plantLinkedDirectory = (): Promise<void> => symlink(outsideDir, join(rootDir, 'ns', 'linked'))

      beforeEach(async () => {
        outsideDir = join(baseDir, 'outside')
        await mkdir(outsideDir)
        await writeFile(join(outsideDir, 'secret.txt'), 'outside')
        await mkdir(join(rootDir, 'ns'), { recursive: true })
      })

      it.each(links)('%s, refuses to read and logs it once', async (_, key, link) => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        await symlink(...link())

        const error = await storage.read(key).catch((caught: unknown) => caught)
        await expect(storage.read(key)).rejects.toThrow()

        expect(error).toMatchObject({
          name: 'StorageError',
          message: `Refusing to read '${key}' through a symbolic link in local storage`,
        })
        // The check before the read raises without a cause; the O_NOFOLLOW refusal carries ELOOP.
        expect((error as Error).cause).toBeUndefined()
        expect(warn.mock.calls).toEqual([
          [`path=<${rootDir}/${key}> | refusing to read symbolic link in local storage`],
        ])
      })

      it.each(links)('%s, refuses to write', async (_, key, link) => {
        await symlink(...link())

        await expect(storage.write(key, data)).rejects.toMatchObject({
          name: 'StorageError',
          message: `Refusing to write '${key}' through a symbolic link in local storage`,
        })
        expect(await readdir(outsideDir)).toEqual(['secret.txt'])
        expect(await readFile(join(outsideDir, 'secret.txt'), 'utf8')).toBe('outside')
      })

      it('refuses a namespace whose directory is the link', async () => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {})
        await plantLinkedDirectory()
        const namespaced = storage.namespace('ns').namespace('linked')

        await expect(namespaced.read('secret.txt')).rejects.toMatchObject({ name: 'StorageError' })
        await expect(namespaced.write('pwn.txt', data)).rejects.toMatchObject({ name: 'StorageError' })
        expect(await readdir(outsideDir)).toEqual(['secret.txt'])
      })

      it('refuses to delete through a linked directory', async () => {
        await plantLinkedDirectory()

        await expect(storage.delete('ns/linked/secret.txt')).rejects.toMatchObject({ name: 'StorageError' })
        expect(await readdir(outsideDir)).toEqual(['secret.txt'])
      })
    })

    it('follows a storage root that is itself a symbolic link', async () => {
      const realDir = join(baseDir, 'real')
      await mkdir(realDir)
      await symlink(realDir, join(baseDir, 'link'))
      const linked = new LocalFileStorage(join(baseDir, 'link'))

      await linked.write('a/key.txt', data)

      expect(await linked.read('a/key.txt')).toEqual(data)
      expect(await readFile(join(realDir, 'a', 'key.txt'), 'utf8')).toBe('stored')
    })

    it('refuses to read a named pipe without blocking', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {})
      await mkdir(rootDir, { recursive: true })
      execFileSync('mkfifo', [join(rootDir, 'pipe')])

      await expect(storage.read('pipe')).rejects.toMatchObject({
        name: 'StorageError',
        message: "Refusing to read 'pipe': not a regular file in local storage",
      })
    })
  })

  describe('key validation', () => {
    it('rejects keys containing backslashes', async () => {
      await expect(storage.write('foo\\bar', new Uint8Array([1]))).rejects.toThrow('backslashes are not allowed')
    })

    it('rejects backslash path traversal', async () => {
      await expect(storage.read('foo\\..\\..\\etc\\passwd')).rejects.toThrow('backslashes are not allowed')
    })

    it('stores a key with a leading slash under the base directory', async () => {
      await storage.write('/abs/key.txt', new Uint8Array([1]))

      expect(new Uint8Array(await readFile(join(baseDir, 'abs', 'key.txt')))).toEqual(new Uint8Array([1]))
      expect(await storage.list('')).toEqual(['abs/key.txt'])
    })
  })

  describe('delete', () => {
    it('removes an existing key', async () => {
      await storage.write('deleteme', new Uint8Array([1]))
      await storage.delete('deleteme')
      const result = await storage.read('deleteme')
      expect(result).toBeNull()
    })

    it('is a no-op for missing keys', async () => {
      await expect(storage.delete('nonexistent')).resolves.toBeUndefined()
    })
  })

  describe('list', () => {
    it('lists keys under a prefix', async () => {
      await storage.write('sessions/a/data.json', new Uint8Array([1]))
      await storage.write('sessions/b/data.json', new Uint8Array([2]))
      await storage.write('memory/notes.json', new Uint8Array([3]))

      const keys = await storage.list('sessions/')
      expect(keys).toEqual(['sessions/a/data.json', 'sessions/b/data.json'])
    })

    it('returns all keys for empty prefix', async () => {
      await storage.write('a', new Uint8Array([1]))
      await storage.write('b', new Uint8Array([2]))

      const keys = await storage.list('')
      expect(keys).toEqual(['a', 'b'])
    })

    it('returns empty array when base directory does not exist', async () => {
      const fresh = new LocalFileStorage(join(tmpdir(), `nonexistent-${randomUUID()}`))
      const keys = await fresh.list('')
      expect(keys).toEqual([])
    })

    it('excludes scratch files', async () => {
      await storage.write('real', new Uint8Array([1]))
      const { writeFile, mkdir } = await import('node:fs/promises')
      await mkdir(baseDir, { recursive: true })
      await writeFile(join(baseDir, 'leftover.__strands_tmp'), 'garbage')

      const keys = await storage.list('')
      expect(keys).not.toContain('leftover.__strands_tmp')
    })

    it('does not exclude user .tmp files', async () => {
      await storage.write('notes.tmp', new Uint8Array([1]))
      const keys = await storage.list('')
      expect(keys).toContain('notes.tmp')
    })

    it('returns keys sorted lexicographically', async () => {
      await storage.write('c', new Uint8Array([3]))
      await storage.write('a', new Uint8Array([1]))
      await storage.write('b', new Uint8Array([2]))

      const keys = await storage.list('')
      expect(keys).toEqual(['a', 'b', 'c'])
    })
  })

  describe('namespace', () => {
    it('returns a LocalFileStorage instance rooted at the subdirectory', async () => {
      const namespaced = storage.namespace('sub/dir')

      expect(namespaced).toBeInstanceOf(LocalFileStorage)
      await namespaced.write('file.txt', new Uint8Array([1, 2, 3]))
      expect(await namespaced.read('file.txt')).toEqual(new Uint8Array([1, 2, 3]))
      expect(await namespaced.list('')).toEqual(['file.txt'])
    })

    it('isolates keys from the parent storage', async () => {
      const namespaced = storage.namespace('isolated')
      await storage.write('root.txt', new Uint8Array([1]))
      await namespaced.write('child.txt', new Uint8Array([2]))

      expect(await storage.list('')).toContain('root.txt')
      expect(await storage.list('')).not.toContain('child.txt')
      expect(await namespaced.list('')).toEqual(['child.txt'])
    })

    it('exposes baseDir pointing to the subdirectory', () => {
      const namespaced = storage.namespace('nested')
      expect(namespaced.baseDir).toBe(`${baseDir}/nested`)
    })
  })

  describe('constructor config', () => {
    const fakeStrategy = (): SearchStrategy<LocalFileStorage> & { index: Mock; search: Mock } => ({
      index: vi.fn().mockResolvedValue(undefined),
      search: vi.fn().mockResolvedValue([{ key: 'hit.txt', score: 1 }]),
    })

    it('indexes writes and delegates search to a searchStrategy from config', async () => {
      const strategy = fakeStrategy()
      const configured = new LocalFileStorage(baseDir, { searchStrategy: strategy })

      await configured.write('a.txt', new Uint8Array([1]))
      expect(strategy.index).toHaveBeenCalledWith(configured, 'a.txt', new Uint8Array([1]))
      expect(await configured.search('query')).toEqual([{ key: 'hit.txt', score: 1 }])
      expect(strategy.search).toHaveBeenCalledWith(configured, 'query')
    })

    it('routes I/O through a sandbox from config', async () => {
      const sandbox = new NotASandboxLocalEnvironment()
      const writeFile = vi.spyOn(sandbox, 'writeFile')
      const configured = new LocalFileStorage(baseDir, { sandbox })

      await configured.write('a.txt', new Uint8Array([1]))
      expect(writeFile).toHaveBeenCalledWith(`${baseDir}/a.txt`, new Uint8Array([1]))
    })

    it('treats SandboxPathNotFoundError from the sandbox as a missing key', async () => {
      const sandbox = new NotASandboxLocalEnvironment()
      vi.spyOn(sandbox, 'readFile').mockRejectedValue(new SandboxPathNotFoundError(`${baseDir}/missing.txt`))
      const sandboxed = new LocalFileStorage(baseDir, sandbox)

      expect(await sandboxed.read('missing.txt')).toBeNull()
      expect(await sandboxed.list('no-such-dir/')).toEqual([])
    })

    it('accepts a positional sandbox and search strategy', async () => {
      const sandbox = new NotASandboxLocalEnvironment()
      const writeFile = vi.spyOn(sandbox, 'writeFile')
      const strategy = fakeStrategy()
      const positional = new LocalFileStorage(baseDir, sandbox, strategy)

      await positional.write('a.txt', new Uint8Array([1]))
      expect(writeFile).toHaveBeenCalledTimes(1)
      await positional.search('query')
      expect(strategy.search).toHaveBeenCalledTimes(1)
    })

    it('carries a searchStrategy from config through forSandbox and namespace', async () => {
      const strategy = fakeStrategy()
      const configured = new LocalFileStorage(baseDir, { searchStrategy: strategy })

      await configured.forSandbox(new NotASandboxLocalEnvironment()).search('one')
      await configured.namespace('sub').search('two')
      expect(strategy.search.mock.calls.map((call) => call[1])).toEqual(['one', 'two'])
    })
  })

  describe('host filesystem strategies with a sandbox', () => {
    const sandboxSafeStrategy = (): SearchStrategy<LocalFileStorage> & { search: Mock } => ({
      search: vi.fn().mockResolvedValue([]),
    })

    it('marks QmdSearchStrategy as requiring host filesystem access', () => {
      expect(new QmdSearchStrategy().requiresHostFs).toBe(true)
    })

    it('rejects a host filesystem strategy passed with a sandbox', () => {
      const sandbox = new NotASandboxLocalEnvironment()
      // @ts-expect-error the overloads reject this at compile time; the runtime check covers JS callers
      expect(() => new LocalFileStorage(baseDir, sandbox, new QmdSearchStrategy())).toThrow(
        'QmdSearchStrategy requires host filesystem access and cannot be used with a sandbox'
      )
    })

    it('rejects a host filesystem strategy passed with a sandbox in config', () => {
      const config = { sandbox: new NotASandboxLocalEnvironment(), searchStrategy: new QmdSearchStrategy() }
      // @ts-expect-error the overloads reject this at compile time; the runtime check covers JS callers
      expect(() => new LocalFileStorage(baseDir, config)).toThrow(
        'QmdSearchStrategy requires host filesystem access and cannot be used with a sandbox'
      )
    })

    it('accepts a sandbox-safe strategy passed with a sandbox', async () => {
      const strategy = sandboxSafeStrategy()
      const sandboxed = new LocalFileStorage(baseDir, new NotASandboxLocalEnvironment(), strategy)
      await sandboxed.search('query')
      expect(strategy.search).toHaveBeenCalledTimes(1)
    })

    it('rejects at runtime a strategy typed as SearchStrategy that declares requiresHostFs', () => {
      class HostIndexStrategy {
        readonly requiresHostFs = true
        async search(): Promise<[]> {
          return []
        }
      }
      const strategy: SearchStrategy<LocalFileStorage> = new HostIndexStrategy()
      expect(() => new LocalFileStorage(baseDir, new NotASandboxLocalEnvironment(), strategy)).toThrow(
        'HostIndexStrategy requires host filesystem access and cannot be used with a sandbox'
      )
    })

    it('drops a host filesystem strategy in forSandbox and falls back to keyword search', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const bound = new LocalFileStorage(baseDir, undefined, new QmdSearchStrategy()).forSandbox(
        new NotASandboxLocalEnvironment()
      )

      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(
        'strategy=<QmdSearchStrategy> | search strategy requires host filesystem access and is not compatible ' +
          'with sandboxed storage | falling back to keyword search'
      )
      await bound.write('auth.md', new TextEncoder().encode('OAuth2 authentication flow'))
      expect((await bound.search('authentication')).map((result) => result.key)).toEqual(['auth.md'])
      warnSpy.mockRestore()
    })

    it('keeps a sandbox-safe strategy in forSandbox', async () => {
      const strategy = sandboxSafeStrategy()
      const bound = new LocalFileStorage(baseDir, undefined, strategy).forSandbox(new NotASandboxLocalEnvironment())
      await bound.search('query')
      expect(strategy.search).toHaveBeenCalledTimes(1)
    })
  })
})
