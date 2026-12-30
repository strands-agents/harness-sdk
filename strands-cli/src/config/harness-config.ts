import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { expandHome, isMissingPathError } from '../paths.js'
import { errorMessage } from '../terminal/text.js'
import { isRecord } from '../values.js'

const HARNESS_NAME = /^[\p{L}\p{N}_-][\p{L}\p{N}._-]*$/u

/** A `harness.json`: `HarnessAgentConfig` fields plus `baseDir`, the folder its relative paths start from. */
interface HarnessDefinition {
  profile?: unknown
  profileBaseDir?: unknown
}

/** The file of the harness that `harness` in the CLI config names. */
export function harnessConfigPath(configPath: string, name: unknown): string {
  const folder = join(dirname(configPath), 'harnesses')
  if (typeof name !== 'string' || !HARNESS_NAME.test(name)) {
    throw new Error(
      `Invalid CLI config at ${configPath}: harness must be the name of a folder in ${folder}, not a path or a table`
    )
  }
  return join(folder, name, 'harness.json')
}

export async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (isMissingPathError(error)) return undefined
    throw error
  }
}

/** Replaces `path` in one step with a file only the user can read; a symbolic link is replaced, not followed. */
export async function writePrivateFile(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, contents, { mode: 0o600, flush: true })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Reads a harness, or returns undefined when it has no file. */
export async function readHarness(path: string): Promise<HarnessDefinition | undefined> {
  const text = await readOptionalFile(path)
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/u, ''))
    if (!isRecord(value)) throw new Error('expected an object of harness options')
    const { baseDir, ...profile } = value
    if (baseDir === undefined) return { profile }
    if (typeof baseDir !== 'string' || !isAbsolute(baseDir)) throw new Error('baseDir must be an absolute path')
    return { profile, profileBaseDir: baseDir }
  } catch (error) {
    throw new Error(`Invalid harness at ${path}: ${errorMessage(error)}`, { cause: error })
  }
}

export async function writeHarness(path: string, { profile, profileBaseDir }: HarnessDefinition): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  // An older config can hold a relative folder, which started from the folder that the CLI ran in.
  const baseDir = typeof profileBaseDir === 'string' ? resolve(expandHome(profileBaseDir)) : undefined
  await writePrivateFile(path, `${JSON.stringify({ ...(isRecord(profile) ? profile : {}), baseDir }, null, 2)}\n`)
}

/**
 * Finds the harness for a profile that names none: the one it already `moved` to, or the first free name. A backup of
 * the CLI config marks a name that a move took; any other existing folder, such as an exported project, is passed over.
 */
export async function findHarnessSlot(
  configPath: string,
  holdsProfile: (backup: string) => boolean
): Promise<{ name: string; backupPath: string; moved: boolean }> {
  for (let index = 1; ; index++) {
    const name = index === 1 ? 'default' : `default-${index}`
    const path = harnessConfigPath(configPath, name)
    const backupPath = `${configPath}.${name}.bak`
    const backup = await readOptionalFile(backupPath)
    const usable = backup === undefined ? !existsSync(dirname(path)) : holdsProfile(backup)
    if (usable) return { name, backupPath, moved: existsSync(path) }
  }
}
