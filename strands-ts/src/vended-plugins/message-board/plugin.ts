/**
 * Message board plugin: a shared channel agents post to by subject rather than by recipient.
 *
 * A `board_post` tool records what one agent learned; `board_read` pulls back what peers recorded
 * about a subject. An internal {@link ContextInjector} re-renders the index — subject, author,
 * claim — at intervals, so an agent knows what is on the board without a post from every peer
 * landing in its context.
 *
 * The backend is what scopes the board. By default each agent keeps its own in `appState`, which is
 * only useful as a notebook; point `storage` at a shared backend and the same plugin gives several
 * agents one channel. That is the case it exists for.
 *
 * It is a board, not a mailbox: reading takes nothing off it, a post reaches an agent that starts
 * after it was written, and no agent can push text into a peer's context — a peer reads its own
 * index on its own turn.
 */

import { z } from 'zod'
import { tool } from '../../tools/tool-factory.js'
import { ContextInjector } from '../context-injector/plugin.js'
import { AppStateStorage } from '../todos/app-state-storage.js'
import { Board, BOARD_INDEX_LIMIT, renderEntries } from './board.js'
import type { Plugin } from '../../plugins/plugin.js'
import type { InvokableAgent, LocalAgent } from '../../types/agent.js'
import type { Storage } from '../../storage/storage.js'
import type { Tool } from '../../tools/tool.js'
import type { InjectionContext } from '../../injection/types.js'
import type { ContentBlockData } from '../../types/messages.js'

const STATE_KEY = 'board'
const DEFAULT_NAME = 'strands:message-board'
const DEFAULT_REMINDER_INTERVAL = 10
const DEFAULT_AUTHOR = 'agent'
const TOOL_NAMES = ['board_post', 'board_read']

/** Configuration for the {@link MessageBoard} plugin. */
export interface MessageBoardConfig {
  /**
   * Plugin name. It also tags the index blocks the plugin injects, and that tag keeps a retry or a
   * restored session from injecting a second copy, so keep it stable. Defaults to
   * `'strands:message-board'`.
   */
  name?: string
  /** Key the board is stored under. Defaults to `'board'`. */
  stateKey?: string
  /**
   * Name stamped on this agent's posts. Peers see it as the author and query by it. Defaults to the
   * agent's own `name`, or `'agent'` when it has none.
   *
   * Set it explicitly when several agents share one board and you cannot rely on every one of them
   * carrying a name — an unnamed agent would otherwise post under the default and be
   * indistinguishable from its peers.
   */
  author?: string
  /**
   * Re-render the index every this many model calls, counted from the call that last showed it.
   * Must be a positive integer. Defaults to `10`.
   */
  reminderInterval?: number
  /**
   * Backend the board is persisted to. A configured backend is shared by every agent the plugin is
   * attached to; by default each agent keeps its own board in its `appState`.
   */
  storage?: Storage
}

/**
 * Gives the agent `board_post` and `board_read`, and keeps the board's index in view.
 *
 * Point `storage` at a backend several agents share and the board becomes the channel none of them
 * has to address: a post costs one call no matter how many peers read it, and it still reaches a
 * peer created after it was written. Sharing one instance across agents is safe, but every agent
 * then posts under the same `author` unless each carries its own `name`.
 *
 * An index changes the tail of the request it is sent with. On a provider without explicit cache
 * points that moves the cached prefix boundary, so a lower `reminderInterval` trades cache hits
 * and tokens for a fresher index.
 *
 * @example
 * ```typescript
 * import { Agent } from '@strands-agents/sdk'
 * import { InMemoryStorage } from '@strands-agents/sdk'
 * import { MessageBoard } from '@strands-agents/sdk/vended-plugins/message-board'
 *
 * const storage = new InMemoryStorage()
 * const reviewer = new Agent({ model, name: 'reviewer', plugins: [new MessageBoard({ storage })] })
 * const fixer = new Agent({ model, name: 'fixer', plugins: [new MessageBoard({ storage })] })
 * ```
 */
export class MessageBoard implements Plugin {
  readonly name: string
  private readonly _stateKey: string
  private readonly _author: string | undefined
  private readonly _reminderInterval: number
  private readonly _injectorName: string
  private readonly _shared: Board | undefined
  // Per-agent boards for the default backend. Holding them keeps one serialized write queue each.
  private readonly _private = new WeakMap<LocalAgent, Board>()

  /** @throws Error if `reminderInterval` is not a positive integer. */
  constructor(config: MessageBoardConfig = {}) {
    const reminderInterval = config.reminderInterval ?? DEFAULT_REMINDER_INTERVAL
    if (!Number.isInteger(reminderInterval) || reminderInterval < 1) {
      throw new Error(`reminderInterval=<${reminderInterval}> | must be a positive integer`)
    }
    this.name = config.name ?? DEFAULT_NAME
    this._stateKey = config.stateKey ?? STATE_KEY
    this._author = config.author
    this._reminderInterval = reminderInterval
    this._injectorName = `${this.name}:injector`
    this._shared = config.storage ? this._buildBoard(config.storage) : undefined
  }

