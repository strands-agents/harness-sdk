import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { MockMessageModel } from '../../../__fixtures__/mock-message-model.js'
import { Agent } from '../../../agent/agent.js'
import { ContextWindowOverflowError } from '../../../errors.js'
import { logger } from '../../../logging/logger.js'
import { countRequestTokens } from '../../../models/model-proxy.js'
import { tool } from '../../../tools/tool-factory.js'
import { Message, TextBlock, ToolReferenceBlock, ToolResultBlock, ToolUseBlock } from '../../../types/messages.js'
import { GRAPH_STATE_KEY, type GraphConfig } from '../../graph/agent-graph.js'
import { DEMOTION_LOG_KEY, type Demotion } from '../../graph/demotion-log.js'
import type { GraphScorer } from '../../graph/scorer.js'
import type { GraphSource } from '../../graph/types.js'
import { offloadPlaceholder } from '../../placeholder.js'
import { RETRIEVAL_TOOL_NAME } from '../../retrieval-tool.js'
import type { ContextStrategy } from '../../types.js'
import { Offload } from '../offload/index.js'
import type { GraphOffloadConfig } from '../offload/graph.js'

const QUESTION = 'Why is the invoice discount rounding wrong in the total?'

/** Four files of about 640 tokens each; only the second one shares terms with {@link QUESTION}. */
const FILES: Array<[string, string]> = [
  ['weather.ts', 'weather forecast rainfall humidity '.repeat(75)],
  ['invoice.ts', 'invoice discount rounding total '.repeat(80)],
  ['logs.ts', 'kernel scheduler interrupt latency '.repeat(75)],
  ['config.ts', 'colour palette theme font '.repeat(100)],
]

/** A finished turn that read each file, one call at a time, followed by nothing the model has yet to answer. */
function history(pinnedResult?: number, files: Array<[string, string]> = FILES): Message[] {
  const messages = [new Message({ role: 'user', content: [new TextBlock('Look at the project files')] })]
  for (const [index, [path, text]] of files.entries()) {
    const toolUseId = `tu-${index + 1}`
    messages.push(
      new Message({ role: 'assistant', content: [new ToolUseBlock({ name: 'read', toolUseId, input: { path } })] }),
      new Message({
        role: 'user',
        content: [new ToolResultBlock({ toolUseId, status: 'success', content: [new TextBlock(text)] })],
        ...(pinnedResult === index && { metadata: { custom: { pinned: true } } }),
      })
    )
  }
  messages.push(new Message({ role: 'assistant', content: [new TextBlock('Reviewed.')] }))
  return messages
}

interface Setup {
  strategy?: ContextStrategy | ContextStrategy[]
  window?: number
  graph?: GraphConfig
  messages?: Message[]
  turns?: Array<Parameters<MockMessageModel['addTurn']>[0]>
}

function setup({ strategy, window = 4_000, graph = {}, messages = history(), turns = [] }: Setup = {}) {
  const model = new MockMessageModel()
  model.updateConfig({ contextWindowLimit: window })
  for (const turn of turns.length > 0 ? turns : [{ type: 'textBlock' as const, text: 'done' }]) model.addTurn(turn)
  const stream = vi.spyOn(model, 'stream')
  const agent = new Agent({
    model,
    messages,
    printer: false,
    contextManager: { strategies: strategy ? [strategy].flat() : [], graph },
  })
  return { agent, model, stream }
}

/** Over the trigger of `window` 4,000 by about 40%, with room to spare once demoted. */
const OVER = { contextUtilization: '50%' } as const

function graphStrategy(config: GraphOffloadConfig = {}, trigger: typeof OVER = OVER): ContextStrategy {
  return Offload.graph({ preserveRecent: 0, minReclaim: 1, ...config }).when(trigger)
}

/** The text of each tool result in `messages`, by tool use id. */
function resultTexts(messages: readonly Message[]): Record<string, string> {
  const texts: Record<string, string> = {}
  for (const block of messages.flatMap((message) => message.content)) {
    if (block instanceof ToolResultBlock)
      texts[block.toolUseId] = block.content.map((item) => (item as TextBlock).text).join('\n')
  }
  return texts
}

const shape = (messages: readonly Message[]) =>
  messages.map(({ role, content }) => ({ role, content: content.map((b) => b.toJSON()) }))

function requestOf(stream: ReturnType<typeof setup>['stream'], call = 0): Message[] {
  return stream.mock.calls[call]![0]
}

