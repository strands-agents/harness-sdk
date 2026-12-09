import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { errorMessage } from '../../../terminal/text.js'
import type { DevChatJob, DevChatNotice, DevChatTurnEnd } from '../../../ui/chat/types.js'
import { USAGE_FILE_VARIABLE } from '../../../usage.js'
import { isRecord } from '../../../values.js'
import { DEV_PROJECT_PREPARED } from '../../runtime.js'
import type { DevWorkspace } from '../../workspace.js'
import { stopEvalsProcessGroup, evalsWorkspaceDirectory } from '../runs/evals-process.js'
import { readEvalsExperimentFile } from '../runs/experiment.js'
import type { EvalsHost } from '../host.js'
import { evalsTokenText, Store } from '../jobs.js'
import { evalsExperimentFile, evalsStateFolder } from '../layout.js'
import type { ExperimentSummary, UsageRange } from '../model.js'
import { readEvalsKnobs } from '../tuning/knobs.js'
import { EVALS_USAGE_METRICS } from '../tuning/objective.js'
import { EVALS_BUDGET_MINIMUMS } from '../tuning/plan.js'
import {
  autoOptimizeDecidedFlags,
  readAutoOptimizeRecipe,
  writeAutoOptimizeRecipe,
  type AutoOptimizePart,
  type AutoOptimizeRecipe,
} from './auto-optimize-recipe.js'
import type { EvalsSessionHistory, UsedChatMessages } from './session-converter.js'

const STATE_FILE = 'auto-optimize.json'

/** With fewer cases the optimizer has nothing to train, validate, and test on. */
const FEWEST_CASES = 3
const DRAFT_MOST_CASES = 50
const DRAFT_EVALUATOR = 'OutputEvaluator'

const draftDocument = (cases: number): object => ({
  cases: Array.from({ length: cases }, (_, index) => ({
    name: `new-chat-${index + 1}`,
    input: 'A prompt of the chats since the last run.',
    expected_assertion: 'Made from the chats by each run.',
  })),
  evaluators: [{ evaluator_type: DRAFT_EVALUATOR }],
})
const OFF_CHECK_MS = 1000

export const AUTO_OPTIMIZE_JOB = 'auto-optimize'

/** What the background work shows of itself while it goes. */
interface AutoOptimizeActivity {
  /** The experiment that a background agent is making from the chats right now, once it has a name. */
  readonly building?: string
  /** Where that agent writes what it does. */
  readonly log?: string
  /** What is on, for the line below the chat input. */
  readonly standing?: AutoOptimizeStanding
}

interface AutoOptimizeStanding {
  readonly every: number
  readonly turns: number
  readonly autoApply: boolean
}

export interface AutoOptimizeStatus extends AutoOptimizeActivity {
  /** An optimization starts by itself every this many chat turns; 0 means it is off. */
  readonly everyTurns: number
  /** The chat turns counted since the last one it started, or since the cadence was set. */
  readonly turnsSince: number
}

interface Count {
  /** The chat turns of this strands dev. One that opens later starts from none. */
  readonly turns: number
  /**
   * The cadence the turns are counted under. A different cadence starts the count again. It is kept on disk, so
   * the first turn after strands dev opens is counted, and the turn that sets a cadence is not.
   */
  readonly every: number
  /** The messages of each chat that the last runs used. Kept on disk, so a run uses only the turns after them. */
  readonly used?: UsedChatMessages
}

/** What stands in the way of a run that is due, if anything. */
interface AutoOptimizeGate {
  /** An optimization is running, or the edits of a finished one wait for the developer's answer. */
  busy(): boolean
  /** Resolves once none is, and rejects when the signal aborts first. */
  idle(signal: AbortSignal): Promise<void>
}

export interface AutoOptimizeOutcome {
  readonly experiment: string
  readonly cases: number
  /** The chats that had turns since the last run. */
  readonly chats: number
  /** The messages of every chat once this run used them: where the next run starts. */
  readonly used: UsedChatMessages
  /** The tokens of the agent that made the experiment, when it reported them. */
  readonly experimentTokens?: number
  readonly cost: AutoOptimizeCost
  /** The run took the flags of a recipe, and not the defaults of its plan. */
  readonly recipe: boolean
  /** What the agent chose for the parts it decides, and why. */
  readonly decided?: AutoOptimizeDecision
}

export interface AutoOptimizeDecision {
  readonly flags: readonly string[]
  readonly reasons: Readonly<Partial<Record<AutoOptimizePart, string>>>
  /** How many times the agent fixed what strands dev refused. */
  readonly fixes?: number
}

