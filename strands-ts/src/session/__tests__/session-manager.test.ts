import { describe, expect, it, beforeEach, vi } from 'vitest'
import { SessionManager } from '../session-manager.js'
import type { SnapshotAppDataContext } from '../session-manager.js'
import { MockSnapshotStorage, createTestSnapshot } from '../../__fixtures__/mock-storage-provider.js'
import {
  InitializedEvent,
  MessageAddedEvent,
  AfterInvocationEvent,
  AfterModelCallEvent,
  HookableEvent,
  type HookableEventConstructor,
  type HookCallback,
  type HookCleanup,
} from '../../hooks/index.js'
import { Agent } from '../../agent/agent.js'
import { SlidingWindowConversationManager } from '../../conversation-manager/sliding-window-conversation-manager.js'
import { Message, TextBlock } from '../../types/messages.js'
import type { MessageData } from '../../types/messages.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { TestModelProvider } from '../../__fixtures__/model-test-helpers.js'
import { ContextInjector } from '../../vended-plugins/context-injector/plugin.js'
import {
  createMockAgent as createMockAgentWithHooks,
  invokeTrackedHook,
  type TrackedHook,
} from '../../__fixtures__/agent-helpers.js'
import { loadStateFromJSONSymbol, stateToJSONSymbol } from '../../types/serializable.js'
import { StateStore } from '../../state-store.js'
import { logger } from '../../logging/logger.js'
import { InMemoryStorage } from '../../storage/in-memory-storage.js'
import type { Storage } from '../../storage/storage.js'
import { ContextManager } from '../../context-manager/context-manager.js'
import { Archive } from '../../context-manager/archive.js'
import { ARCHIVE_PREFIX } from '../../context-manager/archive.js'
import {
  AfterMultiAgentInvocationEvent,
  AfterNodeCallEvent,
  BeforeMultiAgentInvocationEvent,
  Graph,
  Swarm,
  type MultiAgent,
  MultiAgentState,
  NodeResult,
  Status,
} from '../../multiagent/index.js'
import { takeSnapshot, loadSnapshot } from '../../agent/snapshot.js'
import type { Snapshot } from '../../types/snapshot.js'
import type { JSONValue } from '../../types/json.js'
import type { TakeSnapshotOptions } from '../../agent/snapshot.js'

// Test fixtures
function createMockAgent(id = 'agent'): Agent {
  const agent = {
    id,
    messages: [],
    appState: {
      _m: new Map(),
      get(k: string) {
        return this._m.get(k)
      },
      set(k: string, v: unknown) {
        this._m.set(k, v)
      },
      [stateToJSONSymbol]() {
        return Object.fromEntries(this._m)
      },
      [loadStateFromJSONSymbol](json: Record<string, unknown>) {
        Object.entries(json).forEach(([k, v]) => this._m.set(k, v))
      },
    } as any,
    modelState: new StateStore(),
    systemPrompt: 'Test prompt',
    takeSnapshot(options: TakeSnapshotOptions): Snapshot {
      return takeSnapshot(agent as any, options)
    },
    loadSnapshot(snapshot: Snapshot): void {
      loadSnapshot(agent as any, snapshot)
    },
  } as unknown as Agent
  return agent
}

/** Stands in for a ContextManager, exposing only the per-agent archive surface SessionManager reads. */
function createMockContextManager(archive: Archive): ContextManager {
  return { _archiveFor: () => archive } as unknown as ContextManager
}

/** Storage without the ephemeral marker, so an archive built on it reports itself durable. */
class DurableStorage implements Storage {
  private readonly _inner = new InMemoryStorage()

  write(key: string, data: Uint8Array): Promise<void> {
    return this._inner.write(key, data)
  }

  read(key: string): Promise<Uint8Array | null> {
    return this._inner.read(key)
  }

  delete(key: string): Promise<void> {
    return this._inner.delete(key)
  }

  list(query: string): Promise<string[]> {
    return this._inner.list(query)
  }
}

const MOCK_MESSAGE = new Message({ role: 'user', content: [new TextBlock('test')] })

function createMockEvent(agent: Agent) {
  return { agent, invocationState: {} }
}

function createMockMessageEvent(agent: Agent) {
  return { agent, message: MOCK_MESSAGE, invocationState: {} }
}

async function initPluginAndInvokeHook<T extends HookableEvent>(
  sessionManager: SessionManager,
  event: T
): Promise<void> {
  const pluginAgent = createMockAgentWithHooks()
  sessionManager.initAgent(pluginAgent)
  await invokeTrackedHook(pluginAgent, event)
}

