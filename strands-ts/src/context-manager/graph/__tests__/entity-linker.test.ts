import { afterEach, describe, expect, it, vi } from 'vitest'
import { MockMessageModel } from '../../../__fixtures__/mock-message-model.js'
import { createMockAgent } from '../../../__fixtures__/agent-helpers.js'
import type { JSONValue } from '../../../types/json.js'
import { Message, TextBlock, ToolResultBlock, ToolUseBlock } from '../../../types/messages.js'
import { AgentGraph, GRAPH_STATE_KEY } from '../agent-graph.js'
import { ContextGraph } from '../context-graph.js'
import { RETRIEVAL_TOOL_NAME } from '../../retrieval-tool.js'
import { EntityLinker } from '../entity-linker.js'

interface Call {
  name: string
  input: Record<string, string>
}

/** A turn of tool calls, each result a separate artifact Card with text `contents of <input>`: `a-1`, `a-1.2`, ... */
function turn(...calls: Call[]): Message[] {
  const messages = [new Message({ role: 'user', content: [new TextBlock('Why do orders fail?')] })]
  for (const [index, { name, input }] of calls.entries()) {
    const toolUseId = `tu-${index + 1}`
    messages.push(
      new Message({ role: 'assistant', content: [new ToolUseBlock({ name, toolUseId, input })] }),
      new Message({
        role: 'user',
        content: [
          new ToolResultBlock({
            toolUseId,
            status: 'success',
            content: [new TextBlock(`contents of ${JSON.stringify(input)}`)],
          }),
        ],
      })
    )
  }
  return messages
}

/** A turn that reads one file per name. */
const reads = (...names: string[]): Message[] => turn(...names.map((path) => ({ name: 'read', input: { path } })))

/** A model whose call never returns. */
class SilentModel extends MockMessageModel {
  override async *stream(): ReturnType<MockMessageModel['stream']> {
    await new Promise(() => {})
    yield* []
  }
}

const answer = (...entities: string[]) => ({ type: 'textBlock' as const, text: JSON.stringify(entities) })

async function linksAfterSync(model: MockMessageModel, files: string[], config: { maxShare?: number } = {}) {
  const graph = new ContextGraph({ sources: [new EntityLinker({ model, ...config })] })
  await graph.sync(reads(...files))
  return graph.links.filter((link) => link.kind === 'similar')
}

afterEach(() => vi.useRealTimers())

