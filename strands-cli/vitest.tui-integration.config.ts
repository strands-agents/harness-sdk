import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/terminal.integration.test.ts', 'test/tmux.integration.test.ts'],
    // No test sends a usage event; see "Usage reporting" in test/README.md.
    env: { DO_NOT_TRACK: '1' },
    testTimeout: 30_000,
    fileParallelism: false,
    reporters: ['verbose'],
  },
})