describe('SessionManager', () => {
  let storage: MockSnapshotStorage
  let sessionManager: SessionManager
  let mockAgent: Agent

  beforeEach(() => {
    storage = new MockSnapshotStorage()
    mockAgent = createMockAgent()
  })

  describe('snapshotAppData', () => {
    const location = { sessionId: 'app-data', scope: 'agent' as const, scopeId: 'agent' }

    it.each(['message', 'invocation', 'trigger'] as const)('captures metadata for %s saves', async (saveLatestOn) => {
      const provider = vi.fn(() => ({ experiment: { seed: 42 }, round: 3 }))
      sessionManager = new SessionManager({
        sessionId: location.sessionId,
        storage: { snapshot: storage },
        saveLatestOn,
        snapshotTrigger: () => saveLatestOn === 'trigger',
        snapshotAppData: provider,
      })
      const event =
        saveLatestOn === 'message'
          ? new MessageAddedEvent(createMockMessageEvent(mockAgent))
          : new AfterInvocationEvent(createMockEvent(mockAgent))
      await initPluginAndInvokeHook(sessionManager, event)
      expect(provider.mock.calls).toEqual([[{ scope: 'agent', target: mockAgent, sessionId: location.sessionId }]])
      const latest = await storage.loadSnapshot({ location })
      expect(latest).toEqual({
        ...mockAgent.takeSnapshot({ preset: 'session' }),
        createdAt: expect.any(String),
        appData: { experiment: { seed: 42 }, round: 3 },
      })
      if (saveLatestOn === 'trigger') {
        const ids = await storage.listSnapshotIds({ location })
        expect(ids).toHaveLength(1)
        expect(await storage.loadSnapshot({ location, snapshotId: ids[0]! })).toEqual(latest)
      }
    })

    it('captures default auto-save and trigger separately, sharing one capture within the pair', async () => {
      const provider = vi.fn(() => ({ round: 2 }))
      const save = vi.spyOn(storage, 'saveSnapshot')
      sessionManager = new SessionManager({
        storage: { snapshot: storage },
        snapshotTrigger: () => true,
        snapshotAppData: provider,
      })
      await initPluginAndInvokeHook(sessionManager, new AfterInvocationEvent(createMockEvent(mockAgent)))
      expect(provider).toHaveBeenCalledTimes(2)
      expect(save).toHaveBeenCalledTimes(3)
      expect(save.mock.calls[1]![0].snapshot).toBe(save.mock.calls[2]![0].snapshot)
    })

    it('replaces appData for manual saves and leaves application variables alone on restore', async () => {
      let metadata: Record<string, JSONValue> = { round: 1 }
      const provider = vi.fn(() => metadata)
      sessionManager = new SessionManager({
        sessionId: location.sessionId,
        storage: { snapshot: storage },
        snapshotAppData: provider,
      })
      mockAgent.messages.push(MOCK_MESSAGE)
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })
      const ids = await storage.listSnapshotIds({ location })
      expect((await storage.loadSnapshot({ location, snapshotId: ids[0]! }))?.appData).toEqual({ round: 1 })
      metadata = {}
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })
      expect((await storage.loadSnapshot({ location }))?.appData).toEqual({})
      mockAgent.messages.length = 0
      expect(await sessionManager.restoreSnapshot({ target: mockAgent, snapshotId: ids[0]! })).toBe(true)
      expect(mockAgent.messages).toEqual([MOCK_MESSAGE])
      expect(metadata).toEqual({})
      expect(provider).toHaveBeenCalledTimes(2)
    })

    it('detaches metadata before asynchronous archive capture and preserves archive data', async () => {
      const metadata = { nested: { round: 1 } }
      const archive = new Archive(new InMemoryStorage(), location.sessionId, 'agent')
      const archiveData = { saved: 'value' }
      vi.spyOn(archive, 'takeSnapshot').mockImplementation(async () => {
        metadata.nested.round = 99
        return archiveData
      })
      Object.assign(mockAgent, { contextManager: createMockContextManager(archive) })
      sessionManager = new SessionManager({
        sessionId: location.sessionId,
        storage: { snapshot: storage },
        snapshotAppData: () => metadata,
      })
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })
      const snapshot = await storage.loadSnapshot({ location })
      expect({ appData: snapshot?.appData, archive: snapshot?.data.archive }).toEqual({
        appData: { nested: { round: 1 } },
        archive: { location: 'inline', entries: archiveData },
      })
    })

    it.each([
      null,
      undefined,
      [],
      'text',
      1,
      Promise.resolve({}),
      { nested: undefined },
      { nested: () => true },
      { nested: Symbol('invalid') },
      { toJSON: () => null },
      { toJSON: () => [] },
      { toJSON: () => 'invalid' },
    ])('rejects invalid metadata without writing a snapshot (%#)', async (invalid) => {
      const save = vi.spyOn(storage, 'saveSnapshot')
      sessionManager = new SessionManager({
        storage: { snapshot: storage },
        snapshotAppData: () => invalid as unknown as Record<string, JSONValue>,
      })
      await expect(sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })).rejects.toThrow()
      expect(save).not.toHaveBeenCalled()
    })

    it('rejects async metadata without leaking an unhandled rejection', async () => {
      const save = vi.spyOn(storage, 'saveSnapshot')
      sessionManager = new SessionManager({
        storage: { snapshot: storage },
        // @ts-expect-error JavaScript callers can supply an async reader.
        snapshotAppData: async () => {
          throw new Error('metadata unavailable')
        },
      })
      await expect(sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })).rejects.toThrow(TypeError)
      expect(save).not.toHaveBeenCalled()
    })

    it('rejects circular metadata and propagates provider errors before storage', async () => {
      const circular: Record<string, JSONValue> = {}
      circular.self = circular
      const failure = new Error('metadata failed')
      const provider = vi
        .fn(() => circular)
        .mockImplementationOnce(() => {
          throw failure
        })
      const save = vi.spyOn(storage, 'saveSnapshot')
      sessionManager = new SessionManager({ storage: { snapshot: storage }, snapshotAppData: provider })
      await expect(sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })).rejects.toBe(failure)
      await expect(sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })).rejects.toThrow()
      expect(save).not.toHaveBeenCalled()
    })

    it('accepts serialized records and empty objects when no provider is configured', async () => {
      sessionManager = new SessionManager({ sessionId: location.sessionId, storage: { snapshot: storage } })
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })
      expect((await storage.loadSnapshot({ location }))?.appData).toEqual({})
      sessionManager = new SessionManager({
        sessionId: location.sessionId,
        storage: { snapshot: storage },
        snapshotAppData: () => ({ toJSON: () => ({ round: 1 }) }) as unknown as Record<string, JSONValue>,
      })
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })
      expect((await storage.loadSnapshot({ location }))?.appData).toEqual({ round: 1 })
    })

    it('preserves custom target metadata when no provider is configured', async () => {
      const customSnapshot = { ...mockAgent.takeSnapshot({ preset: 'session' }), appData: { custom: true } }
      const expected = { ...customSnapshot, appData: { custom: true } }
      vi.spyOn(mockAgent, 'takeSnapshot').mockReturnValue(customSnapshot)
      sessionManager = new SessionManager({ sessionId: location.sessionId, storage: { snapshot: storage } })
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })
      expect(await storage.loadSnapshot({ location })).toEqual(expected)
    })

    it.each(['message', 'invocation'] as const)(
      'persists redactions despite metadata failure under %s',
      async (saveLatestOn) => {
        const failure = new Error('metadata failed')
        const provider = vi.fn(() => {
          throw failure
        })
        const archive = new Archive(new InMemoryStorage(), location.sessionId, 'agent')
        vi.spyOn(archive, 'takeSnapshot').mockResolvedValue({ saved: 'value' })
        Object.assign(mockAgent, { contextManager: createMockContextManager(archive) })
        mockAgent.messages.push(new Message({ role: 'user', content: [new TextBlock('[redacted]')] }))
        sessionManager = new SessionManager({
          sessionId: location.sessionId,
          storage: { snapshot: storage },
          saveLatestOn,
          snapshotAppData: provider,
        })
        const event = new AfterModelCallEvent({
          agent: mockAgent,
          model: new MockMessageModel(),
          invocationState: {},
          attemptCount: 1,
          stopData: { message: MOCK_MESSAGE, stopReason: 'endTurn', redaction: { userMessage: '[redacted]' } },
        })
        await expect(initPluginAndInvokeHook(sessionManager, event)).rejects.toBe(failure)
        expect(await storage.loadSnapshot({ location })).toEqual({
          ...mockAgent.takeSnapshot({ preset: 'session' }),
          createdAt: expect.any(String),
          data: {
            ...mockAgent.takeSnapshot({ preset: 'session' }).data,
            archive: { location: 'inline', entries: { saved: 'value' } },
          },
          appData: {},
        })
        expect(provider).toHaveBeenCalledTimes(1)
        const storageError = new Error('storage failed')
        vi.spyOn(storage, 'saveSnapshot').mockRejectedValue(storageError)
        await expect(initPluginAndInvokeHook(sessionManager, event)).rejects.toBe(storageError)
        expect(provider).toHaveBeenCalledTimes(2)
      }
    )

    function redactingModel(): TestModelProvider {
      return new TestModelProvider(async function* () {
        yield { type: 'modelMessageStartEvent', role: 'assistant' }
        yield { type: 'modelMessageStopEvent', stopReason: 'guardrailIntervened' }
        yield { type: 'modelRedactionEvent', inputRedaction: { replaceContent: '[redacted]' } }
      })
    }

    it.each([
      ['metadata', false],
      ['storage', false],
      ['both', false],
      ['metadata', true],
      ['storage', true],
      ['both', true],
    ] as const)(
      'preserves the redaction failure (%s) on a later metadata error (trigger=%s)',
      async (failure, trigger) => {
        const metadataError = new Error('redaction metadata')
        const storageError = new Error('redaction storage')
        const finalError = new Error('final metadata')
        const provider = vi.fn((): Record<string, JSONValue> => ({ round: 6 }))
        provider.mockImplementationOnce(() => {
          if (failure !== 'storage') throw metadataError
          return { round: 5 }
        })
        if (trigger) provider.mockReturnValueOnce({ round: 5 })
        provider.mockImplementationOnce(() => {
          throw finalError
        })
        const save = vi.spyOn(storage, 'saveSnapshot')
        if (failure !== 'metadata') save.mockRejectedValueOnce(storageError)
        const model = redactingModel()
        sessionManager = new SessionManager({
          storage: { snapshot: storage },
          snapshotAppData: provider,
          snapshotTrigger: () => trigger,
        })
        const agent = new Agent({ model, sessionManager, printer: false, retryStrategy: null })

        await expect(agent.invoke('first')).rejects.toBe(failure === 'metadata' ? metadataError : storageError)
        expect(provider).toHaveBeenCalledTimes(trigger ? 3 : 2)
        const firstWrites = trigger || failure !== 'metadata' ? 2 : 1
        expect(save).toHaveBeenCalledTimes(firstWrites)

        await agent.invoke('next')
        expect(save).toHaveBeenCalledTimes(firstWrites + (trigger ? 4 : 2))
        expect(save.mock.calls.at(-1)?.[0].snapshot.appData).toEqual({ round: 6 })
      }
    )

    it.each([false, true])(
      'uses the final message save when redaction storage and metadata fail (persistent=%s)',
      async (persistent) => {
        const first = new Error('flush failed')
        const second = new Error('final save failed')
        const write = storage.saveSnapshot.bind(storage)
        const save = vi.spyOn(storage, 'saveSnapshot').mockImplementationOnce(write).mockRejectedValueOnce(first)
        if (persistent) save.mockRejectedValueOnce(second)
        const provider = vi
          .fn((): Record<string, JSONValue> => {
            throw new Error('metadata unavailable')
          })
          .mockReturnValueOnce({ round: 5 })
        sessionManager = new SessionManager({
          storage: { snapshot: storage },
          sessionId: location.sessionId,
          saveLatestOn: 'message',
          snapshotAppData: provider,
        })
        const agent = new Agent({
          id: location.scopeId,
          model: redactingModel(),
          sessionManager,
          printer: false,
          retryStrategy: null,
        })

        await expect(agent.invoke('original input')).rejects.toBe(persistent ? second : first)
        expect(provider).toHaveBeenCalledTimes(3)
        expect(save).toHaveBeenCalledTimes(3)
        const latest = await storage.loadSnapshot({ location })
        if (persistent) {
          expect(JSON.stringify(latest?.data.messages)).toContain('original input')
        } else {
          expect(JSON.stringify(latest)).not.toContain('original input')
          expect(JSON.stringify(latest?.data.messages)).toContain('[redacted]')
          expect(latest?.appData).toEqual({})
        }
      }
    )

    it('uses metadata on successful redaction flushes', async () => {
      sessionManager = new SessionManager({
        sessionId: location.sessionId,
        storage: { snapshot: storage },
        snapshotAppData: () => ({ round: 1 }),
      })
      await initPluginAndInvokeHook(
        sessionManager,
        new AfterModelCallEvent({
          agent: mockAgent,
          model: new MockMessageModel(),
          invocationState: {},
          attemptCount: 1,
          stopData: { message: MOCK_MESSAGE, stopReason: 'endTurn', redaction: { userMessage: '[redacted]' } },
        })
      )
      expect((await storage.loadSnapshot({ location }))?.appData).toEqual({ round: 1 })
    })

    it.each(['graph', 'swarm'] as const)('captures %s metadata on manual and lifecycle saves', async (kind) => {
      const provider = vi.fn((context: SnapshotAppDataContext) => ({ scope: context.scope, run: 7 }))
      sessionManager = new SessionManager({
        sessionId: location.sessionId,
        storage: { snapshot: storage },
        snapshotAppData: provider,
      })
      const node = new Agent({
        id: 'node',
        model: new MockMessageModel().addTurn(
          kind === 'graph'
            ? new TextBlock('done')
            : {
                type: 'toolUseBlock',
                name: 'strands_structured_output',
                toolUseId: 't1',
                input: { message: 'done' },
              }
        ),
        printer: false,
      })
      const config = { id: kind, nodes: [node], plugins: [sessionManager] }
      const orchestrator = kind === 'graph' ? new Graph({ ...config, edges: [] }) : new Swarm(config)
      const state = new MultiAgentState({ nodeIds: ['node'] })
      state.steps = 3
      await sessionManager.saveSnapshot({ target: orchestrator, state, isLatest: false })
      const multiLocation = { sessionId: location.sessionId, scope: 'multiAgent' as const, scopeId: kind }
      const ids = await storage.listSnapshotIds({ location: multiLocation })
      const immutable = await storage.loadSnapshot({ location: multiLocation, snapshotId: ids[0]! })
      expect(immutable?.data.state).toEqual(expect.objectContaining({ steps: 3 }))
      expect(immutable?.appData).toEqual({ scope: 'multiAgent', run: 7 })
      const result = await orchestrator.invoke('test')
      expect(result.status).toBe(Status.COMPLETED)
      expect(provider.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [
          {
            scope: 'multiAgent',
            target: orchestrator,
            sessionId: location.sessionId,
          },
        ])
      )
      expect((await storage.loadSnapshot({ location: multiLocation }))?.appData).toEqual({
        scope: 'multiAgent',
        run: 7,
      })
    })
  })

  describe('constructor', () => {
    it('defaults saveLatestOn to invocation', async () => {
      sessionManager = new SessionManager({ sessionId: 'test-default', storage: { snapshot: storage } })

      await initPluginAndInvokeHook(sessionManager, new AfterInvocationEvent(createMockEvent(mockAgent)))

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-default', scope: 'agent', scopeId: 'agent' },
      })
      expect(snapshot).not.toBeNull()
    })
  })

  describe('saveSnapshot', () => {
    beforeEach(() => {
      mockAgent = createMockAgent('test-agent')
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
      })
    })

    it('saves snapshot_latest when isLatest is true', async () => {
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(snapshot).not.toBeNull()
      expect(snapshot?.scope).toBe('agent')
    })

    it('saves immutable snapshot when isLatest is false', async () => {
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })

      const ids = await storage.listSnapshotIds({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(ids.length).toBeGreaterThan(0)
    })

    it('allocates unique snapshot IDs', async () => {
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })

      const ids = await storage.listSnapshotIds({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(ids.length).toBe(3)
    })
  })

  describe('listSnapshotIds', () => {
    beforeEach(() => {
      mockAgent = createMockAgent('test-agent')
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
      })
    })

    it('returns empty array when no snapshots exist', async () => {
      const ids = await sessionManager.listSnapshotIds({ target: mockAgent })
      expect(ids).toStrictEqual([])
    })

    it('returns snapshot IDs for the target agent', async () => {
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })

      const ids = await sessionManager.listSnapshotIds({ target: mockAgent })
      expect(ids).toHaveLength(2)
    })

    it('does not return latest snapshot ID', async () => {
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: true })

      const ids = await sessionManager.listSnapshotIds({ target: mockAgent })
      expect(ids).toStrictEqual([])
    })

    it('forwards limit parameter', async () => {
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })

      const ids = await sessionManager.listSnapshotIds({ target: mockAgent, limit: 2 })
      expect(ids).toHaveLength(2)
    })

    it('forwards startAfter parameter', async () => {
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })
      await sessionManager.saveSnapshot({ target: mockAgent, isLatest: false })

      const allIds = await sessionManager.listSnapshotIds({ target: mockAgent })
      const page2 = await sessionManager.listSnapshotIds({ target: mockAgent, startAfter: allIds[0]! })
      expect(page2).toHaveLength(1)
      expect(page2[0]).toBe(allIds[1])
    })
  })

  describe('restoreSnapshot', () => {
    beforeEach(() => {
      mockAgent = createMockAgent('test-agent')
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
      })
    })

    it('restores snapshot_latest when no snapshotId provided', async () => {
      const snapshot = createTestSnapshot()
      await storage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      const result = await sessionManager.restoreSnapshot({ target: mockAgent })

      expect(result).toBe(true)
    })

    it('restores specific snapshot by ID', async () => {
      const snapshot = createTestSnapshot()
      await storage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
        snapshotId: '5',
        isLatest: false,
        snapshot,
      })

      const result = await sessionManager.restoreSnapshot({ target: mockAgent, snapshotId: '5' })

      expect(result).toBe(true)
    })

    it('returns false when snapshot not found', async () => {
      const result = await sessionManager.restoreSnapshot({ target: mockAgent, snapshotId: '999' })

      expect(result).toBe(false)
    })
  })

  describe('InitializedEvent handling', () => {
    beforeEach(() => {
      mockAgent = createMockAgent('test-agent')
    })

    it('loads snapshot_latest on initialization', async () => {
      const snapshot = createTestSnapshot()
      await storage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
      })

      await initPluginAndInvokeHook(sessionManager, new InitializedEvent(createMockEvent(mockAgent)))

      expect(mockAgent.messages).toEqual(snapshot.data.messages)
    })

    it('handles missing snapshot gracefully', async () => {
      sessionManager = new SessionManager({
        sessionId: 'new-session',
        storage: { snapshot: storage },
      })

      await expect(
        initPluginAndInvokeHook(sessionManager, new InitializedEvent(createMockEvent(mockAgent)))
      ).resolves.not.toThrow()
    })

    it('warns when snapshot restore overwrites existing messages', async () => {
      const warnSpy = vi.spyOn(logger, 'warn')

      const snapshot = createTestSnapshot()
      await storage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      mockAgent.messages.push(MOCK_MESSAGE)

      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
      })

      await initPluginAndInvokeHook(sessionManager, new InitializedEvent(createMockEvent(mockAgent)))

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('overwritten by session restore'))
      warnSpy.mockRestore()
    })

    it('does not warn when restoring into agent with no messages', async () => {
      const warnSpy = vi.spyOn(logger, 'warn')

      const snapshot = createTestSnapshot()
      await storage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
      })

      await initPluginAndInvokeHook(sessionManager, new InitializedEvent(createMockEvent(mockAgent)))

      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })
  })

  describe('MessageAddedEvent handling', () => {
    beforeEach(() => {
      mockAgent = createMockAgent('test-agent')
    })

    it('saves snapshot_latest when saveLatestOn is message', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'message',
      })

      await initPluginAndInvokeHook(sessionManager, new MessageAddedEvent(createMockMessageEvent(mockAgent)))

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(snapshot).not.toBeNull()
    })

    it('does not save when saveLatestOn is invocation', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'invocation',
      })

      // MessageAddedEvent is not registered when saveLatestOn is 'invocation'
      // So we need to call initAgent and check that no hook is registered for MessageAddedEvent
      const pluginAgent = createMockAgentWithHooks()
      sessionManager.initAgent(pluginAgent)

      // Verify MessageAddedEvent hook is not registered
      const messageHook = pluginAgent.trackedHooks.find((h) => h.eventType === MessageAddedEvent)
      expect(messageHook).toBeUndefined()

      // Even if we try to invoke (nothing should happen)
      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(snapshot).toBeNull()
    })
  })

  describe('AfterInvocationEvent handling', () => {
    beforeEach(() => {
      mockAgent = createMockAgent('test-agent')
    })

    it('saves the snapshot after the sliding window trim', async () => {
      const model = new MockMessageModel()
      for (let turn = 0; turn < 4; turn++) model.addTurn(new TextBlock(`reply ${turn}`))
      sessionManager = new SessionManager({ sessionId: 'trim-session', storage: { snapshot: storage } })
      const agent = new Agent({
        id: 'trim-agent',
        model,
        printer: false,
        conversationManager: new SlidingWindowConversationManager({ windowSize: 4 }),
        sessionManager,
      })

      for (let turn = 0; turn < 4; turn++) await agent.invoke(`question ${turn}`)

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'trim-session', scope: 'agent', scopeId: 'trim-agent' },
      })
      expect(agent.messages).toHaveLength(4)
      expect((snapshot?.data as { messages: unknown[] }).messages).toHaveLength(4)
    })

    it('saves snapshot_latest when saveLatestOn is invocation', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'invocation',
      })

      await initPluginAndInvokeHook(sessionManager, new AfterInvocationEvent(createMockEvent(mockAgent)))

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(snapshot).not.toBeNull()
    })

    it('saves snapshot_latest when saveLatestOn is message', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'message',
      })

      await initPluginAndInvokeHook(sessionManager, new AfterInvocationEvent(createMockEvent(mockAgent)))

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(snapshot).not.toBeNull()
    })

    it('does not save snapshot_latest when saveLatestOn is trigger', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'trigger',
      })

      await initPluginAndInvokeHook(sessionManager, new AfterInvocationEvent(createMockEvent(mockAgent)))

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(snapshot).toBeNull()
    })
  })

  describe('snapshotTrigger', () => {
    beforeEach(() => {
      mockAgent = createMockAgent('test-agent')
    })

    it('creates immutable snapshot when trigger returns true', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'trigger',
        snapshotTrigger: () => true,
      })

      await initPluginAndInvokeHook(sessionManager, new AfterInvocationEvent(createMockEvent(mockAgent)))

      const ids = await storage.listSnapshotIds({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(ids.length).toBe(1)
    })

    it('does not create immutable snapshot when trigger returns false', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'trigger',
        snapshotTrigger: () => false,
      })

      await initPluginAndInvokeHook(sessionManager, new AfterInvocationEvent(createMockEvent(mockAgent)))

      const ids = await storage.listSnapshotIds({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(ids.length).toBe(0)
    })

    it('provides agentData to trigger', async () => {
      const triggerSpy = vi.fn(() => false)
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'trigger',
        snapshotTrigger: triggerSpy,
      })

      await initPluginAndInvokeHook(sessionManager, new AfterInvocationEvent(createMockEvent(mockAgent)))

      expect(triggerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentData: expect.objectContaining({
            appState: mockAgent.appState,
            messages: mockAgent.messages,
          }),
        })
      )
    })

    it('saves both immutable and latest when trigger fires', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'trigger',
        snapshotTrigger: () => true,
      })

      await initPluginAndInvokeHook(sessionManager, new AfterInvocationEvent(createMockEvent(mockAgent)))

      const immutableIds = await storage.listSnapshotIds({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      const latest = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })

      expect(immutableIds.length).toBe(1)
      expect(latest).not.toBeNull()
    })

    it('trigger based on message count via agentData', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'trigger',
        snapshotTrigger: ({ agentData }) => agentData.messages.length >= 2,
      })

      const pluginAgent = createMockAgentWithHooks()
      sessionManager.initAgent(pluginAgent)

      await invokeTrackedHook(pluginAgent, new AfterInvocationEvent(createMockEvent(mockAgent)))
      let ids = await storage.listSnapshotIds({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(ids.length).toBe(0) // 0 messages — no snapshot

      mockAgent.messages.push(MOCK_MESSAGE, MOCK_MESSAGE)
      await invokeTrackedHook(pluginAgent, new AfterInvocationEvent(createMockEvent(mockAgent)))
      ids = await storage.listSnapshotIds({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(ids.length).toBe(1) // 2 messages — snapshot taken
    })

    it('trigger based on agent state via agentData', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'trigger',
        snapshotTrigger: ({ agentData }) => (agentData.appState as any).get('checkpoint') === true,
      })

      const pluginAgent = createMockAgentWithHooks()
      sessionManager.initAgent(pluginAgent)

      await invokeTrackedHook(pluginAgent, new AfterInvocationEvent(createMockEvent(mockAgent)))
      let ids = await storage.listSnapshotIds({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(ids.length).toBe(0) // state not set — no snapshot

      mockAgent.appState.set('checkpoint', true)
      await invokeTrackedHook(pluginAgent, new AfterInvocationEvent(createMockEvent(mockAgent)))
      ids = await storage.listSnapshotIds({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(ids.length).toBe(1) // state set — snapshot taken
    })
  })

  describe('integration scenarios', () => {
    it('handles complete session lifecycle', async () => {
      sessionManager = new SessionManager({
        sessionId: 'lifecycle-test',
        storage: { snapshot: storage },
        saveLatestOn: 'invocation',
        snapshotTrigger: () => true,
      })

      const pluginAgent = createMockAgentWithHooks()
      sessionManager.initAgent(pluginAgent)

      await invokeTrackedHook(pluginAgent, new InitializedEvent(createMockEvent(mockAgent)))
      await invokeTrackedHook(pluginAgent, new AfterInvocationEvent(createMockEvent(mockAgent)))
      await invokeTrackedHook(pluginAgent, new AfterInvocationEvent(createMockEvent(mockAgent)))
      await invokeTrackedHook(pluginAgent, new AfterInvocationEvent(createMockEvent(mockAgent)))

      const latest = await storage.loadSnapshot({
        location: { sessionId: 'lifecycle-test', scope: 'agent', scopeId: 'agent' },
      })
      const immutableIds = await storage.listSnapshotIds({
        location: { sessionId: 'lifecycle-test', scope: 'agent', scopeId: 'agent' },
      })

      expect(latest).not.toBeNull()
      expect(immutableIds.length).toBe(3)
    })

    it('supports resuming from immutable snapshot', async () => {
      // First session - snapshot fires when messages.length === 2 (after turn 1)
      sessionManager = new SessionManager({
        sessionId: 'resume-test',
        storage: { snapshot: storage },
        saveLatestOn: 'trigger',
        snapshotTrigger: ({ agentData }) => agentData.messages.length === 2,
      })

      const pluginAgent = createMockAgentWithHooks()
      sessionManager.initAgent(pluginAgent)

      await invokeTrackedHook(pluginAgent, new InitializedEvent(createMockEvent(mockAgent)))
      mockAgent.messages.push(MOCK_MESSAGE, MOCK_MESSAGE)
      await invokeTrackedHook(pluginAgent, new AfterInvocationEvent(createMockEvent(mockAgent)))

      const ids = await storage.listSnapshotIds({
        location: { sessionId: 'resume-test', scope: 'agent', scopeId: 'agent' },
      })
      expect(ids.length).toBe(1)

      // Second session - resume from that snapshot
      const newAgent = createMockAgent()
      const newSessionManager = new SessionManager({
        sessionId: 'resume-test',
        storage: { snapshot: storage },
        saveLatestOn: 'invocation',
      })

      const newAgentData = createMockAgentWithHooks()
      newSessionManager.initAgent(newAgentData)

      await invokeTrackedHook(newAgentData, new InitializedEvent(createMockEvent(newAgent)))
      await newSessionManager.restoreSnapshot({ target: newAgent, snapshotId: ids[0]! })

      expect(newAgent.messages).toEqual(mockAgent.messages)
    })
  })

  describe('AfterModelCallEvent with redaction handling', () => {
    beforeEach(() => {
      mockAgent = createMockAgent('test-agent')
    })

    it('saves snapshot_latest when saveLatestOn is message and redaction occurred', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'message',
      })

      const assistantMessage = new Message({ role: 'assistant', content: [new TextBlock('Response')] })
      const event = new AfterModelCallEvent({
        agent: mockAgent,
        model: {} as any,
        stopData: {
          message: assistantMessage,
          stopReason: 'endTurn' as const,
          redaction: { userMessage: '[User input redacted.]' },
        },
      } as any)

      await initPluginAndInvokeHook(sessionManager, event)

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(snapshot).not.toBeNull()
    })

    it('does not save when saveLatestOn is message but no redaction occurred', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'message',
      })

      const assistantMessage = new Message({ role: 'assistant', content: [new TextBlock('Response')] })
      const event = new AfterModelCallEvent({
        agent: mockAgent,
        model: {} as any,
        stopData: { message: assistantMessage, stopReason: 'endTurn' as const },
      } as any)

      await initPluginAndInvokeHook(sessionManager, event)

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(snapshot).toBeNull()
    })

    it.each(['invocation', 'message'] as const)(
      'saves snapshot_latest on redaction when saveLatestOn is %s',
      async (saveLatestOn) => {
        sessionManager = new SessionManager({
          sessionId: 'test-session',
          storage: { snapshot: storage },
          saveLatestOn,
        })

        const assistantMessage = new Message({ role: 'assistant', content: [new TextBlock('Response')] })
        const event = new AfterModelCallEvent({
          agent: mockAgent,
          model: {} as any,
          stopData: {
            message: assistantMessage,
            stopReason: 'endTurn' as const,
            redaction: { userMessage: '[User input redacted.]' },
          },
        } as any)

        await initPluginAndInvokeHook(sessionManager, event)

        const snapshot = await storage.loadSnapshot({
          location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
        })
        expect(snapshot).not.toBeNull()
      }
    )

    it('does not register AfterModelCallEvent hook when saveLatestOn is trigger', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'trigger',
      })

      const pluginAgent = createMockAgentWithHooks()
      sessionManager.initAgent(pluginAgent)
      const afterModelHook = pluginAgent.trackedHooks.find((h) => h.eventType === AfterModelCallEvent)
      expect(afterModelHook).toBeUndefined()
    })

    it('does not save on AfterModelCallEvent without redaction under saveLatestOn=invocation', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'invocation',
      })

      const assistantMessage = new Message({ role: 'assistant', content: [new TextBlock('Response')] })
      const event = new AfterModelCallEvent({
        agent: mockAgent,
        model: {} as any,
        stopData: { message: assistantMessage, stopReason: 'endTurn' as const },
      } as any)

      await initPluginAndInvokeHook(sessionManager, event)

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'test-agent' },
      })
      expect(snapshot).toBeNull()
    })
  })
})

