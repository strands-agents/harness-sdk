import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import {
  autoOptimizeJobs,
  autoOptimizeRun,
  autoOptimizeWorker,
  autoOptimizeWorkerArguments,
  strandsCommandOf,
  EvalsAutoOptimize,
  type AutoOptimizeOutcome,
  type AutoOptimizeRun,
  type AutoOptimizeWorker,
  type AutoOptimizeWorkerRequest,
} from '../../../../src/dev/evals/sessions/auto-optimize.js'
import type { EvalsSessionHost } from '../../../../src/dev/evals/host.js'
import type { UnattendedConversion } from '../../../../src/dev/evals/sessions/session-converter.js'
import type { DevChatCommandContext } from '../../../../src/ui/chat/types.js'
import type { DevWorkspace } from '../../../../src/dev/workspace.js'
import { temporaryDirectory } from '../../../fixtures/tempdir.js'

const workspaceIn = (root: string): DevWorkspace => ({
  directory: join(root, 'strands-dev'),
  root,
  entrypoint: join(root, 'agent.ts'),
  config: { version: 1, name: 'desk', language: 'typescript', entrypoint: 'agent.ts', origin: { kind: 'discovered' } },
})

const MADE: AutoOptimizeOutcome = { experiment: 'history-20261123-1502', cases: 5 }

/** A chat as the dev sessions see it: what it was told, and nothing else it could be asked to do. */
const chat = () => {
  const notices: { status: string; text: string }[] = []
  const context: DevChatCommandContext = {
    report: (status, text) => {
      const notice = { status, text }
      notices.push(notice)
      return { update: (next, changed): void => void Object.assign(notice, { status: next, text: changed }) }
    },
    openPanel: vi.fn(() => true),
  }
  return { context, notices }
}

/**
 * A workspace whose auto-optimize setting and whose running optimization the test can change as turns go by. The
 * background work is the test's: it ends when the test says so.
 */
const counting = async (every = 5, root?: string) => {
  const workspace = workspaceIn(root ?? (await temporaryDirectory()))
  const state = { every, busy: false, chat: chat() }
  const host = (): EvalsSessionHost => ({
    workspace,
    agent: () => ({}),
    settings: () => ({ autoAcceptOptimizationResults: false, autoOptimize: state.every }),
    context: state.chat.context,
  })
  const auto = new EvalsAutoOptimize(host, {
    busy: () => state.busy,
    idle: () => Promise.resolve(),
  })
  const works: { signal: AbortSignal; end(outcome?: AutoOptimizeOutcome): void; fail(error: Error): void }[] = []
  const run = vi.fn<AutoOptimizeRun>(
    ({ signal, building }) =>
      new Promise((end, fail) => {
        building(MADE.experiment, '/w/strands-dev/tmp/.state/auto-optimize/history-20261123-1502.log')
        works.push({ signal, end: (outcome = MADE) => end(outcome), fail })
        signal.addEventListener('abort', () => fail(new Error('stopped')), { once: true })
      })
  )
  const turns = async (...prompts: string[]): Promise<void> => {
    for (const prompt of prompts) await auto.turnEnded({ prompt }, run)
  }
  const file = join(workspace.directory!, 'tmp', '.state', 'auto-optimize.json')
  // In a workspace that has counted nothing yet, the cadence was set in a turn, and that turn is not counted.
  if (every > 0 && root === undefined) await turns(`optimize every ${every} turns from my history`)
  // The work is over when the notice of the chat no longer says that it goes; status() then waits for the count.
  const ended = async (): Promise<void> => {
    await vi.waitFor(() => expect(state.chat.notices.some(({ status }) => status === 'running')).toBe(false), {
      timeout: 3000,
    })
    await auto.status()
  }
  return { auto, state, run, works, turns, ended, file, root: workspace.root }
}

const FIVE = ['one', 'two', 'three', 'four', 'five']

