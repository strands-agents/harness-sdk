/**
 * `Offload.graph`: under pressure, demotes the context graph's artifact Cards (tool results) to a description or a
 * title, lowest score first, until the request fits a target.
 */

import { logger } from '../../../logging/logger.js'
import { BeforeToolCallEvent } from '../../../hooks/events.js'
import { DEFAULT_CONTEXT_WINDOW_LIMIT } from '../../../models/defaults.js'
import { countRequestTokens } from '../../../models/model-proxy.js'
import { isPinned } from '../../../conversation-manager/compression/pin-message.js'
import { holdsToolReference } from '../../../models/tool-references.js'
import { Message, ToolResultBlock, ToolUseBlock } from '../../../types/messages.js'
import type { ContentBlock, OffloadedBlock } from '../../../types/messages.js'
import type { Model } from '../../../models/model.js'
import type { LocalAgent } from '../../../types/agent.js'
import type { Archive } from '../../archive.js'
import type { AgentGraph } from '../../graph/agent-graph.js'
import { RANK, type ContextGraph } from '../../graph/context-graph.js'
import { logDemotions, markReread, markRetrieved, type Demotion } from '../../graph/demotion-log.js'
import { CHARS_PER_TOKEN, isTurnBoundary, textOf } from '../../graph/scan.js'
import type { Card, Link, LinkKind, Resolution } from '../../graph/types.js'
import { isOffloaded, offloadPlaceholder } from '../../placeholder.js'
import { archivedText, RETRIEVAL_TOOL_NAME } from '../../retrieval-tool.js'
import type { ContextState } from '../../types.js'
import type { OffloadStrategy } from './base.js'
import {
  parseCondition,
  ParsedCondition,
  ResolvedConditions,
  type OffloadConditions,
  type Percent,
} from './conditions.js'
import { pathsOf } from '../../graph/describe.js'
import { buildToolNameMap } from './target.js'

const DEFAULT_TRIGGER: OffloadConditions = { contextUtilization: '85%' }
const DEFAULT_TARGET: Percent = '70%'
const DEFAULT_MIN_RECLAIM = 1_000
const DEFAULT_PRESERVE_RECENT = 4
/** Neighbors a demoted Card's placeholder lists. */
const MAX_PLACEHOLDER_LINKS = 5
const STRUCTURAL_LINKS: ReadonlySet<LinkKind> = new Set(['follows', 'tool'])

const NEXT_RUNG: Record<Resolution, Resolution | undefined> = {
  full: 'description',
  description: 'title',
  title: undefined,
}

/**
 * Configuration of `Offload.graph`.
 *
 * @experimental
 */
export interface GraphOffloadConfig {
  /**
   * How a demotion reaches the model. `'commit'` rewrites the tool results in `agent.messages` into placeholders, once,
   * when the strategy's `contextUtilization` condition is met or the context overflows, and never raises a rung
   * again. `'project'` leaves `agent.messages` alone and renders a per-call view, so a Card comes back to full on a
   * later call when the conversation fits. Defaults to `'commit'`.
   */
  delivery?: 'commit' | 'project'
  /**
   * Utilization to demote down to: a `'N%'` share of the context window, or a token count. `Infinity` never demotes.
   * Defaults to `'70%'`, so a commit pass leaves room before the trigger fires again.
   */
  target?: Percent | number
  /** Commit only: the least a pass may reclaim, in tokens; a pass that would reclaim less makes no edit. Defaults to 1,000. */
  minReclaim?: number
  /** Artifact Cards, newest first, that are never demoted. Defaults to 4. */
  preserveRecent?: number
}

/** Where a tool result sits in the messages. */
interface Spot {
  index: number
  block: ToolResultBlock
  message: Message
  blockIndex: number
}

/** A Card the strategy may demote, and where its tool result sits. */
interface Candidate extends Omit<Spot, 'index'> {
  card: Card
  toolUseId: string
  rung: Resolution
}

/** A Card the pass chose to demote, and the rung it ends on. */
interface Demoted {
  candidate: Candidate
  to: Resolution
  score: number
}

interface Pass {
  demoted: Demoted[]
  reclaimed: number
  turn: number
}

/** What the strategy keeps for one agent: its graph and archive, and the view it renders on the project path. */
interface AgentRun {
  agentGraph: AgentGraph
  archive: Archive
  rungs: Map<string, Resolution>
  views: Map<string, OffloadedBlock>
  /** The request's token count when the context last overflowed; the request counts as full until it drops below. */
  overflowedAt: number | undefined
}

