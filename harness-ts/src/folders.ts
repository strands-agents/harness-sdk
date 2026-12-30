import { lstat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * Throws when a symbolic link lies on the way to `path`, one of the harness's own folders. The walk starts at the
 * working directory when `path` is inside it, because a cloned project there can ship links, and otherwise at `start`,
 * which the caller chose and may itself be a link. It stops at the first part that does not exist yet.
 */
export async function refuseLinkedFolder(kind: string, path: string, start: string = path): Promise<void> {
  const cwd = process.cwd()
  const fromCwd = relative(cwd, resolve(path))
  let current = fromCwd === '..' || fromCwd.startsWith(`..${sep}`) || isAbsolute(fromCwd) ? resolve(start) : cwd
  for (const part of relative(current, resolve(path)).split(sep).filter(Boolean)) {
    current = join(current, part)
    const stats = await lstat(current).catch(() => undefined)
    if (!stats) return
    if (stats.isSymbolicLink())
      throw new Error(`Refusing to use ${kind} folder ${path}: ${current} is a symbolic link.`)
  }
}