describe('auto-optimize every N turns', () => {
  it('shouldShowTheWorkOnTheJobsLineWhileItGoesAndTakeItOffWhenItEnds', async () => {
    const { auto, works, turns, ended } = await counting(5)

    await turns(...FIVE)
    const whileItWorks = [autoOptimizeJobs(auto.snapshot()), await auto.status()]
    works[0]!.end()
    await ended()

    expect(whileItWorks).toEqual([
      [{ id: 'auto-optimize', label: 'auto-optimize 1/2 · making the experiment from your chats' }],
      {
        everyTurns: 5,
        turnsSince: 5,
        building: 'history-20261123-1502',
        log: '/w/strands-dev/tmp/.state/auto-optimize/history-20261123-1502.log',
      },
    ])
    expect(autoOptimizeJobs(auto.snapshot())).toEqual([])
    expect(await auto.status()).toEqual({ everyTurns: 5, turnsSince: 0 })
  })

  it('shouldSayWhyNoOptimizationStartedAndCountFromNoTurnsAgain', async () => {
    const { auto, state, run, works, turns, ended } = await counting(5)

    await turns(...FIVE)
    works[0]!.fail(new Error('history-20261123-1502 has 2 of the 3 cases an optimization needs'))
    await ended()
    await turns('one')

    expect(state.chat.notices).toEqual([
      {
        status: 'error',
        text: 'auto-optimize · no optimization started · history-20261123-1502 has 2 of the 3 cases an optimization needs',
      },
    ])
    // A failure is not tried again at every turn: each try is paid.
    expect(run).toHaveBeenCalledOnce()
    expect(await auto.status()).toEqual({ everyTurns: 5, turnsSince: 1 })
  })

  it('shouldNotStartTheWorkAgainWhenStrandsDevClosedBeforeItEnded', async () => {
    const first = await counting(5)
    await first.turns(...FIVE)

    // Closed with the work unfinished: the strands dev that opens next owes no run for it.
    const again = await counting(5, first.root)
    await again.turns('one')
    const afterOneTurn = [again.run.mock.calls.length, await again.auto.status()]
    await again.turns('two', 'three', 'four', 'five')

    expect(afterOneTurn).toEqual([0, { everyTurns: 5, turnsSince: 1 }])
    expect(again.run).toHaveBeenCalledOnce()
  })

  it('shouldStopTheWorkWhenItIsTurnedOffAndSaySo', async () => {
    const { auto, state, works, turns, ended } = await counting(5)
    await turns(...FIVE)

    state.every = 0
    await turns('turn auto-optimize off')
    await ended()

    expect(works[0]!.signal.aborted).toBe(true)
    expect(state.chat.notices).toEqual([{ status: 'error', text: 'auto-optimize · stopped, as it was turned off' }])
    expect(await auto.status()).toEqual({ everyTurns: 0, turnsSince: 0 })
  })

  it('shouldStopTheWorkAtOnceAndNameItsExperimentWhenAToolTurnedItOff', async () => {
    const { auto, state, works, turns } = await counting(5)
    await turns(...FIVE)

    const whileOn = await auto.settingChanged()
    state.every = 0
    const stopped = await auto.settingChanged()

    expect(whileOn).toBeUndefined()
    expect(stopped).toBe('history-20261123-1502')
    expect(works[0]!.signal.aborted).toBe(true)
    expect(state.chat.notices).toEqual([{ status: 'error', text: 'auto-optimize · stopped, as it was turned off' }])
    expect(await auto.status()).toEqual({ everyTurns: 0, turnsSince: 0 })
  })

  it('shouldStopTheWorkWithinAMomentWhenTheSettingsPanelTurnedItOff', async () => {
    const { state, works, turns, ended } = await counting(5)
    await turns(...FIVE)

    state.every = 0
    await ended()

    // No turn ended and no tool ran: the setting alone stops it.
    expect(works[0]!.signal.aborted).toBe(true)
    expect(state.chat.notices).toEqual([{ status: 'error', text: 'auto-optimize · stopped, as it was turned off' }])
  })

  it('shouldCountWhatTheDeveloperSaidToTheAgentAndNotTheCommands', async () => {
    const { auto, run, turns } = await counting(5)

    await turns('/experiment', '/optimize refunds', '!ls', '$deploy', '  ', 'what does this agent do?')

    expect(await auto.status()).toEqual({ everyTurns: 5, turnsSince: 1 })
    expect(run).not.toHaveBeenCalled()
  })
})

