import { describe, it, expect, vi } from 'vitest'
import { Offload } from '../strategies/offload/index.js'
import { offloadPlaceholder } from '../placeholder.js'
import { repairAlternation } from '../message-trimming.js'
import { flattenMessagesToContent } from '../content-rendering.js'
import { Archive } from '../archive.js'
import { ContextManager } from '../context-manager.js'
import { createRetrievalTool, RETRIEVAL_TOOL_NAME } from '../retrieval-tool.js'
import { PluginRegistry } from '../../plugins/registry.js'
import { InMemoryStorage } from '../../storage/in-memory-storage.js'
import {
  Message,
  SummaryBlock,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
  OffloadedBlock,
} from '../../types/messages.js'
import { DocumentBlock, ImageBlock } from '../../types/media.js'
import { createMockAgent } from '../../__fixtures__/agent-helpers.js'
import { makeContext, makeToolResultMessage } from '../../__fixtures__/context-manager-helpers.js'
import type { Tool } from '../../tools/tool.js'

function invokeRetrievalTool(retrievalTool: Tool, input: unknown): Promise<unknown> {
  return (retrievalTool as unknown as { invoke(input: unknown): Promise<unknown> }).invoke(input)
}

async function archiveAll(archive: Archive, messages: Message[]): Promise<void> {
  for (const message of messages) await archive.storeMessage(message)
}

/** The reference the offload placeholder in `messages` carries, which is fresh for every removal. */
function referenceOf(messages: Message[]): string {
  const placeholder = messages.flatMap((message) => message.content).find((block) => block instanceof OffloadedBlock)
  expect(placeholder?.ref).toMatch(/^removed-[0-9a-f-]{36}$/)
  return placeholder!.ref!
}

describe('ContextManager tool registration', () => {
  it('registers retrieve_context after plugin initialization', async () => {
    const contextManager = new ContextManager()
    const registry = new PluginRegistry([contextManager])
    const agent = createMockAgent()

    await registry.initialize(agent)

    expect(agent.toolRegistry.get(RETRIEVAL_TOOL_NAME)).toBeDefined()
  })

  it('does not register retrieve_context when archive is disabled', async () => {
    const contextManager = new ContextManager({ archive: false })
    const registry = new PluginRegistry([contextManager])
    const agent = createMockAgent()

    await registry.initialize(agent)

    expect(agent.toolRegistry.get(RETRIEVAL_TOOL_NAME)).toBeUndefined()
  })

  it('backfills archive from pre-existing messages at init', async () => {
    const largeText = 'restored content '.repeat(500)
    const messages = [makeToolResultMessage(largeText)]
    const contextManager = new ContextManager()
    const registry = new PluginRegistry([contextManager])
    const agent = createMockAgent({ messages })

    await registry.initialize(agent)

    const archive = contextManager.archive!
    const keys = await archive.list()
    // Large text is split out: a marker parent plus the raw text under a field ref (#4741).
    expect(keys).toHaveLength(2)
    const fieldKey = keys.find((key) => key.startsWith('fields/'))!
    expect((await archive.retrieve(fieldKey))!.data).toBe(largeText)
  })
})