/** A knob that the agent can pick, as the plan offers it. */
export interface AutoOptimizeKnobChoice {
  readonly key: string
  readonly label: string
  readonly kind: string
}

/**
 * Makes an experiment from the chats and starts an optimization on it, away from the developer's chat. It rejects
 * with the reason when there is nothing to optimize on.
 */
export type AutoOptimizeRun = (work: {
  readonly signal: AbortSignal
  /** The messages of the chats that earlier runs used. None makes the experiment from every chat. */
  readonly used: UsedChatMessages
  building(experiment: string, log: string): void
  /**
   * Resolves when no other optimization is in the way. One the developer started while the experiment was made
   * comes first, and its edits get their answer before the next run changes the agent again.
   */
  idle(): Promise<void>
}) => Promise<AutoOptimizeOutcome>

/**
 * A turn of the developer with the agent: not a command, and not a turn of a /experiment or /optimize workflow,
 * which calls the dev tools. Those make bad cases, so they bring no run nearer.
 */
const isChatTurn = ({ prompt, tools = [] }: DevChatTurnEnd): boolean =>
  prompt.trim() !== '' && !/^[!/$]/u.test(prompt.trimStart()) && !tools.some((tool) => tool.startsWith('strands_dev_'))

export const AUTO_OPTIMIZE_STATUS_JOB = 'auto-optimize-status'

const TIP = 'ask your agent to manage this'

const standingLabel = ({ every, turns, autoApply }: AutoOptimizeStanding): string | undefined => {
  const apply = `auto-apply ${autoApply ? 'on' : 'off'}`
  if (every === 0) return autoApply ? 'auto-apply optimization results on' : undefined
  const left = every - turns
  const due = left > 0 ? `${left} to go` : 'due, waits for the run before it'
  return `auto-optimize every ${every === 1 ? 'turn' : `${every} turns`} · ${due} · ${apply}`
}

/** What is on, while no work of auto-optimize goes: the work line says it then. */
export const autoOptimizeStatusJobs = ({ standing, building }: AutoOptimizeActivity): readonly DevChatJob[] => {
  const label = standing && !building ? standingLabel(standing) : undefined
  return label ? [{ id: AUTO_OPTIMIZE_STATUS_JOB, label, standing: true, tip: TIP }] : []
}

export const autoOptimizeJobs = ({ building }: AutoOptimizeActivity): readonly DevChatJob[] =>
  building ? [{ id: AUTO_OPTIMIZE_JOB, label: 'auto-optimize 1/2 · making the experiment from your chats' }] : []

const usedMessages = (saved: Record<string, unknown>): UsedChatMessages =>
  Object.fromEntries(
    Object.entries(saved).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isInteger(entry[1]) && entry[1] >= 0
    )
  )

const estimate = ({ rollouts, tokens }: AutoOptimizeCost): string =>
  [
    `up to ${rollouts} rollouts`,
    tokens ? `est. ${evalsTokenText(tokens.low)}–${evalsTokenText(tokens.high)} tokens` : 'no token estimate yet',
  ].join(' · ')

const REASON_LENGTH = 120

const decisionText = ({ flags, reasons, fixes }: AutoOptimizeDecision): string => {
  const why = Object.values(reasons)
    .map((reason) => (reason.length > REASON_LENGTH ? `${reason.slice(0, REASON_LENGTH - 1)}…` : reason))
    .join('; ')
  const fixed = fixes ? ` · fixed after ${fixes} ${fixes === 1 ? 'refusal' : 'refusals'}` : ''
  return `your agent picked ${flags.join(' ') || 'the defaults'}${why ? ` · ${why}` : ''}${fixed}`
}

/** The notice once the experiment is made: what it holds, what it cost, and what the optimization may cost. */
export const autoOptimizeStarted = ({
  experiment,
  cases,
  chats,
  experimentTokens,
  cost,
  recipe,
  decided,
}: AutoOptimizeOutcome): string => {
  const made = [`${cases} cases from ${chats} ${chats === 1 ? 'chat' : 'chats'}`]
  if (experimentTokens !== undefined) made.push(`${evalsTokenText(experimentTokens)} tokens`)
  return [
    `auto-optimize 1/2 done · ${experiment} (${made.join(', ')})`,
    '2/2 optimizing now',
    estimate(cost),
    ...(decided ? [decisionText(decided)] : []),
    ...(recipe ? [] : ['no recipe, using defaults']),
    'paid · agent unchanged so far',
  ].join(' · ')
}

