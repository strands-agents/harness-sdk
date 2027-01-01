import { commandResult, joinTruncated, splitCommandResult, type CommandResult } from '../terminal/shell-output.js'
import type { ChatEntry, ChatToolResultContent } from './types.js'

type ToolCall = Pick<Extract<ChatEntry, { type: 'tool' }>, 'status' | 'result' | 'error'>

/** What a tool call left behind, as the chat shows it. The model gets the original. */
export interface ToolOutcome {
  content: readonly ChatToolResultContent[]
  /** Set when a command ended by itself with another code than 0. The call itself worked. */
  exitCode?: number
  error?: string
  /** Why the call was not allowed to run. */
  denied?: string
}

const outcomes = new WeakMap<ToolCall, ToolOutcome>()

export function toolOutcome(entry: ToolCall): ToolOutcome {
  const known = outcomes.get(entry)
  if (known) return known
  const result = entry.result?.map((item): ChatToolResultContent => {
    const text = item.type === 'text' ? joinTruncated(item.text) : undefined
    return text === undefined ? item : { type: 'text', text }
  })
  const call: ToolCall = result ? { ...entry, result } : entry
  const outcome = entry.status === 'error' ? failedOutcome(call) : finishedOutcome(call)
  outcomes.set(entry, outcome)
  return outcome
}

function finishedOutcome({ result = [] }: ToolCall): ToolOutcome {
  let exitCode = 0
  const content = result.map((item): ChatToolResultContent => {
    const command = readCommandResult(item)
    if (!command) return item
    exitCode ||= command.exitCode
    return { type: 'text', text: command.text }
  })
  return { content, ...(exitCode ? { exitCode } : {}) }
}

function readCommandResult(item: ChatToolResultContent): CommandResult | undefined {
  if (item.type === 'json') return commandResult(item.value)
  const found = item.type === 'text' ? splitCommandResult(item.text) : undefined
  return found?.before === '' ? found.result : undefined
}

/** The SDK repeats an error as the text of the result. A saved session and an agent in Python have only that text. */
function failedOutcome({ result = [], error }: ToolCall): ToolOutcome {
  const text = result.length === 1 && result[0]!.type === 'text' ? result[0]!.text : ''
  if (text.startsWith('DENIED: ')) return { content: [], denied: text.slice('DENIED: '.length) }
  const repeated = text.startsWith('Error: ') ? text.slice('Error: '.length) : undefined
  const message = error ?? repeated
  if (message === undefined) return { content: result }
  const content = message === repeated ? [] : result
  const stopped = splitCommandResult(message)
  if (!stopped) return { content, error: message }
  return { content: [...content, { type: 'text', text: stopped.result.text }], error: stopped.before }
}
