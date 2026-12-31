import type { Sandbox } from '../sandbox/base.js'
import type { SearchStrategy } from './search/types.js'
import type { Storage, StorageSearchResult } from './storage.js'

import { StorageError } from '../errors.js'
import { logger } from '../logging/logger.js'
import { defaultSandbox } from '../sandbox/default.js'
import { warnOnce } from '../logging/warn-once.js'
import { NAMESPACED, normalizeKey, normalizePrefix } from './storage.js'
import { KeywordSearchStrategy } from './search/keyword.js'

/**
 * A search strategy that works when the storage is bound to a sandbox. Strategies that read or write
 * the host filesystem directly (an index file next to the storage directory, a folder scan) declare
 * `readonly requiresHostFs = true`, as `QmdSearchStrategy` does, so they do not match this type.
 */
type SandboxSafeSearchStrategy = SearchStrategy<LocalFileStorage> & { readonly requiresHostFs?: false }

/**
 * Configuration for {@link LocalFileStorage}.
 *
 * A sandbox can only be combined with a strategy that does not require host filesystem access, so
 * passing `QmdSearchStrategy` together with a sandbox is a type error.
 */
export type LocalFileStorageConfig =
  | {
      /** Sandbox to route I/O through. Usually set via {@link LocalFileStorage.forSandbox}. */
      sandbox?: Sandbox
      /**
       * Search strategy. When set, `write()` automatically indexes entries and `search()` delegates
       * to the strategy instead of the default keyword scan.
       */
      searchStrategy?: SandboxSafeSearchStrategy
    }
  | {
      sandbox?: undefined
      /**
       * Search strategy. When set, `write()` automatically indexes entries and `search()` delegates
       * to the strategy instead of the default keyword scan.
       */
      searchStrategy?: SearchStrategy<LocalFileStorage>
    }

/**
 * Tells a sandbox passed positionally apart from a {@link LocalFileStorageConfig}. Checks the shape
 * rather than `instanceof` so structurally-typed sandboxes are recognised too.
 *
 * @param value - The constructor's second argument
 * @returns True if `value` is a sandbox
 */
function isSandbox(value: Sandbox | LocalFileStorageConfig): value is Sandbox {
  return typeof (value as Sandbox).writeFile === 'function'
}

/**
 * Returns true if the strategy only uses the storage's own methods and so works with a sandbox.
 *
 * @param strategy - The search strategy to check
 * @returns Whether the strategy is sandbox-safe
 */
function isSandboxSafe(strategy: SearchStrategy<LocalFileStorage>): strategy is SandboxSafeSearchStrategy {
  return !('requiresHostFs' in strategy && strategy.requiresHostFs === true)
}

/**
 * Returns true if the error represents a missing or non-directory path (ENOENT or ENOTDIR).
 *
 * @param error - The caught error to inspect
 * @returns Whether the error is a filesystem not-found error
 */
function isNotFoundError(error: unknown): boolean {
  if (error === null || typeof error !== 'object' || !('code' in error)) return false
  return error.code === 'ENOENT' || error.code === 'ENOTDIR'
}

/**
 * Returns true if the error carries one of the given Node.js error codes.
 *
 * @param error - The caught error to inspect
 * @param codes - Error codes to match
 * @returns Whether the error has one of the codes
 */
function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && codes.includes(error.code as string)
}

/**
 * Returns true if `path`, or a directory between `root` and it, is a symbolic link. `root` and the
 * directories above it may be links; the walk stops at the first path that does not exist yet.
 *
 * @param root - Storage root directory
 * @param path - Host filesystem path below `root`
 * @returns Whether a symbolic link lies on the way from `root` to `path`
 */
async function hasLinkBelow(root: string, path: string): Promise<boolean> {
  const { lstat } = await import('node:fs/promises')
  const { join, relative, resolve, sep } = await import('node:path')
  let current = resolve(root)
  for (const segment of relative(current, resolve(path)).split(sep).filter(Boolean)) {
    current = join(current, segment)
    try {
      if ((await lstat(current)).isSymbolicLink()) return true
    } catch {
      return false
    }
  }
  return false
}

/**
 * Returns true if `sandbox` is the registered default host sandbox (none is registered in browsers).
 *
 * @param sandbox - Sandbox to check
 * @returns Whether `sandbox` is the default sandbox
 */
