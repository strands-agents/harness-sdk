/**
 * The deterministic scan: messages in, Card skeletons and structural links out. Structure only — turns, tool call and
 * result pairs, refs, sizes, paths — with no model call, so the same messages always give the same Cards.
 */

import { CitationsBlock } from '../../types/citations.js'
import { JsonBlock, Message, TextBlock, ToolResultBlock, ToolUseBlock } from '../../types/messages.js'
import type { ContentBlock, ToolResultContent } from '../../types/messages.js'
import { isOffloaded } from '../placeholder.js'
import { pathsOf } from './describe.js'
import type { CardKind, Link } from './types.js'

export const CHARS_PER_TOKEN = 4
const INLINE_REF = /\[ref: ([^\]\s]+)\]/g

/** A Card as the scan sees it, before ids, titles and descriptions are assigned. */
export interface ScannedCard {
  /** Stable identity: the first message's `trackingId` for a subject, the tool use id for an artifact. */
  key: string
  kind: Exclude<CardKind, 'span'>
  /** Key of the subject Card of the turn this Card belongs to. */
  turnKey: string
  messageIds: string[]
  toolUseId?: string
  toolNames: string[]
  paths: string[]
  tokens: number
  /** The user's text that opened the turn. */
  prompt?: string
  /** The call behind an artifact. */
  call?: { name: string; input: unknown }
  /** Text of the Card's content, for describing and scoring. */
  texts: string[]
  /** Refs the content cites, as `[ref: <id>]` or a `retrieve_context` reference. */
  cites: string[]
}

/** Scan output: Cards in message order, and links between Card keys. */
export interface Scan {
  cards: ScannedCard[]
  links: Link[]
}

/**
 * Whether `message` opens a turn: a user message with text and no tool result.
 *
 * @param message - A message
 * @returns True for a turn boundary
 */
export function isTurnBoundary(message: Message): boolean {
  return (
    message.role === 'user' &&
    !message.content.some((block) => block instanceof ToolResultBlock) &&
    message.content.some((block) => block instanceof TextBlock)
  )
}

/**
 * Scans `messages` into Cards: one subject Card per turn (its dialogue and tool calls) and one artifact Card per tool
 * result. Links use Card keys: `follows` from a turn to the one before, `tool` from a turn to each result its calls
 * produced, `artifact` from a Card to the earlier Card whose ref its content cites.
 *
 * @param messages - The conversation, not mutated
 * @returns The Cards and links
 */
export function scan(messages: readonly Message[]): Scan {
  const cards: ScannedCard[] = []
  const links: Link[] = []
  const calls = new Map<string, ToolUseBlock>()
  let subject: ScannedCard | undefined

  for (const message of messages) {
    if (!subject || isTurnBoundary(message)) {
      const previous = subject
      subject = {
        key: message.trackingId,
        kind: 'subject',
        turnKey: message.trackingId,
        messageIds: [],
        toolNames: [],
        paths: [],
        tokens: 0,
        texts: [],
        cites: [],
      }
      const prompt = isTurnBoundary(message) ? textOf(message.content) : undefined
      if (prompt) subject.prompt = prompt
      cards.push(subject)
      if (previous) links.push({ kind: 'follows', from: subject.key, to: previous.key, weight: 1 })
    }
    subject.messageIds.push(message.trackingId)

    for (const block of message.content) {
      if (block instanceof ToolResultBlock) {
        const call = calls.get(block.toolUseId)
        const text = textOf(block.content)
        const artifact: ScannedCard = {
          key: block.toolUseId,
          kind: 'artifact',
          turnKey: subject.key,
          messageIds: [message.trackingId],
          toolUseId: block.toolUseId,
          toolNames: call ? [call.name] : [],
          paths: call ? pathsOf(call.input) : [],
          tokens: sizeOf(block.content),
          texts: text ? [text] : [],
          cites: citesOf(text),
          ...(call && { call: { name: call.name, input: call.input } }),
        }
        addResult(cards, links, subject, artifact)
        continue
      }
      if (block instanceof ToolUseBlock) {
        calls.set(block.toolUseId, block)
        subject.toolNames.push(block.name)
        for (const path of pathsOf(block.input)) if (!subject.paths.includes(path)) subject.paths.push(path)
        const reference = (block.input as { reference?: unknown } | null)?.reference
        if (typeof reference === 'string') subject.cites.push(reference)
      }
      subject.tokens += sizeOf([block])
      const text = textOf([block])
      if (text) {
        subject.texts.push(text)
        subject.cites.push(...citesOf(text))
      }
    }
  }

  const byToolUse = new Map(cards.filter((card) => card.toolUseId).map((card) => [card.toolUseId!, card]))
  for (const card of cards) {
    for (const cited of new Set(card.cites)) {
      const target = byToolUse.get(cited) ?? byToolUse.get(cited.replace(/_\d+$/, ''))
      if (target && target.key !== card.key) links.push({ kind: 'artifact', from: card.key, to: target.key, weight: 1 })
    }
  }
  return { cards, links }
}

/** Adds a tool result's Card and the `tool` link to it, unless a result with the same tool use id is already there. */
function addResult(cards: ScannedCard[], links: Link[], subject: ScannedCard, artifact: ScannedCard): void {
  if (cards.some((card) => card.key === artifact.key)) return
  cards.push(artifact)
  const label = artifact.toolNames[0]
  links.push({ kind: 'tool', from: subject.key, to: artifact.key, weight: 1, ...(label && { label }) })
}

/**
 * Tokens of `blocks` as sent: text by a chars/4 estimate, and a placeholder by the size it stands for.
 *
 * @param blocks - Content blocks or tool result content
 * @returns The estimate
 */
export function sizeOf(blocks: ReadonlyArray<ContentBlock | ToolResultContent>): number {
  let tokens = 0
  for (const block of blocks) {
    if (isOffloaded(block)) tokens += block.tokens ?? Math.ceil(block.text.length / CHARS_PER_TOKEN)
    else if (block instanceof ToolResultBlock) tokens += sizeOf(block.content)
    else if (block instanceof ToolUseBlock)
      tokens += Math.ceil(JSON.stringify(block.input ?? {}).length / CHARS_PER_TOKEN)
    else {
      const text = textOf([block])
      if (text) tokens += Math.ceil(text.length / CHARS_PER_TOKEN)
    }
  }
  return tokens
}

/**
 * The text of `blocks`: text, JSON and citations, joined by newlines.
 *
 * @param blocks - Content blocks or tool result content
 * @returns The text, or undefined when there is none
 */
export function textOf(blocks: ReadonlyArray<ContentBlock | ToolResultContent>): string | undefined {
  const parts: string[] = []
  for (const block of blocks) {
    if (block instanceof TextBlock) parts.push(block.text)
    else if (block instanceof JsonBlock) parts.push(JSON.stringify(block.json, null, 2))
    else if (block instanceof CitationsBlock) parts.push(block.content.map((cited) => cited.text ?? '').join('\n'))
    else if (block instanceof ToolResultBlock) {
      const text = textOf(block.content)
      if (text) parts.push(text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function citesOf(text: string | undefined): string[] {
  return text ? [...text.matchAll(INLINE_REF)].map((match) => match[1]!) : []
}
