/**
 * Runtime for an agent team: the roster, and the turn loop that drives each teammate.
 *
 * A teammate is a full {@link Agent} with its own conversation, kept alive across turns and driven
 * by its inbox. Delivering mail to an idle teammate starts a turn; delivering to a busy one lands
 * in the same inbox, which its {@link ContextInjector} folds into the turn already running. A turn
 * that ends with the inbox empty reports the teammate's final answer to the lead and goes idle.
 *
 * Turns outlive the tool call that started them, so they run on the team's own cancel signal
 * rather than the spawning tool's.
 */

import { InMemoryStorage } from '@strands-agents/sdk/storage'
import { TaskList } from '@strands-agents/sdk/vended-plugins/todos'
import { Board } from '@strands-agents/sdk/vended-plugins/message-board'
import { errorMessage, logger } from './logging.js'
import { Mailbox } from './mailbox.js'
import type { Agent } from '@strands-agents/sdk'
import type { Storage } from '@strands-agents/sdk/storage'
import type { AgentSpec } from '@strands-agents/sdk/multiagent'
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
  /** The task list every member shares. */
  readonly tasks: TaskList
  /** The board every member posts to and reads, addressed by subject rather than by recipient. */
  readonly board: Board

  private readonly _members = new Map<string, TeamMember>()
  private readonly _builder: TeammateBuilder
  private readonly _maxTeammates: number
  private readonly _controller = new AbortController()
  private readonly _turns = new Set<Promise<void>>()

  constructor(options: { leadName: string; builder: TeammateBuilder; maxTeammates: number; storage?: Storage }) {
    this.leadName = options.leadName
    this._builder = options.builder
    this._maxTeammates = options.maxTeammates
    const storage = options.storage ?? new InMemoryStorage()
    this.tasks = new TaskList({ storage, key: TASK_KEY, shared: true })
    this.board = new Board({ storage, key: BOARD_KEY })
    this.mailbox.register(this.leadName)
  }

  /** Teammates on the roster, excluding the lead, in spawn order. */
  get teammates(): TeamMember[] {
    return [...this._members.values()]
  }

  /** Whether every teammate is idle or stopped. */
  get settled(): boolean {
    return this.teammates.every((member) => !member.busy)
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
    }
    this._members.set(name, member)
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
    if (recipient?.stopped) {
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

  /** Records that `name` has shut down and tells the lead. No-op for an unknown or stopped name. */
  markStopped(name: string, note: string): void {
    const member = this._members.get(name)
    if (!member || member.stopped) return
    member.stopped = true
    this.mailbox.unregister(name)
    this.mailbox.post({ from: name, to: this.leadName, kind: 'shutdown', text: note })
    logger.debug(`team_lead=<${this.leadName}>, teammate=<${name}> | teammate shut down`)
  }

  /** Looks up a member by name, lead included. */
  member(name: string): TeamMember | undefined {
    return this._members.get(name)
  }

  /** Renders the roster as one line per teammate, for peers deciding who to message. */
  renderRoster(): string {
    if (this._members.size === 0) return 'No teammates have been spawned yet.'
    return this.teammates
      .map((member) => {
        const state = member.stopped ? 'stopped' : member.busy ? 'working' : 'idle'
        return `  ${member.name} [${state}] ${member.description}`
      })
      .join('\n')
  }

  /**
   * Resolves when `name` has mail, every teammate is idle, or the wait times out.
   *
   * @returns Why the wait ended.
   */
  async waitForMail(name: string, timeout: number): Promise<'mail' | 'settled' | 'timeout'> {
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

  /** Aborts every running turn and clears the roster. Idempotent. */
  async stopAll(): Promise<void> {
    this._controller.abort()
    for (const member of this.teammates) member.stopped = true
    await Promise.allSettled([...this._turns])
    this._turns.clear()
    this._members.clear()
  }

  /** Starts the turn loop for a teammate that has mail and is not already running. */
  private _wake(member: TeamMember): void {
    if (member.busy || member.stopped || this._controller.signal.aborted) return
    if (this.mailbox.pending(member.name) === 0) return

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
    while (!member.stopped && !this._controller.signal.aborted) {
      const mail = this.mailbox.drain(member.name)
      if (mail.length === 0) return
      await this._runTurn(member, mail)
    }
  }

  /**
   * Runs one turn and reports its outcome to the lead.
   *
   * A turn that ends with more mail waiting reports nothing — the next turn covers it, so the lead
   * is not told a teammate is idle when it is about to work again.
   */
  private async _runTurn(member: TeamMember, mail: TeamMessage[]): Promise<void> {
    try {
      const result = await member.agent.invoke(renderInbox(mail), { cancelSignal: this._controller.signal })
      if (member.stopped || this.mailbox.pending(member.name) > 0) return
      this._report(member, 'idle', result.toString())
    } catch (error) {
      if (this._controller.signal.aborted) return
      const message = errorMessage(error)
      logger.warn(`teammate=<${member.name}>, error=<${message}> | teammate turn failed`)
      this._report(member, 'error', `Turn failed: ${message}`)
    }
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

function renderMessage(message: TeamMessage): string {
  const header = message.kind === 'message' ? `Message from ${message.from}` : `${message.kind} from ${message.from}`
  return `[${header}]\n${message.text}`
}
