import type { ContentBlock, Message } from '@strands-agents/sdk'

import { readPeerMessageMetadata, type PeerMessage } from '../../agent/messaging.js'
import { modelErrorMessage } from '../../model/credential-failure.js'
import { storedTurnUsage } from '../../session/context.js'
import { activatedSkills, isAttachedText, visibleDesktopPrompt } from '../../session/desktop-profile.js'
import { limitShellOutputChunk, SHELL_OUTPUT_LIMIT_NOTICE } from '../../terminal/shell-output.js'
import { sanitizeTerminalText, sanitizeTerminalValue } from '../../terminal/text.js'
import { projectMediaContent, projectS3Location, projectToolResultContent } from '../../agent/events.js'
import type {
  ChatDocumentSource,
  ChatAttachmentSummary,
  ChatEntry,
  ChatEvent,
  ChatImageSource,
  ChatMediaContent,
  ChatRunResult,
  ChatToolResultContent,
  ChatTurn,
  ChatVideoSource,
  TokenUsage,
} from '../../agent/types.js'
import type { FailedTurn } from './types.js'

type TextEntry = Extract<ChatEntry, { type: 'reasoning' | 'assistant' }>
type ToolEntry = Extract<ChatEntry, { type: 'tool' }>

const RESTORED_FAILED_TURN_HINT = 'The conversation does not include this message. Send it again to retry.'

interface MutableChatTurn extends Omit<ChatTurn, 'entries'> {
  /** An entry is replaced when it changes, so snapshots share the others and the transcript can skip them. */
  entries: ChatEntry[]
  nextEntry: number
}

export class TurnProjector {
  private readonly _turn: MutableChatTurn
  private readonly _startedAt = Date.now()
  /** Shell output streamed so far, by the id of its entry. */
  private readonly _streamedOutput = new Map<string, { bytes: number; limited: boolean }>()

  constructor(
    id: string,
    prompt: string,
    agentName = 'Strands harness',
    source?: ChatTurn['source'],
    peer?: ChatTurn['peer'],
    skills?: ChatTurn['skills']
  ) {
    this._turn = {
      id,
      prompt: sanitizeTerminalText(prompt),
      ...(skills ? { skills } : {}),
      agentName: sanitizeTerminalText(agentName),
      ...(source ? { source } : {}),
      ...(peer ? { peer: { ...peer } } : {}),
      entries: [],
      status: 'running',
      nextEntry: 1,
    }
  }

  handle(event: ChatEvent): void {
    switch (event.type) {
      case 'reasoningDelta':
        appendText(this._turn, 'reasoning', event.text)
        break
      case 'textDelta':
        appendText(this._turn, 'assistant', event.text)
        break
      case 'media':
        this._turn.entries.push({
          id: this._entryId(),
          type: 'media',
          content: ownMediaContent(event.content),
        })
        break
      case 'toolStart':
        this._startTool(event)
        break
      case 'toolOutputDelta':
        this._appendToolOutput(event)
        break
      case 'toolResult':
        this._finishTool(event)
        break
      case 'tasks':
      case 'context':
      case 'permission':
      case 'notice':
        break
    }
  }

  appendUserMessage(text: string, peer?: PeerMessage['from']): void {
    appendUser(this._turn, this._entryId(), text, peer)
  }

  /** Shows the running tools as cancelled, not as failed, when a message of the user cuts them off. */
  cancelTools(): void {
    this._settleRunningTools('cancelled')
  }

  markCancelled(): void {
    this.setResponseDelayed(false)
    this._finishTiming()
    this._turn.status = 'cancelled'
    this.cancelTools()
  }

  setUsage(usage: TokenUsage): void {
    this._turn.usage = { ...usage }
  }

  setResponseDelayed(delayed: boolean): void {
    if (delayed && this._turn.status === 'running') {
      this._turn.responseDelayed = true
    } else {
      delete this._turn.responseDelayed
    }
  }

