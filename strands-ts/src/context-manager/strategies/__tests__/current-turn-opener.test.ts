/**
 * The user message that opens the current turn survives whole-message offloading, so the agent keeps working on the
 * request it was given after a summary replaces the turn's earlier steps.
 */

import { describe, it, expect, vi } from 'vitest'
import { Agent } from '../../../agent/agent.js'
import { ContextManager } from '../../context-manager.js'
import {
  formatSummarized,
  isOffloaded,
  offloadPlaceholder,
  REMOVED_MESSAGES,
  SUMMARY_FOLLOWS_NEXT_USER_MESSAGE,
} from '../../placeholder.js'
import { Offload } from '../offload/index.js'
import {
  currentTurnOpener,
  EmergencyTruncateStrategy,
  isTurnOpener,
  markTurnOpener,
  TURN_OPENER_KEY,
} from '../offload/base.js'
import { AfterModelCallEvent, BeforeInvocationEvent } from '../../../hooks/events.js'
import { ContextWindowOverflowError } from '../../../errors.js'
import { logger } from '../../../logging/logger.js'
import { SUMMARIZE_GUARD } from '../../../models/summarize.js'
import { Message, SummaryBlock, TextBlock, ToolResultBlock, ToolUseBlock } from '../../../types/messages.js'
import type { MessageMetadata, Role } from '../../../types/messages.js'
import { createMockAgent, invokeTrackedHook } from '../../../__fixtures__/agent-helpers.js'
import { heuristicCountTokens, makeContext } from '../../../__fixtures__/context-manager-helpers.js'
import { MockMessageModel } from '../../../__fixtures__/mock-message-model.js'
import type { ContextState } from '../../types.js'

const TASK = 'Read every file in the project, then tell me the total line count.'

function text(role: Role, value: string, metadata?: MessageMetadata): Message {
  return new Message({ role, content: [new TextBlock(value)], ...(metadata && { metadata }) })
}

function toolUse(toolUseId: string): Message {
  return new Message({
    role: 'assistant',
    content: [new ToolUseBlock({ name: 'read_file', toolUseId, input: { path: toolUseId } })],
  })
}

function toolResult(toolUseId: string): Message {
  return new Message({
    role: 'user',
    content: [new ToolResultBlock({ toolUseId, status: 'success', content: [new TextBlock('line\n'.repeat(200))] })],
  })
}

function toolSteps(ids: string[]): Message[] {
  return ids.flatMap((id) => [toolUse(id), toolResult(id)])
}

/** A greeting turn, then a task whose tool loop is under way. */
function toolLoop(): Message[] {
  return [
    text('user', 'hello'),
    text('assistant', 'Hello! How can I help?'),
    text('user', TASK),
    ...toolSteps(['t1', 't2']),
  ]
}

/** The tool loop as the agent stores it, with each prompt marked as its turn's opener. */
function markedToolLoop(): Message[] {
  const messages = toolLoop()
  messages[0] = markTurnOpener([messages[0]!])[0]!
  messages[2] = markTurnOpener([messages[2]!])[0]!
  return messages
}

/** The marked tool loop once the greeting reply was summarized, with `steps` tool steps under way. */
function afterGreetingSummary(steps: number): Message[] {
  const marker = offloadPlaceholder(
    'summarize',
    formatSummarized(REMOVED_MESSAGES, 40, 'The user said hello.'),
    undefined,
    40
  )
  const messages = markedToolLoop()
  const ids = Array.from({ length: steps }, (_, index) => `t${index + 1}`)
  return [messages[0]!, new Message({ role: 'assistant', content: [marker] }), messages[2]!, ...toolSteps(ids)]
}

/** A structured output turn, then a tool loop whose prompt was merged into the structured output tool result. */
function afterStructuredOutput(): Message[] {
  const result = new ToolResultBlock({ toolUseId: 'so1', status: 'success', content: [new TextBlock('ok')] })
  const prompt = markTurnOpener([text('user', TASK)])[0]!
  const opener = prompt.with({ content: [result, ...prompt.content] })
  return [...markTurnOpener([text('user', 'hello')]), toolUse('so1'), opener, ...toolSteps(['t1', 't2', 't3'])]
}

