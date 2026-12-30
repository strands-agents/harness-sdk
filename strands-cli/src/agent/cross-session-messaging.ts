import { randomUUID, createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { TextDecoder } from 'node:util'
import { strandsUserPath } from '../paths.js'
import { isRecord } from '../values.js'
import { AgentMessaging, type PeerEndpointInfo, type PeerMessage, type PeerMessageRouter } from './messaging.js'

type InboundMode = 'accept' | 'hold' | 'refuse'
type HeldMessage = { to: string; message: PeerMessage }
type Registry = { id: string; path: string }

const PROCESS_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MAX_FRAME_BYTES = 128 * 1024
const MAX_HELD_MESSAGES = 100
const REQUEST_TIMEOUT_MS = 2000

function text(value: unknown, label: string, max = 1024): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  ) {
    throw new Error(`Invalid ${label}.`)
  }
  return value
}

function bodyText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Peer message content must not be empty.')
  const body = value.trim()
  if (body.length > 20_000) throw new Error('Peer messages are limited to 20,000 characters.')
  return body
}

function inboundMode(value: unknown): InboundMode {
  if (value !== 'accept' && value !== 'hold' && value !== 'refuse') throw new Error('Invalid inbound mode.')
  return value
}

function qualifiedId(processId: string, endpointId: string): string {
  return `peer:${processId}:${encodeURIComponent(endpointId)}`
}

function parseQualifiedId(value: string): { processId: string; endpointId: string } | undefined {
  const match = /^peer:([^:]+):(.+)$/u.exec(value)
  if (!match || !PROCESS_ID.test(match[1]!)) return undefined
  try {
    const endpointId = text(decodeURIComponent(match[2]!), 'endpoint ID')
    if (qualifiedId(match[1]!, endpointId) === value) return { processId: match[1]!, endpointId }
  } catch {
    return undefined
  }
  return undefined
}

function checkPrivate(stats: Stats, kind: 'directory' | 'file' | 'socket'): void {
  const validType = kind === 'directory' ? stats.isDirectory() : kind === 'socket' ? stats.isSocket() : stats.isFile()
  if (!validType || stats.isSymbolicLink()) throw new Error(`Unsafe peer ${kind}.`)
  if (process.platform !== 'win32' && (stats.uid !== process.getuid!() || (stats.mode & 0o077) !== 0)) {
    throw new Error(`Peer ${kind} must be owned by the current user and private.`)
  }
  if (kind === 'file' && stats.nlink !== 1) throw new Error('Unsafe peer metadata link count.')
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs
}

