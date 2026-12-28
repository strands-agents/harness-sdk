/**
 * Binds a {@link ContextGraph} to one agent: loads it from `agent.appState` on first use, keeps it in line with the
 * agent's messages, and saves it back after each sync.
 *
 * @internal
 */

import { logger } from '../../logging/logger.js'
import type { LocalAgent } from '../../types/agent.js'
import { ContextGraph } from './context-graph.js'
import { LexicalScorer, type GraphScorer } from './scorer.js'
import type { GraphSource } from './types.js'

/** Key of the graph's state in `agent.appState`, persisted with the session like any app state. */
export const GRAPH_STATE_KEY = 'strands:context-graph'

/**
 * Configuration of the context graph, the `graph` key of `ContextManagerConfig`.
 *
 * @experimental
 */
export interface GraphConfig {
  /** Sources that add links and descriptions. */
  sources?: GraphSource[]
  /** Cards kept before the oldest Title-only Cards merge into span Cards. Defaults to 500. */
  maxCards?: number
  /** How long a source may take on one Card, in milliseconds. Defaults to 15000. */
  sourceTimeoutMs?: number
  /** Ranks Cards for `Offload.graph`. Defaults to a {@link LexicalScorer}. */
  scorer?: GraphScorer
}

/** @internal */
export class AgentGraph {
  readonly graph: ContextGraph
  readonly scorer: GraphScorer
  private readonly _agent: LocalAgent
  private _loaded = false
  private _pending: Promise<void> = Promise.resolve()

  constructor(agent: LocalAgent, config: GraphConfig) {
    this._agent = agent
    this.scorer = config.scorer ?? new LexicalScorer()
    for (const source of config.sources ?? []) source.init?.(agent)
    this.graph = new ContextGraph({
      ...(config.sources && { sources: config.sources }),
      ...(config.maxCards !== undefined && { maxCards: config.maxCards }),
      ...(config.sourceTimeoutMs !== undefined && { sourceTimeoutMs: config.sourceTimeoutMs }),
    })
  }

  /**
   * Syncs the graph with the agent's messages and saves it. Calls are serialized, so a sync never sees a half-done one.
   *
   * @returns The synced graph
   */
  async sync(): Promise<ContextGraph> {
    const run = this._pending.then(async () => {
      // Loaded on first use, not at init: a session restores app state after the context manager initializes.
      if (!this._loaded) {
        this._loaded = true
        this.graph.load(this._agent.appState.get(GRAPH_STATE_KEY))
      }
      await this.graph.sync(this._agent.messages)
      try {
        this._agent.appState.set(GRAPH_STATE_KEY, this.graph.toJSON())
      } catch (error) {
        // The state is derived: losing it costs one rebuild scan, so a refused write is no reason to fail the turn.
        logger.warn(`error=<${error}> | could not save the context graph state, it will be rebuilt by scan`)
      }
    })
    this._pending = run.catch(() => {})
    await run
    return this.graph
  }
}
