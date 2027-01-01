import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { EvalsProcess } from '../../../../src/dev/evals/runs/evals-process.js'
import {
  readLatestEvaluationResults,
  readEvaluationResults,
  rememberEvaluationResults,
  runEvaluation,
} from '../../../../src/dev/evals/runs/evaluate.js'
import type { DevWorkspace } from '../../../../src/dev/workspace.js'
import {
  environmentRunner,
  EXPERIMENT,
  experimentFile,
  workspaceFixture,
  writeFileAt,
} from '../../../fixtures/optimizer-run.js'
import { temporaryDirectory } from '../../../fixtures/tempdir.js'

const NOW = new Date('2026-11-11T15:04:05Z')
const STAMP = '20261111-150405'

const supportHome = (workspace: DevWorkspace): string => join(workspace.directory!, 'experiments/support')

const runFile = (workspace: DevWorkspace, file: string, stamp = STAMP): string =>
  join(supportHome(workspace), 'runs', stamp, file)

const reporting = (passes: boolean[], overall: number) =>
  vi.fn(async ({ args }: EvalsProcess) => {
    await writeFileAt(
      args[args.indexOf('--output') + 1]!,
      JSON.stringify({ overall_score: overall, test_passes: passes })
    )
    return { code: 0, stdout: '', stderrTail: ['strands-evals run | Contains: 1/2 passed (0.50) | overall: 0.50'] }
  })

describe('/evaluate', () => {
  it.each([{ given: ['--custom-evaluator', 'evals.py:Tone'] }, { given: ['--custom-evaluator=evals.py:Tone'] }])(
    'shouldGiveTheEntryFileTheCustomEvaluatorsWhenTestGets$given',
    async ({ given }) => {
      const workspace = await workspaceFixture()
      const spawnEvaluation = reporting([true, true], 1)

      await runEvaluation(
        { workspace, evalsArguments: given, now: () => NOW },
        { run: environmentRunner(), spawnEvaluation }
      )

      expect(await readFile(runFile(workspace, '.state/task.py'), 'utf8')).toContain(
        '    custom_evaluators=("evals.py:Tone",),\n'
      )
      expect(spawnEvaluation.mock.calls[0]![0].args.slice(-given.length)).toEqual(given)
    }
  )

  it('shouldRunACopyWithUniqueCaseNamesWhenTheExperimentRepeatsAName', async () => {
    const workspace = await workspaceFixture([])
    const experiment = experimentFile(workspace.directory!, 'support')
    const document = JSON.stringify({ cases: [{ name: 'refund' }, { name: 'refund' }, {}], evaluators: [] })
    await writeFileAt(experiment, document)
    const spawnEvaluation = reporting([true, true, true], 1)

    const outcome = await runEvaluation({ workspace, now: () => NOW }, { run: environmentRunner(), spawnEvaluation })

    const copy = runFile(workspace, '.state/experiment.json')
    expect(spawnEvaluation.mock.calls[0]![0].args[3]).toBe(copy)
    expect(JSON.parse(await readFile(copy, 'utf8'))).toEqual({
      cases: [{ name: 'refund' }, { name: 'refund-2' }, { name: 'case_2' }],
      evaluators: [],
    })
    expect(await readFile(experiment, 'utf8')).toBe(document)
    expect(outcome).toMatchObject({ experiment, name: 'support' })
  })

  it('shouldKeepTheRunInAnOutsideHomeWhenTheExperimentIsOutsideTheFolder', async () => {
    const workspace = await workspaceFixture([])
    const experiment = join(workspace.root, 'cases', 'refunds.json')
    await writeFileAt(experiment, EXPERIMENT)
    const spawnEvaluation = reporting([true, true], 1)

    const outcome = await runEvaluation(
      { workspace, experiment, now: () => NOW },
      { run: environmentRunner(), spawnEvaluation }
    )

    const home = join(workspace.directory!, 'tmp/.state/outside-experiments/refunds')
    expect(outcome).toMatchObject({
      experiment,
      name: experiment,
      home,
      report: join(home, 'runs', STAMP, 'report.json'),
    })
  })

  it.each([
    { experiments: [], requested: undefined, message: 'There is no experiment to evaluate yet' },
    { experiments: [], requested: 'refunds', message: 'then run strands dev evaluate again' },
    { experiments: ['a', 'b'], requested: undefined, message: 'for example strands dev evaluate a' },
  ])('shouldGuideTheUserToAnExperimentWhen$message', async ({ experiments, requested, message }) => {
    const workspace = await workspaceFixture(experiments)
    const spawnEvaluation = reporting([true], 1)

    await expect(
      runEvaluation(
        { workspace, ...(requested ? { experiment: requested } : {}) },
        { run: environmentRunner(), spawnEvaluation }
      )
    ).rejects.toThrow(message)
    expect(spawnEvaluation).not.toHaveBeenCalled()
  })

  it.each([
    ['--output', 'x.json'],
    ['--fail-on', 'any'],
    ['--agent', 'other.py'],
    ['--task', 'other.py:task'],
  ])('shouldRejectFlagsThatTestSetsItselfWhen%sIsPassed', async (...evalsArguments) => {
    const workspace = await workspaceFixture()

    await expect(runEvaluation({ workspace, evalsArguments })).rejects.toThrow('strands dev sets')
  })

  it.each([
    { code: 2, step: 'Fix the cause above \\(it is in the agent file, the experiment file, or the flags after --\\)' },
    { code: 3, step: 'Fix the error above, then run the evaluation again' },
  ])('shouldReportTheRunErrorAndTheNextStepWhenRunExitsWith$code', async ({ code, step }) => {
    const workspace = await workspaceFixture()
    const spawnEvaluation = vi.fn(async () => ({
      code,
      stdout: '',
      stderrTail: ['strands-evals: error: Unable to locate credentials'],
    }))

    await expect(runEvaluation({ workspace }, { run: environmentRunner(), spawnEvaluation })).rejects.toThrow(
      new RegExp(`exit code ${code}: Unable to locate credentials\\n${step}`, 'u')
    )
  })

  it.each([
    {
      content: '{"cases": [',
      message: /is not a usable Experiment file \(.+\)\. Fix the file, or draft new cases with \/experiment/u,
    },
    {
      content: JSON.stringify({ cases: [], evaluators: [] }),
      message: /has no cases, so there is nothing to evaluate/u,
    },
  ])('shouldExplainWhatToFixWhenTheExperimentFileCannotBeTested', async ({ content, message }) => {
    const workspace = await workspaceFixture([])
    await writeFileAt(experimentFile(workspace.directory!, 'support'), content)
    const spawnEvaluation = reporting([true], 1)

    await expect(runEvaluation({ workspace }, { run: environmentRunner(), spawnEvaluation })).rejects.toThrow(message)
    expect(spawnEvaluation).not.toHaveBeenCalled()
  })

  it('shouldSayTheExperimentNeedsEvaluatorsWhenTheReportHasNoChecks', async () => {
    const workspace = await workspaceFixture()

    await expect(
      runEvaluation({ workspace }, { run: environmentRunner(), spawnEvaluation: reporting([], 0) })
    ).rejects.toThrow(/has no results\. Check that .+support\.json lists evaluators/u)
  })
})

