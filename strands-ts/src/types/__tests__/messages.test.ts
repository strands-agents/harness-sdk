import { describe, expect, test, it, vi } from 'vitest'
import {
  Message,
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
  ReasoningBlock,
  CachePointBlock,
  GuardContentBlock,
  JsonBlock,
  InjectedBlock,
  SummaryBlock,
  type SummaryBlockData,
  ServerToolBlock,
  ToolReferenceBlock,
  UnknownBlock,
  contentBlockFromData,
  toolResultContentFromData,
  contentBlockFromSavedData,
  generateTrackingId,
  type MessageData,
  type SystemPromptData,
  systemPromptFromData,
  systemPromptToData,
  OffloadedBlock,
} from '../messages.js'
import { AudioBlock, ImageBlock, VideoBlock, DocumentBlock, encodeBase64 } from '../media.js'
import { CitationsBlock } from '../citations.js'
import { anyTrackingId } from '../../__fixtures__/message-helpers.js'
import { isOffloaded } from '../../context-manager/placeholder.js'
import { logger } from '../../logging/logger.js'

describe('Message', () => {
  test('creates message with role and content', () => {
    const content = [new TextBlock('test')]
    const message = new Message({ role: 'user', content })

    expect(message).toEqual({
      type: 'message',
      role: 'user',
      content,
      trackingId: anyTrackingId,
    })
  })
})

describe('Message metadata', () => {
  test('creates message without metadata', () => {
    const message = new Message({ role: 'user', content: [new TextBlock('test')] })
    expect(message.metadata).toBeUndefined()
  })

  test('creates message with metadata', () => {
    const metadata = {
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      metrics: { latencyMs: 100 },
    }
    const message = new Message({ role: 'assistant', content: [new TextBlock('hello')], metadata })
    expect(message.metadata).toStrictEqual(metadata)
  })

  test('creates message with custom metadata', () => {
    const metadata = {
      custom: { source: 'summarization', originalTurns: [5, 6, 7] },
    }
    const message = new Message({ role: 'assistant', content: [new TextBlock('summary')], metadata })
    expect(message.metadata).toStrictEqual(metadata)
  })

  test('toJSON includes metadata when present', () => {
    const metadata = {
      usage: { inputTokens: 42, outputTokens: 10, totalTokens: 52 },
      metrics: { latencyMs: 200 },
    }
    const message = new Message({ role: 'assistant', content: [new TextBlock('test')], metadata })
    const json = message.toJSON()
    expect(json.metadata).toStrictEqual(metadata)
  })

  test('toJSON omits metadata when not present', () => {
    const message = new Message({ role: 'user', content: [new TextBlock('test')] })
    const json = message.toJSON()
    expect('metadata' in json).toBe(false)
  })

  test('fromMessageData preserves metadata', () => {
    const data: MessageData = {
      role: 'assistant',
      content: [{ text: 'hello' }],
      metadata: {
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        metrics: { latencyMs: 100 },
      },
    }
    const message = Message.fromMessageData(data)
    expect(message.metadata).toStrictEqual(data.metadata)
  })

  test('fromMessageData works without metadata', () => {
    const data: MessageData = {
      role: 'user',
      content: [{ text: 'hello' }],
    }
    const message = Message.fromMessageData(data)
    expect(message.metadata).toBeUndefined()
  })

  test('round-trips metadata through toJSON/fromJSON', () => {
    const metadata = {
      usage: { inputTokens: 42, outputTokens: 10, totalTokens: 52 },
      metrics: { latencyMs: 200 },
      custom: { source: 'test' },
    }
    const original = new Message({ role: 'assistant', content: [new TextBlock('test')], metadata })
    const restored = Message.fromJSON(original.toJSON())
    expect(restored.metadata).toStrictEqual(metadata)
  })

  test('round-trips metadata through JSON.stringify/parse', () => {
    const metadata = {
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }
    const original = new Message({ role: 'assistant', content: [new TextBlock('test')], metadata })
    const jsonString = JSON.stringify(original)
    const restored = Message.fromJSON(JSON.parse(jsonString))
    expect(restored.metadata).toStrictEqual(metadata)
  })
})

