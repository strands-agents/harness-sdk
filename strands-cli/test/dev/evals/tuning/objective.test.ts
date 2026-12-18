import { describe, expect, it } from 'vitest'

import {
  checkEvalsObjective,
  isEvalsPareto,
  evalsObjectiveArguments,
  evalsObjectivePresets,
  evalsObjectiveFromRequest,
} from '../../../../src/dev/evals/tuning/objective.js'

const EVALUATORS = ['Contains', 'Equals']

describe('optimize objective', () => {
  it.each([
    ['TheMeanOfEveryEvaluator', '', ''],
    ['OneEvaluator', 'Maximize(Contains)', ''],
    ['FewerTokensWithAFloor', 'Minimize(tokens)', 'Contains >= 0.8'],
    ['AWeightedSum', 'WeightedSum(Maximize(Contains), Minimize(tokens, scale=1000))', ''],
    ['AParetoFront', 'Pareto(Maximize(Contains, weight=2), Minimize(seconds, scale=10))', 'tokens <= 4000'],
    ['AQuotedName', 'Maximize("Equals")', ''],
    ['TwoConstraintsOnOneMetric', 'Maximize(Contains)', 'Equals >= 0.5, Equals <= 1'],
  ])('shouldAccept%s', (_case, expression, constraints) => {
    expect(checkEvalsObjective({ expression, constraints }, EVALUATORS)).toEqual({})
  })

  it('shouldResolveTheShortNameOfAnEvaluatorTheWayTheApiDoes', () => {
    expect(
      checkEvalsObjective({ expression: 'Maximize(Helpfulness)', constraints: '' }, ['HelpfulnessEvaluator'])
    ).toEqual({})
  })

  it('shouldTakeAnotherPlainNameAsADerivedMetricOnlyWhenTheRunHasDerivedMetrics', () => {
    const objective = { expression: 'Minimize(cost)', constraints: 'Contains >= baseline - 0.05, cost <= 0.05' }

    expect(checkEvalsObjective(objective, EVALUATORS, true)).toEqual({})
    expect(checkEvalsObjective(objective, EVALUATORS).problem).toContain('cost is not an evaluator')
    expect(
      checkEvalsObjective({ expression: 'Minimize("unit-cost")', constraints: '' }, EVALUATORS, true).problem
    ).toContain('strands dev takes only a plain name for a derived metric')
  })

  it.each([
    ['NoObjective', '', ''],
    ['OnlyEvaluatorAndUsageGoals', 'Minimize(tokens)', 'Contains >= 0.8'],
  ])('shouldRefuseDerivedMetricsThatNoGoalNamesWhenThereIs%s', (_case, expression, constraints) => {
    expect(checkEvalsObjective({ expression, constraints }, EVALUATORS, true).problem).toBe(
      '--derived is passed, but no goal or constraint names a derived metric.'
    )
  })

  it.each([
    ['WeightedSum', 'WeightedSum(Maximize(Contains), Minimize(cost))'],
    ['Pareto', 'Pareto(Maximize(Contains), Minimize(cost))'],
  ])('shouldAskForTheScaleOfADerivedMetricInside%s', (combination, expression) => {
    expect(checkEvalsObjective({ expression, constraints: '' }, EVALUATORS, true).problem).toBe(
      'strands dev takes cost as derived, since no evaluator of this experiment has that name, so it needs a scale= ' +
        `inside ${combination}: the size of a change in cost that matters, such as Minimize(cost, scale=0.01).`
    )
    const scaled = expression.replace('Minimize(cost)', 'Minimize(cost, scale=0.01)')
    expect(checkEvalsObjective({ expression: scaled, constraints: '' }, EVALUATORS, true)).toEqual({})
  })

  it('shouldRefuseAMisspelledEvaluatorInsideAWeightedSumAsAnUnscaledDerivedMetric', () => {
    const expression = 'WeightedSum(Maximize(Contain), Minimize(cost, scale=0.01))'

    expect(checkEvalsObjective({ expression, constraints: '' }, EVALUATORS, true).problem).toBe(
      'strands dev takes Contain as derived, since no evaluator of this experiment has that name, so it needs a ' +
        'scale= inside WeightedSum: the size of a change in Contain that matters, such as Maximize(Contain, scale=0.01).'
    )
  })

  it.each([
    [
      'AUsageGoalAndADerivedConstraint',
      'Minimize(tokens)',
      'cost <= 0.05',
      'Every goal is a usage number, so a broken agent can look best. strands dev takes cost as derived',
    ],
    [
      'ADerivedGoal',
      'Maximize(quality_per_dollar)',
      '',
      'Every goal is a usage or derived number, so a broken agent can look best, unless a derived metric reads an evaluator score. strands dev takes quality_per_dollar as derived',
    ],
  ])('shouldSayWhatKindOfNumberEachGoalIsWhenThereIs%s', (_case, expression, constraints, warning) => {
    expect(checkEvalsObjective({ expression, constraints }, EVALUATORS, true).warning).toContain(warning)
  })

  it('shouldNameTheGoalTakenAsDerivedWhenAMisspelledEvaluatorIsTheOnlyGoal', () => {
    const { warning } = checkEvalsObjective(
      { expression: 'Maximize(Contain)', constraints: 'cost <= 0.05' },
      EVALUATORS,
      true
    )

    expect(warning).toContain(
      'strands dev takes Contain, cost as derived, since no evaluator of this experiment has that name.'
    )
  })

  it.each([
    ['NoEvaluatorFloor', 'Minimize(cost)', 'cost >= 0.01', true],
    ['AnEvaluatorFloor', 'Minimize(cost)', 'Contains >= 0.8', false],
  ])('shouldWarnAboutADerivedOnlyObjectiveWhenItHas%s', (_case, expression, constraints, warns) => {
    const { warning } = checkEvalsObjective({ expression, constraints }, EVALUATORS, true)

    expect(warning !== undefined).toBe(warns)
  })

  it('shouldAcceptAQuotedNameThatIsNotAPlainWord', () => {
    expect(
      checkEvalsObjective({ expression: 'Maximize("refund-policy")', constraints: '"refund-policy" >= 0.5' }, [
        'refund-policy',
      ])
    ).toEqual({})
  })

  it.each([
    ['AnUnfinishedCall', 'Maximize(Contains', '', "'Maximize(Contains' does not fit"],
    ['AnUnknownFunction', 'Foo(Contains)', '', "'Foo' does not fit"],
    ['AnUnknownMetric', 'Maximize(Nope)', '', 'Nope is not an evaluator of this experiment or a usage number'],
    ['AWeightOnALoneGoal', 'Maximize(Contains, weight=2)', '', 'weight= and scale= count only inside'],
    [
      'AUsageMetricWithoutAScaleInACombination',
      'WeightedSum(Maximize(Contains), Minimize(tokens))',
      '',
      'tokens needs a scale= inside WeightedSum',
    ],
    ['AMetricTwice', 'WeightedSum(Maximize(Contains), Maximize(Contains))', '', 'Contains is in the objective twice'],
    ['AZeroWeight', 'WeightedSum(Maximize(Contains, weight=0), Maximize(Equals))', '', "'0' does not fit"],
    ['AConstraintWithoutABound', '', 'tokens < 4000', "'tokens < 4000' does not fit"],
    ['ABaselineDivided', '', 'tokens <= baseline/2', "'tokens <= baseline/2' does not fit"],
    ['ABaselineMinusANegative', '', 'tokens <= baseline - -0.1', "'tokens <= baseline - -0.1' does not fit"],
    ['ABaselineRatioOfZero', '', 'tokens <= baseline*0', 'A baseline ratio must be more than 0'],
    ['AConstraintOnAnUnknownMetric', '', 'Nope >= 1', 'Nope is not an evaluator of this experiment or a usage number'],
  ])('shouldExplainWhatIsWrongWithAnObjectiveThatHas%s', (_case, expression, constraints, problem) => {
    expect(checkEvalsObjective({ expression, constraints }, EVALUATORS).problem).toContain(problem)
  })

  it('shouldAskForAGoalWhenTheExperimentHasNoEvaluatorAndTheObjectiveIsTheDefault', () => {
    expect(checkEvalsObjective({ expression: '', constraints: '' }, []).problem).toContain('no evaluator')
  })

  it.each([
    ['NoConstraint', 'Minimize(tokens)', '', true],
    ['OnlyAUsageConstraint', 'Minimize(seconds)', 'tokens <= 4000', true],
    ['AnEvaluatorFloor', 'Minimize(tokens)', 'Contains >= 0.8', false],
    ['AnEvaluatorGoal', 'WeightedSum(Maximize(Contains), Minimize(tokens, scale=1000))', '', false],
  ])('shouldWarnAboutAUsageOnlyObjectiveWhenItHas%s', (_case, expression, constraints, warns) => {
    const { warning } = checkEvalsObjective({ expression, constraints }, EVALUATORS)

    expect(warning !== undefined).toBe(warns)
  })

  it.each([
    ['NoFlagsForTheDefault', { expression: '', constraints: '' }, []],
    [
      'TheObjectiveAndEachConstraint',
      { expression: ' Minimize(tokens) ', constraints: 'Contains >= 0.8, tokens <= 4000' },
      ['--objective', 'minimize:tokens', '--constraint', 'Contains>=0.8', '--constraint', 'tokens<=4000'],
    ],
    [
      'EachConstraintRelativeToTheBaseline',
      {
        expression: 'Minimize(tokens)',
        constraints: 'Contains >= baseline - 0.1, Equals >= baseline, seconds <= baseline + 5, tokens <= baseline*1.2',
      },
      [
        '--objective',
        'minimize:tokens',
        '--constraint',
        'Contains>=baseline-0.1',
        '--constraint',
        'Equals>=baseline',
        '--constraint',
        'seconds<=baseline+5',
        '--constraint',
        'tokens<=baseline*1.2',
      ],
    ],
    [
      'OneSpecForEachTermOfAWeightedSum',
      { expression: 'WeightedSum(Maximize(Contains, weight=2), Minimize(tokens, scale=1000))', constraints: '' },
      ['--objective', 'maximize:Contains:weight=2', '--objective', 'minimize:tokens:scale=1000'],
    ],
    [
      'TheTermsAndParetoForAParetoFront',
      { expression: 'Pareto(Maximize(Contains), Minimize(seconds, scale=10))', constraints: '' },
      ['--objective', 'maximize:Contains', '--objective', 'minimize:seconds:scale=10', '--pareto'],
    ],
    [
      'TheLoneGoalForACombinationOfOneGoal',
      { expression: 'Pareto(Maximize(Contains, weight=2))', constraints: '' },
      ['--objective', 'maximize:Contains'],
    ],
    [
      'TheBareNameOfAQuotedMetric',
      { expression: 'Maximize("refund-policy")', constraints: '"refund-policy" >= 0.5' },
      ['--objective', 'maximize:refund-policy', '--constraint', 'refund-policy>=0.5'],
    ],
  ])('shouldPass%s', (_case, objective, flags) => {
    expect(evalsObjectiveArguments(objective)).toEqual(flags)
  })

  it.each([
    ['AnObjectiveMetricWithAColon', 'Maximize("team:score")', '', 'because the name has a colon'],
    ['AConstraintMetricWithAnOperator', '', '"score=a" >= 0.5', 'because the name has <, >, or ='],
  ])('shouldRefuseANameThatTheOptimizerCannotReadWhenItIs%s', (_case, expression, constraints, problem) => {
    const objective = { expression, constraints }

    expect(checkEvalsObjective(objective, ['team:score', 'score=a']).problem).toContain(problem)
    expect(() => evalsObjectiveArguments(objective)).toThrow(problem)
  })

  it('shouldOfferTheMeanEachEvaluatorAndTheUsageTradeOffsAsPresets', () => {
    expect(evalsObjectivePresets(EVALUATORS)).toEqual([
      { label: 'the mean of every evaluator', objective: { expression: '', constraints: '' } },
      { label: 'Contains only', objective: { expression: 'Maximize(Contains)', constraints: '' } },
      { label: 'Equals only', objective: { expression: 'Maximize(Equals)', constraints: '' } },
      {
        label: 'fewer tokens, each evaluator at least 0.8',
        objective: { expression: 'Minimize(tokens)', constraints: 'Contains >= 0.8, Equals >= 0.8' },
      },
      {
        label: 'less time, each evaluator at least 0.8',
        objective: { expression: 'Minimize(seconds)', constraints: 'Contains >= 0.8, Equals >= 0.8' },
      },
      {
        label: 'the evaluators and fewer tokens',
        objective: {
          expression: 'WeightedSum(Maximize(Contains), Maximize(Equals), Minimize(tokens, scale=1000))',
          constraints: '',
        },
      },
      {
        label: 'the evaluators and less time',
        objective: {
          expression: 'WeightedSum(Maximize(Contains), Maximize(Equals), Minimize(seconds, scale=10))',
          constraints: '',
        },
      },
      {
        label: 'the evaluators, fewer tokens, and less time',
        objective: {
          expression:
            'WeightedSum(Maximize(Contains), Maximize(Equals), Minimize(tokens, scale=1000), Minimize(seconds, scale=10))',
          constraints: '',
        },
      },
      {
        label: 'the best trade-offs of the evaluators and tokens',
        objective: {
          expression: 'Pareto(Maximize(Contains), Maximize(Equals), Minimize(tokens, scale=1000))',
          constraints: '',
        },
      },
    ])
    expect(
      evalsObjectivePresets(EVALUATORS).every(({ objective }) => !checkEvalsObjective(objective, EVALUATORS).problem)
    ).toBe(true)
  })

  it('shouldSendEveryEvaluatorTokensAndTimeUpstreamWhenThePresetCombinesThemAll', () => {
    const preset = evalsObjectivePresets(EVALUATORS).find(
      ({ label }) => label === 'the evaluators, fewer tokens, and less time'
    )

    expect(preset && evalsObjectiveArguments(preset.objective)).toEqual([
      '--objective',
      'maximize:Contains',
      '--objective',
      'maximize:Equals',
      '--objective',
      'minimize:tokens:scale=1000',
      '--objective',
      'minimize:seconds:scale=10',
    ])
  })

  it('shouldQuoteAnEvaluatorNameThatIsNotAPlainWordInThePresets', () => {
    expect(evalsObjectivePresets(['refund-policy', 'Equals'])[1]).toEqual({
      label: 'refund-policy only',
      objective: { expression: 'Maximize("refund-policy")', constraints: '' },
    })
  })

  it.each([
    ['AnEvaluatorName', 'equals', { expression: 'Maximize(Equals)', constraints: '' }],
    ['AUsageName', 'tokens', { expression: 'Minimize(tokens)', constraints: '' }],
    ['AnUnknownName', 'Helpfulness', { expression: 'Maximize(Helpfulness)', constraints: '' }],
    ['TheApiNotation', 'Minimize(tokens)', { expression: 'Minimize(tokens)', constraints: '' }],
  ])('shouldReadTheObjectiveOfAChatRequestGivenAs%s', (_case, text, objective) => {
    expect(evalsObjectiveFromRequest(text, undefined, EVALUATORS)).toEqual(objective)
  })

  it('shouldReadTheConstraintsOfAChatRequestAsOneLine', () => {
    expect(evalsObjectiveFromRequest(undefined, ['Contains >= 0.8', 'tokens <= 4000'], EVALUATORS)).toEqual({
      expression: '',
      constraints: 'Contains >= 0.8, tokens <= 4000',
    })
  })

  it.each([
    ['AParetoOfTwoGoals', 'Pareto(Maximize(Contains), Minimize(tokens, scale=1000))', true],
    ['AParetoOfOneGoal', 'Pareto(Maximize(Contains))', false],
    ['AWeightedSum', 'WeightedSum(Maximize(Contains), Minimize(tokens, scale=1000))', false],
    ['OneGoal', 'Maximize(Contains)', false],
    ['TheMeanOfEveryEvaluator', '', false],
    ['AnObjectiveThatDoesNotFit', 'Pareto(Maximize(Contains), Nope)', false],
  ])('shouldTellWhetherTheOptimizerUsesAParetoFrontWhenTheObjectiveIs%s', (_case, expression, pareto) => {
    expect(isEvalsPareto({ expression, constraints: '' })).toBe(pareto)
  })
})