const RUN = { experiment: 'refunds', seconds: 12.5 }
const REPORT_STAMP = '20261111-205909'
const RERUN_STAMP = '20261111-210000'

interface Row {
  name: string | null
  evaluator: string
  score: number
  passed: boolean
  reason: string
  input?: unknown
  actual?: unknown
}

const row = ({ name, evaluator, score, passed, reason, input = `question for ${name}`, actual }: Row) => ({
  testCase: {
    name,
    session_id: `session-${name}`,
    input,
    expected_output: `answer for ${name}`,
    ...(actual === undefined ? {} : { actual_output: actual, actual_trajectory: { traces: [] } }),
    expected_trajectory: null,
    metadata: null,
    evaluator,
    evaluator_type: evaluator === 'judge' ? 'OutputEvaluator' : evaluator,
  },
  score,
  passed,
  reason,
})

const report = (rows: ReturnType<typeof row>[], overall = 0.5) => ({
  overall_score: overall,
  scores: rows.map(({ score }) => score),
  cases: rows.map(({ testCase }) => testCase),
  test_passes: rows.map(({ passed }) => passed),
  reasons: rows.map(({ reason }) => reason),
  detailed_results: rows.map(({ score, passed, reason }) => [{ score, test_pass: passed, reason, label: null }]),
  diagnoses: rows.map(() => null),
  recommendations: rows.map(() => null),
})

const ROWS = [
  row({ name: 'c0', evaluator: 'Equals', score: 1, passed: true, reason: 'matches', actual: 'answer for c0' }),
  row({ name: 'c1', evaluator: 'Equals', score: 0, passed: false, reason: 'An error occurred: boom' }),
  row({ name: 'c0', evaluator: 'judge', score: 0.5, passed: false, reason: 'too short', actual: 'answer for c0' }),
  row({ name: 'c1', evaluator: 'judge', score: 0, passed: false, reason: 'An error occurred: boom' }),
]

const experimentHome = async (): Promise<string> => join(await temporaryDirectory(), 'strands-dev/experiments/refunds')

const writeRunReport = async (home: string, content: unknown, stamp = REPORT_STAMP): Promise<string> => {
  const path = join(home, 'runs', stamp, 'report.json')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content))
  return path
}