/**
 * Demotes artifact Cards under pressure. Subject Cards (a turn's dialogue) and span Cards are not demoted in this
 * version: only tool results shrink.
 *
 * Needs `graph` in the `ContextManagerConfig` and the archive, since a demoted result is read back through
 * `retrieve_context`. Cards are ranked by the `scorer` of the `graph` config. Never demoted: the first message, pinned messages, tool
 * results the model has not answered yet, results another strategy already offloaded, and the newest
 * `preserveRecent` artifact Cards. Every demotion is logged in `agent.appState` under `DEMOTION_LOG_KEY`.
 *
 * @internal
 */
export class GraphOffloadStrategy implements OffloadStrategy {
  readonly name = 'offload:graph'
  private readonly _conditions: ResolvedConditions
  private readonly _delivery: 'commit' | 'project'
  private readonly _target: ParsedCondition | undefined
  private readonly _minReclaim: number
  private readonly _preserveRecent: number
  private readonly _config: GraphOffloadConfig
  private readonly _runs = new WeakMap<LocalAgent, AgentRun>()

  /**
   * @param config - The strategy's configuration
   * @param conditions - When it fires; at 85% utilization when omitted
   * @throws Error when `target` or a condition is invalid, or `conditions` holds more than `contextUtilization`
   */
  constructor(config: GraphOffloadConfig = {}, conditions: OffloadConditions = DEFAULT_TRIGGER) {
    if (conditions.blockThreshold !== undefined || conditions.preserveRecent !== undefined) {
      throw new Error('Offload.graph takes only contextUtilization in .when(); set preserveRecent in its config')
    }
    this._config = config
    this._conditions = new ResolvedConditions(conditions)
    this._delivery = config.delivery ?? 'commit'
    this._target =
      config.target === Infinity
        ? undefined
        : parseCondition('contextUtilization', config.target ?? DEFAULT_TARGET, 'target')
    this._minReclaim = config.minReclaim ?? DEFAULT_MIN_RECLAIM
    this._preserveRecent = config.preserveRecent ?? DEFAULT_PRESERVE_RECENT
  }

  when(conditions?: OffloadConditions): GraphOffloadStrategy {
    return new GraphOffloadStrategy(this._config, conditions)
  }

  /**
   * @throws Error when the agent's context manager has no `graph` or no archive, or `contextUtilization` is a token
   *   count larger than the model's context window
   */
  init(agent: LocalAgent, archive?: Archive): void {
    const agentGraph = agent.contextManager?._graphFor(agent)
    if (!agentGraph) {
      throw new Error("Offload.graph needs the context graph; add graph: {} to the ContextManager's config")
    }
    if (!archive) {
      throw new Error('Offload.graph needs the archive to read demoted results back; do not set archive: false')
    }
    this._conditions.checkFits(agent)
    this._runs.set(agent, { agentGraph, archive, rungs: new Map(), views: new Map(), overflowedAt: undefined })
    agent.addHook(BeforeToolCallEvent, (event) => {
      const path = callPath(event.toolUse)
      if (path !== undefined)
        markReread(event.agent, ({ cardId }) => pathOfCard(agentGraph.graph, event.agent, cardId) === path)
      const reference = (event.toolUse.input as { reference?: unknown } | null)?.reference
      if (event.toolUse.name !== RETRIEVAL_TOOL_NAME || typeof reference !== 'string') return
      const card = agentGraph.graph.resolve(reference.trim())
      if (card) markRetrieved(event.agent, card.id)
    })
  }

  async apply(context: ContextState): Promise<boolean> {
    const run = this._runs.get(context.agent)
    if (!run) return false
    const earlier = new Map(run.rungs)
    run.rungs.clear()
    run.views.clear()
    const pass = await this._plan(context, run)
    if (!pass) return false
    if (this._delivery === 'commit') return this._commit(context, run, pass)
    return this._project(context.agent, run, pass, earlier)
  }

  /**
   * The messages one model call sends: `messages` with each tool result the project path demoted shown as its
   * placeholder. Without a project pass, `messages` itself.
   *
   * @param agent - The agent making the call
   * @param messages - The agent's messages
   * @param _model - The call's model
   * @returns The call's messages
   * @internal
   */
  callMessages(agent: LocalAgent, messages: Message[], _model: Model): Message[] {
    const views = this._runs.get(agent)?.views
    if (!views?.size) return messages
    return messages.map((message) => projectMessage(message, views))
  }