function isDefaultSandbox(sandbox: Sandbox): boolean {
  try {
    return sandbox === defaultSandbox.get()
  } catch {
    return false
  }
}

/**
 * Local-filesystem {@link Storage} backend.
 *
 * Persists each key as a file under a base directory, mapping the key's `/` segments
 * onto directory segments. On the host filesystem, writes are atomic (write to a
 * scratch sibling, then rename) so a crash mid-write never leaves a partially written
 * file. Directories it creates from the base directory down, and the files it writes,
 * are accessible to the owner only; on POSIX, the first write logs a warning if an existing base directory is
 * accessible by group or others. A key whose file, or a directory below the base directory
 * on the way to it, is a symbolic link is refused, and a key that is not a regular file is not read.
 * When bound to a {@link Sandbox} via {@link forSandbox}, all I/O is routed
 * through that sandbox instead of the host's `node:fs` (atomicity, permissions and
 * symbolic link handling depend on the sandbox implementation).
 *
 * @example
 * ```typescript
 * import { LocalFileStorage } from '@strands-agents/sdk/storage'
 *
 * const storage = new LocalFileStorage('./.strands/')
 * await storage.write('sessions/abc/snapshot.json', bytes)
 *
 * // With a search strategy
 * const indexed = new LocalFileStorage('./memory/', { searchStrategy: new QmdSearchStrategy() })
 * ```
 */
export class LocalFileStorage implements Storage {
  private readonly _baseDir: string
  /** Base directory of the storage this instance was namespaced from, or its own. */
  private _rootDir: string
  /** Whether a host write has checked the root's permissions; shared with namespaced views. */
  private _rootCheck = { done: false }
  private readonly _sandbox: Sandbox | undefined
  private readonly _searchStrategy: SearchStrategy<LocalFileStorage> | undefined

  /** The resolved root directory for this storage instance. */
  get baseDir(): string {
    return this._baseDir
  }

  /**
   * @param baseDir - Root directory under which keys are stored. Defaults to `./.strands/`.
   * @param config - Optional sandbox and search strategy. See {@link LocalFileStorageConfig}.
   * @throws Error if `config.sandbox` is set and `config.searchStrategy.requiresHostFs` is true
   */
  constructor(baseDir?: string, config?: LocalFileStorageConfig)
  /**
   * @param baseDir - Root directory under which keys are stored. Defaults to `./.strands/`.
   * @param sandbox - Optional sandbox to route I/O through. Usually set via {@link forSandbox}.
   * @param searchStrategy - Optional search strategy. When set, `write()` automatically indexes
   *   entries and `search()` delegates to the strategy instead of the default keyword scan. Must be
   *   a strategy that does not require host filesystem access when `sandbox` is set.
   * @throws Error if `sandbox` is set and `searchStrategy.requiresHostFs` is true
   */
  constructor(baseDir?: string, sandbox?: Sandbox, searchStrategy?: SandboxSafeSearchStrategy)
  /**
   * @param baseDir - Root directory under which keys are stored. Defaults to `./.strands/`.
   * @param sandbox - Must be omitted or `undefined` to use a strategy that requires host filesystem access.
   * @param searchStrategy - Optional search strategy. When set, `write()` automatically indexes
   *   entries and `search()` delegates to the strategy instead of the default keyword scan.
   */
  constructor(baseDir?: string, sandbox?: undefined, searchStrategy?: SearchStrategy<LocalFileStorage>)
  constructor(
    baseDir: string = './.strands/',
    sandboxOrConfig?: Sandbox | LocalFileStorageConfig,
    searchStrategy?: SearchStrategy<LocalFileStorage>
  ) {
    let sandbox: Sandbox | undefined
    let strategy: SearchStrategy<LocalFileStorage> | undefined
    if (sandboxOrConfig === undefined || isSandbox(sandboxOrConfig)) {
      sandbox = sandboxOrConfig
      strategy = searchStrategy
    } else {
      sandbox = sandboxOrConfig.sandbox
      strategy = sandboxOrConfig.searchStrategy
    }
    // The overloads reject this at compile time; this check covers JavaScript callers and casts.
    if (sandbox && strategy && !isSandboxSafe(strategy)) {
      throw new Error(`${strategy.constructor.name} requires host filesystem access and cannot be used with a sandbox`)
    }
    if (sandbox && isDefaultSandbox(sandbox)) sandbox = undefined
    this._baseDir = baseDir.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1')
    this._rootDir = this._baseDir
    this._sandbox = sandbox
    this._searchStrategy = strategy
  }

