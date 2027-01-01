import type { BeforeToolCallEvent, JSONValue } from '@strands-agents/sdk'
import { describe, expect, it, vi } from 'vitest'

import { buildFileChangePreview } from '../../src/agent/file-changes.js'

describe('file change previews', () => {
  it('uses the active agent sandbox to preview write and edit calls', async () => {
    const readText = vi.fn(async () => 'alpha\nbeta\n')
    const writePreview = await buildFileChangePreview(
      toolEvent('write', { path: '/workspace/file.txt', content: 'alpha\nBETA\n' }, readText)
    )
    const editPreview = await buildFileChangePreview(
      toolEvent('edit', { path: '/workspace/file.txt', old_str: 'beta', new_str: 'BETA' }, readText)
    )

    expect(readText).toHaveBeenCalledWith('/workspace/file.txt')
    expect(writePreview?.lines).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'add', text: 'BETA' })])
    )
    expect(editPreview?.lines).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'remove', text: 'beta' })])
    )
  })
})

function toolEvent(name: string, input: JSONValue, readText: (path: string) => Promise<string>): BeforeToolCallEvent {
  return {
    toolUse: { name, input, toolUseId: `${name}-1` },
    agent: {
      sandbox: { readText },
    },
  } as unknown as BeforeToolCallEvent
}
