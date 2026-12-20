import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Agent } from '../agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { SlidingWindowConversationManager } from '../../conversation-manager/sliding-window-conversation-manager.js'
import { warnOnce } from '../../logging/warn-once.js'

vi.mock('../../logging/warn-once.js', () => ({
  warnOnce: vi.fn(),
}))

function makeModel(): MockMessageModel {
  return new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
}

const deprecationNotice = expect.stringContaining('conversationManager parameter is deprecated')

/** The conversationManager parameter is deprecated in favor of contextManager (#4918). */
describe('conversationManager deprecation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('warns when a conversation manager is provided', () => {
    new Agent({ model: makeModel(), conversationManager: new SlidingWindowConversationManager({ windowSize: 20 }) })
    expect(warnOnce).toHaveBeenCalledWith(expect.objectContaining({ warn: expect.any(Function) }), deprecationNotice)
  })

  it('stays silent for the internally constructed default', () => {
    // The default manager is built for every agent, so warning here would hit users who configured nothing.
    new Agent({ model: makeModel() })
    expect(warnOnce).not.toHaveBeenCalledWith(expect.anything(), deprecationNotice)
  })

  it('stays silent when contextManager is used instead', () => {
    new Agent({ model: makeModel(), contextManager: 'auto' })
    expect(warnOnce).not.toHaveBeenCalledWith(expect.anything(), deprecationNotice)
  })

  it('stays silent when context management is disabled', () => {
    new Agent({ model: makeModel(), contextManager: false })
    expect(warnOnce).not.toHaveBeenCalledWith(expect.anything(), deprecationNotice)
  })
})
