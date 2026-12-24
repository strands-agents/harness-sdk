import { describe, expect, it, vi } from 'vitest'

import { AgentMessaging, type PeerEndpointInfo, type PeerMessageRouter } from '../../src/agent/messaging.js'
import type { ChatBackend } from '../../src/agent/types.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { ConversationManager } from '../../src/ui/chat/conversations.js'

function controller(id = 'primary'): ChatController {
  const backend: ChatBackend = {
    id,
    name: id,
    protocol: 'strands',
    stream: async function* () {
      yield { type: 'textDelta', text: 'Ready' }
      return { stopReason: 'endTurn' }
    },
    cancel: vi.fn(),
    dispose: vi.fn(),
  }
  return new ChatController(backend)
}

const peers: readonly PeerEndpointInfo[] = [
  { id: 'agent-2', name: 'Local reviewer', status: 'idle', description: 'Checks code' },
  { id: 'session-b:agent-1', name: 'Remote researcher', status: 'working', description: 'Finds references' },
]

describe('peer discovery commands', () => {
  it.each(['peers', 'list-agents'])('lists reachable local and remote agents with /%s', async (command) => {
    const primary = controller()
    const list = vi.fn(async () => peers)
    const router: PeerMessageRouter = { list, send: vi.fn() }
    const manager = new ConversationManager(primary, { fork: async () => primary, peerMessageRouter: router })
    try {
      expect(manager.actionableCommandToken(`/${command}`)).toBe(`/${command}`)
      expect(manager.commandAssistance(`/${command}`)?.completions).toContainEqual(
        expect.objectContaining({ name: command, usage: `/${command}` })
      )
      await manager.submit(`/${command}`)

      expect(list).toHaveBeenCalledExactlyOnceWith('agent-1')
      expect(manager.getSnapshot().panel).toMatchObject({
        kind: 'detail',
        title: 'Reachable agents',
        rows: [
          { label: 'Local reviewer', description: 'agent-2 · idle · Checks code' },
          { label: 'Remote researcher', description: 'session-b:agent-1 · working · Finds references' },
        ],
      })
      expect(manager.getSnapshot().panel?.rows.every((row) => row.value === undefined)).toBe(true)
      expect(await manager.activatePanelRow(manager.getSnapshot().panel!.rows[1]!)).toBe(false)
      expect(manager.backend.id).toBe('primary')
      expect(manager.getSnapshot().completedTurns).toEqual([])
    } finally {
      await manager.dispose()
    }
  })

  it('uses the active conversation endpoint when listing peers', async () => {
    const primary = controller()
    const fork = controller('fork')
    const list = vi.fn(() => peers)
    const manager = new ConversationManager(primary, {
      fork: async () => fork,
      peerMessageRouter: { list, send: vi.fn() },
    })
    try {
      await manager.submit('/fork')
      await manager.submit('/peers')
      expect(list).toHaveBeenCalledExactlyOnceWith('agent-2')
    } finally {
      await manager.dispose()
    }
  })

  it.each(['peers', 'list-agents'])('falls back to local messaging with /%s', async (command) => {
    const primary = controller()
    const messaging = new AgentMessaging()
    messaging.register({ id: 'agent-1', name: 'Primary', status: () => 'idle', enqueue: () => true })
    messaging.register({
      id: 'delegate',
      name: 'Local delegate',
      status: () => 'working',
      description: 'Runs tests',
      enqueue: () => true,
    })
    messaging.register({ id: 'closed', name: 'Closed agent', status: () => undefined, enqueue: () => false })
    const manager = new ConversationManager(primary, { fork: async () => primary, agentMessaging: messaging })
    try {
      await manager.submit(`/${command}`)
      expect(manager.getSnapshot().panel?.rows).toEqual([
        { label: 'Local delegate', description: 'delegate · working · Runs tests' },
      ])
    } finally {
      await manager.dispose()
    }
  })

  it('reports when messaging is unavailable', async () => {
    const primary = controller()
    const manager = new ConversationManager(primary, { fork: async () => primary })
    try {
      await manager.submit('/peers')
      expect(manager.getSnapshot().panel).toMatchObject({
        kind: 'detail',
        rows: [],
        body: 'No reachable agents.',
      })
    } finally {
      await manager.dispose()
    }
  })

  it('reports when the router has no reachable peers', async () => {
    const primary = controller()
    const manager = new ConversationManager(primary, {
      fork: async () => primary,
      peerMessageRouter: { list: () => [], send: vi.fn() },
    })
    try {
      await manager.submit('/list-agents')
      expect(manager.getSnapshot().panel).toMatchObject({ rows: [], body: 'No reachable agents.' })
    } finally {
      await manager.dispose()
    }
  })

  it.each(['synchronous', 'asynchronous'])('shows %s discovery failures', async (failure) => {
    const primary = controller()
    const list = (): readonly PeerEndpointInfo[] | Promise<readonly PeerEndpointInfo[]> => {
      if (failure === 'asynchronous') return Promise.reject(new Error('Peer registry unavailable'))
      throw new Error('Peer registry unavailable')
    }
    const manager = new ConversationManager(primary, {
      fork: async () => primary,
      peerMessageRouter: { list, send: vi.fn() },
    })
    try {
      await manager.submit('/peers')
      expect(manager.getSnapshot().panel).toMatchObject({
        kind: 'error',
        title: 'Agent discovery failed',
        rows: [{ label: 'Reachable agents', description: 'Peer registry unavailable', tone: 'danger' }],
      })
    } finally {
      await manager.dispose()
    }
  })

  it('keeps the agents panel local and preserves local renaming with a remote router', async () => {
    const primary = controller()
    const messaging = new AgentMessaging()
    messaging.register({ id: 'agent-1', name: 'Primary', status: () => 'idle', enqueue: () => true })
    const list = vi.fn(() => peers)
    const manager = new ConversationManager(primary, {
      fork: async () => primary,
      agentMessaging: messaging,
      peerMessageRouter: { list, send: vi.fn() },
    })
    try {
      await manager.submit('/rename Local lead')
      await manager.submit('/agents')
      expect(list).not.toHaveBeenCalled()
      expect(manager.getSnapshot().panel).toMatchObject({
        kind: 'agents',
        title: 'Agents',
        rows: [{ label: 'Local lead', value: 'conversation:agent-1' }],
      })
      expect(manager.getSnapshot().panel?.rows).toHaveLength(1)
      expect(messaging.list()).toEqual([{ id: 'agent-1', name: 'Local lead', status: 'idle' }])
    } finally {
      await manager.dispose()
    }
  })

  it('does not reopen a dismissed discovery panel when the router responds', async () => {
    const primary = controller()
    let resolve!: (value: readonly PeerEndpointInfo[]) => void
    const pending = new Promise<readonly PeerEndpointInfo[]>((accept) => {
      resolve = accept
    })
    const manager = new ConversationManager(primary, {
      fork: async () => primary,
      peerMessageRouter: { list: () => pending, send: vi.fn() },
    })
    try {
      const submitted = manager.submit('/peers')
      expect(manager.getSnapshot().panel?.body).toBe('Discovering reachable agents…')
      manager.dismissPanel()
      resolve(peers)
      await submitted
      expect(manager.getSnapshot().panel).toBeUndefined()
    } finally {
      await manager.dispose()
    }
  })

  it('sanitizes peer names, ids, and descriptions for terminal display', async () => {
    const primary = controller()
    const manager = new ConversationManager(primary, {
      fork: async () => primary,
      peerMessageRouter: {
        list: () => [
          { id: '\u001b[31mpeer', name: '\u001b[31mName', description: '\u001b[31mDescription', status: 'idle' },
        ],
        send: vi.fn(),
      },
    })
    try {
      await manager.submit('/peers')
      expect(manager.getSnapshot().panel?.rows).toEqual([{ label: 'Name', description: 'peer · idle · Description' }])
    } finally {
      await manager.dispose()
    }
  })
})