  finish(result: ChatRunResult): void {
    this.setResponseDelayed(false)
    this._finishTiming()
    if (this._turn.status === 'cancelled') {
      this._turn.stopReason = 'cancelled'
      if (result.usage) {
        this._turn.usage = { ...result.usage }
      }
      return
    }
    if (result.finalReasoning !== undefined) {
      this._reconcileFinalText('reasoning', result.finalReasoning)
    }
    if (result.finalText !== undefined) {
      this._reconcileFinalText('assistant', result.finalText)
    }
    this._turn.stopReason = sanitizeTerminalText(result.stopReason)
    this._turn.status = result.stopReason === 'cancelled' ? 'cancelled' : 'complete'
    this._settleRunningTools(
      result.stopReason === 'cancelled' ? 'cancelled' : 'error',
      result.stopReason === 'cancelled' ? undefined : 'Tool did not return a result before the turn ended.'
    )
    if (result.usage) {
      this._turn.usage = { ...result.usage }
    }
  }

  fail(error: unknown, recoveryHint?: string): void {
    this.setResponseDelayed(false)
    this._finishTiming()
    if (this._turn.status === 'cancelled') {
      this._settleRunningTools('cancelled')
      return
    }
    this._turn.status = 'error'
    this._turn.error = modelErrorMessage(error)
    if (recoveryHint) {
      this._turn.recoveryHint = sanitizeTerminalText(recoveryHint)
    } else {
      delete this._turn.recoveryHint
    }
    this._settleRunningTools('error', this._turn.error)
  }

  hasVisibleEntries(showReasoning: boolean): boolean {
    return this._turn.entries.some(
      (entry) => (showReasoning || entry.type !== 'reasoning') && !(entry.type === 'user' && entry.peer)
    )
  }

  hasTool(matches: (name: string) => boolean): boolean {
    return this._turn.entries.some((entry) => entry.type === 'tool' && matches(entry.name))
  }

  setAgentName(name: string): void {
    this._turn.agentName = name
  }

  get elapsedMs(): number {
    return Math.max(0, Date.now() - this._startedAt)
  }

  snapshot(): ChatTurn {
    return {
      id: this._turn.id,
      prompt: this._turn.prompt,
      ...(this._turn.skills ? { skills: this._turn.skills } : {}),
      agentName: this._turn.agentName,
      ...(this._turn.source ? { source: this._turn.source } : {}),
      ...(this._turn.peer ? { peer: { ...this._turn.peer } } : {}),
      entries: [...this._turn.entries],
      status: this._turn.status,
      ...(this._turn.responseDelayed ? { responseDelayed: true } : {}),
      ...(this._turn.durationMs !== undefined ? { durationMs: this._turn.durationMs } : {}),
      ...(this._turn.usage ? { usage: { ...this._turn.usage } } : {}),
      ...(this._turn.stopReason ? { stopReason: this._turn.stopReason } : {}),
      ...(this._turn.error ? { error: this._turn.error } : {}),
      ...(this._turn.recoveryHint ? { recoveryHint: this._turn.recoveryHint } : {}),
    }
  }

  private _finishTiming(): void {
    this._turn.durationMs ??= this.elapsedMs
  }

  private _reconcileFinalText(type: TextEntry['type'], text: string): void {
    const clean = sanitizeTerminalText(text)
    const lastTool = this._turn.entries.map((entry) => entry.type).lastIndexOf('tool')
    const candidates = this._turn.entries.slice(lastTool + 1).filter((entry): entry is TextEntry => entry.type === type)

    if (candidates.length === 1) {
      this._replace(candidates[0]!, { ...candidates[0]!, text: clean })
    } else if (candidates.length === 0 && clean) {
      this._turn.entries.push({ id: this._entryId(), type, text: clean })
    }
  }

  private _startTool(event: Extract<ChatEvent, { type: 'toolStart' }>): void {
    const toolUseId = sanitizeTerminalText(event.toolUseId)
    const existing = this._findTool(toolUseId)
    const tool: ToolEntry = {
      id: existing?.id ?? this._entryId(),
      type: 'tool',
      toolUseId,
      name: sanitizeTerminalText(event.name),
      input: sanitizeTerminalValue(event.input),
      status: 'running',
      ...(event.background === true || existing?.background ? { background: true } : {}),
    }
    if (existing) {
      this._streamedOutput.delete(existing.id)
      this._replace(existing, tool)
    } else {
      this._turn.entries.push(tool)
    }
  }