function logOf(agent: Agent): Demotion[] {
  return (agent.appState.get(DEMOTION_LOG_KEY) as unknown as Demotion[] | undefined) ?? []
}

describe('Offload.graph', () => {
  describe('when the conversation fits', () => {
    it.each(['commit', 'project'] as const)('changes nothing on the %s path', async (delivery) => {
      const plain = setup({ window: 100_000 })
      const withGraph = setup({ window: 100_000, strategy: graphStrategy({ delivery }) })
      await plain.agent.invoke(QUESTION)
      await withGraph.agent.invoke(QUESTION)

      expect(shape(requestOf(withGraph.stream))).toStrictEqual(shape(requestOf(plain.stream)))
      expect(shape(withGraph.agent.messages)).toStrictEqual(shape(plain.agent.messages))
      expect(logOf(withGraph.agent)).toStrictEqual([])
    })

    it.each(['commit', 'project'] as const)('never demotes with target Infinity on the %s path', async (delivery) => {
      const plain = setup()
      const unlimited = setup({ strategy: graphStrategy({ delivery, target: Infinity }) })
      await plain.agent.invoke(QUESTION)
      await unlimited.agent.invoke(QUESTION)

      expect(shape(requestOf(unlimited.stream))).toStrictEqual(shape(requestOf(plain.stream)))
      expect(shape(unlimited.agent.messages)).toStrictEqual(shape(plain.agent.messages))
    })
  })

  describe('links on placeholders', () => {
    const linked = (...links: Array<[string, string, number, string?]>): GraphSource => ({
      observe: (card) =>
        links
          .filter(([from]) => from === card.id)
          .map(([, to, weight, label]) => ({ kind: 'similar', to, weight, ...(label && { label }) })),
    })

    it("lists a Card's neighbors from both directions, highest weight first, once each, with labels", async () => {
      const source = linked(
        ['a-1.2', 'a-1', 0.4, 'db-2'],
        ['a-1.2', 'a-1.3', 0.8, 'svc-orchid'],
        ['a-1.2', 'a-1.3', 0.2, 'duplicate'],
        ['a-1', 'a-1.2', 0.6, 'cache-1']
      )
      const { agent } = setup({ strategy: graphStrategy({ target: '25%' }), graph: { sources: [source] } })
      await agent.invoke(QUESTION)

      const texts = resultTexts(agent.messages)
      expect(texts['tu-2']).toMatch(
        /^\[card a-1\.2\] read invoice\.ts \(\d+ tok\) links: a-1\.3 \(svc-orchid\), a-1 \(cache-1\) \[ref: a-1\.2\]$/
      )
      expect(texts['tu-1']).toMatch(/ links: a-1\.2 \(cache-1\) \[ref: a-1\]$/)
    })

    it('lists at most five neighbors', async () => {
      const files = Array.from({ length: 7 }, (_, index): [string, string] => [
        `f${index}.ts`,
        'invoice total '.repeat(80),
      ])
      const source = linked(...[2, 3, 4, 5, 6, 7].map((n): [string, string, number] => ['a-1', `a-1.${n}`, 1 - n / 10]))
      const { agent } = setup({
        strategy: graphStrategy({ target: '5%' }),
        graph: { sources: [source] },
        messages: history(undefined, files),
        window: 3_000,
      })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-1']).toMatch(
        / links: a-1\.2, a-1\.3, a-1\.4, a-1\.5, a-1\.6 \[ref: a-1\]$/
      )
    })

    it('lists the Cards a Card is about before the retrieval results that copy it', async () => {
      const files: Array<[string, string]> = Array.from({ length: 3 }, (_, index) => [
        `f${index}.ts`,
        'invoice total '.repeat(80),
      ])
      const messages = history(undefined, files)
      for (const [index, toolUseId] of ['tu-r1', 'tu-r2', 'tu-r3', 'tu-r4'].entries()) {
        messages.push(
          new Message({
            role: 'assistant',
            content: [new ToolUseBlock({ name: RETRIEVAL_TOOL_NAME, toolUseId, input: { reference: 'a-1' } })],
          }),
          new Message({
            role: 'user',
            content: [new ToolResultBlock({ toolUseId, status: 'success', content: [new TextBlock(`copy ${index}`)] })],
          })
        )
      }
      const source = linked(
        ...['a-1.4', 'a-1.5', 'a-1.6', 'a-1.7'].map((id): [string, string, number, string] => [
          id,
          'a-1',
          0.5,
          'e-4256',
        ]),
        ['a-1', 'a-1.2', 0.5, 'db-2'],
        ['a-1', 'a-1.3', 0.5, 'svc-orchid']
      )
      const { agent } = setup({
        strategy: graphStrategy({ target: '5%' }),
        graph: { sources: [source] },
        messages,
        window: 3_000,
      })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-1']).toMatch(
        / links: a-1\.2 \(db-2\), a-1\.3 \(svc-orchid\), a-1\.4, a-1\.5, a-1\.6 \[ref: a-1\]$/
      )
    })

    it('puts a link whose label fewer Cards share before one many share, at equal weight', async () => {
      const files: Array<[string, string]> = Array.from({ length: 4 }, (_, index) => [
        `f${index}.ts`,
        'invoice total '.repeat(80),
      ])
      const source = linked(
        ['a-1', 'a-1.2', 0.5, 'common'],
        ['a-1.3', 'a-1.2', 0.5, 'common'],
        ['a-1.4', 'a-1.2', 0.5, 'common'],
        ['a-1', 'a-1.4', 0.5, 'rare']
      )
      const { agent } = setup({
        strategy: graphStrategy({ target: '5%' }),
        graph: { sources: [source] },
        messages: history(undefined, files),
        window: 3_000,
      })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-1']).toMatch(/ links: a-1\.4 \(rare\), a-1\.2 \(common\) \[ref: a-1\]$/)
    })

    it('leaves the placeholder of a Card without links as it was', async () => {
      const { agent } = setup({
        strategy: graphStrategy({ target: '25%' }),
        graph: { sources: [linked(['a-1.2', 'a-1', 0.4])] },
      })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-4']).toMatch(
        /^\[card a-1\.4\] read config\.ts \(\d+ tok\) \[ref: a-1\.4\]$/
      )
    })
  })

  describe('commit delivery', () => {
    it('rewrites the lowest-scored tool results into Card placeholders, keeping the relevant one', async () => {
      const { agent, stream } = setup({ strategy: graphStrategy() })
      await agent.invoke(QUESTION)

      const sent = resultTexts(requestOf(stream))
      expect(sent['tu-2']).toBe(FILES[1]![1])
      expect(sent['tu-1']).toMatch(/^\[card a-1\] read weather\.ts \(\d+ tok\)(: .+)? \[ref: a-1\]$/)
      expect(sent['tu-3']).toMatch(/^\[card a-1\.3\] read logs\.ts \(\d+ tok\)(: .+)? \[ref: a-1\.3\]$/)
      expect(resultTexts(agent.messages)).toStrictEqual(sent)
    })

    it('shows the description rung as title and description', async () => {
      const { agent } = setup({ strategy: graphStrategy() })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-1']).toBe(
        '[card a-1] read weather.ts (657 tok): paths: weather.ts [ref: a-1]'
      )
    })

    it('goes down to titles when descriptions do not make the request fit, and stops when no Card is left', async () => {
      const { agent } = setup({ strategy: graphStrategy({ target: '25%' }) })
      await agent.invoke(QUESTION)

      const texts = Object.values(resultTexts(agent.messages))
      expect(texts).toHaveLength(4)
      for (const text of texts) expect(text).toMatch(/^\[card (a-1(?:\.\d)?)\] read \w+\.ts \(\d+ tok\) \[ref: \1\]$/)
    })

    it('demotes the lowest-scored Cards a rung at a time until the request fits the target', async () => {
      const { agent } = setup({ strategy: graphStrategy() })
      await agent.invoke(QUESTION)

      const graph = agent.contextManager!._graphFor(agent)!.graph
      const rungs = ['a-1', 'a-1.2', 'a-1.3', 'a-1.4'].map((id) => graph.committedResolution(id))
      expect(rungs).toStrictEqual(['description', 'full', 'description', 'full'])
      expect(await countRequestTokens(agent, agent.messages)).toBeLessThanOrEqual(2_800)
    })

    it('moves every Card to a description before any to a title', async () => {
      const { agent } = setup({ strategy: graphStrategy({ target: '40%' }) })
      await agent.invoke(QUESTION)

      const graph = agent.contextManager!._graphFor(agent)!.graph
      expect(['a-1', 'a-1.2', 'a-1.3', 'a-1.4'].map((id) => graph.committedResolution(id))).toStrictEqual([
        'description',
        'description',
        'description',
        'description',
      ])
    })

    it('keeps toolUse and toolResult pairs and message alternation', async () => {
      const { agent } = setup({ strategy: graphStrategy({ target: '20%' }) })
      await agent.invoke(QUESTION)

      const roles = agent.messages.map((message) => message.role)
      expect(roles.every((role, index) => index === 0 || role !== roles[index - 1])).toBe(true)
      for (const [index, message] of agent.messages.entries()) {
        const uses = message.content.filter((block) => block instanceof ToolUseBlock).map((block) => block.toolUseId)
        const results = (agent.messages[index + 1]?.content ?? [])
          .filter((block) => block instanceof ToolResultBlock)
          .map((block) => block.toolUseId)
        if (uses.length > 0) expect(results).toStrictEqual(uses)
      }
    })

    it('reads a demoted result back through retrieve_context by Card id', async () => {
      const { agent } = setup({
        strategy: graphStrategy(),
        turns: [
          { type: 'toolUseBlock', name: RETRIEVAL_TOOL_NAME, toolUseId: 'r-1', input: { reference: 'a-1' } },
          { type: 'textBlock', text: 'done' },
        ],
      })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['r-1']).toBe(FILES[0]![1])
    })

    it('never raises a rung on a later pass', async () => {
      const { agent, model } = setup({ strategy: graphStrategy({ target: '20%' }) })
      await agent.invoke(QUESTION)
      const graph = agent.contextManager!._graphFor(agent)!.graph
      const first = ['a-1', 'a-1.2', 'a-1.3', 'a-1.4'].map((id) => graph.committedResolution(id))
      model.addTurn({ type: 'textBlock', text: 'again' })
      model.updateConfig({ contextWindowLimit: 100_000 })
      await agent.invoke('and now?')

      expect(['a-1', 'a-1.2', 'a-1.3', 'a-1.4'].map((id) => graph.committedResolution(id))).toStrictEqual(first)
      expect(resultTexts(agent.messages)['tu-1']).toMatch(/^\[card a-1\]/)
    })

    it('keeps a Card description stable when the graph rescans the placeholder', async () => {
      const { agent } = setup({ strategy: graphStrategy({ target: '40%' }) })
      await agent.invoke(QUESTION)
      const graph = agent.contextManager!._graphFor(agent)!.graph
      const before = graph.card('a-1')!.description
      await agent.contextManager!._graphFor(agent)!.sync()

      expect(graph.card('a-1')!.description).toBe(before)
      expect(resultTexts(agent.messages)['tu-1']).toContain(before)
    })

    it('makes no edit when a pass would reclaim less than minReclaim', async () => {
      const { agent, stream } = setup({ strategy: graphStrategy({ minReclaim: 100_000 }) })
      const before = shape(agent.messages)
      await agent.invoke(QUESTION)

      expect(Object.values(resultTexts(requestOf(stream))).every((text) => !text.startsWith('[card'))).toBe(true)
      expect(shape(agent.messages.slice(0, before.length))).toStrictEqual(before)
      expect(logOf(agent)).toStrictEqual([])
      expect(agent.contextManager!._graphFor(agent)!.graph.committedResolution('a-1')).toBe('full')
    })
  })

  describe('project delivery', () => {
    it('leaves agent.messages alone while the request carries the placeholders', async () => {
      const { agent, stream } = setup({ strategy: graphStrategy({ delivery: 'project' }) })
      const before = shape(agent.messages)
      await agent.invoke(QUESTION)

      expect(shape(agent.messages.slice(0, before.length))).toStrictEqual(before)
      const sent = resultTexts(requestOf(stream))
      expect(sent['tu-1']).toMatch(/^\[card a-1\] read weather\.ts \(\d+ tok\)(: .+)? \[ref: a-1\]$/)
      expect(sent['tu-2']).toBe(FILES[1]![1])
      expect(agent.contextManager!._graphFor(agent)!.graph.committedResolution('a-1')).toBe('full')
    })

    it('counts the request as the projected view', async () => {
      const projected = setup({ strategy: graphStrategy({ delivery: 'project' }) })
      const plain = setup()
      await projected.agent.invoke(QUESTION)
      await plain.agent.invoke(QUESTION)

      const withView = await countRequestTokens(projected.agent, projected.agent.messages)
      const without = await countRequestTokens(plain.agent, plain.agent.messages)
      expect(withView).toBeLessThan(without - 1_000)
    })

    it('returns a Card to full on a later call when the conversation fits again', async () => {
      const { agent, model, stream } = setup({ strategy: graphStrategy({ delivery: 'project' }) })
      await agent.invoke(QUESTION)
      model.addTurn({ type: 'textBlock', text: 'again' })
      model.updateConfig({ contextWindowLimit: 100_000 })
      await agent.invoke('and now?')

      expect(resultTexts(requestOf(stream, 0))['tu-1']).toMatch(/^\[card a-1\]/)
      expect(resultTexts(requestOf(stream, 1))['tu-1']).toBe(FILES[0]![1])
    })

    it('logs a Card once per demotion episode, not once per call', async () => {
      const { agent, model } = setup({ strategy: graphStrategy({ delivery: 'project' }) })
      await agent.invoke(QUESTION)
      const first = logOf(agent)
      model.addTurn({ type: 'textBlock', text: 'again' })
      await agent.invoke(QUESTION)

      expect(first.length).toBeGreaterThan(0)
      expect(logOf(agent)).toStrictEqual(first)

      model.addTurn({ type: 'textBlock', text: 'third' })
      model.updateConfig({ contextWindowLimit: 100_000 })
      await agent.invoke('fits now')
      model.addTurn({ type: 'textBlock', text: 'fourth' })
      model.updateConfig({ contextWindowLimit: 4_000 })
      await agent.invoke(QUESTION)

      expect(logOf(agent).length).toBeGreaterThan(first.length)
    })
  })

  describe('a result delivered twice', () => {
    it('is one Card, demoted once, with no second placeholder id', async () => {
      const messages = history()
      const delivered = messages[2]!.content[0] as ToolResultBlock
      messages.splice(3, 0, new Message({ role: 'user', content: [new ToolResultBlock(delivered)] }))
      const { agent } = setup({ strategy: graphStrategy(), messages })
      await agent.invoke(QUESTION)

      const cardIds = logOf(agent).map((demotion) => demotion.cardId)
      expect(new Set(cardIds).size).toBe(cardIds.length)
      const refs = agent.messages
        .flatMap((message) => message.content)
        .flatMap((block) => (block instanceof ToolResultBlock ? [(block.content[0] as TextBlock).text] : []))
        .flatMap((text) => /\[ref: ([^\]]+)\]$/.exec(text)?.[1] ?? [])
      expect(new Set(refs)).toStrictEqual(new Set(['a-1', 'a-1.3', 'a-1.4']))
    })
  })

  describe('protection', () => {
    it('never demotes the newest preserveRecent artifact Cards', async () => {
      const { agent } = setup({ strategy: graphStrategy({ preserveRecent: 2, target: '5%' }) })
      await agent.invoke(QUESTION)

      const texts = resultTexts(agent.messages)
      expect(texts['tu-3']).toBe(FILES[2]![1])
      expect(texts['tu-4']).toBe(FILES[3]![1])
      expect(texts['tu-1']).toMatch(/^\[card a-1\]/)
    })

    it('never demotes a tool result the model has not answered yet', async () => {
      const read = tool({
        name: 'read',
        description: 'Read a file.',
        inputSchema: z.object({ path: z.string() }),
        callback: () => FILES[0]![1],
      })
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'read', toolUseId: 'now', input: { path: 'a' } })
        .addTurn({ type: 'textBlock', text: 'done' })
      model.updateConfig({ contextWindowLimit: 1_000 })
      const stream = vi.spyOn(model, 'stream')
      const agent = new Agent({
        model,
        tools: [read],
        printer: false,
        contextManager: { strategies: [graphStrategy({ target: '10%' })], graph: {} },
      })
      await agent.invoke(QUESTION)

      expect(resultTexts(requestOf(stream, 1))['now']).toBe(FILES[0]![1])
      expect(logOf(agent)).toStrictEqual([])
    })

    it('never demotes a pinned message', async () => {
      const { agent } = setup({ strategy: graphStrategy({ target: '5%' }), messages: history(0) })
      await agent.invoke(QUESTION)

      const texts = resultTexts(agent.messages)
      expect(texts['tu-1']).toBe(FILES[0]![1])
      expect(texts['tu-3']).toMatch(/^\[card a-1\.3\]/)
    })

    it('never demotes the output of retrieve_context', async () => {
      const messages = history()
      messages[1] = messages[1]!.with({
        content: [new ToolUseBlock({ name: RETRIEVAL_TOOL_NAME, toolUseId: 'tu-1', input: { reference: 'x' } })],
      })
      const { agent } = setup({ strategy: graphStrategy({ target: '5%' }), messages })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-1']).toBe(FILES[0]![1])
      expect(logOf(agent).map((entry) => entry.cardId)).not.toContain('a-1')
      expect(resultTexts(agent.messages)['tu-3']).toMatch(/^\[card /)
    })

    it('never demotes a result that holds a tool reference', async () => {
      const messages = history()
      const result = messages[2]!.content[0] as ToolResultBlock
      const sized = [new TextBlock(FILES[0]![1]), new ToolReferenceBlock({ name: 'read' })]
      messages[2] = messages[2]!.with({ content: [result.with({ content: sized })] })
      const { agent } = setup({ strategy: graphStrategy({ target: '5%' }), messages })
      await agent.invoke(QUESTION)

      const kept = (agent.messages[2]!.content[0] as ToolResultBlock).content
      expect(kept.some((block) => block instanceof ToolReferenceBlock)).toBe(true)
      expect(kept.some((block) => block instanceof TextBlock && block.text === FILES[0]![1])).toBe(true)
      expect(logOf(agent).map((entry) => entry.cardId)).not.toContain('a-1')
      expect(resultTexts(agent.messages)['tu-3']).toMatch(/^\[card /)
    })

    it('leaves a result another strategy already offloaded', async () => {
      const messages = history()
      const result = messages[2]!.content[0] as ToolResultBlock
      messages[2] = messages[2]!.with({
        content: [result.with({ content: [offloadPlaceholder('truncate', 'cut short', 'tu-1', 640)] })],
      })
      const { agent } = setup({ strategy: graphStrategy({ target: '5%' }), messages })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-1']).toBe('cut short [ref: tu-1]')
    })
  })

  describe('scoring', () => {
    it('ranks by the custom scorer set on graph', async () => {
      const scorer: GraphScorer = {
        score: () =>
          new Map([
            ['a-1', 9],
            ['a-1.2', 9],
            ['a-1.3', 9],
            ['a-1.4', 0],
          ]),
      }
      const { agent } = setup({ strategy: graphStrategy(), graph: { scorer } })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-4']).toMatch(/^\[card a-1\.4\]/)
      expect(resultTexts(agent.messages)['tu-3']).toBe(FILES[2]![1])
    })

    it('scores a demoted Card by its archived original', async () => {
      const seen: Array<ReadonlyMap<string, string>> = []
      const scorer: GraphScorer = {
        score: ({ contents }) => {
          seen.push(contents)
          return new Map()
        },
      }
      const { agent, model } = setup({ strategy: graphStrategy({ target: '20%' }), graph: { scorer } })
      await agent.invoke(QUESTION)
      model.addTurn({ type: 'textBlock', text: 'again' })
      model.updateConfig({ contextWindowLimit: 3_000 })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-1']).toMatch(/^\[card a-1\]/)
      expect(seen.at(-1)?.get('a-1')).toBe(FILES[0]![1])
    })

    it('scores by age and warns once when the scorer throws', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const scorer: GraphScorer = {
        score: () => {
          throw new Error('scorer down')
        },
      }
      const { agent } = setup({ strategy: graphStrategy(), graph: { scorer } })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-1']).toMatch(/^\[card a-1\]/)
      expect(resultTexts(agent.messages)['tu-4']).toBe(FILES[3]![1])
      const failures = warn.mock.calls.filter(([message]) => String(message).includes('scorer failed'))
      expect(failures).toHaveLength(1)
      warn.mockRestore()
    })
  })

  describe('Card refs', () => {
    it('returns the archived original for the Card id a placeholder carries as its ref', async () => {
      const { agent } = setup({
        strategy: graphStrategy(),
        turns: [
          { type: 'toolUseBlock', name: RETRIEVAL_TOOL_NAME, toolUseId: 'r-1', input: { reference: 'a-1' } },
          { type: 'textBlock', text: 'done' },
        ],
      })
      await agent.invoke(QUESTION)

      expect(resultTexts(agent.messages)['tu-1']).toMatch(/\[ref: a-1\]$/)
      expect(resultTexts(agent.messages)['r-1']).toBe(FILES[0]![1])
    })
  })

  describe('unknown refs', () => {
    it('names the Cards that exist when a reference is not found', async () => {
      const { agent } = setup({
        strategy: graphStrategy(),
        turns: [
          { type: 'toolUseBlock', name: RETRIEVAL_TOOL_NAME, toolUseId: 'r-1', input: { reference: 'toolu_abc' } },
          { type: 'textBlock', text: 'done' },
        ],
      })
      await agent.invoke(QUESTION)

      const result = agent.messages
        .flatMap((message) => message.content)
        .find((block): block is ToolResultBlock => block instanceof ToolResultBlock && block.toolUseId === 'r-1')!
      expect(result.status).toBe('error')
      const text = (result.content[0] as TextBlock).text
      expect(text).toContain('reference not found: toolu_abc')
      expect(text).toContain('a-1 (read weather.ts')
      expect(text).toContain('a-1.3 (read logs.ts')
      expect(text).not.toContain('do not retry')
    })
  })

  describe('demotion log', () => {
    it('records each demotion, and marks a Card retrieved by its tool use id or its Card id', async () => {
      const { agent } = setup({
        strategy: graphStrategy(),
        turns: [
          [
            { type: 'toolUseBlock', name: RETRIEVAL_TOOL_NAME, toolUseId: 'r-1', input: { reference: 'tu-1' } },
            { type: 'toolUseBlock', name: RETRIEVAL_TOOL_NAME, toolUseId: 'r-2', input: { reference: 'a-1.3' } },
          ],
          { type: 'textBlock', text: 'done' },
        ],
      })
      await agent.invoke(QUESTION)

      const log = logOf(agent)
      expect(log[0]).toStrictEqual({
        cardId: 'a-1',
        turn: 2,
        score: expect.any(Number),
        tokens: 657,
        from: 'full',
        to: 'description',
        delivery: 'commit',
        retrieved: true,
        reread: false,
      })
      expect(log.slice(0, 2).map((entry) => [entry.cardId, entry.retrieved])).toStrictEqual([
        ['a-1', true],
        ['a-1.3', true],
      ])
      expect(log.filter((entry) => entry.cardId === 'a-1.4').every((entry) => !entry.retrieved)).toBe(true)
    })

    it.each([
      ['a tool input path', { name: 'read', input: { path: 'weather.ts' } }],
      ['a shell cat', { name: 'bash', input: { command: 'cat weather.ts' } }],
    ])('marks only the demotions of a path reread once a later call names it: %s', async (_how, call) => {
      const { agent } = setup({
        strategy: graphStrategy(),
        turns: [[{ type: 'toolUseBlock', toolUseId: 'r-1', ...call }], { type: 'textBlock', text: 'done' }],
      })
      await agent.invoke(QUESTION)

      const reread = logOf(agent).filter((entry) => entry.reread)
      expect(reread.map((entry) => entry.cardId)).toStrictEqual(['a-1'])
      expect(logOf(agent).length).toBeGreaterThan(1)
    })

    it('loads a log saved without the reread flag and marks it on a later call', async () => {
      const { agent } = setup({
        strategy: graphStrategy(),
        turns: [
          { type: 'textBlock', text: 'done' },
          [{ type: 'toolUseBlock', name: 'read', toolUseId: 'r-1', input: { path: 'weather.ts' } }],
          { type: 'textBlock', text: 'done again' },
        ],
      })
      await agent.invoke(QUESTION)
      const saved = logOf(agent).map(({ reread: _reread, ...entry }) => entry)
      agent.appState.set(DEMOTION_LOG_KEY, saved)
      await agent.invoke(QUESTION)

      expect(
        logOf(agent)
          .filter((entry) => entry.reread)
          .map((entry) => entry.cardId)
      ).toStrictEqual(['a-1'])
    })

    it('is read back from a snapshot loaded into a fresh agent', async () => {
      const { agent } = setup({ strategy: graphStrategy() })
      await agent.invoke(QUESTION)
      const snapshot = agent.takeSnapshot({ preset: 'session' })

      const fresh = setup({ strategy: graphStrategy(), messages: [] }).agent
      fresh.loadSnapshot(JSON.parse(JSON.stringify(snapshot)))

      expect(logOf(fresh)).toStrictEqual(logOf(agent))
      expect(logOf(fresh).length).toBeGreaterThan(0)
    })

    it('is plain JSON in app state, next to the graph state', async () => {
      const { agent } = setup({ strategy: graphStrategy({ delivery: 'project' }) })
      await agent.invoke(QUESTION)

      const saved = JSON.parse(JSON.stringify(agent.appState.getAll())) as Record<string, unknown>
      expect(saved[DEMOTION_LOG_KEY]).toStrictEqual(logOf(agent))
      expect(saved[GRAPH_STATE_KEY]).toBeDefined()
      expect(logOf(agent)[0]!.delivery).toBe('project')
    })
  })

  describe('context overflow', () => {
    const overflowed = (delivery: 'commit' | 'project') =>
      setup({
        window: 100_000,
        strategy: graphStrategy({ delivery }),
        turns: [new ContextWindowOverflowError('prompt is too long'), { type: 'textBlock', text: 'done' }],
      })

    it('commits placeholders on the retry instead of truncating', async () => {
      const { agent } = overflowed('commit')
      await agent.invoke(QUESTION)

      const texts = Object.values(resultTexts(agent.messages))
      expect(texts.filter((text) => text.startsWith('[card '))).toHaveLength(4)
      expect(
        agent.messages.flatMap((message) => message.content.map((block) => JSON.stringify(block.toJSON())))
      ).not.toContain('earlier messages elided')
    })

    it('projects a smaller view on the retry and leaves agent.messages alone', async () => {
      const { agent, stream } = overflowed('project')
      await agent.invoke(QUESTION)

      expect(stream).toHaveBeenCalledTimes(2)
      expect(Object.values(resultTexts(requestOf(stream, 0))).some((text) => text.startsWith('[card '))).toBe(false)
      expect(Object.values(resultTexts(requestOf(stream, 1))).filter((text) => text.startsWith('[card '))).toHaveLength(
        4
      )
      expect(resultTexts(agent.messages)['tu-1']).toBe(FILES[0]![1])
    })

    it('does not overflow again on later calls while the history has not shrunk', async () => {
      const { agent, model, stream } = setup({
        window: 100_000,
        strategy: graphStrategy({ delivery: 'project' }),
        turns: [
          { type: 'toolUseBlock', name: RETRIEVAL_TOOL_NAME, toolUseId: 'r-1', input: { reference: 'nope' } },
          { type: 'textBlock', text: 'done' },
        ],
      })
      const original = MockMessageModel.prototype.stream.bind(model)
      let overflows = 0
      stream.mockImplementation(async function* (messages, options) {
        if (JSON.stringify(messages.map((message) => message.toJSON())).includes(FILES[0]![1])) {
          overflows++
          throw new ContextWindowOverflowError('prompt is too long')
        }
        yield* original(messages, options)
      })
      await agent.invoke(QUESTION)

      expect(stream).toHaveBeenCalledTimes(3)
      expect(overflows).toBe(1)
      expect(
        logOf(agent)
          .map((entry) => entry.cardId)
          .sort()
      ).toStrictEqual(['a-1', 'a-1.2', 'a-1.3', 'a-1.4'])
    })
  })

  describe('with Offload.summarize', () => {
    it('replays the projected view of the history', async () => {
      const summarizer = new MockMessageModel().addTurn({ type: 'textBlock', text: 'a summary' })
      const replay = vi.spyOn(summarizer, 'summarize')
      const strategies = [
        graphStrategy({ delivery: 'project', target: '40%' }),
        Offload.summarize('*', { model: summarizer }).when({ contextUtilization: '20%', preserveRecent: 1 }),
      ]
      const { agent } = setup({ strategy: strategies })
      await agent.invoke(QUESTION)

      const sent = replay.mock.calls.flatMap(([messages]) => Object.values(resultTexts(messages)))
      expect(sent.length).toBeGreaterThan(0)
      expect(sent.every((text) => text.startsWith('[card '))).toBe(true)
    })
  })

  describe('configuration', () => {
    it('fails fast when the context manager has no graph', async () => {
      const agent = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'x' }),
        printer: false,
        contextManager: { strategies: [Offload.graph()] },
      })

      await expect(agent.initialize()).rejects.toThrow(/graph: \{\}/)
    })

    it('fails fast when the archive is off', async () => {
      const agent = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'x' }),
        printer: false,
        contextManager: { strategies: [Offload.graph()], graph: {}, archive: false },
      })

      await expect(agent.initialize()).rejects.toThrow(/archive/)
    })

    it('takes only contextUtilization from .when()', () => {
      expect(() => Offload.graph().when({ blockThreshold: 100 })).toThrow(/only contextUtilization/)
    })

    it('rejects a target that is neither a share nor a token count', () => {
      expect(() => Offload.graph({ target: 50 })).toThrow(/target/)
    })

    it('adds no tool and changes no tool schema', async () => {
      const without = setup()
      const withGraph = setup({ strategy: graphStrategy() })
      await without.agent.invoke(QUESTION)
      await withGraph.agent.invoke(QUESTION)

      const specs = (stream: typeof without.stream) => stream.mock.calls[0]![1]!.toolSpecs
      expect(specs(withGraph.stream)).toStrictEqual(specs(without.stream))
    })
  })
})
