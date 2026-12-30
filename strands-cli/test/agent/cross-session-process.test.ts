import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath, URL } from 'node:url'
import { expect, it } from 'vitest'
import type { PeerEndpointInfo, PeerMessage } from '../../src/agent/messaging.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

const waitForMessage = (child: ChildProcess, predicate: (value: unknown) => boolean): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error('Peer process did not reply.')), 10_000)
    const onMessage = (value: unknown): void => {
      if (predicate(value)) finish(undefined, value)
    }
    const onExit = (): void => finish(new Error('Peer process exited before replying.'))
    const finish = (error?: Error, value?: unknown): void => {
      clearTimeout(timeout)
      child.off('message', onMessage)
      child.off('exit', onExit)
      if (error) reject(error)
      else resolve(value)
    }
    child.on('message', onMessage)
    child.on('exit', onExit)
  })

const isEvent =
  (name: string) =>
  (value: unknown): boolean =>
    typeof value === 'object' && value !== null && 'event' in value && value.event === name

const startPeer = async (directory: string, name: string): Promise<ChildProcess> => {
  const child = fork(
    fileURLToPath(new URL('../fixtures/cross-session-process.ts', import.meta.url)),
    [directory, name],
    {
      execArgv: ['--import', import.meta.resolve('tsx')],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    }
  )
  await waitForMessage(child, isEvent('ready'))
  return child
}

const request = async (
  child: ChildProcess,
  input: { action: string; to?: string; body?: string }
): Promise<unknown> => {
  const reply = waitForMessage(
    child,
    (value) => typeof value === 'object' && value !== null && 'id' in value && value.id === 1
  )
  child.send({ ...input, id: 1 })
  const value = (await reply) as { result?: unknown; error?: string }
  if (value.error) throw new Error(value.error)
  return value.result
}

const stopPeer = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.disconnect()
  await exited
}

it('shouldDiscoverDeliverAndReplyWhenSessionsRunInIndependentProcesses', async () => {
  const directory = await temporaryDirectory('strands-peer-process-')
  const sender = await startPeer(directory, 'Sender')
  let receiver: ChildProcess | undefined
  try {
    receiver = await startPeer(directory, 'Receiver')
    const peers = (await request(sender, { action: 'list' })) as PeerEndpointInfo[]
    const target = peers.find(({ name }) => name === 'Receiver')
    expect(target?.id).toMatch(/^peer:/)
    const delivered = waitForMessage(receiver, isEvent('message'))

    await expect(request(sender, { action: 'send', to: target!.id, body: 'Review the migration.' })).resolves.toBe(
      'Receiver'
    )
    const incoming = (await delivered) as { message: PeerMessage }
    expect(incoming.message.body).toBe('Review the migration.')
    expect(incoming.message.from.name).toBe('Sender')
    const replied = waitForMessage(sender, isEvent('message'))
    await request(receiver, { action: 'send', to: incoming.message.from.id, body: 'Done.' })
    expect(((await replied) as { message: PeerMessage }).message.body).toBe('Done.')

    await stopPeer(receiver)
    await expect(request(sender, { action: 'list' })).resolves.toEqual([])
  } finally {
    await Promise.all([stopPeer(sender), ...(receiver ? [stopPeer(receiver)] : [])])
  }
}, 30_000)
