import { describe, it, expect } from 'vitest'
import { createRetrievalTool, RETRIEVAL_TOOL_NAME } from '../retrieval-tool.js'
import { Archive } from '../archive.js'
import { AgentGraph } from '../graph/agent-graph.js'
import { InMemoryStorage } from '../../storage/in-memory-storage.js'
import { ImageBlock } from '../../types/media.js'
import { JsonBlock, Message, TextBlock, ToolResultBlock, ToolUseBlock } from '../../types/messages.js'
import type { JSONValue } from '../../types/json.js'
import { collectGenerator } from '../../__fixtures__/model-test-helpers.js'
import { createMockContext } from '../../__fixtures__/tool-helpers.js'
import { createMockAgent } from '../../__fixtures__/agent-helpers.js'

function invoke(retrievalTool: ReturnType<typeof createRetrievalTool>, input: unknown): Promise<unknown> {
  return (retrievalTool as unknown as { invoke(input: unknown): Promise<unknown> }).invoke(input)
}

function encodeJSON(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value))
}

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

  it('describes itself with examples that no model would copy as a real query or reference', () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')

    const description = createRetrievalTool(archive).description

    expect(description).not.toContain('discount rounding')
    expect(description).not.toContain('toolu_abc')
    expect(description).toContain('{ reference: "<id from a placeholder>" }')
    expect(description).toContain('{ query: "<words from the content you need>" }')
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
        'If that is what you passed, the content is unavailable — do not retry.'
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
        new TextBlock(`${'b'.repeat(10)}\n\n[truncated]`),
      ])
    })

    it('returns media as media and cuts only the text to the result budget', async () => {
      const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
      await archive.store('tool-1', 0, encodeJSON({ image: { format: 'png', source: { bytes: 'iVBORw0KGgo=' } } }))
      await archive.store('tool-1', 1, encodeJSON({ text: 'x'.repeat(100) }))
      const retrievalTool = createRetrievalTool(archive, 10)

      const result = (await invoke(retrievalTool, { reference: 'tool-1' })) as unknown[]

      expect(result[0]).toBeInstanceOf(ImageBlock)
      expect(result[1]).toEqual(new TextBlock(`${'x'.repeat(40)}\n\n[truncated]`))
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
      expect(result[2]).toEqual(new TextBlock(`${'x'.repeat(40 - '\n---\n[user]'.length)}\n\n[truncated]`))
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
      expect((result.content[0] as TextBlock).text).toContain('do not retry')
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
})

describe('retrieval tool query', () => {
  async function archiveWith(entries: Record<string, string>): Promise<Archive> {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    for (const [id, text] of Object.entries(entries)) await archive.store(id, 0, encodeJSON({ text }))
    return archive
  }

  it('ranks offloaded content by the query and names each match by its reference', async () => {
    const archive = await archiveWith({
      'tu-1': 'invoice totals\nfunction applyDiscount(total) {\n  return round(total * 0.9)\n}',
      'tu-2': 'build log\nall 42 tests passed',
      'tu-3': 'discount policy: rounding happens after the discount is applied',
    })

    const result = await invoke(createRetrievalTool(archive), { query: 'discount rounding' })

    expect(result).toBe(
      "2 matches for 'discount rounding'. Pass a [ref: <id>] as reference to read one in full.\n\n" +
        '[ref: tu-3]\n  L1: discount policy: rounding happens after the discount is applied\n\n' +
        '[ref: tu-1]\n  L3: return round(total * 0.9)'
    )
  })

  it('says so when nothing matches', async () => {
    const archive = await archiveWith({ 'tu-1': 'nothing relevant' })
    expect(await invoke(createRetrievalTool(archive), { query: 'kubernetes' })).toBe(
      "No offloaded content matches 'kubernetes'."
    )
  })

  it('keeps the result within the query budget', async () => {
    const line = 'discount '.repeat(20)
    const entries = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`tu-${index}`, Array(12).fill(line).join('\n')])
    )
    const result = (await invoke(createRetrievalTool(await archiveWith(entries)), { query: 'discount' })) as string
    expect(result.length).toBeLessThanOrEqual(2_400 * 4 + '\n[truncated]'.length)
    expect(result).toMatch(/\[truncated\]$/)
  })

  it('ranks a tool result above a user message that shares the query words', async () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    await archive.storeMessage(
      new Message({ role: 'user', content: [new TextBlock('Fetch the deploy log for run 42 and summarize it')] })
    )
    await archive.storeMessage(
      new Message({
        role: 'user',
        content: [
          new ToolResultBlock({
            toolUseId: 'tooluse_log',
            status: 'success',
            content: [new TextBlock('deploy log\nrun 42 failed at step 3')],
          }),
        ],
      })
    )

    const result = (await invoke(createRetrievalTool(archive), { query: 'deploy log run 42' })) as string

    expect(result).toContain('2 matches')
    expect(result.indexOf('[ref: tooluse_log]')).toBeGreaterThan(-1)
    expect(result.indexOf('[ref: tooluse_log]')).toBeLessThan(result.indexOf('Fetch the deploy log'))
  })

  it.each([
    [{ query: 'x', reference: 'tu-1' }, 'pass query on its own'],
    [{ query: 'x', pattern: 'y' }, 'pass query on its own'],
    [{ query: '  ' }, 'query is empty'],
    [{}, 'or a query to search for one'],
  ])('rejects %j', async (input, message) => {
    const archive = await archiveWith({ 'tu-1': 'x' })
    await expect(invoke(createRetrievalTool(archive), input)).rejects.toThrow(message)
  })
})