// ---------------------------------------------------------------------------
// Archive integration tests
// ---------------------------------------------------------------------------

describe('SessionManager — archive integration', () => {
  let rootStorage: InMemoryStorage
  let snapshotStorage: MockSnapshotStorage
  let sessionManager: SessionManager

  function createAgentWithArchive(
    sessionId: string,
    agentId = 'agent',
    archiveStorage?: InMemoryStorage
  ): { agent: Agent; archive: Archive } {
    const storage = archiveStorage ?? rootStorage
    const archive = new Archive(storage, sessionId, agentId)
    const contextManager = createMockContextManager(archive)
    const agent = {
      ...createMockAgent(agentId),
      contextManager,
    } as unknown as Agent
    return { agent, archive }
  }

  beforeEach(() => {
    rootStorage = new InMemoryStorage()
    snapshotStorage = new MockSnapshotStorage()
  })

  describe('saveSnapshot', () => {
    it('includes archive data in the snapshot', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      const { agent, archive } = createAgentWithArchive('test-session')
      await archive.store('tool-1', 0, new TextEncoder().encode(JSON.stringify({ text: 'hello' })))

      await sessionManager.saveSnapshot({ target: agent, isLatest: true })

      const snapshot = await snapshotStorage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'agent' },
      })
      expect(snapshot).not.toBeNull()
      expect(snapshot!.data.archive).toBeDefined()
      const archiveData = snapshot!.data.archive as Record<string, unknown>
      expect(archiveData).toEqual({
        location: 'inline',
        entries: { 'tool-1_0': { text: 'hello' } },
      })
    })

    it('omits archive key when agent has no context manager', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      const agent = createMockAgent('agent')
      await sessionManager.saveSnapshot({ target: agent, isLatest: true })

      const snapshot = await snapshotStorage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'agent' },
      })
      expect(snapshot).not.toBeNull()
      expect('archive' in snapshot!.data).toBe(false)
    })

    it('omits archive key when archive is empty', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      const { agent } = createAgentWithArchive('test-session')
      await sessionManager.saveSnapshot({ target: agent, isLatest: true })

      const snapshot = await snapshotStorage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'agent' },
      })
      expect(snapshot).not.toBeNull()
      expect('archive' in snapshot!.data).toBe(false)
    })

    it('writes external ref when storage is durable', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      const archive = new Archive(new DurableStorage(), 'test-session', 'agent')
      const contextManager = createMockContextManager(archive)
      const agent = { ...createMockAgent('agent'), contextManager } as unknown as Agent
      await archive.store('tool-1', 0, new TextEncoder().encode(JSON.stringify({ text: 'hello' })))

      await sessionManager.saveSnapshot({ target: agent, isLatest: true })

      const snapshot = await snapshotStorage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'agent' },
      })
      expect(snapshot).not.toBeNull()
      expect(snapshot!.data.archive).toEqual({ location: 'external', storageType: 'DurableStorage' })
    })
  })

  describe('restoreSnapshot', () => {
    it('restores archive data from snapshot', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      const { agent, archive } = createAgentWithArchive('test-session')
      await archive.store('tool-1', 0, new TextEncoder().encode(JSON.stringify({ text: 'hello' })))
      await archive.store('tool-2', 0, new TextEncoder().encode(JSON.stringify({ text: 'world' })))

      await sessionManager.saveSnapshot({ target: agent, isLatest: true })

      // Create a fresh archive and agent to restore into
      const { agent: freshAgent, archive: freshArchive } = createAgentWithArchive('test-session')
      const result = await sessionManager.restoreSnapshot({ target: freshAgent })

      expect(result).toBe(true)
      const restored1 = await freshArchive.retrieve('tool-1_0')
      const restored2 = await freshArchive.retrieve('tool-2_0')
      expect(restored1?.data).toEqual({ text: 'hello' })
      expect(restored2?.data).toEqual({ text: 'world' })
    })

    it('restores inline archive data written under the pre-rename stash key', async () => {
      const snapshot = createTestSnapshot()
      snapshot.data.stash = { location: 'inline', entries: { 'tool-1_0': { text: 'hello' } } } as JSONValue
      await snapshotStorage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'agent' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      const { agent, archive } = createAgentWithArchive('test-session')
      const result = await sessionManager.restoreSnapshot({ target: agent })

      expect(result).toBe(true)
      // The inline entries are the only copy of content already offloaded, so a snapshot written
      // before the rename has to keep resolving or every ref in it dangles.
      expect((await archive.retrieve('tool-1_0'))?.data).toEqual({ text: 'hello' })
    })

    it('prefers the archive key when a snapshot carries both', async () => {
      const snapshot = createTestSnapshot()
      snapshot.data.stash = { location: 'inline', entries: { 'tool-1_0': { text: 'stale' } } } as JSONValue
      snapshot.data.archive = { location: 'inline', entries: { 'tool-1_0': { text: 'current' } } } as JSONValue
      await snapshotStorage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'agent' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      const { agent, archive } = createAgentWithArchive('test-session')
      await sessionManager.restoreSnapshot({ target: agent })

      expect((await archive.retrieve('tool-1_0'))?.data).toEqual({ text: 'current' })
    })

    it('skips archive restore when location is external', async () => {
      const snapshot = createTestSnapshot()
      snapshot.data.archive = { location: 'external' } as JSONValue
      await snapshotStorage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'agent' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      const { agent, archive } = createAgentWithArchive('test-session')
      const result = await sessionManager.restoreSnapshot({ target: agent })

      expect(result).toBe(true)
      const keys = await archive.list()
      expect(keys).toHaveLength(0)
    })

    it('warns when archive storage type changed since snapshot', async () => {
      const snapshot = createTestSnapshot()
      snapshot.data.archive = { location: 'external', storageType: 'S3Storage' } as JSONValue
      await snapshotStorage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'agent' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      const { agent } = createAgentWithArchive('test-session')
      const warnSpy = vi.spyOn(logger, 'warn')
      await sessionManager.restoreSnapshot({ target: agent })

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('archive storage type changed since snapshot was created')
      )
      warnSpy.mockRestore()
    })

    it('handles snapshot without archive data', async () => {
      const snapshot = createTestSnapshot()
      await snapshotStorage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'agent', scopeId: 'agent' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      const { agent } = createAgentWithArchive('test-session')
      const result = await sessionManager.restoreSnapshot({ target: agent })

      expect(result).toBe(true)
    })
  })

  describe('deleteSession', () => {
    it('deletes archive data via archive reference', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: rootStorage,
      })
      const archive = new Archive(rootStorage, 'test-session', 'agent')
      const mockAgent = createMockAgentWithHooks({
        extra: {
          storage: rootStorage,
          contextManager: createMockContextManager(archive),
        } as unknown as Partial<Agent>,
      })
      sessionManager.initAgent(mockAgent)

      await archive.store('tool-1', 0, new TextEncoder().encode(JSON.stringify('data1')))
      await archive.store('tool-2', 0, new TextEncoder().encode(JSON.stringify('data2')))

      const keysBefore = await archive.list()
      expect(keysBefore).toHaveLength(2)

      await sessionManager.deleteSession()

      const keysAfter = await archive.list()
      expect(keysAfter).toHaveLength(0)
    })

    it('deletes archive data from custom archive storage', async () => {
      const customArchiveStorage = new InMemoryStorage()
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: rootStorage,
      })
      const archive = new Archive(customArchiveStorage, 'test-session', 'agent')
      const mockAgent = createMockAgentWithHooks({
        extra: {
          storage: rootStorage,
          contextManager: createMockContextManager(archive),
        } as unknown as Partial<Agent>,
      })
      sessionManager.initAgent(mockAgent)

      await archive.store('tool-1', 0, new TextEncoder().encode(JSON.stringify('data1')))

      const keysBefore = await archive.list()
      expect(keysBefore).toHaveLength(1)

      await sessionManager.deleteSession()

      const keysAfter = await archive.list()
      expect(keysAfter).toHaveLength(0)
    })

    it('deletes archive data when storage is pre-namespaced', async () => {
      const shared = new InMemoryStorage()
      const namespacedStorage = shared.namespace('my-prefix')
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: rootStorage,
      })
      const archive = new Archive(namespacedStorage, 'test-session', 'agent')
      const mockAgent = createMockAgentWithHooks({
        extra: {
          storage: rootStorage,
          contextManager: createMockContextManager(archive),
        } as unknown as Partial<Agent>,
      })
      sessionManager.initAgent(mockAgent)

      await archive.store('tool-1', 0, new TextEncoder().encode(JSON.stringify('data1')))

      const keysBefore = await archive.list()
      expect(keysBefore).toHaveLength(1)

      await sessionManager.deleteSession()

      const keysAfter = await archive.list()
      expect(keysAfter).toHaveLength(0)
    })

    it('does not over-delete when rootStorage is pre-namespaced', async () => {
      const shared = new InMemoryStorage()
      const namespacedRoot = shared.namespace('tenant-a')
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: namespacedRoot,
      })
      const archive = new Archive(namespacedRoot, 'test-session', 'agent')
      const mockAgent = createMockAgentWithHooks({
        extra: {
          storage: namespacedRoot,
          contextManager: createMockContextManager(archive),
        } as unknown as Partial<Agent>,
      })
      sessionManager.initAgent(mockAgent)

      await archive.store('tool-1', 0, new TextEncoder().encode(JSON.stringify('data1')))

      // Write unrelated data under the same namespace but outside the session's archive prefix
      await namespacedRoot.write('other-data/important', new TextEncoder().encode('keep-me'))

      await sessionManager.deleteSession()

      const archiveKeys = await archive.list()
      expect(archiveKeys).toHaveLength(0)

      // Unrelated data must survive
      const preserved = await namespacedRoot.read('other-data/important')
      expect(preserved).not.toBeNull()
    })

    it('clearSession cleans up archive data from other agents in the session', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: rootStorage,
      })
      const archiveA = new Archive(rootStorage, 'test-session', 'agent-a')
      const archiveB = new Archive(rootStorage, 'test-session', 'agent-b')
      const mockAgent = createMockAgentWithHooks({
        extra: {
          storage: rootStorage,
          contextManager: createMockContextManager(archiveA),
        } as unknown as Partial<Agent>,
      })
      sessionManager.initAgent(mockAgent)

      await archiveA.store('tool-1', 0, new TextEncoder().encode(JSON.stringify('from-a')))
      await archiveB.store('tool-2', 0, new TextEncoder().encode(JSON.stringify('from-b')))

      await sessionManager.deleteSession()

      const keysA = await archiveA.list()
      const keysB = await archiveB.list()
      expect(keysA).toHaveLength(0)
      expect(keysB).toHaveLength(0)
    })

    it('succeeds when no archive is available', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
      })
      sessionManager.initAgent(createMockAgentWithHooks())

      await expect(sessionManager.deleteSession()).resolves.not.toThrow()
    })
  })
})