/**
 * Counts the chat turns of a workspace and, every so many of them, has an experiment made from the chats and an
 * optimization started on it. None of that happens in the chat: the chat gets one notice, and the jobs line shows
 * the work. The turns are those of this strands dev: the ones of an earlier one are not counted, so a run never
 * starts a turn or two after strands dev opens.
 */
export class EvalsAutoOptimize extends Store<AutoOptimizeActivity> {
  private count: Count | undefined
  private work: Promise<void> = Promise.resolve()
  private running:
    | {
        readonly stop: AbortController
        readonly done: Promise<void>
        readonly began: string
        notice: DevChatNotice | undefined
      }
    | undefined

  constructor(
    private readonly host: EvalsHost,
    private readonly gate: AutoOptimizeGate
  ) {
    super({})
  }

  async status(): Promise<AutoOptimizeStatus> {
    await this.work
    const everyTurns = this.everyTurns()
    const { turns, every } = await this.counted()
    const { standing: _standing, ...activity } = this.snapshot()
    return { everyTurns, turnsSince: every === everyTurns ? turns : 0, ...activity }
  }

  /** Shows what is on below the chat input: the cadence, the turns to go, and auto-apply. */
  async refresh(): Promise<void> {
    const every = this.everyTurns()
    const counted = await this.counted()
    const autoApply = this.host().settings?.().autoAcceptOptimizationResults ?? false
    this.set({ ...this.snapshot(), standing: { every, turns: counted.every === every ? counted.turns : 0, autoApply } })
  }

  /** A turn of the developer's ended with a reply. One at a time, so two turns cannot both find the run due. */
  turnEnded(turn: DevChatTurnEnd, run: AutoOptimizeRun): Promise<void> {
    this.work = this.work.then(() => this.countTurn(turn, run)).catch(() => undefined)
    return this.work
  }

  everyTurns(): number {
    return this.host().settings?.().autoOptimize ?? 0
  }

  private async countTurn(turn: DevChatTurnEnd, run: AutoOptimizeRun): Promise<void> {
    const every = this.everyTurns()
    const counted = await this.counted()
    // Turned off: the agent that was at work for it stops too.
    if (every === 0) this.running?.stop.abort()
    // Off, or the cadence is not the one counted under: the count starts again after this turn. So the turn that
    // sets a cadence is not one of its turns, and a new cadence never starts a run with the turns of the old one.
    if (every === 0 || counted.every !== every) return this.remember({ ...counted, turns: 0, every })
    const turns = counted.turns + (isChatTurn(turn) ? 1 : 0)
    await this.remember({ ...counted, turns, every })
    // A run that is due waits for the run before it to be done with.
    if (turns < every || this.running || this.gate.busy()) return
    this.begin(`${turns} chat turns since the last one · making the experiment from your new chats`, run, counted.used)
  }

  /**
   * Starts the work now on every chat, as the developer asked when they set auto-optimize up. The count of turns
   * starts when it ends. Returns false when other work is in the way.
   */
  async startNow(run: AutoOptimizeRun): Promise<boolean> {
    await this.work
    if (this.running || this.gate.busy()) return false
    this.begin('all your past chats · making the experiment from them', run, {})
    return true
  }

  recipe(): Promise<AutoOptimizeRecipe | undefined> {
    return readAutoOptimizeRecipe(evalsWorkspaceDirectory(this.host().workspace))
  }

  saveRecipe(
    flags: readonly string[],
    validate: (flags: readonly string[]) => void,
    decide: readonly AutoOptimizePart[] = []
  ): Promise<AutoOptimizeRecipe> {
    return writeAutoOptimizeRecipe(evalsWorkspaceDirectory(this.host().workspace), flags, { validate, decide })
  }

  /** The developer wants no run on the chats so far: the first run takes only the turns after now. Returns them. */
  async skipPastChats(history: Pick<EvalsSessionHistory, 'stageNewChats'>): Promise<number> {
    // A folder of its own: the one of a run that goes may be in use.
    const staging = join(evalsStateFolder(evalsWorkspaceDirectory(this.host().workspace)), 'auto-optimize', 'skipped')
    const { chats, used } = await history.stageNewChats({}, staging)
    await rm(staging, { recursive: true, force: true })
    await this.markUsed(used)
    return chats
  }

