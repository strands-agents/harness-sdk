import type { MessageData, Snapshot } from '@strands-agents/sdk'
import { createHash } from 'node:crypto'

import { isRecord } from '../values.js'

/** An image or another file in the copy of a conversation: a note, and the id of the block that it stands for. */
interface MediaNote {
  text: string
  mediaId: string
}

/** The messages with a note in place of each block that holds the bytes of media. `found` gets the blocks. */
export function withoutMedia(
  messages: readonly MessageData[],
  found: (id: string, block: object) => void
): MessageData[] {
  return mapBlocks(messages, (block) => {
    const [kind, value] = Object.entries(block)[0] ?? []
    if (!isRecord(value) || !isRecord(value.source) || typeof value.source.bytes !== 'string') return block
    const { bytes, ...source } = value.source
    // The same bytes can have another name or format. JSON of the rest only, because the bytes can be megabytes.
    const rest = JSON.stringify({ ...block, [kind!]: { ...value, source } })
    const mediaId = createHash('sha256').update(rest).update(bytes).digest('hex')
    found(mediaId, block)
    return { text: `[${kind}]`, mediaId } satisfies MediaNote
  })
}

/** The conversation with its media again. */
export function withMedia(snapshot: Snapshot, read: (id: string) => object | undefined): Snapshot {
  if (!Array.isArray(snapshot.data.messages)) return snapshot
  const messages = mapBlocks(snapshot.data.messages as unknown as MessageData[], (block) => {
    if (!('mediaId' in block)) return block
    const { text, mediaId } = block as MediaNote
    return read(mediaId) ?? { text }
  })
  return { ...snapshot, data: { ...snapshot.data, messages: messages as unknown as typeof snapshot.data.messages } }
}

/** Changes the blocks of each message and of the tool results in it. */
function mapBlocks(messages: readonly MessageData[], change: (block: object) => object): MessageData[] {
  const inside = (block: object): object => {
    if (!('toolResult' in block)) return change(block)
    const result = block.toolResult as { content: object[] }
    return { ...block, toolResult: { ...result, content: result.content.map(change) } }
  }
  return messages.map((message) => ({ ...message, content: message.content.map(inside) as MessageData['content'] }))
}