// ---------------------------------------------------------------------------
// Archive integration test — real Agent + ContextManager + SessionManager
// ---------------------------------------------------------------------------

describe('SessionManager — archive with real Agent wiring', () => {
  let storage: InMemoryStorage
  let snapshotStorage: MockSnapshotStorage

  beforeEach(() => {
    storage = new InMemoryStorage()
    snapshotStorage = new MockSnapshotStorage()
  })

  it('round-trips archive data through save and restore with real Agent', async () => {
    const sessionManager = new SessionManager({
      sessionId: 'test-session',
      storage: { snapshot: snapshotStorage },
    })
    const agent = new Agent({
      model: {} as any,
      storage,
      contextManager: {},
      sessionManager,
      printer: false,
    })
    await agent.initialize()

    const archive = agent.contextManager!.archive!
    await archive.store('tool-1', 0, new TextEncoder().encode(JSON.stringify({ text: 'hello' })))
    await archive.store('tool-2', 0, new TextEncoder().encode(JSON.stringify({ text: 'world' })))

    await sessionManager.saveSnapshot({ target: agent, isLatest: true })

    const freshSessionManager = new SessionManager({
      sessionId: 'test-session',
      storage: { snapshot: snapshotStorage },
    })
    const freshAgent = new Agent({
      model: {} as any,
      storage,
      contextManager: {},
      sessionManager: freshSessionManager,
      printer: false,
    })
    await freshAgent.initialize()

    const freshArchive = freshAgent.contextManager!.archive!
    const restored1 = await freshArchive.retrieve('tool-1_0')
    const restored2 = await freshArchive.retrieve('tool-2_0')
    expect(restored1?.data).toEqual({ text: 'hello' })
    expect(restored2?.data).toEqual({ text: 'world' })
  })

  it('deleteSession cleans up archive data with real Agent', async () => {
    const sessionManager = new SessionManager({
      sessionId: 'test-session',
      storage,
    })
    const agent = new Agent({
      model: {} as any,
      storage,
      contextManager: {},
      sessionManager,
      printer: false,
    })
    await agent.initialize()

    const archive = agent.contextManager!.archive!
    await archive.store('tool-1', 0, new TextEncoder().encode(JSON.stringify({ text: 'hello' })))

    const keysBefore = await storage.list(`${ARCHIVE_PREFIX}/`)
    expect(keysBefore.length).toBeGreaterThan(0)

    await sessionManager.deleteSession()

    const keysAfter = await storage.list(`${ARCHIVE_PREFIX}/`)
    expect(keysAfter).toHaveLength(0)
  })

  it('deleteSession keeps an archive rooted at an explicitly configured scoped view', async () => {
    const team = storage.namespace('team')
    const sessionManager = new SessionManager({
      sessionId: 'test-session',
      storage: { snapshot: snapshotStorage },
    })
    const agent = new Agent({
      model: {} as any,
      contextManager: { archive: { storage: team } },
      sessionManager,
      printer: false,
    })
    await agent.initialize()
    await agent.contextManager!.archive!.store('tool-1', 0, new TextEncoder().encode('{}'))
    await team.write('from-another-session_0', new TextEncoder().encode('{"text":"keep"}'))

    await sessionManager.deleteSession()

    expect(await team.list('')).toStrictEqual(['from-another-session_0', 'tool-1_0'])
  })

  it('deleteSession with a scoped agent storage removes only this session', async () => {
    const tenant = storage.namespace('tenant')
    await tenant.write('memory/prefs.json', new TextEncoder().encode('{}'))
    const sessionManager = new SessionManager({
      sessionId: 'test-session',
      storage: { snapshot: snapshotStorage },
    })
    const agent = new Agent({
      model: {} as any,
      storage: tenant,
      contextManager: {},
      sessionManager,
      printer: false,
    })
    await agent.initialize()
    await agent.contextManager!.archive!.store('tool-1', 0, new TextEncoder().encode('{}'))
    expect(await tenant.list(`${ARCHIVE_PREFIX}/test-session/scopes/agent/${agent.id}/`)).not.toStrictEqual([])

    await sessionManager.deleteSession()

    expect(await storage.list('')).toStrictEqual(['tenant/memory/prefs.json'])
  })
})

