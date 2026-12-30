/**
 * Runtime for an agent team: the roster, and the turn loop that drives each teammate.
 *
 * A teammate is a full {@link Agent} with its own conversation, kept alive across turns and driven
 * by its inbox. Delivering mail to an idle teammate starts a turn; delivering to a busy one lands
 * in the same inbox, which the turn already running picks up on its next tool result. A turn that
 * ends with the inbox empty reports the teammate's final answer to the lead and goes idle.
 *
 * A turn can also end paused: a teammate inherits the lead's interventions, so an approval gate or
 * any other human-in-the-loop interrupt stops its turn with `stopReason: 'interrupt'`. That is not
 * a finished turn and not a failed one — the teammate is parked until someone answers, which is
 * what {@link Team.resume} is for. A parked teammate takes no new turns in the meantime, because a
 * paused agent continues from an interrupt response and a fresh prompt would discard the tool call
 * it stopped inside.
 *
 * Turns outlive the tool call that started them, so they run on the team's own cancel signal
 * rather than the spawning tool's.
 */

import { InMemoryStorage } from '@strands-agents/sdk/storage'
import { Todos } from '@strands-agents/sdk/vended-plugins/todos'
import { MessageBoard } from '@strands-agents/sdk/vended-plugins/message-board'
import { errorMessage, logger } from '../logging.js'
import { Mailbox } from './mailbox.js'
import type { Agent, Interrupt, InterruptResponseContent, LocalAgent } from '@strands-agents/sdk'
import type { Storage } from '@strands-agents/sdk/storage'
import type { AgentSpec } from '@strands-agents/sdk/multiagent'
import type { TaskList } from '@strands-agents/sdk/vended-plugins/todos'
import type { Board } from '@strands-agents/sdk/vended-plugins/message-board'
import type { TeamMessage } from './mailbox.js'

/** Builds a teammate's agent from its resolved spec. */
export type TeammateBuilder = (spec: AgentSpec) => Agent | Promise<Agent>

/** A teammate on the roster. */
export interface TeamMember {
  /** Name peers address it by. */
  readonly name: string
  /** The agent running this teammate's turns. */
  readonly agent: Agent
  /** What this teammate is for, shown to peers in the roster. */
  readonly description: string
  /** Whether a turn is running right now. */
  busy: boolean
  /** Whether it has shut down and will take no further turns. */
  stopped: boolean
  /**
   * Interrupts its current turn is paused on, still unanswered. While this is non-empty the
   * teammate takes no new turns — only {@link Team.resume} continues the turn that raised them.
   */
  interrupts: Interrupt[]
}

/** What a turn runs on: fresh mail, or the answers to the interrupts the last one paused on. */
type TurnInput = string | InterruptResponseContent[]

/** A paused turn, held open until {@link Team.resume} answers it or the team stops. */
interface Parked {
  answer: Promise<InterruptResponseContent[] | undefined>
  deliver: (responses: InterruptResponseContent[] | undefined) => void
}

/** Options for {@link Team.spawn}. */
export interface SpawnOptions {
  /** Resolved child configuration. Its `name` becomes the teammate's address. */
  spec: AgentSpec
  /** First prompt, delivered as mail from the lead. */
  task: string
  /** What this teammate is for, shown to peers in the roster. */
  description?: string
}

/**
 * Key the shared task list is stored under, inside whatever backend the team was given. The
 * members' `Todos` plugins are pointed at the same key, which is what makes it one list.
 */
export const TASK_KEY = 'tasks'

/**
 * Key the shared board is stored under, inside whatever backend the team was given. The members'
 * `MessageBoard` plugins are pointed at the same key, which is what makes it one board.
 */
export const BOARD_KEY = 'board'

const SHUTDOWN_INSTRUCTION =
  'Shut down if your work is at a safe stopping point: call `leave_team` to exit. If it is not, ' +
  'reply with `send_message` explaining what you still need to finish.'

/**
 * One team, owned by one lead agent for its lifetime.
 *
 * The lead is a member for addressing purposes but never runs through the turn loop — its turns
 * are driven by whoever is driving the lead agent.
 *
 * @example
 * ```typescript
 * const agent = await createTeam({ model })
 * const team = teamOf(agent)!
 * console.log(team.renderRoster())
 * ```
 */
export class Team {
  readonly leadName: string
  /** Directed mail: one inbox per member, drained on delivery. */
  readonly mailbox = new Mailbox()

