import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import {
  autoOptimizeJobs,
  autoOptimizeRun,
  AUTO_OPTIMIZE_FLAG_EXAMPLES,
  autoOptimizeStarted,
  autoOptimizeStatusJobs,
  autoOptimizeWorker,
  autoOptimizeWorkerArguments,
  strandsCommandOf,
  EvalsAutoOptimize,
  type AutoOptimizeOutcome,
  type AutoOptimizeRun,
  type AutoOptimizeWorker,
  type AutoOptimizeWorkerRequest,
} from '../../../../src/dev/evals/sessions/auto-optimize.js'
import { optimizeFlagSettings } from '../../../../src/dev/evals/chat/background-flags.js'
import type { EvalsSessionHost } from '../../../../src/dev/evals/host.js'
import type { AutoOptimizePart } from '../../../../src/dev/evals/sessions/auto-optimize-recipe.js'
import type { UnattendedConversion, UsedChatMessages } from '../../../../src/dev/evals/sessions/session-converter.js'
import type { DevChatCommandContext } from '../../../../src/ui/chat/types.js'
import type { DevWorkspace } from '../../../../src/dev/workspace.js'
import { temporaryDirectory } from '../../../fixtures/tempdir.js'

const workspaceIn = (root: string): DevWorkspace => ({
  directory: join(root, 'strands-dev'),
  root,
  entrypoint: join(root, 'agent.ts'),
  config: { version: 1, name: 'desk', language: 'typescript', entrypoint: 'agent.ts', origin: { kind: 'discovered' } },
})

