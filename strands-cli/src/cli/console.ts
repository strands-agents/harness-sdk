import { createInterface, Interface } from 'node:readline/promises'

import type { CliConfigStore } from '../config/store.js'

import type { PythonOptions } from '../project/python.js'

import {
  InterventionActions,
  TextBlock,
  type Agent,
  type AgentResult,
  type AgentStreamEvent,
  type BeforeToolCallEvent,
  type ToolResultContent,
  type Usage,
} from '@strands-agents/sdk'
import { stdin, stdout } from 'node:process'
import { dropPendingInterrupt, type ToolCallApprover, type ToolCallDecision } from '../agent/interventions.js'
import type { ChatEvent } from '../agent/types.js'
import { escapePermissionText, graphemes, sanitizeTerminalText } from '../terminal/text.js'
import { normalizeUsage, RunUsage, type NormalizedUsage } from '../usage.js'

const EXIT_WORDS = new Set(['exit', 'quit'])
const SPINNER_FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'

const DIM = '\x1b[2m'
const CYAN = '\x1b[36m'
const GREEN = '\x1b[32m'
const RED = '\x1b[31m'
const RESET = '\x1b[0m'
const CLEAR_LINE = '\r\x1b[K'

const MAX_TOOL_INPUT = 80
const STYLED = stdout.isTTY === true

function style(text: string, code: string): string {
  return STYLED ? `${code}${text}${RESET}` : text
}

function summarizeToolInput(toolInput: unknown): string {
  const text = typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput ?? '')
  const clean = sanitizeTerminalText(text)
  if (clean.length <= MAX_TOOL_INPUT) return clean
  let summary = ''
  for (const character of graphemes(clean)) {
    if (summary.length + character.length >= MAX_TOOL_INPUT) break
    summary += character
  }
  return summary + '…'
}

/**
 * Renders one agent turn's stream events, tracking which section is active.
 *
 * Reasoning and answer text stream under their own headers; tool calls and results print as
 * dim one-liners. A spinner covers the wait before the first renderable event.
 */
export class TurnRenderer {
  private section: 'thinking' | 'answer' | null = null

  constructor(private readonly model: Agent['model'] | undefined = undefined) {}

  /** Whether this event produces visible output (vs. a lifecycle/no-op event). */
  static renders(event: AgentStreamEvent): boolean {
    if (event.type === 'modelStreamUpdateEvent') {
      const inner = event.event
      if (inner.type === 'modelContentBlockDeltaEvent') {
        return inner.delta.type === 'textDelta' || inner.delta.type === 'reasoningContentDelta'
      }
      return inner.type === 'modelContentBlockStartEvent' && inner.start?.type === 'toolUseStart'
    }
    return event.type === 'beforeToolCallEvent' || event.type === 'toolResultEvent'
  }

  private switchTo(section: 'thinking' | 'answer', header: string): void {
    if (this.section === section) {
      return
    }
    if (this.section !== null) {
      stdout.write(STYLED ? `${RESET}\n` : '\n')
    }
    stdout.write(header)
    this.section = section
  }

  private breakStream(): void {
    if (this.section !== null) {
      stdout.write(STYLED ? `${RESET}\n` : '\n')
      this.section = null
    }
  }

  handle(event: AgentStreamEvent): void {
    if (event.type === 'modelStreamUpdateEvent') {
      const inner = event.event
      if (inner.type === 'modelContentBlockDeltaEvent') {
        if (inner.delta.type === 'reasoningContentDelta') {
          if (inner.delta.text) {
            this.switchTo('thinking', STYLED ? DIM + 'thinking > ' : 'thinking > ')
            stdout.write(sanitizeTerminalText(inner.delta.text))
          }
        } else if (inner.delta.type === 'textDelta') {
          if (inner.delta.text) {
            this.switchTo('answer', style('agent >', CYAN) + ' ')
            stdout.write(sanitizeTerminalText(inner.delta.text))
          }
        }
      }
      return
    }
    if (event.type === 'beforeToolCallEvent') {
      this.printToolCall(event.toolUse.name, event.toolUse.input)
    } else if (event.type === 'toolResultEvent') {
      this.printToolResult(event.result.status, event.result.content, event.result.error?.message)
    }
  }

  handleChat(event: ChatEvent): void {
    if (event.type === 'textDelta' || event.type === 'reasoningDelta') {
      this.switchTo(
        event.type === 'textDelta' ? 'answer' : 'thinking',
        event.type === 'textDelta' ? style('agent >', CYAN) + ' ' : 'thinking > '
      )
      stdout.write(sanitizeTerminalText(event.text))
    } else if (event.type === 'toolStart') {
      this.printToolCall(event.name, event.input)
    } else if (event.type === 'toolResult') {
      this.printToolResult(
        event.status,
        event.content.map(
          (block) =>
            new TextBlock(
              block.type === 'text'
                ? block.text
                : block.type === 'json'
                  ? JSON.stringify(block.value)
                  : `[${block.type}]`
            )
        ),
        event.error
      )
    }
  }

