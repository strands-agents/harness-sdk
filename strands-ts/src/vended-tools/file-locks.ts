/**
 * Per-file locks so the sandbox-routed file tools apply calls on one file in turn.
 */

import type { Sandbox } from '../sandbox/base.js'

const locks = new WeakMap<Sandbox, Map<string, Promise<unknown>>>()

/**
 * Run `fn` once every earlier call for the same sandbox and path has settled, so a
 * read-modify-write of the file does not interleave with another tool call on it.
 *
 * @internal
 * @param sandbox - The sandbox holding the file.
 * @param path - The file's path in the sandbox.
 * @param fn - The file operation to run.
 * @returns What `fn` returns.
 */
export async function withFileLock<T>(sandbox: Sandbox, path: string, fn: () => Promise<T>): Promise<T> {
  let byPath = locks.get(sandbox)
  if (!byPath) {
    byPath = new Map()
    locks.set(sandbox, byPath)
  }
  const prev = byPath.get(path) ?? Promise.resolve()
  const current = prev.catch(() => {}).then(fn)
  byPath.set(path, current)
  try {
    return await current
  } finally {
    if (byPath.get(path) === current) {
      byPath.delete(path)
    }
  }
}
