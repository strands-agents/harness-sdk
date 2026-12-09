/**
 * Base offload strategy: conditions, target routing, eager hooks, and the shared per-block and
 * message-level execution paths.
 *
 * Reading order: `apply` checks `reached`, then a block target runs `_transformBlocks`, which calls each strategy's
 * `_replaceBlock`, and target `'*'` runs `_applyPerMessage` on `_removableMessages`, which hands them to
 * `removeMessages` in message-trimming.ts before `repairAlternation` restores alternation.
 */

import { logger } from '../../../logging/logger.js'
import { warnOnce } from '../../../logging/warn-once.js'
import { MessageAddedEvent } from '../../../hooks/events.js'
import { ModelProxy } from '../../../models/model-proxy.js'
import {
  InjectedBlock,
  Message,
  ReasoningBlock,
  SummaryBlock,
  TextBlock,
  type OffloadMethod,
  ToolResultBlock,
} from '../../../types/messages.js'
import type { ContentBlock, OffloadedBlock } from '../../../types/messages.js'
import type { InvocationContext } from '../../../agent/invocation-context.js'
import type { LocalAgent } from '../../../types/agent.js'
import type { ContextStrategy, ContextState } from '../../types.js'
import type { Archive } from '../../archive.js'
import { RETRIEVAL_TOOL_NAME } from '../../retrieval-tool.js'
import {
  carriedTokens,
  formatElided,
  isOffloaded,
  offloadPlaceholder,
  REMOVED_MESSAGES,
  SUMMARY_FOLLOWS_NEXT_USER_MESSAGE,
} from '../../placeholder.js'
import {
  collectRemovableWithPair,
  placeholderFor,
  removeMessages,
  repairAlternation,
  withPairs,
} from '../../message-trimming.js'
import { holdsToolReference } from '../../../models/tool-references.js'
import { isPinned } from '../../../conversation-manager/compression/pin-message.js'
import { ResolvedConditions, type OffloadConditions } from './conditions.js'
import { buildToolNameMap, isMediaBlock, isProtocolBlock, OffloadTargetMatcher, type OffloadTarget } from './target.js'

/**
 * Strategy returned by `Offload.drop/truncate/summarize`. Without conditions it acts on each matching block as it
 * arrives, including the one the model answers next; targets `'*'` and `'media'` need conditions from `.when()`. A
 * strategy keeps per-agent state, so give each agent its own.
 */
export interface OffloadStrategy extends ContextStrategy {
  /** Returns a copy of this strategy with these conditions in place of its current ones. */
  when(conditions?: OffloadConditions): OffloadStrategy
}

/** Shared offload logic: conditions, firing, granularity, eager hooks, preserveRecent. */
export abstract class BaseOffloadStrategy implements OffloadStrategy {
  readonly name: string

  protected readonly _method: OffloadMethod
  protected readonly _target: OffloadTarget
  protected readonly _matcher: OffloadTargetMatcher
  protected readonly _conditions: ResolvedConditions
  /** Whether the eager hook processes each message as it arrives. */
  private readonly _runsEagerly: boolean
  protected _archive: Archive | undefined

  /**
   * @param method - Offload method; the strategy is named `offload:<method>`
   * @param target - Content the strategy acts on
   * @param conditions - When and how the strategy fires; omitted, it acts on each matching block as it arrives
   * @throws Error when the target is empty or excludes every tool it includes, a condition value is invalid, or
   *   conditions are given that leave the strategy unable to run (see {@link BaseOffloadStrategy.init})
   */
  constructor(method: OffloadMethod, target: OffloadTarget, conditions?: OffloadConditions) {
    this.name = `offload:${method}`
    this._method = method
    this._target = target
    this._matcher = new OffloadTargetMatcher(target)
    this._conditions = new ResolvedConditions(conditions)
    this._runsEagerly = target !== '*' && !this._conditions.defersArrival
    if (conditions) this._checkRunnable()
  }

  /**
   * Returns a copy of this strategy, with the same target and config, under these conditions.
   *
   * @param conditions - When and how the strategy fires
   * @returns The strategy with these conditions. A strategy keeps per-agent state, so give each agent its own.
   * @throws Error when a condition value is invalid, or the conditions leave the strategy unable to run
   */
  abstract when(conditions?: OffloadConditions): BaseOffloadStrategy