  private readonly _members = new Map<string, TeamMember>()
  private readonly _builder: TeammateBuilder
  private readonly _maxTeammates: number
  private readonly _controller = new AbortController()
  private readonly _turns = new Set<Promise<void>>()
  private readonly _parked = new Map<string, Parked>()
  private readonly _todos: Todos
  private readonly _board: MessageBoard
  // Which member an agent runs. Identity, not name: it is what tells a member's own agent apart
  // from a `subagent` delegate that inherited the member's tools.
  private readonly _names = new WeakMap<LocalAgent, string>()
  // Names that have left. The slot and the name are free again, but a message to one is still a
  // mistake worth naming rather than a silent drop.
  private readonly _departed = new Set<string>()
  private _lead: LocalAgent | undefined

  constructor(options: {
    leadName: string
    builder: TeammateBuilder
    maxTeammates: number
    storage?: Storage
    /** Plugin backing the shared task list. Defaults to one over `storage`. */
    todos?: Todos
    /** Plugin backing the shared board. Defaults to one over `storage`. */
    board?: MessageBoard
  }) {
    this.leadName = options.leadName
    this._builder = options.builder
    this._maxTeammates = options.maxTeammates
    const storage = options.storage ?? new InMemoryStorage()
    this._todos = options.todos ?? new Todos({ storage, stateKey: TASK_KEY, tools: 'perItem' })
    this._board = options.board ?? new MessageBoard({ storage, stateKey: BOARD_KEY })
    this.mailbox.register(this.leadName)
  }

  /**
   * The task list every member shares.
   *
   * Resolved from the plugin the members carry, so the team reads and writes through the same
   * instance they do and one write queue serializes every change to the key.
   *
   * @throws Error if the lead agent has not been registered yet.
   */
  get tasks(): TaskList {
    return this._todos.tasks(this._requireLead())
  }

  /**
   * The board every member posts to and reads, addressed by subject rather than by recipient.
   *
   * Resolved from the members' own plugin, for the same reason as {@link tasks}.
   *
   * @throws Error if the lead agent has not been registered yet.
   */
  get board(): Board {
    return this._board.board(this._requireLead())
  }

  /** Teammates on the roster, excluding the lead, in spawn order. */
  get teammates(): TeamMember[] {
    return [...this._members.values()]
  }

  /** Whether every teammate is idle or stopped. */
  get settled(): boolean {
    return this.teammates.every((member) => !member.busy)
  }

  /** Teammates whose turn is paused on an interrupt nobody has answered yet. */
  get paused(): TeamMember[] {
    return this.teammates.filter((member) => member.interrupts.length > 0)
  }

  /**
   * Builds a teammate, puts `task` in its inbox, and starts its turn loop.
   *
   * Returns once the teammate is on the roster — its first turn runs in the background, so the
   * caller is not blocked by it.
   *
   * @throws Error if the name is taken, reserved by the lead, or the roster is full.
   */
  async spawn(options: SpawnOptions): Promise<TeamMember> {
    const name = options.spec.name?.trim()
    if (!name) {
      throw new Error('name | must be a non-empty string')
    }
    if (name === this.leadName || this._members.has(name)) {
      throw new Error(`name=<${name}> | already a member of this team`)
    }
    if (this._members.size >= this._maxTeammates) {
      throw new Error(`max_teammates=<${this._maxTeammates}> | roster is full; shut a teammate down before spawning`)
    }

    const agent = await this._builder(options.spec)
    const member: TeamMember = {
      name,
      agent,
      description: options.description?.trim() || options.spec.agentType || 'teammate',
      busy: false,
      stopped: false,
      interrupts: [],
    }
    this._members.set(name, member)
    this._names.set(agent, name)
    this._departed.delete(name)
    this.mailbox.register(name)
    this.mailbox.post({ from: this.leadName, to: name, kind: 'message', text: options.task })
    this._wake(member)
    logger.debug(`team_lead=<${this.leadName}>, teammate=<${name}> | spawned teammate`)
    return member
  }

  /**
   * Delivers a message, waking the recipient when it is an idle teammate.
   *
   * @throws Error if the recipient is not a member, or is a teammate that has shut down.
   */
  send(message: TeamMessage): void {
    const recipient = this._members.get(message.to)
    if (!recipient && this._departed.has(message.to)) {
      throw new Error(`recipient=<${message.to}> | teammate has shut down; spawn a replacement to continue its work`)
    }
    this.mailbox.post(message)
    if (recipient) this._wake(recipient)
  }

