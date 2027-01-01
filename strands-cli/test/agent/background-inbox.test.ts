import { describe, expect, it } from 'vitest'

import { BackgroundAgentInbox } from '../../src/agent/messaging.js'

describe('BackgroundAgentInbox', () => {
  it('rejects messages after the observed child closes', async () => {
    const inbox = new BackgroundAgentInbox()
    const events: unknown[] = []
    inbox.subscribe((event) => events.push(event))

    inbox.start('tool-1', 'subagent', 'Inspect authentication.')
    inbox.linkTask('task-1', 'tool-1')
    const close = await inbox.run('tool-1', async () => inbox.observeAgent(() => true))
    close?.()

    expect(inbox.send('task-1', 'Too late.')).toBe(false)
    expect(events.at(-1)).toEqual({ type: 'unavailable', taskId: 'task-1' })
  })
})
