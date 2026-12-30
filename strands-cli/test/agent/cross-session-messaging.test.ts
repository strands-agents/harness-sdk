import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { chmod, lstat, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CrossSessionMessaging } from '../../src/agent/cross-session-messaging.js'
import { AgentMessaging, type PeerMessage } from '../../src/agent/messaging.js'

let directory: string
const routers: CrossSessionMessaging[] = []
const servers: Server[] = []
const connections = new Set<Socket>()
const children: ChildProcess[] = []

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'csm-'))
  await chmod(directory, 0o700)
})

afterEach(async () => {
  await Promise.all(routers.splice(0).map((router) => router.close()))
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = new Promise<void>((done) => child.once('exit', () => done()))
      child.kill()
      await exited
    })
  )
  for (const socket of connections) socket.destroy()
  connections.clear()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))))
  await rm(directory, { recursive: true, force: true })
})

function endpoint(messaging: AgentMessaging, id = 'agent', name = id) {
  let status: 'idle' | 'working' | undefined = 'idle'
  const messages: PeerMessage[] = []
  const enqueue = vi.fn((message: PeerMessage) => {
    messages.push(message)
    return true
  })
  const peer = { id, name, status: () => status, enqueue }
  messaging.register(peer)
  return {
    peer,
    enqueue,
    messages,
    status: (value: typeof status) => {
      status = value
    },
  }
}

async function start(messaging = new AgentMessaging(), inbound: 'accept' | 'hold' | 'refuse' = 'accept') {
  const router = await CrossSessionMessaging.start({ messaging, directory, inbound })
  routers.push(router)
  return router
}

async function pair(inbound: 'accept' | 'hold' | 'refuse' = 'accept') {
  const first = new AgentMessaging()
  const second = new AgentMessaging()
  const alice = endpoint(first, 'same-id', 'Alice')
  const bob = endpoint(second, 'same-id', 'Bob')
  const left = await start(first)
  const right = await start(second, inbound)
  const bobId = (await left.list(alice.peer.id))[0]!.id
  return { first, second, alice, bob, left, right, bobId }
}

