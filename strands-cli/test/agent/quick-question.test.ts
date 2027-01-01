import { Agent, Message, TextBlock, ToolResultBlock, ToolUseBlock, tool } from '@strands-agents/sdk'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { answerQuickQuestion, quickQuestionPrompt } from '../../src/agent/quick-question.js'
import type { ChatTurn } from '../../src/agent/types.js'
import { ScriptedToolModel } from '../fixtures/scripted-tool-model.js'

const signal = (): AbortSignal => new AbortController().signal

function agentWith(messages: Message[], onRequest?: (messages: readonly Message[]) => void) {
  const run = vi.fn(() => 'deployed')
  const deploy = tool({ name: 'deploy', description: 'Deploys', inputSchema: z.object({}), callback: run })
  const model = new ScriptedToolModel(onRequest)
  return { agent: new Agent({ model, messages, tools: [deploy], printer: false }), run }
}

const user = (...content: (TextBlock | ToolResultBlock)[]): Message => new Message({ role: 'user', content })

describe('answerQuickQuestion', () => {
  it('asks with the conversation so far and leaves the conversation alone', async () => {
    const requests: (readonly Message[])[] = []
    const { agent } = agentWith(
      [
        user(new TextBlock('Deploy it')),
        new Message({ role: 'assistant', content: [new ToolUseBlock({ name: 'deploy', toolUseId: '1', input: {} })] }),
        user(new ToolResultBlock({ toolUseId: '1', status: 'success', content: [new TextBlock('ok')] })),
      ],
      (messages) => requests.push(messages)
    )
    const before = JSON.stringify(agent.messages)
    const seen: string[] = []

    await answerQuickQuestion(agent, 'Where is it?', signal(), (text) => seen.push(text))

    // Providers want the roles to take turns, so the question joins the last message of the user.
    expect(requests[0]!.map(({ role }) => role)).toEqual(['user', 'assistant', 'user'])
    expect(requests[0]!.at(-1)!.content.map(({ type }) => type)).toEqual(['toolResultBlock', 'textBlock'])
    expect(seen).toEqual(['done'])
    expect(JSON.stringify(agent.messages)).toBe(before)
  })

  it('never runs a tool that the model calls', async () => {
    const { agent, run } = agentWith([])

    await expect(answerQuickQuestion(agent, '[{"tool":"deploy"}]', signal(), () => {})).resolves.toBe('done')
    expect(run).not.toHaveBeenCalled()
  })

  it('says so when the provider keeps the conversation', async () => {
    const { agent } = agentWith([])
    Object.defineProperty(agent.model, 'stateful', { value: true })

    await expect(answerQuickQuestion(agent, 'Where is it?', signal(), () => {})).rejects.toThrow('at its provider')
  })
})

describe('quickQuestionPrompt', () => {
  it('tells what runs now, which the messages of the agent do not have yet', () => {
    const turn: ChatTurn = {
      id: 'turn-1',
      prompt: 'Fix the tests',
      agentName: 'Strands',
      status: 'running',
      entries: [
        { id: '1', type: 'tool', toolUseId: '1', name: 'read', input: { path: 'old.ts' }, status: 'success' },
        { id: '2', type: 'assistant', text: 'Now the tests.' },
        {
          id: '3',
          type: 'tool',
          toolUseId: '3',
          name: 'shell',
          input: { command: 'npm test' },
          status: 'running',
          result: [{ type: 'text', text: '12 passed' }],
        },
      ],
    }

    const prompt = quickQuestionPrompt('How far are the tests?', { turn, elapsedMs: 12_400 })

    expect(prompt).toContain('12 seconds after')
    expect(prompt).toContain('Now the tests.')
    expect(prompt).toContain('Tool shell (running): {"command":"npm test"}\nIts latest output:\n12 passed')
    expect(prompt).not.toContain('old.ts')
    expect(prompt).toMatch(/The question: How far are the tests\?$/)
    expect(quickQuestionPrompt('What is left?', undefined)).toContain('No work is in progress.')
  })
})
