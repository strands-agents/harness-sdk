import type { MessageData, Snapshot } from '@strands-agents/sdk'
import { expect, it } from 'vitest'

import { withMedia, withoutMedia } from '../../src/project/conversation-copy.js'

const bytes = 'AAAA'
const image = (format: string) => ({ image: { format, source: { bytes } } })
const messagesOf = (...content: object[]) => [{ role: 'user', content }] as unknown as MessageData[]

const copyOf = (messages: MessageData[]) => {
  const media = new Map<string, object>()
  const copy = withoutMedia(messages, (id, block) => media.set(id, block))
  const restored = withMedia({ data: { messages: copy } } as unknown as Snapshot, (id) => media.get(id))
  return { copy, media, restored: restored.data.messages }
}

it('keeps one copy of a block that is there twice, and a note without it', () => {
  const messages = messagesOf(image('png'), { toolResult: { toolUseId: '1', content: [image('png')] } })

  const { copy, media } = copyOf(messages)

  expect([...media.values()]).toEqual([image('png')])
  const withoutBlocks = withMedia({ data: { messages: copy } } as unknown as Snapshot, () => undefined)
  expect(withoutBlocks.data.messages).toEqual(
    messagesOf({ text: '[image]' }, { toolResult: { toolUseId: '1', content: [{ text: '[image]' }] } })
  )
})
