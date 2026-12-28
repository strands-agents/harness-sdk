/**
 * Harness-authored tools.
 *
 * Thin, self-contained tools that fill gaps in the SDK's vended set. Each is a candidate to port
 * into the core SDK later; keep them minimal and SDK-idiomatic.
 */

export {
  DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION,
  makeProgrammaticToolCaller,
  programmaticToolCaller,
} from './programmatic-tool-caller.js'
export type { MakeProgrammaticToolCallerOptions } from './programmatic-tool-caller.js'
export { makeWebFetch } from './web-fetch.js'
export type { MakeWebFetchOptions } from './web-fetch.js'
export { exaWebSearch, makeAgentCoreWebSearch, makeExaWebSearch } from './web-search.js'
export type { MakeAgentCoreWebSearchOptions } from './web-search.js'
export { AgentSpec, Choice, Fixed, Inherit, Open, Option, Preset } from '@strands-agents/sdk/multiagent'
export type { AgentBuilder, PresetOptions } from '@strands-agents/sdk/multiagent'
export { edit } from '@strands-agents/sdk/vended-tools/edit'
export { makeRead, read } from '@strands-agents/sdk/vended-tools/read'
export { makeSubagent } from '@strands-agents/sdk/vended-tools/subagent'
export { write } from '@strands-agents/sdk/vended-tools/write'
export type { MakeSubagentOptions } from '@strands-agents/sdk/vended-tools/subagent'
