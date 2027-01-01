import { describe, expect, it } from 'vitest'

import { parseArgs } from '../../../../src/cli/arguments.js'

describe('strands dev optimize arguments', () => {
  it('shouldParseTheExperimentWorkspaceAndEvalsFlagsWhenDevOptimizeIsCalled', () => {
    const parsed = parseArgs(['dev', 'optimize', 'support', '--workspace', 'desk', '--', '--tune', 'effort'])

    expect(parsed.dev).toMatchObject({
      init: false,
      workspace: 'desk',
      evalsCommand: { name: 'optimize', experiment: 'support', evalsArguments: ['--tune', 'effort'] },
    })
  })
})