const NOW = new Date(2026, 10, 23, 15, 2)
const NAME = 'history-20261123-1502'

const experimentWith = (cases: number): string =>
  JSON.stringify({
    cases: Array.from({ length: cases }, (_, index) => ({ name: `c${index}`, input: 'hi', expected_assertion: 'ok' })),
    evaluators: [{ evaluator_type: 'OutputEvaluator' }],
  })

/** The background work with an agent that the test plays: it saves the cases it is told to, or none. */
const runSetup = async (made: { cases?: number; code?: number } = { cases: 5 }) => {
  const root = await temporaryDirectory()
  const workspace = workspaceIn(root)
  const file = (name: string): string => join(root, 'strands-dev', 'experiments', name, `${name}.json`)
  const log = join(root, 'strands-dev', 'tmp', '.state', 'auto-optimize', `${NAME}.log`)
  const order: string[] = []
  const requests: AutoOptimizeWorkerRequest[] = []
  const worker = vi.fn<AutoOptimizeWorker>(async (request) => {
    order.push('agent')
    requests.push(request)
    const name = /save it as (\S+)/u.exec(request.prompt)![1]!
    if (made.cases !== undefined) {
      await mkdir(dirname(file(name)), { recursive: true })
      await writeFile(file(name), experimentWith(made.cases))
    }
    return { code: made.code ?? 0 }
  })
  const unattendedConverter = vi.fn(async ({ name }: UnattendedConversion) => `the skill: save it as ${name}`)
  const start = vi.fn(async (_experiment: string) => {
    order.push('optimizer')
    return 'run-1'
  })
  const idle = vi.fn(async (): Promise<void> => {
    order.push('idle')
  })
  const building = vi.fn()
  const stop = new AbortController()
  const run = autoOptimizeRun({
    workspace,
    history: { unattendedConverter },
    start,
    worker,
    now: () => NOW,
  })
  const go = () => run({ signal: stop.signal, building, idle })
  return { file, log, worker, requests, unattendedConverter, start, idle, building, stop, order, go }
}

describe('what auto-optimize does in the background when it is due', () => {
  it('shouldTakeANameThatNoExperimentHasWhenOneWasMadeInTheSameMinute', async () => {
    const { go, file } = await runSetup()
    await mkdir(dirname(file(NAME)), { recursive: true })

    const outcome = await go()

    expect(outcome.experiment).toBe(`${NAME}-2`)
  })

  it('shouldStartNoOptimizerWhenTheChatsGaveTooFewCases', async () => {
    const { go, start } = await runSetup({ cases: 2 })

    await expect(go()).rejects.toThrow(`${NAME} has 2 of the 3 cases an optimization needs`)
    expect(start).not.toHaveBeenCalled()
  })

  it('shouldPointAtTheLogWhenTheAgentSavedNoExperiment', async () => {
    const { go, start, log } = await runSetup({})

    await expect(go()).rejects.toThrow(`the chats gave no experiment · the agent's reasons are in ${log}`)
    expect(start).not.toHaveBeenCalled()
  })

  it('shouldGiveTheExitCodeWhenTheAgentFailedBeforeItSavedAnything', async () => {
    const { go, log } = await runSetup({ code: 1 })

    await expect(go()).rejects.toThrow(`the agent that makes the experiment stopped with code 1 · see ${log}`)
  })
})