const MADE: AutoOptimizeOutcome = {
  experiment: 'chat-history',
  cases: 5,
  chats: 2,
  used: { '20261123t140000z-a/agent/agent': 6 },
  experimentTokens: 41_000,
  cost: { rollouts: 340, tokens: { low: 1_200_000, high: 1_800_000 } },
  recipe: true,
}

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
        building(MADE.experiment, '/w/strands-dev/tmp/.state/auto-optimize/chat-history-20261123-1502.log')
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
  it('shouldStartItsWorkInTheBackgroundWhenThatManyChatTurnsHavePassed', async () => {
    const { auto, run, turns } = await counting(5)

    await turns('one', 'two', 'three', 'four')
    const before = [run.mock.calls.length, await auto.status()]
    await turns('five')

    expect(before).toEqual([0, { everyTurns: 5, turnsSince: 4 }])
    expect(run).toHaveBeenCalledOnce()
  })

  it('shouldTellTheChatOnlyOneNoticeThatItUpdates', async () => {
    const { state, works, turns, ended } = await counting(5)

    await turns(...FIVE)
    const whileItWorks = state.chat.notices.map((notice) => ({ ...notice }))
    works[0]!.end()
    await ended()

    expect(whileItWorks).toEqual([
      {
        status: 'running',
        text: 'auto-optimize 1/2 · 5 chat turns since the last one · making the experiment from your new chats in the background',
      },
    ])
    expect(state.chat.notices).toEqual([
      {
        status: 'delivered',
        text: 'auto-optimize 1/2 done · chat-history (5 cases from 2 chats, 41k tokens) · 2/2 optimizing now · up to 340 rollouts · est. 1.2M–1.8M tokens · paid · agent unchanged so far',
      },
    ])
  })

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
        building: 'chat-history',
        log: '/w/strands-dev/tmp/.state/auto-optimize/chat-history-20261123-1502.log',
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

  it('shouldStartNoSecondWorkWhileOneGoes', async () => {
    const { run, works, turns, ended } = await counting(5)

    await turns(...FIVE, ...FIVE)
    const whileItWorks = run.mock.calls.length
    works[0]!.end()
    await ended()
    await turns(...FIVE)

    expect(whileItWorks).toBe(1)
    expect(run).toHaveBeenCalledTimes(2)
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
    expect(stopped).toBe('chat-history')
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

  it('shouldTellTheChatThatAReloadOpenedOfTheWorkThatGoesAndOfItsEnd', async () => {
    const { auto, state, works, turns, ended } = await counting(5)
    await turns(...FIVE)
    const reloaded = chat()

    state.chat = reloaded
    auto.reannounce()
    const whileItWorks = reloaded.notices.map(({ status }) => status)
    works[0]!.end()
    await ended()

    expect(whileItWorks).toEqual(['running'])
    expect(reloaded.notices).toEqual([
      {
        status: 'delivered',
        text: 'auto-optimize 1/2 done · chat-history (5 cases from 2 chats, 41k tokens) · 2/2 optimizing now · up to 340 rollouts · est. 1.2M–1.8M tokens · paid · agent unchanged so far',
      },
    ])
  })

  it('shouldCountWhatTheDeveloperSaidToTheAgentAndNotTheCommands', async () => {
    const { auto, run, turns } = await counting(5)

    await turns('/experiment', '/optimize refunds', '!ls', '$deploy', '  ', 'what does this agent do?')

    expect(await auto.status()).toEqual({ everyTurns: 5, turnsSince: 1 })
    expect(run).not.toHaveBeenCalled()
  })

  it('shouldNotCountTheTurnsOfASlashCommandWorkflowThatCallTheDevTools', async () => {
    const { auto, run } = await counting(5)

    for (const tools of [['strands_dev_single_select'], ['strands_dev_run_background', 'bash']])
      await auto.turnEnded({ prompt: 'approve', tools }, run)
    await auto.turnEnded({ prompt: 'what is the refund window?', tools: ['lookup_order'] }, run)

    expect(await auto.status()).toMatchObject({ turnsSince: 1 })
  })

  it('shouldCountNothingAndWriteNothingWhileItIsOff', async () => {
    const { auto, run, turns, file } = await counting(0)

    await turns(...FIVE, ...FIVE)

    expect(run).not.toHaveBeenCalled()
    expect(await auto.status()).toEqual({ everyTurns: 0, turnsSince: 0 })
    expect(existsSync(file)).toBe(false)
  })

  it('shouldNotCountTheTurnThatSetTheCadence', async () => {
    const { auto, state, run, turns, file } = await counting(0)

    state.every = 5
    await turns('optimize every 5 turns from my history')
    const afterTheTurnThatSetIt = await auto.status()
    const saved = JSON.parse(await readFile(file, 'utf8')) as unknown
    await turns('one', 'two', 'three', 'four')
    const beforeTheFifth = run.mock.calls.length
    await turns('five')

    // The agent tells the developer that the first run comes 5 turns from now, so the turn that set it is not one.
    expect(afterTheTurnThatSetIt).toEqual({ everyTurns: 5, turnsSince: 0 })
    expect(saved).toEqual({ every: 5 })
    expect(beforeTheFifth).toBe(0)
    expect(run).toHaveBeenCalledOnce()
  })

  it('shouldStartFromNoTurnsWhenItIsTurnedOnAgain', async () => {
    const { auto, state, run, turns } = await counting(5)
    await turns('one', 'two', 'three')

    state.every = 0
    await turns('turn it off')
    state.every = 5
    await turns('turn it on again', 'five', 'six')

    expect(await auto.status()).toEqual({ everyTurns: 5, turnsSince: 2 })
    expect(run).not.toHaveBeenCalled()
  })

  it('shouldCountFromNoTurnsWhenStrandsDevOpensAgain', async () => {
    const first = await counting(5)
    await first.turns('one', 'two', 'three', 'four')

    // The first turn after it opens is counted, and it is the first of five: the four before it are not.
    const again = await counting(5, first.root)
    await again.turns('one')
    const afterOneTurn = [again.run.mock.calls.length, await again.auto.status()]
    await again.turns('two', 'three', 'four')
    const beforeTheFifth = again.run.mock.calls.length
    await again.turns('five')

    expect(afterOneTurn).toEqual([0, { everyTurns: 5, turnsSince: 1 }])
    expect(beforeTheFifth).toBe(0)
    expect(again.run).toHaveBeenCalledOnce()
    expect(first.run).not.toHaveBeenCalled()
  })

  it('shouldNotCountTheTurnsThatWereSavedBeforeTheCountBelongedToOneStrandsDev', async () => {
    const first = await counting(5)
    await writeFile(first.file, '{"turns":4,"every":5}\n')

    const again = await counting(5, first.root)
    await again.turns('one')

    expect(again.run).not.toHaveBeenCalled()
    expect(await again.auto.status()).toEqual({ everyTurns: 5, turnsSince: 1 })
  })

  it('shouldGiveTheRunTheChatMessagesThatEarlierRunsUsedWhenItIsDue', async () => {
    const first = await counting(5)
    await writeFile(first.file, '{"every":5,"used":{"c1/agent/agent":8,"bad":-1,"also-bad":"x"}}\n')

    const again = await counting(5, first.root)
    await again.turns(...FIVE)

    expect(again.run).toHaveBeenCalledOnce()
    expect(again.run.mock.calls[0]![0].used).toEqual({ 'c1/agent/agent': 8 })
  })

  it('shouldSaveWhereTheNextRunStartsOnlyWhenTheOptimizationStarted', async () => {
    const { works, turns, ended, file } = await counting(5)

    await turns(...FIVE)
    works[0]!.fail(new Error('chat-history has 2 of the 3 cases an optimization needs'))
    await ended()
    const afterAFailure = JSON.parse(await readFile(file, 'utf8'))
    await turns(...FIVE)
    works[1]!.end()
    await ended()

    expect(afterAFailure).toEqual({ every: 5 })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ every: 5, used: MADE.used })
  })

  it('shouldSayThatTheOptimizationStartedButItsChatsMayBeUsedAgainWhenTheirCountCannotBeSaved', async () => {
    const { state, works, turns, ended, file } = await counting(5)

    await turns(...FIVE)
    await rm(file, { force: true })
    await mkdir(file, { recursive: true })
    works[0]!.end()
    await ended()

    expect(state.chat.notices).toEqual([
      {
        status: 'error',
        text: expect.stringMatching(
          /^auto-optimize 1\/2 done · chat-history .* · could not save where the next run starts: /u
        ),
      },
    ])
  })

  it('shouldStartOnEveryChatAtOnceWhenTheDeveloperAskedForTheirPastChatsToo', async () => {
    const { auto, state, run, works, turns, ended } = await counting(5)
    await turns('one', 'two')

    const started = await auto.startNow(run)
    const whileItWorks = state.chat.notices.map((notice) => ({ ...notice }))
    works[0]!.end()
    await ended()

    expect(started).toBe(true)
    expect(run.mock.calls[0]![0].used).toEqual({})
    expect(whileItWorks).toEqual([
      {
        status: 'running',
        text: 'auto-optimize 1/2 · all your past chats · making the experiment from them in the background',
      },
    ])
    // The schedule starts after the backfill: its turns are counted from its end.
    expect(await auto.status()).toEqual({ everyTurns: 5, turnsSince: 0 })
  })

  it('shouldNotStartOnThePastChatsWhileOtherWorkIsInTheWay', async () => {
    const { auto, state, run, turns } = await counting(5)
    await turns(...FIVE)

    const whileItsOwnGoes = await auto.startNow(run)
    state.busy = true
    const whileAnotherRuns = await auto.startNow(run)

    expect([whileItsOwnGoes, whileAnotherRuns]).toEqual([false, false])
    expect(run).toHaveBeenCalledOnce()
  })

  it('shouldCountTheChatsSoFarAsUsedWhenTheDeveloperDidNotWantTheirPastChats', async () => {
    const { auto, run, turns, file } = await counting(5)

    await auto.markUsed({ 'c1/agent/agent': 12 })
    await turns(...FIVE)

    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ used: { 'c1/agent/agent': 12 } })
    expect(run.mock.calls[0]![0].used).toEqual({ 'c1/agent/agent': 12 })
  })

  it('shouldSaveTheRecipeInTheStrandsDevFolderOfTheWorkspaceAndReadIt', async () => {
    const { auto, root } = await counting(5)

    await auto.saveRecipe(['--max-iterations', '1'], () => undefined)

    expect(JSON.parse(await readFile(join(root, 'strands-dev', 'auto-optimize.json'), 'utf8'))).toMatchObject({
      flags: ['--max-iterations', '1'],
    })
    expect(await auto.recipe()).toMatchObject({ version: 1, flags: ['--max-iterations', '1'] })
  })

  it('shouldCountEveryChatSoFarAsUsedWhenThePastChatsAreSkipped', async () => {
    const { auto, run, turns, root } = await counting(5)
    const stageNewChats = vi.fn(async (_used: UsedChatMessages, staging: string) => {
      await mkdir(staging, { recursive: true })
      return { chats: 7, prompts: 9, used: { 'c1/agent/agent': 30 } }
    })

    const skipped = await auto.skipPastChats({ stageNewChats })
    await turns(...FIVE)

    expect(skipped).toBe(7)
    expect(stageNewChats.mock.calls[0]![0]).toEqual({})
    expect(existsSync(stageNewChats.mock.calls[0]![1])).toBe(false)
    expect(stageNewChats.mock.calls[0]![1]).toBe(join(root, 'strands-dev', 'tmp', '.state', 'auto-optimize', 'skipped'))
    expect(run.mock.calls[0]![0].used).toEqual({ 'c1/agent/agent': 30 })
  })

  it('shouldDraftChatHistoryWithACaseForEachNewPromptSoItsOptimizationCanBePlannedBeforeTheFirstRun', async () => {
    const { auto, root } = await counting(5)
    await auto.markUsed({ 'c1/agent/agent': 4 })
    const countNewPrompts = vi.fn(async (_used: UsedChatMessages) => 8)

    const draft = await auto.draftExperiment({ countNewPrompts })

    const path = join(root, 'strands-dev', 'tmp', '.state', 'auto-optimize', 'draft', 'chat-history.json')
    expect(countNewPrompts).toHaveBeenCalledExactlyOnceWith({ 'c1/agent/agent': 4 })
    expect(draft).toEqual({ name: 'chat-history', path, caseCount: 8 })
    const document = JSON.parse(await readFile(path, 'utf8'))
    expect(document.cases).toHaveLength(8)
    expect(document.evaluators).toEqual([{ evaluator_type: 'OutputEvaluator' }])
    // A draft is not a saved experiment: nothing lists or runs it.
    expect(existsSync(join(root, 'strands-dev', 'experiments', 'chat-history'))).toBe(false)
  })

  it.each([
    [0, 3],
    [2, 3],
    [500, 50],
  ])('shouldDraftAtLeastTheCasesAnOptimizationNeedsAndNoMoreThan50 %s', async (prompts, cases) => {
    const { auto } = await counting(5)

    const draft = await auto.draftExperiment({ countNewPrompts: async () => prompts })

    expect(draft.caseCount).toBe(cases)
  })

  it('shouldCountThePromptsThatWaitForTheNextRunFromWhereTheLastOneStopped', async () => {
    const { auto } = await counting(5)
    await auto.markUsed({ 'c1/agent/agent': 6 })
    const countNewPrompts = vi.fn(async (_used: UsedChatMessages) => 13)

    expect(await auto.newPromptsWaiting({ countNewPrompts })).toBe(13)
    expect(countNewPrompts).toHaveBeenCalledExactlyOnceWith({ 'c1/agent/agent': 6 })
  })

  it('shouldWaitWhileAnOptimizationRunsOrItsEditsWaitAndThenStart', async () => {
    const { auto, state, run, turns } = await counting(5)
    state.busy = true

    await turns(...FIVE, 'six')
    const whileBusy = [run.mock.calls.length, (await auto.status()).turnsSince]
    state.busy = false
    // The run is due already, so the end of any turn starts it, also one that is not counted.
    await turns('/experiment refunds')

    expect(whileBusy).toEqual([0, 6])
    expect(run).toHaveBeenCalledOnce()
  })

  it('shouldStartTheCountAgainWhenTheCadenceChangesAndStartNoRunWithTheTurnsOfTheOldOne', async () => {
    const { auto, state, run, turns } = await counting(20)
    await turns(...FIVE, 'six')

    state.every = 5
    // Six turns are more than the new five, but they were counted towards a run every twenty.
    const reported = await auto.status()
    await turns('make it every 5')
    const afterTheChange = [run.mock.calls.length, await auto.status()]
    await turns(...FIVE)

    expect(reported).toEqual({ everyTurns: 5, turnsSince: 0 })
    expect(afterTheChange).toEqual([0, { everyTurns: 5, turnsSince: 0 }])
    expect(run).toHaveBeenCalledOnce()
  })

  it('shouldStartTheCountAgainWhenTheSavedCountNamesNoCadence', async () => {
    const first = await counting(5)
    await first.turns('one', 'two', 'three')
    await writeFile(first.file, '{"turns":4}\n')

    const again = await counting(5, first.root)
    await again.turns('four')

    expect(again.run).not.toHaveBeenCalled()
    expect(await again.auto.status()).toEqual({ everyTurns: 5, turnsSince: 0 })
  })

  it('shouldStartOneWorkWhenTwoTurnsEndTogether', async () => {
    const { auto, run, turns } = await counting(5)
    await turns('one', 'two', 'three', 'four')

    await Promise.all([auto.turnEnded({ prompt: 'five' }, run), auto.turnEnded({ prompt: 'six' }, run)])

    expect(run).toHaveBeenCalledOnce()
  })
})

