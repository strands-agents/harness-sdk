/**
 * Strands agent teams: a lead agent that staffs long-lived teammates at runtime.
 *
 * ```typescript
 * import { createTeam } from '@strands-agents/teams'
 * ```
 */

export { createTeam, shutdownTeam, teamOf } from './create-team.js'
export type { TeamConfig, TeamOptions } from './create-team.js'

export { BOARD_KEY, renderInbox, TASK_KEY, Team } from './team.js'
export type { SpawnOptions, TeamMember, TeammateBuilder } from './team.js'

export { Mailbox } from './mailbox.js'
export type { TeamMessage, TeamMessageKind } from './mailbox.js'

export { createLeadTools, createTeammateTools, TEAM_TOOL_NAMES } from './tools.js'
export type { TeammateAxes } from './tools.js'

export { configureLogging } from './logging.js'