/** A summarizer that answers every request with the same client-side summary. */
function summarizer() {
  return vi.fn(async (_messages: Message[], _options?: unknown) => ({
    content: [new SummaryBlock({ text: 'Summary of content.' })],
  }))
}

function summarizeContext(messages: Message[], summarize = summarizer()): ContextState {
  return makeContext(messages, { utilization: 0.9, model: { modelInfo: {}, summarize } })
}

function overflowContext(messages: Message[]): ContextState {
  return makeContext(messages, { utilization: 1.1, overflow: true })
}

function allTexts(messages: Message[]): string[] {
  return messages.flatMap((message) => message.content.filter((block) => block instanceof TextBlock).map((b) => b.text))
}

function userTexts(messages: Message[]): string[] {
  return allTexts(messages.filter((message) => message.role === 'user'))
}

function contentMessages(messages: Message[]): number {
  return messages.filter((message) => !message.content.every(isOffloaded)).length
}

function toolUseIds(messages: Message[]): string[] {
  return messages.flatMap((message) =>
    message.content.filter((block) => block instanceof ToolUseBlock).map((block) => block.toolUseId)
  )
}

/** The tool result ids with no matching tool use in the message before them. */
function orphanToolResults(messages: Message[]): string[] {
  return messages.flatMap((message, index) =>
    message.content
      .filter((block) => block instanceof ToolResultBlock)
      .map((block) => block.toolUseId)
      .filter((id) => !toolUseIds(messages.slice(Math.max(0, index - 1), index)).includes(id))
  )
}

function alternates(messages: Message[]): boolean {
  return messages.every((message, index) => index === 0 || message.role !== messages[index - 1]!.role)
}

describe('currentTurnOpener', () => {
  it('finds the last user message without a tool result', () => {
    expect(currentTurnOpener(toolLoop())).toBe(2)
  })

  it('is undefined in the first turn since message 0 is protected already', () => {
    expect(currentTurnOpener([text('user', TASK), ...toolSteps(['t1'])])).toBeUndefined()
  })

  it('prefers the marked request over later user text the SDK added', () => {
    // A forced structured output pass appends its own prompt as a user message mid-turn.
    const messages = [
      ...markedToolLoop(),
      text('assistant', 'Done.'),
      text('user', 'Use the structured output tool now.'),
    ]

    expect(currentTurnOpener(messages)).toBe(2)
  })

  it('is undefined when the marked request is message 0', () => {
    const messages = [...markTurnOpener([text('user', TASK)]), ...toolSteps(['t1']), text('user', 'x')]

    expect(currentTurnOpener(messages)).toBeUndefined()
  })
})

describe('markTurnOpener', () => {
  it('marks a copy of the last user message without a tool result', () => {
    const prompt = [text('user', 'context'), text('assistant', 'ok'), text('user', TASK)]

    const marked = markTurnOpener(prompt)

    expect(marked.map(isTurnOpener)).toEqual([false, false, true])
    expect(marked[2]!.content).toEqual(prompt[2]!.content)
    expect(marked[2]!.trackingId).toBe(prompt[2]!.trackingId)
    expect(prompt[2]!.metadata).toBeUndefined()
  })

  it('keeps existing metadata', () => {
    const pinned = text('user', TASK, { custom: { pinned: true } })

    expect(markTurnOpener([pinned])[0]!.metadata).toEqual({ custom: { pinned: true, turn_opener: true } })
  })

  it.each([
    ['metadata', undefined],
    ['custom metadata', {}],
  ] as const)('marks a message without %s', (_name, metadata) => {
    expect(isTurnOpener(markTurnOpener([text('user', TASK, metadata)])[0]!)).toBe(true)
  })

  it('leaves messages without a request unchanged', () => {
    const messages = [toolResult('t1')]

    expect(markTurnOpener(messages)).toBe(messages)
  })

  it('persists the mark as metadata.custom.turn_opener', () => {
    expect(TURN_OPENER_KEY).toBe('turn_opener')
    expect(markTurnOpener([text('user', TASK)])[0]!.toJSON().metadata).toEqual({ custom: { turn_opener: true } })
  })
})