function pathFor(id: string) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\strands-peers-${createHash('sha256').update(directory).digest('hex').slice(0, 16)}-${id}`
    : join(directory, `${id}.sock`)
}

async function socketPaths() {
  return (await readdir(directory)).filter((name) => name.endsWith('.json')).map((name) => pathFor(name.slice(0, -5)))
}

function exchange(path: string, payload: string | Buffer): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    connections.add(socket)
    socket.setTimeout(4000, () => socket.destroy(new Error('Test connection timed out')))
    const chunks: Buffer[] = []
    socket.once('connect', () => socket.end(payload))
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.once('error', reject)
    socket.once('close', () => {
      connections.delete(socket)
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      } catch (error) {
        reject(error)
      }
    })
  })
}

async function fakePeer(reply: (socket: Socket) => void) {
  const id = randomUUID()
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    connections.add(socket)
    socket.on('error', () => undefined)
    socket.once('close', () => connections.delete(socket))
    socket.on('data', () => reply(socket))
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(pathFor(id), done))
  if (process.platform !== 'win32') await chmod(pathFor(id), 0o600)
  const registry = join(directory, `${id}.json`)
  await writeFile(registry, JSON.stringify({ version: 1, id }), { mode: 0o600 })
  return { id, registry, path: pathFor(id) }
}

describe('CrossSessionMessaging', () => {
  it('discovers local and remote endpoints without colliding IDs and routes replies', async () => {
    const { first, alice, bob, left, right, bobId } = await pair()
    const neighbor = endpoint(first, 'neighbor', 'Local')
    expect(await left.list(alice.peer.id)).toEqual([
      { id: bobId, name: 'Bob', status: 'idle' },
      { id: 'neighbor', name: 'Local', status: 'idle' },
    ])
    expect(bobId).toMatch(/^peer:[0-9a-f-]+:same-id$/)
    expect(await left.send(alice.peer.id, bobId, ' hello ')).toBe('Bob')
    expect(bob.messages[0]).toEqual({ from: { id: expect.stringMatching(/^peer:/), name: 'Alice' }, body: 'hello' })
    expect(await right.send(bob.peer.id, bob.messages[0]!.from.id, 'reply')).toBe('Alice')
    expect(alice.messages[0]?.body).toBe('reply')
    expect(await left.send(alice.peer.id, neighbor.peer.id, 'local')).toBe('Local')
    expect(neighbor.messages[0]?.from.id).toBe(alice.peer.id)
  })

  it('communicates with a separate process and retains its stale files after an abrupt exit', async () => {
    const messaging = new AgentMessaging()
    const local = endpoint(messaging, 'parent', 'Parent')
    const router = await start(messaging)
    const routerUrl = new URL('../../src/agent/cross-session-messaging.ts', import.meta.url).href
    const messagingUrl = new URL('../../src/agent/messaging.ts', import.meta.url).href
    const script = `
      import { CrossSessionMessaging } from ${JSON.stringify(routerUrl)}
      import { AgentMessaging } from ${JSON.stringify(messagingUrl)}
      const messaging = new AgentMessaging()
      let router
      messaging.register({ id: 'child', name: 'Child', status: () => 'idle', enqueue: async (message) => {
        await router.send('child', message.from.id, 'child reply')
        return true
      } })
      router = await CrossSessionMessaging.start({ messaging, directory: ${JSON.stringify(directory)} })
      process.stdout.write('ready\\n')
      setInterval(() => {}, 1000)
    `
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      cwd: new URL('../..', import.meta.url),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.push(child)
    await new Promise<void>((done, reject) => {
      let output = ''
      let errors = ''
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString()
        if (output.includes('ready')) done()
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        errors += chunk.toString()
      })
      child.once('error', reject)
      child.once('exit', () => reject(new Error(errors || 'Child exited before ready')))
    })
    const remote = (await router.list('parent'))[0]!
    expect(remote.name).toBe('Child')
    await router.send('parent', remote.id, 'parent request')
    expect(local.messages[0]?.body).toBe('child reply')
    const exited = new Promise<void>((done) => child.once('exit', () => done()))
    child.kill()
    await exited
    const stale = await readdir(directory)
    expect(await router.list('parent')).toEqual([])
    expect(await readdir(directory)).toEqual(stale)
    await expect(router.send('parent', remote.id, 'gone')).rejects.toThrow('Could not send')
  })

  it('encodes arbitrary endpoint IDs without treating them as file paths', async () => {
    const local = new AgentMessaging()
    const remote = new AgentMessaging()
    endpoint(local, 'sender: /你好')
    const recipient = endpoint(remote, '../recipient: /你好', 'Remote')
    const left = await start(local)
    await start(remote)
    const id = (await left.list('sender: /你好'))[0]!.id
    expect(id).toContain('%2F')
    await left.send('sender: /你好', id, 'message')
    expect(recipient.messages[0]?.from.id).toContain('%E4%BD%A0%E5%A5%BD')
  })

  it('queries live status, names, descriptions and unregisters on every discovery', async () => {
    const { second, alice, bob, left, bobId } = await pair()
    Object.assign(bob.peer, { description: 'A helpful peer', backgroundTask: { id: 'job', ownerId: 'same-id' } })
    bob.status('working')
    bob.peer.name = 'Renamed'
    expect(await left.list(alice.peer.id)).toEqual([
      {
        id: bobId,
        name: 'Renamed',
        status: 'working',
        description: 'A helpful peer',
        backgroundTask: { id: bobId.replace(/same-id$/, 'job'), ownerId: bobId },
      },
    ])
    expect(await left.send(alice.peer.id, 'Renamed', 'named')).toBe('Renamed')
    bob.status(undefined)
    expect(await left.list(alice.peer.id)).toEqual([])
    bob.status('idle')
    second.unregister(bob.peer.id)
    expect(await left.list(alice.peer.id)).toEqual([])
  })

  it('rejects ambiguous local and remote names but prioritizes exact IDs', async () => {
    const { first, alice, bob, left, bobId } = await pair()
    const local = endpoint(first, 'local', 'Bob')
    const third = new AgentMessaging()
    endpoint(third, 'third', 'Bob')
    await start(third)
    await expect(left.send(alice.peer.id, 'Bob', 'ambiguous')).rejects.toThrow('Ambiguous')
    await left.send(alice.peer.id, 'local', 'exact')
    await left.send(alice.peer.id, bobId, 'remote exact')
    expect(local.messages).toHaveLength(1)
    expect(bob.messages).toHaveLength(1)
    first.unregister('local')
    await expect(left.send(alice.peer.id, 'Bob', 'still ambiguous')).rejects.toThrow('Ambiguous')
  })

  it('holds FIFO, awaits delivery, and keeps in-process traffic independent', async () => {
    const { second, alice, bob, left, right, bobId } = await pair('hold')
    const local = endpoint(second, 'local')
    await left.send(alice.peer.id, bobId, 'one')
    await left.send(alice.peer.id, bobId, 'two')
    expect(bob.messages).toEqual([])
    await right.send(bob.peer.id, local.peer.id, 'local bypasses hold')
    expect(local.messages).toHaveLength(1)
    await right.setInbound('accept')
    expect(bob.messages.map((message) => message.body)).toEqual(['one', 'two'])
    await left.send(alice.peer.id, bobId, 'three')
    expect(bob.messages.map((message) => message.body)).toEqual(['one', 'two', 'three'])
  })

  it('drops held messages on refusal and bounds the held queue', async () => {
    const { alice, bob, left, right, bobId } = await pair('hold')
    for (let i = 0; i < 100; i++) await left.send(alice.peer.id, bobId, String(i))
    await expect(left.send(alice.peer.id, bobId, 'overflow')).rejects.toThrow('queue is full')
    await right.setInbound('refuse')
    await expect(left.send(alice.peer.id, bobId, 'refused')).rejects.toThrow('refusing inbound')
    await right.setInbound('accept')
    expect(bob.messages).toEqual([])
  })

  it('continues FIFO draining when an endpoint disconnects or rejects a held message', async () => {
    const { second, alice, bob, left, right, bobId } = await pair('hold')
    const other = endpoint(second, 'other')
    await left.send(alice.peer.id, bobId, 'dropped')
    await left.send(alice.peer.id, 'other', 'delivered')
    second.unregister(bob.peer.id)
    await expect(right.setInbound('accept')).rejects.toThrow('1 held peer message(s) could not be delivered.')
    expect(other.messages[0]?.body).toBe('delivered')
    other.enqueue.mockReturnValueOnce(false)
    await expect(left.send(alice.peer.id, 'other', 'not accepted')).rejects.toThrow('could not accept')
  })

  it('enforces content and sender validation while retaining the 20,000 character limit', async () => {
    const { alice, bob, left, bobId } = await pair()
    await expect(left.send('unknown', bobId, 'hello')).rejects.toThrow('not registered')
    await expect(left.list('unknown')).rejects.toThrow('not registered')
    await expect(left.send(alice.peer.id, alice.peer.id, 'self')).rejects.toThrow('itself')
    await expect(left.send(alice.peer.id, bobId, ' ')).rejects.toThrow('empty')
    await expect(left.send(alice.peer.id, bobId, 'x'.repeat(20_001))).rejects.toThrow('20,000')
    await left.send(alice.peer.id, bobId, '文'.repeat(20_000))
    expect(bob.messages[0]?.body.length).toBe(20_000)
    await left.send(alice.peer.id, bobId, '\u0000'.repeat(20_000))
    await expect(left.send(alice.peer.id, '../target', 'bad')).rejects.toThrow('unavailable')
    await expect(left.send(alice.peer.id, '\u0000', 'bad')).rejects.toThrow('Invalid target')
    await expect(left.setInbound('bad' as 'accept')).rejects.toThrow('Invalid inbound')
  })

  it('creates a private directory when it does not already exist', async () => {
    const explicit = join(directory, 'new')
    const router = await CrossSessionMessaging.start({ messaging: new AgentMessaging(), directory: explicit })
    routers.push(router)
    expect((await readdir(explicit)).some((name) => name.endsWith('.json'))).toBe(true)
    if (process.platform !== 'win32') expect((await lstat(explicit)).mode & 0o077).toBe(0)
    await router.close()
    expect(await readdir(explicit)).toEqual([])
  })

  it('cleans only its files, disconnects clients, and rejects work after idempotent close', async () => {
    const { alice, left, right, bobId } = await pair()
    const before = await readdir(directory)
    const note = join(directory, 'unrelated.txt')
    await writeFile(note, 'keep')
    await right.close()
    await right.close()
    expect((await readdir(directory)).length).toBe(before.length / 2 + 1)
    expect(await readFile(note, 'utf8')).toBe('keep')
    expect(await left.list(alice.peer.id)).toEqual([])
    await expect(left.send(alice.peer.id, bobId, 'disconnected')).rejects.toThrow('Could not send')
    await expect(right.list('same-id')).rejects.toThrow('closed')
    await expect(right.setInbound('accept')).rejects.toThrow('closed')
  })

  it.skipIf(process.platform === 'win32')('leaves a replaced socket path untouched on close', async () => {
    const router = await start()
    const path = (await socketPaths())[0]!
    await unlink(path)
    await writeFile(path, 'replacement', { mode: 0o600 })
    await router.close()
    expect(await readFile(path, 'utf8')).toBe('replacement')
  })

  it('leaves a replaced registry file untouched on close', async () => {
    const router = await start()
    const registry = join(
      directory,
      (await readdir(directory)).find((name) => name.endsWith('.json'))!
    )
    await unlink(registry)
    await writeFile(registry, 'replacement', { mode: 0o600 })
    await router.close()
    expect(await readFile(registry, 'utf8')).toBe('replacement')
  })

  it('ignores stale, malformed, arbitrary and unresponsive metadata without deleting it', async () => {
    const messaging = new AgentMessaging()
    endpoint(messaging, 'sender')
    const router = await start(messaging)
    const stale = join(directory, `${randomUUID()}.json`)
    await writeFile(stale, '{}', { mode: 0o600 })
    await writeFile(join(directory, 'arbitrary.json'), '{}', { mode: 0o600 })
    const peer = await fakePeer(() => undefined)
    const before = await readdir(directory)
    expect(await router.list('sender')).toEqual([])
    expect(await readdir(directory)).toEqual(before)
    expect(await readFile(peer.registry, 'utf8')).toContain(peer.id)
  })

  it('ignores invalid discovery responses and reports malformed send acknowledgments', async () => {
    const messaging = new AgentMessaging()
    endpoint(messaging, 'sender')
    const router = await start(messaging)
    let payload = { version: 1, ok: true, endpoints: [{ id: 'target', name: 'Target', status: 'idle' }] }
    const fake = await fakePeer((socket) => socket.end(JSON.stringify(payload) + '\n'))
    const id = (await router.list('sender'))[0]!.id
    payload = { ...payload, endpoints: [{ id: 'target', name: 'Target', status: 'bogus' }] }
    expect(await router.list('sender')).toEqual([])
    payload = { ...payload, endpoints: [{ id: 'target', name: 'Target', status: 'idle' }] }
    await expect(router.send('sender', id, 'hello')).rejects.toThrow('Invalid recipient name')
    await chmod(fake.registry, 0o600)
  })

  it('rejects malformed, oversized, truncated, unsupported and multi-request frames', async () => {
    const messaging = new AgentMessaging()
    const target = endpoint(messaging, 'target')
    await start(messaging)
    const path = (await socketPaths())[0]!
    for (const payload of [
      'not json\n',
      '{}\n',
      '{"version":1,"op":"bad"}\n',
      '{}\n{}\n',
      'x'.repeat(128 * 1024 + 1),
      '{',
    ]) {
      expect((await exchange(path, payload)).ok).toBe(false)
    }
    expect((await exchange(path, Buffer.from([0xff, 10]))).ok).toBe(false)
    expect(
      (
        await exchange(
          path,
          JSON.stringify({
            version: 1,
            op: 'send',
            to: 'target',
            message: { from: { id: 'local', name: 'Bad' }, body: 'body' },
          }) + '\n'
        )
      ).ok
    ).toBe(false)
    expect(target.messages).toEqual([])
    expect((await exchange(path, '{"version":1,"op":"list"}\n')).ok).toBe(true)
  })

  it('requires one request and rejects a second frame sent in a later chunk', async () => {
    const messaging = new AgentMessaging()
    const target = endpoint(messaging, 'target')
    await start(messaging)
    const path = (await socketPaths())[0]!
    const socket = createConnection(path)
    connections.add(socket)
    const output: Buffer[] = []
    socket.on('data', (chunk: Buffer) => output.push(chunk))
    socket.on('error', () => undefined)
    await new Promise<void>((done) => socket.once('connect', done))
    socket.write(
      JSON.stringify({
        version: 1,
        op: 'send',
        to: 'target',
        message: {
          from: { id: `peer:${randomUUID()}:sender`, name: 'Sender' },
          body: 'must not arrive',
        },
      }) + '\n'
    )
    await new Promise((done) => setTimeout(done, 15))
    const closed = new Promise<void>((done) => socket.once('close', () => done()))
    socket.end('{"version":1,"op":"list"}\n')
    await closed
    expect(JSON.parse(Buffer.concat(output).toString('utf8')).ok).toBe(false)
    expect(target.messages).toEqual([])
  })

  it('times out an idle socket without leaving a pending connection', async () => {
    await start()
    const socket = createConnection((await socketPaths())[0]!)
    connections.add(socket)
    socket.on('error', () => undefined)
    await new Promise<void>((done) => socket.once('close', () => done()))
    expect(socket.destroyed).toBe(true)
  })

  it('closes a pending connection immediately', async () => {
    const router = await start()
    const path = (await socketPaths())[0]!
    const socket = createConnection(path)
    connections.add(socket)
    const closed = new Promise<void>((done) => socket.once('close', () => done()))
    socket.on('error', () => undefined)
    await new Promise<void>((done) => socket.once('connect', done))
    await router.close()
    await closed
    expect(socket.destroyed).toBe(true)
  })

  it.skipIf(process.platform === 'win32')(
    'requires private directory, metadata and sockets and rejects symlinks',
    async () => {
      const parent = directory
      const link = `${parent}-link`
      await symlink(parent, link)
      try {
        await expect(CrossSessionMessaging.start({ messaging: new AgentMessaging(), directory: link })).rejects.toThrow(
          'Unsafe peer directory'
        )
      } finally {
        await unlink(link)
      }
      await chmod(directory, 0o755)
      await expect(start()).rejects.toThrow('private')
      await chmod(directory, 0o700)
      const messaging = new AgentMessaging()
      endpoint(messaging, 'sender')
      const router = await start(messaging)
      const fake = await fakePeer((socket) =>
        socket.end('{"version":1,"ok":true,"endpoints":[{"id":"target","name":"Target","status":"idle"}]}\n')
      )
      await chmod(fake.registry, 0o644)
      expect(await router.list('sender')).toEqual([])
      await chmod(fake.registry, 0o600)
      await chmod(fake.path, 0o666)
      expect(await router.list('sender')).toEqual([])
      await chmod(fake.path, 0o600)
      const saved = await readFile(fake.registry)
      await unlink(fake.registry)
      const target = join(directory, 'kept')
      await writeFile(target, saved, { mode: 0o600 })
      await symlink(target, fake.registry)
      expect(await router.list('sender')).toEqual([])
      expect(await readFile(target)).toEqual(saved)
      expect((await lstat(fake.registry)).isSymbolicLink()).toBe(true)
      await unlink(fake.registry)
      await writeFile(fake.registry, saved, { mode: 0o600 })
      const realSocket = `${fake.path}.actual`
      await rename(fake.path, realSocket)
      await symlink(realSocket, fake.path)
      expect(await router.list('sender')).toEqual([])
      expect((await lstat(fake.path)).isSymbolicLink()).toBe(true)
      await chmod(directory, 0o755)
      await expect(router.list('sender')).rejects.toThrow('private')
      await chmod(directory, 0o700)
    }
  )
})