  /**
   * A stand-in for chat-history before a run made it, so the optimize questions can be asked on this agent's knobs
   * and budget: one case for each prompt since the last run, and the evaluator that the experiment will get.
   */
  async draftExperiment(history: Pick<EvalsSessionHistory, 'countNewPrompts'>): Promise<ExperimentSummary> {
    const prompts = await history.countNewPrompts((await this.counted()).used ?? {})
    const cases = Math.min(DRAFT_MOST_CASES, Math.max(FEWEST_CASES, prompts))
    const folder = join(evalsStateFolder(evalsWorkspaceDirectory(this.host().workspace)), 'auto-optimize', 'draft')
    const path = join(folder, `${AUTO_OPTIMIZE_EXPERIMENT}.json`)
    await mkdir(folder, { recursive: true })
    await writeFile(path, `${JSON.stringify(draftDocument(cases))}\n`)
    return { name: AUTO_OPTIMIZE_EXPERIMENT, path, caseCount: cases }
  }

  /** The prompts since the last run, which the next run makes its experiment from. */
  async newPromptsWaiting(history: Pick<EvalsSessionHistory, 'countNewPrompts'>): Promise<number> {
    return history.countNewPrompts((await this.counted()).used ?? {})
  }

  /** The chats so far count as used, so the first run takes only the turns after this. */
  async markUsed(used: UsedChatMessages): Promise<void> {
    await this.work
    const counted = await this.counted()
    await this.remember({ ...counted, used })
  }

  /** The count starts again when the work is over, not when it begins: the turns during the work are its own. */
  private begin(what: string, run: AutoOptimizeRun, used: UsedChatMessages = {}): void {
    const stop = new AbortController()
    const began = `auto-optimize 1/2 · ${what} in the background`
    // The notice is the one of the chat that is open when the work ends, which a reload may have replaced.
    const tell = (status: 'delivered' | 'error', text: string): void => this.running?.notice?.update(status, text)
    const done = run({
      signal: stop.signal,
      used,
      building: (building, log): void => this.set({ ...this.snapshot(), building, log }),
      idle: (): Promise<void> => this.gate.idle(stop.signal),
    })
      .then(
        async (outcome) => {
          const saved = this.work.then(async () => this.remember({ ...(await this.counted()), used: outcome.used }))
          this.work = saved.catch(() => undefined)
          try {
            await saved
          } catch (error) {
            // The optimization goes on. Only the next run may use some of these chats again.
            tell(
              'error',
              `${autoOptimizeStarted(outcome)} · could not save where the next run starts: ${errorMessage(error)}`
            )
            return
          }
          // Half of the work is done and the agent is as it was, so this is not the tick of a finished run.
          tell('delivered', autoOptimizeStarted(outcome))
        },
        (error: unknown) =>
          tell(
            'error',
            stop.signal.aborted
              ? 'auto-optimize · stopped, as it was turned off'
              : `auto-optimize · no optimization started · ${errorMessage(error)}`
          )
      )
      .finally(() => {
        clearInterval(watch)
        this.running = undefined
        const { standing } = this.snapshot()
        this.set(standing ? { standing } : {})
        this.work = this.work
          .then(async () => this.remember({ ...(await this.counted()), turns: 0 }))
          .catch(() => undefined)
      })
    // Turned off in the settings panel, the work stops within a moment and not at the end of the next turn.
    const watch = setInterval(() => {
      if (this.everyTurns() === 0) stop.abort()
    }, OFF_CHECK_MS)
    watch.unref()
    this.running = { stop, done, began, notice: this.host().context?.report('running', began) }
  }

  /**
   * The setting was just changed. When that turned it off, the work that goes stops before this returns, and the
   * experiment it was making is named.
   */
  async settingChanged(): Promise<string | undefined> {
    await this.refresh()
    const work = this.running
    if (!work || this.everyTurns() !== 0) return undefined
    const { building } = this.snapshot()
    work.stop.abort()
    await work.done
    return building
  }

  /**
   * A chat opened, as after a reload of the agent. The notice of work that is going went to the chat before it, so
   * this one gets its own, and the end is told here.
   */
  reannounce(): void {
    const work = this.running
    if (work) work.notice = this.host().context?.report('running', work.began)
  }

  private path(): string {
    return join(evalsStateFolder(evalsWorkspaceDirectory(this.host().workspace)), STATE_FILE)
  }

  private async counted(): Promise<Count> {
    if (this.count) return this.count
    let saved: unknown
    try {
      saved = JSON.parse(await readFile(this.path(), 'utf8'))
    } catch {
      saved = undefined
    }
    const whole = (value: unknown): value is number =>
      typeof value === 'number' && Number.isInteger(value) && value >= 0
    const used = isRecord(saved) && isRecord(saved.used) ? usedMessages(saved.used) : undefined
    this.count = { turns: 0, every: isRecord(saved) && whole(saved.every) ? saved.every : 0, ...(used ? { used } : {}) }
    return this.count
  }