  /**
   * Returns a storage instance whose I/O is routed through `sandbox`.
   *
   * Instances already bound to a sandbox return themselves unchanged, and so do unbound instances
   * given the default host sandbox, keeping their host checks. A search strategy that
   * requires host filesystem access is dropped with a warning, falling back to the keyword scan
   * (which reads through the sandbox).
   *
   * @param sandbox - Sandbox to route the returned instance's I/O through
   * @returns A new `LocalFileStorage` with the same base directory, routed through `sandbox`
   */
  forSandbox(sandbox: Sandbox): LocalFileStorage {
    if (this._sandbox || isDefaultSandbox(sandbox)) return this
    const strategy = this._searchStrategy
    if (strategy && !isSandboxSafe(strategy)) {
      logger.warn(
        `strategy=<${strategy.constructor.name}> | search strategy requires host filesystem access and is not ` +
          'compatible with sandboxed storage | falling back to keyword search'
      )
      return new LocalFileStorage(this._baseDir, sandbox)
    }
    return new LocalFileStorage(this._baseDir, sandbox, strategy)
  }

  /**
   * Stores `data` under `key`, overwriting any existing value.
   *
   * @param key - Opaque string key identifying the value
   * @param data - Raw bytes to persist
   * @throws {@link StorageError} if the key is invalid, its file or a directory on the way to it is a symbolic link, or the write fails
   */
  async write(key: string, data: Uint8Array): Promise<void> {
    const normalized = normalizeKey(key)
    const path = this._pathFor(normalized)
    if (this._sandbox) {
      try {
        await this._sandbox.writeFile(path, data)
      } catch (error: unknown) {
        throw new StorageError(`Failed to write '${normalized}' to sandbox storage`, { cause: error })
      }
      return
    }
    let tmpPath: string | undefined
    try {
      await this._warnIfRootIsOpen()
      const { mkdir, writeFile, rename } = await import('node:fs/promises')
      const { dirname, resolve } = await import('node:path')
      if (await hasLinkBelow(this._rootDir, path)) {
        throw new StorageError(`Refusing to write '${normalized}' through a symbolic link in local storage`)
      }
      // Directories above the storage root keep the default mode. Windows rejects mkdir on a drive
      // root, and a real failure here also fails the mkdir below.
      await mkdir(dirname(resolve(this._rootDir)), { recursive: true }).catch(() => {})
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const { randomUUID } = await import('node:crypto')
      tmpPath = `${path}.__strands_tmp_${randomUUID()}`
      await writeFile(tmpPath, data, { mode: 0o600, flag: 'wx' })
      await rename(tmpPath, path)
    } catch (error: unknown) {
      if (error instanceof StorageError) throw error
      // On EEXIST the scratch path was not created by this call, so it is not ours to remove.
      if (tmpPath && !hasErrorCode(error, 'EEXIST')) {
        const { rm } = await import('node:fs/promises')
        await rm(tmpPath, { force: true }).catch(() => {})
      }
      throw new StorageError(`Failed to write '${normalized}' to local storage`, { cause: error })
    }

    if (this._searchStrategy) {
      await this._searchStrategy.index?.(this, normalized, data)
    }
  }

