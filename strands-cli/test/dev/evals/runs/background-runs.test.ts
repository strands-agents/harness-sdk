import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { readdir, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import {
  clearUnreadableCaseResults,
  isEvalsOptimizeAlive,
  isEvalsRunAlive,
  readEvalsOptimizeRecords,
  readEvalsRunRecords,
  saveEvalsOptimizeRecord,
  saveEvalsRunRecord,
  waitForEvalsOptimize,
  waitForEvalsRun,
  type EvalsOptimizeRecord,
  type EvaluationRecord,
} from '../../../../src/dev/evals/runs/background-runs.js'
import { writeFileAt } from '../../../fixtures/optimizer-run.js'
import { temporaryDirectory } from '../../../fixtures/tempdir.js'

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename) }
})

const heldOpen = (): Error => Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })

const STAMP = '20261116-090000'
const INSIDE_HOME = 'experiments/capital'
const OUTSIDE_HOME = 'tmp/.state/outside-experiments/capital'

interface RunPlace {
  readonly home?: string
  readonly stamp?: string
  readonly startedAt?: number
  readonly pid?: number
}

const runFolder = (workspace: string, home: string, stamp: string): string => join(workspace, home, 'runs', stamp)

const experimentOf = (workspace: string, home: string): string =>
  home === INSIDE_HOME ? join(workspace, INSIDE_HOME, 'capital.json') : join(dirname(workspace), 'capital.json')

const recordIn = (workspace: string, { home = INSIDE_HOME, stamp = STAMP, pid }: RunPlace = {}): EvaluationRecord => {
  const run = runFolder(workspace, home, stamp)
  return {
    version: 1,
    experiment: experimentOf(workspace, home),
    cases: join(run, '.state/experiment.json'),
    report: join(run, 'report.json'),
    log: join(run, 'run.log'),
    store: join(run, '.state/cases'),
    startedAt: 1_763_283_600_000,
    ...(pid === undefined ? {} : { pid }),
  }
}

const savedRecordFile = (workspace: string, home = INSIDE_HOME, stamp = STAMP): string =>
  join(runFolder(workspace, home, stamp), '.state/record.json')

const optimizeRecordIn = (
  workspace: string,
  { home = INSIDE_HOME, stamp = STAMP, startedAt = 1, pid }: RunPlace = {}
): EvalsOptimizeRecord => {
  const run = join(workspace, home, 'optimizations', stamp)
  return {
    version: 1,
    experiment: experimentOf(workspace, home),
    record: join(run, 'optimizer'),
    space: join(run, '.state/space.json'),
    iterations: 4,
    startedAt,
    ...(pid === undefined ? {} : { pid }),
  }
}

const optimizeRecordFile = (workspace: string, home = INSIDE_HOME): string =>
  join(workspace, home, 'optimizations', STAMP, '.state/record.json')

const running = async (...args: string[]) => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', ...args], {
    stdio: 'ignore',
    detached: true,
  })
  await once(child, 'spawn')
  return child
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('test run records', () => {
  it('shouldSaveTheRecordWhenTheFileItReplacesIsHeldOpenForAMoment', async () => {
    const workspace = await temporaryDirectory()
    const record = recordIn(workspace)
    await saveEvalsRunRecord(record)
    vi.mocked(rename).mockRejectedValueOnce(heldOpen()).mockRejectedValueOnce(heldOpen())

    await saveEvalsRunRecord({ ...record, pid: 4242 })

    expect(await readEvalsRunRecords(workspace)).toEqual([{ ...record, pid: 4242 }])
  })

  it('shouldGiveUpAndLeaveNoStagingFileWhenTheRecordCannotBeReplaced', async () => {
    const workspace = await temporaryDirectory()
    const record = recordIn(workspace)
    await saveEvalsRunRecord(record)
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }))

    await expect(saveEvalsRunRecord({ ...record, pid: 4242 })).rejects.toThrow('ENOSPC')

    expect(await readEvalsRunRecords(workspace)).toEqual([record])
    expect(await readdir(dirname(savedRecordFile(workspace)))).toEqual(['record.json'])
  })
})

