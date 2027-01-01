import { describe, expect, it } from 'vitest'
import { devFailure } from '../../src/dev/errors.js'

describe('dev failure messages', () => {
  it('shouldExplainMissingAgentPathsWhenOpeningFails', () => {
    const error = Object.assign(new Error("ENOENT: no such file or directory, stat '/work/agent.ts'"), {
      code: 'ENOENT',
      path: '/work/agent.ts',
    })

    const message = devFailure(error, { operation: 'open' }).message

    expect(message).toContain('Agent file not found.')
    expect(message).toContain('Path: /work/agent.ts')
    expect(message).toContain('Next: Restore the missing path')
    expect(message).not.toContain('still active')
  })

  it('shouldIdentifyTheSourceErrorWhenAgentLoadingFails', () => {
    const error = new SyntaxError('Unexpected token in agent.ts\n    at moduleLoad\n    at async bootstrap')

    const message = devFailure(error, { operation: 'load', path: '/work/agent.ts' }).message

    expect(message).toContain('Agent could not start.')
    expect(message).toContain('Unexpected token in agent.ts')
    expect(message).toContain('Next: Fix the reported source')
    expect(message).not.toContain('at moduleLoad')
  })

  it('shouldExplainBuildFailuresWithoutStackOutputWhenCompilationFails', () => {
    const source = new Error('Build failed\nerror TS2307: Cannot find module local-tool\n    at compiler')

    const message = devFailure(source, { operation: 'build', path: '/work/agent.ts' }).message

    expect(message).toContain('Agent build failed.')
    expect(message).toContain('error TS2307: Cannot find module local-tool')
    expect(message).toContain('Next: Fix the build error and rebuild the agent')
    expect(message).not.toContain('at compiler')
  })

  it('shouldSuggestInstallingDependenciesWhenAModuleCannotBeLoaded', () => {
    const error = Object.assign(new Error("Cannot find package 'my-model'"), { code: 'ERR_MODULE_NOT_FOUND' })

    const message = devFailure(error, { operation: 'load', path: '/work/agent.ts' }).message

    expect(message).toContain('Agent dependency missing.')
    expect(message).toContain('Path: /work/agent.ts')
    expect(message).toContain('Next: Install the project dependencies')
  })
})
