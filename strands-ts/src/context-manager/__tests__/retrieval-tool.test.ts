import { describe, it, expect, vi } from 'vitest'
import { createRetrievalTool, RETRIEVAL_TOOL_NAME } from '../retrieval-tool.js'
import { Archive, parseArchiveKey } from '../archive.js'
import { InMemoryStorage } from '../../storage/in-memory-storage.js'
import { ImageBlock } from '../../types/media.js'
import { JsonBlock, Message, TextBlock, ToolResultBlock } from '../../types/messages.js'
import { offloadPlaceholder } from '../placeholder.js'
import type { JSONValue } from '../../types/json.js'
import type { SearchStrategy } from '../../storage/search/types.js'
import { HOST_INDEXED } from '../../storage/storage.js'
import type { Storage, StorageSearchResult } from '../../storage/storage.js'
import type { ToolContext } from '../../tools/tool.js'
import { collectGenerator } from '../../__fixtures__/model-test-helpers.js'
import { createMockContext } from '../../__fixtures__/tool-helpers.js'

function invoke(retrievalTool: ReturnType<typeof createRetrievalTool>, input: unknown): Promise<unknown> {
  return (retrievalTool as unknown as { invoke(input: unknown): Promise<unknown> }).invoke(input)
}

function encodeJSON(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value))
}

const CLIPPED_AT_CEILING = '[truncated at the size limit — search it with query, pattern or line_range]'
const CLIPPED_BY_MAX_TOKENS =
  '[truncated by max_tokens — raise max_tokens, or search it with query, pattern or line_range]'