  private async remember(count: Count): Promise<void> {
    await this.save(count)
    await this.refresh()
  }

  private async save(count: Count): Promise<void> {
    const { every, used } = await this.counted()
    this.count = count
    if (every === count.every && used === count.used) return
    await mkdir(dirname(this.path()), { recursive: true })
    await writeFile(
      this.path(),
      `${JSON.stringify({ every: count.every, ...(count.used ? { used: count.used } : {}) })}\n`
    )
  }
}

export interface AutoOptimizeWorkerRequest {
  readonly workspace: DevWorkspace
  /** The whole task of the agent. Nobody answers it, and its reply is read by nobody but the log. */
  readonly prompt: string
  /** The file that takes everything the agent prints. */
  readonly log: string
  /** The file that the agent writes its token usage to when it ends. */
  readonly usage: string
  readonly signal: AbortSignal
}

interface AutoOptimizeWorkerExit {
  readonly code: number
}

/** Runs the agent of the workspace on one task, in a process of its own, and resolves when that process ends. */
export type AutoOptimizeWorker = (request: AutoOptimizeWorkerRequest) => Promise<AutoOptimizeWorkerExit>

const GROUPED = process.platform !== 'win32'

/**
 * How this strands was started, so the worker is the same build: the runtime with its flags and the script it was
 * given, which may be a link without an extension. A build that is one binary has no script.
 */
export const strandsCommandOf = (
  entry: string | undefined,
  runtime: string,
  runtimeFlags: readonly string[]
): readonly string[] => (entry && entry !== runtime ? [runtime, ...runtimeFlags, entry] : [runtime])

const strandsCommand = (): readonly string[] => strandsCommandOf(process.argv[1], process.execPath, process.execArgv)

/**
 * The arguments of the worker: the agent of the workspace answers one request and exits. It keeps no session and no
 * memory, so its work is not one of the chats that the next experiment is made from.
 */
export const autoOptimizeWorkerArguments = (workspace: DevWorkspace): readonly string[] => [
  'dev',
  '--workspace',
  evalsWorkspaceDirectory(workspace),
  '--print',
  '--session',
  'off',
  '--memory',
  'off',
]

/** A worker that is started with this command, which a test replaces with a program of its own. */
export const autoOptimizeWorker =
  (program: () => readonly string[] = strandsCommand): AutoOptimizeWorker =>
  async ({ workspace, prompt, log, usage, signal }) => {
    await mkdir(dirname(log), { recursive: true })
    const [command, ...leading] = program()
    const output = openSync(log, 'a')
    try {
      return await new Promise<AutoOptimizeWorkerExit>((resolveExit, rejectExit) => {
        const child = spawn(command!, [...leading, ...autoOptimizeWorkerArguments(workspace)], {
          cwd: workspace.root,
          // The strands dev that starts it has the project open, so it is installed and built already.
          env: { ...process.env, [DEV_PROJECT_PREPARED]: '1', [USAGE_FILE_VARIABLE]: usage },
          // The request goes in on stdin: it is long, and a command line has a limit.
          stdio: ['pipe', output, output],
          // A group of its own, so the commands that the agent runs stop with it.
          detached: GROUPED,
          windowsHide: true,
        })
        const stop = (): void => {
          if (child.pid === undefined || child.exitCode !== null) return
          if (GROUPED) stopEvalsProcessGroup(child.pid)
          else child.kill('SIGTERM')
        }
        // The agent works for this strands dev, so it does not outlive it.
        process.once('exit', stop)
        signal.addEventListener('abort', stop, { once: true })
        if (signal.aborted) stop()
        const settle = (): void => {
          process.removeListener('exit', stop)
          signal.removeEventListener('abort', stop)
        }
        child.once('error', (error) => {
          settle()
          rejectExit(error)
        })
        child.once('close', (code) => {
          settle()
          resolveExit({ code: code ?? 1 })
        })
        child.stdin?.on('error', () => undefined)
        child.stdin?.end(prompt)
        // It must not keep strands dev open after the developer leaves.
        child.unref()
      })
    } finally {
      closeSync(output)
    }
  }

/** The one experiment of auto-optimize. Each run replaces its cases with those of the chats since the last run. */
export const AUTO_OPTIMIZE_EXPERIMENT = 'chat-history'

const TASK =
  'strands dev runs you in the background, for the developer of this agent. They turned on auto-optimize, and it ' +
  'is due. Your whole task is to make one experiment from their chats with this agent, by the skill and the rules ' +
  'below. When the file is saved and valid, you are done: strands dev starts the optimization itself.'