const NOW = new Date(2026, 10, 23, 15, 2)
const NAME = 'chat-history'
const STAMP = '20261123-1502'
const USED = { '20261123t140000z-a/agent/agent': 4 }
const COST = { rollouts: 340, tokens: { low: 1_200_000, high: 1_800_000 } }

const experimentWith = (cases: number): string =>
  JSON.stringify({
    cases: Array.from({ length: cases }, (_, index) => ({ name: `c${index}`, input: 'hi', expected_assertion: 'ok' })),
    evaluators: [{ evaluator_type: 'OutputEvaluator' }],
  })

interface Made {
  readonly cases?: number
  readonly code?: number
  readonly chats?: number
  readonly tokens?: number
  readonly flags?: readonly string[]
  readonly decide?: readonly AutoOptimizePart[]
  /** What the agent writes for the parts it decides; a string is written as it is. */
  readonly decision?: object | string
  /** What it writes on each later run, when strands dev asks it to fix the decision. */
  readonly fixes?: readonly (object | string)[]
  readonly fixTokens?: number
}

/** The background work with an agent that the test plays: it saves the cases it is told to, or none. */
const runSetup = async (made: Made = { cases: 5 }) => {
  const root = await temporaryDirectory()
  const workspace = workspaceIn(root)
  const file = join(root, 'strands-dev', 'experiments', NAME, `${NAME}.json`)
  const state = join(root, 'strands-dev', 'tmp', '.state', 'auto-optimize')
  const log = join(state, `${NAME}-${STAMP}.log`)
  const usage = join(state, `${NAME}-${STAMP}.usage.json`)
  const staging = join(state, 'chats')
  const order: string[] = []
  const requests: AutoOptimizeWorkerRequest[] = []
  const worker = vi.fn<AutoOptimizeWorker>(async (request) => {
    order.push('agent')
    requests.push(request)
    if (made.cases !== undefined && !request.prompt.includes('strands dev refused what you decided')) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, experimentWith(made.cases))
    }
    if (made.tokens !== undefined && !request.prompt.includes('strands dev refused what you decided'))
      await writeFile(request.usage, JSON.stringify({ totalTokens: made.tokens }))
    const decisionFile = /write (\S+\.decided\.json) as JSON/u.exec(request.prompt)?.[1]
    const fix = request.prompt.includes('strands dev refused what you decided')
    const fixesSoFar = requests.filter(({ prompt }) => prompt.includes('strands dev refused what you decided')).length
    const written = fix ? made.fixes?.[fixesSoFar - 1] : made.decision
    if (fix && made.fixTokens !== undefined)
      await writeFile(request.usage, JSON.stringify({ totalTokens: made.fixTokens }))
    if (decisionFile && written !== undefined)
      await writeFile(decisionFile, typeof written === 'string' ? written : JSON.stringify(written))
    return { code: made.code ?? 0 }
  })
  const unattendedConverter = vi.fn(async ({ name }: UnattendedConversion) => `the skill: save it as ${name}`)
  const stageNewChats = vi.fn(async (_used: UsedChatMessages, _staging: string) => ({
    chats: made.chats ?? 2,
    prompts: 4,
    used: USED,
  }))
  const start = vi.fn(async (_experiment: string, _flags: readonly string[], _tokens?: number) => {
    order.push('optimizer')
    return COST
  })
  const idle = vi.fn(async (): Promise<void> => {
    order.push('idle')
  })
  const building = vi.fn()
  const stop = new AbortController()
  const run = autoOptimizeRun({
    workspace,
    history: { unattendedConverter, stageNewChats },
    start,
    recipe: async () =>
      made.flags
        ? {
            version: 1,
            flags: made.flags,
            ...(made.decide ? { decide: made.decide } : {}),
            approvedAt: '2026-11-23T15:00:00.000Z',
          }
        : undefined,
    knobs: async () => [
      { key: 'instructions', label: 'Instructions', kind: 'text' },
      { key: 'tools', label: 'Tools', kind: 'switches' },
      { key: 'model', label: 'Model', kind: 'models' },
    ],
    worker,
    now: () => NOW,
  })
  const go = (used: UsedChatMessages = {}) => run({ signal: stop.signal, used, building, idle })
  return {
    file,
    log,
    usage,
    staging,
    worker,
    requests,
    unattendedConverter,
    stageNewChats,
    start,
    idle,
    building,
    stop,
    order,
    go,
  }
}