  private _appendToolOutput(event: Extract<ChatEvent, { type: 'toolOutputDelta' }>): void {
    const text = sanitizeTerminalText(event.text)
    if (!text) {
      return
    }
    const reportsOutputLimit = text.endsWith(SHELL_OUTPUT_LIMIT_NOTICE)
    const output = reportsOutputLimit ? text.slice(0, -SHELL_OUTPUT_LIMIT_NOTICE.length) : text
    const toolUseId = sanitizeTerminalText(event.toolUseId)
    const tool = this._findTool(toolUseId) ?? this._missingTool(toolUseId, 'shell')
    const streamed = this._streamedOutput.get(tool.id) ?? { bytes: 0, limited: false }
    if (streamed.limited) {
      return
    }
    const added = limitShellOutputChunk(output, streamed.bytes)
    const limited = added.truncated || reportsOutputLimit
    this._streamedOutput.set(tool.id, { bytes: streamed.bytes + added.bytes, limited })
    const visible = limited ? `${added.text}${SHELL_OUTPUT_LIMIT_NOTICE}` : added.text
    const result = tool.result ?? []
    const previous = result.at(-1)
    this._replace(tool, {
      ...tool,
      result:
        previous?.type === 'text'
          ? [...result.slice(0, -1), { type: 'text', text: previous.text + visible }]
          : [...result, { type: 'text', text: visible }],
    })
  }

  private _finishTool(event: Extract<ChatEvent, { type: 'toolResult' }>): void {
    const toolUseId = sanitizeTerminalText(event.toolUseId)
    const tool = this._findTool(toolUseId) ?? this._missingTool(toolUseId, 'tool')
    if (tool.status === 'cancelled' && event.status === 'error') return
    this._replace(tool, {
      ...tool,
      status: event.status,
      ...(event.content.length > 0 ? { result: event.content.map(ownToolResultContent) } : {}),
      ...(event.error ? { error: sanitizeTerminalText(event.error) } : {}),
    })
  }

  private _missingTool(toolUseId: string, name: string): ToolEntry {
    const tool: ToolEntry = {
      id: this._entryId(),
      type: 'tool',
      toolUseId,
      name,
      input: {},
      status: 'running',
    }
    this._turn.entries.push(tool)
    return tool
  }

  private _findTool(toolUseId: string): ToolEntry | undefined {
    return this._turn.entries.find(
      (entry): entry is ToolEntry => entry.type === 'tool' && entry.toolUseId === toolUseId
    )
  }

  private _settleRunningTools(status: 'error' | 'cancelled', error?: string): void {
    this._turn.entries = this._turn.entries.map((entry) =>
      entry.type === 'tool' && entry.status === 'running' ? { ...entry, status, ...(error ? { error } : {}) } : entry
    )
  }

  private _replace(entry: ChatEntry, next: ChatEntry): void {
    this._turn.entries[this._turn.entries.indexOf(entry)] = next
  }

  private _entryId(): string {
    return `${this._turn.id}:${this._turn.nextEntry++}`
  }
}

export const projectFailedTurns = (turns: readonly FailedTurn[], agentName: string): ChatTurn[] =>
  turns.map(({ prompt, error }, index) => ({
    id: `restored-failed-${index + 1}`,
    prompt,
    agentName: sanitizeTerminalText(agentName),
    entries: [],
    status: 'error',
    error,
    recoveryHint: RESTORED_FAILED_TURN_HINT,
  }))