const PROGRAM = fileURLToPath(new URL('../../../fixtures/auto-optimize-worker.mjs', import.meta.url))

const workerSetup = async () => {
  const root = await temporaryDirectory()
  const workspace = workspaceIn(root)
  const log = join(root, 'strands-dev', 'tmp', '.state', 'auto-optimize', 'history.log')
  const worker = autoOptimizeWorker(() => [process.execPath, PROGRAM])
  return { root, workspace, log, worker }
}

describe('the process that auto-optimize works in', () => {
  it('shouldRunTheAgentOfTheWorkspaceOnOneRequestWithoutASessionOrMemory', () => {
    const workspace = workspaceIn('/w')

    // Its work must not be saved as a chat: the next experiment would be made from it.
    expect(autoOptimizeWorkerArguments(workspace)).toEqual([
      'dev',
      '--workspace',
      expect.stringMatching(/strands-dev$/u),
      '--print',
      '--session',
      'off',
      '--memory',
      'off',
    ])
  })

  it.each([
    [
      ['/repo/strands-cli/bin/strands.js', '/usr/bin/node', []],
      ['/usr/bin/node', '/repo/strands-cli/bin/strands.js'],
    ],
    [
      ['/repo/strands-cli/src/main.ts', '/usr/bin/node', ['--import', 'tsx']],
      ['/usr/bin/node', '--import', 'tsx', '/repo/strands-cli/src/main.ts'],
    ],
    // An installed strands is a link without an extension, and the runtime still needs it.
    [
      ['/opt/homebrew/bin/strands', '/usr/bin/node', []],
      ['/usr/bin/node', '/opt/homebrew/bin/strands'],
    ],
    [['/usr/local/bin/strands', '/usr/local/bin/strands', []], ['/usr/local/bin/strands']],
    [[undefined, '/usr/local/bin/strands', []], ['/usr/local/bin/strands']],
  ] as const)('shouldStartTheSameStrandsThatIsRunning %j', ([entry, runtime, flags], command) => {
    expect(strandsCommandOf(entry, runtime, flags)).toEqual(command)
  })

  it('shouldGiveTheRequestOnStandardInputAndWriteAllItPrintsToTheLog', async () => {
    const { root, workspace, log, worker } = await workerSetup()

    const exit = await worker({ workspace, prompt: 'exit 0', log, signal: new AbortController().signal })

    const printed = await readFile(log, 'utf8')
    expect(exit).toEqual({ code: 0 })
    expect(printed).toContain('request: exit 0')
    expect(printed).toContain(`arguments: ${JSON.stringify(autoOptimizeWorkerArguments(workspace))}`)
    expect(printed).toContain(`cwd: ${await realpath(root)}`)
    // The strands dev that starts it has the project open, so the agent must not install or build it again.
    expect(printed).toContain('prepared: 1')
  })

  it('shouldGiveTheExitCodeOfAnAgentThatFailed', async () => {
    const { workspace, log, worker } = await workerSetup()

    const exit = await worker({ workspace, prompt: 'exit 3', log, signal: new AbortController().signal })

    expect(exit).toEqual({ code: 3 })
  })

  it('shouldStopTheAgentWhenTheSignalAborts', async () => {
    const { root, workspace, log, worker } = await workerSetup()
    const started = join(root, 'started')
    const stop = new AbortController()

    const exit = worker({ workspace, prompt: `wait ${started}`, log, signal: stop.signal })
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000 })
    stop.abort()

    expect((await exit).code).not.toBe(0)
  })

  it('shouldNotLeaveItsListenersBehindWhenTheAgentEnds', async () => {
    const { workspace, log, worker } = await workerSetup()
    const before = process.listenerCount('exit')

    await worker({ workspace, prompt: 'exit 0', log, signal: new AbortController().signal })

    expect(process.listenerCount('exit')).toBe(before)
  })
})