describe('Message id', () => {
  test('constructor mints a UUID tracking id by default', () => {
    const message = new Message({ role: 'user', content: [new TextBlock('test')] })
    expect(message.trackingId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  test('two messages get distinct tracking ids', () => {
    const a = new Message({ role: 'user', content: [new TextBlock('test')] })
    const b = new Message({ role: 'user', content: [new TextBlock('test')] })
    expect(a.trackingId).not.toBe(b.trackingId)
  })

  test('constructor preserves an explicit id', () => {
    const message = new Message({ role: 'user', content: [new TextBlock('test')], trackingId: 'abc123' })
    expect(message.trackingId).toBe('abc123')
  })

  test('constructor mints when given an empty-string id', () => {
    // An empty id cannot serve as a durable key, so it is treated as absent and replaced.
    const message = new Message({ role: 'user', content: [new TextBlock('test')], trackingId: '' })
    expect(message.trackingId).toBeTruthy()
  })

  test('generateTrackingId produces unique strings', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => generateTrackingId()))
    expect(ids.size).toBe(1000)
  })

  test('toJSON includes the tracking id', () => {
    const message = new Message({ role: 'assistant', content: [new TextBlock('test')], trackingId: 'abc123' })
    expect(message.toJSON().trackingId).toBe('abc123')
  })

  test('fromMessageData preserves id', () => {
    const data: MessageData = { role: 'assistant', content: [{ text: 'hello' }], trackingId: 'abc123' }
    expect(Message.fromMessageData(data).trackingId).toBe('abc123')
  })

  test('fromMessageData backfills a tracking id when serialized data omits it', () => {
    const data: MessageData = { role: 'assistant', content: [{ text: 'hello' }] }
    expect(Message.fromMessageData(data).trackingId).toBeTruthy()
  })

  test('round-trips id through toJSON/fromJSON', () => {
    const original = new Message({ role: 'assistant', content: [new TextBlock('test')], trackingId: 'durable-1' })
    expect(Message.fromJSON(original.toJSON()).trackingId).toBe('durable-1')
  })

  test('clone preserves id', () => {
    const original = new Message({ role: 'assistant', content: [new TextBlock('test')], trackingId: 'durable-1' })
    expect(original.clone().trackingId).toBe('durable-1')
  })
})

describe('TextBlock', () => {
  test('creates text block with text', () => {
    const block = new TextBlock('hello')

    expect(block).toEqual({
      type: 'textBlock',
      text: 'hello',
    })
  })
})

describe('OffloadedBlock', () => {
  test('is a text block that carries what it stands in for and serializes it beside the text', () => {
    const block = new OffloadedBlock({ text: '[Dropped] [ref: tu-1]', method: 'drop', ref: 'tu-1' })

    expect(block).toEqual({ type: 'textBlock', text: '[Dropped] [ref: tu-1]', method: 'drop', ref: 'tu-1' })
    expect(block).toBeInstanceOf(TextBlock)
    expect(block.toJSON()).toEqual({
      text: '[Dropped] [ref: tu-1]',
      offloaded: { method: 'drop', ref: 'tu-1' },
    })
    expect(contentBlockFromData(block.toJSON())).toStrictEqual(block)
  })

  test('omits a ref and token count it was not given', () => {
    const block = new OffloadedBlock({ text: '[Dropped]', method: 'drop' })

    expect(block).toEqual({ type: 'textBlock', text: '[Dropped]', method: 'drop' })
    expect(block.toJSON()).toEqual({ text: '[Dropped]', offloaded: { method: 'drop' } })
  })

  test('a plain text block carries and serializes no offloaded field', () => {
    const block = new TextBlock('hello')

    expect(block).toEqual({ type: 'textBlock', text: 'hello' })
    expect(block.toJSON()).toEqual({ text: 'hello' })
    expect(isOffloaded(block)).toBe(false)
    expect(contentBlockFromData(block.toJSON())).not.toBeInstanceOf(OffloadedBlock)
  })

  test('passes a live instance through unchanged, at top level and inside a tool result', () => {
    const block = new OffloadedBlock({ text: '[Dropped] [ref: tu-1]', method: 'drop', ref: 'tu-1', tokens: 42 })

    expect(contentBlockFromData(block)).toBe(block)
    expect(toolResultContentFromData(block)).toBe(block)
  })

  test('round-trips through message data at top level and inside a tool result', () => {
    const message = new Message({
      role: 'user',
      content: [
        new OffloadedBlock({ text: '[Dropped] [ref: msg-1_0]', method: 'drop', ref: 'msg-1_0' }),
        new ToolResultBlock({
          toolUseId: 'tu-1',
          status: 'success',
          content: [new OffloadedBlock({ text: 'row-1 [ref: tu-1]', method: 'truncate', ref: 'tu-1' })],
        }),
      ],
      trackingId: 'msg-1',
    })

    const data = JSON.parse(JSON.stringify(message)) as MessageData

    expect(data.content).toEqual([
      { text: '[Dropped] [ref: msg-1_0]', offloaded: { method: 'drop', ref: 'msg-1_0' } },
      {
        toolResult: {
          toolUseId: 'tu-1',
          status: 'success',
          content: [{ text: 'row-1 [ref: tu-1]', offloaded: { method: 'truncate', ref: 'tu-1' } }],
        },
      },
    ])
    expect(Message.fromMessageData(data)).toStrictEqual(message)
  })
})