  /**
   * Asks a teammate to shut down. The teammate decides: it exits by calling `leave_team`, or
   * replies explaining why it cannot.
   *
   * @throws Error if the recipient is not a teammate on the roster.
   */
  requestShutdown(from: string, to: string, reason?: string): void {
    if (!this._members.has(to)) {
      throw new Error(`teammate=<${to}> | not a teammate on this team`)
    }
    const because = reason?.trim() ? `\n\nReason: ${reason.trim()}` : ''
    this.send({ from, to, kind: 'shutdownRequest', text: `${SHUTDOWN_INSTRUCTION}${because}` })
  }

  /**
   * Answers the interrupts a teammate's turn paused on, and continues that turn.
   *
   * Only the paused turn can take the answers, so anything that arrived in the inbox meanwhile is
   * folded into it rather than starting a turn of its own.
   *
   * @param name - The paused teammate
   * @param responses - One response per interrupt in its {@link TeamMember.interrupts}
   * @throws Error if the teammate is not paused on an interrupt.
   */
  resume(name: string, responses: InterruptResponseContent[]): void {
    const member = this._members.get(name)
    const parked = this._parked.get(name)
    if (!member || !parked || member.interrupts.length === 0) {
      throw new Error(`teammate=<${name}> | not paused on an interrupt`)
    }
    member.interrupts = []
    logger.debug(`teammate=<${name}>, responses=<${responses.length}> | resuming paused teammate`)
    parked.deliver(responses)
  }

  /**
   * Records that `name` has shut down and tells the lead. No-op for a name not on the roster.
   *
   * The teammate leaves the roster rather than sitting on it as stopped, so its slot and its name
   * are available again and `maxTeammates` bounds the team's size rather than its whole history.
   * The turn loop holds its own reference, so a turn still running sees `stopped` and ends.
   */
  markStopped(name: string, note: string): void {
    const member = this._members.get(name)
    if (!member) return
    member.stopped = true
    this._members.delete(name)
    this._parked.delete(name)
    this._departed.add(name)
    this.mailbox.unregister(name)
    this.mailbox.post({ from: name, to: this.leadName, kind: 'shutdown', text: note })
    logger.debug(`team_lead=<${this.leadName}>, teammate=<${name}> | teammate shut down`)
  }

  /** Looks up a teammate by name. The lead is addressable but is not on the roster. */
  member(name: string): TeamMember | undefined {
    return this._members.get(name)
  }

  /**
   * Records which agent runs the lead, so {@link memberOf} can recognize it.
   *
   * @param agent - The lead agent {@link createTeam} built
   */
  registerLead(agent: LocalAgent): void {
    this._lead = agent
    this._names.set(agent, this.leadName)
  }

  /**
   * The member `agent` runs, or `undefined` when it is not one.
   *
   * The harness hands a member's tools and plugins to every `subagent` delegate that member
   * spawns, so a team tool can be reached by an agent that was never on the roster. Matching on
   * agent identity is what tells the two apart — a delegate resolves to `undefined` however its
   * parent is named, and so does a teammate that has left.
   *
   * @param agent - The agent a tool or hook was called with
   * @returns That agent's member name
   */
  memberOf(agent: LocalAgent): string | undefined {
    const name = this._names.get(agent)
    if (name === undefined) return undefined
    return name === this.leadName || this._members.has(name) ? name : undefined
  }

  /** Renders the roster as one line per teammate, for peers deciding who to message. */
  renderRoster(): string {
    if (this._members.size === 0) return 'No teammates have been spawned yet.'
    return this.teammates.map((member) => `  ${member.name} [${memberState(member)}] ${member.description}`).join('\n')
  }

  /**
   * Resolves when `name` has mail, every teammate is idle, or the wait times out.
   *
   * @param name - Member whose inbox to watch
   * @param timeout - Longest wait, in milliseconds
   * @param settle - Quiet period the first message waits out, in milliseconds. Teammates that
   * finish close together then land in one drain instead of waking the reader once each.
   * @returns Why the wait ended.
   */
  async waitForMail(name: string, timeout: number, settle = 0): Promise<'mail' | 'settled' | 'timeout'> {
    const deadline = Date.now() + timeout
    const reason = await this._waitForWake(name, timeout)
    if (reason === 'mail' && settle > 0) await this._settle(name, settle, deadline)
    return reason
  }

