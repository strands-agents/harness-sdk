import { describe, expect, it } from 'vitest'
import { Message, TextBlock, ToolResultBlock, ToolUseBlock } from '../../../types/messages.js'
import { ContextGraph } from '../context-graph.js'
import { LexicalScorer } from '../scorer.js'

/** One turn that reads three files, one call at a time. */
function conversation(): Message[] {
  const messages = [new Message({ role: 'user', content: [new TextBlock('Look at the files')] })]
  for (const id of ['tu-1', 'tu-2', 'tu-3']) {
    messages.push(
      new Message({
        role: 'assistant',
        content: [new ToolUseBlock({ name: 'read', toolUseId: id, input: { path: `${id}.ts` } })],
      }),
      new Message({
        role: 'user',
        content: [new ToolResultBlock({ toolUseId: id, status: 'success', content: [new TextBlock('placeholder')] })],
      })
    )
  }
  return messages
}

async function score(contents: Record<string, string>, question: string) {
  const graph = new ContextGraph()
  await graph.sync(conversation())
  return new LexicalScorer().score({ graph, question, contents: new Map(Object.entries(contents)) })
}

describe('LexicalScorer', () => {
  it('ranks a Card whose content shares the question terms above one that does not', async () => {
    const scores = await score(
      { 'a-1': 'invoice discount rounding', 'a-1.2': 'weather forecast' },
      'invoice discount rounding'
    )

    expect(scores.get('a-1')).toBeGreaterThan(scores.get('a-1.2')!)
    expect(scores.get('a-1.2')).toBe(0)
  })

  it('scores the content it is given, not the Card description or title', async () => {
    const scores = await score({ 'a-1': 'weather forecast', 'a-1.2': 'weather forecast' }, 'tu-1.ts read')

    expect(scores.get('a-1')).toBe(0)
  })

  it('adds one hop of propagation along links, and no more', async () => {
    const scores = await score({ 'a-1': 'invoice discount', 't-1': 'unrelated words' }, 'invoice discount')

    // t-1 is one hop from a-1 and takes on part of its score; a-1.2 is two hops away.
    expect(scores.get('t-1')).toBeGreaterThan(0)
    expect(scores.get('a-1.2')).toBe(0)
    expect(scores.get('t-1')).toBeLessThan(scores.get('a-1')!)
  })

  it('scores 0 when the question has no terms', async () => {
    const scores = await score({ 'a-1': 'invoice' }, 'the a of')

    expect([...scores.values()].every((value) => value === 0)).toBe(true)
  })
})
