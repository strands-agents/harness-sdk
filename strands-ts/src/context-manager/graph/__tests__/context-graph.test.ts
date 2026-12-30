import { describe, expect, it, vi } from 'vitest'
import { ContextGraph, GRAPH_STATE_VERSION } from '../context-graph.js'
import { AgentGraph, GRAPH_STATE_KEY } from '../agent-graph.js'
import { isTurnBoundary, scan } from '../scan.js'
import { Message, TextBlock, ToolResultBlock, ToolUseBlock } from '../../../types/messages.js'
import type { JSONValue } from '../../../types/json.js'
import type { LocalAgent } from '../../../types/agent.js'
import { createMockAgent } from '../../../__fixtures__/agent-helpers.js'
import { offloadPlaceholder } from '../../placeholder.js'
import { logger } from '../../../logging/logger.js'
import type { GraphSource } from '../types.js'

let ids = 0
function msg(role: 'user' | 'assistant', ...content: Message['content']): Message {
  return new Message({ role, content, trackingId: `m-${++ids}` })
}
const user = (text: string): Message => msg('user', new TextBlock(text))
const say = (text: string): Message => msg('assistant', new TextBlock(text))
const call = (toolUseId: string, name: string, input: Record<string, JSONValue>): Message =>
  msg('assistant', new ToolUseBlock({ name, toolUseId, input }))
const result = (toolUseId: string, text: string): Message =>
  msg('user', new ToolResultBlock({ toolUseId, status: 'success', content: [new TextBlock(text)] }))

/** The billing session from the design's Card example, cut to three turns. */
function session(): Message[] {
  return [
    user('Invoices over $1,000 show the wrong total'),
    call('tu-1', 'read', { path: 'src/billing/invoice.ts' }),
    result('tu-1', 'class Invoice {\n  total() { return applyDiscount(this.sum) }\n}\n'.repeat(40)),
    call('tu-2', 'grep', { pattern: 'applyDiscount' }),
    result('tu-2', 'src/billing/invoice.ts:2: applyDiscount\nsrc/billing/discount.ts:9: export function applyDiscount'),
    say('The discount rounds before tax.'),
    user('run the tests'),
    call('tu-3', 'bash', { command: 'npm test' }),
    result('tu-3', '2 failing\ninvoice.test.ts > rounds half-cent\nexpected 1050.01, received 1050.00'),
    say('Two tests fail on rounding.'),
    user('show me the earlier read again'),
    call('tu-4', 'retrieve_context', { reference: 'tu-1' }),
    result('tu-4', 'class Invoice { ... }'),
  ]
}

async function graphOf(messages: Message[], options: ConstructorParameters<typeof ContextGraph>[0] = {}) {
  const graph = new ContextGraph(options)
  await graph.sync(messages)
  return graph
}

describe('scan', () => {
  it('opens a turn on user text and not on a tool result', () => {
    expect(isTurnBoundary(user('hi'))).toBe(true)
    expect(isTurnBoundary(result('tu-1', 'x'))).toBe(false)
    expect(isTurnBoundary(say('hi'))).toBe(false)
  })

  it('never mutates the messages, and gives the same scan twice', () => {
    const messages = session()
    const before = JSON.stringify(messages.map((message) => message.toJSON()))
    expect(scan(messages)).toStrictEqual(scan(messages))
    expect(JSON.stringify(messages.map((message) => message.toJSON()))).toBe(before)
  })

  it('scans a result delivered twice under one tool use id into one Card and one tool link', () => {
    const scanned = scan([...session().slice(0, 3), result('tu-1', 'class Invoice again')])

    expect(scanned.cards.filter((card) => card.key === 'tu-1')).toHaveLength(1)
    expect(scanned.links.filter((link) => link.kind === 'tool' && link.to === 'tu-1')).toHaveLength(1)
  })
})