describe('ContextManager marks the opener', () => {
  const reply = (value: string) => ({ type: 'textBlock' as const, text: value })

  it('marks each prompt the caller adds', async () => {
    const model = new MockMessageModel().addTurn(reply('Hi!')).addTurn(reply('Done.'))
    const agent = new Agent({ model, printer: false, contextManager: { strategies: [] } })

    await agent.invoke('hello')
    await agent.invoke(TASK)

    expect(agent.messages.map(isTurnOpener)).toEqual([true, false, true, false])
  })

  it('marks the prompt a later hook rebuilt', async () => {
    const model = new MockMessageModel().addTurn(reply('Done.'))
    const agent = new Agent({ model, printer: false, contextManager: { strategies: [] } })
    agent.addHook(BeforeInvocationEvent, (event) => {
      event.messages = [text('user', '[redacted]')]
    })

    await agent.invoke(TASK)

    expect(agent.messages.map(isTurnOpener)).toEqual([true, false])
  })

  it('leaves prompts unmarked without a context manager', async () => {
    const agent = new Agent({ model: new MockMessageModel().addTurn(reply('Hi!')), printer: false })

    await agent.invoke('hello')

    expect(agent.messages.some(isTurnOpener)).toBe(false)
  })
})

describe('summarize keeps the current request', () => {
  it('keeps the request as a user message after summarizing the tool loop', async () => {
    const messages = toolLoop()
    const opener = messages[2]!
    const summarize = summarizer()
    const strategy = Offload.summarize('*').when({ contextUtilization: '80%', preserveRecent: 1 })

    expect(await strategy.apply(summarizeContext(messages, summarize))).toBe(true)

    // The greeting reply and the finished tool steps are one summary after the request, which stays a user message of
    // its own: a marker before it points at the summary, so it is not merged into the greeting.
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    expect(messages[0]!.content).toEqual(toolLoop()[0]!.content)
    expect(messages[1]!.content.map(isOffloaded)).toEqual([true])
    expect((messages[1]!.content[0] as TextBlock).text).toBe(SUMMARY_FOLLOWS_NEXT_USER_MESSAGE)
    expect(messages[2]).toBe(opener)
    expect((messages[3]!.content[0] as TextBlock).text).toMatch(/^\[Summarized/)
    expect(messages[3]!.content.at(-1)).toBeInstanceOf(ToolUseBlock)
    expect(summarize).toHaveBeenCalledTimes(1)
  })

  it('message 0 holds only the first prompt after several summarized turns', async () => {
    const messages = [text('user', 'hello'), text('assistant', 'Hello! How can I help?')]
    const context = summarizeContext(messages)
    const strategy = Offload.summarize('*').when({ contextUtilization: '80%', preserveRecent: 1 })
    const requests = [1, 2, 3].map((turn) => `Task ${turn}: read the files.`)

    for (const [index, request] of requests.entries()) {
      const turn = index + 1
      messages.push(...markTurnOpener([text('user', request)]), ...toolSteps([`t${turn}.1`, `t${turn}.2`]))
      expect(await strategy.apply(context)).toBe(true)
      messages.push(text('assistant', `Done with task ${turn}.`))
    }

    expect(messages[0]!.content).toEqual([new TextBlock('hello')])
    // Each earlier request was summarized once its turn was over; only the current one is still user text.
    expect(userTexts(messages).filter((value) => value.startsWith('Task'))).toEqual([requests.at(-1)])
    expect(messages.slice(0, 3).map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
  })

  it('summarizes the tool loop over the agent prefix which holds the request', async () => {
    const messages = toolLoop()
    const expectedPrefix = messages.slice(0, 5)
    const summarize = summarizer()
    const strategy = Offload.summarize('*').when({ contextUtilization: '80%', preserveRecent: 1 })

    await strategy.apply(summarizeContext(messages, summarize))

    // One request, the history up to the run's last message as the agent sent it, so it shares the agent's prompt
    // cache, its instruction joins the tool result turn, and the summarizer sees the request the loop works on.
    expect(summarize.mock.calls.map(([request]) => request)).toEqual([expectedPrefix])
  })

  it("keeps the request through a mid-loop summary at the auto preset's settings", async () => {
    const messages = [
      text('user', 'hello'),
      text('assistant', 'Hi, what can I help with?'),
      text('user', 'Refactor the parser'),
      ...toolSteps(['t1', 't2', 't3']),
    ]
    const strategy = Offload.summarize('*').when({ contextUtilization: '85%', preserveRecent: 4 })

    expect(await strategy.apply(summarizeContext(messages))).toBe(true)

    expect(userTexts(messages)).toEqual(['hello', 'Refactor the parser'])
  })
})

describe('an opener holding a tool result', () => {
  it('summarize keeps the tool use the opener answers', async () => {
    const messages = afterStructuredOutput()
    const strategy = Offload.summarize('*').when({ contextUtilization: '80%', preserveRecent: 1 })

    await strategy.apply(summarizeContext(messages))

    expect(orphanToolResults(messages)).toEqual([])
    expect(userTexts(messages)).toContain(TASK)
  })

  it('emergency truncation keeps the tool use the opener answers', async () => {
    const messages = afterStructuredOutput()
    const context = overflowContext(messages)

    for (let pass = 0; pass < 3; pass++) await new EmergencyTruncateStrategy().apply(context)

    expect(orphanToolResults(messages)).toEqual([])
    expect(userTexts(messages)).toContain(TASK)
  })
})

describe('summarize skips an earlier summary', () => {
  it('does not summarize a run holding only an earlier summary', async () => {
    const messages = afterGreetingSummary(1)
    const before = [...messages]
    const summarize = summarizer()
    const strategy = Offload.summarize('*').when({ contextUtilization: '80%', preserveRecent: 2 })

    expect(await strategy.apply(summarizeContext(messages, summarize))).toBe(false)

    expect(summarize).not.toHaveBeenCalled()
    expect(messages).toEqual(before)
  })

  it('does not summarize a placeholder standing alone again', async () => {
    const messages = ['task', 'old1', 'old2', 'old3', 'recent'].map((value, index) =>
      text(index % 2 ? 'assistant' : 'user', value)
    )
    const summarize = summarizer()
    const context = summarizeContext(messages, summarize)
    const strategy = Offload.summarize('*').when({ contextUtilization: '80%', preserveRecent: 1 })
    expect(await strategy.apply(context)).toBe(true)
    const summarized = [...messages]

    expect(await strategy.apply(context)).toBe(false)

    expect(summarize).toHaveBeenCalledTimes(1)
    expect(messages).toEqual(summarized)
  })

  it('summarizes an earlier summary together with new messages', async () => {
    const messages = afterGreetingSummary(2)
    const summarize = summarizer()
    const strategy = Offload.summarize('*').when({ contextUtilization: '80%', preserveRecent: 1 })

    expect(await strategy.apply(summarizeContext(messages, summarize))).toBe(true)

    expect(summarize).toHaveBeenCalledTimes(1)
    expect(allTexts(messages).some((value) => value.includes('The user said hello.'))).toBe(false)
    expect(userTexts(messages)).toEqual(['hello', TASK])
  })

  it('an overflow after the first turn falls through to emergency truncation', async () => {
    const messages = afterGreetingSummary(6)
    const opener = messages[2]!
    const summarize = summarizer()
    const agent = createMockAgent({
      messages,
      extra: {
        model: {
          modelInfo: {},
          getConfig: () => ({}),
          countTokens: async (msgs: Message[]) => heuristicCountTokens(msgs),
          estimateUtilization: () => 0.9,
          summarize,
        },
      } as unknown as Partial<Agent>,
    })
    const strategy = Offload.summarize('*').when({ contextUtilization: '80%', preserveRecent: 12 })
    await new ContextManager({ strategies: [strategy], archive: false }).initAgent(agent)

    for (const kept of [
      ['t2', 't3', 't4', 't5', 't6'],
      ['t3', 't4', 't5', 't6'],
      ['t4', 't5', 't6'],
    ]) {
      const event = new AfterModelCallEvent({
        agent,
        model: agent.model,
        invocationState: {},
        attemptCount: 1,
        error: new ContextWindowOverflowError('overflow'),
      })
      await invokeTrackedHook(agent, event)

      expect(event.retry).toBe(true)
      expect(toolUseIds(messages)).toEqual(kept)
    }
    expect(summarize).not.toHaveBeenCalled()
    expect(messages).toContain(opener)
  })
})

describe('emergency truncation keeps the current request', () => {
  it('keeps the request when it falls in the oldest messages', async () => {
    const messages = [...markedToolLoop(), ...toolSteps(['t3', 't4'])]
    const [first, opener] = [messages[0], messages[2]]

    expect(await new EmergencyTruncateStrategy().apply(overflowContext(messages))).toBe(true)

    expect(allTexts(messages)).not.toContain('Hello! How can I help?')
    expect(messages[0]).toBe(first)
    expect(messages[2]).toBe(opener)
    expect(opener!.content).toEqual(toolLoop()[2]!.content)
    expect(alternates(messages)).toBe(true)
  })

  it('reaches the tool steps past the request across passes', async () => {
    const messages = afterGreetingSummary(6)
    const opener = messages[2]
    const context = overflowContext(messages)

    for (let pass = 0; pass < 3; pass++) expect(await new EmergencyTruncateStrategy().apply(context)).toBe(true)

    expect(toolUseIds(messages)).not.toContain('t1')
    expect(messages).toContain(opener)
  })

  it.each([
    ['greeting', markedToolLoop],
    ['summary', () => afterGreetingSummary(2)],
  ])('shrinks a short history across passes (%s)', async (_name, build) => {
    const messages = build()
    const opener = messages[2]
    const context = overflowContext(messages)

    const results: boolean[] = []
    for (let pass = 0; pass < 3; pass++) {
      const kept = contentMessages(messages)
      results.push(await new EmergencyTruncateStrategy().apply(context))
      expect(results.at(-1)).toBe(contentMessages(messages) < kept)
    }

    expect(results.at(-1)).toBe(false)
    expect(toolUseIds(messages)).not.toContain('t1')
    expect(messages).toContain(opener)
  })

  it.each([
    ['one reply left', () => [...afterGreetingSummary(0), text('assistant', 'Reading the files now.')]],
    ['final tool result', () => afterGreetingSummary(1)],
  ])('warns on an overflow it cannot reduce without the request (%s)', async (_name, build) => {
    const messages = build()
    const before = [...messages]
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    expect(await new EmergencyTruncateStrategy().apply(overflowContext(messages))).toBe(false)

    expect(messages).toEqual(before)
    expect(warnSpy.mock.calls).toEqual([
      ['openerIndex=<2> | cannot reduce context without removing the current request, keeping it'],
    ])
    warnSpy.mockRestore()
  })
})

describe('drop keeps the current request', () => {
  it('keeps the request as a user message after dropping the tool loop', async () => {
    const messages = toolLoop()

    expect(await Offload.drop('*').when({ preserveRecent: 1 }).apply(summarizeContext(messages))).toBe(true)

    expect(userTexts(messages)).toEqual(['hello', TASK])
  })
})

describe('summarize instructions', () => {
  it('the guard opens with stop and bans tool calls', () => {
    // Without the STOP, Gemini answered the summarize call with a tool call.
    expect(SUMMARIZE_GUARD.startsWith('STOP.')).toBe(true)
    expect(SUMMARIZE_GUARD).toContain('do not call any tools - tool calls will be rejected')
  })

  it('the guard asks to keep tool results', () => {
    // Without it, gpt-4o sometimes reported the last tool call as rejected and dropped its result.
    expect(SUMMARIZE_GUARD).toContain('including the results of any tool calls')
  })

  it('the guard asks to be left out of the summary', () => {
    expect(
      SUMMARIZE_GUARD.endsWith('This summarize request is not part of the conversation: leave it out of the summary.')
    ).toBe(true)
  })
})
