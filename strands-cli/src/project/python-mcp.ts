import { isRecord } from '../values.js'

const SERVER_KEYS: Readonly<Record<string, string>> = {
  autoReconnect: 'auto_reconnect',
  continueOnError: 'continue_on_error',
  toolFilters: 'tool_filters',
  startupTimeout: 'startup_timeout',
}
const AUTH_KEYS: Readonly<Record<string, string>> = { clientId: 'client_id', clientSecret: 'client_secret' }

const renameKeys = (value: object, names: Readonly<Record<string, string>>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(value).map(([key, item]) => [Object.hasOwn(names, key) ? names[key]! : key, item as unknown])
  )

/** An MCP server definition in the form that the Python SDK reads, which ignores the TypeScript names. */
export function pythonMcpServer(server: object): Record<string, unknown> {
  const renamed = renameKeys(server, SERVER_KEYS)
  return {
    ...renamed,
    ...(isRecord(renamed.auth) ? { auth: renameKeys(renamed.auth, AUTH_KEYS) } : {}),
    // Milliseconds in TypeScript, seconds in Python.
    ...(typeof renamed.startup_timeout === 'number' ? { startup_timeout: renamed.startup_timeout / 1000 } : {}),
  }
}
