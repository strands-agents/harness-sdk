import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'

import { containsPath } from '../paths.js'
import { INSTALL_MARKER } from './archive.js'
import type { ImportedAgentProject } from './import.js'
import { IGNORED_DIRECTORIES } from './packaging.js'
import { PREPARATION_INPUTS } from './preparation-plan.js'

const WATCH_IGNORED_DIRECTORIES = new Set([...IGNORED_DIRECTORIES, 'dist', 'venv', 'site-packages', '.pytest_cache'])
const STATE_DIRECTORIES = new Set(['.agent', '.strands'])
const SKILLS_DIRECTORY = 'skills'
const MCP_CONFIG = /mcp.*\.json$/u
const ENVIRONMENT_FILE = /^\.env(?:\.|$)/u
const CODE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py']
const INSTRUCTION_EXTENSIONS = ['.md', '.txt', '.j2', '.jinja', '.jinja2', '.prompt']
const CONFIG_EXTENSIONS = ['.yaml', '.yml', '.toml', '.cedar']
const SOURCE_EXTENSIONS = new Set([...CODE_EXTENSIONS, ...INSTRUCTION_EXTENSIONS, ...CONFIG_EXTENSIONS])
const DATA_EXTENSIONS = new Set(['.json', '.csv', '.tsv', '.xml', '.html', '.sql', '.graphql'])
const SETUP_FILES = new Set([...PREPARATION_INPUTS, 'Pipfile'])
const TYPESCRIPT_CONFIG = /^tsconfig.*\.json$/u
const LOCKFILE = 'package-lock.json'
const RELOAD_DEBOUNCE_MS = 200
const MAX_COMPARED_BYTES = 4 * 1024 * 1024
const MAX_EXTRA_LOADS = 3
const MAX_SEARCHED_FOLDERS = 10_000

/** Whether each change to this file reloads the agent, in `strands --agent` and in `strands dev`. */
export const isAgentSourceFile = (path: string): boolean => {
  const parts = path.split(/[\\/]/u).filter(Boolean)
  const name = parts.at(-1)
  if (
    !name ||
    parts.some((part) => WATCH_IGNORED_DIRECTORIES.has(part)) ||
    parts.some((part, index) => STATE_DIRECTORIES.has(part) && parts[index + 1] !== SKILLS_DIRECTORY)
  ) {
    return false
  }
  const lowerName = name.toLowerCase()
  return (
    parts.slice(0, -1).includes(SKILLS_DIRECTORY) ||
    SOURCE_EXTENSIONS.has(extname(lowerName)) ||
    MCP_CONFIG.test(lowerName) ||
    ENVIRONMENT_FILE.test(lowerName) ||
    TYPESCRIPT_CONFIG.test(lowerName) ||
    SETUP_FILES.has(name)
  )
}

/** Whether the agent can have read this file when it loaded. An agent can also write such files while it works. */
const isDataFile = (path: string): boolean =>
  DATA_EXTENSIONS.has(extname(path).toLowerCase()) &&
  !path.split(/[\\/]/u).some((part) => part.startsWith('.') || WATCH_IGNORED_DIRECTORIES.has(part))

/** Adds each folder that holds a source file, at any depth, and returns whether `folder` does. */
const findSourceFolders = (
  root: string,
  folder: string,
  found: Set<string>,
  search = { foldersLeft: MAX_SEARCHED_FOLDERS }
): boolean => {
  if (search.foldersLeft === 0) return false
  search.foldersLeft -= 1
  let holdsSource = false
  try {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = join(folder, entry.name)
      const source = entry.isDirectory()
        ? !WATCH_IGNORED_DIRECTORIES.has(entry.name) && findSourceFolders(root, path, found, search)
        : isAgentSourceFile(path)
      holdsSource ||= source
    }
  } catch {
    return holdsSource
  }
  if (holdsSource) found.add(folder)
  return holdsSource
}

/** Notes the source files that change from the moment it starts, so that no edit is missed while the agent loads. */
export class ProjectWatch {
  private readonly _root: string
  private readonly _sources: ReadonlySet<string>
  private readonly _folders = new Set<string>()
  private readonly _changed = new Set<string>()
  /** Whether the install that comes before the first load can still create the lockfile. */
  private _lockfileExpected: boolean
  private _watcher: FSWatcher | undefined
  private _timer: ReturnType<typeof setTimeout> | undefined
  private _error: Error | undefined
  private _privatePaths: readonly string[] = []
  private _onChange: ((paths: readonly string[]) => void) | undefined
  private _onError: ((error: Error) => void) | undefined
  private _dataCounts: (() => boolean) | undefined

