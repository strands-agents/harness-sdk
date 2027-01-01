import { vi } from 'vitest'
import type { ChatBackend } from '../../src/agent/types.js'

export function idleBackend(overrides: Partial<ChatBackend> = {}): ChatBackend {
  return {
    id: 'test',
    name: 'Strands harness',
    protocol: 'strands',
    async *stream() {
      yield* []
      return { stopReason: 'endTurn' }
    },
    cancel: vi.fn(),
    dispose: vi.fn(async () => {}),
    ...overrides,
  }
}

/** What `Agent.shutdown()` does for a fake agent, which has no tool providers to leave: it saves the memory. */
export async function fakeShutdown(this: { memoryManager?: { flush(): Promise<void> } }): Promise<void> {
  await this.memoryManager?.flush()
}
