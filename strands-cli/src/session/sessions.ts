import { type HarnessAgentOptions, type SessionConfig } from '@strands-agents/harness'
import { AfterInvocationEvent, SessionManager, type Agent } from '@strands-agents/sdk'
import { promises as fs, type Stats } from 'node:fs'
import { basename, join, posix, relative, resolve, win32 } from 'node:path'
import { isMissingPathError } from '../paths.js'
import { errorMessage, graphemes, oneLine, sanitizeTerminalText } from '../terminal/text.js'
import { isRecord } from '../values.js'
import type { SessionRootCatalog } from './catalog.js'
import { isAttachedText } from './desktop-profile.js'

/** The `session` option unpacked: `enabled` mirrors the harness toggle (`undefined` leaves the default on). */
export interface SessionSettings {
  enabled: boolean
  id?: string
  dir?: string
  manager?: SessionManager
}

export function sessionSettings(session: HarnessAgentOptions['session']): SessionSettings {
  if (session === undefined || session === true) {
    return { enabled: true }
  }
  if (session === false || session === null) {
    return { enabled: false }
  }
  if (session instanceof SessionManager) {
    return { enabled: true, manager: session }
  }
  return {
    enabled: true,
    ...(session.id !== undefined ? { id: session.id } : {}),
    ...(session.dir !== undefined ? { dir: session.dir } : {}),
  }
}

export function sessionDir(options: Pick<HarnessAgentOptions, 'session'>): string | undefined {
  return sessionSettings(options.session).dir
}

/**
 * Sets `session.id`/`session.dir`, keeping other configured keys. A disabled session or a `SessionManager`
 * instance is returned as is; `id: undefined` clears the id so the harness mints a fresh one.
 */
export function withSession(
  options: HarnessAgentOptions,
  settings: { id?: string | undefined; dir?: string }
): HarnessAgentOptions {
  if (options.session === false || options.session === null || options.session instanceof SessionManager) {
    return options
  }
  const current: SessionConfig = typeof options.session === 'object' && options.session !== null ? options.session : {}
  const next: SessionConfig = { ...current }
  if ('id' in settings) {
    if (settings.id === undefined) delete next.id
    else next.id = settings.id
  }
  if (settings.dir !== undefined) next.dir = settings.dir
  return { ...options, session: next }
}

export interface ResumeSession {
  sessionId: string
  sessionDirectory: string
  workspace: string
  agentProject?: string
  devWorkspace?: string
}

const SCRIPT_FILE = /\.[cm]?[jt]s$/iu
const INSTALLED_PACKAGE = /[\\/]node_modules[\\/]/u

const startedProgram = (entry = process.argv[1]): readonly string[] => {
  if (!entry) return ['strands']
  if (!SCRIPT_FILE.test(entry)) return [basename(entry)]
  return INSTALLED_PACKAGE.test(entry) ? ['strands'] : ['node', entry]
}

export function sessionResumeCommand(
  session: ResumeSession,
  options: { cwd?: string; platform?: NodeJS.Platform; entry?: string } = {}
): string {
  const platform = options.platform ?? process.platform
  const paths = platform === 'win32' ? win32 : posix
  const workspace = paths.resolve(session.workspace)
  const directory = paths.resolve(workspace, session.sessionDirectory)
  const quote = (value: string): string => quoteArgument(value, platform)
  const command = session.devWorkspace
    ? [...startedProgram(options.entry).map(quote), 'dev', '--workspace', quote(paths.resolve(session.devWorkspace))]
    : ['strands']
  if (session.agentProject) command.push('--agent', quote(session.agentProject))
  command.push('--session-id', quote(session.sessionId))
  if (!session.devWorkspace) command.push('--set', quote(`session.dir=${JSON.stringify(directory)}`))
  const resume = command.join(' ')
  if (workspace === paths.resolve(options.cwd ?? process.cwd())) return resume
  const changeDirectory =
    platform === 'win32'
      ? `Set-Location -LiteralPath ${quote(workspace)} -ErrorAction Stop;`
      : `cd ${quote(workspace)} &&`
  return `${changeDirectory} ${resume}`
}