  /** Throws if the conditions leave the strategy acting on every message, or removing media unseen. */
  private _checkRunnable(): void {
    const method = this._method
    if (this._target === '*' && this._conditions.isEmpty) {
      throw new Error(
        `Offload.${method}("*") would act on every message; use .when() to set contextUtilization, blockThreshold, or a preserveRecent above 0`
      )
    }
    if (this._target === 'media' && this._runsEagerly) {
      throw new Error(
        `Offload.${method}("media") would remove media before the model sees it; use .when() to set contextUtilization or a preserveRecent above 0`
      )
    }
  }

  /**
   * Checks the conditions can run on this agent, then registers the eager hook if this runs eagerly.
   *
   * @param agent - The agent this strategy is attached to
   * @param archive - The archive offloaded content is stored in
   * @throws Error when a whole-message strategy has none of `contextUtilization`, `blockThreshold`, or
   *   `preserveRecent`, a `'media'` strategy has neither `contextUtilization` nor `preserveRecent`, or
   *   `contextUtilization` is a token count larger than the model's context window
   */
  init(agent: LocalAgent, archive?: Archive): void {
    this._archive = archive
    this._checkRunnable()
    this._conditions.checkFits(agent)
    if (!this._runsEagerly) return
    if (this._conditions.isEmpty) {
      warnOnce(
        logger,
        `strategy=<${this.name}>, target=<${JSON.stringify(this._target)}> | strategy has no conditions, so it acts on every matching block as it arrives, before the model reads it | use .when() to set blockThreshold, contextUtilization, or preserveRecent`
      )
    }
    agent.addHook(MessageAddedEvent, async (event) => {
      const messages = event.agent.messages
      const index = messages.indexOf(event.message)
      if (index >= 0 && isPinned(messages, index)) return
      const threshold = this._conditions.thresholdTokens(event.agent)
      await this._transformBlocks(event.message, messages, buildToolNameMap(messages), threshold, event.agent)
    })
  }

  async apply(context: ContextState): Promise<boolean> {
    if (context.archive) this._archive = context.archive
    if (!this._conditions.reached(context)) return false
    if (this._target !== '*') return this._applyPerBlock(context)
    const before = [...context.messages]
    try {
      return await this._applyPerMessage(context)
    } finally {
      // Repair alternation even if an error interrupts a multi-run pass after an earlier run was spliced out.
      const changed =
        context.messages.length !== before.length ||
        context.messages.some((message, index) => message !== before[index])
      if (changed) repairAlternation(context.messages)
    }
  }

  /**
   * Message-level execution for target `'*'`, on the messages {@link _removableMessages} returns. `apply` restores
   * alternation afterwards.
   */
  protected abstract _applyPerMessage(context: ContextState): Promise<boolean>

  /** Per-block execution: walk each message, transform individual blocks above threshold. */
  private async _applyPerBlock(context: ContextState): Promise<boolean> {
    const { messages, agent, invocationContext } = context
    const toolNameMap = buildToolNameMap(messages)
    const threshold = this._conditions.thresholdTokens(agent)
    let acted = false
    for (const message of this._unprotectedMatches(messages, toolNameMap)) {
      // Without the eager hook, message 0 is the task and the last message is one the model has not yet responded to.
      if (!this._runsEagerly && (message === messages[0] || message === messages.at(-1))) continue
      if (await this._transformBlocks(message, messages, toolNameMap, threshold, agent, invocationContext)) acted = true
    }
    return acted
  }

  /** Matching messages outside `preserveRecent`, without pinned ones, in history order. */
  private _unprotectedMatches(messages: Message[], toolNameMap: Map<string, string>): Message[] {
    const matching = messages.filter((message) => this._matcher.matchesMessage(message, toolNameMap))
    return this._conditions
      .withoutPreserved(matching)
      .filter((message) => !isPinned(messages, messages.indexOf(message)))
  }