describe('copies with other content', () => {
  test('Message.with replaces content, keeping role, tracking id, and metadata', () => {
    const metadata = { custom: { pinned: true } }
    const message = new Message({ role: 'user', content: [new TextBlock('a')], trackingId: 'm1', metadata })

    const copy = message.with({ content: [new TextBlock('b')] })

    expect(copy).toEqual(new Message({ role: 'user', content: [new TextBlock('b')], trackingId: 'm1', metadata }))
    expect(message.content).toEqual([new TextBlock('a')])
  })

  test('Message.with replaces metadata, keeping role, content, and tracking id', () => {
    const message = new Message({ role: 'user', content: [new TextBlock('a')], trackingId: 'm1' })

    const copy = message.with({ metadata: { custom: { pinned: true } } })

    expect(copy).toEqual(
      new Message({
        role: 'user',
        content: [new TextBlock('a')],
        trackingId: 'm1',
        metadata: { custom: { pinned: true } },
      })
    )
    expect(message.metadata).toBeUndefined()
  })

  test('Message.with keeps a field set to undefined', () => {
    const metadata = { custom: { pinned: true } }
    const message = new Message({ role: 'user', content: [new TextBlock('a')], trackingId: 'm1', metadata })

    expect(message.with({ content: undefined, metadata: undefined } as never)).toEqual(message)
  })

  test('ToolResultBlock.with replaces content, keeping tool use id, status, and error', () => {
    const error = new Error('boom')
    const block = new ToolResultBlock({ toolUseId: 't', status: 'error', content: [new TextBlock('a')], error })

    expect(block.with({ content: [new TextBlock('b')] })).toEqual(
      new ToolResultBlock({ toolUseId: 't', status: 'error', content: [new TextBlock('b')], error })
    )
  })
})

describe('ToolUseBlock', () => {
  test('creates tool use block', () => {
    const block = new ToolUseBlock({
      name: 'test-tool',
      toolUseId: '123',
      input: { param: 'value' },
    })

    expect(block).toEqual({
      type: 'toolUseBlock',
      name: 'test-tool',
      toolUseId: '123',
      input: { param: 'value' },
    })
  })
})

describe('ToolResultBlock', () => {
  test('creates tool result block', () => {
    const block = new ToolResultBlock({
      toolUseId: '123',
      status: 'success',
      content: [new TextBlock('result')],
    })

    expect(block).toEqual({
      type: 'toolResultBlock',
      toolUseId: '123',
      status: 'success',
      content: [new TextBlock('result')],
    })
  })
})

describe('ReasoningBlock', () => {
  test('creates reasoning block with text', () => {
    const block = new ReasoningBlock({ text: 'thinking...' })

    expect(block).toEqual({
      type: 'reasoningBlock',
      text: 'thinking...',
    })
  })
})

describe('CachePointBlock', () => {
  test('creates cache point block', () => {
    const block = new CachePointBlock({ cacheType: 'default' })

    expect(block).toEqual({
      type: 'cachePointBlock',
      cacheType: 'default',
    })
  })

  test('creates cache point block with ttl', () => {
    const block = new CachePointBlock({ cacheType: 'default', ttl: '1h' })

    expect(block).toEqual({
      type: 'cachePointBlock',
      cacheType: 'default',
      ttl: '1h',
    })
  })

  test('serializes ttl in toJSON', () => {
    const block = new CachePointBlock({ cacheType: 'default', ttl: '5m' })

    expect(block.toJSON()).toEqual({
      cachePoint: { cacheType: 'default', ttl: '5m' },
    })
  })

  test('omits ttl in toJSON when not set', () => {
    const block = new CachePointBlock({ cacheType: 'default' })

    expect(block.toJSON()).toEqual({
      cachePoint: { cacheType: 'default' },
    })
  })

  test('roundtrips ttl via fromJSON', () => {
    const block = CachePointBlock.fromJSON({ cachePoint: { cacheType: 'default', ttl: '1h' } })

    expect(block).toEqual({
      type: 'cachePointBlock',
      cacheType: 'default',
      ttl: '1h',
    })
  })
})

describe('SummaryBlock', () => {
  test('roundtrips through toJSON and contentBlockFromData', () => {
    const block = new SummaryBlock({ provider: 'anthropic', signature: 'sig', text: 'summary' })

    expect(block.toJSON()).toEqual({ summary: { provider: 'anthropic', signature: 'sig', text: 'summary' } })
    expect(contentBlockFromData(block.toJSON())).toEqual(block)
  })

  test('omits unset provider and signature in toJSON', () => {
    expect(new SummaryBlock({ text: 'summary' }).toJSON()).toEqual({ summary: { text: 'summary' } })
  })

  test('drops a null signature written by the Python SDK', () => {
    const data = { summary: { provider: 'anthropic', signature: null, text: 'summary' } }

    const block = contentBlockFromData(data as unknown as { summary: SummaryBlockData }) as SummaryBlock

    expect(block.signature).toBeUndefined()
    expect(block.toJSON()).toEqual({ summary: { provider: 'anthropic', text: 'summary' } })
  })
})

