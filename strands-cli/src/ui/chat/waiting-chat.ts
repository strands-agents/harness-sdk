import { randomUUID } from 'node:crypto'

import type { ChatInput, ChatInputWithAttachments } from '../../agent/types.js'
import type { CliConfigStore } from '../../config/store.js'
import { resolveModelTarget } from '../../model/selection.js'
import { readCliVersion } from '../../package-version.js'
import { commandAssistance, type CommandAssistance } from './commands.js'
import { EXIT_WORDS, normalizeChatInput, type ChatControllerApi, type ChatSnapshot } from './controller.js'
import { makePanel } from './panel-state.js'
import { DEFAULT_CHAT_SETTINGS, type ChatPanel, type ChatSettings, type QueuedMessage } from './types.js'

const nothing = (): false => false

/**
 * The chat on screen before its first agent. `config` tells the model, where the agent does not choose its own, and
 * `preparation` names a step before it is known which agent opens.
 */
export function startingSnapshot(
  settings: ChatSettings = DEFAULT_CHAT_SETTINGS,
  config?: CliConfigStore,
  preparation?: string
): ChatSnapshot {
  return {
    completedTurns: [],
    pendingSteering: [],
    queuedPrompts: [],
    notices: [],
    tasks: [],
    context: {},
    status: 'idle',
    composerStatus: preparation ?? 'Starting agent…',
    runtime: {
      agent: 'Strands harness',
      version: readCliVersion(),
      backendId: 'strands',
      protocol: 'strands',
      model: preparation ? '' : (configuredModelName(config) ?? 'Loading…'),
      session: 'in-memory',
      cwd: process.cwd(),
      tools: [],
    },
    settings,
  }
}

function configuredModelName(config?: CliConfigStore): string | undefined {
  const snapshot = config?.snapshot()
  if (!snapshot || snapshot.agentProject || snapshot.profile.modelModule) return undefined
  try {
    return resolveModelTarget(snapshot.profile.model).modelId
  } catch {
    return undefined
  }
}

/** The chat of `previous` on screen while its agent or its workspace changes. */
export function changingSnapshot(previous: ChatControllerApi, status: string): ChatSnapshot {
  const { panel, ...chat } = previous.getSnapshot()
  const snapshot = { ...chat, composerStatus: status }
  // The next agent opens only these again. Another panel would cover the message box until then.
  if (panel?.kind === 'dev') return { ...snapshot, panel }
  return panel?.kind === 'models' && panel.focusModels ? { ...snapshot, panel: { ...panel, loading: true } } : snapshot
}

/**
 * Stands in for a chat whose agent is not ready, because it starts or reloads. What the user sends waits here: no
 * previous agent may get it.
 */
export class WaitingChat implements ChatControllerApi {
  readonly hardExitCode = undefined
  private readonly _listeners = new Set<() => void>()
  private _waiting: readonly QueuedMessage[] = []
  /** The error on screen, which the next chat shows again, because it can come just before that chat opens. */
  error: { title: string; message: string } | undefined
  private _snapshot: ChatSnapshot

  constructor(
    private _chat: ChatSnapshot,
    readonly close: (exitCode: number) => void,
    private readonly _previous?: ChatControllerApi
  ) {
    this._snapshot = _chat
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener)
    return () => {
      this._listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): ChatSnapshot => this._snapshot

  get busy(): boolean {
    return this._waiting.length > 0
  }

  /** Changes what is on screen beside the messages that wait. */
  show(chat: ChatSnapshot): void {
    this._chat = chat
    this._emit()
  }

  /** Ends the wait of the messages, and returns them. */
  takeUnsent(): readonly QueuedMessage[] {
    const waiting = this._waiting
    this._wait([])
    return waiting
  }

  actionableCommandToken(input: string): string | undefined {
    return this._previous?.actionableCommandToken(input)
  }