  private printToolCall(name: string, input: unknown): void {
    this.breakStream()
    const args = summarizeToolInput(input)
    stdout.write(style(`⚙ ${sanitizeTerminalText(name)}(${args})`, DIM) + '\n')
  }

  private printToolResult(
    status: 'success' | 'error',
    content: readonly ToolResultContent[] = [],
    error?: string
  ): void {
    this.breakStream()
    if (status === 'error') {
      const detail = error ? `: ${sanitizeTerminalText(error)}` : ''
      stdout.write(`${style('✗', RED)} ${style(`error${detail}`, DIM)}\n`)
      return
    }
    const result = summarizeToolResult(content)
    stdout.write(result ? `${style('↳', DIM)} ${result}\n` : `${style('✓', GREEN)} ${style('done', DIM)}\n`)
  }

  finish(
    result:
      | {
          metrics?: {
            latestAgentInvocation?: { usage: Usage } | undefined
            accumulatedUsage?: Usage
          }
        }
      | undefined,
    runUsage?: NormalizedUsage
  ): void {
    this.breakStream()
    const reportedUsage = result?.metrics?.latestAgentInvocation?.usage ?? result?.metrics?.accumulatedUsage
    const usage = runUsage ?? (reportedUsage ? normalizeUsage(this.model, reportedUsage) : undefined)
    if (usage) {
      const parts: string[] = []
      if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
        parts.push(`${usage.inputTokens} in`, `${usage.outputTokens} out`)
      } else {
        parts.push('input/output split unavailable')
      }
      const cacheRead = usage.cacheReadInputTokens ?? 0
      const cacheWrite = usage.cacheWriteInputTokens ?? 0
      if (cacheRead > 0 || cacheWrite > 0) {
        parts.push(`${cacheRead + cacheWrite} cached: ${cacheWrite}w ${cacheRead}r`)
      }
      const pending = usage.incomplete ? ' so far; background usage incomplete' : ''
      stdout.write(style(`${usage.totalTokens} tokens${pending}  (${parts.join(' / ')})`, DIM) + '\n')
    }
    stdout.write('\n')
  }
}

function summarizeToolResult(content: readonly ToolResultContent[]): string {
  return content
    .map((block) => {
      switch (block.type) {
        case 'textBlock':
          return block.text
        case 'jsonBlock':
          return JSON.stringify(block.json)
        case 'imageBlock':
          return `[image: ${block.format}]`
        case 'videoBlock':
          return `[video: ${block.format}]`
        case 'documentBlock':
          return `[document: ${block.name}.${block.format}]`
        case 'toolReferenceBlock':
          return `[tool: ${block.name}]`
        case 'unknownBlock':
          return '[unsupported content]'
      }
    })
    .map(sanitizeTerminalText)
    .filter(Boolean)
    .join('\n')
}

export function approvalNeeded(toolName: string): string {
  return `A call to ${sanitizeTerminalText(toolName)} needs approval, and print mode cannot ask for it. Open the agent in the chat to approve it.`
}

/** The user reads every character of a call before it runs, so nothing is cut or hidden. */
function approvalQuestion(toolName: string, input: unknown, reason: string | undefined): string {
  const why = reason ? `Reason: ${escapePermissionText(reason).replaceAll('\n', ' ')}\n` : ''
  return `\n${why}Allow ${escapePermissionText(`${toolName}(${JSON.stringify(input)})`)}? [y/N] `
}

function isYes(answer: string): boolean {
  return ['y', 'yes'].includes(answer.trim().toLowerCase())
}

/** Approves tool calls in the terminal. Until `question` is set, nobody can, and every call is refused. */
export class ConsoleApprover implements ToolCallApprover {
  question?: (query: string) => Promise<string>
  /** The first tool that needed an approval nobody could give. */
  refusedTool: string | undefined

  constructor(private readonly _onRefused: () => void) {}

  async confirm({ toolUse }: BeforeToolCallEvent, reason?: string): Promise<ToolCallDecision> {
    const { question } = this
    if (!question) {
      this.refusedTool ??= toolUse.name
      this._onRefused()
      return InterventionActions.deny('The call needs approval, and nobody can give it in this mode.')
    }
    return isYes(await question(approvalQuestion(toolUse.name, toolUse.input, reason)))
      ? InterventionActions.proceed()
      : InterventionActions.deny(`Tool call denied by the user: ${toolUse.name}`)
  }
}