  /** Aborts every running turn and clears the roster. Idempotent. */
  async stopAll(): Promise<void> {
    this._controller.abort()
    for (const member of this.teammates) member.stopped = true
    await Promise.allSettled([...this._turns])
    this._turns.clear()
    this._parked.clear()
    this._members.clear()
  }

  private _requireLead(): LocalAgent {
    if (!this._lead) {
      throw new Error('team | the lead agent is not registered yet, so the shared state has no owner')
    }
    return this._lead
  }

  /** One wake: mail, every teammate idle, or the timeout, whichever comes first. */
  private async _waitForWake(name: string, timeout: number): Promise<'mail' | 'settled' | 'timeout'> {
    if (this.mailbox.pending(name) > 0) return 'mail'
    if (this.settled) return 'settled'

    const timer = new AbortController()
    const handle = setTimeout(() => timer.abort(), timeout)
    try {
      const wake = AbortSignal.any([timer.signal, this._controller.signal])
      await Promise.race([this.mailbox.wait(name, wake), Promise.allSettled([...this._turns])])
    } finally {
      clearTimeout(handle)
    }

    if (this.mailbox.pending(name) > 0) return 'mail'
    return timer.signal.aborted ? 'timeout' : 'settled'
  }

  /**
   * Waits out a burst of reports, so teammates that finished together are read in one drain.
   *
   * Each report the reader wakes on costs it a turn, and teammates given parallel work tend to
   * finish within moments of each other, so waking once per report spends a turn apiece on reports
   * that could have been read together. Ends as soon as nothing new has arrived for `settle`, every
   * teammate is idle, or a teammate pauses — a pause is the one report that has to be acted on
   * before anything else on the team can move.
   */
  private async _settle(name: string, settle: number, deadline: number): Promise<void> {
    let seen = this.mailbox.pending(name)
    while (!this.settled && this.paused.length === 0) {
      const remaining = Math.min(settle, deadline - Date.now())
      if (remaining <= 0) return
      await Promise.race([this._sleep(remaining), Promise.allSettled([...this._turns])])
      const pending = this.mailbox.pending(name)
      if (pending === seen) return
      seen = pending
    }
  }