describe('ContextGraph', () => {
  it('builds one subject Card per turn and one artifact Card per tool result', async () => {
    const graph = await graphOf(session())

    expect(graph.cards.map((card) => [card.id, card.kind, card.title])).toStrictEqual([
      ['t-1', 'subject', 'user: "Invoices over $1,000 show the wrong total" · read, grep (35 tok)'],
      ['a-1', 'artifact', 'read src/billing/invoice.ts (630 tok)'],
      ['a-1.2', 'artifact', 'grep "applyDiscount" (24 tok)'],
      ['t-2', 'subject', 'user: "run the tests" · bash (17 tok)'],
      ['a-2', 'artifact', 'bash "npm test" (20 tok)'],
      ['t-3', 'subject', 'user: "show me the earlier read again" · retrieve_context (13 tok)'],
      ['a-3', 'artifact', 'retrieve_context (6 tok)'],
    ])
  })

  it.each([
    ['a Card id', 'a-1.2'],
    ["a Card's tool use id", 'tu-2'],
  ])('links a retrieval result to the Card it retrieved by %s', async (_name, reference) => {
    const messages = session().slice(0, 10)
    messages.push(
      user('what did grep find?'),
      call('tu-4', 'retrieve_context', { reference }),
      result('tu-4', 'src/billing/invoice.ts:2: applyDiscount')
    )
    const graph = await graphOf(messages)

    expect(graph.links.filter((link) => link.from === 'a-3' && link.kind === 'artifact')).toStrictEqual([
      { kind: 'artifact', from: 'a-3', to: 'a-1.2', weight: 1 },
    ])
  })

  it('records structure: messages, refs, tool names and paths', async () => {
    const messages = session()
    const graph = await graphOf(messages)

    expect(graph.card('t-1')).toMatchObject({
      messageIds: messages.slice(0, 6).map((message) => message.trackingId),
      toolNames: ['read', 'grep'],
      paths: ['src/billing/invoice.ts'],
      refs: [],
    })
    expect(graph.card('a-1')).toMatchObject({
      messageIds: [messages[2]!.trackingId],
      refs: ['tu-1'],
      toolUseId: 'tu-1',
      paths: ['src/billing/invoice.ts'],
    })
  })

  it('links turns by follows, calls to results by tool, and citations and retrievals by artifact', async () => {
    const graph = await graphOf(session())

    expect(graph.links).toStrictEqual([
      { kind: 'tool', from: 't-1', to: 'a-1', weight: 1, label: 'read' },
      { kind: 'tool', from: 't-1', to: 'a-1.2', weight: 1, label: 'grep' },
      { kind: 'follows', from: 't-2', to: 't-1', weight: 1 },
      { kind: 'tool', from: 't-2', to: 'a-2', weight: 1, label: 'bash' },
      { kind: 'follows', from: 't-3', to: 't-2', weight: 1 },
      { kind: 'tool', from: 't-3', to: 'a-3', weight: 1, label: 'retrieve_context' },
      { kind: 'artifact', from: 't-3', to: 'a-1', weight: 1 },
      { kind: 'artifact', from: 'a-3', to: 'a-1', weight: 1 },
    ])
  })

  it('links a placeholder citing a ref to the Card behind it', async () => {
    const messages = session()
    messages.push(user('summarize'), say(`earlier: ${offloadPlaceholder('truncate', 'cut', 'tu-3_0').text}`))
    const graph = await graphOf(messages)

    expect(graph.links).toContainEqual({ kind: 'artifact', from: 't-4', to: 'a-2', weight: 1 })
  })

  it('describes by rule: numeric lines verbatim, tags', async () => {
    const graph = await graphOf(session())

    expect(graph.card('a-2')!.description).toBe('tags: invoice.test.ts\n2 failing\nexpected 1050.01, received 1050.00')
    // `this.sum` is in one Card, `applyDiscount` in two: the rarer comes first.
    expect(graph.card('a-1')!.description).toBe('paths: src/billing/invoice.ts; tags: this.sum, applyDiscount')
  })

  it('stores no message text beyond titles and descriptions', async () => {
    const graph = await graphOf(session())
    expect(JSON.stringify(graph.cards)).not.toContain('The discount rounds before tax.')
  })

  it('resolves a Card by id, tool use id or archive key', async () => {
    const graph = await graphOf(session())

    expect(graph.resolve('a-2')?.id).toBe('a-2')
    expect(graph.resolve('tu-3')?.id).toBe('a-2')
    expect(graph.resolve('tu-3_0')?.id).toBe('a-2')
    expect(graph.resolve('nope')).toBeUndefined()
  })

  it('keeps ids stable when earlier messages are removed, and keeps those Cards as detached', async () => {
    const messages = session()
    const graph = await graphOf(messages)
    await graph.sync(messages.slice(6))

    expect(graph.cards.map((card) => card.id)).toStrictEqual(['t-1', 'a-1', 'a-1.2', 't-2', 'a-2', 't-3', 'a-3'])
    expect(graph.contentOf('a-1')).toBeUndefined()
    expect(graph.contentOf('a-2')?.text).toContain('2 failing')
  })

  it('numbers new turns after the last one it has seen', async () => {
    const messages = session()
    const graph = await graphOf(messages)
    await graph.sync([...messages.slice(6), user('next')])

    expect(graph.cards.at(-1)!.id).toBe('t-4')
  })

  describe('maxCards', () => {
    it('merges the oldest Title-only Cards into a span Card that keeps their refs', async () => {
      const messages = session()
      const graph = await graphOf(messages, { maxCards: 5 })
      await graph.sync(messages.slice(6))

      expect(graph.cards.map((card) => card.id)).toStrictEqual(['s-1', 't-2', 'a-2', 't-3', 'a-3'])
      expect(graph.card('s-1')).toMatchObject({
        kind: 'span',
        title: 'turns 1-1: 3 earlier cards',
        refs: ['tu-1', 'tu-2'],
        merged: ['t-1', 'a-1', 'a-1.2'],
      })
      expect(graph.resolve('tu-2')?.id).toBe('s-1')
    })

    it('merges Cards committed to title, and never a Card still shown', async () => {
      const messages = session()
      const graph = await graphOf(messages, { maxCards: 6 })
      expect(graph.cards).toHaveLength(7)

      graph.commit('a-1', 'title')
      graph.commit('a-1.2', 'title')
      await graph.sync(messages)

      expect(graph.cards.map((card) => card.id)).toStrictEqual(['s-1', 't-1', 't-2', 'a-2', 't-3', 'a-3'])
    })

    it('rejects a cap below 2', () => {
      expect(() => new ContextGraph({ maxCards: 1 })).toThrow('graph maxCards must be at least 2, got 1')
    })
  })

  describe('committed resolutions', () => {
    it('only go down', async () => {
      const graph = await graphOf(session())
      graph.commit('a-1', 'description')
      graph.commit('a-1', 'full')
      expect(graph.committedResolution('a-1')).toBe('description')
      graph.commit('a-1', 'title')
      expect(graph.committedResolution('a-1')).toBe('title')
    })
  })

  it('gives every Card its own id when a result is delivered twice', async () => {
    const messages = session()
    messages.splice(3, 0, result('tu-1', 'class Invoice again'))

    const graph = await graphOf(messages)

    const ids = graph.cards.map((card) => card.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(graph.links.filter((link) => link.kind === 'tool' && link.to === 'a-1')).toHaveLength(1)
  })

  describe('sources', () => {
    it('add links and replace the rule-built description', async () => {
      const source: GraphSource = {
        describe: (card) => (card.id === 'a-1' ? 'class Invoice L1-3' : undefined),
        observe: (card) =>
          card.id === 'a-2' ? [{ kind: 'code', to: 'a-1', weight: 0.5, label: 'references Invoice' }] : [],
      }
      const graph = await graphOf(session(), { sources: [source] })

      expect(graph.card('a-1')!.description).toBe('class Invoice L1-3')
      expect(graph.links).toContainEqual({
        kind: 'code',
        from: 'a-2',
        to: 'a-1',
        weight: 0.5,
        label: 'references Invoice',
      })
    })

    it('are asked once per Card', async () => {
      const describeCard = vi.fn(() => undefined)
      const messages = session()
      const graph = await graphOf(messages, { sources: [{ describe: describeCard }] })
      await graph.sync(messages)

      expect(describeCard).toHaveBeenCalledTimes(7)
    })

    it('that fail or never answer leave the Card as the scan built it', async () => {
      vi.useFakeTimers()
      try {
        const failing: GraphSource = {
          describe: () => Promise.reject(new Error('down')),
          observe: () => Promise.reject(new Error('down')),
        }
        const hanging: GraphSource = { describe: () => new Promise(() => {}) }
        const pending = graphOf(session(), { sources: [failing, hanging] })
        await vi.runAllTimersAsync()
        const graph = await pending

        expect(graph.card('a-2')!.description).toBe(
          'tags: invoice.test.ts\n2 failing\nexpected 1050.01, received 1050.00'
        )
        expect(graph.links.filter((link) => link.kind === 'code')).toStrictEqual([])
      } finally {
        vi.useRealTimers()
      }
    })

    describe('that fail', () => {
      /** Fails on the Card `a-2` for its first `failures` asks, then links it to `a-1`. */
      function flaky(failures: number, asked: string[] = []): GraphSource {
        let failed = 0
        return {
          describe: (card) => void asked.push(card.id),
          observe: (card) => {
            if (card.id !== 'a-2') return []
            if (failed++ < failures) throw new Error('down')
            return [{ kind: 'code', to: 'a-1', weight: 0.5 }]
          },
        }
      }
      const codeLinks = (graph: ContextGraph) => graph.links.filter((link) => link.kind === 'code')

      it('are asked again on a later sync, and only about the Card they failed on', async () => {
        const asked: string[] = []
        const messages = session()
        const graph = await graphOf(messages, { sources: [flaky(1, asked)] })
        expect(codeLinks(graph)).toStrictEqual([])

        await graph.sync(messages)
        await graph.sync(messages)

        expect(codeLinks(graph)).toStrictEqual([{ kind: 'code', from: 'a-2', to: 'a-1', weight: 0.5 }])
        expect(asked.filter((id) => id === 'a-2')).toHaveLength(2)
        expect(asked.filter((id) => id === 'a-1')).toHaveLength(1)
      })

      it('are asked at most three times about a Card', async () => {
        const asked: string[] = []
        const messages = session()
        const graph = await graphOf(messages, { sources: [flaky(Infinity, asked)] })
        for (let sync = 0; sync < 5; sync++) await graph.sync(messages)

        expect(asked.filter((id) => id === 'a-2')).toHaveLength(3)
        expect(codeLinks(graph)).toStrictEqual([])
      })

      it('log one warning for a Card they still fail on after the last ask, and none while a retry is left', async () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const messages = session()
        const graph = await graphOf(messages, { sources: [flaky(Infinity)] })
        await graph.sync(messages)
        expect(warn).not.toHaveBeenCalled()

        await graph.sync(messages)
        await graph.sync(messages)

        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn.mock.calls[0]![0]).toMatch(/^card=<a-2>, attempts=<3> \| /)
        warn.mockRestore()
      })

      it('log nothing when a retry succeeds', async () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const messages = session()
        const graph = await graphOf(messages, { sources: [flaky(2)] })
        await graph.sync(messages)
        await graph.sync(messages)

        expect(warn).not.toHaveBeenCalled()
        warn.mockRestore()
      })

      it('do not stop observe from running in the same ask, and add its link once when asked again', async () => {
        const messages = session()
        const source: GraphSource = {
          describe: (card) => {
            if (card.id === 'a-2' && !described.done) {
              described.done = true
              throw new Error('down')
            }
            return undefined
          },
          observe: (card) => (card.id === 'a-2' ? [{ kind: 'code', to: 'a-1', weight: 0.5 }] : []),
        }
        const described = { done: false }
        const graph = await graphOf(messages, { sources: [source] })
        expect(codeLinks(graph)).toHaveLength(1)

        await graph.sync(messages)

        expect(codeLinks(graph)).toHaveLength(1)
      })

      it('do not make a source that answered ask again', async () => {
        const answered = vi.fn(() => undefined)
        const messages = session()
        const graph = await graphOf(messages, { sources: [{ describe: answered }, flaky(1)] })
        await graph.sync(messages)

        expect(answered).toHaveBeenCalledTimes(7)
      })
    })

    describe('that are slow', () => {
      const answersAfter = (ms: number): GraphSource => ({
        describe: (card) =>
          card.id === 'a-1' ? new Promise((resolve) => setTimeout(() => resolve('slow description'), ms)) : undefined,
      })

      async function describedAfter(ms: number, options: { sourceTimeoutMs?: number }) {
        vi.useFakeTimers()
        try {
          const pending = graphOf(session(), { sources: [answersAfter(ms)], ...options })
          await vi.runAllTimersAsync()
          return (await pending).card('a-1')!.description
        } finally {
          vi.useRealTimers()
        }
      }

      it('are not cut off within the default timeout', async () => {
        expect(await describedAfter(10_000, {})).toBe('slow description')
      })

      it('are cut off after sourceTimeoutMs', async () => {
        expect(await describedAfter(1_000, { sourceTimeoutMs: 500 })).not.toBe('slow description')
      })
    })

    it('drop a link to a Card that does not exist', async () => {
      const graph = await graphOf(session(), { sources: [{ observe: () => [{ kind: 'code', to: 'zz', weight: 1 }] }] })
      expect(graph.links.filter((link) => link.kind === 'code')).toStrictEqual([])
    })
  })
})

