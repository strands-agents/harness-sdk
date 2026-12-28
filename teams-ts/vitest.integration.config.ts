import { defineConfig } from 'vitest/config'

// End-to-end tests that hit a live model (Bedrock by default): slow, need AWS credentials, and
// non-deterministic — hence the long timeout, serial execution, and a couple of retries so an
// occasional model miss doesn't flake CI. A team test drives several full agent loops in parallel
// and waits for them to report, so the per-test budget has to cover far more than one round-trip.
export default defineConfig({
  test: {
    include: ['test/integration/**/*.test.ts'],
    setupFiles: ['./test/setup.ts'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
    retry: 2,
  },
})
