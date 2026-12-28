import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { MockMessageModel } from '../../../__fixtures__/mock-message-model.js'
import { Agent } from '../../../agent/agent.js'
import { tool } from '../../../tools/tool-factory.js'
import { TextBlock, ToolResultBlock } from '../../../types/messages.js'
import type { ContextManagerConfig } from '../../types.js'
import { GRAPH_STATE_KEY } from '../agent-graph.js'
import { RETRIEVAL_TOOL_NAME } from '../../retrieval-tool.js'
import type { GraphSource } from '../types.js'
import type { JSONValue } from '../../../types/json.js'

const INVOICE = 'class Invoice {\n  total() { return applyDiscount(this.sum) }\n}\n'.repeat(40)

const read = tool({
  name: 'read',
  description: 'Read a file.',
  inputSchema: z.object({ path: z.string() }),
  callback: ({ path }) =>
    path.endsWith('invoice.ts') ? INVOICE : 'export function tax(amount) { return amount * 0.2 }',
})

/** A model that reads two files, answers, then retrieves through `input` on the second invocation. */
function scriptedModel(retrieval: Record<string, JSONValue>): MockMessageModel {
  return new MockMessageModel()
    .addTurn({ type: 'toolUseBlock', name: 'read', toolUseId: 'tu-1', input: { path: 'src/billing/invoice.ts' } })
    .addTurn({ type: 'toolUseBlock', name: 'read', toolUseId: 'tu-2', input: { path: 'src/billing/tax.ts' } })
    .addTurn({ type: 'textBlock', text: 'The discount rounds before tax.' })
    .addTurn({ type: 'toolUseBlock', name: RETRIEVAL_TOOL_NAME, toolUseId: 'tu-3', input: retrieval })
    .addTurn({ type: 'textBlock', text: 'done' })
}

async function run(retrieval: Record<string, JSONValue>, config: ContextManagerConfig = { strategies: [], graph: {} }) {
  const model = scriptedModel(retrieval)
  const agent = new Agent({ model, tools: [read], contextManager: config, printer: false })
  vi.spyOn(model, 'stream')
  await agent.invoke('Invoices over $1,000 show the wrong total')
  await agent.invoke('look again')
  const resultMessage = agent.messages.find((message) =>
    message.content.some((block) => block instanceof ToolResultBlock && block.toolUseId === 'tu-3')
  )!
  const result = resultMessage.content[0] as ToolResultBlock
  return { agent, model, result, text: result.content.map((block) => (block as TextBlock).text).join('\n') }
}

describe('context graph on an agent', () => {
  it('builds Cards as messages arrive and saves them in app state', async () => {
    const { agent } = await run({ query: 'x' })
    const state = agent.appState.get(GRAPH_STATE_KEY) as { version: number; ids: Record<string, string> }

    expect(state.version).toBe(1)
    expect(Object.values(state.ids)).toStrictEqual(['t-1', 'a-1', 'a-1.2', 't-2', 'a-2'])
  })

  it('keeps no graph state without the graph key', async () => {
    const { agent } = await run({ query: 'x' }, { strategies: [] })
    expect(agent.appState.get(GRAPH_STATE_KEY)).toBeUndefined()
  })

  describe('retrieve_context', () => {
    it('reads an artifact Card ref through to the archived original', async () => {
      const { text } = await run({ reference: 'a-1' })
      expect(text).toBe(INVOICE)
    })

    it('reads a subject Card ref as the turn it stands for', async () => {
      const { text } = await run({ reference: 't-1' })
      expect(text).toMatch(/^\[card t-1\] user: "Invoices over \$1,000 show the wrong total" · read ×2 \(\d+ tok\)\n\n/)
      expect(text).toContain('The discount rounds before tax.')
    })

    it('searches Cards and the archive by query, naming Cards', async () => {
      const { text } = await run({ query: 'discount tax' })
      expect(text).toMatch(/^\d+ matches for 'discount tax'/)
      expect(text).toContain('[ref: tu-2] [card a-1.2] read src/billing/tax.ts')
      expect(text).toContain('L1: export function tax(amount) { return amount * 0.2 }')
    })

    it('lists the Cards related to a Card, as titles and refs', async () => {
      const { text } = await run({ related: 't-1' })
      // The call that asks is still being run, so its own turn shows no tool yet.
      expect(text).toBe(
        'Cards related to [card t-1] user: "Invoices over $1,000 show the wrong total" · read ×2 (36 tok):\n' +
          '- [card t-2] user: "look again" (3 tok) (follows)\n' +
          '- [card a-1] read src/billing/invoice.ts (630 tok) [ref: tu-1] (tool: read)\n' +
          '- [card a-1.2] read src/billing/tax.ts (13 tok) [ref: tu-2] (tool: read)'
      )
    })

    it('reports a related ref that names no Card as an error', async () => {
      const { result, text } = await run({ related: 'zz-9' })
      expect(result.status).toBe('error')
      expect(text).toContain('no card for zz-9')
    })

    it('ignores related without a graph, and keeps the tool schema as it was', async () => {
      const { model } = await run({ query: 'x' }, { strategies: [] })
      const spec = vi.mocked(model.stream).mock.calls[0]![1]!.toolSpecs!.find((s) => s.name === RETRIEVAL_TOOL_NAME)!
      expect(Object.keys((spec.inputSchema as { properties: object }).properties)).toStrictEqual([
        'reference',
        'query',
        'pattern',
        'line_range',
        'context_lines',
      ])
      expect(spec.description).not.toContain('[card')
    })

    it('sends the same tools on every call', async () => {
      const { model } = await run({ related: 't-1' })
      const names = vi.mocked(model.stream).mock.calls.map(([, options]) => options!.toolSpecs!.map((s) => s.name))
      for (const call of names) expect(call).toStrictEqual(names[0])
      expect(names[0]).toStrictEqual(['read', RETRIEVAL_TOOL_NAME])
    })

    it('bounds what it returns', async () => {
      const { text } = await run({ query: 'applyDiscount Invoice total' })
      expect(text.length).toBeLessThanOrEqual(2_400 * 4 + 20)
    })
  })

  it('gives sources each new Card', async () => {
    const seen: string[] = []
    const source: GraphSource = { describe: (card) => void seen.push(card.id) }
    await run({ query: 'x' }, { strategies: [], graph: { sources: [source] } })
    expect(seen).toStrictEqual(['t-1', 'a-1', 'a-1.2', 't-2', 'a-2'])
  })
})