const SCORING_FLAGS: readonly string[] = ['--objective', '--constraint']

/** Flags as the optimizer takes them, which the task shows the agent; a test runs each through the real parser. */
export const AUTO_OPTIMIZE_FLAG_EXAMPLES = {
  objective: ['--objective', 'maximize:OutputEvaluator', '--objective', 'minimize:tokens:scale=1000'],
  constraints: ['--constraint', 'tokens<=4000', '--constraint', 'OutputEvaluator>=0.8'],
  budget: [
    '--max-iterations',
    '2',
    '--proposals-per-iteration',
    '2',
    '--runs-per-candidate',
    '1',
    '--max-rollouts',
    '200',
  ],
} as const

const example = (flags: readonly string[]): string => flags.join(' ')

const PART_RULES: Readonly<Record<AutoOptimizePart, (knobs: readonly AutoOptimizeKnobChoice[]) => string>> = {
  knobs: (knobs) =>
    'knobs: --tune KEY for each knob to tune, of these keys: ' +
    knobs
      .filter(({ kind }) => kind !== 'models')
      .map(({ key, label }) => `${key} (${label})`)
      .join(', ') +
    '. The instructions are tuned unless you pass --no-tune-instructions. Leave the model out.',
  objective: () =>
    'objective: --objective maximize:METRIC or --objective minimize:METRIC:scale=NUMBER, once for each goal. ' +
    'Two goals or more are a weighted sum; add --pareto for a Pareto front. METRIC is an evaluator of the ' +
    `experiment or one of ${EVALS_USAGE_METRICS.join(', ')}. Not Maximize(...): that form is refused. ` +
    `For example: ${example(AUTO_OPTIMIZE_FLAG_EXAMPLES.objective)}.`,
  constraints: () =>
    'constraints: --constraint METRIC<=NUMBER or --constraint METRIC>=NUMBER, once for each. ' +
    `For example: ${example(AUTO_OPTIMIZE_FLAG_EXAMPLES.constraints)}.`,
  budget: () =>
    `budget: --max-iterations N (at least ${EVALS_BUDGET_MINIMUMS.iterations}), --proposals-per-iteration N, ` +
    '--runs-per-candidate N, and --max-rollouts N. Keep the run small for few cases: each rollout is paid. ' +
    `For example: ${example(AUTO_OPTIMIZE_FLAG_EXAMPLES.budget)}.`,
}

/** The part of the task for the agent when the developer lets it decide parts of each run. */
const decisionTask = (
  decide: readonly AutoOptimizePart[],
  knobs: readonly AutoOptimizeKnobChoice[],
  file: string
): string =>
  [
    `Decide: the developer lets you decide the ${decide.join(', ')} of this optimization. Pick what the new chats ` +
      'show needs to change, for example the tools when the chats fail on a tool. When the experiment is saved, ' +
      `write ${file} as JSON: {"flags": [...], "reasons": {"<part>": "<one line from the new chats>"}}, one argument ` +
      'per item of flags. Use only these flags:',
    ...decide.map((part) => `- ${PART_RULES[part](knobs)}`),
  ].join('\n')

const isReasons = (value: unknown): value is AutoOptimizeDecision['reasons'] =>
  isRecord(value) && Object.values(value).every((reason) => typeof reason === 'string')

const readDecision = async (
  file: string,
  decide: readonly AutoOptimizePart[],
  log: string
): Promise<AutoOptimizeDecision> => {
  let saved: unknown
  try {
    saved = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    throw new Error(`the agent decided nothing for this run · see ${log}`)
  }
  const flags: unknown[] | undefined = isRecord(saved) && Array.isArray(saved.flags) ? saved.flags : undefined
  if (!flags?.every((flag): flag is string => typeof flag === 'string'))
    throw new Error(`the agent wrote no list of flags for this run · see ${log}`)
  return {
    flags: autoOptimizeDecidedFlags(flags as string[], decide),
    reasons: isRecord(saved) && isReasons(saved.reasons) ? saved.reasons : {},
  }
}

/** The agent gets this many more tries to give flags that the optimizer takes. */
const MOST_FIXES = 2

const sumTokens = (made: number | undefined, fixes: number | undefined): number | undefined =>
  made === undefined && fixes === undefined ? undefined : (made ?? 0) + (fixes ?? 0)

