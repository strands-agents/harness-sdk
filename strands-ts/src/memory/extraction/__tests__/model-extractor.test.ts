import { describe, it, expect, vi } from 'vitest'
import { ModelExtractor } from '../model-extractor.js'
import { MockMessageModel } from '../../../__fixtures__/mock-message-model.js'
import { createAuxiliaryInvocationContext, InvocationContextImpl } from '../../../agent/invocation-context.js'
import { Tracer } from '../../../telemetry/tracer.js'
import type { Model } from '../../../models/model.js'
import type { MessageData } from '../../../types/messages.js'

function userTurn(text: string): MessageData {
  return { role: 'user', content: [{ text }] }
}

describe('ModelExtractor', () => {
  it('parses a JSON array of entries from the model response', async () => {
    const model = new MockMessageModel()
    model.addTurn({
      type: 'textBlock',
      text: '[{"content": "User prefers dark mode"}, {"content": "Lives in Berlin"}]',
    })

    const extractor = new ModelExtractor({ model: model as unknown as Model })
    const entries = await extractor.extract([userTurn('I like dark mode and live in Berlin')])

    expect(entries).toEqual([{ content: 'User prefers dark mode' }, { content: 'Lives in Berlin' }])
  })

  it('extracts a JSON array even when wrapped in prose or a code fence', async () => {
    const model = new MockMessageModel()
    model.addTurn({
      type: 'textBlock',
      text: 'Here are the facts:\n```json\n[{"content": "fact"}]\n```\nHope that helps.',
    })

    const extractor = new ModelExtractor({ model: model as unknown as Model })
    const entries = await extractor.extract([userTurn('something')])

    expect(entries).toEqual([{ content: 'fact' }])
  })

  describe('reasoning content', () => {
    it('parses the answer without JSON examples from reasoning', async () => {
      const model = new MockMessageModel().addTurn([
        { type: 'reasoningBlock', text: 'Return [{"content": "fact1"}, ...]. The user prefers dark mode.' },
        { type: 'textBlock', text: '```json\n[{"content": "User prefers dark mode"}]\n```' },
      ])

      const entries = await new ModelExtractor({ model }).extract([userTurn('I prefer dark mode')])

      expect(entries).toEqual([{ content: 'User prefers dark mode' }])
    })

    it('joins text blocks separated by reasoning', async () => {
      const model = new MockMessageModel().addTurn([
        { type: 'textBlock', text: '[{"content": "User ' },
        { type: 'reasoningBlock', text: 'Keep this as one entry, not [].' },
        { type: 'textBlock', text: 'prefers dark mode"}]' },
      ])

      const entries = await new ModelExtractor({ model }).extract([userTurn('I prefer dark mode')])

      expect(entries).toEqual([{ content: 'User prefers dark mode' }])
    })

    it('returns no entries when only reasoning contains JSON', async () => {
      const model = new MockMessageModel().addTurn({
        type: 'reasoningBlock',
        text: '[{"content": "An unconfirmed fact"}]',
      })

      const entries = await new ModelExtractor({ model }).extract([userTurn('Hello')])

      expect(entries).toEqual([])
    })
  })

  it('preserves entry metadata', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: '[{"content": "fact", "metadata": {"topic": "pref"}}]' })

    const extractor = new ModelExtractor({ model: model as unknown as Model })
    const entries = await extractor.extract([userTurn('x')])

    expect(entries).toEqual([{ content: 'fact', metadata: { topic: 'pref' } }])
  })

  it('returns no entries on malformed JSON without throwing', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: 'not json at all' })

    const extractor = new ModelExtractor({ model: model as unknown as Model })
    const entries = await extractor.extract([userTurn('x')])

    expect(entries).toEqual([])
  })

  it('drops entries without a string content and empty strings', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: '[{"content": "keep"}, {"content": ""}, {"foo": "bar"}, "loose"]' })

    const extractor = new ModelExtractor({ model: model as unknown as Model })
    const entries = await extractor.extract([userTurn('x')])

    expect(entries).toEqual([{ content: 'keep' }])
  })

  it('returns [] for an empty message batch without calling the model', async () => {
    const model = new MockMessageModel()
    const extractor = new ModelExtractor({ model: model as unknown as Model })

    const entries = await extractor.extract([])

    expect(entries).toEqual([])
    expect(model.callCount).toBe(0)
  })

  it('appends the output format to the default system prompt', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: '[]' })
    const streamSpy = vi.spyOn(model, 'streamAggregated')

    await new ModelExtractor({ model: model as unknown as Model }).extract([userTurn('x')])

    const systemPrompt = streamSpy.mock.calls[0]![1]!.systemPrompt as string
    expect(systemPrompt.startsWith('You extract durable facts')).toBe(true)
    expect(systemPrompt).toContain('Return ONLY a JSON array of objects, each: {"content": string}.')
  })

  it('keeps the output format when a custom systemPrompt replaces the default', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: '[{"content": "Prefers aisle seats"}]' })
    const streamSpy = vi.spyOn(model, 'streamAggregated')

    const extractor = new ModelExtractor({
      model: model as unknown as Model,
      systemPrompt: 'Extract user preferences.',
    })
    const entries = await extractor.extract([userTurn('I like aisle seats')])

    const systemPrompt = streamSpy.mock.calls[0]![1]!.systemPrompt as string
    expect(systemPrompt.startsWith('Extract user preferences.\n\n')).toBe(true)
    expect(systemPrompt).not.toContain('You extract durable facts')
    expect(systemPrompt).toContain('Return ONLY a JSON array of objects, each: {"content": string}.')
    expect(entries).toEqual([{ content: 'Prefers aisle seats' }])
  })

  it('falls back to the default model from context when none configured', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: '[{"content": "fact"}]' })

    const extractor = new ModelExtractor()
    const entries = await extractor.extract([userTurn('x')], { defaultModel: model as unknown as Model })

    expect(entries).toEqual([{ content: 'fact' }])
  })

  it('throws when no model is configured and no default is provided', async () => {
    const extractor = new ModelExtractor()
    await expect(extractor.extract([userTurn('x')])).rejects.toThrow('no model configured')
  })

  it('wraps the model call in a model-invoke span when a tracer is supplied', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: '[{"content": "fact"}]' })
    const startSpy = vi.spyOn(Tracer.prototype, 'startModelInvokeSpan')
    const endSpy = vi.spyOn(Tracer.prototype, 'endModelInvokeSpan')

    const extractor = new ModelExtractor({ model: model as unknown as Model })
    await extractor.extract([userTurn('x')], { tracer: new Tracer() })

    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(endSpy).toHaveBeenCalledTimes(1)
    expect(endSpy.mock.calls[0]![1]?.error).toBeUndefined()
    expect(endSpy.mock.calls[0]![1]?.output).toBeDefined()

    startSpy.mockRestore()
    endSpy.mockRestore()
  })

  it('tags its model-invoke span with the auxiliary source', async () => {
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: '[]' })
    const span = { setAttribute: vi.fn() }
    const startSpy = vi.spyOn(Tracer.prototype, 'startModelInvokeSpan').mockReturnValue(span as never)
    const endSpy = vi.spyOn(Tracer.prototype, 'endModelInvokeSpan').mockImplementation(() => {})
    const invocationContext = createAuxiliaryInvocationContext(new InvocationContextImpl(), 'extraction')!

    try {
      await new ModelExtractor({ model }).extract([userTurn('x')], { tracer: new Tracer(), invocationContext })
    } finally {
      startSpy.mockRestore()
      endSpy.mockRestore()
    }

    expect(span.setAttribute).toHaveBeenCalledWith('strands.auxiliary.source', 'extraction')
  })

  it('extracts without a tracer in context (standalone use)', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: '[{"content": "fact"}]' })

    const extractor = new ModelExtractor({ model: model as unknown as Model })
    // No context at all -> the optional span calls no-op.
    const entries = await extractor.extract([userTurn('x')])

    expect(entries).toEqual([{ content: 'fact' }])
  })

  it('ends the model-invoke span with an error when the model throws', async () => {
    const failing = {
      streamAggregated: () => {
        throw new Error('model down')
      },
    }
    const endSpy = vi.spyOn(Tracer.prototype, 'endModelInvokeSpan')

    const extractor = new ModelExtractor({ model: failing as unknown as Model })
    await expect(extractor.extract([userTurn('x')], { tracer: new Tracer() })).rejects.toThrow('model down')

    expect(endSpy).toHaveBeenCalledTimes(1)
    expect(endSpy.mock.calls[0]![1]?.error).toBeInstanceOf(Error)

    endSpy.mockRestore()
  })

  describe('request limits', () => {
    it('adds the extraction usage to the request total even when the request limit is used up', async () => {
      const model = new MockMessageModel().addTurn(
        { type: 'textBlock', text: '[{"content": "fact"}]' },
        { usage: { inputTokens: 4, outputTokens: 5, totalTokens: 9 } }
      )
      const extractor = new ModelExtractor({ model: model as unknown as Model })
      const invocationContext = new InvocationContextImpl({ turns: 1 })
      invocationContext.usage.turnsTaken = 5

      const entries = await extractor.extract([userTurn('x')], { invocationContext })

      expect(entries).toEqual([{ content: 'fact' }])
      expect(invocationContext.usage).toEqual({ turnsTaken: 5, inputTokens: 4, outputTokens: 5, totalTokens: 9 })
    })
  })
})