export function projectMessages(messages: readonly Message[], agentName = 'Strands harness'): ChatTurn[] {
  const turns: ChatTurn[] = []
  let current:
    | (Pick<ChatTurn, 'id' | 'prompt' | 'skills' | 'source' | 'peer' | 'usage' | 'attachments'> & {
        entries: ChatEntry[]
        nextEntry: number
        tools: Map<string, Extract<ChatEntry, { type: 'tool' }>>
        /** The usage of the runs in the turn that have ended. */
        endedUsage?: TokenUsage
      })
    | undefined

  const ensureTurn = (prompt = 'Restored conversation'): NonNullable<typeof current> => {
    if (!current) {
      current = {
        id: `restored-${turns.length + 1}`,
        prompt,
        entries: [],
        nextEntry: 1,
        tools: new Map(),
      }
    }
    return current
  }
  const finish = (): void => {
    if (!current) {
      return
    }
    turns.push({
      id: current.id,
      prompt: current.prompt,
      ...(current.skills ? { skills: current.skills } : {}),
      ...(current.attachments ? { attachments: current.attachments } : {}),
      agentName: sanitizeTerminalText(agentName),
      ...(current.source ? { source: current.source } : {}),
      ...(current.peer ? { peer: { ...current.peer } } : {}),
      entries: current.entries,
      status: 'complete',
      ...(current.usage ? { usage: current.usage } : {}),
    })
    current = undefined
  }
  for (const message of messages) {
    if (message.role === 'user') {
      const [peerMessage, ...laterPeerMessages] = readPeerMessageMetadata(message.metadata?.custom)
      const restoredText = restoredPrompt(message.content)
      const prompt =
        (peerMessage ? sanitizeTerminalText(peerMessage.body).trim() : undefined) ?? visibleDesktopPrompt(restoredText)
      const attachments = message.content.flatMap((block, index) => {
        const attachment = endsWithMarker(message.content[index - 1]) ? undefined : projectUserAttachment(block)
        return attachment ? [attachment] : []
      })
      if (prompt || attachments.length > 0) {
        finish()
        const turn = ensureTurn(prompt)
        const skills = activatedSkills(restoredText)
        if (skills.length > 0) turn.skills = skills
        if (attachments.length > 0) {
          turn.attachments = attachments
        }
        if (peerMessage) {
          turn.source = 'peer'
          turn.peer = {
            id: sanitizeTerminalText(peerMessage.from.id),
            name: sanitizeTerminalText(peerMessage.from.name),
          }
          for (const { from, body } of laterPeerMessages) appendUser(turn, `${turn.id}:${turn.nextEntry++}`, body, from)
        }
      }
      const turn = current
      if (!turn) {
        continue
      }
      for (const block of message.content) {
        if (block.type !== 'toolResultBlock') {
          continue
        }
        const toolUseId = sanitizeTerminalText(block.toolUseId)
        let tool = turn.tools.get(toolUseId)
        if (!tool) {
          tool = {
            id: `${turn.id}:${turn.nextEntry++}`,
            type: 'tool',
            toolUseId,
            name: 'tool',
            input: {},
            status: block.status,
          }
          turn.entries.push(tool)
          turn.tools.set(toolUseId, tool)
        }
        tool.status = block.status
        tool.result = block.content.map(projectToolResultContent)
      }
      continue
    }

    const turn = ensureTurn()
    for (const block of message.content) {
      if (block.type === 'reasoningBlock' && block.text) {
        appendText(turn, 'reasoning', block.text)
      } else if (block.type === 'textBlock') {
        appendText(turn, 'assistant', block.text)
      } else if (block.type === 'toolUseBlock') {
        const toolUseId = sanitizeTerminalText(block.toolUseId)
        const tool: Extract<ChatEntry, { type: 'tool' }> = {
          id: `${turn.id}:${turn.nextEntry++}`,
          type: 'tool',
          toolUseId,
          name: sanitizeTerminalText(block.name),
          input: sanitizeTerminalValue(block.input),
          status: 'running',
        }
        turn.entries.push(tool)
        turn.tools.set(toolUseId, tool)
      } else {
        const media = projectMediaContent(block)
        if (media) {
          turn.entries.push({ id: `${turn.id}:${turn.nextEntry++}`, type: 'media', content: media })
        }
      }
    }
    const ended = storedTurnUsage(message)
    const usage = ended ?? message.metadata?.usage
    if (usage) turn.usage = addUsage(ended ? turn.endedUsage : turn.usage, usage)
    if (ended && turn.usage) turn.endedUsage = turn.usage
  }
  finish()
  return turns
}

function addUsage(sum: TokenUsage | undefined, usage: Partial<TokenUsage>): TokenUsage {
  const add = (field: keyof TokenUsage): number => (sum?.[field] ?? 0) + (usage[field] ?? 0)
  return {
    inputTokens: add('inputTokens'),
    outputTokens: add('outputTokens'),
    totalTokens: add('totalTokens'),
    cacheReadInputTokens: add('cacheReadInputTokens'),
    cacheWriteInputTokens: add('cacheWriteInputTokens'),
  }
}

/** Joins the parts of a message that its files split after their markers. */
function restoredPrompt(content: readonly ContentBlock[]): string {
  let prompt = ''
  let previous: ContentBlock | undefined
  for (const block of content) {
    if (block.type !== 'textBlock' || (endsWithMarker(previous) && isAttachedText(block.text))) continue
    prompt += `${previous && !endsWithMarker(previous) ? '\n' : ''}${sanitizeTerminalText(block.text)}`
    previous = block
  }
  return prompt.trim()
}

function endsWithMarker(block: ContentBlock | undefined): boolean {
  return block?.type === 'textBlock' && /\[[^\n]+\]$/u.test(block.text)
}