describe('EntityLinker', () => {
  it('links two artifact Cards that name the same entity, labelled with it', async () => {
    const model = new MockMessageModel().addTurn(answer('db-2', 'svc-orchid')).addTurn(answer('svc-orchid', 'cache-1'))

    const links = await linksAfterSync(model, ['a.log', 'b.log'])

    expect(links).toStrictEqual([{ kind: 'similar', from: 'a-1.2', to: 'a-1', weight: 0.5, label: 'svc-orchid' }])
  })

  it('links nothing between Cards that name different entities', async () => {
    const model = new MockMessageModel().addTurn(answer('db-2')).addTurn(answer('cache-1'))

    expect(await linksAfterSync(model, ['a.log', 'b.log'])).toStrictEqual([])
  })

  it('treats entities that differ only in case and whitespace as one', async () => {
    const model = new MockMessageModel().addTurn(answer('  Orchid   DB ')).addTurn(answer('orchid db'))

    const links = await linksAfterSync(model, ['a.log', 'b.log'])

    expect(links.map(({ from, to, label }) => ({ from, to, label }))).toStrictEqual([
      { from: 'a-1.2', to: 'a-1', label: 'orchid db' },
    ])
  })

  it('links no later Card to an entity that maxShare Cards already name', async () => {
    const model = new MockMessageModel().addTurn(answer('db-2')).addTurn(answer('db-2')).addTurn(answer('db-2'))

    const links = await linksAfterSync(model, ['a.log', 'b.log', 'c.log'], { maxShare: 2 })

    expect(links.map(({ from, to }) => `${from}>${to}`)).toStrictEqual(['a-1.2>a-1'])
  })

  it('links by default up to five Cards on an entity', async () => {
    const model = new MockMessageModel()
    for (let card = 0; card < 6; card++) model.addTurn(answer('db-2'))

    const links = await linksAfterSync(model, ['a', 'b', 'c', 'd', 'e', 'f'])

    expect(links).toHaveLength(10)
    expect(links.some((link) => link.from === 'a-1.6' || link.to === 'a-1.6')).toBe(false)
  })

  it('neither reads nor links the result of a retrieval', async () => {
    const model = new MockMessageModel().addTurn(answer('db-2')).addTurn(answer('db-2'))
    const stream = vi.spyOn(model, 'stream')
    const messages = turn(
      { name: 'read', input: { path: 'a.log' } },
      { name: RETRIEVAL_TOOL_NAME, input: { reference: 'a-1' } },
      { name: 'read', input: { path: 'c.log' } }
    )
    const graph = new ContextGraph({ sources: [new EntityLinker({ model })] })

    await graph.sync(messages)

    expect(stream).toHaveBeenCalledTimes(2)
    expect(graph.links.filter((link) => link.kind === 'similar').map(({ from, to }) => `${from}>${to}`)).toStrictEqual([
      'a-1.3>a-1',
    ])
  })

  it('adds no links for a Card whose model call fails, and keeps linking the others', async () => {
    const model = new MockMessageModel().addTurn(answer('db-2')).addTurn(new Error('throttled')).addTurn(answer('db-2'))

    const links = await linksAfterSync(model, ['a.log', 'b.log', 'c.log'])

    expect(links.map(({ from, to }) => `${from}>${to}`)).toStrictEqual(['a-1.3>a-1'])
  })

  it('asks the model again on a later sync for a Card whose model call failed, and links it once it answers', async () => {
    const model = new MockMessageModel().addTurn(answer('db-2')).addTurn(new Error('throttled')).addTurn(answer('db-2'))
    const messages = reads('a.log', 'b.log')
    const graph = new ContextGraph({ sources: [new EntityLinker({ model })] })

    await graph.sync(messages)
    expect(graph.links.filter((link) => link.kind === 'similar')).toStrictEqual([])
    await graph.sync(messages)
    await graph.sync(messages)

    expect(graph.links.filter((link) => link.kind === 'similar').map(({ from, to }) => `${from}>${to}`)).toStrictEqual([
      'a-1.2>a-1',
    ])
  })

  it('does not ask again about a Card whose reply could not be parsed', async () => {
    const model = new MockMessageModel().addTurn(answer('db-2')).addTurn({ type: 'textBlock', text: 'no idea' })
    const stream = vi.spyOn(model, 'stream')
    const messages = reads('a.log', 'b.log')
    const graph = new ContextGraph({ sources: [new EntityLinker({ model })] })

    await graph.sync(messages)
    await graph.sync(messages)

    expect(stream).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['prose', 'I could not find any entities.'],
    ['a broken array', '["db-2", '],
    ['an object', '[{"name": "db-2"}]'],
  ])('adds no links when the reply is %s', async (_name, text) => {
    const model = new MockMessageModel().addTurn(answer('db-2')).addTurn({ type: 'textBlock', text })

    expect(await linksAfterSync(model, ['a.log', 'b.log'])).toStrictEqual([])
  })

  it('adds no links when the model does not answer in time', async () => {
    vi.useFakeTimers()
    const silent = new SilentModel()
    const graph = new ContextGraph({ sources: [new EntityLinker({ model: silent })], sourceTimeoutMs: 2_000 })

    const synced = graph.sync(reads('a.log', 'b.log'))
    await vi.advanceTimersByTimeAsync(10_000)
    await synced

    expect(graph.links.filter((link) => link.kind === 'similar')).toStrictEqual([])
  })

  describe('loadState', () => {
    it.each([
      ['null (guard: must not throw)', null],
      ['a string (guard: must not throw)', 'x'],
      ['an array', [['db-2']]],
    ])('ignores %s', async (_name, state) => {
      const linker = new EntityLinker()

      linker.loadState(state as JSONValue)

      expect(linker.saveState()).toStrictEqual({})
    })

    it('keeps the entries that are string arrays and drops the others', () => {
      const linker = new EntityLinker()

      linker.loadState({ 'a-1': ['db-2'], 'a-2': 'db-2', 'a-3': [1], 'a-4': null, 'a-5': ['db-2', 3] } as JSONValue)

      expect(linker.saveState()).toStrictEqual({ 'a-1': ['db-2'] })
    })
  })

  describe('session restore', () => {
    const SHARED = [answer('db-2'), answer('db-2'), answer('db-2')]
    const similar = (graph: ContextGraph) => graph.links.filter((link) => link.kind === 'similar')

    it('links a new Card to the Cards from before the restore, as an uninterrupted session does', async () => {
      const messages = reads('a.log', 'b.log', 'c.log')
      const uninterrupted = new ContextGraph({
        sources: [
          new EntityLinker({
            model: new MockMessageModel().addTurn(SHARED[0]!).addTurn(SHARED[1]!).addTurn(SHARED[2]!),
          }),
        ],
      })
      await uninterrupted.sync(messages)

      const before = createMockAgent({ messages: messages.slice(0, 5) })
      const linker = new EntityLinker({ model: new MockMessageModel().addTurn(SHARED[0]!).addTurn(SHARED[1]!) })
      await new AgentGraph(before, { sources: [linker] }).sync()

      const after = createMockAgent({
        messages,
        appState: { [GRAPH_STATE_KEY]: JSON.parse(JSON.stringify(before.appState.get(GRAPH_STATE_KEY))) },
      })
      const restored = await new AgentGraph(after, {
        sources: [new EntityLinker({ model: new MockMessageModel().addTurn(SHARED[2]!) })],
      }).sync()

      expect(similar(restored).map(({ from, to }) => `${from}>${to}`)).toHaveLength(3)
      expect(similar(restored)).toStrictEqual(similar(uninterrupted))
    })
  })

  describe('model', () => {
    it('falls back to the agent auxModel when none is configured', async () => {
      const auxModel = new MockMessageModel().addTurn(answer('db-2')).addTurn(answer('db-2'))
      const agent = createMockAgent({ messages: reads('a.log', 'b.log'), extra: { auxModel } })
      const agentGraph = new AgentGraph(agent, { sources: [new EntityLinker()] })

      const graph = await agentGraph.sync()

      expect(graph.links.filter((link) => link.kind === 'similar')).toHaveLength(1)
    })

    it('prefers the configured model to the agent auxModel', async () => {
      const auxModel = new MockMessageModel()
      const auxStream = vi.spyOn(auxModel, 'stream')
      const model = new MockMessageModel().addTurn(answer('db-2')).addTurn(answer('db-2'))
      const agent = createMockAgent({ messages: reads('a.log', 'b.log'), extra: { auxModel } })
      const agentGraph = new AgentGraph(agent, { sources: [new EntityLinker({ model })] })

      const graph = await agentGraph.sync()

      expect(graph.links.filter((link) => link.kind === 'similar')).toHaveLength(1)
      expect(auxStream).not.toHaveBeenCalled()
    })
  })
})