describe.skipIf(process.platform === 'win32')('test runs that outlive strands dev', () => {
  it('shouldTreatARunAsAliveOnlyWhileItsProcessStillWritesItsReport', async () => {
    const workspace = await temporaryDirectory()
    const record = recordIn(workspace)
    const child = await running(record.report)

    const live = await isEvalsRunAlive({ ...record, pid: child.pid! })
    const reused = await isEvalsRunAlive({
      ...record,
      pid: child.pid!,
      report: recordIn(workspace, { stamp: '20261116-100000' }).report,
    })
    child.kill()
    await once(child, 'exit')

    expect(live).toBe(true)
    expect(reused).toBe(false)
    expect(await isEvalsRunAlive({ ...record, pid: child.pid! })).toBe(false)
    expect(await isEvalsRunAlive(record)).toBe(false)
  })

  it('shouldStopTheRunAndReturnWhenItsProcessHasEnded', async () => {
    const workspace = await temporaryDirectory()
    const record = recordIn(workspace)
    const child = await running(record.report)
    const stop = new AbortController()

    const waiting = waitForEvalsRun({ ...record, pid: child.pid! }, stop.signal)
    stop.abort()
    await waiting

    await vi.waitFor(() => expect(alive(child.pid!)).toBe(false))
  })
})

describe('case results before a resume', () => {
  it('shouldDoNothingWhenTheRunSavedNoCaseYet', async () => {
    const { store } = recordIn(await temporaryDirectory())

    await clearUnreadableCaseResults(store)

    expect(existsSync(store)).toBe(false)
  })
})

describe('optimize run records', () => {
  it('shouldListTheRecordsOfEveryExperimentHomeOldestFirst', async () => {
    const workspace = await temporaryDirectory()
    const inside = optimizeRecordIn(workspace, { stamp: '20261111-160405', startedAt: 2 })
    const outside = optimizeRecordIn(workspace, { home: OUTSIDE_HOME, stamp: '20261111-150405', startedAt: 1 })
    await saveEvalsOptimizeRecord(inside)
    await saveEvalsOptimizeRecord(outside)

    expect(await readEvalsOptimizeRecords(workspace)).toEqual([outside, inside])
  })

  it('shouldKeepTheRolloutCapSeedRerunsAndPassedFlagsOfARecordSoThatTheRunResumesWithThem', async () => {
    const workspace = await temporaryDirectory()
    const record = {
      ...optimizeRecordIn(workspace),
      maxRollouts: 900,
      rerunPasses: 1,
      seed: -3,
      passed: ['--reflection-model', 'bedrock/proposer'],
    }

    await saveEvalsOptimizeRecord(record)

    expect(await readEvalsOptimizeRecords(workspace)).toEqual([record])
  })

  it.each([
    ['OneEvaluator', { kind: 'evaluator', evaluator: 'Equals' }, { expression: 'Maximize("Equals")', constraints: '' }],
    ['TheMeanOfEveryEvaluator', { kind: 'evaluators', evaluators: ['Contains'] }, { expression: '', constraints: '' }],
  ])('shouldReadAnObjectiveSavedBeforeTheApiNotationAs%s', async (_case, saved, objective) => {
    const workspace = await temporaryDirectory()
    const record = optimizeRecordIn(workspace)
    await writeFileAt(optimizeRecordFile(workspace), JSON.stringify({ ...record, objective: saved }))

    expect(await readEvalsOptimizeRecords(workspace)).toEqual([{ ...record, objective }])
  })

  it.each([
    ['AnEvaluatorObjectiveWithoutAName', { kind: 'evaluator' }],
    ['AnUnknownObjectiveShape', { kind: 'cheapest', metric: 'tokens' }],
    ['AnExpressionWithoutConstraints', { expression: 'Minimize(tokens)' }],
  ])('shouldSkipARecordWith%s', async (_case, objective) => {
    const workspace = await temporaryDirectory()
    await writeFileAt(optimizeRecordFile(workspace), JSON.stringify({ ...optimizeRecordIn(workspace), objective }))

    expect(await readEvalsOptimizeRecords(workspace)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')(
    'shouldSeeTheRunAliveOnlyWhileItsProcessStillNamesTheRecord',
    async () => {
      const workspace = await temporaryDirectory()
      const record = optimizeRecordIn(workspace)
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)', record.record], { stdio: 'ignore' })
      await new Promise((resolve) => child.once('spawn', resolve))
      const running = { ...record, pid: child.pid! }

      expect(await isEvalsOptimizeAlive(running)).toBe(true)
      expect(
        await isEvalsOptimizeAlive({
          ...running,
          record: optimizeRecordIn(workspace, { stamp: '20261111-160405' }).record,
        })
      ).toBe(false)
      await waitForEvalsOptimize(running)
      expect(await isEvalsOptimizeAlive(running)).toBe(false)
    },
    10_000
  )
})