function quoteArgument(value: string, platform: NodeJS.Platform): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value
  return platform === 'win32' ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`
}

export { SessionRootCatalog } from './catalog.js'

const SESSION_REFERENCE_PREFIX = 'strands-session:'
const SESSION_METADATA_FILE = 'cli-session.json'
/** Has the folder that last used the session. `project/worker.py` writes it too. */
const SESSION_FOLDER_FILE = 'cli-folder.json'
const sessionNameWrites = new Map<string, Promise<void>>()
export const DEFAULT_SESSION_DIR = './.agent/sessions'

interface SessionInfo extends Partial<SessionMetadata> {
  id: string
  name?: string
  reference?: string
  active: boolean
  directory?: string
  workspace?: string
}

export interface SessionTarget {
  sessionId: string
  name?: string
  agentName?: string
  sessionDirectory: string
  workspace: string
  active: boolean
}

export interface ChatSessionRuntime {
  readonly current: string | undefined
  readonly currentTarget?: SessionTarget | undefined
  readonly directory: string
  list(): Promise<readonly SessionInfo[]>
  resolve(reference: string): Promise<SessionTarget>
  renameCurrent?(name: string): Promise<{ sessionId: string; name: string }>
  renameAgent?(name: string): Promise<{ sessionId: string; name: string }>
}

interface SessionMetadata {
  messageCount: number
  updatedAt: string
  preview?: string
}

interface SessionNameDocument {
  version: 1
  name?: string
  agentName?: string
}

export class FileSessionRuntime implements ChatSessionRuntime {
  private readonly _directory: string
  private readonly _workspace: string
  private readonly _catalog: SessionRootCatalog | undefined
  private readonly _currentSessionResumable: boolean
  readonly directory: string

  constructor(
    private readonly _host: {
      readonly sessionId: string | undefined
      readonly sessionDirectory: string
    },
    directory: string,
    options: { workspace: string; catalog?: SessionRootCatalog; currentSessionResumable?: boolean }
  ) {
    this._directory = resolve(directory)
    this._workspace = resolve(options.workspace)
    this._catalog = options.catalog
    this._currentSessionResumable = options.currentSessionResumable !== false
    this.directory = options.catalog ? 'all registered workspaces' : sanitizeTerminalText(directory)
  }

  get current(): string | undefined {
    return this._host.sessionId === undefined ? undefined : sanitizeTerminalText(this._host.sessionId)
  }

  get currentTarget(): SessionTarget | undefined {
    if (!this._currentSessionResumable || !this._host.sessionId) return undefined
    return {
      sessionId: this._host.sessionId,
      sessionDirectory: resolve(this._host.sessionDirectory),
      workspace: this._workspace,
      active: true,
    }
  }

  async list(): Promise<readonly SessionInfo[]> {
    await this._catalog?.refresh()
    const roots = new Map((this._catalog?.roots() ?? []).map((root) => [root.directory, root]))
    roots.set(this._directory, {
      directory: this._directory,
      workspace: this._workspace,
      lastSeenAt: roots.get(this._directory)?.lastSeenAt ?? '',
    })
    const currentDirectory = resolve(this._host.sessionDirectory)
    const results = await Promise.allSettled(
      [...roots.values()].map(async (root) => {
        const current = root.directory === currentDirectory ? this.current : undefined
        const listed = await listFileSessions(root.directory, current)
        return listed.map((session) => ({
          ...session,
          reference: root.directory === this._directory ? session.id : sessionReference(root.directory, session.id),
          directory: root.directory,
          workspace: root.workspace,
        }))
      })
    )
    const sessions = results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []))
    return sessions.sort((left, right) => {
      if (left.active !== right.active) {
        return left.active ? -1 : 1
      }
      const byUpdated = (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '')
      return byUpdated || left.id.localeCompare(right.id) || (left.directory ?? '').localeCompare(right.directory ?? '')
    })
  }

  async resolve(reference: string): Promise<SessionTarget> {
    await this._catalog?.refresh()
    const selected = parseSessionReference(reference) ?? {
      directory: this._directory,
      id: sanitizeSessionId(reference),
    }
    const root =
      this._catalog?.roots().find((candidate) => candidate.directory === selected.directory) ??
      (selected.directory === this._directory
        ? { directory: this._directory, workspace: this._workspace, lastSeenAt: '' }
        : undefined)
    if (!root) {
      throw new Error(`The workspace for session ${JSON.stringify(selected.id)} is no longer registered.`)
    }
    const { name, agentName } = await readSessionNames(join(root.directory, selected.id))
    return {
      sessionId: selected.id,
      ...(name ? { name } : {}),
      ...(agentName ? { agentName } : {}),
      sessionDirectory: selected.directory,
      workspace: root.workspace,
      active:
        selected.id === this._host.sessionId && resolve(selected.directory) === resolve(this._host.sessionDirectory),
    }
  }

  renameCurrent(name: string): Promise<{ sessionId: string; name: string }> {
    return this._rename('name', name)
  }

  renameAgent(name: string): Promise<{ sessionId: string; name: string }> {
    return this._rename('agentName', name)
  }

  private async _rename(field: 'name' | 'agentName', name: string): Promise<{ sessionId: string; name: string }> {
    if (!this._host.sessionId) {
      throw new Error('The current session is not file-backed.')
    }
    const sessionId = sanitizeSessionId(this._host.sessionId)
    const normalizedName = oneLine(name)
    if (!normalizedName) {
      throw new Error(`${field === 'name' ? 'Session' : 'Agent'} names cannot be empty.`)
    }
    const directory = join(resolve(this._host.sessionDirectory), sessionId)
    const writing = (sessionNameWrites.get(directory) ?? Promise.resolve()).then(() =>
      writeSessionNames(directory, { [field]: normalizedName })
    )
    const pending = writing.catch(() => undefined)
    sessionNameWrites.set(directory, pending)
    try {
      await writing
    } finally {
      if (sessionNameWrites.get(directory) === pending) sessionNameWrites.delete(directory)
    }
    return {
      sessionId: sanitizeTerminalText(sessionId),
      name: normalizedName,
    }
  }
}

async function listFileSessions(directory: string, current?: string): Promise<SessionInfo[]> {
  let entries
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (isMissingPathError(error)) {
      return current ? [{ id: sanitizeTerminalText(current), active: true }] : []
    }
    throw error
  }

  const sessions = (
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => readSession(directory, entry.name, entry.name === current))
    )
  ).filter((session) => session !== undefined)

  if (current && !sessions.some((session) => session.id === current)) {
    sessions.push({ id: sanitizeTerminalText(current), active: true })
  }

  return sessions
}

function sanitizeSessionId(sessionId: string): string {
  return sessionId.trim().replace(/[^A-Za-z0-9_.-]/g, '-') || 'default'
}

function sessionReference(directory: string, id: string): string {
  return `${SESSION_REFERENCE_PREFIX}${Buffer.from(JSON.stringify([directory, id])).toString('base64url')}`
}

function parseSessionReference(reference: string): { directory: string; id: string } | undefined {
  if (!reference.startsWith(SESSION_REFERENCE_PREFIX)) {
    return undefined
  }
  try {
    const encoded = reference.slice(SESSION_REFERENCE_PREFIX.length)
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      typeof parsed[0] !== 'string' ||
      typeof parsed[1] !== 'string'
    ) {
      throw new Error('expected [directory, sessionId]')
    }
    return {
      directory: resolve(parsed[0]),
      id: sanitizeSessionId(parsed[1]),
    }
  } catch (error) {
    throw new Error(`Invalid saved-session reference: ${errorMessage(error)}`, { cause: error })
  }
}

async function readSession(directory: string, id: string, active: boolean): Promise<SessionInfo | undefined> {
  const path = join(directory, id)
  let updatedAt: string | undefined
  try {
    updatedAt = (await fs.stat(path)).mtime.toISOString()
  } catch (error) {
    if (isMissingPathError(error)) {
      return undefined
    }
  }

  const [metadata, { name }] = await Promise.all([readSessionMetadata(path), readSessionNames(path)])
  return {
    id: sanitizeTerminalText(id),
    ...(name ? { name } : {}),
    active,
    ...(metadata ?? (updatedAt ? { updatedAt } : {})),
  }
}

async function readSessionNames(sessionDirectory: string): Promise<SessionNameDocument> {
  try {
    const document = JSON.parse(await fs.readFile(join(sessionDirectory, SESSION_METADATA_FILE), 'utf8')) as unknown
    if (isRecord(document) && document.version === 1) {
      return {
        version: 1,
        ...(typeof document.name === 'string' ? { name: oneLine(document.name) } : {}),
        ...(typeof document.agentName === 'string' ? { agentName: oneLine(document.agentName) } : {}),
      }
    }
  } catch {
    return { version: 1 }
  }
  return { version: 1 }
}

async function writeSessionNames(
  sessionDirectory: string,
  names: Pick<SessionNameDocument, 'name' | 'agentName'>
): Promise<void> {
  await fs.mkdir(sessionDirectory, { recursive: true })
  const document = { ...(await readSessionNames(sessionDirectory)), ...names }
  await fs.writeFile(join(sessionDirectory, SESSION_METADATA_FILE), `${JSON.stringify(document, null, 2)}\n`, {
    mode: 0o600,
  })
}

/** The latest snapshot of each agent in a session, newest first. */
async function latestSnapshots(sessionDirectory: string): Promise<{ path: string; stat: Stats }[]> {
  const scopeDirectory = join(sessionDirectory, 'scopes', 'agent')
  let agents
  try {
    agents = await fs.readdir(scopeDirectory, { withFileTypes: true })
  } catch {
    return []
  }

  return (
    await Promise.all(
      agents
        .filter((entry) => entry.isDirectory())
        .map(async (entry) => {
          const path = join(scopeDirectory, entry.name, 'snapshots', 'snapshot_latest.json')
          try {
            return { path, stat: await fs.stat(path) }
          } catch {
            return undefined
          }
        })
    )
  )
    .filter((candidate) => candidate !== undefined)
    .sort((left, right) => right.stat.mtimeMs - left.stat.mtimeMs)
}

async function readSessionMetadata(sessionDirectory: string): Promise<SessionMetadata | undefined> {
  for (const candidate of await latestSnapshots(sessionDirectory)) {
    try {
      const snapshot = JSON.parse(await fs.readFile(candidate.path, 'utf8')) as unknown
      if (!isRecord(snapshot) || !isRecord(snapshot.data) || !Array.isArray(snapshot.data.messages)) {
        continue
      }
      const messages: unknown[] = snapshot.data.messages
      const preview = messagePreview(messages)
      return {
        messageCount: messages.length,
        updatedAt: candidate.stat.mtime.toISOString(),
        ...(preview ? { preview } : {}),
      }
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Records after each turn that `workspace` uses the session, because several folders can share a session directory. The
 * path is relative, so that a project can move together with its sessions.
 */
export function recordSessionFolder(
  agent: Agent,
  options: Pick<HarnessAgentOptions, 'session' | 'sessionManager'>,
  workspace: string
): void {
  const { dir = DEFAULT_SESSION_DIR, manager = options.sessionManager } = sessionSettings(options.session)
  const id = agent.sessionManager?.sessionId
  if (!id || manager) return
  const directory = resolve(dir)
  const path = join(directory, id, SESSION_FOLDER_FILE)
  agent.addHook(AfterInvocationEvent, async () => {
    try {
      // The new file takes the place of a link instead of following it.
      await fs.rm(path, { force: true })
      await fs.writeFile(path, `${JSON.stringify({ folder: relative(directory, workspace) })}\n`, {
        mode: 0o600,
        flag: 'wx',
      })
    } catch {
      // Without the record, every folder can continue the session.
    }
  })
}

async function sessionFolder(sessionDirectory: string): Promise<unknown> {
  try {
    const record = JSON.parse(await fs.readFile(join(sessionDirectory, SESSION_FOLDER_FILE), 'utf8')) as unknown
    return isRecord(record) ? record.folder : undefined
  } catch {
    return undefined
  }
}

/**
 * The session in this directory that the workspace used last. Sessions without a message do not count. Those of earlier
 * versions do not tell their folder, so they count for each.
 */
export async function lastUsedSession(directory: string, workspace: string): Promise<string | undefined> {
  const folder = relative(resolve(directory), workspace)
  const ids = await fs.readdir(directory).catch(() => [])
  const used = await Promise.all(
    ids.map(async (id) => ({ id, at: (await latestSnapshots(join(directory, id)))[0]?.stat.mtimeMs ?? 0 }))
  )
  for (const { id } of used.sort((left, right) => right.at - left.at)) {
    const path = join(directory, id)
    if (((await sessionFolder(path)) ?? folder) !== folder) continue
    if ((await readSessionMetadata(path))?.messageCount) return id
  }
  return undefined
}

export async function savedSessionCount(sessionDirectory: string, exclude?: string): Promise<number> {
  const sessions = await listFileSessions(resolve(sessionDirectory), exclude)
  return sessions.filter(({ active, messageCount }) => !active && (messageCount ?? 0) > 0).length
}

export async function hasSavedSession(sessionDirectory: string, sessionId: string): Promise<boolean> {
  return (await readSessionMetadata(join(resolve(sessionDirectory), sessionId))) !== undefined
}

function messagePreview(messages: readonly unknown[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!isRecord(message) || message.role !== 'user' || !Array.isArray(message.content)) {
      continue
    }
    const text = message.content
      .flatMap((block) => (isRecord(block) && typeof block.text === 'string' ? [block.text] : []))
      .filter((text) => !isAttachedText(text))
      .join(' ')
    const normalized = oneLine(text)
    if (normalized) {
      const characters = graphemes(normalized)
      return characters.length <= 120 ? normalized : `${characters.slice(0, 117).join('')}...`
    }
  }
  return undefined
}

export function sessionWorkspaceLabel(workspace: string | undefined, directory: string | undefined): string {
  if (workspace) {
    return basename(workspace) || workspace
  }
  return directory ?? 'unknown workspace'
}