function socketPath(directory: string, id: string): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\strands-peers-${createHash('sha256').update(directory).digest('hex').slice(0, 16)}-${id}`
    : join(directory, `${id}.sock`)
}

function frame(value: unknown): string {
  const encoded = `${JSON.stringify(value)}\n`
  if (Buffer.byteLength(encoded) > MAX_FRAME_BYTES) throw new Error('Peer wire frame exceeds 128 KiB.')
  return encoded
}

function receiveFrame(socket: Socket): Promise<unknown> {
  return new Promise((resolveFrame, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => fail(new Error('Peer request timed out.')), REQUEST_TIMEOUT_MS)
    timer.unref()
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', fail)
      socket.off('end', onEnd)
      socket.off('close', onEnd)
    }
    const fail = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onEnd = (): void => {
      cleanup()
      try {
        const data = Buffer.concat(chunks)
        if (data.length === 0 || data.indexOf(10) !== data.length - 1) {
          throw new Error('Expected one complete peer frame per connection.')
        }
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, -1))
        resolveFrame(JSON.parse(decoded) as unknown)
      } catch {
        reject(new Error('Malformed or incomplete peer frame.'))
      }
    }
    const onData = (chunk: Buffer): void => {
      size += chunk.length
      if (size > MAX_FRAME_BYTES) return fail(new Error('Peer wire frame exceeds 128 KiB.'))
      chunks.push(chunk)
    }
    socket.on('data', onData)
    socket.once('error', fail)
    socket.once('end', onEnd)
    socket.once('close', onEnd)
  })
}

export class CrossSessionMessaging implements PeerMessageRouter {
  private readonly _id = randomUUID()
  private readonly _server: Server
  private readonly _sockets = new Set<Socket>()
  private readonly _held: HeldMessage[] = []
  private readonly _owned = new Map<string, Stats>()
  private _registryHandle: FileHandle | undefined
  private _bindDirectory: string | undefined
  private _bindDirectoryStats: Stats | undefined
  private _mode: InboundMode
  private _closed = false
  private _closing: Promise<void> | undefined
  private _delivery: Promise<unknown> = Promise.resolve()
  private _pendingDeliveries = 0

  private constructor(
    private readonly _messaging: AgentMessaging,
    private readonly _directory: string,
    private readonly _directoryStats: Stats,
    mode: InboundMode,
    private readonly _onHeld?: (to: string, message: PeerMessage) => void
  ) {
    this._mode = mode
    this._server = createServer({ allowHalfOpen: true }, (socket) => {
      if (this._closed || this._sockets.size >= 64) {
        socket.destroy()
        return
      }
      this._track(socket)
      void this._serve(socket)
    })
  }

  static async start(options: {
    messaging: AgentMessaging
    directory?: string
    inbound?: InboundMode
    onHeld?: (to: string, message: PeerMessage) => void
  }): Promise<CrossSessionMessaging> {
    if (!options || !(options.messaging instanceof AgentMessaging)) throw new Error('Invalid agent messaging registry.')
    const mode = inboundMode(options.inbound ?? 'accept')
    const directory = resolve(text(options.directory ?? strandsUserPath('peers'), 'peer directory', 4096))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const stats = await lstat(directory)
    checkPrivate(stats, 'directory')
    const router = new CrossSessionMessaging(options.messaging, await realpath(directory), stats, mode, options.onHeld)
    try {
      await router._listen()
      return router
    } catch (error) {
      await router.close()
      throw error
    }
  }

  async list(senderId: string): Promise<readonly PeerEndpointInfo[]> {
    this._requireOpen()
    const local = this._messaging.list(text(senderId, 'sender ID'))
    const remote = await this._remoteEndpoints()
    this._requireOpen()
    return [...local, ...remote].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  }

  async send(senderId: string, to: string, body: string): Promise<string> {
    this._requireOpen()
    text(senderId, 'sender ID')
    text(to, 'target ID', 16_384)
    const cleanBody = bodyText(body)
    const sender = this._messaging.getEndpoint(senderId)
    if (!sender) throw new Error('This agent is not registered for peer messaging.')
    const senderName = text(sender.name, 'sender name')
    if (to === senderId || to === qualifiedId(this._id, senderId)) {
      throw new Error('An agent cannot send a peer message to itself.')
    }
    const local = this._messaging.getEndpoint(to)
    if (local) return this._messaging.send(senderId, to, cleanBody)
    const qualified = parseQualifiedId(to)
    if (qualified?.processId === this._id) return this._messaging.send(senderId, qualified.endpointId, cleanBody)
    if (qualified) return this._sendRemote(qualified, senderId, senderName, cleanBody)
    const endpoints = await this.list(senderId)
    const exact = endpoints.find((endpoint) => endpoint.id === to)
    const matches = exact ? [exact] : endpoints.filter((endpoint) => endpoint.name === to)
    if (matches.length > 1) throw new Error(`Ambiguous peer name ${JSON.stringify(to)}. Use an exact agent ID.`)
    const recipient = matches[0]
    if (!recipient)
      throw new Error(`Peer ${JSON.stringify(to)} is unavailable. Use the list action to discover live agents.`)
    const remote = parseQualifiedId(recipient.id)
    if (!remote) return this._messaging.send(senderId, recipient.id, cleanBody)
    return this._sendRemote(remote, senderId, senderName, cleanBody)
  }

  private async _sendRemote(
    remote: { processId: string; endpointId: string },
    senderId: string,
    senderName: string,
    body: string
  ): Promise<string> {
    try {
      const reply = await this._request(await this._registry(remote.processId), {
        version: 1,
        op: 'send',
        to: remote.endpointId,
        message: { from: { id: qualifiedId(this._id, senderId), name: senderName }, body },
      })
      return text(reply.recipient, 'recipient name')
    } catch (error) {
      throw new Error(
        `Could not send to peer ${JSON.stringify(qualifiedId(remote.processId, remote.endpointId))}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    }
  }

  async setInbound(mode: InboundMode): Promise<void> {
    this._requireOpen()
    this._mode = inboundMode(mode)
    if (mode === 'hold') return
    const held = this._held.splice(0)
    if (mode === 'refuse') return
    const deliveries = await Promise.allSettled(held.map((pending) => this._enqueue(pending)))
    const failed = deliveries.filter((delivery) => delivery.status === 'rejected' || !delivery.value).length
    if (failed > 0) throw new Error(`${failed} held peer message(s) could not be delivered.`)
  }

  close(): Promise<void> {
    this._closing ??= this._close()
    return this._closing
  }

  private _requireOpen(): void {
    if (this._closed) throw new Error('Cross-session messaging is closed.')
  }

  private _track(socket: Socket): void {
    this._sockets.add(socket)
    socket.on('error', () => undefined)
    socket.once('close', () => this._sockets.delete(socket))
  }

  private async _checkDirectory(): Promise<void> {
    const current = await lstat(this._directory)
    checkPrivate(current, 'directory')
    if (!sameFile(current, this._directoryStats)) throw new Error('Peer directory was replaced.')
  }

  private async _listen(): Promise<void> {
    const path = socketPath(this._directory, this._id)
    if (process.platform !== 'win32' && Buffer.byteLength(path) > 103) throw new Error('Peer socket path is too long.')
    await this._checkDirectory()
    if (process.platform !== 'win32') {
      this._bindDirectory = await mkdtemp(join(this._directory, '.b-'))
      this._bindDirectoryStats = await lstat(this._bindDirectory)
    }
    const bindPath = this._bindDirectory ? join(this._bindDirectory, 's') : path
    await new Promise<void>((resolveListening, reject) => {
      this._server.once('error', reject)
      this._server.listen(bindPath, () => {
        this._server.off('error', reject)
        resolveListening()
      })
    })
    this._server.on('error', () => undefined)
    this._server.unref()
    if (process.platform !== 'win32') {
      await chmod(bindPath, 0o600)
      await rename(bindPath, path)
      this._owned.set(path, await lstat(path))
    }
    const registryPath = join(this._directory, `${this._id}.json`)
    this._registryHandle = await open(registryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    this._owned.set(registryPath, await this._registryHandle.stat())
    await this._registryHandle.writeFile(JSON.stringify({ version: 1, id: this._id }))
  }

  private async _registry(id: string): Promise<Registry> {
    if (!PROCESS_ID.test(id)) throw new Error('Invalid peer process ID.')
    await this._checkDirectory()
    const path = join(this._directory, `${id}.json`)
    const before = await lstat(path)
    checkPrivate(before, 'file')
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
    try {
      const stats = await handle.stat()
      checkPrivate(stats, 'file')
      if (!sameFile(before, stats) || stats.size > 1024) throw new Error('Unsafe peer metadata.')
      const buffer = Buffer.alloc(1025)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (bytesRead > 1024) throw new Error('Peer metadata is too large.')
      const metadata: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'))
      if (!isRecord(metadata) || metadata.version !== 1 || metadata.id !== id) throw new Error('Invalid peer metadata.')
    } finally {
      await handle.close()
    }
    const endpointPath = socketPath(this._directory, id)
    if (process.platform !== 'win32') checkPrivate(await lstat(endpointPath), 'socket')
    return { id, path: endpointPath }
  }

  private async _remoteEndpoints(): Promise<PeerEndpointInfo[]> {
    await this._checkDirectory()
    const ids = (await readdir(this._directory))
      .filter((name) => name.endsWith('.json') && PROCESS_ID.test(name.slice(0, -5)))
      .map((name) => name.slice(0, -5))
      .filter((id) => id !== this._id)
    const endpoints: PeerEndpointInfo[] = []
    for (let index = 0; index < ids.length; index += 16) {
      const batches = await Promise.all(
        ids.slice(index, index + 16).map(async (id) => {
          try {
            const reply = await this._request(await this._registry(id), { version: 1, op: 'list' })
            if (!Array.isArray(reply.endpoints)) throw new Error('Invalid peer endpoint list.')
            const seen = new Set<string>()
            return reply.endpoints.map((value: unknown): PeerEndpointInfo => {
              if (!isRecord(value) || (value.status !== 'idle' && value.status !== 'working'))
                throw new Error('Invalid peer status.')
              const endpointId = text(value.id, 'endpoint ID')
              if (seen.has(endpointId)) throw new Error('Duplicate peer endpoint ID.')
              seen.add(endpointId)
              const endpoint: PeerEndpointInfo = {
                id: qualifiedId(id, endpointId),
                name: text(value.name, 'peer name'),
                status: value.status,
              }
              if (value.description !== undefined) {
                if (typeof value.description !== 'string' || value.description.length > 20_000) {
                  throw new Error('Invalid peer description.')
                }
                endpoint.description = value.description
              }
              if (value.backgroundTask !== undefined) {
                if (!isRecord(value.backgroundTask)) throw new Error('Invalid background task.')
                endpoint.backgroundTask = {
                  id: qualifiedId(id, text(value.backgroundTask.id, 'background task ID')),
                  ownerId: qualifiedId(id, text(value.backgroundTask.ownerId, 'background owner ID')),
                }
              }
              return endpoint
            })
          } catch {
            return []
          }
        })
      )
      endpoints.push(...batches.flat())
    }
    return endpoints
  }

  private async _request(registry: Registry, request: unknown): Promise<Record<string, unknown>> {
    this._requireOpen()
    const encoded = frame(request)
    await this._checkDirectory()
    if (process.platform !== 'win32') checkPrivate(await lstat(registry.path), 'socket')
    this._requireOpen()
    const socket = createConnection(registry.path)
    this._track(socket)
    const timer = setTimeout(() => socket.destroy(new Error('Peer request timed out.')), REQUEST_TIMEOUT_MS)
    timer.unref()
    socket.once('close', () => clearTimeout(timer))
    try {
      const response = receiveFrame(socket)
      socket.once('connect', () => socket.end(encoded))
      const reply = await response
      if (!isRecord(reply) || reply.version !== 1 || typeof reply.ok !== 'boolean')
        throw new Error('Invalid peer response.')
      if (!reply.ok) throw new Error(text(reply.error, 'peer error', 4096))
      return reply
    } finally {
      clearTimeout(timer)
      socket.destroy()
    }
  }

  private async _serve(socket: Socket): Promise<void> {
    const timer = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS)
    timer.unref()
    socket.once('close', () => clearTimeout(timer))
    try {
      const request = await receiveFrame(socket)
      if (!isRecord(request) || request.version !== 1) throw new Error('Invalid peer request.')
      this._requireOpen()
      await this._checkDirectory()
      if (request.op === 'list') {
        socket.end(frame({ version: 1, ok: true, endpoints: this._messaging.list() }))
      } else if (request.op === 'send') {
        const recipient = await this._receive(request)
        socket.end(frame({ version: 1, ok: true, recipient }))
      } else {
        throw new Error('Invalid peer operation.')
      }
    } catch (error) {
      if (!socket.destroyed)
        socket.end(
          frame({
            version: 1,
            ok: false,
            error:
              error instanceof Error ? error.message.slice(0, 4096) || 'Peer request failed.' : 'Peer request failed.',
          })
        )
    } finally {
      clearTimeout(timer)
      if (!socket.destroyed) socket.destroySoon()
    }
  }

  private async _receive(request: Record<string, unknown>): Promise<string> {
    const to = text(request.to, 'target ID')
    const value = request.message
    if (!isRecord(value) || !isRecord(value.from)) throw new Error('Invalid peer message.')
    const fromId = text(value.from.id, 'sender ID', 16_384)
    if (!parseQualifiedId(fromId)) throw new Error('Invalid qualified sender ID.')
    const pending = {
      to,
      message: { from: { id: fromId, name: text(value.from.name, 'sender name') }, body: bodyText(value.body) },
    }
    const recipient = this._messaging.getEndpoint(to)
    if (!recipient?.status()) throw new Error('Peer recipient is unavailable.')
    const recipientName = text(recipient.name, 'recipient name')
    if (this._mode === 'refuse') throw new Error('Peer is refusing inbound messages.')
    if (this._mode === 'hold') {
      if (this._held.length >= MAX_HELD_MESSAGES) throw new Error('Peer held message queue is full.')
      this._held.push(pending)
      this._onHeld?.(to, pending.message)
    } else if (!(await this._enqueue(pending))) {
      throw new Error('Peer recipient could not accept the message.')
    }
    return recipientName
  }

  private _enqueue(pending: HeldMessage): Promise<boolean> {
    if (this._pendingDeliveries >= MAX_HELD_MESSAGES) return Promise.reject(new Error('Peer delivery queue is full.'))
    this._pendingDeliveries++
    const delivery = this._delivery
      .then(() => {
        this._requireOpen()
        return this._messaging.deliver(pending.to, pending.message)
      })
      .finally(() => {
        this._pendingDeliveries--
      })
    this._delivery = delivery.catch(() => undefined)
    return delivery
  }

  private async _close(): Promise<void> {
    this._closed = true
    this._held.length = 0
    for (const socket of this._sockets) socket.destroy()
    if (this._server.listening) await new Promise<void>((done) => this._server.close(() => done()))
    try {
      await this._checkDirectory()
      for (const [path, owned] of this._owned) {
        try {
          const current = await lstat(path)
          if (sameFile(current, owned) && !current.isSymbolicLink()) await unlink(path)
        } catch {
          continue
        }
      }
      if (this._bindDirectory && this._bindDirectoryStats) {
        const current = await lstat(this._bindDirectory)
        if (sameFile(current, this._bindDirectoryStats) && current.isDirectory()) await rmdir(this._bindDirectory)
      }
    } catch {
      return
    } finally {
      await this._registryHandle?.close()
      this._owned.clear()
    }
  }
}
