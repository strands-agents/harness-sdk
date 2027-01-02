import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { lutimes, mkdir, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { logger } from '../../logging/logger.js'
import { cleanupStaleTempFiles, STALE_TEMP_FILE_MAX_AGE_MS } from '../temp-file-cleanup.js'
import type { TempCleanupFs } from '../temp-file-cleanup.js'

const TEMP_PATTERN = /^.+\.tmp$/

// Regression: https://github.com/strands-agents/harness-sdk/issues/6273
describe('cleanupStaleTempFiles', () => {
  let dir: string

  beforeEach(async () => {
    dir = join(tmpdir(), `strands-cleanup-test-${randomUUID()}`)
    await mkdir(dir, { recursive: true })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  it('removes matching regular files older than maxAgeMs and keeps fresh or non-matching entries', async () => {
    const staleDate = new Date(Date.now() - STALE_TEMP_FILE_MAX_AGE_MS - 60_000)
    const almostStaleDate = new Date(Date.now() - STALE_TEMP_FILE_MAX_AGE_MS + 60_000)

    await writeFile(join(dir, 'stale.tmp'), 'old')
    await writeFile(join(dir, 'almost.tmp'), 'recent')
    await writeFile(join(dir, 'fresh.tmp'), 'new')
    await writeFile(join(dir, 'keep.json'), 'real')
    await mkdir(join(dir, 'nested.tmp'))

    await utimes(join(dir, 'stale.tmp'), staleDate, staleDate)
    await utimes(join(dir, 'almost.tmp'), almostStaleDate, almostStaleDate)
    await utimes(join(dir, 'keep.json'), staleDate, staleDate)
    await utimes(join(dir, 'nested.tmp'), staleDate, staleDate)

    await cleanupStaleTempFiles(dir, TEMP_PATTERN)

    expect((await readdir(dir)).sort()).toEqual(['almost.tmp', 'fresh.tmp', 'keep.json', 'nested.tmp'])
  })

  it.skipIf(process.platform === 'win32')('does not remove symbolic links matching the pattern', async () => {
    const staleDate = new Date(Date.now() - STALE_TEMP_FILE_MAX_AGE_MS - 60_000)
    const target = join(dir, 'real.json')
    await writeFile(target, 'keep')
    await symlink(target, join(dir, 'link.tmp'))
    await lutimes(join(dir, 'link.tmp'), staleDate, staleDate)

    await cleanupStaleTempFiles(dir, TEMP_PATTERN)

    expect((await readdir(dir)).sort()).toEqual(['link.tmp', 'real.json'])
  })

  it('ignores ENOENT when a candidate is removed concurrently', async () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {})
    const enoent = Object.assign(new Error('Gone'), { code: 'ENOENT' })
    const fsOps: TempCleanupFs = {
      readdir: vi.fn().mockResolvedValue(['gone-before-lstat.tmp', 'gone-before-unlink.tmp']),
      lstat: vi
        .fn()
        .mockRejectedValueOnce(enoent)
        .mockResolvedValueOnce({ isFile: () => true, mtimeMs: 0 }),
      unlink: vi.fn().mockRejectedValueOnce(enoent),
    }

    await expect(cleanupStaleTempFiles(dir, TEMP_PATTERN, 1000, fsOps)).resolves.toBeUndefined()
    expect(debug).not.toHaveBeenCalled()
  })

  it('swallows unexpected filesystem errors and logs at debug level', async () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {})
    const permissionError = Object.assign(new Error('Denied'), { code: 'EACCES' })
    const readdirFailFs: TempCleanupFs = {
      readdir: vi.fn().mockRejectedValueOnce(permissionError),
      lstat: vi.fn(),
      unlink: vi.fn(),
    }
    const unlinkFailFs: TempCleanupFs = {
      readdir: vi.fn().mockResolvedValueOnce(['stale.tmp']),
      lstat: vi.fn().mockResolvedValueOnce({ isFile: () => true, mtimeMs: 0 }),
      unlink: vi.fn().mockRejectedValueOnce(permissionError),
    }

    await expect(cleanupStaleTempFiles(dir, TEMP_PATTERN, 1000, readdirFailFs)).resolves.toBeUndefined()
    await expect(cleanupStaleTempFiles(dir, TEMP_PATTERN, 1000, unlinkFailFs)).resolves.toBeUndefined()
    expect(debug).toHaveBeenCalledTimes(2)
  })
})