  /** The Cards to demote and the rung each ends on, or undefined when the request is under the trigger or fits. */
  private async _plan(context: ContextState, run: AgentRun): Promise<Pass | undefined> {
    const { agent, messages } = context
    if (!this._target) return undefined
    const limit = agent.model.modelInfo.limits?.contextWindow || DEFAULT_CONTEXT_WINDOW_LIMIT
    const counted = await countRequestTokens(agent, messages)
    if (context.overflow === true) run.overflowedAt = counted
    const saturated = run.overflowedAt !== undefined && counted >= run.overflowedAt
    if (!saturated) run.overflowedAt = undefined
    // An overflow means the count undershot the request, so the request is taken to fill the window until it shrinks.
    const tokens = saturated ? Math.max(counted, limit) : counted
    if (!this._conditions.reached({ ...context, utilization: agent.model.estimateUtilization(tokens) }))
      return undefined
    const excess = tokens - this._target.of(limit)
    if (excess <= 0) return undefined

    const graph = await run.agentGraph.sync()
    const candidates = this._candidates(graph, messages, this._delivery === 'commit')
    const scores = await this._scores(graph, run, messages, candidates)
    const score = (candidate: Candidate): number => scores.get(candidate.card.id) ?? 0
    const ranked = [...candidates].sort((left, right) => score(left) - score(right))
    const rungs = chooseRungs(graph, ranked, excess)
    const demoted = ranked.flatMap((candidate) => {
      const to = rungs.get(candidate.card.id) ?? candidate.rung
      return to === candidate.rung ? [] : [{ candidate, to, score: score(candidate) }]
    })
    const reclaimed = demoted.reduce(
      (total, { candidate, to }) => total + savingOf(graph, candidate.card, candidate.rung, to),
      0
    )
    return { demoted, reclaimed, turn: currentTurn(graph) }
  }

  /** Artifact Cards whose result may be demoted, oldest first, with the rung each is on. */
  private _candidates(graph: ContextGraph, messages: Message[], committed: boolean): Candidate[] {
    const spots = toolResultSpots(messages)
    const answered = messages.map((message) => message.role).lastIndexOf('assistant')
    const toolNames = buildToolNameMap(messages)
    const live = graph.cards.flatMap((card) => {
      const spot = card.kind === 'artifact' && card.toolUseId ? spots.get(card.toolUseId) : undefined
      return spot ? [{ card, toolUseId: spot.block.toolUseId, ...spot }] : []
    })
    return live.slice(0, Math.max(0, live.length - this._preserveRecent)).flatMap(({ card, toolUseId, ...spot }) => {
      const demotable =
        spot.index > 0 &&
        spot.index < answered &&
        !isPinned(messages, spot.index) &&
        toolNames.get(toolUseId) !== RETRIEVAL_TOOL_NAME &&
        !holdsToolReference(spot.block) &&
        !spot.block.content.some((item) => isOffloaded(item) && item.method !== 'graph')
      const rung = committed ? graph.committedResolution(card.id) : 'full'
      return demotable
        ? [{ card, toolUseId, rung, block: spot.block, message: spot.message, blockIndex: spot.blockIndex }]
        : []
    })
  }

  /** A score per candidate, from the graph's scorer; by age, oldest lowest, when the scorer fails. */
  private async _scores(
    graph: ContextGraph,
    run: AgentRun,
    messages: Message[],
    candidates: Candidate[]
  ): Promise<Map<string, number>> {
    try {
      const contents = await originalTexts(graph, run.archive)
      const scored = await run.agentGraph.scorer.score({ graph, question: turnQuestion(messages), contents })
      return new Map(candidates.map(({ card }) => [card.id, scored.get(card.id) ?? 0]))
    } catch (error) {
      logger.warn(`strategy=<${this.name}>, error=<${error}> | scorer failed, scoring by age`)
      return new Map(candidates.map(({ card }, age) => [card.id, age]))
    }
  }

  private async _commit(context: ContextState, run: AgentRun, pass: Pass): Promise<boolean> {
    if (pass.demoted.length === 0 || pass.reclaimed < this._minReclaim) return false
    for (const { candidate, to } of pass.demoted) {
      const { card, block, message, blockIndex } = candidate
      await run.archive.ensureArchived(block, message, blockIndex)
      ;(message.content as ContentBlock[])[blockIndex] = block.with({
        content: [placeholderOf(run.agentGraph.graph, card, to)],
      })
      run.agentGraph.graph.commit(card.id, to)
    }
    logDemotions(
      context.agent,
      demotionsOf(pass, 'commit', (candidate) => candidate.rung)
    )
    await run.agentGraph.sync()
    logger.debug(
      `strategy=<${this.name}>, cards=<${pass.demoted.length}>, reclaimed=<${pass.reclaimed}> | committed demotions`
    )
    return true
  }