// ---------------------------------------------------------------------------
// Multi-agent tests
// ---------------------------------------------------------------------------

type MockOrchestrator = MultiAgent & {
  trackedHooks: TrackedHook[]
  nodes: ReadonlyMap<string, unknown>
}

function createMockOrchestrator(id = 'graph'): MockOrchestrator {
  const trackedHooks: TrackedHook[] = []
  return {
    id,
    nodes: new Map(),
    invoke: vi.fn(),
    stream: vi.fn(),
    addHook: <T extends HookableEvent>(
      eventType: HookableEventConstructor<T>,
      callback: HookCallback<T>
    ): HookCleanup => {
      trackedHooks.push({
        eventType: eventType as HookableEventConstructor<HookableEvent>,
        callback: callback as HookCallback<HookableEvent>,
      })
      return () => {}
    },
    trackedHooks,
  } as unknown as MockOrchestrator
}

function invokeOrchestratorHook<T extends HookableEvent>(orchestrator: MockOrchestrator, event: T): Promise<void> {
  const hook = orchestrator.trackedHooks.find((h) => h.eventType === event.constructor)
  if (!hook) throw new Error(`No hook registered for event type: ${event.constructor.name}`)
  return hook.callback(event) as Promise<void>
}

function createMultiAgentTestSnapshot(orchestratorId = 'test-graph'): ReturnType<typeof createTestSnapshot> {
  return createTestSnapshot({ scope: 'multiAgent', data: { orchestratorId } })
}