describe('what is on, below the chat input', () => {
  it.each([
    [{ every: 20, turns: 13, autoApply: true }, 'auto-optimize every 20 turns · 7 to go · auto-apply on'],
    [{ every: 1, turns: 0, autoApply: false }, 'auto-optimize every turn · 1 to go · auto-apply off'],
    [
      { every: 5, turns: 5, autoApply: false },
      'auto-optimize every 5 turns · due, waits for the run before it · auto-apply off',
    ],
    [{ every: 0, turns: 0, autoApply: true }, 'auto-apply optimization results on'],
  ])('shouldSayWhatIsOnWhenItIs %j', (standing, label) => {
    expect(autoOptimizeStatusJobs({ standing })).toEqual([
      { id: 'auto-optimize-status', label, standing: true, tip: 'ask your agent to manage this' },
    ])
  })

  it('shouldShowNothingWhenBothAreOffOrWhileItsWorkGoes', () => {
    expect(autoOptimizeStatusJobs({ standing: { every: 0, turns: 0, autoApply: false } })).toEqual([])
    expect(autoOptimizeStatusJobs({})).toEqual([])
    expect(
      autoOptimizeStatusJobs({ standing: { every: 5, turns: 2, autoApply: false }, building: 'chat-history' })
    ).toEqual([])
  })

  it('shouldCountDownWithEachTurnAndStartAgainWhenTheWorkEnds', async () => {
    const { auto, works, turns, ended } = await counting(5)
    const label = (): string | undefined => autoOptimizeStatusJobs(auto.snapshot())[0]?.label

    await turns('one', 'two')
    const afterTwo = label()
    await turns('three', 'four', 'five')
    const whileItWorks = label()
    works[0]!.end()
    await ended()

    expect(afterTwo).toBe('auto-optimize every 5 turns · 3 to go · auto-apply off')
    expect(whileItWorks).toBeUndefined()
    expect(label()).toBe('auto-optimize every 5 turns · 5 to go · auto-apply off')
  })

  it('shouldShowTheNewStateOnceTheAgentChangedASetting', async () => {
    const { auto, state } = await counting(5)

    state.every = 0
    await auto.settingChanged()

    expect(autoOptimizeStatusJobs(auto.snapshot())).toEqual([])
  })
})

