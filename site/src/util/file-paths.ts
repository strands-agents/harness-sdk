import { isAbsolute, relative, sep } from 'node:path'

/** Check containment between absolute paths. Resolve symlinks before calling. */
export function isPathInside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}