/** The task of the agent once strands dev refused what it decided: only the flags, the experiment stays. */
const fixTask = (
  decide: readonly AutoOptimizePart[],
  knobs: readonly AutoOptimizeKnobChoice[],
  file: string,
  refused: string
): string =>
  [
    'strands dev runs you in the background again, for the same auto-optimize run. The experiment is saved: do ' +
      'not change it, and do not read the chats again.',
    `strands dev refused what you decided in ${file}: ${refused}`,
    'Fix only that file, by the rules below, then stop.',
    decisionTask(decide, knobs, file),
  ].join('\n\n')

interface DecidedStart {
  readonly decide: readonly AutoOptimizePart[]
  readonly knobs: () => Promise<readonly AutoOptimizeKnobChoice[]>
  readonly decision: string
  readonly log: string
  readonly usage: string
  readonly signal: AbortSignal
  /** Runs the agent on a task in a process of its own, with its usage to this file. */
  readonly ask: (prompt: string, usage: string) => Promise<unknown>
  /** Starts the optimizer with the decided flags; it throws, and starts nothing, when it refuses them. */
  readonly begin: (flags: readonly string[], fixTokens: number | undefined) => Promise<AutoOptimizeCost>
}

/** Starts the run with what the agent decided. When strands dev refuses it, the agent is told why and fixes it. */
const startWithDecision = async ({
  decide,
  knobs,
  decision,
  log,
  usage,
  signal,
  ask,
  begin,
}: DecidedStart): Promise<{ cost: AutoOptimizeCost; decided: AutoOptimizeDecision; fixTokens?: number }> => {
  let fixTokens: number | undefined
  for (let fixes = 0; ; fixes++) {
    let refused: string
    try {
      const decided = await readDecision(decision, decide, log)
      const cost = await begin(decided.flags, fixTokens)
      return {
        cost,
        decided: fixes > 0 ? { ...decided, fixes } : decided,
        ...(fixTokens === undefined ? {} : { fixTokens }),
      }
    } catch (error) {
      refused = errorMessage(error)
    }
    if (fixes === MOST_FIXES)
      throw new Error(`your agent picked flags that the optimizer refused ${fixes + 1} times: ${refused}`)
    signal.throwIfAborted()
    const fixUsage = usage.replace(/\.usage\.json$/u, `.fix-${fixes + 1}.usage.json`)
    await rm(fixUsage, { force: true })
    await ask(fixTask(decide, await knobs(), decision, refused), fixUsage)
    signal.throwIfAborted()
    fixTokens = sumTokens(fixTokens, await readTokens(fixUsage))
  }
}

/** What the optimizer said a run may cost when it started. */
export interface AutoOptimizeCost {
  readonly rollouts: number
  readonly tokens?: UsageRange
}

export interface AutoOptimizeRunOptions {
  readonly workspace: DevWorkspace
  readonly history: Pick<EvalsSessionHistory, 'unattendedConverter' | 'stageNewChats'>
  /** Starts an optimization of the saved experiment with these flags, marked as auto-optimize's own. */
  readonly start: (experiment: string, flags: readonly string[], experimentTokens?: number) => Promise<AutoOptimizeCost>
  /** The recipe that the developer approved; with none, the run takes the defaults of its plan. */
  readonly recipe?: () => Promise<AutoOptimizeRecipe | undefined>
  /** The knobs of this agent, which the agent can pick from when it decides the knobs. */
  readonly knobs?: () => Promise<readonly AutoOptimizeKnobChoice[]>
  readonly worker?: AutoOptimizeWorker
  readonly now?: () => Date
}

const two = (value: number): string => String(value).padStart(2, '0')

const stamp = (at: Date): string =>
  `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}`

/** The objective and the constraints of the flags, which the experiment needs evaluators for. */
export const autoOptimizeScoring = (flags: readonly string[]): string | undefined => {
  const values = flags.flatMap((flag, index) => {
    const [name, inline] = flag.split(/=(.*)/su)
    if (!SCORING_FLAGS.includes(name!)) return []
    const value = inline ?? flags[index + 1]
    return value === undefined ? [] : [value]
  })
  return values.length > 0 ? values.join('; ') : undefined
}

const readTokens = async (usage: string): Promise<number | undefined> => {
  try {
    const saved: unknown = JSON.parse(await readFile(usage, 'utf8'))
    return isRecord(saved) && typeof saved.totalTokens === 'number' ? saved.totalTokens : undefined
  } catch {
    return undefined
  }
}

const caseCount = async (file: string): Promise<number | undefined> =>
  existsSync(file) ? (await readEvalsExperimentFile(file)).raw.cases.length : undefined

