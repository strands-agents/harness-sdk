import { chmod, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { evalsVenvPython } from '../../../../src/dev/evals/runs/environment.js'
import type { EvalsProcess } from '../../../../src/dev/evals/runs/evals-process.js'
import { runEvalsOptimization } from '../../../../src/dev/evals/runs/optimize.js'
import { EVALS_DECISION_DEFAULTS } from '../../../../src/dev/evals/tuning/plan.js'
import type { OptimizeDecision } from '../../../../src/dev/evals/model.js'
import type { DevWorkspace } from '../../../../src/dev/workspace.js'
import { environmentRunner, workspaceFixture, writeFileAt, writeOptimizerRun } from '../../../fixtures/optimizer-run.js'

const NOW = new Date('2026-11-11T15:04:05Z')
const STAMP = '20261111-150405'

const evalsEnvironment = (workspace: DevWorkspace): string => join(workspace.directory!, 'tmp/.state/evals-env')

const optimizationFile = (workspace: DevWorkspace, file: string): string =>
  join(workspace.directory!, 'experiments/support/optimizations', STAMP, file)

const succeeding = (stdout = 'ships candidate 3\nrecord: somewhere\n') =>
  vi.fn(async (process: EvalsProcess) => {
    process.onLine('candidate  0 baseline complete n=4 Contains 0.5')
    return { code: 0, stdout, stderrTail: [] }
  })

const TASK = '.state/task.py'

const spawnedWith = async (
  request: Partial<Parameters<typeof runEvalsOptimization>[0]> = {},
  given?: DevWorkspace
): Promise<{ workspace: DevWorkspace; args: string[]; task: string }> => {
  const workspace = given ?? (await workspaceFixture())
  const spawnOptimizer = succeeding()
  await runEvalsOptimization({ workspace, now: () => NOW, ...request }, { run: environmentRunner(), spawnOptimizer })
  return {
    workspace,
    args: spawnOptimizer.mock.calls[0]![0].args,
    task: await readFile(optimizationFile(workspace, TASK), 'utf8'),
  }
}

const afterTheDefaults = (args: readonly string[]): string[] => args.slice(args.indexOf('--seed') + 2)

describe('dev optimization', () => {
  it('shouldDefineTheFinalPickInTheTaskFileAndGiveItInsteadOfTheFinalistsWhenThePickIsALowerBound', async () => {
    const decision: OptimizeDecision = { ...EVALS_DECISION_DEFAULTS, pickRule: 'lower-bound-10', finalists: 2 }

    const { workspace, args, task } = await spawnedWith({ settings: { decision } })

    expect(args.slice(args.indexOf('--final-pick'), args.indexOf('--final-pick') + 2)).toEqual([
      '--final-pick',
      `${optimizationFile(workspace, TASK)}:final_pick`,
    ])
    expect(args).not.toContain('--n-finalists')
    expect(task).toContain(
      [
        'search = _task.search',
        '',
        'from strands_evals.optimization import FinalPick, LowerBound',
        '',
        'final_pick = FinalPick(n_finalists=2, rule=LowerBound(q=0.1))',
        '',
      ].join('\n')
    )
  })

  it.each([
    { given: ['--width', '2'], passed: ['--proposals-per-iteration', '2'] },
    { given: ['--repetitions=3'], passed: ['--runs-per-candidate', '3'] },
    { given: ['--max-concurrency', '8'], passed: ['--max-workers', '8'] },
    { given: ['--at-most', 'tokens=4000'], passed: ['--constraint', 'tokens<=4000'] },
    { given: ['--at-least=Contains=0.8'], passed: ['--constraint', 'Contains>=0.8'] },
    {
      given: ['--objective', 'Pareto(Maximize(Contains), Minimize(tokens, scale=1000))'],
      passed: ['--objective', 'maximize:Contains', '--objective', 'minimize:tokens:scale=1000', '--pareto'],
    },
    {
      given: ['--objective', 'maximize:Contains', '--pareto'],
      passed: ['--objective', 'maximize:Contains', '--pareto'],
    },
    { given: ['--seed', '7', '--split=0.6,0.2,0.2'], passed: ['--seed', '7', '--split=0.6,0.2,0.2'] },
  ])('shouldPassUpstreamFlagsAfterTheDefaultsWhenStrandsDevOptimizeGets$given', async ({ given, passed }) => {
    const { args } = await spawnedWith({ evalsArguments: given })

    expect(afterTheDefaults(args)).toEqual(passed)
  })

  it.each([{ given: ['--iterations', '0'] }, { given: ['--max-iterations=0'] }])(
    'shouldMeasureOnlyTheBaselineWhenStrandsDevOptimizeGets$given',
    async ({ given }) => {
      const { args, task } = await spawnedWith({ evalsArguments: given })

      expect(args).toContain('--search')
      expect(args.some((argument) => argument.startsWith('--max-iterations'))).toBe(false)
      expect(task).toContain('    baseline_only=True,\n')
    }
  )

  it('shouldGiveTheTaskTheTunedSettingsAndTheCustomEvaluatorsWhenStrandsDevOptimizeGetsThem', async () => {
    const { args, task } = await spawnedWith({
      evalsArguments: ['--tune', 'instructions, effort', '--custom-evaluator', 'evals.py:Tone'],
    })

    expect(afterTheDefaults(args)).toEqual(['--custom-evaluator', 'evals.py:Tone'])
    expect(task).toContain('    settings=("instructions", "effort",),\n')
    expect(task).toContain('    custom_evaluators=("evals.py:Tone",),\n')
  })

  it.each([
    { given: ['--reflection-model', 'model-a'], passed: ['--reflection-model', 'model-a'] },
    { given: ['--rewriter-model=model-a'], passed: ['--reflection-model', 'model-a'] },
    { given: ['--tune', 'effort', '--reflection-model', 'model-a'], passed: [] },
    { given: ['--iterations', '0', '--reflection-model', 'model-a'], passed: [] },
  ])('shouldGiveTheReflectionModelOnlyWhenTheRunRewritesTextAndGets$given', async ({ given, passed }) => {
    const { args } = await spawnedWith({ evalsArguments: given })

    expect(afterTheDefaults(args)).toEqual(passed)
  })

  it.each([
    { given: ['--iterations', 'many'], message: '--iterations takes a whole number' },
    { given: ['--at-most', 'tokens'], message: '--at-most takes METRIC=NUMBER' },
    { given: ['--width'], message: '--width needs a value after it' },
    { given: ['--objective', 'Maximize(Contains'], message: 'The objective must look like' },
  ])('shouldRefuseAFlagBeforeTheEnvironmentIsPreparedWhenStrandsDevOptimizeGets$given', async ({ given, message }) => {
    const workspace = await workspaceFixture()
    const run = environmentRunner()

    await expect(runEvalsOptimization({ workspace, evalsArguments: given }, { run })).rejects.toThrow(message)
    expect(run).not.toHaveBeenCalled()
  })

  it.each([
    { experiments: [], requested: undefined, message: 'Draft cases with /experiment in a strands dev chat' },
    {
      experiments: ['billing', 'support'],
      requested: undefined,
      message: 'for example strands dev optimize billing',
    },
    {
      experiments: ['support'],
      requested: 'refunds',
      message: 'Use one of support, or draft cases with /experiment',
    },
    { experiments: [], requested: 'refunds', message: 'then run strands dev optimize again' },
    {
      experiments: ['support'],
      requested: './missing/refunds.json',
      message: 'Check the path, or name an experiment in',
    },
  ])('shouldExplainTheExperimentChoiceWhen$message', async ({ experiments, requested, message }) => {
    const workspace = await workspaceFixture(experiments)
    const spawnOptimizer = succeeding()

    await expect(
      runEvalsOptimization(
        { workspace, ...(requested ? { experiment: requested } : {}) },
        { run: environmentRunner(), spawnOptimizer }
      )
    ).rejects.toThrow(message)
    expect(spawnOptimizer).not.toHaveBeenCalled()
  })

  it('shouldResumeWithTheRunFolderAloneAndWriteTheTaskFileAgainWhenTheRecordHoldsARun', async () => {
    const workspace = await workspaceFixture()
    const record = optimizationFile(workspace, 'optimizer')
    const runFolder = join(record, '20261111-150406-abc123')
    const task = optimizationFile(workspace, TASK)
    await writeFileAt(join(runFolder, 'events.jsonl'), '')
    await writeFileAt(task, 'the task of the first run\n')

    const { args } = await spawnedWith({ continuing: record, settings: { iterations: 8 } }, workspace)

    expect(args).toEqual(['-m', 'strands_evals.cli', 'optimize', 'resume', runFolder, '--rich'])
    expect(await readFile(task, 'utf8')).toContain('optimize_task(')
  })

  it('shouldReportTheErrorWhenTheOptimizerExitsWithThreeAndTheRunHasNoResult', async () => {
    const workspace = await workspaceFixture()
    const spawnOptimizer = vi.fn(async ({ args }: EvalsProcess) => {
      await writeOptimizerRun(args[args.indexOf('--base-dir') + 1]!, [])
      return {
        code: 3,
        stdout: '',
        stderrTail: ['strands-evals: error: every train trial of the baseline failed, so nothing was measured'],
      }
    })

    await expect(
      runEvalsOptimization({ workspace, now: () => NOW }, { run: environmentRunner(), spawnOptimizer })
    ).rejects.toThrow('stopped with exit code 3: every train trial of the baseline failed, so nothing was measured')
  })

  it.skipIf(process.platform === 'win32')(
    'shouldStreamTheOptimizerStderrAndReturnItsStdoutWhenTheRealProcessRuns',
    async () => {
      const workspace = await workspaceFixture()
      const run = environmentRunner()
      const venv = evalsEnvironment(workspace)
      const python = evalsVenvPython(venv)
      const progress: string[] = []
      const script = "#!/bin/sh\necho 'candidate  0 baseline complete' >&2\necho 'ships candidate 0: {}'\nexit 0\n"

      const outcome = await runEvalsOptimization(
        { workspace, onProgress: (line) => progress.push(line) },
        {
          run: async (request) => {
            const output = await run(request)
            if (request.args.includes(venv)) {
              await writeFile(python, script)
              await chmod(python, 0o755)
            }
            return output
          },
        }
      )

      expect(progress).toContain('candidate  0 baseline complete')
      expect(outcome.summary).toEqual(['ships candidate 0: {}'])
      expect(await readFile(join(dirname(outcome.record), 'run.log'), 'utf8')).toBe('candidate  0 baseline complete\n')
    }
  )

  it.skipIf(process.platform === 'win32')('shouldReportTheStderrTailWhenTheRealProcessFails', async () => {
    const workspace = await workspaceFixture()
    const run = environmentRunner()
    const venv = evalsEnvironment(workspace)
    const python = evalsVenvPython(venv)
    const script = "#!/bin/sh\necho 'strands-evals: error: the record is in use' >&2\nexit 2\n"

    await expect(
      runEvalsOptimization(
        { workspace },
        {
          run: async (request) => {
            const output = await run(request)
            if (request.args.includes(venv)) {
              await writeFile(python, script)
              await chmod(python, 0o755)
            }
            return output
          },
        }
      )
    ).rejects.toThrow(/stopped with exit code 2: the record is in use\nThe full optimizer output is in .+run\.log\./u)
  })
})