  /**
   * Retrieves the bytes previously stored under `key`.
   *
   * @param key - The key to read
   * @returns The stored bytes, or `null` if no value exists for `key`
   * @throws {@link StorageError} if the key is invalid, its file or a directory on the way to it is a symbolic link, its file is
   *   not a regular file, or the read fails
   */
  async read(key: string): Promise<Uint8Array | null> {
    const normalized = normalizeKey(key)
    const path = this._pathFor(normalized)
    if (this._sandbox) {
      try {
        return await this._sandbox.readFile(path)
      } catch (error: unknown) {
        if (isNotFoundError(error)) return null
        throw new StorageError(`Failed to read '${normalized}' from sandbox storage`, { cause: error })
      }
    }
    // Callers such as keyword search skip a key that fails to read, so the refusal is also logged.
    const refuseSymlink = (options?: ErrorOptions): StorageError => {
      warnOnce(logger, `path=<${path}> | refusing to read symbolic link in local storage`)
      return new StorageError(`Refusing to read '${normalized}' through a symbolic link in local storage`, options)
    }
    try {
      const { open, constants } = await import('node:fs/promises')
      if (await hasLinkBelow(this._rootDir, path)) {
        throw refuseSymlink()
      }
      // O_NOFOLLOW (not on Windows) also refuses a link swapped in after the check above, and
      // O_NONBLOCK keeps a named pipe at the key from blocking the open.
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      try {
        if (!(await handle.stat()).isFile()) {
          warnOnce(logger, `path=<${path}> | refusing to read a path that is not a regular file in local storage`)
          throw new StorageError(`Refusing to read '${normalized}': not a regular file in local storage`)
        }
        return new Uint8Array(await handle.readFile())
      } finally {
        await handle.close()
      }
    } catch (error: unknown) {
      if (error instanceof StorageError) throw error
      if (isNotFoundError(error)) return null
      // ELOOP on Linux and macOS, EMLINK on FreeBSD.
      if (hasErrorCode(error, 'ELOOP', 'EMLINK')) {
        throw refuseSymlink({ cause: error })
      }
      throw new StorageError(`Failed to read '${normalized}' from local storage`, { cause: error })
    }
  }

  /**
   * Deletes the value stored under `key`. A no-op if the key does not exist.
   *
   * @param key - The key to delete
   * @throws {@link StorageError} if the key is invalid, a directory on the way to it is a symbolic link, or the delete fails
   */
  async delete(key: string): Promise<void> {
    const normalized = normalizeKey(key)
    const path = this._pathFor(normalized)
    if (this._sandbox) {
      try {
        await this._sandbox.removeFile(path)
      } catch (error: unknown) {
        if (!isNotFoundError(error)) {
          throw new StorageError(`Failed to delete '${normalized}' from sandbox storage`, { cause: error })
        }
      }
      return
    }
    // A link at the key itself is safe to delete: rm removes the link, not its target.
    const { dirname } = await import('node:path')
    if (await hasLinkBelow(this._rootDir, dirname(path))) {
      throw new StorageError(`Refusing to delete '${normalized}' through a symbolic link in local storage`)
    }
    try {
      const { rm } = await import('node:fs/promises')
      await rm(path, { force: true })
    } catch (error: unknown) {
      throw new StorageError(`Failed to delete '${normalized}' from local storage`, { cause: error })
    }
  }

  /**
   * Lists the keys whose names begin with `prefix`, sorted lexicographically.
   *
   * @param prefix - Key prefix to match. An empty string matches all keys.
   * @returns The matching keys, sorted ascending
   * @throws {@link StorageError} if the prefix is invalid, a directory between the storage root and the prefix is a symbolic link, or the listing fails
   */
  async list(prefix: string): Promise<string[]> {
    const normalized = normalizePrefix(prefix)
    const base = this._baseDir.replace(/\/$/, '')
    // Narrow the walk to the deepest directory the prefix fully specifies
    const lastSlash = normalized.lastIndexOf('/')
    const dirPortion = lastSlash >= 0 ? normalized.slice(0, lastSlash) : ''
    const startDir = dirPortion ? `${base}/${dirPortion}` : base
    if (!this._sandbox && (await hasLinkBelow(this._rootDir, startDir))) {
      throw new StorageError(`Refusing to list '${normalized}' through a symbolic link in local storage`)
    }
    const keys = this._sandbox
      ? await this._listKeysSandbox(startDir, dirPortion)
      : await this._listKeysHost(startDir, dirPortion)
    return keys.filter((key) => key.startsWith(normalized)).sort()
  }