  /** Sleeps, returning early if the team stops. */
  private _sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let handle: ReturnType<typeof setTimeout>
      const done = (): void => {
        clearTimeout(handle)
        this._controller.signal.removeEventListener('abort', done)
        resolve()
      }
      handle = setTimeout(done, ms)
      this._controller.signal.addEventListener('abort', done, { once: true })
    })
  }

  /** Starts the turn loop for a teammate that has mail and is not already running. */
  private _wake(member: TeamMember): void {
    // A paused teammate continues from an interrupt response, never from a fresh prompt; its mail
    // waits in the inbox and rides along on the resumed turn.
    if (member.busy || member.stopped || member.interrupts.length > 0) return
    if (this._controller.signal.aborted || this.mailbox.pending(member.name) === 0) return

    member.busy = true
    const turn = this._runTurns(member).finally(() => {
      member.busy = false
      this._turns.delete(turn)
    })
    this._turns.add(turn)
    // Tracked in `_turns` and reported through the mailbox; nothing awaits it here.
    void turn
  }

  /** Runs turns back to back while mail keeps arriving, then reports the teammate idle. */
  private async _runTurns(member: TeamMember): Promise<void> {
    let input: TurnInput | undefined = this._nextInput(member)
    while (input !== undefined) {
      await this._runTurn(member, input)
      if (member.stopped || this._controller.signal.aborted) return
      input = member.interrupts.length > 0 ? await this._awaitAnswer(member) : this._nextInput(member)
    }
  }

  /**
   * Holds a paused turn open until {@link resume} answers it, or the team stops.
   *
   * Waiting inside the turn is what keeps the teammate `busy`, and so keeps a second turn from
   * starting on an agent that can only continue from an interrupt response.
   */
  private async _awaitAnswer(member: TeamMember): Promise<InterruptResponseContent[] | undefined> {
    const parked = this._parked.get(member.name)
    if (!parked) return undefined
    const responses = await parked.answer
    this._parked.delete(member.name)
    return responses
  }

  /** The next turn's prompt, drained from the inbox, or `undefined` when there is no mail. */
  private _nextInput(member: TeamMember): string | undefined {
    const mail = this.mailbox.drain(member.name)
    return mail.length > 0 ? renderInbox(mail) : undefined
  }

  /**
   * Runs one turn and reports its outcome to the lead.
   *
   * A turn that ends with more mail waiting reports nothing — the next turn covers it, so the lead
   * is not told a teammate is idle when it is about to work again.
   */
  private async _runTurn(member: TeamMember, input: TurnInput): Promise<void> {
    try {
      const result = await member.agent.invoke(input, { cancelSignal: this._controller.signal })
      if (member.stopped) return
      if (result.stopReason === 'interrupt') {
        this._pause(member, result.interrupts ?? [])
        return
      }
      if (this.mailbox.pending(member.name) > 0) return
      this._report(member, 'idle', result.toString())
    } catch (error) {
      if (this._controller.signal.aborted) return
      const message = errorMessage(error)
      logger.warn(`teammate=<${member.name}>, error=<${message}> | teammate turn failed`)
      this._report(member, 'error', `Turn failed: ${message}`)
    }
  }

  /**
   * Parks a teammate on the interrupts its turn raised and tells the lead, which is the only place
   * an answer can come from.
   *
   * A paused turn has given up nothing — the agent holds the tool call it stopped inside — but it
   * makes no further progress until {@link resume} delivers an answer, so reporting it as idle
   * would tell the lead the work was finished when it has not started.
   */
  private _pause(member: TeamMember, interrupts: Interrupt[]): void {
    if (interrupts.length === 0) {
      logger.warn(`teammate=<${member.name}> | turn paused without naming an interrupt`)
      this._report(member, 'error', 'Turn paused for input but named no interrupt, so it cannot be resumed.')
      return
    }
    member.interrupts = interrupts
    // Parked before the report goes out, so the lead cannot answer before anything is listening.
    this._parked.set(member.name, this._park())
    logger.debug(`teammate=<${member.name}>, interrupts=<${interrupts.length}> | teammate paused for input`)
    this._report(member, 'interrupt', renderPause(member.name, interrupts))
  }

  /** A fresh parking slot, released with no answer if the team stops while the turn waits. */
  private _park(): Parked {
    let deliver!: (responses: InterruptResponseContent[] | undefined) => void
    const answer = new Promise<InterruptResponseContent[] | undefined>((resolve) => {
      deliver = resolve
    })
    this._controller.signal.addEventListener('abort', () => deliver(undefined), { once: true })
    return { answer, deliver }
  }

  /** Posts a protocol message to the lead, tolerating a lead inbox that has already closed. */
  private _report(member: TeamMember, kind: TeamMessage['kind'], text: string): void {
    if (!this.mailbox.has(this.leadName)) return
    this.mailbox.post({ from: member.name, to: this.leadName, kind, text })
  }
}

/** Renders inbox contents as the prompt text for a turn, or as a reminder body mid-turn. */
export function renderInbox(mail: TeamMessage[]): string {
  return mail.map(renderMessage).join('\n\n')
}

/**
 * The human-readable ask an interrupt carries, falling back to its name when it carries none.
 *
 * An intervention puts its approval prompt in `reason`, so that is what a human needs to see.
 */
export function interruptPrompt(interrupt: Interrupt): string {
  if (interrupt.reason === undefined) return interrupt.name
  return typeof interrupt.reason === 'string' ? interrupt.reason : JSON.stringify(interrupt.reason)
}

/** What the roster shows a member as doing. */
function memberState(member: TeamMember): string {
  if (member.stopped) return 'stopped'
  if (member.interrupts.length > 0) return 'paused, needs approval'
  return member.busy ? 'working' : 'idle'
}

/** Tells the lead what a paused teammate is waiting for, and that passing it on is its job. */
function renderPause(name: string, interrupts: Interrupt[]): string {
  const asks = interrupts.map((interrupt) => `  - ${interruptPrompt(interrupt)}`).join('\n')
  return (
    `${name} is paused and makes no further progress until this is answered:\n${asks}\n\n` +
    'Call await_team to put it to whoever is running you. Do not decide it yourself — it was ' +
    'raised to be answered outside the team.'
  )
}

function renderMessage(message: TeamMessage): string {
  const header = message.kind === 'message' ? `Message from ${message.from}` : `${message.kind} from ${message.from}`
  return `[${header}]\n${message.text}`
}