describe('retrieval tool', () => {
  function makeArchiveWithTextBlock(text: string): { archive: Archive; refPromise: Promise<string> } {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    const refPromise = archive.store('tool-1', 0, encodeJSON({ text }))
    return { archive, refPromise }
  }

  it('has the correct tool name', () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    const retrievalTool = createRetrievalTool(archive)
    expect(retrievalTool.name).toBe(RETRIEVAL_TOOL_NAME)
  })

  it('retrieves full text content', async () => {
    const { archive, refPromise } = makeArchiveWithTextBlock('hello world\nline two')
    const ref = await refPromise
    const retrievalTool = createRetrievalTool(archive)

    const result = await invoke(retrievalTool, { reference: ref })
    expect(result).toEqual(new TextBlock('hello world\nline two'))
  })

  it('searches with pattern', async () => {
    const text = Array.from(
      { length: 20 },
      (_, index) => `line ${index + 1}: ${index % 3 === 0 ? 'ERROR' : 'ok'}`
    ).join('\n')
    const { archive, refPromise } = makeArchiveWithTextBlock(text)
    const ref = await refPromise
    const retrievalTool = createRetrievalTool(archive)

    const result = (await invoke(retrievalTool, { reference: ref, pattern: 'ERROR' })) as string
    expect(result).toContain('ERROR')
    expect(result).toContain('match')
  })

  it('adds the window note when a tool result ends with a window notice', async () => {
    const notice = '[Showing lines 1-20 of 4001. Use offset/limit to read more.]'
    const text = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n') + '\n' + notice
    const { archive, refPromise } = makeArchiveWithTextBlock(text)
    const retrievalTool = createRetrievalTool(archive)

    const result = (await invoke(retrievalTool, { reference: await refPromise, pattern: 'needle' })) as string
    expect(result.startsWith("No matches found for pattern 'needle' (searched 21 lines).\n\n")).toBe(true)
    expect(result).toContain('only a window of the original output')
  })

  it('returns line range', async () => {
    const text = Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join('\n')
    const { archive, refPromise } = makeArchiveWithTextBlock(text)
    const ref = await refPromise
    const retrievalTool = createRetrievalTool(archive)

    const result = (await invoke(retrievalTool, { reference: ref, line_range: { start: 5, end: 10 } })) as string
    expect(result).toContain('line 5')
    expect(result).toContain('line 10')
    expect(result).not.toContain('line 11')
  })

  it('returns error for unknown reference', async () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    const retrievalTool = createRetrievalTool(archive)

    await expect(invoke(retrievalTool, { reference: '[ref: nonexistent]' })).rejects.toThrow(
      'reference not found: [ref: nonexistent]. Pass only the <id> from the placeholder\'s "[ref: <id>]". ' +
        'If that is what you passed, search without a reference to find the id holding the content.'
    )
  })

  it('ignores whitespace around the reference', async () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    await archive.store('tool-1', 0, encodeJSON({ text: 'original' }))

    expect(await invoke(createRetrievalTool(archive), { reference: ' tool-1 ' })).toEqual(new TextBlock('original'))
  })

  it('returns stored text that only looks like a placeholder', async () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    await archive.store('tool-1', 0, encodeJSON({ text: '[Dropped] [ref: tool-2]' }))

    expect(await invoke(createRetrievalTool(archive), { reference: 'tool-1' })).toEqual(
      new TextBlock('[Dropped] [ref: tool-2]')
    )
  })

  describe('a tool result referenced by its toolUseId', () => {
    async function makeArchiveWithItems(): Promise<Archive> {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store('tool-1', 2, encodeJSON({ text: 'third ERROR' }))
      await archive.store('tool-1', 0, encodeJSON({ text: 'first' }))
      await archive.store('tool-1', 1, encodeJSON({ json: { count: 2 } }))
      await archive.store('tool-10', 0, encodeJSON({ text: 'another tool' }))
      return archive
    }

    it('returns every stored item in index order', async () => {
      const retrievalTool = createRetrievalTool(await makeArchiveWithItems())

      const result = await invoke(retrievalTool, { reference: 'tool-1' })

      expect(result).toEqual([
        new TextBlock('first'),
        new JsonBlock({ json: { count: 2 } }),
        new TextBlock('third ERROR'),
      ])
    })

    it('leaves out the textual items after the one that exhausts the budget', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store('tool-1', 0, encodeJSON({ text: 'a'.repeat(30) }))
      await archive.store('tool-1', 1, encodeJSON({ text: 'b'.repeat(30) }))
      await archive.store('tool-1', 2, encodeJSON({ text: 'c'.repeat(5) }))
      const retrievalTool = createRetrievalTool(archive, 10)

      expect(await invoke(retrievalTool, { reference: 'tool-1' })).toEqual([
        new TextBlock('a'.repeat(30)),
        new TextBlock(`${'b'.repeat(10)}\n\n${CLIPPED_AT_CEILING}`),
      ])
    })

    it('says to search rather than raise max_tokens when the cut came from the size limit', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store('tool-1', 0, encodeJSON({ text: 'a'.repeat(1000) }))
      const retrievalTool = createRetrievalTool(archive, 200)

      const atLimit = (await invoke(retrievalTool, { reference: 'tool-1' })) as TextBlock
      const underLimit = (await invoke(retrievalTool, { reference: 'tool-1', max_tokens: 100 })) as TextBlock

      expect(atLimit.text).toBe(`${'a'.repeat(800)}\n\n${CLIPPED_AT_CEILING}`)
      expect(underLimit.text).toBe(`${'a'.repeat(400)}\n\n${CLIPPED_BY_MAX_TOKENS}`)
    })

    it('returns media as media and cuts only the text to the result budget', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store('tool-1', 0, encodeJSON({ image: { format: 'png', source: { bytes: 'iVBORw0KGgo=' } } }))
      await archive.store('tool-1', 1, encodeJSON({ text: 'x'.repeat(100) }))
      const retrievalTool = createRetrievalTool(archive, 10)

      const result = (await invoke(retrievalTool, { reference: 'tool-1' })) as unknown[]

      expect(result[0]).toBeInstanceOf(ImageBlock)
      expect(result[1]).toEqual(new TextBlock(`${'x'.repeat(40)}\n\n${CLIPPED_AT_CEILING}`))
    })

    it('searches across the items text', async () => {
      const retrievalTool = createRetrievalTool(await makeArchiveWithItems())

      const result = (await invoke(retrievalTool, { reference: 'tool-1', pattern: 'ERROR' })) as string

      expect(result).toContain('third ERROR')
      expect(result).not.toContain('another tool')
    })

    it('returns the single item itself when the result holds one', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store('tool-1', 0, encodeJSON({ text: 'only' }))
      const retrievalTool = createRetrievalTool(archive)

      expect(await invoke(retrievalTool, { reference: 'tool-1' })).toEqual(new TextBlock('only'))
    })

    it('resolves an id before an exact key whose stem is another id', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store('tool', 0, encodeJSON({ text: 'tool item 0' }))
      await archive.store('tool', 1, encodeJSON({ text: 'tool item 1' }))
      await archive.store('tool_1', 0, encodeJSON({ text: 'tool_1 item 0' }))
      await archive.store('tool_1', 1, encodeJSON({ text: 'tool_1 item 1' }))
      const retrievalTool = createRetrievalTool(archive)

      expect(await invoke(retrievalTool, { reference: 'tool_1' })).toEqual([
        new TextBlock('tool_1 item 0'),
        new TextBlock('tool_1 item 1'),
      ])
      expect(await invoke(retrievalTool, { reference: 'tool_1_1' })).toEqual(new TextBlock('tool_1 item 1'))
    })

    it('refuses to serve a stored placeholder as the original', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store(
        'tool-1',
        0,
        encodeJSON({ text: '[Dropped] [ref: tool-1]', offloaded: { method: 'drop', ref: 'tool-1' } })
      )
      const retrievalTool = createRetrievalTool(archive)

      await expect(invoke(retrievalTool, { reference: 'tool-1' })).rejects.toThrow(
        'original content for reference tool-1 is no longer available — do not retry.'
      )
    })

    it('matches the id exactly when ids contain underscores and digits', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store('call', 0, encodeJSON({ text: 'bare' }))
      await archive.store('call_12', 0, encodeJSON({ text: 'twelve' }))
      const retrievalTool = createRetrievalTool(archive)

      expect(await invoke(retrievalTool, { reference: 'call' })).toEqual(new TextBlock('bare'))
      expect(await invoke(retrievalTool, { reference: 'call_12' })).toEqual(new TextBlock('twelve'))
    })
  })

  describe('removed messages', () => {
    const removed = [
      { role: 'user', content: [{ text: 'alpha' }], trackingId: 'r0' },
      {
        role: 'assistant',
        content: [{ toolUse: { toolUseId: 't', name: 'x', input: {} } }],
        trackingId: 'r1',
      },
      {
        role: 'user',
        content: [
          { toolResult: { toolUseId: 't', status: 'success', content: [{ text: 'beta ERROR' }, { json: 1 }] } },
        ],
        trackingId: 'r2',
      },
    ]

    it('returns the stored messages as role markers and their content, and searches their text', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store('removed-m1', 0, encodeJSON(removed))
      const retrievalTool = createRetrievalTool(archive)

      expect(await invoke(retrievalTool, { reference: 'removed-m1' })).toEqual([
        new TextBlock('\n---\n[user]'),
        new TextBlock('alpha'),
        new TextBlock('\n---\n[assistant]'),
        new TextBlock('[tool call: x] {}'),
        new TextBlock('\n---\n[user]'),
        new TextBlock('[tool result: x]'),
        new TextBlock('beta ERROR'),
        new TextBlock('1'),
      ])
      const matches = (await invoke(retrievalTool, { reference: 'removed-m1', pattern: 'ERROR' })) as string
      expect(matches).toContain('[1 match for /ERROR/]')
      expect(matches).toContain('> 2| beta ERROR')
    })

    it('adds no window note to a span ending in a window notice', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const notice = '[Showing lines 91-120 of 901. Use offset/limit to read more.]'
      const messages = [
        { role: 'user', content: [{ text: 'alpha' }] },
        { role: 'user', content: [{ text: notice }] },
      ]
      await archive.store('removed-m1', 0, encodeJSON(messages))
      const retrievalTool = createRetrievalTool(archive)

      expect(await invoke(retrievalTool, { reference: 'removed-m1', pattern: 'needle' })).toBe(
        "No matches found for pattern 'needle' (searched 2 lines)."
      )
    })

    it('returns media in the stored messages as media and cuts only their text', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const image = { image: { format: 'png', source: { bytes: 'iVBORw0KGgo=' } } }
      await archive.store('removed-m1', 0, encodeJSON([{ role: 'user', content: [image, { text: 'x'.repeat(100) }] }]))
      const retrievalTool = createRetrievalTool(archive, 10)

      const result = (await invoke(retrievalTool, { reference: 'removed-m1' })) as unknown[]

      expect(result[0]).toEqual(new TextBlock('\n---\n[user]'))
      expect((result[1] as ImageBlock).toJSON()).toEqual(image)
      expect(result[2]).toEqual(new TextBlock(`${'x'.repeat(40 - '\n---\n[user]'.length)}\n\n${CLIPPED_AT_CEILING}`))
    })
  })

  it('restores image content as an ImageBlock instead of raw JSON', async () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    const imageData = { image: { format: 'png', source: { bytes: 'iVBORw0KGgo=' } } }
    const ref = await archive.store('tool-img', 0, encodeJSON(imageData))
    const retrievalTool = createRetrievalTool(archive)

    const result = await invoke(retrievalTool, { reference: ref })
    expect(result).toBeInstanceOf(ImageBlock)
    expect((result as ImageBlock).format).toBe('png')
  })

  it('retrieves JSON content as parsed object', async () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    const json = { key: 'value', nested: [1, 2, 3] }
    const ref = await archive.store('tool-json', 0, encodeJSON({ json }))
    const retrievalTool = createRetrievalTool(archive)

    const result = await invoke(retrievalTool, { reference: ref })
    expect(result).toEqual(new JsonBlock({ json }))
  })

  it('returns error when searching non-text content', async () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    const imageData = { image: { format: 'png', source: { bytes: 'iVBORw0KGgo=' } } }
    const ref = await archive.store('tool-img', 0, encodeJSON(imageData))
    const retrievalTool = createRetrievalTool(archive)

    await expect(invoke(retrievalTool, { reference: ref, pattern: 'test' })).rejects.toThrow(
      'cannot search non-text content'
    )
  })

  // Regression: https://github.com/strands-agents/harness-sdk/issues/4241 — these returned the error
  // text as a success result, and a model reading "Error" under success retries and then invents the
  // content. Driven through `stream`, which is what produces the status the model sees; `invoke`
  // deliberately lets errors throw and so cannot observe it.
  describe('failures carry error status', () => {
    async function streamResult(
      retrievalTool: ReturnType<typeof createRetrievalTool>,
      input: JSONValue
    ): Promise<ToolResultBlock> {
      const toolUse = { name: RETRIEVAL_TOOL_NAME, toolUseId: 'tu-1', input }
      const { result } = await collectGenerator(retrievalTool.stream(createMockContext(toolUse)))
      return result
    }

    it('reports an unknown reference as an error', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')

      const result = await streamResult(createRetrievalTool(archive), { reference: 'tu-old_0' })

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toContain('reference not found: tu-old_0')
      expect((result.content[0] as TextBlock).text).toContain('search without a reference')
    })

    it('reports a stored placeholder as an error', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store(
        'tool-1',
        0,
        encodeJSON({ text: '[Dropped] [ref: tool-1]', offloaded: { method: 'drop', ref: 'tool-1' } })
      )

      const result = await streamResult(createRetrievalTool(archive), { reference: 'tool-1' })

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toContain('no longer available')
    })

    it('reports an unsearchable entry as an error', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const ref = await archive.store(
        'tool-img',
        0,
        encodeJSON({ image: { format: 'png', source: { bytes: 'iVBO' } } })
      )

      const result = await streamResult(createRetrievalTool(archive), { reference: ref, pattern: 'test' })

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toContain('cannot search non-text content')
    })

    it('rejects context_lines above its maximum for a query but not for a pattern', async () => {
      const { archive, refPromise } = makeArchiveWithTextBlock('a connection pool line')
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive)

      const query = await streamResult(retrievalTool, { reference: ref, query: 'pool', context_lines: 21 })
      const pattern = await streamResult(retrievalTool, { reference: ref, pattern: 'pool', context_lines: 21 })

      expect(query.status).toBe('error')
      expect((query.content[0] as TextBlock).text).toContain('context_lines is at most 20 with query')
      expect(pattern.status).toBe('success')
    })

    it.each([{}, { pattern: 'A' }])('refuses stored audio a tool result cannot carry (%j)', async (extraInput) => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const ref = await archive.store('msg-1', 1, encodeJSON({ audio: { format: 'mp3', source: { bytes: 'AAAA' } } }))

      const result = await streamResult(createRetrievalTool(archive), { reference: ref, ...extraInput })

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toBe(
        `Error: content for reference ${ref} is audio, which a tool result cannot carry`
      )
    })

    it('reports an out-of-range line_range as an error', async () => {
      const { archive, refPromise } = makeArchiveWithTextBlock('only one line')
      const ref = await refPromise

      const result = await streamResult(createRetrievalTool(archive), {
        reference: ref,
        line_range: { start: 9, end: 2 },
      })

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toContain('must be <= line_range.end')
    })
  })

  describe('a query', () => {
    /** Filler that shares no terms with the queries below, so only the planted answer can rank. */
    function buriedAnswerLines(): string[] {
      const lines = Array.from({ length: 80 }, (_, index) => `line ${index + 1}: nothing of note`)
      lines[61] = 'line 62: the payment database connection pool was exhausted at peak traffic'
      return lines
    }

    function makeArchiveWithBuriedAnswer(): { archive: Archive; refPromise: Promise<string> } {
      return makeArchiveWithTextBlock(buriedAnswerLines().join('\n'))
    }

    it('returns the sections that answer the query', async () => {
      const { archive, refPromise } = makeArchiveWithBuriedAnswer()
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive)

      const result = (await invoke(retrievalTool, {
        reference: ref,
        query: 'why was the database connection pool exhausted',
      })) as string

      expect(result).toContain('connection pool was exhausted')
      expect(result).toMatch(/^\[showing \d+ of \d+ relevant sections? for/)
    })

    it('writes nothing to the storage to answer a query', async () => {
      const storage = new InMemoryStorage()
      const archive = new Archive(storage, 'test-session', 'test-agent')
      const ref = await archive.store('tool-1', 0, encodeJSON({ text: buriedAnswerLines().join('\n') }))
      const stored = await storage.list('')

      await invoke(createRetrievalTool(archive), { reference: ref, query: 'connection pool exhausted' })

      expect(await storage.list('')).toEqual(stored)
      expect(Object.keys(await archive.takeSnapshot())).toEqual([ref])
    })

    it('ranks on a storage with no search of its own', async () => {
      const backing = new InMemoryStorage()
      // A minimal custom backend: the Storage contract without the optional search().
      const archive = new Archive(
        {
          write: (key, data) => backing.write(key, data),
          read: (key) => backing.read(key),
          delete: (key) => backing.delete(key),
          list: (prefix) => backing.list(prefix),
        },
        'test-session',
        'test-agent'
      )
      const ref = await archive.store('tool-1', 0, encodeJSON({ text: buriedAnswerLines().join('\n') }))

      const result = (await invoke(createRetrievalTool(archive), {
        reference: ref,
        query: 'database connection pool exhausted',
      })) as string

      expect(result).toContain('connection pool was exhausted')
      expect(await backing.list('')).toEqual([`context/test-session/scopes/agent/test-agent/${ref}`])
    })

    it('keeps only the ranked sections a pattern also matches', async () => {
      const lines = buriedAnswerLines()
      lines[20] = 'line 21: the payment database connection pool was exhausted on db-replica-07'
      const { archive, refPromise } = makeArchiveWithTextBlock(lines.join('\n'))
      const retrievalTool = createRetrievalTool(archive)

      const result = (await invoke(retrievalTool, {
        reference: await refPromise,
        query: 'why was the database connection pool exhausted',
        pattern: 'db-replica-\\d+',
      })) as string

      expect(result).toContain('matching /db-replica-\\d+/')
      expect(result).toContain('db-replica-07')
      expect(result).not.toContain('at peak traffic')
    })

    it('names the pattern as what excluded everything when it leaves no ranked section', async () => {
      const { archive, refPromise } = makeArchiveWithBuriedAnswer()
      const retrievalTool = createRetrievalTool(archive)

      const result = await invoke(retrievalTool, {
        reference: await refPromise,
        query: 'why was the database connection pool exhausted',
        pattern: 'ECONNREFUSED',
      })

      expect(result).toBe(
        "No content answering query 'why was the database connection pool exhausted' also matches " +
          '/ECONNREFUSED/. Drop the pattern to see what the query alone finds.'
      )
    })

    it('keeps the result within max_tokens and reports what was withheld', async () => {
      const { archive, refPromise } = makeArchiveWithBuriedAnswer()
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive)

      const result = (await invoke(retrievalTool, {
        reference: ref,
        query: 'line note exhausted',
        max_tokens: 200,
      })) as string

      expect(result.length).toBeLessThanOrEqual(800)
      expect(result).toContain('withheld by max_tokens')
    })

    // A budget below one section's worth returns the head of the top-ranked section, cut by line.
    // The answer surviving the cut is not guaranteed at this budget — the body is ordered by line
    // number, so a match late in the section is cut — hence the truncation message telling the model
    // to raise max_tokens rather than conclude the content does not hold the answer.
    it('cuts the top section to fit when max_tokens leaves no room for a whole one', async () => {
      const { archive, refPromise } = makeArchiveWithBuriedAnswer()
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive)

      const result = (await invoke(retrievalTool, {
        reference: ref,
        query: 'line note exhausted',
        max_tokens: 100,
      })) as string

      expect(result.length).toBeLessThanOrEqual(400)
      expect(result).toContain('output truncated, raise max_tokens')
      // Lines from the top-ranked section, contiguous and in order, rather than a section boundary.
      expect(result).toMatch(/ 55\| line 55/)
      expect(result).not.toContain('---')
    })

    it('answers a query over text the archive stored as text', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const toolResult = new ToolResultBlock({
        toolUseId: 'tool-1',
        status: 'success',
        content: [
          new TextBlock(buriedAnswerLines().join('\n')),
          new JsonBlock({ json: { cause: 'certificate expired' } }),
        ],
      })
      await archive.storeMessage(new Message({ role: 'user', content: [toolResult], trackingId: 'track-1' }))

      const result = (await invoke(createRetrievalTool(archive), {
        reference: 'tool-1',
        query: 'connection pool certificate expired',
      })) as string

      expect(result).toContain('62| line 62: the payment database connection pool was exhausted')
      expect(result).toContain('"cause": "certificate expired"')
    })

    it('points at narrowing rather than max_tokens once the size limit is reached', async () => {
      const lines = Array.from({ length: 1000 }, (_, index) => `line ${index + 1}: checkout failed`)
      const { archive, refPromise } = makeArchiveWithTextBlock(lines.join('\n'))
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive, 1_000)

      const result = (await invoke(retrievalTool, {
        reference: ref,
        query: 'checkout failed',
        max_tokens: 999_999,
      })) as string

      expect(result).toContain('withheld by the size limit — narrow the query or line_range')
      expect(result).not.toContain('raise max_tokens')
    })

    it('shows every section its header counts once ten or more fit', async () => {
      const lines = Array.from({ length: 1000 }, (_, index) =>
        index % 7 === 0 ? `row ${index}: timeout` : `filler ${index}`
      )
      const { archive, refPromise } = makeArchiveWithTextBlock(lines.join('\n'))
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive)

      for (let max_tokens = 100; max_tokens <= 140; max_tokens++) {
        const result = (await invoke(retrievalTool, {
          reference: ref,
          query: 'timeout',
          context_lines: 0,
          max_tokens,
        })) as string
        const shown = Number(result.match(/^\[showing (\d+) of/)![1])

        expect(result.match(/: timeout/g), `max_tokens=${max_tokens}`).toHaveLength(shown)
      }
    })

    it('clamps max_tokens to the configured result budget', async () => {
      const { archive, refPromise } = makeArchiveWithBuriedAnswer()
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive, 50)

      const result = (await invoke(retrievalTool, {
        reference: ref,
        query: 'line note exhausted',
        max_tokens: 100_000,
      })) as string

      expect(result.length).toBeLessThanOrEqual(200)
    })

    it('ranks only within line_range', async () => {
      const { archive, refPromise } = makeArchiveWithBuriedAnswer()
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive)

      const result = (await invoke(retrievalTool, {
        reference: ref,
        query: 'why was the database connection pool exhausted',
        line_range: { start: 1, end: 40 },
      })) as string

      expect(result).not.toContain('connection pool was exhausted')
    })

    it('widens a section with context_lines, the same parameter the pattern path takes', async () => {
      const { archive, refPromise } = makeArchiveWithBuriedAnswer()
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive)
      const linesOf = (result: string): number => result.split('\n').filter((line) => /^\s*\d+\|/.test(line)).length

      const narrow = (await invoke(retrievalTool, { reference: ref, query: 'connection pool exhausted' })) as string
      const wide = (await invoke(retrievalTool, {
        reference: ref,
        query: 'connection pool exhausted',
        context_lines: 12,
      })) as string

      expect(linesOf(narrow)).toBe(11)
      expect(linesOf(wide)).toBe(25)
    })

    it('returns the best-scoring section first rather than the earliest', async () => {
      const lines = Array.from({ length: 80 }, (_, index) => `line ${index + 1}: nothing of note`)
      lines[19] = 'line 20: the database was briefly slow'
      lines[61] = 'line 62: the payment database connection pool was exhausted at peak traffic'
      const { archive, refPromise } = makeArchiveWithTextBlock(lines.join('\n'))
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive)

      const result = (await invoke(retrievalTool, {
        reference: ref,
        query: 'database connection pool exhausted',
        max_tokens: 150,
      })) as string

      expect(result).toContain('connection pool was exhausted')
      expect(result).not.toContain('briefly slow')
    })

    it('reports when nothing in the entry is relevant', async () => {
      const { archive, refPromise } = makeArchiveWithBuriedAnswer()
      const ref = await refPromise
      const retrievalTool = createRetrievalTool(archive)

      const result = (await invoke(retrievalTool, {
        reference: ref,
        query: 'kubernetes ingress certificate',
      })) as string
      expect(result).toBe("No relevant content found for query 'kubernetes ingress certificate'.")
    })

    it('rejects a query against an entry with no text to rank', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      const ref = await archive.store(
        'tool-img',
        0,
        encodeJSON({ image: { format: 'png', source: { bytes: 'iVBORw0=' } } })
      )
      const retrievalTool = createRetrievalTool(archive)

      await expect(invoke(retrievalTool, { reference: ref, query: 'anything' })).rejects.toThrow(
        'cannot search non-text content'
      )
    })
  })

  describe('a search with no reference', () => {
    function toolResult(toolUseId: string, text: string): Message {
      const block = new ToolResultBlock({ toolUseId, status: 'success', content: [new TextBlock(text)] })
      return new Message({ role: 'user', content: [block], trackingId: toolUseId })
    }

    async function archiveWith(storage: Storage): Promise<Archive> {
      const archive = new Archive(storage, 'test-session', 'test-agent')
      const filler = Array.from({ length: 40 }, (_, index) => `row ${index}: nothing of note`)
      await archive.storeMessage(
        toolResult('tool-a', [...filler, 'db-replica-04 connection pool exhausted'].join('\n'))
      )
      await archive.storeMessage(toolResult('tool-b', 'deploy finished, all checks green'))
      await archive.storeMessage(
        toolResult('tool-c', [...filler, 'note: the pool sizes were raised last week'].join('\n'))
      )
      return archive
    }

    /** Invokes the tool with `messages` as the context window the model is still reading. */
    function invokeInContext(
      retrievalTool: ReturnType<typeof createRetrievalTool>,
      input: unknown,
      messages: Message[]
    ): Promise<unknown> {
      const context = createMockContext({ name: RETRIEVAL_TOOL_NAME, toolUseId: 'tool-retrieve', input: {} })
      context.agent.messages.push(...messages)
      return (retrievalTool as unknown as { invoke(input: unknown, context: ToolContext): Promise<unknown> }).invoke(
        input,
        context
      )
    }

    it('requires a query or a pattern', async () => {
      const archive = await archiveWith(new InMemoryStorage())
      const retrievalTool = createRetrievalTool(archive)

      await expect(invoke(retrievalTool, {})).rejects.toThrow('pass a reference, or a query or pattern')
      await expect(invoke(retrievalTool, { line_range: { start: 1, end: 2 } })).rejects.toThrow(
        'line_range needs a reference'
      )
      await expect(invoke(retrievalTool, { query: 'pool', line_range: { start: 1, end: 2 } })).rejects.toThrow(
        'line_range needs a reference'
      )
    })

    it('lists the archive once, not once per reference', async () => {
      // A reference's keys are one group of a single listing. Asking per reference costs a listing each,
      // which is quadratic in the size of the archive on a storage that walks a tree to answer one.
      const storage = new InMemoryStorage()
      const archive = await archiveWith(storage)
      using listSpy = vi.spyOn(storage, 'list')

      await invoke(createRetrievalTool(archive), { pattern: 'pool' })

      expect(listSpy).toHaveBeenCalledTimes(1)
    })

    describe('by query', () => {
      it('searches every offloaded entry and names the references that match', async () => {
        const archive = await archiveWith(new InMemoryStorage())

        const result = (await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })) as string

        expect(result).toMatch(/^\[references matching query 'connection pool exhausted', best first/)
        expect(result.indexOf('[ref: tool-a]')).toBeLessThan(result.indexOf('[ref: tool-c]'))
        expect(result).toContain('41| db-replica-04 connection pool exhausted')
        expect(result).not.toContain('tool-b')
      })

      it('reads only this agent own entries', async () => {
        const storage = new InMemoryStorage()
        const mine = await archiveWith(storage)
        const theirs = new Archive(storage, 'other-session', 'other-agent')
        await theirs.storeMessage(toolResult('tool-theirs', 'db-replica-09 connection pool exhausted'))
        using readSpy = vi.spyOn(storage, 'read')

        const result = (await invoke(createRetrievalTool(mine), { query: 'connection pool exhausted' })) as string

        expect(result).not.toContain('tool-theirs')
        const read = readSpy.mock.calls.map(([key]) => key)
        expect(read.filter((key) => !key.startsWith('context/test-session/scopes/agent/test-agent/'))).toStrictEqual([])
      })

      it('fails the search when the storage cannot be read', async () => {
        // Swallowing the failure answers "no offloaded content matches", which the model reads as the
        // content not being there rather than as a failure to look.
        const storage = new InMemoryStorage()
        const archive = await archiveWith(storage)
        vi.spyOn(storage, 'read').mockRejectedValue(new Error('AccessDenied'))

        await expect(invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })).rejects.toThrow(
          'AccessDenied'
        )
      })

      it('skips an entry the archive did not frame rather than failing the search', async () => {
        const storage = new InMemoryStorage()
        const archive = await archiveWith(storage)
        const stray = 'context/test-session/scopes/agent/test-agent/stray_0'
        await storage.write(stray, new TextEncoder().encode('not framed content'))

        const result = (await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })) as string

        expect(result).toContain('[ref: tool-a]')
        expect(result).not.toContain('[ref: stray]')
      })

      it('says so when nothing matches', async () => {
        const archive = await archiveWith(new InMemoryStorage())

        const result = await invoke(createRetrievalTool(archive), { query: 'kubernetes certificate' })

        expect(result).toBe("No offloaded content matches query 'kubernetes certificate'.")
      })

      it('stays within max_tokens across references', async () => {
        const archive = await archiveWith(new InMemoryStorage())

        const result = (await invoke(createRetrievalTool(archive), {
          query: 'row note pool',
          max_tokens: 100,
        })) as string

        expect(result.length).toBeLessThanOrEqual(400)
      })

      it('names every matching reference when the best one holds a section wider than the budget', async () => {
        // A section can be wider than the whole result — one line of minified JSON is enough — and
        // guaranteeing it whole has the cut fall inside it, taking the ids behind it with it.
        const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
        await archive.storeMessage(toolResult('tool-long', `connection pool exhausted ${'x'.repeat(4000)}`))
        await archive.storeMessage(toolResult('tool-short-1', 'connection pool on db-replica-01'))
        await archive.storeMessage(toolResult('tool-short-2', 'connection pool on db-replica-02'))

        const result = (await invoke(createRetrievalTool(archive), {
          query: 'connection pool exhausted',
          max_tokens: 400,
        })) as string

        expect(result.match(/\[ref: /g)).toHaveLength(3)
        expect(result).toContain('[section clipped — pass this reference to read it]')
        expect(result.length).toBeLessThanOrEqual(1600)
      })

      it('drops the references whose ranked sections no pattern match survives', async () => {
        const archive = await archiveWith(new InMemoryStorage())

        const result = (await invoke(createRetrievalTool(archive), {
          query: 'connection pool exhausted',
          pattern: 'db-replica-\\d+',
        })) as string

        expect(
          result.startsWith(
            "[references matching query 'connection pool exhausted' matching /db-replica-\\d+/, best first"
          )
        ).toBe(true)
        expect(result).toContain('41| db-replica-04 connection pool exhausted')
        expect(result).not.toContain('tool-c')
      })

      it('leaves out the references whose content is still in the context window', async () => {
        // Every message is archived as it arrives, not only what was offloaded, so without this the
        // conversation the model is already reading is ranked against the content it cannot read.
        const archive = await archiveWith(new InMemoryStorage())
        const inWindow = new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-a',
              status: 'success',
              content: [new TextBlock('db-replica-04 connection pool exhausted')],
            }),
          ],
          trackingId: 'msg-with-result',
        })

        const result = (await invokeInContext(createRetrievalTool(archive), { query: 'connection pool exhausted' }, [
          inWindow,
        ])) as string

        expect(result).not.toContain('[ref: tool-a]')
        expect(result).toContain('[ref: tool-c]')
      })

      it('keeps a tool result whose content a placeholder replaced', async () => {
        // The offloaded block is exactly what the model has no other way to read back, so the id it is
        // stored under stays searchable even though the message holding it is in the window.
        const archive = await archiveWith(new InMemoryStorage())
        const offloaded = new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-a',
              status: 'success',
              content: [offloadPlaceholder('truncate', '[Dropped: tool output]', 'tool-a')],
            }),
          ],
          trackingId: 'msg-with-offloaded-result',
        })

        const result = (await invokeInContext(createRetrievalTool(archive), { query: 'connection pool exhausted' }, [
          offloaded,
        ])) as string

        expect(result).toContain('[ref: tool-a]')
      })

      describe('with a configured search strategy', () => {
        /** A strategy that ranks whole references in the order given, and keeps the storage it was handed. */
        function rankingStrategy(order: string[]): SearchStrategy<InMemoryStorage> & { scoped: InMemoryStorage[] } {
          const scoped: InMemoryStorage[] = []
          return {
            scoped,
            async search(storage: InMemoryStorage): Promise<StorageSearchResult[]> {
              scoped.push(storage)
              const keys = await storage.list('')
              return order.flatMap((id, rank) =>
                keys.filter((key) => key.startsWith(`${id}_`)).map((key) => ({ key, score: order.length - rank }))
              )
            },
          }
        }

        it('orders the references the way the strategy ranked them', async () => {
          const archive = await archiveWith(new InMemoryStorage(rankingStrategy(['tool-c', 'tool-a'])))

          const result = (await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })) as string

          // Scoring the query locally puts tool-a first, so this order is the strategy's and nothing else.
          expect(result.indexOf('[ref: tool-c]')).toBeLessThan(result.indexOf('[ref: tool-a]'))
        })

        it('hands the strategy a storage scoped to this agent own archive', async () => {
          const strategy = rankingStrategy(['tool-a'])
          const storage = new InMemoryStorage(strategy)
          const mine = await archiveWith(storage)
          const theirs = new Archive(storage, 'other-session', 'other-agent')
          await theirs.storeMessage(toolResult('tool-theirs', 'db-replica-09 connection pool exhausted'))

          await invoke(createRetrievalTool(mine), { query: 'connection pool exhausted' })

          // Keys relative to the archive root, so an index built from them covers this archive alone.
          const keys = await strategy.scoped[0]!.list('')
          expect(keys).toContain('tool-a_0')
          expect(keys.filter((key) => key.includes('other-'))).toStrictEqual([])
        })

        it('reads only the references the strategy ranked, when it names enough to fill the list', async () => {
          const named = ['tool-0', 'tool-1', 'tool-2', 'tool-3', 'tool-4']
          const storage = new InMemoryStorage(rankingStrategy(named))
          const archive = new Archive(storage, 'test-session', 'test-agent')
          for (let index = 0; index < 8; index++) {
            await archive.storeMessage(toolResult(`tool-${index}`, 'db-replica-04 connection pool exhausted'))
          }
          using readSpy = vi.spyOn(storage, 'read')

          await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })

          // Asking an index is only worth it if its answer bounds the reads; a scan would read all eight.
          const ids = readSpy.mock.calls.map(([key]) => parseArchiveKey(key.split('/').at(-1)!)?.id)
          expect([...new Set(ids)].sort()).toStrictEqual(named)
        })

        it('stops reading once the strategy has named enough references to fill the list', async () => {
          const named = Array.from({ length: 8 }, (_, index) => `tool-${index}`)
          const storage = new InMemoryStorage(rankingStrategy(named))
          const archive = new Archive(storage, 'test-session', 'test-agent')
          for (const id of named) {
            await archive.storeMessage(toolResult(id, 'db-replica-04 connection pool exhausted'))
          }
          using readSpy = vi.spyOn(storage, 'read')

          const result = (await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })) as string

          // Nothing behind a full list can enter it, so the three it stops before buy only the total.
          const ids = readSpy.mock.calls.map(([key]) => parseArchiveKey(key.split('/').at(-1)!)?.id)
          expect([...new Set(ids)].sort()).toStrictEqual(named.slice(0, 5))
          expect(result).toContain('(top 5, more may match)')
        })

        it('scans the archive rather than hand a host-indexed strategy a view per archive', async () => {
          // The strategy keys its index by where the storage points, so a view per archive opens an index
          // per (session, agent), and one bound to a single index path fails outright on the second.
          const strategy = rankingStrategy(['tool-c', 'tool-a'])
          const storage = new InMemoryStorage(strategy)
          ;(storage as unknown as Record<symbol, boolean>)[HOST_INDEXED] = true
          const archive = await archiveWith(storage)

          const result = (await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })) as string

          expect(strategy.scoped).toStrictEqual([])
          expect(result.indexOf('[ref: tool-a]')).toBeLessThan(result.indexOf('[ref: tool-c]'))
        })

        it('tops up a strategy answer too short to fill the list, keeping its ranking first', async () => {
          const archive = await archiveWith(new InMemoryStorage(rankingStrategy(['tool-b'])))

          const result = (await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })) as string

          // tool-b holds none of the query's words, so the strategy alone named it and the scan found
          // the other two. A strategy orders what it names; the scan fills the rest of the list.
          expect(result.indexOf('[ref: tool-b]')).toBeLessThan(result.indexOf('[ref: tool-a]'))
          expect(result).toContain('[ref: tool-c]')
        })

        it('scans the archive when the strategy ranks nothing', async () => {
          // An index need not hold every entry, so an empty answer is a gap in it rather than an empty
          // archive. Reporting that nothing matches is the scan's to do.
          const archive = await archiveWith(
            new InMemoryStorage({ searchStrategy: { search: () => Promise.resolve([]) } })
          )

          const result = (await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })) as string

          expect(result.indexOf('[ref: tool-a]')).toBeLessThan(result.indexOf('[ref: tool-c]'))
        })

        it('finds a word opening a line that the default keyword index does not', async () => {
          // KeywordSearchStrategy scores the stored JSON, where a word opening a line reaches it glued
          // to the escape before it. Without the scan behind it, a query for that word answers that the
          // archive holds nothing on it.
          const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
          const log = ['deploy step 4 of 9 starting', 'TypeError: handler is not a function'].join('\n')
          await archive.storeMessage(toolResult('tool-log', log))

          const result = (await invoke(createRetrievalTool(archive), { query: 'TypeError' })) as string

          expect(result).toContain('[ref: tool-log]')
          expect(result).toContain('TypeError: handler is not a function')
        })

        it('shows a reference the strategy ranked whose text lacks the query words', async () => {
          const archive = await archiveWith(new InMemoryStorage(rankingStrategy(['tool-b'])))

          const result = (await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })) as string

          // A vector index ranks on meaning, so the query's own words need not appear in what it ranked.
          // Dropping it for that would throw away the hit the index was asked for.
          expect(result).toContain('[ref: tool-b]')
          expect(result).toContain('deploy finished, all checks green')
        })

        it('scans the archive when the backend has no search of its own', async () => {
          const backing = new InMemoryStorage()
          // A custom backend: no `namespace()`, so there is no scoped instance to hand a strategy.
          const archive = await archiveWith({
            write: (key, data) => backing.write(key, data),
            read: (key) => backing.read(key),
            delete: (key) => backing.delete(key),
            list: (query: string) => backing.list(query),
          })

          const result = (await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })) as string

          expect(result.indexOf('[ref: tool-a]')).toBeLessThan(result.indexOf('[ref: tool-c]'))
        })

        it('scans the archive when the strategy cannot answer', async () => {
          // A strategy already bound to another directory throws rather than returning nothing. The
          // archive is still readable, so a lexically scored scan beats reporting that nothing matches.
          const archive = await archiveWith(
            new InMemoryStorage({
              searchStrategy: { search: () => Promise.reject(new Error('dbPath already indexes another directory')) },
            })
          )

          const result = (await invoke(createRetrievalTool(archive), { query: 'connection pool exhausted' })) as string

          expect(result.indexOf('[ref: tool-a]')).toBeLessThan(result.indexOf('[ref: tool-c]'))
        })
      })

      it('leaves out a message whose own text is in the window behind a marker for other messages', async () => {
        const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
        const carrier = new Message({
          role: 'assistant',
          content: [
            new TextBlock('the docs were updated to describe the connection pool'),
            offloadPlaceholder('drop', '[Dropped: earlier messages, ~1,200 tokens]', 'removed-9f3c'),
          ],
          trackingId: 'msg-docs',
        })
        await archive.storeMessage(carrier)

        const result = (await invokeInContext(createRetrievalTool(archive), { query: 'docs updated' }, [
          carrier,
        ])) as string

        expect(result).toBe("No offloaded content matches query 'docs updated'.")
      })

      it('keeps a message whose own block a marker it carries stands for', async () => {
        const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
        const original = new Message({
          role: 'assistant',
          content: [new TextBlock('the docs were updated to describe the connection pool')],
          trackingId: 'msg-docs',
        })
        await archive.storeMessage(original)
        const offloaded = original.with({
          content: [offloadPlaceholder('truncate', '[Truncated: assistant text]', 'msg-docs_0')],
        })

        const result = (await invokeInContext(createRetrievalTool(archive), { query: 'docs updated' }, [
          offloaded,
        ])) as string

        expect(result).toContain('[ref: msg-docs]')
      })

      it('says so when the pattern excludes every reference the query found', async () => {
        const archive = await archiveWith(new InMemoryStorage())

        const result = await invoke(createRetrievalTool(archive), {
          query: 'connection pool exhausted',
          pattern: 'ECONNREFUSED',
        })

        expect(result).toBe(
          "No offloaded content answering query 'connection pool exhausted' also matches /ECONNREFUSED/. " +
            'Drop the pattern to see what the query alone finds.'
        )
      })
    })

    describe('by pattern', () => {
      it('greps every offloaded entry and names the references that match', async () => {
        const archive = await archiveWith(new InMemoryStorage())

        const result = (await invoke(createRetrievalTool(archive), { pattern: 'pool' })) as string

        expect(result).toMatch(/^\[references matching pattern \/pool\/, most matches first/)
        expect(result).toContain('41| db-replica-04 connection pool exhausted')
        expect(result).toContain('41| note: the pool sizes were raised last week')
        expect(result).not.toContain('tool-b')
      })

      it('matches a regex, not only a literal', async () => {
        const archive = await archiveWith(new InMemoryStorage())

        const result = (await invoke(createRetrievalTool(archive), { pattern: 'db-replica-\\d+' })) as string

        expect(result).toContain('[ref: tool-a]')
        expect(result).not.toContain('[ref: tool-c]')
      })

      it('lists the reference with the most matching passages first', async () => {
        const storage = new InMemoryStorage()
        const archive = new Archive(storage, 'test-session', 'test-agent')
        const spaced = Array.from({ length: 30 }, (_, index) => (index % 12 === 0 ? 'timeout here' : `row ${index}`))
        await archive.storeMessage(toolResult('tool-one', 'a single timeout'))
        await archive.storeMessage(toolResult('tool-many', spaced.join('\n')))

        const result = (await invoke(createRetrievalTool(archive), { pattern: 'timeout' })) as string

        expect(result.indexOf('[ref: tool-many] showing 3 of 3 sections')).toBeLessThan(
          result.indexOf('[ref: tool-one] showing 1 of 1 section')
        )
      })

      it('shows the passage holding the most matching lines first', async () => {
        const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
        const filler = Array.from({ length: 20 }, (_, index) => `row ${index}`)
        const lines = ['one timeout', ...filler, 'timeout', 'timeout', 'timeout', ...filler]
        await archive.storeMessage(toolResult('tool-dense', lines.join('\n')))

        // Budgeted for one of the two sections, so which one it is says how they were ranked.
        const result = (await invoke(createRetrievalTool(archive), { pattern: 'timeout', max_tokens: 100 })) as string

        expect(result).toContain('showing 1 of 2 sections')
        expect(result).toContain('| timeout')
        expect(result).not.toContain('| one timeout')
      })

      it('counts a matching line sitting on a passage own last line', async () => {
        const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
        const pad = ` ${'x'.repeat(110)}`
        const lines = ['timeout', 'row 0', 'row 1', 'row 2', 'timeout', 'timeout'].map((line) => line + pad)
        await archive.storeMessage(toolResult('tool-edge', lines.join('\n')))

        // At one line of context the denser passage holds its second match on its own last line, and
        // the budget fits one passage, so which one is shown says how the two were ranked.
        const result = (await invoke(createRetrievalTool(archive), {
          pattern: 'timeout',
          context_lines: 1,
          max_tokens: 150,
        })) as string

        expect(result).toContain('showing 1 of 2 sections')
        expect(result).toContain(`  4| row 2${pad}`)
        expect(result).not.toContain(`  2| row 0${pad}`)
      })

      it('says so when nothing matches', async () => {
        const archive = await archiveWith(new InMemoryStorage())

        const result = await invoke(createRetrievalTool(archive), { pattern: 'kubernetes' })

        expect(result).toBe('No offloaded content matches pattern /kubernetes/.')
      })

      it('reports how many references matched when it lists only the first few', async () => {
        const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
        for (let index = 0; index < 8; index++) {
          await archive.storeMessage(toolResult(`tool-${index}`, 'request timed out'))
        }

        const result = (await invoke(createRetrievalTool(archive), { pattern: 'timed out' })) as string

        expect(result).toContain('(top 5 of 8)')
        expect(result.match(/\[ref: /g)).toHaveLength(5)
      })

      it('stays within max_tokens across references', async () => {
        const archive = await archiveWith(new InMemoryStorage())

        const result = (await invoke(createRetrievalTool(archive), { pattern: 'row|pool', max_tokens: 100 })) as string

        expect(result.length).toBeLessThanOrEqual(400)
      })

      it('shows the best section of a reference whose sections are longer than an equal share', async () => {
        // An equal share leaves a best-ranked reference listed with nothing shown, and the room its own
        // share could not fit rolls on to a worse-ranked one.
        const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
        const wide = Array.from({ length: 12 }, () => 'x'.repeat(400)).join('\n')
        const text = ['request timed out', wide, 'request timed out', wide].join('\n')
        await archive.storeMessage(toolResult('tool-wide', text))
        for (let index = 0; index < 4; index++) {
          await archive.storeMessage(toolResult(`tool-${index}`, 'request timed out'))
        }

        const result = (await invoke(createRetrievalTool(archive), { pattern: 'timed out' })) as string

        expect(result).toContain('[ref: tool-wide] showing 1 of 2 sections')
      })

      it('shares the budget across references rather than letting the first spend it', async () => {
        const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
        const lines = Array.from({ length: 40 }, (_, index) => (index % 4 === 0 ? 'request timed out' : `row ${index}`))
        for (let index = 0; index < 5; index++) {
          await archive.storeMessage(toolResult(`tool-${index}`, lines.join('\n')))
        }

        const result = (await invoke(createRetrievalTool(archive), { pattern: 'timed out', max_tokens: 450 })) as string

        expect(result.match(/\[ref: /g)).toHaveLength(5)
        expect(result).not.toContain('showing 0 of')
      })
    })
  })
})