  /**
   * Messages outside `preserveRecent` and larger than `blockThreshold`, excluding message 0, the user message that
   * opened the current turn, pinned messages, and messages whose tool partner is protected, since removing a message
   * removes its partner too. Removing the current turn's opener would leave the request the agent is working on only
   * in an assistant-voiced summary, and the agent can then answer an earlier request instead.
   */
  protected async _removableMessages(context: ContextState): Promise<Message[]> {
    const { messages, agent } = context
    const unprotected = this._unprotectedMatches(messages, buildToolNameMap(messages))
    const unprotectedSet = new Set(unprotected)
    const opener = currentTurnOpener(messages)
    const removable = unprotected.filter((message) => {
      const index = messages.indexOf(message)
      return (
        index > 0 &&
        // The last message is never removed, so it is left to the existing checks.
        (index !== opener || index === messages.length - 1) &&
        collectRemovableWithPair(messages, index).every((removed) => unprotectedSet.has(removed)) &&
        !pairsWithOpener(messages, index, opener)
      )
    })
    const threshold = this._conditions.thresholdTokens(agent)
    if (threshold === undefined) return removable

    const sizes = await Promise.all(removable.map((message) => agent.model.countTokens([message])))
    return removable.filter((_message, index) => sizes[index]! > threshold)
  }

  /** The placeholder this strategy leaves for a block it replaced, recording the tokens it stands for. */
  protected _placeholder(preview: string, archiveRef: string | undefined, tokens: number): OffloadedBlock {
    return offloadPlaceholder(this._method, preview, archiveRef, tokens)
  }

  /** Whether a block in `message` is content this strategy may replace. */
  private _isOffloadable(block: ContentBlock, message: Message, toolNameMap: Map<string, string>): boolean {
    if (isProtocolBlock(block) || isOffloaded(block) || (block instanceof TextBlock && block.text.trim() === ''))
      return false
    // Injected text is written after its message was archived, so a ref to it would point at nothing.
    if (block instanceof InjectedBlock) return false
    if (block instanceof ToolResultBlock && this._isProtectedResult(block, toolNameMap)) return false
    return this._matcher.matchesBlock(block, message, toolNameMap)
  }

  /**
   * Whether a tool result is the retrieval tool's output, holds a tool reference, or already holds a placeholder this
   * strategy shouldn't replace. Only drop goes further, since truncate and summarize would read the placeholder as the
   * content.
   */
  private _isProtectedResult(block: ToolResultBlock, toolNameMap: Map<string, string>): boolean {
    if (this._archive && toolNameMap.get(block.toolUseId) === RETRIEVAL_TOOL_NAME) return true
    // A tool reference is what keeps a loaded tool's schema in the model's context.
    if (holdsToolReference(block)) return true
    const placeholder = block.content.find(isOffloaded)
    return placeholder !== undefined && (this._method !== 'drop' || placeholder.method === 'drop')
  }

  /** Process eligible blocks in a message, replacing each one larger than `threshold` tokens, or every one if unset. */
  protected async _transformBlocks(
    message: Message,
    messages: Message[],
    toolNameMap: Map<string, string>,
    threshold: number | undefined,
    agent: LocalAgent,
    invocationContext?: InvocationContext
  ): Promise<boolean> {
    let acted = false
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
      const block = message.content[blockIndex]!
      if (!this._isOffloadable(block, message, toolNameMap)) continue

      const measured = await agent.model.countTokens([new Message({ role: message.role, content: [block] })])
      // Only deferred strategies exempt unmeasured media from the size threshold.
      const exemptFromThreshold = measured === 0 && !this._runsEagerly && holdsMedia(block)
      if (threshold !== undefined && measured <= threshold && !exemptFromThreshold) continue

      const archiveRef = this._archive ? await this._archive.ensureArchived(block, message, blockIndex) : undefined
      const toolName = block instanceof ToolResultBlock ? toolNameMap.get(block.toolUseId) : undefined
      // The threshold measures what the block occupies now; the replacement stands for what is behind it as well.
      const tokens = measured + carriedTokens([block])
      const replacement = await this._replaceBlock(
        block,
        tokens,
        message,
        agent,
        archiveRef,
        toolName,
        invocationContext
      )
      if (replacement && replacement !== block) {
        ;(message.content as unknown[])[blockIndex] = replacement
        acted = true
      }
    }
    return acted
  }

  /**
   * Transform a block. Return the replacement, or null to skip.
   * `tokens` is the size the replacement stands for: the block's own tokens plus what a placeholder it holds
   * already stood for, so a replacement records it rather than losing it.
   * `archiveRef` is the reference the original is retrievable under, or `undefined` when there is no archive.
   * `toolName` names the tool that produced a tool result, when its tool use is in the conversation.
   */
  protected abstract _replaceBlock(
    block: ContentBlock,
    tokens: number,
    message: Message,
    agent: LocalAgent,
    archiveRef: string | undefined,
    toolName: string | undefined,
    invocationContext?: InvocationContext
  ): Promise<ContentBlock | null>
}

