import { configDefaults, defineConfig } from 'vitest/config'
import { playwright } from '@vitest/browser-playwright'
import * as path from 'node:path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Conditionally exclude bash tool from coverage on Windows
// since tests are skipped on Windows (bash not available)
const coverageExclude = ['src/**/__tests__/**', 'src/**/__fixtures__/**', 'src/vended-tools/**/__tests__/**', 'src/vended-plugins/**/__tests__/**']
if (process.platform === 'win32') {
  coverageExclude.push('src/vended-tools/bash/**')
}

// With `STRANDS_TEST_A2A_V0=1` the A2A tests run against `@a2a-js/sdk` 0.3: the files of the other major do not load.
const a2aOtherMajor = process.env.STRANDS_TEST_A2A_V0 === '1' ? '*.v1.test.*' : '*.v0_3.test.*'
const a2aExclude = [...configDefaults.exclude, `src/**/__tests__/**/${a2aOtherMajor}`]

export default defineConfig({
  // The browser projects prebundle dependencies, so each major keeps its own prebundle cache.
  ...(process.env.STRANDS_TEST_A2A_V0 === '1' && { cacheDir: 'node_modules/.vite-a2a-v0' }),
  test: {
    // A separate transform cache, so modules resolved against one major are not reused for the other.
    ...(process.env.STRANDS_TEST_A2A_V0 === '1' && { fsModuleCachePath: '../node_modules/.vitest-cache-a2a-v0' }),
    unstubEnvs: true,
    // vitest 5 defaults this to true, which would wipe spies set up in beforeAll between tests.
    clearMocks: false,
    reporters: [
      'default',
      // integ-node and integ-browser run the same files; the project prefix keeps their metrics series apart.
      [
        'junit',
        {
          outputFile: 'test/.artifacts/test-report/junit/report.xml',
          includeConsoleOutput: true,
          classnameTemplate: '{displayName}/{filename}',
          suiteNameTemplate: '{displayName}/{filename}',
        },
      ],
      ['json', { outputFile: 'test/.artifacts/test-report/json/report.json' }],
    ],
    projects: [
      {
        test: {
          setupFiles: ['./src/__fixtures__/register-node-defaults.ts'],
          exclude: a2aExclude,
          include: [
            'src/**/__tests__/**/*.test.ts',
            'src/**/__tests__/**/*.test.node.ts',
            'src/vended-tools/**/__tests__/**/*.test.ts',
            'src/vended-tools/**/__tests__/**/*.test.node.ts',
            'src/vended-plugins/**/__tests__/**/*.test.ts',
            'src/vended-plugins/**/__tests__/**/*.test.node.ts',
          ],
          name: { label: 'unit-node', color: 'green' },
          // Retry so a flaky test doesn't block a release; a genuinely broken
          // test still fails after the retries and holds the gate.
          retry: 2,
          typecheck: {
            // The type tests are written against the 1.x types of `@a2a-js/sdk`.
            enabled: process.env.STRANDS_TEST_A2A_V0 !== '1',
            tsconfig: 'src/tsconfig.json',
            include: ['src/**/__tests__**/*.test-d.ts'],
          },
        },
      },
      {
        test: {
          exclude: a2aExclude,
          include: [
            'src/**/__tests__/**/*.test.ts',
            'src/**/__tests__/**/*.test.browser.ts',
            'src/vended-tools/**/__tests__/**/*.test.ts',
            'src/vended-tools/**/__tests__/**/*.test.browser.ts',
            'src/vended-plugins/**/__tests__/**/*.test.ts',
            'src/vended-plugins/**/__tests__/**/*.test.browser.ts',
          ],
          name: { label: 'unit-browser', color: 'cyan' },
          // Retry so a flaky test doesn't block a release; a genuinely broken
          // test still fails after the retries and holds the gate.
          retry: 2,
          browser: {
            enabled: true,
            provider: playwright(),
            headless: true,
            screenshotDirectory: 'test/.artifacts/browser-screenshots/',
            instances: [
              {
                browser: 'chromium',
              },
            ],
          },
        },
      },
      {
        test: {
          alias: {
            '$/sdk': path.resolve(__dirname, './src'),
            '$/vended': path.resolve(__dirname, './src/vended-tools'),
            // Resolve the package specifier to source so `vitest related` can
            // trace src changes to integ tests that import via '@strands-agents/sdk'
            // (which otherwise resolves through package exports to dist/).
            '@strands-agents/sdk': path.resolve(__dirname, './src'),
          },
          include: ['test/integ/**/*.test.ts', 'test/integ/**/*.test.node.ts'],
          name: { label: 'integ-node', color: 'magenta' },
          testTimeout: 60 * 1000,
          retry: 1,
          globalSetup: './test/integ/__fixtures__/_setup-global.ts',
          setupFiles: [
            './test/integ/__fixtures__/_setup-test.ts',
            './test/integ/__fixtures__/register-node-defaults.ts',
          ],
          // vitest 4 never applied concurrent: true here; the integ tests are not yet safe to overlap.
          sequence: {
            concurrent: false,
          },
        },
      },
      {
        test: {
          alias: {
            '$/sdk': path.resolve(__dirname, './src'),
            '$/vended': path.resolve(__dirname, './src/vended-tools'),
            // Same package-specifier alias as integ-node above (see comment there).
            '@strands-agents/sdk': path.resolve(__dirname, './src'),
          },
          include: ['test/integ/**/*.test.ts', 'test/integ/**/*.test.browser.ts'],
          name: { label: 'integ-browser', color: 'yellow' },
          testTimeout: 60 * 1000,
          retry: 1,
          browser: {
            enabled: true,
            provider: playwright(),
            headless: true,
            screenshotDirectory: 'test/.artifacts/browser-screenshots/',
            instances: [
              {
                browser: 'chromium',
              },
            ],
          },
          globalSetup: './test/integ/__fixtures__/_setup-global.ts',
          setupFiles: './test/integ/__fixtures__/_setup-test.ts',
          // vitest 4 never applied concurrent: true here; the integ tests are not yet safe to overlap.
          sequence: {
            concurrent: false,
          },
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      reportsDirectory: 'test/.artifacts/coverage',
      include: ['src/**/*.{ts,js}', 'src/vended-tools/**/*.{ts,js}', 'src/vended-plugins/**/*.{ts,js}'],
      exclude: coverageExclude,
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
    environment: 'node',
  },
})