describe('persistence', () => {
  it('round-trips through JSON: ids, detached Cards, spans, source output and commits come back', async () => {
    const messages = session()
    const source: GraphSource = { describe: (card) => (card.id === 't-2' ? 'ran the suite' : undefined) }
    const graph = await graphOf(messages, { sources: [source], maxCards: 6 })
    graph.commit('a-1', 'title')
    graph.commit('a-1.2', 'title')
    await graph.sync(messages.slice(6))

    const restored = new ContextGraph({ maxCards: 6 })
    expect(restored.load(JSON.parse(JSON.stringify(graph.toJSON())))).toBe(true)
    await restored.sync(messages.slice(6))

    expect(restored.cards).toStrictEqual(graph.cards)
    expect(restored.links).toStrictEqual(graph.links)
    expect(restored.card('t-2')!.description).toBe('ran the suite')
  })

  describe('source state', () => {
    const keeping = (): GraphSource & { loaded: JSONValue[] } => {
      const loaded: JSONValue[] = []
      return { loaded, saveState: () => ({ seen: 2 }), loadState: (state) => void loaded.push(state) }
    }

    it('is saved by a source and handed back to the source at the same position on load', async () => {
      const graph = await graphOf(session(), { sources: [{}, keeping()] })
      const restoredSource = keeping()
      const restored = new ContextGraph({ sources: [{}, restoredSource] })

      expect(restored.load(JSON.parse(JSON.stringify(graph.toJSON())))).toBe(true)

      expect(restoredSource.loaded).toStrictEqual([{ seen: 2 }])
    })

    it('is absent from state saved before sources could save, which still loads', async () => {
      const state = (await graphOf(session())).toJSON() as Record<string, JSONValue>
      delete state.sourceState
      delete state.observed
      const source = keeping()
      const restored = new ContextGraph({ sources: [source] })

      expect(restored.load(state)).toBe(true)
      expect(source.loaded).toStrictEqual([])
    })
  })

  describe('malformed source fields', () => {
    /** Links `a-2` to `a-1` and nothing else, remembers `{ seen: 2 }`, and records what it is asked and loaded. */
    function recording() {
      const asked: string[] = []
      const loaded: JSONValue[] = []
      const source: GraphSource = {
        observe: (card) => {
          asked.push(card.id)
          return card.id === 'a-2' ? [{ kind: 'code', to: 'a-1', weight: 0.5 }] : []
        },
        saveState: () => ({ seen: 2 }),
        loadState: (state) => void loaded.push(state),
      }
      return { source, asked, loaded }
    }

    async function restoredWith(patch: Record<string, unknown>) {
      const messages = session()
      const saved = recording()
      const state = { ...((await graphOf(messages, { sources: [saved.source] })).toJSON() as object), ...patch }
      const restoring = recording()
      const restored = new ContextGraph({ sources: [restoring.source] })

      expect(restored.load(JSON.parse(JSON.stringify(state)))).toBe(true)
      await restored.sync(messages)
      return { restored, ...restoring }
    }

    it.each([
      ['not an array', 'a-2'],
      ['an array with a non-string', ['a-1', null]],
      ['null', null],
    ])('observed that is %s falls back to the Cards a source linked, and sourceState still loads', async (_n, bad) => {
      const { restored, asked, loaded } = await restoredWith({ observed: bad })

      expect(asked).not.toContain('a-2')
      expect(loaded).toStrictEqual([{ seen: 2 }])
      expect(restored.links.filter((link) => link.kind === 'code')).toHaveLength(1)
    })

    it.each([
      ['null', null],
      ['an array', [{ seen: 2 }]],
      ['a string', 'x'],
    ])('sourceState that is %s is not handed to a source, and observed still loads', async (_n, bad) => {
      const { asked, loaded } = await restoredWith({ sourceState: bad })

      expect(loaded).toStrictEqual([])
      expect(asked).toStrictEqual([])
    })
  })

  it('saves the same graph to the same bytes', async () => {
    const messages = session()
    const graph = await graphOf(messages)
    const first = JSON.stringify(graph.toJSON())
    await graph.sync(messages)
    expect(JSON.stringify(graph.toJSON())).toBe(first)
  })

  it.each([
    ['missing', undefined],
    ['of another version', { version: GRAPH_STATE_VERSION + 1 }],
    ['of the wrong shape', { version: GRAPH_STATE_VERSION, turns: 'x' }],
    ['corrupt', 'not json'],
  ])('rebuilds by scan when the state is %s', async (_case, state) => {
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const messages = session()
    const graph = new ContextGraph()

    expect(graph.load(state)).toBe(false)
    await graph.sync(messages)
    expect(graph.cards).toStrictEqual((await graphOf(messages)).cards)
    vi.restoreAllMocks()
  })

  describe('AgentGraph', () => {
    it('loads from app state on first sync and saves after each', async () => {
      const messages = session()
      const earlier = await graphOf(messages.slice(0, 6))
      const agent = createMockAgent({ messages, appState: { [GRAPH_STATE_KEY]: earlier.toJSON() } })
      const bound = new AgentGraph(agent as unknown as LocalAgent, {})

      const graph = await bound.sync()

      expect(graph.cards.map((card) => card.id)).toContain('t-3')
      expect(agent.appState.get(GRAPH_STATE_KEY)).toStrictEqual(graph.toJSON())
    })

    it('keeps working when app state refuses the write', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const agent = createMockAgent({ messages: session() })
      vi.spyOn(agent.appState, 'set').mockImplementation(() => {
        throw new Error('read-only')
      })

      const graph = await new AgentGraph(agent as unknown as LocalAgent, {}).sync()

      expect(graph.cards).toHaveLength(7)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not save the context graph state'))
      vi.restoreAllMocks()
    })
  })
})
