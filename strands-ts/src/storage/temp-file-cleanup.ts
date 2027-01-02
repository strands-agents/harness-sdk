import { logger } from '../logging/logger.js'

/**
 * Default age threshold before an orphaned temporary file is treated as stale and eligible for
 * removal. Long enough that an in-flight write in another process is never interrupted.
 *
 * @internal
 */
export const STALE_TEMP_FILE_MAX_AGE_MS = 60 * 60 * 1000

/**
 * Filesystem operations needed to scan and remove stale temporary files.
 *
 * @internal
 */
export interface TempCleanupFs {
  /** Lists entry names in a directory. */
  readdir(path: string): Promise<string[]>
  /** Inspects an entry without following symbolic links. */
  lstat(path: string): Promise<{ isFile(): boolean; mtimeMs: number }>
  /** Removes a file at the given path. */
  unlink(path: string): Promise<void>
}

/**
 * Best-effort removal of stale temporary files in `dir` whose basenames match `tempPattern`.
 *
 * Only regular files (never symbolic links or directories) whose `mtime` is at least `maxAgeMs`
 * old are unlinked. Errors are swallowed so cleanup never fails a completed write.
 *
 * @param dir - Directory containing the target file
 * @param tempPattern - Regular expression matching orphaned temporary file basenames
 * @param maxAgeMs - Minimum age in milliseconds before a matching temporary file is removed
 * @param fsOps - Optional filesystem operations (defaults to `node:fs/promises`)
 * @internal
 */
export async function cleanupStaleTempFiles(
  dir: string,
  tempPattern: RegExp,
  maxAgeMs: number = STALE_TEMP_FILE_MAX_AGE_MS,
  fsOps?: TempCleanupFs
): Promise<void> {
  const fs = fsOps ?? (await import('node:fs/promises'))
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch (error: unknown) {
    logger.debug(`dir=<${dir}>, error=<${error}> | could not scan directory for stale temp files`)
    return
  }

  const candidates = entries.filter((name) => tempPattern.test(name))
  if (candidates.length === 0) return

  const { join } = await import('node:path')
  const cutoffMs = Date.now() - maxAgeMs
  await Promise.all(candidates.map((name) => removeIfStale(fs, join(dir, name), cutoffMs)))
}

async function removeIfStale(fs: TempCleanupFs, filePath: string, cutoffMs: number): Promise<void> {
  try {
    const stats = await fs.lstat(filePath)
    if (!stats.isFile() || stats.mtimeMs > cutoffMs) return
    await fs.unlink(filePath)
  } catch (error: unknown) {
    if (isNotFound(error)) return
    logger.debug(`path=<${filePath}>, error=<${error}> | could not remove stale temp file`)
  }
}

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}