const writeReport = async (content: unknown): Promise<string> => writeRunReport(await experimentHome(), content)

describe('evaluation report', () => {
  it.each([
    { content: undefined, detail: 'ENOENT' },
    { content: '{"overall_score": 0.5, "scores": [', detail: 'JSON' },
    { content: [], detail: 'it is not a JSON object' },
    { content: { scores: [], cases: [], test_passes: [] }, detail: 'it has no overall_score' },
    {
      content: { overall_score: 1, scores: [1], test_passes: [true] },
      detail: 'it has no cases, scores, or test_passes',
    },
    {
      content: { overall_score: 1, scores: [1, 0], cases: [{ name: 'c0' }], test_passes: [true] },
      detail: 'its cases, scores, and test_passes lists have different lengths',
    },
    {
      content: { overall_score: 1, scores: [1], cases: ['c0'], test_passes: [true] },
      detail: 'case row 1 is not an object',
    },
  ])('shouldAskForANewTestRunWhenTheReportHas$detail', async ({ content, detail }) => {
    const path = content === undefined ? join(await temporaryDirectory(), 'missing.json') : await writeReport(content)

    await expect(readEvaluationResults(path, RUN)).rejects.toThrow(
      new RegExp(
        `^${literal(path)} is not a usable evaluation report \\(.*${detail}.*\\)\\. Run the evaluation again\\.$`,
        'u'
      )
    )
  })
})

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

const latestRecord = (home: string): string => join(home, '.state/latest.json')

const rememberRun = async (home: string, content: unknown, stamp: string, only?: string[]) => {
  const path = await writeRunReport(home, content, stamp)
  return rememberEvaluationResults(home, await readEvaluationResults(path, RUN), only)
}

describe('last evaluation run', () => {
  it.each([
    { label: 'AllNotApplicableAndPassed', outputs: [{ label: 'not_applicable', test_pass: true }], overall: 1 },
    { label: 'NotApplicableButFailed', outputs: [{ label: 'not_applicable', test_pass: false }], overall: 0.5 },
    {
      label: 'NotEvaluated',
      outputs: [{ label: 'not_applicable', test_pass: false, metadata: { could_not_evaluate: true } }],
      overall: 1,
    },
    { label: 'Empty', outputs: [], overall: 0.5 },
    {
      label: 'PartlyNotApplicable',
      outputs: [
        { label: 'not_applicable', test_pass: true },
        { label: null, test_pass: true },
      ],
      overall: 0.5,
    },
  ])('shouldRecomputeTheOverallScoreWhenTheRerunOutputsAre$label', async ({ outputs, overall }) => {
    const home = await experimentHome()
    const previous = [
      row({ name: 'c0', evaluator: 'Equals', score: 1, passed: true, reason: 'matches' }),
      row({ name: 'c1', evaluator: 'Equals', score: 0, passed: false, reason: 'differs' }),
    ]
    await rememberRun(home, report(previous, 0.5), REPORT_STAMP)

    const results = await rememberRun(
      home,
      { ...report([previous[1]!], 0), detailed_results: [outputs] },
      RERUN_STAMP,
      ['c1']
    )

    expect(results.overall).toBe(overall)
  })

  it('shouldPruneTheOldestTestRunsWhenItRemembersAResult', async () => {
    const home = await experimentHome()
    const old = Array.from({ length: 21 }, (_, index) => `20261111-2000${String(index).padStart(2, '0')}`)
    await Promise.all(old.map((stamp) => mkdir(join(home, 'runs', stamp), { recursive: true })))

    await rememberRun(home, report(ROWS, 0.375), REPORT_STAMP)

    expect((await readdir(join(home, 'runs'))).sort()).toEqual([...old.slice(2), REPORT_STAMP])
  })

  it('shouldReturnNothingWhenTheExperimentNeverRan', async () => {
    expect(await readLatestEvaluationResults(await experimentHome())).toBeUndefined()
  })

  it.each([
    { record: '{"run": ', detail: 'JSON' },
    { record: JSON.stringify({ run: join('runs', REPORT_STAMP) }), detail: 'it has no run time' },
  ])('shouldAskForANewTestRunWhenTheLastRunRecordHas$detail', async ({ record, detail }) => {
    const home = await experimentHome()
    await mkdir(dirname(latestRecord(home)), { recursive: true })
    await writeFile(latestRecord(home), record)

    await expect(readLatestEvaluationResults(home)).rejects.toThrow(
      new RegExp(
        `^${literal(latestRecord(home))} is not a usable record of the last evaluation run \\(.*${detail}.*\\)\\. Run the evaluation again\\.$`,
        'u'
      )
    )
  })
})
