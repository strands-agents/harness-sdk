import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/platform.integration.test.ts'],
    // No test sends a usage event; see "Usage reporting" in test/README.md.
    env: { DO_NOT_TRACK: '1' },
    testTimeout: 120_000,
    hookTimeout: 45_000,
    fileParallelism: false,
    reporters: ['verbose'],
  },
})