// --- Emergency truncation strategy ---

const EMERGENCY_REMOVAL_RATIO = 0.2

/**
 * Last-resort strategy that recomputes utilization and drops the oldest 20% of messages
 * when the context window is still overflowing after all user-configured strategies have run.
 * Appended internally by ContextManager — not part of the public builder API.
 * Pins are ignored so an all-pinned overflow is still recoverable, but message 0 and the user
 * message that opened the current turn are kept. A summary of earlier messages among the removed ones is kept,
 * at the front of the history.
 *
 * TODO: add a ContextManagerConfig flag to disable this for users who want full control.
 *
 * @internal
 */
export class EmergencyTruncateStrategy implements ContextStrategy {
  readonly name = 'offload:emergency-truncate'

  async apply(context: ContextState): Promise<boolean> {
    const { messages, agent } = context
    if (messages.length <= 3) return false
    if (!context.overflow) {
      // Only what this strategy can remove, never the pipeline's whole-request utilization: that also carries the
      // system prompt and tool specs, which dropping messages cannot shrink, and it is anchored on the last call's
      // usage, which a strategy earlier in the pass has already invalidated.
      const tokens = await new ModelProxy(agent.model).countTokens(messages)
      if (agent.model.estimateUtilization(tokens) < 1.0) return false
    }

    const opener = currentTurnOpener(messages)
    if (await this._truncate(context, opener)) return true
    if (context.overflow && opener !== undefined) {
      logger.warn(`openerIndex=<${opener}> | cannot reduce context without removing the current request, keeping it`)
    }
    return false
  }

  /** Elides the oldest fifth of the messages, keeping message 0, the `opener` and the last message. */
  private async _truncate(context: ContextState, opener: number | undefined): Promise<boolean> {
    const { messages, agent } = context
    let removeCount = Math.max(1, Math.floor((messages.length - 1) * EMERGENCY_REMOVAL_RATIO))
    // With an opener kept, a message of only placeholders would come back as a fresh marker, so it is skipped.
    const removable = messages.filter(
      (message, index) =>
        index > 0 &&
        index !== opener &&
        !pairsWithOpener(messages, index, opener) &&
        (opener === undefined || !message.content.every(isOffloaded))
    )
    if (removable.length <= removeCount) return false
    // Cut just before an assistant message, which holds no tool result to orphan and never merges into message 0.
    if (removable[removeCount]!.role !== 'assistant') removeCount += 1
    const toRemove = removable.slice(0, removeCount)
    const removedBlocks = withPairs(messages, toRemove).flatMap((message) => message.content)
    // Only when other content goes too, so a pass over nothing but summaries and markers still shrinks the history.
    let summaries = removedBlocks.filter(isSummary)
    if (removedBlocks.every((block) => isSummary(block) || isOffloaded(block))) summaries = []
    const textFor = placeholderFor(agent.model, formatElided)
    if (!(await removeMessages(messages, toRemove, textFor, 'truncate', context.archive))) return false
    summaries = summaries.filter((block) => !messages.some((message) => message.content.includes(block)))
    if (summaries.length > 0) prependToHead(messages, summaries)
    repairAlternation(messages)
    return true
  }
}

const MESSAGES_SUMMARY_PREFIX = `[Summarized: ${REMOVED_MESSAGES}`

/** Whether `block` is a provider's summary or a message-level summary placeholder, not a summarized block. */
function isSummary(block: ContentBlock): boolean {
  if (block instanceof SummaryBlock) return true
  return (
    isOffloaded(block) &&
    block.text.startsWith(MESSAGES_SUMMARY_PREFIX) &&
    block.text !== SUMMARY_FOLLOWS_NEXT_USER_MESSAGE
  )
}

/**
 * Puts `blocks` at the start of message 1, or in a new assistant message there.
 *
 * A provider's summary goes first, as it must; a placeholder goes after any leading reasoning, which Anthropic
 * requires to open the last assistant message. A pointer to a summary after the next user message no longer holds.
 */
