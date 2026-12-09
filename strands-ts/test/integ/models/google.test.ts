import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  Agent,
  DocumentBlock,
  ImageBlock,
  Message,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
  tool,
} from '@strands-agents/sdk'
import type { ModelStreamEvent } from '$/sdk/models/streaming.js'

import { collectIterator } from '$/sdk/__fixtures__/model-test-helpers.js'

import { gemini } from '../__fixtures__/model-providers.js'
import { loadFixture } from '../__fixtures__/test-helpers.js'
import yellowPngUrl from '../__resources__/yellow.png?url'
import letterPdfUrl from '../__resources__/letter.pdf?url'

/**
 * Gemini-specific integration tests.
 *
 * Tests for functionality covered by agent.test.ts (system prompts, conversation context,
 * media content, reasoning, basic agent usage) are intentionally omitted here to avoid duplication.
 * This file focuses on low-level model provider behavior specific to Gemini.
 */
describe.skipIf(gemini.skip)('GoogleModel Integration Tests', () => {
  describe('Streaming', () => {
    describe('Configuration', () => {
      it.concurrent('respects temperature configuration', async () => {
        const provider = gemini.createModel({
          params: { temperature: 0, maxOutputTokens: 1024 },
        })

        const messages: Message[] = [
          new Message({
            role: 'user',
            content: [new TextBlock('Say "hello world" exactly.')],
          }),
        ]

        const events1 = await collectIterator<ModelStreamEvent>(provider.stream(messages))
        const events2 = await collectIterator<ModelStreamEvent>(provider.stream(messages))

        let text1 = ''
        let text2 = ''

        for (const event of events1) {
          if (event.type === 'modelContentBlockDeltaEvent' && event.delta.type === 'textDelta') {
            text1 += event.delta.text
          }
        }

        for (const event of events2) {
          if (event.type === 'modelContentBlockDeltaEvent' && event.delta.type === 'textDelta') {
            text2 += event.delta.text
          }
        }

        expect(text1.length).toBeGreaterThan(0)
        expect(text2.length).toBeGreaterThan(0)
        expect(text1.toLowerCase()).toContain('hello')
        expect(text2.toLowerCase()).toContain('hello')
      })
    })

    describe('Error Handling', () => {
      it.concurrent('handles invalid model ID gracefully', async () => {
        const provider = gemini.createModel({
          modelId: 'invalid-model-id-that-does-not-exist-xyz',
        })

        const messages: Message[] = [
          new Message({
            role: 'user',
            content: [new TextBlock('Hello')],
          }),
        ]

        await expect(collectIterator(provider.stream(messages))).rejects.toThrow(/not found/i)
      })
    })

    describe('Content Block Lifecycle', () => {
      it.concurrent('emits complete content block lifecycle events', async () => {
        const provider = gemini.createModel({
          params: { maxOutputTokens: 1024 },
        })

        const messages: Message[] = [
          new Message({
            role: 'user',
            content: [new TextBlock('Say hello.')],
          }),
        ]

        const events = await collectIterator<ModelStreamEvent>(provider.stream(messages))

        const startEvents = events.filter((e) => e.type === 'modelContentBlockStartEvent')
        const deltaEvents = events.filter((e) => e.type === 'modelContentBlockDeltaEvent')
        const stopEvents = events.filter((e) => e.type === 'modelContentBlockStopEvent')

        expect(startEvents.length).toBeGreaterThan(0)
        expect(deltaEvents.length).toBeGreaterThan(0)
        expect(stopEvents.length).toBeGreaterThan(0)

        // Gemini may close the answer text and then emit a signature-only reasoning block, so check
        // that every delta falls inside an open block rather than assuming a single block.
        let blockOpen = false
        for (const event of events) {
          if (event.type === 'modelContentBlockStartEvent') {
            expect(blockOpen).toBe(false)
            blockOpen = true
          } else if (event.type === 'modelContentBlockDeltaEvent') {
            expect(blockOpen).toBe(true)
          } else if (event.type === 'modelContentBlockStopEvent') {
            expect(blockOpen).toBe(true)
            blockOpen = false
          }
        }
        expect(blockOpen).toBe(false)
      })
    })

    describe('Stop Reasons', () => {
      it.concurrent('returns endTurn stop reason for natural completion', async () => {
        const provider = gemini.createModel({
          params: { maxOutputTokens: 1024 },
        })

        const messages: Message[] = [
          new Message({
            role: 'user',
            content: [new TextBlock('Say hi.')],
          }),
        ]

        const events = await collectIterator<ModelStreamEvent>(provider.stream(messages))

        const messageStopEvent = events.find((e) => e.type === 'modelMessageStopEvent')
        expect(messageStopEvent).toBeDefined()
        expect(messageStopEvent?.stopReason).toBe('endTurn')
      })
    })

    describe('Usage Metadata', () => {
      it.concurrent('reports usage that satisfies the total invariant on a tool-using turn', async () => {
        const provider = gemini.createModel({ params: { maxOutputTokens: 100 } })

        const toolSpecs = [
          {
            name: 'get_weather',
            description: 'Get the current weather for a city',
            inputSchema: { type: 'object' as const, properties: { city: { type: 'string' as const } } },
          },
        ]
        const messages: Message[] = [
          new Message({ role: 'user', content: [new TextBlock('What is the weather in New York?')] }),
          new Message({
            role: 'assistant',
            content: [
              new ToolUseBlock({
                name: 'get_weather',
                toolUseId: 'weather-1',
                input: { city: 'New York' },
                // Gemini 3 rejects a function call it did not sign; this is Google's placeholder for injected calls.
                reasoningSignature: 'skip_thought_signature_validator',
              }),
            ],
          }),
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({ toolUseId: 'weather-1', status: 'success', content: [new TextBlock('sunny')] }),
            ],
          }),
        ]

        const events = await collectIterator<ModelStreamEvent>(provider.stream(messages, { toolSpecs }))

        const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
        const usage = metadataEvent?.usage
        expect(usage).toBeDefined()
        expect(usage!.inputTokens).toBeGreaterThan(0)
        expect(usage!.outputTokens).toBeGreaterThan(0)
        expect(usage!.totalTokens).toBe(usage!.inputTokens + usage!.outputTokens)
      })
    })
  })

  describe('Tool results', () => {
    it('reads images and documents a tool returns', async () => {
      const imageBytes = await loadFixture(yellowPngUrl)
      const pdfBytes = await loadFixture(letterPdfUrl)
      const fetchAttachments = tool({
        name: 'fetch_attachments',
        description: 'Fetch the attached photo and letter.',
        inputSchema: z.object({}),
        callback: () => [
          new ImageBlock({ format: 'png', source: { bytes: imageBytes } }),
          new DocumentBlock({ name: 'letter', format: 'pdf', source: { bytes: pdfBytes } }),
        ],
      })
      // Only Gemini 3 and later models read media in function responses.
      const model = gemini.createModel({ modelId: 'gemini-3.1-flash-lite', params: { temperature: 0.15 } })
      const agent = new Agent({ model, tools: [fetchAttachments], printer: false })

      const result = await agent.invoke(
        'Call fetch_attachments. What color is the photo, and who is the letter addressed to?'
      )
      const text = result.toString().toLowerCase()

      expect(text).toContain('yellow')
      expect(text).toContain('shareholder')
    })
  })

  describe('countTokens', () => {
    const messages = [
      new Message({ role: 'user', content: [new TextBlock('What is the capital of France? Explain in detail.')] }),
    ]
    const toolSpecs = [
      {
        name: 'get_weather',
        description: 'Get the current weather for a location',
        inputSchema: { type: 'object' as const, properties: { location: { type: 'string' as const } } },
      },
    ]

    it.concurrent('should count tokens for messages only', async () => {
      const model = gemini.createModel()
      const result = await model.countTokens(messages)
      expect(typeof result).toBe('number')
      expect(result).toBeGreaterThan(0)
    })

    it.concurrent('should return more tokens with tools and system prompt', async () => {
      const model = gemini.createModel()
      const without = await model.countTokens(messages)
      const withTools = await model.countTokens(messages, { toolSpecs, systemPrompt: 'Be helpful.' })
      expect(withTools).toBeGreaterThan(without)
    })
  })
})