  /** `sources` are files that the agent loads whatever their names are. */
  constructor(project: ImportedAgentProject, sources: readonly string[] = []) {
    this._root = project.root
    this._lockfileExpected = !existsSync(join(project.root, LOCKFILE))
    this._sources = new Set([project.entrypoint, ...sources].map((path) => resolve(project.root, path)))
    try {
      this._watcher = watch(project.root, { recursive: true, persistent: false }, (event, filename) =>
        this._note(event, filename?.toString())
      )
      this._watcher.on('error', (error) => this._fail(error))
      // macOS asks the user for access to Documents, Photos, and more when a program reads through the home folder.
      if (!containsPath(project.root, homedir())) findSourceFolders(project.root, '', this._folders)
    } catch (error) {
      this._fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /** `dataCounts` says, when a data file changes, whether that is a change to report. */
  listen(
    onChange: (paths: readonly string[]) => void,
    onError: (error: Error) => void,
    privatePaths: readonly string[] = [],
    dataCounts?: () => boolean
  ): void {
    this._dataCounts = dataCounts
    this._privatePaths = privatePaths.map((path) => resolve(this._root, path))
    this._onChange = onChange
    this._onError = onError
    if (this._error) onError(this._error)
    if (this._changed.size > 0) this._schedule()
  }

  /** The files that changed and that the listener does not know of yet. */
  take(): readonly string[] {
    clearTimeout(this._timer)
    if (this._lockfileExpected && existsSync(join(this._root, INSTALL_MARKER))) this._changed.delete(LOCKFILE)
    this._lockfileExpected = false
    const paths = [...this._changed].filter(
      (path) => !this._privatePaths.some((privatePath) => containsPath(privatePath, resolve(this._root, path)))
    )
    this._changed.clear()
    return paths.sort()
  }

  stop(): void {
    clearTimeout(this._timer)
    this._watcher?.close()
  }

  /** A change without a path can be a change of any file. */
  private _note(event: string, path = ''): void {
    const file =
      path === '' ||
      isAgentSourceFile(path) ||
      this._sources.has(resolve(this._root, path)) ||
      (isDataFile(path) && this._dataCounts?.() === true)
    if (!file && !(event === 'rename' && this._isMovedSourceFolder(normalize(path)))) return
    if (file) for (let folder = dirname(path); folder !== '.'; folder = dirname(folder)) this._folders.add(folder)
    this._changed.add(path)
    if (this._onChange) this._schedule()
  }

  /** A folder that moves can be one event, which does not name the files in it. */
  private _isMovedSourceFolder(path: string): boolean {
    if (!existsSync(join(this._root, path))) return this._folders.delete(path)
    // Linux names each file of a folder that comes in.
    if (process.platform === 'linux' || path.split(sep).some((part) => WATCH_IGNORED_DIRECTORIES.has(part)))
      return false
    return findSourceFolders(this._root, path, this._folders)
  }

  private _schedule(): void {
    clearTimeout(this._timer)
    this._timer = setTimeout(() => {
      const paths = this.take()
      if (paths.length > 0) this._onChange?.(paths)
    }, RELOAD_DEBOUNCE_MS)
  }

  private _fail(error: Error): void {
    this._error = error
    this._onError?.(error)
  }
}

export function watchAgentProject(
  project: ImportedAgentProject,
  onChange: (paths: readonly string[]) => void,
  onError: (error: Error) => void,
  privatePaths: readonly string[] = [],
  started = new ProjectWatch(project),
  dataCounts?: () => boolean
): () => void {
  started.listen(onChange, onError, privatePaths, dataCounts)
  return () => started.stop()
}

/** Undefined for a folder, whose content cannot be compared. */
const contentOf = (path: string): string | undefined => {
  try {
    const details = statSync(path)
    if (details.isDirectory()) return undefined
    // Reading a named pipe, which some password managers use for .env, would block.
    if (!details.isFile()) return 'unreadable'
    const { size, mtimeMs } = details
    if (size > MAX_COMPARED_BYTES) return `${size} ${mtimeMs}`
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return 'missing'
  }
}

/**
 * What the changed files held when the agent last began to load. A file that changes while the agent loads needs
 * another load only if it holds something else now. An agent that writes such a file each time it loads would reload
 * forever, so the loads that follow each other are limited.
 */
export class LoadedSources {
  private readonly _contents = new Map<string, string | undefined>()
  private _extraLoads = 0

  remember(paths: Iterable<string>): void {
    for (const path of paths) this._contents.set(path, contentOf(path))
  }

  /** Whether the agent has to load again for files that changed while it loaded. */
  check(paths: Iterable<string>): 'current' | 'outdated' | 'limit' {
    const outdated = [...paths].some((path) => {
      const content = contentOf(path)
      return content === undefined || content !== this._contents.get(path)
    })
    if (!outdated || this._extraLoads === MAX_EXTRA_LOADS) {
      this._extraLoads = 0
      return outdated ? 'limit' : 'current'
    }
    this._extraLoads += 1
    return 'outdated'
  }
}