describe('ServerToolBlock', () => {
  test('roundtrips through toJSON and contentBlockFromData', () => {
    const providerData = {
      provider: 'anthropic',
      modelId: 'claude-haiku-4-5',
      data: { type: 'tool_search_tool_result', tool_use_id: 'srvtoolu_1' },
    }
    const block = new ServerToolBlock({ loadedTools: ['get_weather'], providerData })

    expect(block.toJSON()).toEqual({ serverTool: { loadedTools: ['get_weather'], providerData } })
    expect(contentBlockFromData(block.toJSON())).toEqual(block)
  })

  test('keeps an empty loadedTools in toJSON', () => {
    expect(
      new ServerToolBlock({
        loadedTools: [],
        providerData: { provider: 'openai_responses', modelId: 'gpt-5.4', data: { type: 'tool_search_call' } },
      }).toJSON()
    ).toEqual({
      serverTool: {
        loadedTools: [],
        providerData: { provider: 'openai_responses', modelId: 'gpt-5.4', data: { type: 'tool_search_call' } },
      },
    })
  })
})

describe('JsonBlock', () => {
  test('creates json block', () => {
    const block = new JsonBlock({ json: { key: 'value' } })

    expect(block).toEqual({
      type: 'jsonBlock',
      json: { key: 'value' },
    })
  })
})

describe('InjectedBlock', () => {
  test('creates injected block with text', () => {
    const block = new InjectedBlock({ text: 'reminder', source: 'test' })

    expect(block).toEqual({
      type: 'injectedBlock',
      injected: { text: 'reminder', source: 'test' },
    })
  })
})

describe('ToolReferenceBlock', () => {
  test('roundtrips inside a tool result through toJSON and Message.fromJSON', () => {
    const message = new Message({
      role: 'user',
      content: [
        new ToolResultBlock({
          toolUseId: 'tool-1',
          status: 'success',
          content: [new ToolReferenceBlock({ name: 'shell' })],
        }),
      ],
    })

    const restored = Message.fromJSON(JSON.parse(JSON.stringify(message)))

    expect(message.toJSON().content[0]).toEqual({
      toolResult: {
        toolUseId: 'tool-1',
        status: 'success',
        content: [{ toolReference: { name: 'shell' } }],
      },
    })
    expect(restored).toEqual(message)
  })

  test('is converted by toolResultContentFromData', () => {
    expect(toolResultContentFromData({ toolReference: { name: 'shell' } })).toEqual(
      new ToolReferenceBlock({ name: 'shell' })
    )
  })
})

describe('UnknownBlock', () => {
  test('creates unknown block holding the raw data', () => {
    const block = new UnknownBlock({ futureBlock: { value: 1 } })

    expect(block).toEqual({
      type: 'unknownBlock',
      data: { futureBlock: { value: 1 } },
    })
  })
})