  private _project(agent: LocalAgent, run: AgentRun, pass: Pass, earlier: Map<string, Resolution>): boolean {
    for (const { candidate, to } of pass.demoted) {
      run.rungs.set(candidate.card.id, to)
      run.views.set(candidate.toolUseId, placeholderOf(run.agentGraph.graph, candidate.card, to))
    }
    const shownBefore = (candidate: Candidate): Resolution => earlier.get(candidate.card.id) ?? 'full'
    logDemotions(
      agent,
      demotionsOf(pass, 'project', shownBefore).filter((demotion) => RANK[demotion.to] > RANK[demotion.from])
    )
    return (
      pass.demoted.length !== earlier.size ||
      pass.demoted.some(({ candidate, to }) => earlier.get(candidate.card.id) !== to)
    )
  }
}

/** The path named by the tool call behind a Card, resolved from the graph as it stands without syncing. */
function pathOfCard(graph: ContextGraph, agent: LocalAgent, cardId: string): string | undefined {
  const toolUseId = graph.card(cardId)?.toolUseId
  const call = toolUseId === undefined ? undefined : findToolUse(agent.messages, toolUseId)
  return call && callPath(call)
}

function demotionsOf(
  pass: Pass,
  delivery: Demotion['delivery'],
  from: (candidate: Candidate) => Resolution
): Demotion[] {
  return pass.demoted.map(({ candidate, to, score }) => ({
    cardId: candidate.card.id,
    turn: pass.turn,
    score,
    tokens: candidate.card.tokens,
    from: from(candidate),
    to,
    delivery,
    retrieved: false,
    reread: false,
  }))
}

/**
 * Moves candidates down one rung at a time, lowest score first, until `excess` tokens are reclaimed: every Card to
 * its description before any to its title. A move that would save nothing is skipped.
 */
function chooseRungs(graph: ContextGraph, ranked: Candidate[], excess: number): Map<string, Resolution> {
  const rungs = new Map(ranked.map(({ card, rung }) => [card.id, rung]))
  let remaining = excess
  for (let sweep = 0; sweep < 2; sweep++) {
    for (const { card } of ranked) {
      if (remaining <= 0) return rungs
      const current = rungs.get(card.id) ?? 'title'
      const next = NEXT_RUNG[current]
      const saving = next ? savingOf(graph, card, current, next) : 0
      if (!next || saving <= 0) continue
      rungs.set(card.id, next)
      remaining -= saving
    }
  }
  return rungs
}

function savingOf(graph: ContextGraph, card: Card, from: Resolution, to: Resolution): number {
  return tokensAt(graph, card, from) - tokensAt(graph, card, to)
}

function tokensAt(graph: ContextGraph, card: Card, rung: Resolution): number {
  return rung === 'full' ? card.tokens : Math.ceil(placeholderOf(graph, card, rung).text.length / CHARS_PER_TOKEN)
}

/**
 * The block a demoted result shows: `[card <id>] <title>: <description> links: <id> (<label>), ... [ref: <id>]`, or
 * without the description. The links part is left out when the Card has none.
 */
function placeholderOf(graph: ContextGraph, card: Card, rung: Resolution): OffloadedBlock {
  const head = `[card ${card.id}] ${card.title}`
  const shown = rung === 'description' ? `${head}: ${card.description}` : head
  const neighbors = neighborsOf(graph, card)
  return offloadPlaceholder('graph', neighbors ? `${shown} links: ${neighbors}` : shown, card.id, card.tokens)
}

/**
 * The Card's linked Cards in both directions, one entry each, at most {@link MAX_PLACEHOLDER_LINKS}. Cards that are not
 * `retrieve_context` results come first, since a result copies the content of the Card it fetched and would crowd out
 * what the Card is about; then higher link weight, then a label fewer Cards share, then the oldest Card. The turn
 * structure (`follows`, `tool`) is left out: it ties every result to its turn and says nothing of what the result is
 * about.
 */
