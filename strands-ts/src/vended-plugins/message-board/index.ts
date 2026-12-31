/**
 * Message board: a channel agents post to by subject, so one write reaches every reader.
 *
 * ```typescript
 * import { MessageBoard } from '@strands-agents/sdk/vended-plugins/message-board'
 * ```
 */

export { MessageBoard } from './plugin.js'
export type { MessageBoardConfig } from './plugin.js'

export { Board } from './board.js'
export type { BoardConfig, BoardEntry, BoardPost, BoardQuery } from './board.js'