describe('Message.fromMessageData', () => {
  it('converts text block data to TextBlock', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [{ text: 'hello world' }],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toEqual(new TextBlock('hello world'))
  })

  it('converts tool use block data to ToolUseBlock', () => {
    const messageData: MessageData = {
      role: 'assistant',
      content: [
        {
          toolUse: {
            toolUseId: 'tool-123',
            name: 'test-tool',
            input: { key: 'value' },
          },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toBeInstanceOf(ToolUseBlock)
    expect(message.content[0]!.type).toBe('toolUseBlock')
  })

  it('converts tool result block data to ToolResultBlock with text content', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [
        {
          toolResult: {
            toolUseId: 'tool-123',
            status: 'success',
            content: [{ text: 'result text' }],
          },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toBeInstanceOf(ToolResultBlock)
    const toolResultBlock = message.content[0] as ToolResultBlock
    expect(toolResultBlock.content).toHaveLength(1)
    expect(toolResultBlock.content[0]).toBeInstanceOf(TextBlock)
  })

  it('converts tool result block data to ToolResultBlock with json content', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [
        {
          toolResult: {
            toolUseId: 'tool-123',
            status: 'success',
            content: [{ json: { result: 'value' } }],
          },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    const toolResultBlock = message.content[0] as ToolResultBlock
    expect(toolResultBlock.content).toHaveLength(1)
    expect(toolResultBlock.content[0]).toBeInstanceOf(JsonBlock)
  })

  it('converts reasoning block data to ReasoningBlock', () => {
    const messageData: MessageData = {
      role: 'assistant',
      content: [
        {
          reasoning: { text: 'thinking about it...' },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toBeInstanceOf(ReasoningBlock)
    expect(message.content[0]!.type).toBe('reasoningBlock')
  })

  it('converts cache point block data to CachePointBlock', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [
        {
          cachePoint: { cacheType: 'default' },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toBeInstanceOf(CachePointBlock)
    expect(message.content[0]!.type).toBe('cachePointBlock')
  })

  it('converts guard content block data to GuardContentBlock', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [
        {
          guardContent: {
            text: {
              text: 'guard this content',
              qualifiers: ['guard_content'],
            },
          },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]!.type).toBe('guardContentBlock')
  })

  it('converts injected block data to InjectedBlock', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [{ text: 'Refactor the tokenizer.' }, { injected: { text: 'reminder', source: 'test' } }],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toEqual([
      new TextBlock('Refactor the tokenizer.'),
      new InjectedBlock({ text: 'reminder', source: 'test' }),
    ])
  })

  it('keeps an InjectedBlock passed inside message data an InjectedBlock', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [new TextBlock('Refactor the tokenizer.'), new InjectedBlock({ text: 'reminder', source: 'test' })],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toEqual([
      new TextBlock('Refactor the tokenizer.'),
      new InjectedBlock({ text: 'reminder', source: 'test' }),
    ])
  })

  it('converts audio block data to AudioBlock', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [
        {
          audio: {
            format: 'mp3',
            source: { bytes: new Uint8Array([1, 2, 3]) },
          },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toEqual([
      new AudioBlock({
        format: 'mp3',
        source: { bytes: new Uint8Array([1, 2, 3]) },
      }),
    ])
  })

  it('converts image block data to ImageBlock', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [
        {
          image: {
            format: 'jpeg',
            source: { bytes: new Uint8Array([1, 2, 3]) },
          },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toBeInstanceOf(ImageBlock)
    expect(message.content[0]!.type).toBe('imageBlock')
  })

  it('converts video block data to VideoBlock', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [
        {
          video: {
            format: 'mp4',
            source: { bytes: new Uint8Array([1, 2, 3]) },
          },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toBeInstanceOf(VideoBlock)
    expect(message.content[0]!.type).toBe('videoBlock')
  })

  it('converts document block data to DocumentBlock', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [
        {
          document: {
            name: 'test.pdf',
            format: 'pdf',
            source: { bytes: new Uint8Array([1, 2, 3]) },
          },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toBeInstanceOf(DocumentBlock)
    expect(message.content[0]!.type).toBe('documentBlock')
  })

  it('converts citations content block data to CitationsBlock', () => {
    const messageData: MessageData = {
      role: 'assistant',
      content: [
        {
          citations: {
            citations: [
              {
                location: { type: 'documentChar', documentIndex: 0, start: 10, end: 50 },
                source: 'doc-0',
                sourceContent: [{ text: 'source text' }],
                title: 'Test Doc',
              },
            ],
            content: [{ text: 'generated text' }],
          },
        },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toBeInstanceOf(CitationsBlock)
    expect(message.content[0]!.type).toBe('citationsBlock')
  })

  it('converts multiple content blocks', () => {
    const messageData: MessageData = {
      role: 'user',
      content: [
        { text: 'first block' },
        { image: { format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } } },
        { text: 'second block' },
      ],
    }
    const message = Message.fromMessageData(messageData)
    expect(message.content).toHaveLength(3)
    expect(message.content[0]).toBeInstanceOf(TextBlock)
    expect(message.content[1]).toBeInstanceOf(ImageBlock)
    expect(message.content[2]).toBeInstanceOf(TextBlock)
  })

  it('throws error for unknown content block type', () => {
    const messageData = {
      role: 'user',
      content: [{ unknownType: { data: 'value' } }],
    } as unknown as MessageData
    expect(() => Message.fromMessageData(messageData)).toThrow('Unknown ContentBlockData type')
  })
})

describe('restoring saved data with an unknown content block type', () => {
  const savedData = {
    role: 'assistant',
    content: [{ text: 'Hello' }, { futureBlock: { nested: { a: 1 }, items: [1, 'two', null] } }],
    trackingId: 'durable-1',
  } as unknown as MessageData

  it('contentBlockFromSavedData keeps it as an UnknownBlock and warns', () => {
    using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    const block = contentBlockFromSavedData({ futureBlock: { value: 1 } } as never)

    expect(block).toEqual(new UnknownBlock({ futureBlock: { value: 1 } }))
    expect(warnSpy.mock.calls).toEqual([
      [
        'block_keys=<futureBlock> | unrecognized content block type | keeping it in history and leaving it out of model requests | if a newer sdk version saved it, upgrade to use it',
      ],
    ])
  })

  it('contentBlockFromSavedData keeps unknown content inside a tool result and serializes it back unchanged', () => {
    using _warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const saved = {
      toolResult: {
        toolUseId: 'tool-1',
        status: 'success',
        content: [{ text: 'loaded' }, { futureBlock: { name: 'shell' } }],
      },
    }

    const block = contentBlockFromSavedData(saved as never)

    expect(block).toEqual(
      new ToolResultBlock({
        toolUseId: 'tool-1',
        status: 'success',
        content: [new TextBlock('loaded'), new UnknownBlock({ futureBlock: { name: 'shell' } })],
      })
    )
    expect(block.toJSON()).toStrictEqual(saved)
  })

  it('contentBlockFromData still throws on unknown content inside a tool result', () => {
    const data = { toolResult: { toolUseId: 'tool-1', status: 'success', content: [{ futureBlock: {} }] } }

    expect(() => contentBlockFromData(data as never)).toThrow('Unknown ToolResultContentData type')
  })

  it('ToolResultBlock.fromJSON keeps unknown content', () => {
    using _warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const data = { toolResult: { toolUseId: 'tool-1', status: 'success', content: [{ futureBlock: {} }] } }

    expect(ToolResultBlock.fromJSON(data as never).content).toEqual([new UnknownBlock({ futureBlock: {} })])
  })

  it('contentBlockFromSavedData converts known types as usual, without a warning', () => {
    using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    expect(contentBlockFromSavedData({ text: 'Hello' })).toEqual(new TextBlock('Hello'))
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('Message.fromJSON restores the message and serializes it back unchanged', () => {
    using _warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    const message = Message.fromJSON(savedData)

    expect(message.content).toEqual([
      new TextBlock('Hello'),
      new UnknownBlock({ futureBlock: { nested: { a: 1 }, items: [1, 'two', null] } }),
    ])
    expect(message.toJSON()).toStrictEqual(savedData)
    expect(JSON.parse(JSON.stringify(message))).toStrictEqual(savedData)
  })

  it('Message.clone keeps the UnknownBlock without warning again', () => {
    using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const message = Message.fromJSON(savedData)
    warnSpy.mockClear()

    const copy = message.clone()

    expect(copy).toEqual(message)
    expect(copy.content[1]).not.toBe(message.content[1])
    expect(warnSpy).not.toHaveBeenCalled()
  })
})

describe('systemPromptFromData', () => {
  describe('when called with string', () => {
    it('returns the string unchanged', () => {
      const data: SystemPromptData = 'You are a helpful assistant'
      const result = systemPromptFromData(data)
      expect(result).toBe('You are a helpful assistant')
    })
  })

  describe('when called with TextBlockData', () => {
    it('converts to TextBlock', () => {
      const data: SystemPromptData = [{ text: 'System prompt text' }]
      const result = systemPromptFromData(data)
      expect(result).toEqual([new TextBlock('System prompt text')])
    })
  })

  describe('when called with CachePointBlockData', () => {
    it('converts to CachePointBlock', () => {
      const data: SystemPromptData = [{ text: 'prompt' }, { cachePoint: { cacheType: 'default' } }]
      const result = systemPromptFromData(data)
      expect(result).toEqual([new TextBlock('prompt'), new CachePointBlock({ cacheType: 'default' })])
    })
  })

  describe('when called with GuardContentBlockData', () => {
    it('converts to GuardContentBlock', () => {
      const data: SystemPromptData = [
        {
          guardContent: {
            text: {
              text: 'guard this content',
              qualifiers: ['guard_content'],
            },
          },
        },
      ]
      const result = systemPromptFromData(data)
      expect(result).toEqual([
        new GuardContentBlock({
          text: {
            text: 'guard this content',
            qualifiers: ['guard_content'],
          },
        }),
      ])
    })
  })

  describe('when called with mixed content blocks', () => {
    it('converts all block types correctly', () => {
      const data: SystemPromptData = [
        { text: 'First text block' },
        { cachePoint: { cacheType: 'default' } },
        { text: 'Second text block' },
        {
          guardContent: {
            text: {
              text: 'guard content',
              qualifiers: ['guard_content'],
            },
          },
        },
      ]
      const result = systemPromptFromData(data)
      expect(result).toEqual([
        new TextBlock('First text block'),
        new CachePointBlock({ cacheType: 'default' }),
        new TextBlock('Second text block'),
        new GuardContentBlock({
          text: {
            text: 'guard content',
            qualifiers: ['guard_content'],
          },
        }),
      ])
    })
  })

  describe('when called with empty array', () => {
    it('returns empty array', () => {
      const data: SystemPromptData = []
      const result = systemPromptFromData(data)
      expect(result).toEqual([])
    })
  })

  describe('when called with unknown block type', () => {
    it('throws error', () => {
      const data = [{ unknownType: { data: 'value' } }] as unknown as SystemPromptData
      expect(() => systemPromptFromData(data)).toThrow('Unknown SystemContentBlockData type')
    })
  })

  describe('when called with class instances', () => {
    it('returns them unchanged', () => {
      const systemPrompt = [new TextBlock('prompt'), new CachePointBlock({ cacheType: 'default' })]
      const result = systemPromptFromData(systemPrompt)
      expect(result).toEqual(systemPrompt)
    })
  })
})

describe('systemPromptToData', () => {
  describe('when called with string', () => {
    it('returns the string unchanged', () => {
      const prompt = 'You are a helpful assistant'
      const result = systemPromptToData(prompt)
      expect(result).toBe('You are a helpful assistant')
    })
  })

  describe('when called with TextBlock array', () => {
    it('converts to TextBlockData array', () => {
      const prompt = [new TextBlock('System prompt text')]
      const result = systemPromptToData(prompt)
      expect(result).toEqual([{ text: 'System prompt text' }])
    })
  })

  describe('when called with CachePointBlock array', () => {
    it('converts to CachePointBlockData array', () => {
      const prompt = [new TextBlock('prompt'), new CachePointBlock({ cacheType: 'default' })]
      const result = systemPromptToData(prompt)
      expect(result).toEqual([{ text: 'prompt' }, { cachePoint: { cacheType: 'default' } }])
    })
  })

  describe('when called with GuardContentBlock array', () => {
    it('converts to GuardContentBlockData array', () => {
      const prompt = [
        new GuardContentBlock({
          text: {
            text: 'guard this content',
            qualifiers: ['guard_content'],
          },
        }),
      ]
      const result = systemPromptToData(prompt)
      expect(result).toEqual([
        {
          guardContent: {
            text: {
              text: 'guard this content',
              qualifiers: ['guard_content'],
            },
          },
        },
      ])
    })
  })

  describe('when called with mixed content blocks', () => {
    it('converts all block types correctly', () => {
      const prompt = [
        new TextBlock('First text block'),
        new CachePointBlock({ cacheType: 'default' }),
        new TextBlock('Second text block'),
        new GuardContentBlock({
          text: {
            text: 'guard content',
            qualifiers: ['guard_content'],
          },
        }),
      ]
      const result = systemPromptToData(prompt)
      expect(result).toEqual([
        { text: 'First text block' },
        { cachePoint: { cacheType: 'default' } },
        { text: 'Second text block' },
        {
          guardContent: {
            text: {
              text: 'guard content',
              qualifiers: ['guard_content'],
            },
          },
        },
      ])
    })
  })

  describe('when called with empty array', () => {
    it('returns empty array', () => {
      const prompt: (TextBlock | CachePointBlock | GuardContentBlock)[] = []
      const result = systemPromptToData(prompt)
      expect(result).toEqual([])
    })
  })

  describe('round-trip conversion', () => {
    it('preserves data through toData/fromData cycle', () => {
      const original = [new TextBlock('prompt text'), new CachePointBlock({ cacheType: 'default' })]
      const data = systemPromptToData(original)
      const restored = systemPromptFromData(data)
      expect(restored).toEqual(original)
    })

    it('preserves string through toData/fromData cycle', () => {
      const original = 'Simple string prompt'
      const data = systemPromptToData(original)
      const restored = systemPromptFromData(data)
      expect(restored).toBe(original)
    })
  })
})

describe('toJSON/fromJSON round-trips', () => {
  // prettier-ignore
  const roundTripCases = [
    ['TextBlock',                              () => new TextBlock('Hello world')],
    ['ToolUseBlock without reasoningSignature',() => new ToolUseBlock({ name: 'test-tool', toolUseId: '123', input: { param: 'value' } })],
    ['ToolUseBlock with reasoningSignature',   () => new ToolUseBlock({ name: 'test-tool', toolUseId: '123', input: { param: 'value' }, reasoningSignature: 'sig123' })],
    ['ToolUseBlock with providerData',         () => new ToolUseBlock({ name: 'test-tool', toolUseId: '123', input: { param: 'value' }, providerData: { provider: 'openai_responses', modelId: 'gpt-5.4', data: { namespace: 'test-tool' } } })],
    ['ToolResultBlock with text content',      () => new ToolResultBlock({ toolUseId: '123', status: 'success', content: [new TextBlock('Result text')] })],
    ['ToolResultBlock with json content',      () => new ToolResultBlock({ toolUseId: '456', status: 'success', content: [new JsonBlock({ json: { result: 'data' } })] })],
    ['ToolResultBlock with error status',      () => new ToolResultBlock({ toolUseId: '789', status: 'error', content: [new TextBlock('Error message')] })],
    ['ReasoningBlock with text only',          () => new ReasoningBlock({ text: 'Thinking...' })],
    ['ReasoningBlock with signature',          () => new ReasoningBlock({ text: 'Thinking...', signature: 'sig123' })],
    ['ReasoningBlock with redactedContent',    () => new ReasoningBlock({ redactedContent: new Uint8Array([1, 2, 3]) })],
    ['CachePointBlock',                        () => new CachePointBlock({ cacheType: 'default' })],
    ['JsonBlock',                              () => new JsonBlock({ json: { key: 'value', nested: { a: 1 } } })],
    ['InjectedBlock',                          () => new InjectedBlock({ text: 'reminder', source: 'test' })],
    ['GuardContentBlock with text',            () => new GuardContentBlock({ text: { text: 'Guard this', qualifiers: ['guard_content'] } })],
    ['GuardContentBlock with image',           () => new GuardContentBlock({ image: { format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } } })],
    ['AudioBlock',                             () => new AudioBlock({ format: 'mp3', source: { bytes: new Uint8Array([1, 2, 3]) } })],
    ['Message with text content',              () => new Message({ role: 'user', content: [new TextBlock('Hello')] })],
    ['Message with multiple content blocks',   () => new Message({ role: 'assistant', content: [new TextBlock('Here is the result'), new ToolUseBlock({ name: 'test-tool', toolUseId: '123', input: { key: 'value' } })] })],
    ['Message with image content',             () => new Message({ role: 'user', content: [new TextBlock('Check this image'), new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } })] })],
    ['CitationsBlock',                         () => new CitationsBlock({ citations: [{ location: { type: 'documentChar', documentIndex: 0, start: 0, end: 10 }, source: 'doc-0', sourceContent: [{ text: 'source' }], title: 'Test' }], content: [{ text: 'generated' }] })],
    ['UnknownBlock',                           () => new UnknownBlock({ futureBlock: { nested: { a: 1 } } })],
  ] as const

  it.each(roundTripCases)('%s', (_name, createBlock) => {
    const original = createBlock()
    // Use duck-typing here
    const BlockClass = original.constructor as unknown as { fromJSON(json: unknown): unknown }
    const restored = BlockClass.fromJSON(original.toJSON())
    expect(restored).toEqual(original)
  })

  it('Message works with JSON.stringify', () => {
    const original = new Message({ role: 'user', content: [new TextBlock('Test')] })
    const jsonString = JSON.stringify(original)
    const restored = Message.fromJSON(JSON.parse(jsonString))
    expect(restored).toEqual(original)
  })
})

describe('fromJSON with serialized (base64 string) input', () => {
  it('ReasoningBlock.fromJSON accepts base64 string for redactedContent', () => {
    const originalBytes = new Uint8Array([1, 2, 3, 4, 5])
    const base64String = encodeBase64(originalBytes)
    const block = ReasoningBlock.fromJSON({
      reasoning: { redactedContent: base64String },
    })
    expect(block.redactedContent).toEqual(originalBytes)
  })

  it('GuardContentBlock.fromJSON accepts base64 string for image bytes', () => {
    const originalBytes = new Uint8Array([10, 20, 30])
    const base64String = encodeBase64(originalBytes)
    const block = GuardContentBlock.fromJSON({
      guardContent: {
        image: { format: 'png', source: { bytes: base64String } },
      },
    })
    expect(block.image?.source.bytes).toEqual(originalBytes)
  })
})

describe('toJSON format', () => {
  it('TextBlock returns unwrapped format', () => {
    const block = new TextBlock('Test')
    expect(block.toJSON()).toStrictEqual({ text: 'Test' })
  })

  it('JsonBlock returns unwrapped format', () => {
    const block = new JsonBlock({ json: { test: true } })
    expect(block.toJSON()).toStrictEqual({ json: { test: true } })
  })

  it('InjectedBlock returns wrapped format', () => {
    const block = new InjectedBlock({ text: 'reminder', source: 'test' })
    expect(block.toJSON()).toStrictEqual({ injected: { text: 'reminder', source: 'test' } })
  })

  it('ToolUseBlock omits undefined reasoningSignature', () => {
    const block = new ToolUseBlock({ name: 'test-tool', toolUseId: '123', input: {} })
    expect('reasoningSignature' in block.toJSON().toolUse).toBe(false)
  })

  it('ToolResultBlock does not serialize error field', () => {
    const block = new ToolResultBlock({
      toolUseId: '123',
      status: 'error',
      content: [new TextBlock('Error')],
      error: new Error('Test error'),
    })
    expect('error' in block.toJSON().toolResult).toBe(false)
  })

  it('ReasoningBlock encodes redactedContent as base64', () => {
    const block = new ReasoningBlock({ redactedContent: new Uint8Array([1, 2, 3]) })
    expect(typeof block.toJSON().reasoning.redactedContent).toBe('string')
  })

  it('ReasoningBlock omits undefined fields', () => {
    const block = new ReasoningBlock({ text: 'Test' })
    const json = block.toJSON()
    expect('signature' in json.reasoning).toBe(false)
    expect('redactedContent' in json.reasoning).toBe(false)
  })

  it('GuardContentBlock encodes image bytes as base64', () => {
    const block = new GuardContentBlock({
      image: { format: 'jpeg', source: { bytes: new Uint8Array([1, 2, 3]) } },
    })
    expect(typeof block.toJSON().guardContent.image?.source.bytes).toBe('string')
  })
})