describe('SessionManager — multi-agent', () => {
  let storage: MockSnapshotStorage
  let sessionManager: SessionManager
  let orchestrator: MockOrchestrator

  beforeEach(() => {
    storage = new MockSnapshotStorage()
    orchestrator = createMockOrchestrator('test-graph')
  })

  describe('initMultiAgent', () => {
    it('registers BeforeMultiAgentInvocationEvent hook', () => {
      sessionManager = new SessionManager({ sessionId: 'test', storage: { snapshot: storage } })
      sessionManager.initMultiAgent(orchestrator)

      const hook = orchestrator.trackedHooks.find((h) => h.eventType === BeforeMultiAgentInvocationEvent)
      expect(hook).toBeDefined()
    })

    it('registers AfterNodeCallEvent hook by default (node strategy)', () => {
      sessionManager = new SessionManager({ sessionId: 'test', storage: { snapshot: storage } })
      sessionManager.initMultiAgent(orchestrator)

      const hook = orchestrator.trackedHooks.find((h) => h.eventType === AfterNodeCallEvent)
      expect(hook).toBeDefined()
    })

    it('registers AfterMultiAgentInvocationEvent hook when strategy is invocation', () => {
      sessionManager = new SessionManager({
        sessionId: 'test',
        storage: { snapshot: storage },
        multiAgentSaveLatestOn: 'invocation',
      })
      sessionManager.initMultiAgent(orchestrator)

      const hook = orchestrator.trackedHooks.find((h) => h.eventType === AfterMultiAgentInvocationEvent)
      expect(hook).toBeDefined()
    })
  })

  describe('saveSnapshot — multi-agent', () => {
    beforeEach(() => {
      sessionManager = new SessionManager({ sessionId: 'test-session', storage: { snapshot: storage } })
    })

    it('saves orchestrator snapshot as latest', async () => {
      await sessionManager.saveSnapshot({ target: orchestrator as unknown as Graph, isLatest: true })

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: 'test-graph' },
      })
      expect(snapshot).not.toBeNull()
      expect(snapshot?.scope).toBe('multiAgent')
    })

    it('saves orchestrator snapshot with state', async () => {
      const state = new MultiAgentState({ nodeIds: ['a'] })
      state.steps = 3

      await sessionManager.saveSnapshot({ target: orchestrator as unknown as Graph, state, isLatest: true })

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: 'test-graph' },
      })
      expect(snapshot).not.toBeNull()
      expect(snapshot?.data.state).toBeDefined()
    })

    it('saves immutable orchestrator snapshot', async () => {
      await sessionManager.saveSnapshot({ target: orchestrator as unknown as Graph, isLatest: false })

      const ids = await storage.listSnapshotIds({
        location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: 'test-graph' },
      })
      expect(ids.length).toBe(1)
    })
  })

  describe('restoreSnapshot — multi-agent', () => {
    beforeEach(() => {
      sessionManager = new SessionManager({ sessionId: 'test-session', storage: { snapshot: storage } })
    })

    it('restores orchestrator snapshot', async () => {
      const snapshot = createMultiAgentTestSnapshot()
      await storage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: 'test-graph' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      const result = await sessionManager.restoreSnapshot({ target: orchestrator as unknown as Graph })
      expect(result).toBe(true)
    })

    it('returns false when no snapshot exists', async () => {
      const result = await sessionManager.restoreSnapshot({ target: orchestrator as unknown as Graph })
      expect(result).toBe(false)
    })
  })

  describe('AfterMultiAgentInvocationEvent handling', () => {
    it('saves snapshot after node call when multiAgentSaveLatestOn is node (default)', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
      })
      sessionManager.initMultiAgent(orchestrator)

      const state = new MultiAgentState({ nodeIds: ['a'] })
      await invokeOrchestratorHook(
        orchestrator,
        new AfterNodeCallEvent({ orchestrator, state, nodeId: 'a', invocationState: {} })
      )

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: 'test-graph' },
      })
      expect(snapshot).not.toBeNull()
      expect(snapshot?.scope).toBe('multiAgent')
    })

    it('saves snapshot after invocation when multiAgentSaveLatestOn is invocation', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        multiAgentSaveLatestOn: 'invocation',
      })
      sessionManager.initMultiAgent(orchestrator)

      const state = new MultiAgentState({ nodeIds: ['a'] })
      await invokeOrchestratorHook(
        orchestrator,
        new AfterMultiAgentInvocationEvent({ orchestrator, state, invocationState: {} })
      )

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: 'test-graph' },
      })
      expect(snapshot).not.toBeNull()
      expect(snapshot?.scope).toBe('multiAgent')
    })

    it('saves snapshot independently of agent saveLatestOn setting', async () => {
      sessionManager = new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: storage },
        saveLatestOn: 'trigger',
        multiAgentSaveLatestOn: 'invocation',
      })
      sessionManager.initMultiAgent(orchestrator)

      const state = new MultiAgentState({ nodeIds: ['a'] })
      await invokeOrchestratorHook(
        orchestrator,
        new AfterMultiAgentInvocationEvent({ orchestrator, state, invocationState: {} })
      )

      const snapshot = await storage.loadSnapshot({
        location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: 'test-graph' },
      })
      expect(snapshot).not.toBeNull()
    })
  })

  describe('scope isolation', () => {
    it('agent and multi-agent snapshots use separate storage paths', async () => {
      const mockAgent = createMockAgent('test-agent')
      sessionManager = new SessionManager({
        sessionId: 'shared-session',
        storage: { snapshot: storage },
      })

      await sessionManager.saveSnapshot({ target: mockAgent as unknown as Agent, isLatest: true })
      await sessionManager.saveSnapshot({ target: orchestrator as unknown as Graph, isLatest: true })

      const agentSnapshot = await storage.loadSnapshot({
        location: { sessionId: 'shared-session', scope: 'agent', scopeId: 'test-agent' },
      })
      const multiAgentSnapshot = await storage.loadSnapshot({
        location: { sessionId: 'shared-session', scope: 'multiAgent', scopeId: 'test-graph' },
      })

      expect(agentSnapshot).not.toBeNull()
      expect(multiAgentSnapshot).not.toBeNull()
      expect(agentSnapshot?.scope).toBe('agent')
      expect(multiAgentSnapshot?.scope).toBe('multiAgent')
    })
  })

  describe('BeforeMultiAgentInvocationEvent — state restore', () => {
    it('restores state into event.state when snapshot exists', async () => {
      const snapshot = createMultiAgentTestSnapshot()
      // Build state with a completed node and result
      const state = new MultiAgentState({ nodeIds: ['a'] })
      state.steps = 7
      const nodeState = state.node('a')!
      nodeState.status = Status.COMPLETED
      nodeState.results.push(
        new NodeResult({ nodeId: 'a', status: Status.COMPLETED, duration: 100, content: [new TextBlock('done')] })
      )
      const { serializeStateSerializable } = await import('../../types/serializable.js')
      snapshot.data.state = serializeStateSerializable(state)

      await storage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: 'test-graph' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      sessionManager = new SessionManager({ sessionId: 'test-session', storage: { snapshot: storage } })
      sessionManager.initMultiAgent(orchestrator)

      const freshState = new MultiAgentState({ nodeIds: ['a'] })
      await invokeOrchestratorHook(
        orchestrator,
        new BeforeMultiAgentInvocationEvent({ orchestrator, state: freshState, invocationState: {} })
      )

      expect(freshState.steps).toBe(7)
      expect(freshState.node('a')?.status).toBe(Status.COMPLETED)
      expect(freshState.node('a')?.results).toHaveLength(1)
      expect(freshState.node('a')?.results[0]?.nodeId).toBe('a')
      expect(freshState.node('a')?.results[0]?.status).toBe(Status.COMPLETED)
      expect(freshState.node('a')?.content[0]).toEqual(expect.objectContaining({ text: 'done' }))
    })

    // Guards https://github.com/strands-agents/harness-sdk/issues/4396:
    // restoration is complete after storage confirms that no checkpoint exists.
    it('does not repeat restore after a successful read with no snapshot', async () => {
      const { MockMessageModel } = await import('../../__fixtures__/mock-message-model.js')
      const loadSnapshotSpy = vi.spyOn(storage, 'loadSnapshot')
      sessionManager = new SessionManager({ sessionId: 'empty-session', storage: { snapshot: storage } })
      const model = new MockMessageModel().addTurn(new TextBlock('first')).addTurn(new TextBlock('second'))
      const graph = new Graph({
        id: 'test-graph',
        nodes: [new Agent({ id: 'a', model, printer: false })],
        edges: [],
        maxSteps: 10,
        sessionManager,
      })

      await expect(graph.invoke('first')).resolves.toMatchObject({ status: Status.COMPLETED })
      await expect(graph.invoke('second')).resolves.toMatchObject({ status: Status.COMPLETED })
      expect(loadSnapshotSpy).toHaveBeenCalledTimes(1)
    })

    // Guards https://github.com/strands-agents/harness-sdk/issues/4396:
    // a transient restore failure must not suppress restoration on the next invocation.
    it('retries restore after a snapshot read failure', async () => {
      const { MockMessageModel } = await import('../../__fixtures__/mock-message-model.js')
      const { loadStateSerializable, serializeStateSerializable } = await import('../../types/serializable.js')
      const { BeforeNodeCallEvent } = await import('../../multiagent/index.js')
      const snapshot = createMultiAgentTestSnapshot()
      const restoredState = new MultiAgentState({ nodeIds: ['a', 'b'] })
      restoredState.steps = 1
      const restoredNodeState = restoredState.node('a')!
      restoredNodeState.status = Status.COMPLETED
      restoredNodeState.results.push(
        new NodeResult({ nodeId: 'a', status: Status.COMPLETED, duration: 100, content: [new TextBlock('done')] })
      )
      snapshot.data.state = serializeStateSerializable(restoredState)
      await storage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: 'test-graph' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      const loadSnapshotSpy = vi
        .spyOn(storage, 'loadSnapshot')
        .mockRejectedValueOnce(new Error('transient read failure'))
      const saveSnapshotSpy = vi.spyOn(storage, 'saveSnapshot')
      sessionManager = new SessionManager({ sessionId: 'test-session', storage: { snapshot: storage } })
      const firstModel = new MockMessageModel().addTurn(new TextBlock('unexpected'))
      const secondModel = new MockMessageModel().addTurn(new TextBlock('done')).addTurn(new TextBlock('done again'))
      const graph = new Graph({
        id: 'test-graph',
        nodes: [
          new Agent({ id: 'a', model: firstModel, printer: false }),
          new Agent({ id: 'b', model: secondModel, printer: false }),
        ],
        edges: [['a', 'b']],
        maxSteps: 10,
        sessionManager,
      })
      const executedNodes: string[] = []
      graph.addHook(BeforeNodeCallEvent, (event) => {
        executedNodes.push(event.nodeId)
      })

      await expect(graph.invoke('go')).rejects.toThrow('transient read failure')

      expect(saveSnapshotSpy).not.toHaveBeenCalled()
      expect(executedNodes).toStrictEqual([])

      const result = await graph.invoke('go')

      expect(loadSnapshotSpy).toHaveBeenCalledTimes(2)
      expect(executedNodes).toStrictEqual(['b'])
      expect(result.status).toBe(Status.COMPLETED)
      expect(
        result.results.filter((nodeResult) => nodeResult.status === Status.COMPLETED).map((r) => r.nodeId)
      ).toStrictEqual(['b'])

      const persistedSnapshot = saveSnapshotSpy.mock.calls.at(-1)?.[0].snapshot
      expect(persistedSnapshot).toBeDefined()
      if (persistedSnapshot?.data.state === undefined) throw new Error('saved snapshot has no state')
      const persistedState = new MultiAgentState({ nodeIds: ['a', 'b'] })
      loadStateSerializable(persistedState, persistedSnapshot.data.state)
      expect(persistedState.node('a')?.status).toBe(Status.COMPLETED)
      expect(persistedState.node('b')?.status).toBe(Status.COMPLETED)

      executedNodes.length = 0
      await graph.invoke('go again')
      expect(loadSnapshotSpy).toHaveBeenCalledTimes(2)
      expect(executedNodes).toStrictEqual(['a', 'b'])
    })

    it('does not modify state when no snapshot exists', async () => {
      sessionManager = new SessionManager({ sessionId: 'empty-session', storage: { snapshot: storage } })
      sessionManager.initMultiAgent(orchestrator)

      const freshState = new MultiAgentState({ nodeIds: ['a'] })
      await invokeOrchestratorHook(
        orchestrator,
        new BeforeMultiAgentInvocationEvent({ orchestrator, state: freshState, invocationState: {} })
      )

      expect(freshState.steps).toBe(0)
    })

    it('restores state independently for two orchestrators sharing one SessionManager', async () => {
      const { serializeStateSerializable } = await import('../../types/serializable.js')

      // Set up snapshots for two different orchestrators
      const orchestratorA = createMockOrchestrator('graph-a')
      const orchestratorB = createMockOrchestrator('swarm-b')

      for (const [orch, steps] of [
        [orchestratorA, 3],
        [orchestratorB, 5],
      ] as const) {
        const snap = createMultiAgentTestSnapshot(orch.id)
        const st = new MultiAgentState({ nodeIds: ['x'] })
        st.steps = steps
        snap.data.state = serializeStateSerializable(st)
        await storage.saveSnapshot({
          location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: orch.id },
          snapshotId: 'latest',
          isLatest: true,
          snapshot: snap,
        })
      }

      sessionManager = new SessionManager({ sessionId: 'test-session', storage: { snapshot: storage } })
      sessionManager.initMultiAgent(orchestratorA)
      sessionManager.initMultiAgent(orchestratorB)

      // First orchestrator restores its own state
      const stateA = new MultiAgentState({ nodeIds: ['x'] })
      await invokeOrchestratorHook(
        orchestratorA,
        new BeforeMultiAgentInvocationEvent({ orchestrator: orchestratorA, state: stateA, invocationState: {} })
      )
      expect(stateA.steps).toBe(3)

      // Second orchestrator also restores — not blocked by the first
      const stateB = new MultiAgentState({ nodeIds: ['x'] })
      await invokeOrchestratorHook(
        orchestratorB,
        new BeforeMultiAgentInvocationEvent({ orchestrator: orchestratorB, state: stateB, invocationState: {} })
      )
      expect(stateB.steps).toBe(5)
    })

    it('consumes snapshot once — second invocation gets fresh state', async () => {
      const snapshot = createMultiAgentTestSnapshot()
      const state = new MultiAgentState({ nodeIds: ['a'] })
      state.steps = 7
      const { serializeStateSerializable } = await import('../../types/serializable.js')
      snapshot.data.state = serializeStateSerializable(state)

      await storage.saveSnapshot({
        location: { sessionId: 'test-session', scope: 'multiAgent', scopeId: 'test-graph' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot,
      })

      sessionManager = new SessionManager({ sessionId: 'test-session', storage: { snapshot: storage } })
      sessionManager.initMultiAgent(orchestrator)

      // First invocation — state is restored
      const firstState = new MultiAgentState({ nodeIds: ['a'] })
      await invokeOrchestratorHook(
        orchestrator,
        new BeforeMultiAgentInvocationEvent({ orchestrator, state: firstState, invocationState: {} })
      )
      expect(firstState.steps).toBe(7)

      // Second invocation — snapshot already consumed
      const secondState = new MultiAgentState({ nodeIds: ['a'] })
      await invokeOrchestratorHook(
        orchestrator,
        new BeforeMultiAgentInvocationEvent({ orchestrator, state: secondState, invocationState: {} })
      )
      expect(secondState.steps).toBe(0)
    })
  })
})