describe('what auto-optimize does in the background when it is due', () => {
  it('shouldHaveAnAgentMakeTheExperimentAndThenStartTheOptimizerItself', async () => {
    const { go, order, start } = await runSetup({ cases: 5, tokens: 41_000 })

    const outcome = await go()

    expect(outcome).toEqual({
      experiment: NAME,
      cases: 5,
      chats: 2,
      used: USED,
      experimentTokens: 41_000,
      cost: COST,
      recipe: false,
    })
    // The optimizer is started by strands dev and not by the agent: no model decides whether a paid run may begin.
    expect(order).toEqual(['agent', 'idle', 'optimizer'])
    expect(start).toHaveBeenCalledExactlyOnceWith(NAME, [], 41_000)
  })

  it('shouldStartTheOptimizerWithTheFlagsOfTheRecipeAndGiveTheAgentItsScoring', async () => {
    const flags = ['--tune', 'tools', '--objective', 'OutputEvaluator', '--constraint', 'tokens<=4000']
    const { go, start, unattendedConverter } = await runSetup({ cases: 5, flags })

    const outcome = await go()

    expect(outcome.recipe).toBe(true)
    expect(start).toHaveBeenCalledExactlyOnceWith(NAME, flags, undefined)
    expect(unattendedConverter).toHaveBeenCalledWith(
      expect.objectContaining({ scoring: 'OutputEvaluator; tokens<=4000' })
    )
  })

  it('shouldLetTheAgentPickThePartsItDecidesAndStartWithThemBesideTheFixedFlags', async () => {
    const { go, start, requests } = await runSetup({
      cases: 5,
      flags: ['--max-iterations', '1'],
      decide: ['knobs'],
      decision: { flags: ['--tune', 'tools'], reasons: { knobs: '4 of 9 new chats failed on the refund lookup tool' } },
    })

    const outcome = await go()

    expect(requests[0]!.prompt).toContain('Decide: the developer lets you decide the knobs of this optimization.')
    expect(requests[0]!.prompt).toContain('instructions (Instructions), tools (Tools).')
    expect(requests[0]!.prompt).not.toContain('model (Model)')
    expect(start).toHaveBeenCalledExactlyOnceWith(NAME, ['--max-iterations', '1', '--tune', 'tools'], undefined)
    expect(outcome.decided).toEqual({
      flags: ['--tune', 'tools'],
      reasons: { knobs: '4 of 9 new chats failed on the refund lookup tool' },
    })
    expect(autoOptimizeStarted(outcome)).toContain(
      'your agent picked --tune tools · 4 of 9 new chats failed on the refund lookup tool'
    )
  })

  it.each([
    ['wrote no decision', undefined, 'the agent decided nothing for this run'],
    ['wrote no JSON', '{', 'the agent decided nothing for this run'],
    ['wrote no list of flags', { reasons: {} }, 'the agent wrote no list of flags for this run'],
    ['set a part the recipe fixes', { flags: ['--objective', 'Maximize(OutputEvaluator)'] }, 'which the recipe fixes'],
  ])('shouldStartNothingAndKeepTheLastCasesWhenTheAgent%s', async (_case, decision, message) => {
    const { go, start, file } = await runSetup({
      cases: 5,
      flags: [],
      decide: ['knobs'],
      ...(decision === undefined ? {} : { decision }),
    })
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, experimentWith(9))

    await expect(go()).rejects.toThrow(message)

    expect(start).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(file, 'utf8')).cases).toHaveLength(9)
  })

  it.each(Object.entries(AUTO_OPTIMIZE_FLAG_EXAMPLES))(
    'shouldShowTheAgentFlagsOfThe%sThatTheOptimizerTakes',
    (_part, flags) => {
      expect(() => optimizeFlagSettings(flags)).not.toThrow()
    }
  )

  it('shouldShowTheAgentTheObjectiveAsTheFlagParserReadsIt', async () => {
    const { go, requests } = await runSetup({
      cases: 5,
      flags: [],
      decide: ['objective', 'constraints'],
      decision: { flags: [...AUTO_OPTIMIZE_FLAG_EXAMPLES.objective, ...AUTO_OPTIMIZE_FLAG_EXAMPLES.constraints] },
    })

    await go()

    expect(requests[0]!.prompt).toContain('--objective maximize:METRIC or --objective minimize:METRIC:scale=NUMBER')
    expect(requests[0]!.prompt).toContain('Not Maximize(...): that form is refused.')
    expect(requests[0]!.prompt).not.toContain('such as Maximize(OutputEvaluator)')
  })

  it('shouldTellTheAgentWhyTheOptimizerRefusedItsFlagsAndStartWithTheFixedOnes', async () => {
    const { go, start, requests, worker } = await runSetup({
      cases: 5,
      flags: [],
      decide: ['objective'],
      decision: { flags: ['--objective', 'Maximize(OutputEvaluator)'] },
      fixes: [{ flags: ['--objective', 'maximize:OutputEvaluator'], reasons: { objective: 'answers were wrong' } }],
    })
    start.mockRejectedValueOnce(new Error('--objective Maximize(OutputEvaluator) must look like maximize:METRIC.'))

    const outcome = await go()

    expect(worker).toHaveBeenCalledTimes(2)
    expect(requests[1]!.prompt).toContain(
      'strands dev refused what you decided in ' +
        join(dirname(requests[1]!.log), 'chat-history-20261123-1502.decided.json') +
        ': --objective Maximize(OutputEvaluator) must look like maximize:METRIC.'
    )
    expect(requests[1]!.prompt).toContain('The experiment is saved: do not change it')
    expect(requests[1]!.usage).toMatch(/chat-history-20261123-1502\.fix-1\.usage\.json$/u)
    expect(start.mock.calls.map(([, flags]) => flags)).toEqual([
      ['--objective', 'Maximize(OutputEvaluator)'],
      ['--objective', 'maximize:OutputEvaluator'],
    ])
    expect(outcome.decided).toMatchObject({ flags: ['--objective', 'maximize:OutputEvaluator'], fixes: 1 })
    expect(autoOptimizeStarted(outcome)).toContain('· fixed after 1 refusal')
  })

  it('shouldAskTheAgentAgainWhenItWroteNoDecision', async () => {
    const { go, start, worker } = await runSetup({
      cases: 5,
      flags: [],
      decide: ['knobs'],
      fixes: [{ flags: ['--tune', 'tools'] }],
    })

    const outcome = await go()

    expect(worker).toHaveBeenCalledTimes(2)
    expect(start.mock.calls[0]![1]).toEqual(['--tune', 'tools'])
    expect(outcome.decided?.fixes).toBe(1)
  })

  it('shouldStopAfterTwoFixesAndSayHowOftenTheOptimizerRefused', async () => {
    const wrong = { flags: ['--objective', 'Maximize(OutputEvaluator)'] }
    const { go, start, worker } = await runSetup({
      cases: 5,
      flags: [],
      decide: ['objective'],
      decision: wrong,
      fixes: [wrong, wrong],
    })
    start.mockRejectedValue(new Error('--objective Maximize(OutputEvaluator) must look like maximize:METRIC.'))

    await expect(go()).rejects.toThrow(
      'your agent picked flags that the optimizer refused 3 times: --objective Maximize(OutputEvaluator) must look like maximize:METRIC.'
    )
    expect(worker).toHaveBeenCalledTimes(3)
  })

  it('shouldCountTheTokensOfTheFixesWithThoseOfTheExperiment', async () => {
    const { go, start } = await runSetup({
      cases: 5,
      tokens: 10_000,
      fixTokens: 2_000,
      flags: [],
      decide: ['knobs'],
      fixes: [{ flags: ['--tune', 'tools'] }],
    })

    const outcome = await go()

    expect(outcome.experimentTokens).toBe(12_000)
    expect(start.mock.calls[0]![2]).toBe(12_000)
  })

  it('shouldGiveTheAgentNoDecisionToMakeWhenTheRecipeFixesEveryPart', async () => {
    const { go, requests } = await runSetup({ cases: 5, flags: ['--tune', 'tools'] })

    await go()

    expect(requests[0]!.prompt).not.toContain('Decide:')
  })

  it('shouldGiveTheAgentOnlyTheChatsSinceTheLastRunWhenItStarts', async () => {
    const { go, requests, unattendedConverter, stageNewChats, staging, log, usage } = await runSetup()
    const used = { '20261123t140000z-a/agent/agent': 2 }

    await go(used)

    expect(stageNewChats).toHaveBeenCalledExactlyOnceWith(used, staging)
    expect(unattendedConverter).toHaveBeenCalledExactlyOnceWith({ name: NAME, fewestCases: 3, chats: staging })
    expect(requests[0]!.prompt).toContain('strands dev runs you in the background')
    expect(requests[0]!.prompt).toContain('strands dev starts the optimization itself')
    expect(requests[0]!.prompt.endsWith(`the skill: save it as ${NAME}`)).toBe(true)
    expect(requests[0]!).toMatchObject({ log, usage })
  })

  it('shouldStartNoAgentWhenNoChatHasNewTurns', async () => {
    const { go, worker, start } = await runSetup({ cases: 5, chats: 0 })

    await expect(go({ 'x/agent/agent': 2 })).rejects.toThrow('no new chats since the last run')
    expect(worker).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('shouldNameTheExperimentAndItsLogBeforeTheAgentStarts', async () => {
    const { go, building, worker, log } = await runSetup()

    await go()

    expect(building).toHaveBeenCalledExactlyOnceWith(NAME, log)
    expect(building.mock.invocationCallOrder[0]).toBeLessThan(worker.mock.invocationCallOrder[0]!)
  })

  it('shouldReplaceTheCasesOfTheLastRunWithThoseOfTheNewChats', async () => {
    const { go, file } = await runSetup({ cases: 4 })
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, experimentWith(9))

    const outcome = await go()

    expect(outcome.cases).toBe(4)
    expect(JSON.parse(await readFile(file, 'utf8')).cases).toHaveLength(4)
  })

  it.each([
    ['too few cases', { cases: 2 }],
    ['no file', {}],
    ['a failed agent', { code: 1 }],
  ])('shouldKeepTheCasesOfTheLastRunWhenTheNewChatsGave%s', async (_name, made) => {
    const { go, file } = await runSetup(made)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, experimentWith(9))

    await expect(go()).rejects.toThrow()

    expect(JSON.parse(await readFile(file, 'utf8')).cases).toHaveLength(9)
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

  it('shouldReadTheTokensOfTheAgentAsUnknownWhenItWroteNoUsage', async () => {
    const { go, usage } = await runSetup({ cases: 5 })
    await mkdir(dirname(usage), { recursive: true })
    await writeFile(usage, JSON.stringify({ totalTokens: 999 }))

    const outcome = await go()

    // A file of an earlier run in the same minute is not this run's usage.
    expect(outcome.experimentTokens).toBeUndefined()
  })

  it('shouldStartNoOptimizerWhenItWasStoppedWhileTheAgentWorked', async () => {
    const { go, stop, start, worker } = await runSetup()
    worker.mockImplementationOnce(async () => {
      stop.abort()
      return { code: 143 }
    })

    await expect(go()).rejects.toThrow()
    expect(start).not.toHaveBeenCalled()
  })

  it('shouldStartNoOptimizerWhenItWasTurnedOffWhileItWaitedForAnotherRun', async () => {
    const { go, idle, stop, start, file } = await runSetup()
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, experimentWith(9))
    idle.mockImplementationOnce(async () => stop.abort())

    await expect(go()).rejects.toThrow()

    expect(start).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(file, 'utf8')).cases).toHaveLength(9)
  })

  it('shouldWaitForAnOptimizationThatTheDeveloperStartedMeanwhileBeforeItStartsItsOwn', async () => {
    const { go, idle, start } = await runSetup()
    let free!: () => void
    idle.mockImplementationOnce(() => new Promise<void>((resolve) => (free = (): void => resolve())))

    const going = go()
    await vi.waitFor(() => expect(idle).toHaveBeenCalled())
    const whileTheOtherRuns = start.mock.calls.length
    free()
    await going

    expect(whileTheOtherRuns).toBe(0)
    expect(start).toHaveBeenCalledOnce()
  })
})

