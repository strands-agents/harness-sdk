import { describe, expect, it } from 'vitest'

import {
  evalsOptimizeWarning,
  evalsRolloutEstimate,
  evalsSplitShares,
  evalsValidatedFinalists,
  type EvalsSplitShares,
} from '../../../../src/dev/evals/tuning/plan.js'

const DEFAULT_SPLIT: EvalsSplitShares = [0.5, 0.25, 0.25]

describe('optimize plan', () => {
  it.each([
    { finalists: 3, pareto: false, validated: 3 },
    { finalists: 1, pareto: false, validated: 1 },
    { finalists: 3, pareto: true, validated: 5 },
    { finalists: 8, pareto: true, validated: 8 },
  ])(
    'shouldValidate$validatedFinalistsWhen$finalistsAreAskedAndParetoIs$pareto',
    ({ finalists, pareto, validated }) => {
      expect(evalsValidatedFinalists(finalists, pareto)).toBe(validated)
    }
  )

  it('shouldScaleTheTokensAndTheTimeOfEachEarlierRunWhenAProfileIsGiven', () => {
    const split = { train: 4, validation: 2, test: 2 }
    const profile = {
      experiment: 'refunds',
      runs: [
        { rollouts: 40, tokens: 400_000, seconds: 200 },
        { rollouts: 20, tokens: 300_000, seconds: 80 },
      ],
    }

    const estimate = evalsRolloutEstimate({
      split,
      repetitions: 1,
      iterations: 4,
      width: 4,
      evaluators: 0,
      profile,
    })

    expect(estimate).toEqual({
      rollouts: 80,
      judgeCalls: 0,
      usage: {
        tokens: { low: 800_000, high: 1_200_000 },
        seconds: { low: 320, high: 400 },
        basedOn: { experiment: 'refunds', runs: 2 },
      },
    })
  })

  it.each([
    { cases: 0, split: DEFAULT_SPLIT, warning: 'The experiment has no cases, so the optimizer refuses to run. Add 7' },
    {
      cases: 4,
      split: [0.1, 0.45, 0.45],
      warning: 'leaves no train cases, so the optimizer refuses to run. Add 1 more case.',
    },
    {
      cases: 5,
      split: DEFAULT_SPLIT,
      warning: 'leaves 1 validation case and 1 test case, so the scores can be luck. Add 2',
    },
    { cases: 6, split: DEFAULT_SPLIT, warning: 'leaves 2 validation cases and 1 test case' },
    { cases: 10, split: [1, 0, 0], warning: 'the train and validation shares must be more than 0' },
    { cases: 10, split: [0.9998, 0.0001, 0.0001], warning: 'Give the validation and test shares more of the cases.' },
    { cases: 8, split: [0.5, 0.5, 0.5], warning: 'The three split shares must add up to 1.' },
    { cases: 8, split: [0, 0.5, 0.5], warning: 'the train and validation shares must be more than 0' },
  ] as const)('shouldWarnWhen$casesCasesUse$split', ({ cases, split, warning }) => {
    expect(evalsOptimizeWarning(cases, split)).toContain(warning)
  })

  it('shouldSayThatOneTrainCaseMakesTheEffectsLessCertain', () => {
    const warning = evalsOptimizeWarning(5, [0.2, 0.4, 0.4])

    expect(warning).toContain('The split leaves 1 train case, so the score model cannot tell the cases apart')
    expect(warning).toContain('The split leaves 2 test cases, so the interval of the test check will be wide.')
  })

  it('shouldNotAskForTestCasesWhenTheSplitChoosesNone', () => {
    expect(evalsOptimizeWarning(4, [0.5, 0.5, 0])).toBeUndefined()
    expect(evalsOptimizeWarning(3, [0.7, 0.3, 0])).toBe(
      'The split leaves 1 validation case, so the scores can be luck. Add 3 more cases.'
    )
  })

  it('shouldGiveTheDefaultSharesWhenTheSplitHasNoCases', () => {
    expect(evalsSplitShares({ train: 0, validation: 0, test: 0 })).toEqual(DEFAULT_SPLIT)
  })
})