describe('SessionManager with text injected into an added message', () => {
  it("saves the text under 'message' with the next added message, with no update event", async () => {
    const snapshotStorage = new MockSnapshotStorage()
    const saved: MessageData[][] = []
    const save = snapshotStorage.saveSnapshot.bind(snapshotStorage)
    vi.spyOn(snapshotStorage, 'saveSnapshot').mockImplementation(async (params) => {
      saved.push(JSON.parse(JSON.stringify(params.snapshot.data.messages)) as MessageData[])
      await save(params)
    })
    const agent = new Agent({
      model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' }),
      printer: false,
      sessionManager: new SessionManager({
        sessionId: 'test-session',
        storage: { snapshot: snapshotStorage },
        saveLatestOn: 'message',
      }),
      plugins: [new ContextInjector({ renderContent: async () => 'cwd: /repo' })],
    })

    await agent.invoke('ask')

    const injected = { injected: { text: 'cwd: /repo', source: 'strands:context-injector' } }
    // Saved once when the user message was added, before the write.
    expect(saved[0]!.map((message) => message.content)).toStrictEqual([[{ text: 'ask' }]])
    // Every save from the reply on holds the text.
    const withReply = saved.filter((messages) => messages.length === 2)
    expect(withReply.length).toBeGreaterThan(0)
    for (const messages of withReply) {
      expect(messages[0]!.content).toStrictEqual([{ text: 'ask' }, injected])
    }
  })
})
