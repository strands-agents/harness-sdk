import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { RequestMalformedError } from '@a2a-js/sdk/errors'
import {
  extractInterruptResponses,
  partsToContentBlocks,
  contentBlocksToParts,
  dataPart,
  textPart,
  textFromParts,
} from '../adapters.js'
import { rawPart, urlPart } from '../__fixtures__/protocol.js'
import { TextBlock, ToolUseBlock, ReasoningBlock, OffloadedBlock } from '../../types/messages.js'
import type { ContentBlock } from '../../types/messages.js'
import { AudioBlock, ImageBlock, VideoBlock, DocumentBlock } from '../../types/media.js'
import { InterruptResponseContent } from '../../types/interrupt.js'
import type { Part } from '@a2a-js/sdk'
import type { JSONValue } from '../../types/json.js'

// The 1.x SDK reads and writes raw parts with the Node `Buffer` global, which a browser does not have.
const itRaw = it.skipIf(typeof globalThis.Buffer === 'undefined')

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

describe('adapters', () => {
  describe('extractInterruptResponses', () => {
    it('returns undefined when no part carries an interrupt response', () => {
      const parts: Part[] = [textPart('Hello'), dataPart({ campaign: 'spring', budget: 100 })]

      expect(extractInterruptResponses(parts)).toBeUndefined()
    })

    it.each([null, 5, 'text', true])('leaves a data part holding %s to the generic content path', (data) => {
      const parts = [dataPart(data as JSONValue)]

      expect(extractInterruptResponses(parts)).toBeUndefined()
    })

    it('refuses a non-object data part sent next to an interrupt response', () => {
      const parts = [dataPart(null), dataPart({ interruptResponse: { interruptId: 'int-1', response: 'yes' } })]

      expect(() => extractInterruptResponses(parts)).toThrow(
        new RequestMalformedError('A message carrying interrupt responses must not contain other content parts')
      )
    })

    it('extracts one response per part, in order', () => {
      const parts: Part[] = [
        dataPart({ interruptResponse: { interruptId: 'int-1', response: { approved: true } } }),
        dataPart({ interruptResponse: { interruptId: 'int-2', response: 'no' } }),
      ]

      expect(extractInterruptResponses(parts)).toStrictEqual([
        new InterruptResponseContent({ interruptId: 'int-1', response: { approved: true } }),
        new InterruptResponseContent({ interruptId: 'int-2', response: 'no' }),
      ])
    })

    it.each([
      { desc: 'false', response: false },
      { desc: 'zero', response: 0 },
      { desc: 'an empty string', response: '' },
    ])('accepts a falsy answer: $desc', ({ response }) => {
      const parts: Part[] = [dataPart({ interruptResponse: { interruptId: 'int-1', response } })]

      expect(extractInterruptResponses(parts)).toStrictEqual([
        new InterruptResponseContent({ interruptId: 'int-1', response }),
      ])
    })

    it.each([
      {
        desc: 'a payload that is not an object',
        data: { interruptResponse: 'not-an-object' },
        message: "'interruptResponse' must be an object with 'interruptId' and 'response'",
      },
      {
        desc: 'a payload that is an array',
        data: { interruptResponse: [] },
        message: "'interruptResponse' must be an object with 'interruptId' and 'response'",
      },
      {
        desc: 'a missing interruptId',
        data: { interruptResponse: { response: 'yes' } },
        message: "Interrupt response is missing a non-empty 'interruptId'",
      },
      {
        desc: 'an empty interruptId',
        data: { interruptResponse: { interruptId: '', response: 'yes' } },
        message: "Interrupt response is missing a non-empty 'interruptId'",
      },
      {
        desc: 'an interruptId that is not a string',
        data: { interruptResponse: { interruptId: 42, response: 'yes' } },
        message: "Interrupt response is missing a non-empty 'interruptId'",
      },
      {
        desc: 'a missing response',
        data: { interruptResponse: { interruptId: 'int-1' } },
        message: "Interrupt response for 'int-1' must provide a non-null 'response'",
      },
      {
        desc: 'a null response',
        data: { interruptResponse: { interruptId: 'int-1', response: null } },
        message: "Interrupt response for 'int-1' must provide a non-null 'response'",
      },
    ])('rejects $desc', ({ data, message }) => {
      expect(() => extractInterruptResponses([dataPart(data as JSONValue)])).toThrow(new RequestMalformedError(message))
    })

    it('rejects two answers for the same interrupt', () => {
      const parts: Part[] = [
        dataPart({ interruptResponse: { interruptId: 'int-1', response: { approved: true } } }),
        dataPart({ interruptResponse: { interruptId: 'int-1', response: { approved: false } } }),
      ]

      expect(() => extractInterruptResponses(parts)).toThrow(
        new RequestMalformedError("Duplicate interrupt response for 'int-1'")
      )
    })

    it('rejects an answer sent together with other content', () => {
      const parts: Part[] = [
        dataPart({ interruptResponse: { interruptId: 'int-1', response: { approved: true } } }),
        textPart('and also do something else'),
      ]

      expect(() => extractInterruptResponses(parts)).toThrow(
        new RequestMalformedError('A message carrying interrupt responses must not contain other content parts')
      )
    })
  })

  describe('textFromParts', () => {
    it('joins the text parts and ignores every other part', () => {
      const parts = [textPart('one'), dataPart({ a: 1 }), urlPart('https://example.com/x'), textPart('two')]

      expect(textFromParts(parts)).toBe('one\ntwo')
    })

    it('returns an empty string when no part has text', () => {
      expect(textFromParts([dataPart({ a: 1 })])).toBe('')
    })
  })

  describe('partsToContentBlocks', () => {
    it('ignores a part with no content', () => {
      const empty: Part = { content: undefined, metadata: undefined, filename: '', mediaType: '' }

      expect(partsToContentBlocks([empty])).toStrictEqual([])
    })

    it('converts text parts to TextBlocks', () => {
      const parts: Part[] = [textPart('Hello'), textPart('World')]

      const blocks = partsToContentBlocks(parts)

      expect(blocks).toHaveLength(2)
      expect(blocks[0]).toBeInstanceOf(TextBlock)
      expect((blocks[0] as TextBlock).text).toBe('Hello')
      expect((blocks[1] as TextBlock).text).toBe('World')
    })

    itRaw.each([
      { mimeType: 'image/png', BlockClass: ImageBlock, format: 'png' },
      { mimeType: 'image/jpeg', BlockClass: ImageBlock, format: 'jpeg' },
      { mimeType: 'video/mp4', BlockClass: VideoBlock, format: 'mp4' },
      { mimeType: 'audio/mpeg', BlockClass: AudioBlock, format: 'mp3' },
      { mimeType: 'audio/wav', BlockClass: AudioBlock, format: 'wav' },
      { mimeType: 'audio/x-wav', BlockClass: AudioBlock, format: 'wav' },
      { mimeType: 'audio/wave', BlockClass: AudioBlock, format: 'wav' },
      { mimeType: 'application/pdf', BlockClass: DocumentBlock, format: 'pdf' },
      { mimeType: 'application/vnd.ms-excel', BlockClass: DocumentBlock, format: 'xls' },
      { mimeType: 'application/octet-stream', BlockClass: DocumentBlock, format: 'octet-stream' },
    ])(
      'converts file with bytes and MIME $mimeType to correct block with format $format',
      ({ mimeType, BlockClass, format }) => {
        const parts: Part[] = [rawPart(bytes('fake-data'), mimeType, 'test')]

        const blocks = partsToContentBlocks(parts)

        expect(blocks).toHaveLength(1)
        expect(blocks[0]).toBeInstanceOf(BlockClass)
        expect((blocks[0] as AudioBlock | ImageBlock | VideoBlock | DocumentBlock).format).toBe(format)
      }
    )

    itRaw.each([
      { mimeType: 'text/plain; charset=utf-8', BlockClass: DocumentBlock, format: 'txt' },
      { mimeType: 'application/pdf; name=x', BlockClass: DocumentBlock, format: 'pdf' },
      { mimeType: 'audio/mpeg; charset=binary', BlockClass: AudioBlock, format: 'mp3' },
    ])('ignores MIME parameters in $mimeType', ({ mimeType, BlockClass, format }) => {
      const parts: Part[] = [rawPart(bytes('fake-data'), mimeType)]

      const [block] = partsToContentBlocks(parts)

      expect(block).toBeInstanceOf(BlockClass)
      expect((block as AudioBlock | DocumentBlock).format).toBe(format)
    })

    itRaw('treats unsupported audio MIME types as documents', () => {
      const [block] = partsToContentBlocks([rawPart(bytes('audio'), 'audio/aiff')])

      expect(block).toBeInstanceOf(DocumentBlock)
      expect(block).not.toBeInstanceOf(AudioBlock)
    })

    itRaw('round trips audio/x-m4a as AudioBlock with audio/mp4', () => {
      const blocks = partsToContentBlocks([rawPart(bytes('audio'), 'audio/x-m4a')])

      expect(blocks[0]).toBeInstanceOf(AudioBlock)
      expect((blocks[0] as AudioBlock).format).toBe('m4a')
      expect(contentBlocksToParts(blocks)).toStrictEqual([rawPart(bytes('audio'), 'audio/mp4')])
    })

    itRaw.each(['audio/x-wav', 'audio/wave'])('canonicalizes %s to audio/wav on round trip', (mimeType) => {
      const blocks = partsToContentBlocks([rawPart(bytes('audio'), mimeType)])

      expect(contentBlocksToParts(blocks)).toStrictEqual([rawPart(bytes('audio'), 'audio/wav')])
    })

    it.each([
      {
        desc: 'with name',
        part: urlPart('https://example.com/file.txt', '', 'readme.txt'),
        expected: '[File: readme.txt (https://example.com/file.txt)]',
      },
      {
        desc: 'without name (defaults to "file")',
        part: urlPart('https://example.com/file.txt'),
        expected: '[File: file (https://example.com/file.txt)]',
      },
    ])('converts file with URI to TextBlock — $desc', ({ part, expected }) => {
      const blocks = partsToContentBlocks([part])

      expect(blocks).toHaveLength(1)
      expect(blocks[0]).toBeInstanceOf(TextBlock)
      expect((blocks[0] as TextBlock).text).toBe(expected)
    })

    it('converts data parts to TextBlock with JSON', () => {
      const parts: Part[] = [dataPart({ key: 'value', count: 42 })]

      const blocks = partsToContentBlocks(parts)

      expect(blocks).toHaveLength(1)
      expect(blocks[0]).toBeInstanceOf(TextBlock)
      const text = (blocks[0] as TextBlock).text
      expect(text).toContain('[Structured Data]')
      expect(text).toContain('"key": "value"')
    })

    it('handles mixed part types', () => {
      const parts: Part[] = [textPart('Hello'), urlPart('file://test.txt'), dataPart({ foo: 'bar' })]

      const blocks = partsToContentBlocks(parts)

      expect(blocks).toHaveLength(3)
      expect(blocks[0]).toBeInstanceOf(TextBlock)
      expect(blocks[1]).toBeInstanceOf(TextBlock) // URI file → text fallback
      expect(blocks[2]).toBeInstanceOf(TextBlock) // data → text
    })

    it('returns empty array for empty input', () => {
      expect(partsToContentBlocks([])).toStrictEqual([])
    })
  })

  describe('contentBlocksToParts', () => {
    it('names the missing Buffer when a runtime has none', () => {
      vi.stubGlobal('Buffer', undefined)
      onTestFinished(() => {
        vi.unstubAllGlobals()
      })
      const block = new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1]) } })

      expect(() => contentBlocksToParts([block])).toThrow(/need the global `Buffer`.*polyfill/)
    })

    it('converts text blocks to text parts', () => {
      const blocks: ContentBlock[] = [new TextBlock('Hello'), new TextBlock('World')]

      expect(contentBlocksToParts(blocks)).toStrictEqual([textPart('Hello'), textPart('World')])
    })

    it('converts an offloaded block to the text the model receives', () => {
      const blocks: ContentBlock[] = [
        new OffloadedBlock({ text: '[Dropped] [ref: tu-1]', method: 'drop', ref: 'tu-1' }),
      ]

      expect(contentBlocksToParts(blocks)).toStrictEqual([textPart('[Dropped] [ref: tu-1]')])
    })

    itRaw.each([
      {
        desc: 'ImageBlock with bytes',
        block: new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([137, 80, 78, 71]) } }),
        expected: () => rawPart(new Uint8Array([137, 80, 78, 71]), 'image/png'),
      },
      {
        desc: 'ImageBlock with URL',
        block: new ImageBlock({ format: 'jpeg', source: { url: 'https://example.com/img.jpg' } }),
        expected: () => urlPart('https://example.com/img.jpg', 'image/jpeg'),
      },
      {
        desc: 'VideoBlock with bytes',
        block: new VideoBlock({ format: 'mp4', source: { bytes: new Uint8Array([0, 0, 0]) } }),
        expected: () => rawPart(new Uint8Array([0, 0, 0]), 'video/mp4'),
      },
      {
        desc: 'AudioBlock with bytes',
        block: new AudioBlock({ format: 'mp3', source: { bytes: new Uint8Array([0, 0, 0]) } }),
        expected: () => rawPart(new Uint8Array([0, 0, 0]), 'audio/mpeg'),
      },
      {
        desc: 'DocumentBlock with bytes',
        block: new DocumentBlock({ name: 'doc.pdf', format: 'pdf', source: { bytes: new Uint8Array([37, 80]) } }),
        expected: () => rawPart(new Uint8Array([37, 80]), 'application/pdf', 'doc.pdf'),
      },
      {
        desc: 'DocumentBlock with text source',
        block: new DocumentBlock({ name: 'readme', format: 'txt', source: { text: 'Hello doc' } }),
        expected: () => textPart('Hello doc'),
      },
    ])('converts $desc to file part', ({ block, expected }) => {
      expect(contentBlocksToParts([block])).toStrictEqual([expected()])
    })

    itRaw('handles mixed text and media blocks', () => {
      const blocks: ContentBlock[] = [
        new TextBlock('Caption'),
        new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1, 2]) } }),
        new TextBlock('End'),
      ]

      const parts = contentBlocksToParts(blocks)

      expect(parts).toHaveLength(3)
      expect(parts[0]).toStrictEqual(textPart('Caption'))
      expect(parts[1]).toStrictEqual(rawPart(new Uint8Array([1, 2]), 'image/png'))
      expect(parts[2]).toStrictEqual(textPart('End'))
    })

    it('skips unsupported block types', () => {
      const blocks: ContentBlock[] = [
        new TextBlock('Hello'),
        new ToolUseBlock({ name: 'test', toolUseId: 'id-1', input: {} }),
        new ReasoningBlock({ text: 'thinking' }),
      ]

      expect(contentBlocksToParts(blocks)).toStrictEqual([textPart('Hello')])
    })

    it.each([
      { desc: 'empty input', blocks: [] as ContentBlock[] },
      {
        desc: 'no convertible blocks',
        blocks: [new ToolUseBlock({ name: 'test', toolUseId: 'id-1', input: {} })] as ContentBlock[],
      },
    ])('returns empty array for $desc', ({ blocks }) => {
      expect(contentBlocksToParts(blocks)).toStrictEqual([])
    })
  })
})