function projectUserAttachment(block: ContentBlock): ChatAttachmentSummary | undefined {
  if (block.type === 'imageBlock') {
    return {
      name: `image.${block.format}`,
      size: block.source.type === 'imageSourceBytes' ? block.source.bytes.byteLength : 0,
      kind: 'image',
    }
  }
  if (block.type === 'documentBlock') {
    const size =
      block.source.type === 'documentSourceBytes'
        ? block.source.bytes.byteLength
        : block.source.type === 'documentSourceText'
          ? Buffer.byteLength(block.source.text)
          : 0
    return {
      name: restoredDocumentName(block.name, block.format, block.context),
      size,
      kind: 'document',
    }
  }
  return undefined
}

function restoredDocumentName(name: string, format: string, context?: string): string {
  const originalName = context?.match(/^Original filename: (.+)$/)?.[1]
  if (originalName) {
    return sanitizeTerminalText(originalName)
  }
  const cleanName = sanitizeTerminalText(name)
  const extensionSuffix = ` ${format}`
  return cleanName.toLowerCase().endsWith(extensionSuffix)
    ? `${cleanName.slice(0, -extensionSuffix.length)}.${format}`
    : `${cleanName}.${format}`
}

function appendText(
  turn: { id: string; entries: ChatEntry[]; nextEntry: number },
  type: TextEntry['type'],
  text: string
): void {
  const clean = sanitizeTerminalText(text)
  if (!clean) {
    return
  }
  const previous = turn.entries.at(-1)
  if (previous?.type === type) {
    turn.entries[turn.entries.length - 1] = { ...previous, text: previous.text + clean }
  } else {
    turn.entries.push({ id: `${turn.id}:${turn.nextEntry++}`, type, text: clean })
  }
}

function appendUser(turn: { entries: ChatEntry[] }, id: string, text: string, peer?: PeerMessage['from']): void {
  const clean = sanitizeTerminalText(text)
  if (!clean) return
  turn.entries.push({
    id,
    type: 'user',
    text: clean,
    ...(peer ? { peer: { id: sanitizeTerminalText(peer.id), name: sanitizeTerminalText(peer.name) } } : {}),
  })
}

function ownToolResultContent(content: ChatToolResultContent): ChatToolResultContent {
  switch (content.type) {
    case 'text':
      return { type: 'text', text: sanitizeTerminalText(content.text) }
    case 'json':
      return { type: 'json', value: sanitizeTerminalValue(content.value) }
    case 'image':
    case 'video':
    case 'document':
      return ownMediaContent(content)
  }
}

function cloneMediaContent(content: ChatMediaContent): ChatMediaContent {
  switch (content.type) {
    case 'image':
      return { type: 'image', format: content.format, source: cloneImageSource(content.source) }
    case 'video':
      return { type: 'video', format: content.format, source: cloneBinarySource(content.source) }
    case 'document':
      return {
        type: 'document',
        name: sanitizeTerminalText(content.name),
        format: content.format,
        source: cloneDocumentSource(content.source),
        ...(content.citations ? { citations: { ...content.citations } } : {}),
        ...(content.context !== undefined ? { context: sanitizeTerminalText(content.context) } : {}),
      }
  }
}

function ownMediaContent(content: ChatMediaContent): ChatMediaContent {
  const cloned = cloneMediaContent(content)
  if (cloned.source.type === 'bytes') {
    return { ...cloned, source: { type: 'bytes', bytes: new Uint8Array(cloned.source.bytes) } }
  }
  return cloned
}

function cloneImageSource(source: ChatImageSource): ChatImageSource {
  if (source.type === 'url') {
    return { type: 'url', url: sanitizeTerminalText(source.url) }
  }
  return cloneBinarySource(source)
}

function cloneBinarySource(source: ChatVideoSource): ChatVideoSource {
  switch (source.type) {
    case 'bytes':
      return { type: 'bytes', bytes: source.bytes }
    case 's3':
      return { type: 's3', location: projectS3Location(source.location) }
  }
}

function cloneDocumentSource(source: ChatDocumentSource): ChatDocumentSource {
  switch (source.type) {
    case 'text':
      return { type: 'text', text: sanitizeTerminalText(source.text) }
    case 'content':
      return { type: 'content', content: source.content.map(sanitizeTerminalText) }
    default:
      return cloneBinarySource(source)
  }
}