describe('retrieval tool query with a graph', () => {
  const INVOICE = 'invoice discount rounding happens after tax\nthe total is wrong by one cent'

  function exchange(toolUseId: string, name: string, input: Record<string, string>, text: string): Message[] {
    return [
      new Message({ role: 'assistant', content: [new ToolUseBlock({ name, toolUseId, input })] }),
      new Message({
        role: 'user',
        content: [new ToolResultBlock({ toolUseId, status: 'success', content: [new TextBlock(text)] })],
      }),
    ]
  }

  function retrievalOver(...exchanges: Message[][]) {
    const messages = [
      new Message({ role: 'user', content: [new TextBlock('Why is the total wrong?')] }),
      ...exchanges.flat(),
    ]
    const graph = new AgentGraph(createMockAgent({ messages }), {})
    return createRetrievalTool(new Archive(new InMemoryStorage(), 'test-session', 'test-agent'), undefined, graph)
  }

  const read = exchange('tu-1', 'read', { path: 'invoice.ts' }, INVOICE)

  it('lists a source once when an earlier reference read copied it', async () => {
    const retrieval = retrievalOver(read, exchange('tu-2', RETRIEVAL_TOOL_NAME, { reference: 'tu-1' }, INVOICE))

    const result = (await invoke(retrieval, { query: 'discount rounding' })) as string

    expect(result).toContain('1 match for')
    expect(result).toContain('[ref: a-1] read invoice.ts')
    expect(result).not.toContain('a-1.2')
  })

  it('leaves out an earlier query result whose text matches', async () => {
    const earlier = (await invoke(retrievalOver(read), { query: 'discount rounding' })) as string
    const retrieval = retrievalOver(
      read,
      exchange('tu-2', RETRIEVAL_TOOL_NAME, { query: 'discount rounding' }, earlier)
    )

    const result = (await invoke(retrieval, { query: 'discount rounding' })) as string

    expect(result).toContain('1 match for')
    expect(result).toContain('[ref: a-1] read invoice.ts')
    expect(result).not.toContain('a-1.2')
  })

  it('still returns the content of a source read again by reference', async () => {
    const retrieval = retrievalOver(read, exchange('tu-2', RETRIEVAL_TOOL_NAME, { reference: 'tu-1' }, INVOICE))

    expect(await invoke(retrieval, { reference: 'tu-1' })).toContain(INVOICE)
    expect(await invoke(retrieval, { reference: 'a-1' })).toContain(INVOICE)
  })
})

describe('retrieval tool reference not found', () => {
  it('lists the archive refs that exist and no longer says to give up', async () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    await archive.storeMessage(new Message({ role: 'user', content: [new TextBlock('a request')] }))
    for (const id of ['tooluse_a', 'tooluse_b']) await archive.store(id, 0, encodeJSON({ text: id }))

    const failure = invoke(createRetrievalTool(archive), { reference: 'toolu_abc' })

    await expect(failure).rejects.toThrow('reference not found: toolu_abc')
    await expect(failure).rejects.toThrow('Refs that exist: tooluse_a, tooluse_b.')
    await expect(failure).rejects.not.toThrow('do not retry')
  })

  it('lists at most ten refs', async () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    for (let index = 0; index < 12; index++) await archive.store(`tooluse_${index}`, 0, encodeJSON({ text: 'x' }))

    const error = (await invoke(createRetrievalTool(archive), { reference: 'nope' }).catch((e: Error) => e)) as Error

    expect(error.message.match(/tooluse_/g)).toHaveLength(10)
  })

  it('keeps the terminal message when nothing is archived', async () => {
    const archive = new Archive(new InMemoryStorage(), 'test-session', 'test-agent')
    await expect(invoke(createRetrievalTool(archive), { reference: 'nope' })).rejects.toThrow('do not retry')
  })
})
