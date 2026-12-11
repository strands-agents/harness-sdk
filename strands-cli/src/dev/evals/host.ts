import type { ChatToolInfo } from '../../agent/types.js'
import type { DevChatCommandContext } from '../../ui/chat/types.js'
import type { EvalsBrowserPlace } from './model.js'
import type { DevWorkspace } from '../workspace.js'
import type { EvalsUiDependencies } from './sessions/evals-ui.js'
import type { EvalsExperimentDependencies } from './runs/experiment.js'
import type { EvalsOptimizationDependencies } from './runs/optimize.js'
import type { EvaluationDependencies } from './runs/evaluate.js'

export interface EvalsAgentFacts {
  description?: string
  model?: string
  sessionId?: string
  sessionDirectory?: string
  tools?: readonly ChatToolInfo[]
}

export type EvalsSessionDependencies = EvalsExperimentDependencies &
  EvaluationDependencies &
  EvalsOptimizationDependencies & {}

/** The settings of the workspace that the dev sessions go by. They are read when needed, so a change counts at once. */
export interface EvalsDevSettings {
  /** A finished optimization's edits are written without a review. */
  readonly autoAcceptOptimizationResults?: boolean
  /** An optimization starts by itself every this many chat turns; 0 starts none. */
  readonly autoOptimize?: number
}

export interface EvalsSessionHost {
  readonly workspace: DevWorkspace
  readonly agent: () => EvalsAgentFacts
  readonly settings?: () => EvalsDevSettings
  readonly context?: DevChatCommandContext
  readonly dependencies?: EvalsSessionDependencies
  readonly evalsUi?: EvalsUiDependencies
  /** The evals UI address of a place, once the UI is ready. */
  readonly evalsLink?: (place: EvalsBrowserPlace, runFolder?: string) => string | undefined
}

export type EvalsHost = () => EvalsSessionHost

export const announce = (host: EvalsSessionHost, status: 'success' | 'error', text: string): void => {
  host.context?.report(status, text)
}

export const evalsLinkText = (host: EvalsSessionHost, place: EvalsBrowserPlace, runFolder?: string): string => {
  const link = host.evalsLink?.(place, runFolder)
  return link ? `\nevals UI: ${link}` : ''
}

export const firstLine = (text: string): string =>
  text
    .split('\n')
    .find((line) => line.trim())
    ?.trim() ?? text

export const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`

/** A score this close to zero is what the arithmetic that averaged a tie left over. */
const NOISE = 1e-9
const MOST_DECIMALS = 20

/** Two decimals, or as many as show two significant digits of the smallest score under 0.1. */
const decimalsOf = (scores: readonly number[]): number => {
  const smallest = Math.min(...scores.map(Math.abs).filter((size) => size >= NOISE))
  return smallest < 0.1 ? 1 - Math.floor(Math.log10(smallest)) : 2
}

const collide = (scores: readonly number[], texts: readonly string[]): boolean =>
  texts.some((text, i) =>
    texts.some((other, j) => j > i && other === text && Math.abs(scores[i]! - scores[j]!) >= NOISE)
  )

/**
 * Scores shown side by side, with the same decimals: two, or two significant digits of the smallest under 0.1, so a
 * small score such as a cost in dollars shows. Scores that differ get more decimals until they read differently.
 */
export const scoreTexts = (...scores: readonly number[]): string[] => {
  const values = scores.map((score) => (Math.abs(score) < NOISE ? 0 : score))
  let decimals = decimalsOf(values)
  let texts = values.map((value) => value.toFixed(decimals))
  while (decimals < MOST_DECIMALS && collide(values, texts)) {
    decimals += 1
    texts = values.map((value) => value.toFixed(decimals))
  }
  return texts
}

/** A run that only minimized a metric shows that metric's mean, which its score is with the sign turned. */
export const shownScore = (score: number, minimized: string | undefined): number => (minimized ? -score : score)

const FILE_TOOLS: ReadonlySet<string> = new Set(['shell', 'write', 'edit'])
const listed = new Intl.ListFormat('en', { type: 'conjunction' })

export const evalsFileChangeWarning = ({ workspace, agent }: EvalsSessionHost): string | undefined => {
  const tools = [...new Set((agent().tools ?? []).map(({ name }) => name).filter((name) => FILE_TOOLS.has(name)))]
  if (tools.length === 0) return undefined
  return (
    `Evaluations and optimizations run this agent in ${workspace.root}, and its ${listed.format(tools)} ` +
    `${tools.length === 1 ? 'tool' : 'tools'} can change files there.`
  )
}