/** The cases of the last run stay in place until the new chats give an experiment that can be optimized. */
const keepLastCases = async (file: string, kept: string): Promise<() => Promise<void>> => {
  await rm(kept, { force: true })
  if (existsSync(file)) await rename(file, kept)
  return async () => {
    if (existsSync(kept)) await rename(kept, file)
    else await rm(file, { force: true })
  }
}

/**
 * What auto-optimize does when it is due. An agent in a process of its own makes the experiment from the turns of the
 * chats since the last run, because that takes a model; strands dev then starts the optimizer on it with the flags of
 * the recipe, because that takes none. So the developer's chat is asked nothing and holds none of it.
 */
export const autoOptimizeRun =
  ({
    workspace,
    history,
    start,
    recipe = (): Promise<AutoOptimizeRecipe | undefined> => readAutoOptimizeRecipe(evalsWorkspaceDirectory(workspace)),
    knobs = async (): Promise<readonly AutoOptimizeKnobChoice[]> =>
      (await readEvalsKnobs(workspace)).filter(({ unavailable }) => !unavailable),
    worker = autoOptimizeWorker(),
    now = (): Date => new Date(),
  }: AutoOptimizeRunOptions): AutoOptimizeRun =>
  async ({ signal, used, building, idle }) => {
    const directory = evalsWorkspaceDirectory(workspace)
    const experiment = AUTO_OPTIMIZE_EXPERIMENT
    const folder = join(evalsStateFolder(directory), 'auto-optimize')
    const log = join(folder, `${experiment}-${stamp(now())}.log`)
    const usage = join(folder, `${experiment}-${stamp(now())}.usage.json`)
    building(experiment, log)
    await mkdir(folder, { recursive: true })
    const saved = await recipe()
    const flags = saved?.flags
    const decide = saved?.decide ?? []
    const decision = join(folder, `${experiment}-${stamp(now())}.decided.json`)
    const staged = await history.stageNewChats(used, join(folder, 'chats'))
    if (staged.chats === 0) throw new Error('no new chats since the last run')
    const scoring = flags ? autoOptimizeScoring(flags) : undefined
    const guide = await history.unattendedConverter({
      name: experiment,
      fewestCases: FEWEST_CASES,
      chats: join(folder, 'chats'),
      ...(scoring ? { scoring } : {}),
    })
    signal.throwIfAborted()
    const file = evalsExperimentFile(directory, experiment)
    const restore = await keepLastCases(file, join(folder, `${experiment}.last.json`))
    try {
      await rm(usage, { force: true })
      await rm(decision, { force: true })
      const decideTask = decide.length > 0 ? `\n\n${decisionTask(decide, await knobs(), decision)}` : ''
      const { code } = await worker({ workspace, prompt: `${TASK}${decideTask}\n\n${guide}`, log, usage, signal })
      signal.throwIfAborted()
      const cases = await caseCount(file)
      if (cases === undefined)
        throw new Error(
          code === 0
            ? `the chats gave no experiment · the agent's reasons are in ${log}`
            : `the agent that makes the experiment stopped with code ${code} · see ${log}`
        )
      if (cases < FEWEST_CASES)
        throw new Error(`${experiment} has ${cases} of the ${FEWEST_CASES} cases an optimization needs`)
      const madeTokens = await readTokens(usage)
      await idle()
      // Turned off while it waited: start nothing.
      signal.throwIfAborted()
      const begin = (decidedFlags: readonly string[], tokens: number | undefined): Promise<AutoOptimizeCost> =>
        start(experiment, [...(flags ?? []), ...decidedFlags], tokens)
      const started =
        decide.length > 0
          ? await startWithDecision({
              decide,
              knobs,
              decision,
              log,
              usage,
              signal,
              ask: (prompt, fixUsage) => worker({ workspace, prompt, log, usage: fixUsage, signal }),
              begin: (decidedFlags, fixTokens) => begin(decidedFlags, sumTokens(madeTokens, fixTokens)),
            })
          : { cost: await begin([], madeTokens), fixTokens: undefined, decided: undefined }
      const { cost, decided } = started
      const experimentTokens = sumTokens(madeTokens, started.fixTokens)
      await rm(join(folder, `${experiment}.last.json`), { force: true })
      return {
        experiment,
        cases,
        chats: staged.chats,
        used: staged.used,
        ...(experimentTokens === undefined ? {} : { experimentTokens }),
        cost,
        recipe: flags !== undefined,
        ...(decided ? { decided } : {}),
      }
    } catch (error) {
      await restore()
      throw error
    }
  }