  /**
   * Warns once if the storage root is accessible by group or others; an existing root keeps its mode.
   * The check is advisory, so it never fails a write. A check that fails is tried again on the next write.
   */
  private async _warnIfRootIsOpen(): Promise<void> {
    // Windows does not report POSIX permission bits.
    if (this._rootCheck.done || process.platform === 'win32') return
    const { resolve } = await import('node:path')
    const { stat } = await import('node:fs/promises')
    const root = resolve(this._rootDir)
    try {
      const stats = await stat(root)
      this._rootCheck.done = true
      const mode = stats.mode & 0o777
      if (stats.isDirectory() && mode & 0o077) {
        warnOnce(
          logger,
          `path=<${root}>, mode=<${mode.toString(8)}> | storage directory is accessible by group or others | restrict it with chmod 700`
        )
      }
    } catch (error: unknown) {
      logger.debug(`path=<${root}>, error=<${error}> | could not check storage directory permissions`)
    }
  }

  private _pathFor(key: string): string {
    const base = this._baseDir.replace(/\/$/, '')
    return `${base}/${key}`
  }

  private async _listKeysHost(dir: string, keyPrefix: string): Promise<string[]> {
    const { readdir } = await import('node:fs/promises')

    const walk = async (walkDir: string, walkPrefix: string): Promise<string[]> => {
      let entries
      try {
        entries = await readdir(walkDir, { withFileTypes: true })
      } catch (error: unknown) {
        if (isNotFoundError(error)) return []
        throw new StorageError(`Failed to list local storage under '${walkPrefix}'`, { cause: error })
      }
      const found: string[] = []
      for (const entry of entries) {
        if (!entry.isDirectory() && entry.name.includes('.__strands_tmp')) continue
        const childKey = walkPrefix ? `${walkPrefix}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          found.push(...(await walk(`${walkDir}/${entry.name}`, childKey)))
        } else {
          found.push(childKey)
        }
      }
      return found
    }

    return walk(dir, keyPrefix)
  }

  private async _listKeysSandbox(dir: string, keyPrefix: string): Promise<string[]> {
    const sandbox = this._sandbox!

    const walk = async (walkDir: string, walkPrefix: string): Promise<string[]> => {
      let entries
      try {
        entries = await sandbox.listFiles(walkDir)
      } catch (error: unknown) {
        if (isNotFoundError(error)) return []
        throw new StorageError(`Failed to list sandbox storage under '${walkPrefix}'`, { cause: error })
      }
      const found: string[] = []
      for (const entry of entries) {
        if (!entry.isDir && entry.name.includes('.__strands_tmp')) continue
        const childKey = walkPrefix ? `${walkPrefix}/${entry.name}` : entry.name
        if (entry.isDir) {
          found.push(...(await walk(`${walkDir}/${entry.name}`, childKey)))
        } else {
          found.push(childKey)
        }
      }
      return found
    }

    return walk(dir, keyPrefix)
  }

  /**
   * Searches stored content using the configured strategy.
   *
   * Delegates to the search strategy when one is set, otherwise falls back
   * to keyword token-overlap scoring.
   *
   * @param query - Natural-language search query
   * @returns All matches with relevance scores, ranked best-first
   */
  async search(query: string): Promise<StorageSearchResult[]> {
    if (this._searchStrategy) {
      return this._searchStrategy.search(this, query)
    }
    return KeywordSearchStrategy.search(this, query)
  }

  /**
   * Returns a namespaced `LocalFileStorage` rooted at the subdirectory.
   */
  namespace(prefix: string): LocalFileStorage {
    const normalized = normalizePrefix(prefix)
    const subDir = normalized ? `${this._baseDir.replace(/\/$/, '')}/${normalized}` : this._baseDir
    const scoped = this._sandbox
      ? // The constructor only accepts a sandbox together with a sandbox-safe strategy.
        new LocalFileStorage(subDir, this._sandbox, this._searchStrategy as SandboxSafeSearchStrategy)
      : new LocalFileStorage(subDir, undefined, this._searchStrategy)
    Object.defineProperty(scoped, NAMESPACED, { value: true })
    scoped._rootDir = this._rootDir
    scoped._rootCheck = this._rootCheck
    return scoped
  }
}

/**
 * Skips the open-root warning for a storage rooted at a directory the caller chose for one file.
 *
 * @param storage - Storage whose root permissions are not reported
 * @returns The same storage
 * @internal
 */
export function skipRootPermissionCheck(storage: LocalFileStorage): LocalFileStorage {
  storage['_rootCheck'].done = true
  return storage
}
