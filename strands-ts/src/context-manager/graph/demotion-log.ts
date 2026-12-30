/**
 * The demotion log of `Offload.graph`: one record per Card demoted, kept in `agent.appState` so a script that holds
 * only the agent can read it, and saved with the session like any app state.
 */

import type { LocalAgent } from '../../types/agent.js'
import type { Resolution } from './types.js'

/**
 * Key of the demotion log in `agent.appState`: an array of {@link Demotion}.
 *
 * @experimental
 */
export const DEMOTION_LOG_KEY = 'strands:context-graph-demotions'

interface DemotionState {
  [DEMOTION_LOG_KEY]: Demotion[]
}

/**
 * One demotion of a Card by `Offload.graph`. On the project path a Card is logged once per demotion episode, when it
 * moves to a lower rung than the call before showed, not on each call it stays there.
 *
 * @experimental
 */
export interface Demotion {
  cardId: string
  /** The turn the conversation was in when the Card was demoted. */
  turn: number
  /** The Card's score in that pass; the lowest scores are demoted first. */
  score: number
  /** Size of the Card at full resolution, in tokens. */
  tokens: number
  from: Resolution
  to: Resolution
  delivery: 'commit' | 'project'
  /** Whether the model has since passed this Card's id or tool use id to `retrieve_context`. */
  retrieved: boolean
  /** Whether a later tool call has since named the same path as the call behind this Card. */
  reread: boolean
}

/**
 * The agent's demotion log.
 *
 * @param agent - The agent
 * @returns Its demotions, oldest first
 * @internal
 */
export function readDemotions(agent: Pick<LocalAgent, 'appState'>): Demotion[] {
  return agent.appState.get<DemotionState>(DEMOTION_LOG_KEY) ?? []
}

/** Appends demotions to the agent's log. */
export function logDemotions(agent: Pick<LocalAgent, 'appState'>, demotions: readonly Demotion[]): void {
  if (demotions.length === 0) return
  agent.appState.set(DEMOTION_LOG_KEY, [...readDemotions(agent), ...demotions])
}

/** Marks every logged demotion of a Card as retrieved. */
export function markRetrieved(agent: Pick<LocalAgent, 'appState'>, cardId: string): void {
  const log = readDemotions(agent)
  if (!log.some((entry) => entry.cardId === cardId && !entry.retrieved)) return
  agent.appState.set(
    DEMOTION_LOG_KEY,
    log.map((entry) => (entry.cardId === cardId ? { ...entry, retrieved: true } : entry))
  )
}

/** Marks every logged demotion `matches` selects as re-read. */
export function markReread(agent: Pick<LocalAgent, 'appState'>, matches: (demotion: Demotion) => boolean): void {
  const log = readDemotions(agent)
  if (!log.some((entry) => !entry.reread && matches(entry))) return
  agent.appState.set(
    DEMOTION_LOG_KEY,
    log.map((entry) => (matches(entry) ? { ...entry, reread: true } : entry))
  )
}