function prependToHead(messages: Message[], blocks: ContentBlock[]): void {
  const head = messages[1]!
  if (head.role !== 'assistant') {
    messages.splice(1, 0, new Message({ role: 'assistant', content: blocks }))
    return
  }
  const content = head.content.filter(
    (block) => !(block instanceof TextBlock && block.text === SUMMARY_FOLLOWS_NEXT_USER_MESSAGE)
  )
  const lead = content.findIndex((block) => !(block instanceof ReasoningBlock))
  const end = lead === -1 ? content.length : lead
  const provided = blocks.filter((block) => block instanceof SummaryBlock)
  const placeholders = blocks.filter((block) => !(block instanceof SummaryBlock))
  messages[1] = head.with({
    content: [...provided, ...content.slice(0, end), ...placeholders, ...content.slice(end)],
  })
}

/**
 * The `metadata.custom` key set on the user message a caller's prompt became.
 *
 * @internal
 */
export const TURN_OPENER_KEY = 'turn_opener'

/** Whether `message` is a user message holding no tool result, which is what a caller's prompt becomes. */
function isRequest(message: Message): boolean {
  return message.role === 'user' && !message.content.some((block) => block instanceof ToolResultBlock)
}

/**
 * Whether `message` is marked as the opener of a turn.
 *
 * @internal
 */
export function isTurnOpener(message: Message): boolean {
  return message.metadata?.custom?.[TURN_OPENER_KEY] === true
}

/**
 * `messages` with the last user message that holds no tool result marked as the turn's opener.
 *
 * The marked message is a copy, so a message the caller passed in is left unchanged. Messages the SDK adds later in
 * the turn, such as a structured output prompt, are not marked. A prompt an `AfterInvocationEvent.resume` adds goes
 * through `BeforeInvocationEvent` again, so it takes the mark.
 *
 * @internal
 */
export function markTurnOpener(messages: Message[]): Message[] {
  const index = lastIndexWhere(messages, isRequest)
  if (index === -1) return messages
  const message = messages[index]!
  const metadata = message.metadata ?? {}
  const marked = message.with({ metadata: { ...metadata, custom: { ...metadata.custom, [TURN_OPENER_KEY]: true } } })
  return [...messages.slice(0, index), marked, ...messages.slice(index + 1)]
}

/**
 * The index of the user message that opened the current turn.
 *
 * That is the last message the agent marked as a turn's opener. A history holding no mark, such as one restored from
 * a session saved before marks existed, falls back to the last user message holding no tool result. Undefined when
 * the opener is message 0, which is protected already, or when there is none.
 *
 * @internal
 */
export function currentTurnOpener(messages: Message[]): number | undefined {
  const marked = lastIndexWhere(messages, isTurnOpener)
  if (marked !== -1) return marked || undefined
  const request = lastIndexWhere(messages, isRequest)
  return request > 0 ? request : undefined
}

/**
 * How many of messages 1 through `end - 1` are the current turn's opener or its tool partner.
 *
 * They are never eligible, yet a server-side summary covers them, since it stands in for the conversation's start.
 *
 * @internal
 */
export function openerMessagesBefore(messages: Message[], end: number): number {
  const opener = currentTurnOpener(messages)
  if (opener === undefined) return 0
  let count = 0
  for (let index = 1; index < end; index++) {
    if (index === opener || pairsWithOpener(messages, index, opener)) count++
  }
  return count
}

function lastIndexWhere(messages: Message[], predicate: (message: Message) => boolean): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (predicate(messages[index]!)) return index
  }
  return -1
}

/**
 * Whether the message at `index` is the opener's tool partner.
 *
 * A prompt that follows a tool result can be merged into it, so the opener can hold a tool result whose tool use
 * precedes it, and removing that tool use would orphan the result.
 */
function pairsWithOpener(messages: Message[], index: number, opener: number | undefined): boolean {
  if (opener === undefined) return false
  const openerMessage = messages[opener]
  return collectRemovableWithPair(messages, index).some((partner) => partner === openerMessage)
}

/** Whether a block is media, or a tool result holding media. */
function holdsMedia(block: ContentBlock): boolean {
  return isMediaBlock(block) || (block instanceof ToolResultBlock && block.content.some(isMediaBlock))
}
