import { describe, it, expect, vi } from 'vitest'
import { Archive, formatArchiveKey, parseArchiveKey } from '../archive.js'
import { InMemoryStorage } from '../../storage/in-memory-storage.js'
import { searchOrScan } from '../../storage/search/keyword.js'
import { Message, TextBlock, ToolResultBlock, OffloadedBlock } from '../../types/messages.js'
import { ImageBlock } from '../../types/media.js'
import { logger } from '../../logging/logger.js'
import type { SearchStrategy } from '../../storage/search/types.js'

describe('Archive', () => {
  describe('store and retrieve', () => {
    it('round-trips text content', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const data = { type: 'text', text: 'hello world' }
      const ref = await archive.store('tool-123', 0, new TextEncoder().encode(JSON.stringify(data)))

      expect(ref).toContain('tool-123')

      const result = await archive.retrieve(ref)
      expect(result).not.toBeNull()
      expect(result!.data).toEqual(data)
    })

    it('round-trips JSON content', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const data = { key: 'value', count: 42 }
      const ref = await archive.store('tool-456', 1, new TextEncoder().encode(JSON.stringify(data)))

      const result = await archive.retrieve(ref)
      expect(result).not.toBeNull()
      expect(result!.data).toEqual(data)
    })

    it('returns null for unknown references', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const result = await archive.retrieve('nonexistent')
      expect(result).toBeNull()
    })
  })

  describe('list', () => {
    it('lists all stored references', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const content = new TextEncoder().encode(JSON.stringify('data'))
      const ref1 = await archive.store('tool-a', 0, content)
      const ref2 = await archive.store('tool-b', 0, content)

      const keys = await archive.list()
      expect(keys).toContain(ref1)
      expect(keys).toContain(ref2)
    })
  })

  describe('delete', () => {
    it('removes an archived entry', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const content = new TextEncoder().encode(JSON.stringify('data'))
      const ref = await archive.store('tool-x', 0, content)

      await archive.delete(ref)
      const result = await archive.retrieve(ref)
      expect(result).toBeNull()
    })
  })

  describe('namespacing', () => {
    it('does not conflict with other storage users', async () => {
      const storage = new InMemoryStorage()
      const archive = new Archive(storage, 'test-session', 'test-agent')

      const content = new TextEncoder().encode(JSON.stringify('archive data'))
      await archive.store('tool-1', 0, content)

      await storage.write('other-key', new TextEncoder().encode('other'))

      const topKeys = await storage.list('')
      expect(topKeys.some((key) => key.startsWith('context/'))).toBe(true)
      expect(topKeys).toContain('other-key')
    })
  })

  describe('caller-scoped root', () => {
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

    it('uses the view as the exact root', async () => {
      const storage = new InMemoryStorage()
      const archive = new Archive(storage.namespace('tenants/t1/research'), 'sess-1', 'agent-a', {
        customArchiveNamespace: true,
      })
      await archive.store('tool-1', 0, bytes({ text: 'test' }))

      expect(await storage.list('')).toStrictEqual(['tenants/t1/research/tool-1_0'])
    })

    it('uses the per-agent root under a view unless allowed', async () => {
      const storage = new InMemoryStorage()
      const archive = new Archive(storage.namespace('tenant'), 'sess-1', 'agent-a')
      await archive.store('tool-1', 0, bytes({ text: 'test' }))

      expect(await storage.list('')).toStrictEqual(['tenant/context/sess-1/scopes/agent/agent-a/tool-1_0'])
    })

    it('lets agents in different sessions sharing a view read each other entries', async () => {
      const storage = new InMemoryStorage()
      const archiveA = new Archive(storage.namespace('team'), 'sess-1', 'agent-a', { customArchiveNamespace: true })
      const archiveB = new Archive(storage.namespace('team'), 'sess-2', 'agent-b', { customArchiveNamespace: true })
      await archiveA.store('tool-1', 0, bytes({ text: 'from a' }))

      expect(await archiveB.retrieve('tool-1_0')).toStrictEqual({ data: { text: 'from a' } })
    })

    it('keeps a shared view on clearSession', async () => {
      const storage = new InMemoryStorage()
      const archive = new Archive(storage.namespace('team'), 'sess-1', 'agent-a', { customArchiveNamespace: true })
      await archive.store('tool-1', 0, bytes({ text: 'shared' }))

      await archive.clearSession()

      expect(await storage.list('')).toStrictEqual(['team/tool-1_0'])
    })
  })

  describe('searchStorage', () => {
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

    /** Ranks every key the storage holds, so a test can assert which of them a search gives back. */
    const everyKeyStrategy: SearchStrategy<InMemoryStorage> = {
      async search(storage) {
        return (await storage.list('')).map((key) => ({ key, score: 1 }))
      },
    }

    it('returns only this agent entries', async () => {
      const storage = new InMemoryStorage({ searchStrategy: everyKeyStrategy })
      const mine = new Archive(storage, 'sess-1', 'agent-a')
      const theirs = new Archive(storage, 'sess-1', 'agent-b')
      await mine.store('tool-1', 0, bytes({ text: 'mine' }))
      await theirs.store('tool-2', 0, bytes({ text: 'theirs' }))

      const results = await searchOrScan(mine.searchStorage, 'anything')

      expect(results.map((result) => result.key)).toStrictEqual(['tool-1_0'])
    })

    it('returns keys relative to the archive root', async () => {
      const archive = new Archive(new InMemoryStorage(), 'sess-1', 'agent-a')
      await archive.store('tool-1', 0, bytes({ type: 'text', text: 'connection pool exhausted' }))

      const results = await searchOrScan(archive.searchStorage, 'connection pool exhausted')

      expect(results.map((result) => result.key)).toStrictEqual(['tool-1_0'])
    })

    it('searches the caller view when it is the archive root', async () => {
      const storage = new InMemoryStorage({ searchStrategy: everyKeyStrategy })
      const archive = new Archive(storage.namespace('team'), 'sess-1', 'agent-a', { customArchiveNamespace: true })
      await archive.store('tool-1', 0, bytes({ text: 'shared' }))
      await storage.write('elsewhere/tool-2_0', bytes({ text: 'outside' }))

      const results = await searchOrScan(archive.searchStorage, 'anything')

      expect(results.map((result) => result.key)).toStrictEqual(['tool-1_0'])
    })

    it('searches the root it reads and writes, not a second instance from the backend', async () => {
      // A backend's own `namespace()` returns a second instance sharing one search strategy, and a
      // strategy holding its own index binds to the first root it indexes, so searching through one
      // would claim the index a store on the same storage needs.
      const storage = new InMemoryStorage()
      using namespaceSpy = vi.spyOn(storage, 'namespace')
      const archive = new Archive(storage, 'sess-1', 'agent-a')
      await archive.store('tool-1', 0, bytes({ type: 'text', text: 'connection pool exhausted' }))

      const results = await searchOrScan(archive.searchStorage, 'connection pool exhausted')

      expect(results.map((result) => result.key)).toStrictEqual(['tool-1_0'])
      expect(namespaceSpy).not.toHaveBeenCalled()
    })

    it('falls back to a keyword scan of this agent entries when the strategy fails', async () => {
      const failing: SearchStrategy<InMemoryStorage> = {
        search: async () => {
          throw new Error('index unavailable')
        },
      }
      const storage = new InMemoryStorage({ searchStrategy: failing })
      const mine = new Archive(storage, 'sess-1', 'agent-a')
      const theirs = new Archive(storage, 'sess-1', 'agent-b')
      await mine.store('tool-1', 0, bytes({ type: 'text', text: 'connection pool exhausted' }))
      await theirs.store('tool-2', 0, bytes({ type: 'text', text: 'connection pool exhausted' }))

      const results = await searchOrScan(mine.searchStorage, 'connection pool exhausted')

      expect(results.map((result) => result.key)).toStrictEqual(['tool-1_0'])
    })
  })

  describe('archive keys', () => {
    it.each([
      { id: 'tu-1', index: 0 },
      { id: 'call_12', index: 3 },
      { id: 'removed-0199-abc', index: 0 },
    ])('round-trips $id_$index', (key) => {
      expect(parseArchiveKey(formatArchiveKey(key))).toEqual(key)
    })

    it.each(['tu-1', 'tu-1_', '_0', 'tu-1_x', 'tu-1_1a'])('rejects %j', (key) => {
      expect(parseArchiveKey(key)).toBeNull()
    })
  })

  describe('storeRemoved', () => {
    /**
     * Two removals can begin at the same message, so a reference derived from it would have the second
     * overwrite the first (https://github.com/strands-agents/harness-sdk/issues/6197).
     */
    it('gives every removal its own reference', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const opener = new Message({ role: 'user', content: [new TextBlock('start')], trackingId: 'm1' })
      const run = (text: string): Message[] => [
        opener,
        new Message({ role: 'assistant', content: [new TextBlock(text)], trackingId: 'm2' }),
      ]

      const first = await archive.storeRemoved(run('first'))
      const second = await archive.storeRemoved(run('second'))

      expect(first).not.toBe(second)
      expect(first).toMatch(/^removed-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      expect(await archive.retrieve(`${first}_0`)).toStrictEqual({
        data: run('first').map((message) => message.toJSON()),
      })
      expect(await archive.retrieve(`${second}_0`)).toStrictEqual({
        data: run('second').map((message) => message.toJSON()),
      })
    })
  })

  describe('offload placeholders', () => {
    it('ensureArchived references a tool result by its toolUseId and any other block by its position', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const toolResult = new ToolResultBlock({ toolUseId: 'tu-1', status: 'success', content: [new TextBlock('a')] })
      const message = new Message({ role: 'user', content: [new TextBlock('t'), toolResult], trackingId: 'track-1' })

      expect(await archive.ensureArchived(toolResult, message, 1)).toBe('tu-1')
      expect(await archive.ensureArchived(message.content[0]!, message, 0)).toBe('track-1_0')
      expect(await archive.takeSnapshot()).toStrictEqual({ 'tu-1_0': { text: 'a' }, 'track-1_0': { text: 't' } })
    })

    it('ensureArchived leaves an entry already stored under the reference untouched', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store('track-1', 0, new TextEncoder().encode(JSON.stringify({ text: 'original' })))
      const message = new Message({ role: 'user', content: [new TextBlock('edited')], trackingId: 'track-1' })

      expect(await archive.ensureArchived(message.content[0]!, message, 0)).toBe('track-1_0')
      expect(await archive.retrieve('track-1_0')).toStrictEqual({ data: { text: 'original' } })
    })

    it('archives text that only looks like a placeholder', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const message = new Message({
        role: 'user',
        content: [new TextBlock('[Dropped] [ref: tu-1]')],
        trackingId: 'track-1',
      })

      await archive.storeMessage(message)

      expect(await archive.takeSnapshot()).toStrictEqual({ 'track-1_0': { text: '[Dropped] [ref: tu-1]' } })
    })

    it('skips a placeholder and a tool result that holds one, keeping other blocks', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const message = new Message({
        role: 'user',
        content: [
          new OffloadedBlock({ text: '[Dropped] [ref: track-0_0]', method: 'drop', ref: 'track-0_0' }),
          new ToolResultBlock({
            toolUseId: 'tu-1',
            status: 'success',
            content: [
              new OffloadedBlock({
                text: '[Truncated: 1 block, ~10,973 tokens]\n\nrow-1 [ref: tu-1]',
                method: 'truncate',
                ref: 'tu-1',
              }),
              new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } }),
            ],
          }),
          new TextBlock('kept'),
        ],
        trackingId: 'track-1',
      })

      await archive.storeMessage(message)

      expect(await archive.takeSnapshot()).toStrictEqual({ 'track-1_2': { text: 'kept' } })
    })
  })

  describe('redactMessage', () => {
    it('replaces multi-block text', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const message = new Message({
        role: 'user',
        content: [new TextBlock('first'), new TextBlock('second')],
        trackingId: 'msg',
      })
      await archive.storeMessage(message)
      await archive.storeMessage(
        new Message({ role: 'user', content: [new TextBlock('keep')], trackingId: 'msg_other' })
      )

      const ownerIds = archive.ownerIdsOf(message)
      await archive.redactMessage(
        new Message({ role: 'user', content: [new TextBlock('redacted')], trackingId: 'msg' }),
        ownerIds
      )

      expect(await archive.takeSnapshot()).toStrictEqual({
        msg_0: { text: 'redacted' },
        msg_other_0: { text: 'keep' },
      })
    })

    it('removes text and stale tool result items', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const result = new ToolResultBlock({
        toolUseId: 'tool-1',
        status: 'success',
        content: [new TextBlock('first'), new TextBlock('second')],
      })
      const message = new Message({ role: 'user', content: [new TextBlock('prompt'), result], trackingId: 'msg' })
      await archive.storeMessage(message)

      const ownerIds = archive.ownerIdsOf(message)
      const redacted = new ToolResultBlock({
        toolUseId: 'tool-1',
        status: 'success',
        content: [new TextBlock('redacted')],
      })
      await archive.redactMessage(new Message({ role: 'user', content: [redacted], trackingId: 'msg' }), ownerIds)

      expect(await archive.takeSnapshot()).toStrictEqual({ 'tool-1_0': { text: 'redacted' } })
    })

    it('removes tool result items dropped from the redacted content', async () => {
      // The owner ids come from the pre-redaction message, so a redaction may drop the blocks they name.
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const result = new ToolResultBlock({ toolUseId: 'tool-1', status: 'success', content: [new TextBlock('secret')] })
      const message = new Message({ role: 'user', content: [new TextBlock('prompt'), result], trackingId: 'msg' })
      await archive.storeMessage(message)

      const ownerIds = archive.ownerIdsOf(message)
      await archive.redactMessage(
        new Message({ role: 'user', content: [new TextBlock('redacted')], trackingId: 'msg' }),
        ownerIds
      )

      expect(await archive.takeSnapshot()).toStrictEqual({ msg_0: { text: 'redacted' } })
    })

    it('stores the redacted content when the archive delete fails', async () => {
      using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const storage = new InMemoryStorage()
      vi.spyOn(storage, 'delete').mockRejectedValue(new Error('storage unavailable'))
      const archive = new Archive(storage, 'test-session', 'test-agent')
      const message = new Message({
        role: 'user',
        content: [new TextBlock('first'), new TextBlock('second')],
        trackingId: 'msg',
      })
      await archive.storeMessage(message)

      const ownerIds = archive.ownerIdsOf(message)
      await archive.redactMessage(
        new Message({ role: 'user', content: [new TextBlock('redacted')], trackingId: 'msg' }),
        ownerIds
      )

      // The stale second block survives the failed delete, so the failure stays visible in the logs.
      expect(await archive.takeSnapshot()).toStrictEqual({ msg_0: { text: 'redacted' }, msg_1: { text: 'second' } })
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('failed to delete archived blocks'))
    })
  })
})