  commandAssistance(input: string): CommandAssistance | undefined {
    // Only the agent knows its skills, so before the first one no command is unknown.
    return this._previous ? this._previous.commandAssistance?.(input) : commandAssistance(input, input)
  }

  async submit(input: ChatInput): Promise<undefined> {
    const message = normalizeChatInput(input)
    if (message.attachments.length === 0) {
      if (!message.text) return
      if (EXIT_WORDS.has(message.text.toLowerCase())) {
        this.close(0)
        return
      }
    }
    this.queueMessages([{ id: `waiting-${randomUUID()}`, input: message }])
  }

  queueMessages(messages: readonly QueuedMessage[]): void {
    this._wait([...this._waiting, ...messages])
  }

  toggleVoiceMute(): boolean {
    if (!this._previous?.toggleVoiceMute?.()) return false
    const { voice } = this._previous.getSnapshot()
    this.show({ ...this._chat, ...(voice ? { voice } : {}) })
    return true
  }

  steer(input: string): Promise<undefined> {
    return this.submit(input)
  }

  steerQueued(id: string): boolean {
    const message = this._waiting.find((waiting) => waiting.id === id)
    if (!message) return false
    this._wait([message, ...this._waiting.filter((waiting) => waiting !== message)])
    return true
  }

  updateQueuedPrompt(id: string, prompt: string): boolean {
    const text = prompt.trim()
    const message = this._waiting.find((waiting) => waiting.id === id)
    if (!message) return false
    if (!text && message.input.attachments.length === 0) return this.removeQueuedPrompt(id)
    this._wait(
      this._waiting.map((waiting) => (waiting === message ? { id, input: { ...message.input, text } } : waiting))
    )
    return true
  }

  removeQueuedPrompt(id: string): boolean {
    const remaining = this._waiting.filter((waiting) => waiting.id !== id)
    if (remaining.length === this._waiting.length) return false
    this._wait(remaining)
    return true
  }

  moveQueuedPrompt(id: string, direction: -1 | 1): boolean {
    const from = this._waiting.findIndex((waiting) => waiting.id === id)
    const to = from + direction
    if (from < 0 || !this._waiting[to]) return false
    const moved = [...this._waiting]
    moved.splice(to, 0, ...moved.splice(from, 1))
    this._wait(moved)
    return true
  }

  cancelAndRecall(): ChatInputWithAttachments | undefined {
    const last = this._waiting.at(-1)
    if (last) this._wait(this._waiting.slice(0, -1))
    return last?.input
  }

  showError(title: string, message: string): void {
    this.error = { title, message }
    this._emit()
  }

  dismissPanel(): boolean {
    if (!this.error) return false
    this.error = undefined
    this._emit()
    return true
  }

  // The rest needs an agent.
  readonly cancel = nothing
  readonly openTask = nothing
  readonly openSkillDetail = nothing
  readonly openMcpDetail = nothing
  readonly openContextPanel = nothing
  readonly activatePanelRow = async (): Promise<boolean> => false
  readonly retryMcpServer = async (): Promise<boolean> => false
  readonly openModelPanel = async (): Promise<void> => {}
  readonly start = async (): Promise<void> => {}
  readonly dispose = async (): Promise<void> => {}

  private _wait(waiting: readonly QueuedMessage[]): void {
    this._waiting = waiting
    this._emit()
  }

  private _emit(): void {
    const queuedPrompts = this._waiting.map(({ id, input }) => ({
      id,
      prompt: input.text,
      ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
    }))
    this._snapshot = {
      ...this._chat,
      ...(this.error ? { panel: errorPanel(this.error) } : {}),
      queuedPrompts: [...queuedPrompts, ...this._chat.queuedPrompts],
    }
    for (const listener of this._listeners) listener()
  }
}

function errorPanel({ title, message }: { title: string; message: string }): ChatPanel {
  const rows = [{ label: '', description: message, tone: 'danger' }] as const
  return makePanel('waiting-error', { kind: 'error', title, rows })
}