function neighborsOf(graph: ContextGraph, card: Card): string {
  const position = new Map(graph.cards.map((each, index) => [each.id, index]))
  const sharing = cardsPerLabel(graph.links)
  const isResult = (id: string): number => {
    const other = graph.card(id)
    return other?.kind === 'artifact' && other.toolNames.includes(RETRIEVAL_TOOL_NAME) ? 1 : 0
  }
  const sharedBy = (link: Link): number => (link.label ? (sharing.get(link.label)?.size ?? 0) : 0)
  return [...strongestLinks(graph, card)]
    .sort(
      ([left, a], [right, b]) =>
        isResult(left) - isResult(right) ||
        b.weight - a.weight ||
        sharedBy(a) - sharedBy(b) ||
        (position.get(left) ?? 0) - (position.get(right) ?? 0)
    )
    .slice(0, MAX_PLACEHOLDER_LINKS)
    .map(([id, link]) => (link.label ? `${id} (${link.label})` : id))
    .join(', ')
}

/** The highest-weight non-structural link between the Card and each other Card, by that Card's id. */
export function strongestLinks(graph: ContextGraph, card: Card): Map<string, Link> {
  const best = new Map<string, Link>()
  for (const link of graph.links) {
    const other = link.from === card.id ? link.to : link.from
    if (STRUCTURAL_LINKS.has(link.kind) || (link.from !== card.id && link.to !== card.id) || other === card.id) continue
    if (link.weight > (best.get(other)?.weight ?? -1)) best.set(other, link)
  }
  return best
}

/** The Cards each link label connects. */
function cardsPerLabel(links: readonly Link[]): Map<string, Set<string>> {
  const cards = new Map<string, Set<string>>()
  for (const { label, from, to } of links) {
    if (label) cards.set(label, (cards.get(label) ?? new Set()).add(from).add(to))
  }
  return cards
}

function projectMessage(message: Message, views: ReadonlyMap<string, OffloadedBlock>): Message {
  const content = message.content.map((block) => {
    const view = block instanceof ToolResultBlock ? views.get(block.toolUseId) : undefined
    return block instanceof ToolResultBlock && view ? block.with({ content: [view] }) : block
  })
  return content.some((block, index) => block !== message.content[index]) ? message.with({ content }) : message
}

/** Where each tool result sits: its message, the message's index and the block's index, by tool use id. */
function toolResultSpots(messages: Message[]): Map<string, Spot> {
  const spots = new Map<string, Spot>()
  for (const [index, message] of messages.entries()) {
    for (const [blockIndex, block] of message.content.entries()) {
      if (block instanceof ToolResultBlock) spots.set(block.toolUseId, { index, block, message, blockIndex })
    }
  }
  return spots
}

/** The original content of every Card, by id, as the scorer reads it. */
export async function originalTexts(graph: ContextGraph, archive: Archive): Promise<Map<string, string>> {
  const contents = new Map<string, string>()
  for (const card of graph.cards) contents.set(card.id, await originalText(graph, archive, card))
  return contents
}

/** A Card's content before any demotion: live for a Card still at full, read from the archive for a demoted one. */
export async function originalText(graph: ContextGraph, archive: Archive, card: Card): Promise<string> {
  if (card.toolUseId && graph.committedResolution(card.id) !== 'full') return archivedText(archive, card.toolUseId)
  return graph.contentOf(card.id)?.text ?? ''
}

/** The prompt that opened the turn, and the latest assistant message. */
export function turnQuestion(messages: Message[]): string {
  const opener = messages.filter(isTurnBoundary).at(-1)
  const assistant = messages.filter((message) => message.role === 'assistant').at(-1)
  return [opener, assistant]
    .map((message) => (message ? textOf(message.content) : undefined))
    .filter(Boolean)
    .join('\n')
}

export function currentTurn(graph: ContextGraph): number {
  return graph.cards.filter((card) => card.kind === 'subject').at(-1)?.turn ?? 0
}

function findToolUse(messages: readonly Message[], toolUseId: string): ToolUseBlock | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    for (const block of messages[index]!.content) {
      if (block instanceof ToolUseBlock && block.toolUseId === toolUseId) return block
    }
  }
  return undefined
}

function callPath(call: Pick<ToolUseBlock, 'input' | 'name'>): string | undefined {
  const path = pathsOf(call.input)[0]
  if (path || !call.input || typeof call.input !== 'object') return path
  const input = call.input as Record<string, unknown>
  const command = input.command ?? input.cmd
  if (typeof command !== 'string' || /[|;&><]/.test(command)) return undefined
  return /^cat\s+(?!-)(\S+)\s*$/.exec(command.trim())?.[1]
}
