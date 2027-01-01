import type { MessageData, Snapshot } from '@strands-agents/sdk'
import { expect, it } from 'vitest'

import { withMedia, withoutMedia } from '../../src/project/conversation-copy.js'

const bytes = 'AAAA'
const document = (name: string, format = 'pdf') => ({ document: { name, format, source: { bytes } } })
const image = (format: string) => ({ image: { format, source: { bytes } } })
const video = (format: string) => ({ video: { format, source: { bytes } } })
const messagesOf = (...content: object[]) => [{ role: 'user', content }] as unknown as MessageData[]

const copyOf = (messages: MessageData[]) => {
  const media = new Map<string, object>()
  const copy = withoutMedia(messages, (id, block) => media.set(id, block))
  const restored = withMedia({ data: { messages: copy } } as unknown as Snapshot, (id) => media.get(id))
  return { copy, media, restored: restored.data.messages }
}

it('keeps the name and the format of each block when the bytes are the same', () => {
  const blocks = [document('first'), document('second'), document('first', 'txt'), image('png'), image('gif')]
  const messages = messagesOf(...blocks, { toolResult: { toolUseId: '1', content: [document('third'), video('mp4')] } })

  const { copy, media, restored } = copyOf(messages)

  expect(restored).toEqual(messages)
  expect(media.size).toBe(7)
  expect(JSON.stringify(copy)).not.toContain(bytes)
})

it('keeps one copy of a block that is there twice, and a note without it', () => {
  const messages = messagesOf(image('png'), { toolResult: { toolUseId: '1', content: [image('png')] } })

  const { copy, media } = copyOf(messages)

  expect([...media.values()]).toEqual([image('png')])
  const withoutBlocks = withMedia({ data: { messages: copy } } as unknown as Snapshot, () => undefined)
  expect(withoutBlocks.data.messages).toEqual(
    messagesOf({ text: '[image]' }, { toolResult: { toolUseId: '1', content: [{ text: '[image]' }] } })
  )
})
