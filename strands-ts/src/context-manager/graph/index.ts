/**
 * Context graph: an index of Cards over the conversation, used for retrieval and, under pressure, demotion.
 *
 * @experimental
 */

export type { Card, CardContent, CardKind, GraphSource, GraphView, Link, LinkKind, Resolution } from './types.js'
export type { GraphConfig } from './agent-graph.js'
export { EntityLinker } from './entity-linker.js'
export type { EntityLinkerConfig } from './entity-linker.js'
export { LexicalScorer } from './scorer.js'
export type { GraphScorer, GraphScoreInput } from './scorer.js'
export { DEMOTION_LOG_KEY } from './demotion-log.js'
export type { Demotion } from './demotion-log.js'