const USAGE = '/w/strands-dev/tmp/.state/auto-optimize/chat-history.usage.json'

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

    const exit = await worker({ workspace, prompt: 'exit 0', log, usage: USAGE, signal: new AbortController().signal })

    const printed = await readFile(log, 'utf8')
    expect(printed).toContain(`usage: ${USAGE}`)
    expect(exit).toEqual({ code: 0 })
    expect(printed).toContain('request: exit 0')
    expect(printed).toContain(`arguments: ${JSON.stringify(autoOptimizeWorkerArguments(workspace))}`)
    expect(printed).toContain(`cwd: ${await realpath(root)}`)
    // The strands dev that starts it has the project open, so the agent must not install or build it again.
    expect(printed).toContain('prepared: 1')
  })

  it('shouldGiveTheExitCodeOfAnAgentThatFailed', async () => {
    const { workspace, log, worker } = await workerSetup()

    const exit = await worker({ workspace, prompt: 'exit 3', log, usage: USAGE, signal: new AbortController().signal })

    expect(exit).toEqual({ code: 3 })
  })

  it('shouldStopTheAgentWhenTheSignalAborts', async () => {
    const { root, workspace, log, worker } = await workerSetup()
    const started = join(root, 'started')
    const stop = new AbortController()

    const exit = worker({ workspace, prompt: `wait ${started}`, log, usage: USAGE, signal: stop.signal })
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000 })
    stop.abort()

    expect((await exit).code).not.toBe(0)
  })

  it('shouldNotLeaveItsListenersBehindWhenTheAgentEnds', async () => {
    const { workspace, log, worker } = await workerSetup()
    const before = process.listenerCount('exit')

    await worker({ workspace, prompt: 'exit 0', log, usage: USAGE, signal: new AbortController().signal })

    expect(process.listenerCount('exit')).toBe(before)
  })
})