async function spin(signal: { stopped: boolean }): Promise<void> {
  if (!STYLED) {
    return
  }
  let i = 0
  while (!signal.stopped) {
    stdout.write(`\r${SPINNER_FRAMES[i % SPINNER_FRAMES.length]} thinking… `)
    i++
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  stdout.write(CLEAR_LINE)
}

export async function runTurn(agent: Agent, message: string): Promise<void> {
  const dropped = dropPendingInterrupt(agent)
  if (dropped) process.stderr.write(`${dropped}\n`)
  const renderer = new TurnRenderer(agent.model)
  const runUsage = RunUsage.start(agent)
  const signal = { stopped: false }
  const spinner = spin(signal)
  let result: AgentResult | undefined

  try {
    const stream = agent.stream(message)
    let next = await stream.next()
    while (!next.done) {
      const event = next.value
      if (TurnRenderer.renders(event)) {
        if (!signal.stopped) {
          signal.stopped = true
          await spinner // clears the spinner line before any output
        }
        renderer.handle(event)
      }
      next = await stream.next()
    }
    result = next.value
    if (result?.stopReason === 'interrupt') {
      process.stderr.write('Stopped: a tool waits for an answer that this mode cannot give.\n')
    }
  } finally {
    if (!signal.stopped) {
      signal.stopped = true
      await spinner
    }
    renderer.finish(result, runUsage.total())
  }
}

interface PlainPrompt {
  question(query: string, options?: { signal?: AbortSignal }): Promise<string>
  close(): void
}

export async function runPlainChat(
  agent: Agent,
  firstRequest: string | undefined,
  prompt?: PlainPrompt,
  approver?: ConsoleApprover
): Promise<void> {
  const rl = prompt ?? createInterface({ input: stdin, output: stdout })
  const question = questionOf(rl)
  if (approver) approver.question = question
  stdout.write("Strands harness: type a message, or 'exit' to quit.\n\n")
  try {
    if (firstRequest) {
      stdout.write(`you > ${firstRequest}\n`)
      await runTurn(agent, firstRequest)
    }
    for (;;) {
      let line: string
      try {
        line = (await question('you > ')).trim()
      } catch {
        stdout.write('\n')
        break
      }
      if (!line) {
        continue
      }
      if (EXIT_WORDS.has(line.toLowerCase())) {
        break
      }
      await runTurn(agent, line)
    }
  } finally {
    rl.close()
  }
}

/**
 * Asks one question at a time, because readline drops a second one. Rejects when the input ends, which readline does
 * not report to a question that is open.
 */
function questionOf(rl: Pick<PlainPrompt, 'question'>): PlainPrompt['question'] {
  const end = rl instanceof Interface ? inputEnd(rl) : new Promise<never>(() => {})
  let last: Promise<unknown> = Promise.resolve()
  return (query, options = {}) => {
    const answer = last.then(() => Promise.race([end, rl.question(query, options)]))
    last = answer.catch(() => undefined)
    return answer
  }
}

function inputEnd(rl: Interface): Promise<never> {
  const end = new Promise<never>((_, reject) => {
    rl.once('close', () => reject(new Error('The input ended before an answer.')))
  })
  end.catch(() => undefined)
  return end
}

export async function runPythonConsole(
  path: string,
  config: CliConfigStore,
  options: PythonOptions,
  request: string | undefined,
  interactive: boolean
): Promise<void> {
  const { importAgentProject } = await import('../project/import.js')
  const { PythonBackend } = await import('../project/python.js')
  const backend = await PythonBackend.open(importAgentProject(path), config, options)
  const terminal = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined
  const ask = terminal && questionOf(terminal)
  let interrupt = new AbortController()
  const cancel = (): void => {
    backend.cancel()
    interrupt.abort()
    interrupt = new AbortController()
  }
  process.on('SIGINT', cancel)
  try {
    let prompt = request
    while (true) {
      if (prompt) {
        const renderer = new TurnRenderer()
        let streamed = false
        const stream = backend.stream(prompt)
        let next = await stream.next()
        while (!next.done) {
          const event = next.value
          if (event.type === 'textDelta') {
            streamed = true
          }
          if (event.type === 'permission') {
            if (!ask) {
              backend.respondPermission(event.request.id, 'deny')
              throw new Error(approvalNeeded(event.request.toolName))
            }
            const { toolName, input, reason } = event.request
            const answer = await ask(approvalQuestion(toolName, input, reason), { signal: interrupt.signal }).catch(
              () => ''
            )
            backend.respondPermission(event.request.id, isYes(answer) ? 'allow' : 'deny')
          } else if (event.type === 'notice') {
            process.stderr.write(`${event.text}\n`)
          } else {
            renderer.handleChat(event)
          }
          next = await stream.next()
        }
        if (!streamed && next.value.finalText) renderer.handleChat({ type: 'textDelta', text: next.value.finalText })
        const usage = next.value.usage
        renderer.finish(
          usage && usage.inputTokens !== undefined && usage.outputTokens !== undefined
            ? {
                metrics: {
                  accumulatedUsage: { ...usage, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
                },
              }
            : undefined
        )
      }
      if (!ask) break
      prompt = await ask('> ', { signal: interrupt.signal }).catch(() => 'exit')
      if (['/exit', '/quit', 'exit', 'quit'].includes(prompt.trim())) break
    }
  } finally {
    process.off('SIGINT', cancel)
    terminal?.close()
    await backend.dispose()
  }
}