  initAgent(agent: LocalAgent): void {
    new ContextInjector({
      name: this._injectorName,
      trigger: (context): boolean => this._indexDue(context),
      renderContent: async (context): Promise<string | undefined> => this._renderIndex(context),
    }).initAgent(agent)
  }

  getTools(): Tool[] {
    return [this._postTool(), this._readTool()]
  }

  /**
   * The board `agent` posts to and reads — the shared one when a backend is configured, otherwise
   * the agent's own.
   *
   * @param agent - The agent whose board to resolve
   * @returns The board backing this agent
   */
  board(agent: LocalAgent): Board {
    if (this._shared) {
      return this._shared
    }
    const existing = this._private.get(agent)
    if (existing) {
      return existing
    }
    const board = this._buildBoard(new AppStateStorage(agent.appState))
    this._private.set(agent, board)
    return board
  }

  private _buildBoard(storage: Storage): Board {
    return new Board({ storage, key: this._stateKey })
  }

  /** The name posts are stamped with, which no tool input can override. */
  private _authorOf(agent: LocalAgent): string {
    // `LocalAgent` declares no name; a concrete `Agent` carries one, so read it structurally.
    const named = agent as Partial<Pick<InvokableAgent, 'name'>>
    return this._author ?? named.name ?? DEFAULT_AUTHOR
  }

  private _postTool(): Tool {
    return tool({
      name: 'board_post',
      description:
        'Record something others working alongside you should know: what you found, what you concluded, or ' +
        'what you are handing over. A post is addressed to a subject rather than to a peer, so it costs one ' +
        'call however many read it, and it reaches anyone who starts after you wrote it.',
      inputSchema: z.object({
        subject: z
          .string()
          .describe(
            'What it is about — a file path, module, or task id. Peers look it up by this, so name it as they would.'
          ),
        claim: z.string().describe('The point, in one line: "fails on empty input".'),
        body: z.string().optional().describe('The detail behind the claim, read by whoever asks about this subject.'),
      }),
      callback: async (input, context) => {
        if (!context) throw new Error('Tool context is required for board_post.')
        const entry = await this.board(context.agent).post({
          author: this._authorOf(context.agent),
          subject: input.subject,
          claim: input.claim,
          ...(input.body !== undefined && { body: input.body }),
        })
        return `Posted ${entry.id} on ${entry.subject}, as ${entry.author}.`
      },
    })
  }

  private _readTool(): Tool {
    return tool({
      name: 'board_read',
      description:
        'Read what has been posted, with the detail the index lines leave out. Check the board for a file or ' +
        'module before you start work on it — someone may already have found what you are about to work out. ' +
        'Narrowing by subject is how you pull the body behind a line you saw.',
      inputSchema: z.object({
        subject: z
          .string()
          .optional()
          .describe('Only posts whose subject contains this. Omit to read the whole board.'),
        author: z.string().optional().describe('Only posts by this author.'),
        limit: z.number().int().positive().optional().describe('At most this many, keeping the most recent.'),
      }),
      callback: async (input, context) => {
        if (!context) throw new Error('Tool context is required for board_read.')
        const entries = await this.board(context.agent).read({
          ...(input.subject !== undefined && { subject: input.subject }),
          ...(input.author !== undefined && { author: input.author }),
          ...(input.limit !== undefined && { limit: input.limit }),
        })
        return renderEntries(entries)
      },
    })
  }

  /**
   * Whether `reminderInterval` model calls have passed since the conversation last showed the index.
   * Read from the messages rather than a counter, so there is no state to restore. Whether there is
   * anything to show is left to `renderContent`, which can read the backend.
   */
  private _indexDue(context: InjectionContext): boolean {
    let callsSinceShown = 0
    for (let index = context.messages.length - 1; index >= 0; index--) {
      const message = context.messages[index]!
      if (message.content.some((block) => this._showsBoard(block))) {
        return callsSinceShown >= this._reminderInterval
      }
      if (message.role === 'assistant') {
        callsSinceShown += 1
      }
    }
    return true
  }

  private _showsBoard(block: ContentBlockData): boolean {
    if ('injected' in block) {
      return block.injected.source === this._injectorName
    }
    return 'toolUse' in block && TOOL_NAMES.includes(block.toolUse.name)
  }

  private async _renderIndex(context: InjectionContext): Promise<string | undefined> {
    const board = this.board(context.agent)
    const entries = await board.read({ limit: BOARD_INDEX_LIMIT })
    if (entries.length === 0) {
      return undefined
    }
    return (
      '<system-reminder>\nPosted to the board:\n' +
      `${await board.render()}\n` +
      'Read a subject with board_read before working on it, and post what you find.\n</system-reminder>'
    )
  }
}