describe('Offload strategies with archive', () => {
  describe('truncate + archive', () => {
    it('resolves the reference of a block that a history edit moved into another message', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const big = 'x'.repeat(20000)
      const messages = [
        new Message({ role: 'user', content: [new TextBlock('q')], trackingId: 'u0' }),
        new Message({ role: 'assistant', content: [new TextBlock('short')], trackingId: 'a1' }),
        new Message({ role: 'assistant', content: [new TextBlock(big)], trackingId: 'a2' }),
      ]
      await archiveAll(archive, messages)
      // Merges a2 into a1: the big block is now a1_1, while it was stored on arrival as a2_0.
      repairAlternation(messages)

      await Offload.truncate('assistantText', { previewTokens: 10 }).apply(makeContext(messages, { archive }))

      const placeholder = messages[1]!.content[1] as OffloadedBlock
      expect(placeholder).toBeInstanceOf(OffloadedBlock)
      expect(placeholder.ref).toBe('a1_1')
      const retrieve = createRetrievalTool(archive)
      expect(await invokeRetrievalTool(retrieve, { reference: 'a1_1' })).toEqual(new TextBlock(big))
    })

    it('persists original content to archive before truncating', async () => {
      const storage = new InMemoryStorage()
      const archive = new Archive(storage, 'test-session', 'test-agent')
      const largeText = 'important data '.repeat(1000)
      const messages = [makeToolResultMessage(largeText)]
      await archiveAll(archive, messages)
      const strategy = Offload.truncate('toolResults')
      const context = makeContext(messages, { archive })

      const acted = await strategy.apply(context)

      expect(acted).toBe(true)

      const keys = await archive.list()
      // Large text is split out: a marker parent plus the raw text under a field ref (#4741).
      expect(keys).toHaveLength(2)
      const fieldKey = keys.find((key) => key.startsWith('fields/'))!
      expect((await archive.retrieve(fieldKey))!.data).toBe(largeText)
    })

    it('leaves an OffloadedBlock referencing the tool result in the truncated preview', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const largeText = 'x'.repeat(20000)
      const messages = [makeToolResultMessage(largeText)]
      await archiveAll(archive, messages)
      const strategy = Offload.truncate('toolResults')
      const context = makeContext(messages, { archive })

      await strategy.apply(context)

      const block = messages[0]!.content[0] as ToolResultBlock
      const placeholder = block.content[0] as OffloadedBlock
      expect(placeholder).toEqual(
        new OffloadedBlock({ text: placeholder.text, method: 'truncate', ref: 'tool-123', tokens: 5000 })
      )
      expect(placeholder.text).toMatch(/ \[ref: tool-123\]$/)
    })

    it('never stores a seeded placeholder under the original key when a strategy acts on it', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const seeded = new Message({
        role: 'user',
        content: [
          new ToolResultBlock({
            toolUseId: 'tool-123',
            status: 'success',
            content: [offloadPlaceholder('truncate', '[Truncated: 1 block, ~7,500 tokens] preview', 'tool-123')],
          }),
        ],
      })
      const messages = [seeded]
      await archiveAll(archive, messages)

      await Offload.drop('toolResults').apply(makeContext(messages, { archive }))

      expect((messages[0]!.content[0] as ToolResultBlock).content).toEqual([
        offloadPlaceholder('drop', '[Dropped: ~15 tokens]', 'tool-123', 15),
      ])
      expect(await archive.list()).toStrictEqual([])
      await expect(invokeRetrievalTool(createRetrievalTool(archive), { reference: 'tool-123' })).rejects.toThrow(
        'reference not found: tool-123'
      )
    })

    it.each([100, 750, 2000])('every field ref in the preview resolves (previewTokens=%i)', async (previewTokens) => {
      // The archive and the preview split at one shared threshold, whatever the preview budget is (#4741).
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const content = [
        new TextBlock(JSON.stringify({ output: 'a'.repeat(3500), exit_code: 0 })), // below the split threshold
        new TextBlock(JSON.stringify({ output: Array(100).fill('b'.repeat(80)).join('\n'), exit_code: 1 })), // above it
      ]
      const messages = [
        new Message({
          role: 'user',
          content: [new ToolResultBlock({ toolUseId: 'tu-1', status: 'success', content })],
        }),
      ]
      await archiveAll(archive, messages)

      await Offload.truncate('toolResults', { previewTokens }).apply(makeContext(messages, { archive }))

      const text = ((messages[0]!.content[0] as ToolResultBlock).content[0] as TextBlock).text
      expect(new Set(text.match(/fields\/[^\s\],]+/g))).toEqual(new Set(['fields/tu-1_1/output']))
      expect(text.endsWith('[refs: fields/tu-1_1/output] [ref: tu-1]')).toBe(true)
      const span = await invokeRetrievalTool(createRetrievalTool(archive), {
        reference: 'fields/tu-1_1/output',
        line_range: { start: 100, end: 100 },
      })
      expect(span).toBe(`[Lines 100-100 of 100]\n\n  100| ${'b'.repeat(80)}`)
    })

    it('lets a later strategy act on an already truncated result and keeps its reference resolvable', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const original = 'x'.repeat(20000)
      const messages = [makeToolResultMessage(original)]
      await archiveAll(archive, messages)
      const context = makeContext(messages, { archive })
      await Offload.truncate('toolResults', { previewTokens: 10 }).apply(context)

      const actedAgain = await Offload.drop('toolResults').apply(context)

      expect(actedAgain).toBe(true)
      // The preview is ~40 tokens, so the marker reports the 5,000 the truncate placeholder stood for as well.
      expect((messages[0]!.content[0] as ToolResultBlock).content).toEqual([
        new OffloadedBlock({
          text: '[Dropped: ~5,040 tokens] [ref: tool-123]',
          method: 'drop',
          ref: 'tool-123',
          tokens: 5040,
        }),
      ])
      const retrievalTool = createRetrievalTool(archive)
      expect(await invokeRetrievalTool(retrievalTool, { reference: 'tool-123' })).toEqual(
        new TextBlock('[ref: fields/tool-123_0/text (1 lines, 20,000 chars)]')
      )
      expect(await invokeRetrievalTool(retrievalTool, { reference: 'fields/tool-123_0/text' })).toEqual(
        new TextBlock(original)
      )
    })

    it('leaves a placeholder without a reference when no archive is configured', async () => {
      const largeText = 'x'.repeat(20000)
      const messages = [makeToolResultMessage(largeText)]
      const strategy = Offload.truncate('toolResults')
      const context = makeContext(messages)

      await strategy.apply(context)

      const placeholder = (messages[0]!.content[0] as ToolResultBlock).content[0] as OffloadedBlock
      expect(placeholder).toEqual(new OffloadedBlock({ text: placeholder.text, method: 'truncate', tokens: 5000 }))
      expect(placeholder.text).not.toContain('[ref:')
    })
  })

  describe('drop + archive', () => {
    it('persists original content before dropping', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const largeText = 'critical information '.repeat(500)
      const messages = [makeToolResultMessage(largeText)]
      await archiveAll(archive, messages)
      const strategy = Offload.drop('toolResults')
      const context = makeContext(messages, { archive })

      const acted = await strategy.apply(context)

      expect(acted).toBe(true)

      const keys = await archive.list()
      // Large text is split out: a marker parent plus the raw text under a field ref (#4741).
      expect(keys).toHaveLength(2)
      const fieldKey = keys.find((key) => key.startsWith('fields/'))!
      expect((await archive.retrieve(fieldKey))!.data).toBe(largeText)
    })

    it('leaves an OffloadedBlock referencing the tool result as the drop marker', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const largeText = 'x'.repeat(20000)
      const messages = [makeToolResultMessage(largeText)]
      await archiveAll(archive, messages)
      const strategy = Offload.drop('toolResults')
      const context = makeContext(messages, { archive })

      await strategy.apply(context)

      const block = messages[0]!.content[0] as ToolResultBlock
      expect(block.content).toEqual([
        new OffloadedBlock({
          text: '[Dropped: ~5,000 tokens] [ref: tool-123]',
          method: 'drop',
          ref: 'tool-123',
          tokens: 5000,
        }),
      ])
      expect((block.content[0] as TextBlock).text).toBe('[Dropped: ~5,000 tokens] [ref: tool-123]')
    })

    it('marks removed messages with an OffloadedBlock that retrieves them', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const text = (role: 'user' | 'assistant', content: string, trackingId: string): Message =>
        new Message({ role, content: [new TextBlock(content)], trackingId })
      const first = text('assistant', 'first answer', 'm1')
      const second = makeToolResultMessage('second question', 't1')
      const messages = [text('user', 'start', 'm0'), first, second, text('assistant', 'final', 'm3')]
      await archiveAll(archive, messages)
      const strategy = Offload.drop('*').when({ contextUtilization: '50%' })

      const acted = await strategy.apply(makeContext(messages, { archive, utilization: 0.9 }))

      expect(acted).toBe(true)
      const reference = referenceOf(messages)
      const marker = new OffloadedBlock({
        text: `[Dropped: earlier messages, ~7 tokens] [ref: ${reference}]`,
        method: 'drop',
        ref: reference,
        tokens: 7,
      })
      expect(messages.map((message) => message.content)).toEqual([
        [new TextBlock('start')],
        [new TextBlock('final'), marker],
      ])
      const retrieve = createRetrievalTool(archive)
      expect(await invokeRetrievalTool(retrieve, { reference })).toEqual([
        new TextBlock('\n---\n[assistant]'),
        new TextBlock('first answer'),
        new TextBlock('\n---\n[user]'),
        new TextBlock('[tool result]'),
        new TextBlock('second question'),
      ])
      expect(await invokeRetrievalTool(retrieve, { reference, pattern: 'second' })).toContain('second question')
    })

    describe('a server-side summary', () => {
      const compaction = new SummaryBlock({ provider: 'anthropic', text: 'compacted' })

      /** A history whose messages 1 through 3 a server-side summary replaces, `preserveRecent` keeping the last. */
      const history = (): Message[] =>
        [
          ['user', 'start'],
          ['assistant', 'first answer'],
          ['user', 'second question'],
          ['assistant', 'final'],
          ['user', 'latest'],
        ].map(
          ([role, content], index) =>
            new Message({
              role: role as 'user' | 'assistant',
              content: [new TextBlock(content!)],
              trackingId: `m${index}`,
            })
        )

      /** A model that reports the server-side summary capability and returns `compaction`. */
      const serverSideModel = () => ({
        modelId: 'test-model',
        modelInfo: { capabilities: { serverSideSummary: true } },
        summarize: vi.fn().mockResolvedValue({ content: [compaction] }),
      })

      const summarizeMessages = () => Offload.summarize('*').when({ contextUtilization: '50%', preserveRecent: 1 })

      it('leaves an OffloadedBlock that retrieves every message it stands for', async () => {
        const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
        const messages = history()
        // Message 0 stays in the array but a compaction block stops it being sent, so the summary stands for it too.
        const covered = messages.slice(0, 4)
        await archiveAll(archive, messages)

        const acted = await summarizeMessages().apply(
          makeContext(messages, { archive, utilization: 0.9, model: serverSideModel() })
        )

        expect(acted).toBe(true)
        const reference = referenceOf(messages)
        // The placeholder follows the summary: a provider sending it as a compaction block rejects content before one.
        expect(messages.map((message) => message.content)).toEqual([
          [new TextBlock('start')],
          [
            compaction,
            new OffloadedBlock({
              text: `[Summarized: earlier messages, ~11 tokens] [ref: ${reference}]`,
              method: 'summarize',
              ref: reference,
              tokens: 11,
            }),
          ],
          [new TextBlock('latest')],
        ])
        expect(await invokeRetrievalTool(createRetrievalTool(archive), { reference })).toEqual(
          flattenMessagesToContent(covered)
        )
      })

      it('stands on its own when the archive write fails', async () => {
        const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
        vi.spyOn(archive, 'storeRemoved').mockRejectedValue(new Error('storage unavailable'))
        const messages = history()

        await summarizeMessages().apply(makeContext(messages, { archive, utilization: 0.9, model: serverSideModel() }))

        expect(messages.map((message) => message.content)).toEqual([
          [new TextBlock('start')],
          [compaction],
          [new TextBlock('latest')],
        ])
      })
    })

    it('leaves a marker without a reference when there is no archive', async () => {
      const messages = [
        makeToolResultMessage('a', 't0'),
        new Message({ role: 'assistant', content: [new TextBlock('mid')] }),
        makeToolResultMessage('next', 't1'),
        new Message({ role: 'assistant', content: [new TextBlock('final')] }),
      ]

      await Offload.drop('*')
        .when({ contextUtilization: '50%' })
        .apply(makeContext(messages, { utilization: 0.9 }))

      expect(messages.at(-1)!.content).toEqual([
        new TextBlock('final'),
        new OffloadedBlock({ text: '[Dropped: earlier messages, ~2 tokens]', method: 'drop', tokens: 2 }),
      ])
    })
  })

  describe('one reference per placeholder', () => {
    function conversation(): Message[] {
      return ['q1', 'a1', 'q2', 'a2', 'q3', 'a3', 'q4', 'a4'].map(
        (text, i) =>
          new Message({
            role: i % 2 === 0 ? 'user' : 'assistant',
            content: [new TextBlock(text)],
            trackingId: `m${i}`,
          })
      )
    }

    function markerOf(messages: Message[]): TextBlock {
      return messages.flatMap((m) => m.content).find((b) => b instanceof OffloadedBlock) as OffloadedBlock
    }

    it('references a multi-item tool result by its toolUseId and retrieves every item', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [new TextBlock('first '.repeat(2000)), new TextBlock('second')],
            }),
          ],
        }),
      ]
      await archiveAll(archive, messages)

      await Offload.drop('toolResults').apply(makeContext(messages, { archive }))

      const [marker] = (messages[0]!.content[0] as ToolResultBlock).content
      expect(marker).toEqual(
        new OffloadedBlock({
          text: (marker as TextBlock).text,
          method: 'drop',
          ref: 'tool-1',
          tokens: expect.any(Number),
        })
      )
      expect((marker as TextBlock).text).toMatch(/^\[Dropped: ~[\d,]+ tokens\] \[ref: tool-1\]$/)
      const retrievalTool = createRetrievalTool(archive, 1_000_000)
      expect(await invokeRetrievalTool(retrievalTool, { reference: 'tool-1' })).toEqual([
        new TextBlock('[ref: fields/tool-1_0/text (1 lines, 12,000 chars)]'),
        new TextBlock('second'),
      ])
      expect(await invokeRetrievalTool(retrievalTool, { reference: 'fields/tool-1_0/text' })).toEqual(
        new TextBlock('first '.repeat(2000))
      )
    })

    it('archives a block not yet stored under its current key before replacing it', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const messages = [makeToolResultMessage('x'.repeat(20000), 'tool-1')]

      await Offload.drop('toolResults').apply(makeContext(messages, { archive }))

      expect(await archive.takeSnapshot()).toStrictEqual({
        'tool-1_0': { text: '[ref: fields/tool-1_0/text (1 lines, 20,000 chars)]' },
        'fields/tool-1_0/text': 'x'.repeat(20000),
      })
    })

    // Truncate keeps the oldest message within its preview budget, so its elided run starts one message later.
    it.each([
      ['drop', Offload.drop('*'), 1],
      ['truncate', Offload.truncate('*', { previewTokens: 2 }), 2],
    ] as const)('%s message-level marker references the removed messages', async (method, strategy, first) => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const messages = conversation()
      const original = [...messages]
      const context = makeContext(messages, { archive, utilization: 0.9 })

      await strategy.when({ contextUtilization: '50%' }).apply(context)

      const marker = markerOf(messages)
      const ref = referenceOf(messages)
      // Copies and merges reuse blocks, so a message none of whose blocks are left was removed.
      const kept = new Set(messages.flatMap((message) => message.content))
      const removed = original.filter((message) => !message.content.some((block) => kept.has(block)))
      expect(removed[0]).toBe(original[first])
      const tokens = await context.agent.model.countTokens(removed)
      expect(marker).toEqual(new OffloadedBlock({ text: marker.text, method, ref, tokens }))
      expect(marker.text.endsWith(` [ref: ${ref}]`)).toBe(true)
      expect(await invokeRetrievalTool(createRetrievalTool(archive, 1_000_000), { reference: ref })).toEqual(
        flattenMessagesToContent(removed)
      )
    })

    it('leaves a message-level marker without a reference when the archive write fails', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      vi.spyOn(archive, 'storeRemoved').mockRejectedValue(new Error('storage unavailable'))
      const messages = conversation()

      await Offload.drop('*')
        .when({ contextUtilization: '50%' })
        .apply(makeContext(messages, { archive, utilization: 0.9 }))

      const marker = markerOf(messages)
      expect(marker.text).toMatch(/^\[Dropped: earlier messages, ~[\d,]+ tokens\]$/)
      expect(marker).toEqual(new OffloadedBlock({ text: marker.text, method: 'drop', tokens: expect.any(Number) }))
    })
  })

  describe('binary content archiving', () => {
    it('archives image content from tool results', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-img',
              status: 'success',
              content: [new ImageBlock({ format: 'png', source: { bytes: imageBytes } })],
            }),
          ],
        }),
      ]
      await archiveAll(archive, messages)
      const strategy = Offload.drop('toolResults')
      const context = makeContext(messages, { archive })

      const acted = await strategy.apply(context)

      expect(acted).toBe(true)
      const keys = await archive.list()
      expect(keys.length).toBe(1)

      const retrieved = await archive.retrieve(keys[0]!)
      expect(retrieved).not.toBeNull()
      const data = retrieved!.data as { image: { format: string; source: { bytes: string } } }
      expect(data.image.format).toBe('png')
      expect(data.image.source.bytes).toBeDefined()
    })

    it('archives each block independently when mixed content', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const imageBytes = new Uint8Array([0xff, 0xd8])
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-mixed',
              status: 'success',
              content: [
                new TextBlock('description of image'),
                new ImageBlock({ format: 'jpeg', source: { bytes: imageBytes } }),
              ],
            }),
          ],
        }),
      ]
      await archiveAll(archive, messages)
      const strategy = Offload.drop('toolResults')
      const context = makeContext(messages, { archive })

      await strategy.apply(context)

      const keys = await archive.list()
      expect(keys.length).toBe(2)

      const entries = await Promise.all(keys.map((key) => archive.retrieve(key)))
      const textEntry = entries.find(
        (entry) => entry && typeof entry.data === 'object' && entry.data !== null && 'text' in entry.data
      )
      const imageEntry = entries.find(
        (entry) => entry && typeof entry.data === 'object' && entry.data !== null && 'image' in entry.data
      )

      expect(textEntry).not.toBeNull()
      expect((textEntry!.data as { text: string }).text).toBe('description of image')

      expect(imageEntry).not.toBeNull()
      expect((imageEntry!.data as { image: { format: string } }).image.format).toBe('jpeg')
    })
  })

  describe('eager archiving via storeMessage', () => {
    it('persists tool result content on message arrival', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const largeText = 'important data '.repeat(500)
      const message = makeToolResultMessage(largeText, 'call-1')

      await archive.storeMessage(message)

      const keys = await archive.list()
      // Large text is split out: a marker parent plus the raw text under a field ref (#4741).
      expect(keys).toHaveLength(2)
      const fieldKey = keys.find((key) => key.startsWith('fields/'))!
      expect((await archive.retrieve(fieldKey))!.data).toBe(largeText)
    })

    it('persists text blocks from assistant messages on arrival', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const assistantText = 'important analysis '.repeat(200)
      const message = new Message({ role: 'assistant', content: [new TextBlock(assistantText)] })

      await archive.storeMessage(message)

      const keys = await archive.list()
      expect(keys.length).toBe(1)
      const retrieved = await archive.retrieve(keys[0]!)
      expect((retrieved!.data as { text: string }).text).toBe(assistantText)
    })
  })

  describe('media restoration in retrieval', () => {
    it('restores image blocks as ImageBlock instances', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-img',
              status: 'success',
              content: [new ImageBlock({ format: 'png', source: { bytes: imageBytes } })],
            }),
          ],
        }),
      ]
      await archiveAll(archive, messages)

      const retrievalTool = createRetrievalTool(archive)
      const keys = await archive.list()
      const result = await invokeRetrievalTool(retrievalTool, { reference: keys[0]! })

      expect(result).toBeInstanceOf(ImageBlock)
      expect((result as ImageBlock).format).toBe('png')
    })

    it('returns text content normally (not treated as media)', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const messages = [makeToolResultMessage('hello world')]
      await archiveAll(archive, messages)

      const retrievalTool = createRetrievalTool(archive)
      const keys = await archive.list()
      const result = await invokeRetrievalTool(retrievalTool, { reference: keys[0]! })

      expect(result).toEqual(new TextBlock('hello world'))
    })

    it('restores document blocks as DocumentBlock instances', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const docData = { document: { format: 'pdf', source: { bytes: 'base64encodedcontent' } } }
      await archive.store('tool-doc', 0, new TextEncoder().encode(JSON.stringify(docData)))

      const retrievalTool = createRetrievalTool(archive)
      const keys = await archive.list()
      const result = await invokeRetrievalTool(retrievalTool, { reference: keys[0]! })

      expect(result).toBeInstanceOf(DocumentBlock)
      expect((result as DocumentBlock).format).toBe('pdf')
    })
  })

  describe('retrieval loop prevention', () => {
    it('does not offload retrieve_context tool results when archive is active', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const largeRetrievalResult = 'retrieved content '.repeat(1000)

      const messages = [
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ toolUseId: 'call-1', name: RETRIEVAL_TOOL_NAME, input: {} })],
        }),
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'call-1',
              status: 'success',
              content: [new TextBlock(largeRetrievalResult)],
            }),
          ],
        }),
      ]
      const strategy = Offload.truncate('toolResults')
      const context = makeContext(messages, { archive })

      const acted = await strategy.apply(context)

      expect(acted).toBe(false)
      const block = messages[1]!.content[0] as ToolResultBlock
      const text = (block.content[0] as TextBlock).text
      expect(text).toBe(largeRetrievalResult)
    })

    it('offloads retrieve_context results when no archive (archive not configured)', async () => {
      const largeRetrievalResult = 'retrieved content '.repeat(1000)

      const messages = [
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ toolUseId: 'call-1', name: RETRIEVAL_TOOL_NAME, input: {} })],
        }),
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'call-1',
              status: 'success',
              content: [new TextBlock(largeRetrievalResult)],
            }),
          ],
        }),
      ]
      const strategy = Offload.truncate('toolResults')
      const context = makeContext(messages)

      const acted = await strategy.apply(context)

      expect(acted).toBe(true)
    })
  })
})
