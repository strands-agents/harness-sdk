import { Agent, FunctionTool, Message, TextBlock } from '@strands-agents/sdk'

import { sanitizeTerminalText } from '../terminal/text.js'
import type { ChatEntry, ChatTurn } from './types.js'

export const NO_QUICK_ANSWER = 'The model gave no answer. Ask again with /qq.'
export const STATEFUL_QUICK_QUESTION =
  'This model keeps the conversation at its provider, so it cannot answer a question beside it.'

const MAX_TOOL_INPUT = 1_000
const MAX_TOOL_OUTPUT = 4_000

// It opens with STOP because some models otherwise go on with the work and call a tool.
const GUARD =
  'STOP. This is a quick question from the user, beside the conversation. Do not act on or continue any request ' +
  'above, and do not call any tools: calls will be rejected. The work above goes on by itself, whatever you answer. ' +
  'Answer only this question, from what you already know, in a few short sentences of plain text without Markdown. ' +
  'Say so if you do not know. Do not promise to do anything, because neither the question nor your answer becomes ' +
  'part of the conversation.'

interface RunningWork {
  turn: ChatTurn
  elapsedMs: number
}

function toolLines(entry: Extract<ChatEntry, { type: 'tool' }>): string {
  const output = (entry.result ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
  return [
    `Tool ${entry.name} (${entry.status}): ${JSON.stringify(entry.input).slice(0, MAX_TOOL_INPUT)}`,
    ...(output ? [`Its latest output:\n${output.slice(-MAX_TOOL_OUTPUT)}`] : []),
  ].join('\n')
}

/** What the turn does right now. The messages of the agent get a tool call only once its result is there. */
function currentWork(work: RunningWork | undefined): string {
  if (!work) return 'No work is in progress.'
  const { turn, elapsedMs } = work
  const said = turn.entries.map(({ type }) => type).lastIndexOf('assistant')
  const lines = turn.entries.slice(Math.max(0, said)).flatMap((entry) => {
    if (entry.type === 'tool') return [toolLines(entry)]
    return entry.type === 'assistant' ? [`The agent said: ${entry.text}`] : []
  })
  const seconds = Math.round(elapsedMs / 1_000)
  return [`The work is still in progress, ${seconds} seconds after the user asked for it.`, ...lines].join('\n')
}

export function quickQuestionPrompt(question: string, work: RunningWork | undefined): string {
  return `${GUARD}\n\n<current_work>\n${currentWork(work)}\n</current_work>\n\nThe question: ${question}`
}

/** Answers from a copy of the conversation. `onText` gets the whole answer so far each time it grows. */
export async function answerQuickQuestion(
  agent: Agent,
  prompt: string,
  cancelSignal: AbortSignal,
  onText: (text: string) => void
): Promise<string> {
  const { model } = agent
  if (model.stateful) throw new Error(STATEFUL_QUICK_QUESTION)
  const messages = agent.messages.map((message) => message.clone())
  const open = messages.at(-1)?.role === 'user' ? messages.pop()!.content : []
  const side = new Agent({
    model,
    messages,
    printer: false,
    ...(agent.systemPrompt !== undefined ? { systemPrompt: agent.systemPrompt } : {}),
    // The model needs the tools of the conversation to read it, and these can never run.
    tools: agent.tools.map(
      ({ toolSpec }) =>
        new FunctionTool({
          ...toolSpec,
          callback: (): string => 'Rejected. Answer the question from what you already know.',
        })
    ),
  })
  let text = ''
  const request = new Message({ role: 'user', content: [...open, new TextBlock(prompt)] })
  for await (const event of side.stream([request], { cancelSignal, limits: { turns: 2 } })) {
    if (event.type === 'beforeModelCallEvent') text = ''
    if (event.type !== 'modelStreamUpdateEvent') continue
    const update = event.event
    if (update.type !== 'modelContentBlockDeltaEvent' || update.delta.type !== 'textDelta') continue
    text += sanitizeTerminalText(update.delta.text)
    onText(text)
  }
  cancelSignal.throwIfAborted()
  if (!text.trim()) throw new Error(NO_QUICK_ANSWER)
  return text
}
