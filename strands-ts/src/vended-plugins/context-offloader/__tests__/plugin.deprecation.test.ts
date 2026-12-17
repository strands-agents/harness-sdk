import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ContextOffloader } from '../plugin.js'
import { InMemoryStorage } from '../../../storage/in-memory-storage.js'
import { warnOnce } from '../../../logging/warn-once.js'

vi.mock('../../../logging/warn-once.js', () => ({
  warnOnce: vi.fn(),
}))

/** ContextOffloader is deprecated in favor of the Agent's contextManager parameter (#4918). */
describe('ContextOffloader deprecation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('warns on construction', () => {
    new ContextOffloader({ storage: new InMemoryStorage() })
    expect(warnOnce).toHaveBeenCalledWith(
      expect.objectContaining({ warn: expect.any(Function) }),
      expect.stringContaining('ContextOffloader is deprecated')
    )
  })

  it('points at the strategy replacement', () => {
    new ContextOffloader({})
    expect(warnOnce).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("contextManager: { strategies: ['largeToolOffloading'] }")
    )
  })
})
