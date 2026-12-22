import {
  Client,
  ClientCredentialsProvider,
  fromJsonSchema,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  specTypeSchemas,
} from '@modelcontextprotocol/client'
import { context, propagation, trace } from '@opentelemetry/api'

import type { JSONSchema, JSONValue } from '../types/json.js'
import type { ElicitationCallback, ElicitationContext } from '../types/elicitation.js'
import type { ApplicationElicitResult, TaskEnabledSession, TaskOutcome } from '@modelcontextprotocol/ext-tasks/client'
import type { JsonValue } from '@modelcontextprotocol/ext-tasks/core'
import type {
  McpSubmitToolResult,
  McpCancelTaskResult,
  McpGetTaskResult,
  McpInputResponses,
  McpUpdateTaskResult,
} from './task-types.js'
import { McpTool } from '../tools/mcp-tool.js'
import { MAX_TOOL_NAME_LENGTH } from '../registry/tool-registry.js'
import { ToolProvider } from '../tools/tool-provider.js'
import { ToolValidationError } from '../errors.js'
import { logger } from '../logging/index.js'
import { warnOnce } from '../logging/warn-once.js'
import { type McpLoadServersOptions, type McpServerConfig, mcpServerLoader } from './config.js'
import { buildMcpParamHeaders, createTaskRoutingFetch, TaskTransport } from './task-transport.js'

import type {
  CallToolRequestOptions,
  CallToolResult,
  CallToolRequest,
  GetPromptResult,
  Implementation,
  JsonSchemaType,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  LoggingMessageNotificationParams,
  OAuthClientProvider,
  ReadResourceResult,
  ServerCapabilities,
  Tool as McpSdkTool,
  Transport,
} from '@modelcontextprotocol/client'

/**
 * Widened transport type that accepts MCP transport implementations without requiring explicit casts.
 *
 * The `sessionId` member is widened to `string | undefined` so that, under
 * `exactOptionalPropertyTypes`, transport instances whose `sessionId` getter returns
 * `string | undefined` — including transports constructed from the legacy
 * `@modelcontextprotocol/sdk` package — are assignable without `as Transport`. The MCP `Transport`
 * contract's required members (`start`, `send`, `close`) are unchanged between the legacy package
 * and `@modelcontextprotocol/client`, so legacy instances keep working.
 */
export type McpTransport = Omit<Transport, 'sessionId'> & { sessionId?: string | undefined }

/** Temporary placeholder for RuntimeConfig */
export interface RuntimeConfig {
  applicationName?: string
  applicationVersion?: string
}

/** Connection state of an MCP client. */
export type McpConnectionState = 'disconnected' | 'connected' | 'failed'

/** A progress update reported by an MCP server during a tool call. */
export interface McpProgress {
  /** Amount of work completed so far. Increases even when the total is unknown. */
  progress: number

  /** Total amount of work, when the server reports one. */
  total?: number | undefined

  /** Human-readable description of the current progress, when the server provides one. */
  message?: string | undefined
}

/** Callback receiving progress notifications during a tool call. May be async. A throw or rejection is logged as a warning. */
export type McpProgressCallback = (progress: McpProgress) => void

/** OAuth client credentials for machine-to-machine authentication. */
export interface McpClientCredentials {
  clientId: string
  clientSecret: string
  /** OAuth scopes to request. Joined with spaces before sending to the token endpoint. */
  scopes?: string[]
  /** Issuer URL of the authorization server the credentials belong to. When set, they are only sent there. */
  issuer?: string
}

/** Decides whether a tool matches a filter. Receives the tool under its agent-facing name. */
export type McpToolFilterCallback = (tool: McpTool) => boolean

/**
 * Matches a tool for filtering. A string matches the server-side tool name exactly; a `RegExp`
 * matches it from the start (as Python's `Pattern.match` does); a callback receives the tool.
 */
export type McpToolMatcher = string | RegExp | McpToolFilterCallback

/** Filters controlling which MCP tools a client exposes. */
export interface McpToolFilters {
  /** When present, only tools matching at least one matcher are exposed. */
  allowed?: McpToolMatcher[]
  /** Tools matching at least one matcher are excluded, even when also allowed. */
  rejected?: McpToolMatcher[]
}

/** Options for the paginated MCP list methods (prompts, resources, resource templates). */
export interface McpListOptions {
  /** Fetches a single page starting at this token. Omit it to aggregate every page. */
  paginationToken?: string
}

/** Per-call overrides for {@link McpClient.listTools}. */
export interface McpListToolsOptions {
  /** Prefix for agent-facing tool names. An empty string disables a prefix set on the client. */
  prefix?: string
  /** Tool filters. An empty object disables filters set on the client. */
  toolFilters?: McpToolFilters
}

const MINIMUM_POLL_INTERVAL_MS = 10
const MAX_TIMER_DELAY_MS = 2_147_483_647
/** Longest wait for an abandoned startup-timeout connect to finish unwinding before rethrowing. */
const ABANDONED_CONNECT_SETTLE_MS = 1000
const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks'
const TASKS_PROTOCOL_VERSION = '2026-07-28'

// autoReconnect: connection attempts per rebuild, with the delay doubling between them (0.5s, 1s, 2s).
// A rebuild within the cooldown of the previous failure makes a single attempt, so queued callers fail fast.
const RECONNECT_MAX_ATTEMPTS = 4
const RECONNECT_INITIAL_DELAY_MS = 500
const RECONNECT_FAILURE_COOLDOWN_MS = 5000

// A server that no longer knows the session: a 404 from the streamable HTTP transport, or a JSON-RPC
// error carrying one of these codes. -32001 also means request timeout, which matches no pattern.
const SESSION_LOST_ERROR_CODES = new Set([-32600, 32600, -32001])
const SESSION_LOST_ERROR_PATTERNS = ['session terminated', 'session not found']
// Network errors under a `fetch failed`: before the request was sent, or a connection cut mid-request (resent like
// Python). Timeouts after the request was sent are left out.
const NETWORK_FAILURE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNRESET',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
])

interface Rebuild {
  promise: Promise<void>
  controller: AbortController
  waiters: number
}

interface ExtTasks {
  client: typeof import('@modelcontextprotocol/ext-tasks/client')
  core: typeof import('@modelcontextprotocol/ext-tasks/core/v2')
}

let extTasks: Promise<ExtTasks> | undefined

// ext-tasks only declares the `import` export condition, so a static import fails under a
// CommonJS loader (e.g. tsx in a CommonJS project); import() always uses the ESM resolver.
function loadExtTasks(): Promise<ExtTasks> {
  extTasks ??= Promise.all([
    import('@modelcontextprotocol/ext-tasks/client'),
    import('@modelcontextprotocol/ext-tasks/core/v2'),
  ]).then(([client, core]) => ({ client, core }))
  return extTasks
}

/**
 * Configuration for MCP task execution.
 *
 * MCP Tasks are experimental in both the MCP specification and this SDK. The API may
 * change without notice in future versions.
 *
 * `pollTimeout` bounds the complete automatic operation, including polling and input
 * callbacks. `requestTimeout` limits each individual lifecycle request; progress resets
 * it. The first limit reached ends the wait. A call's `options.timeoutMs` overrides
 * `pollTimeout`.
 *
 * Field names and defaults match the Python SDK's `TasksConfig` (milliseconds instead
 * of timedeltas), except that `ttl` is a deprecated alias of `requestTimeout` and no
 * legacy wire time-to-live is sent.
 */
export interface TasksConfig {
  /** Overall deadline in milliseconds for an automatic task operation. Defaults to 300000. */
  pollTimeout?: number

  /** Timeout in milliseconds for each task lifecycle request; progress resets it. Defaults to 60000. */
  requestTimeout?: number

  /** Polling delay in milliseconds when a legacy (2025-11-25) server omits its interval; SEP-2663 servers supply the cadence. Defaults to 1000. */
  pollInterval?: number

  /**
   * Timeout in milliseconds for each task lifecycle request.
   *
   * @deprecated Use `requestTimeout`, which takes precedence when both are set.
   */
  ttl?: number
}

interface ResolvedTasksConfig {
  pollTimeoutMs: number
  requestTimeoutMs: number
  pollIntervalMs: number
}

interface TaskOperation {
  deadline: number
  dispose: () => void
  signal: AbortSignal
}

interface McpServerToolDefinition {
  execution?: McpSdkTool['execution']
  inputSchema?: JSONSchema
  outputSchema?: JSONSchema
}

interface McpToolCallOutcome {
  result: CallToolResult
}

type CompiledToolOutputSchema = ReturnType<typeof fromJsonSchema>

/** Error thrown when a server reports a task as cancelled. */
export class McpTaskCancelledError extends Error {
  /** Optional server-provided context for the cancellation. */
  public readonly statusMessage: string | undefined

  public constructor(statusMessage?: string) {
    super(statusMessage ? `MCP task was cancelled: ${statusMessage}` : 'MCP task was cancelled')
    this.name = 'McpTaskCancelledError'
    this.statusMessage = statusMessage
  }
}

/** Error thrown when a server reports a task as failed. */
export class McpTaskFailedError extends Error {
  /** Optional server-provided context for the failure. */
  public readonly statusMessage: string | undefined
  /** JSON-RPC error code reported by a failed SEP-2663 task. */
  public readonly code: number | undefined
  /** Sender-defined error details reported by a failed SEP-2663 task. */
  public readonly data: unknown

  public constructor(statusMessage?: string, details?: { code?: number; data?: unknown }) {
    super(statusMessage ? `MCP task failed: ${statusMessage}` : 'MCP task failed')
    this.name = 'McpTaskFailedError'
    this.statusMessage = statusMessage
    this.code = details?.code
    this.data = details?.data
  }
}

/** Error thrown when the server does not finish starting within `startupTimeout`. */
export class McpStartupTimeoutError extends Error {
  /** The name of the client whose startup timed out, since an agent connects several concurrently. */
  public readonly clientName: string
  /** The startup budget in milliseconds that was exceeded. */
  public readonly timeoutMs: number

  public constructor(clientName: string, timeoutMs: number) {
    super(`MCP client '${clientName}' did not start in ${timeoutMs} ms (startupTimeout)`)
    this.name = 'McpStartupTimeoutError'
    this.clientName = clientName
    this.timeoutMs = timeoutMs
  }
}

/** Options for MCP tool invocation. */
export interface McpCallToolOptions {
  /** AbortSignal to cancel the in-flight request. */
  signal?: AbortSignal
  /** Overall time limit in milliseconds for this call. Overrides `tasksConfig.pollTimeout` when tasks are configured. */
  timeoutMs?: number

  /** Callback for progress notifications during this call. Takes precedence over the client's callback. */
  progressCallback?: McpProgressCallback
}

/** Options for an explicit SEP-2663 lifecycle request. */
export interface McpTaskRequestOptions {
  /** AbortSignal to cancel the lifecycle request. */
  signal?: AbortSignal
  /** Overrides the configured per-request timeout in milliseconds. */
  timeoutMs?: number
}

/** Behavioral options shared by all MCP client configurations. */
export interface McpClientOptions extends RuntimeConfig {
  /** Disable OpenTelemetry MCP instrumentation. */
  disableMcpInstrumentation?: boolean

  /** Prefix for agent-facing tool names, applied as `<prefix>_<toolName>`. */
  prefix?: string

  /** Filters controlling which tools this client exposes. */
  toolFilters?: McpToolFilters

  /** Enables automatic execution for legacy task tools. Experimental: subject to change. */
  tasksConfig?: TasksConfig

  /** Page cap for the no-token list methods, which aggregate every page. 0 disables the cap. Defaults to the MCP client's 64. */
  listMaxPages?: number

  /**
   * Callback for progress notifications during tool calls, including calls an agent makes.
   * Not delivered for calls the server runs as a task (`tasksConfig` with a task-capable
   * server). The `total` and `message` fields may be absent when the server does not provide
   * them. A per-call `progressCallback` takes precedence.
   */
  progressCallback?: McpProgressCallback

  /**
   * Callback to handle server-initiated elicitation requests.
   * When provided, the client advertises elicitation support (form + url modes)
   * and routes incoming elicitation requests to this callback.
   */
  elicitationCallback?: ElicitationCallback

  /** When true, connection failures and overlong prefixed names during tool listing are skipped with warnings. */
  continueOnError?: boolean

  /** Timeout in milliseconds for the whole connect: transport start, the version probe (on stdio a separate short-lived launch that gets a quarter of the budget), and the `initialize` handshake. Defaults to 30000; on expiry the client and transport are closed and connect fails with `McpStartupTimeoutError`. */
  startupTimeout?: number

  /**
   * When true, a tool call that finds the session dropped (the connection closed, or the server no
   * longer knows the session) reconnects and re-sends the call once before failing. This covers
   * streamable HTTP; a stdio server process that exits is not restarted, and a dropped SSE connection
   * is not reconnected. A refused connection is attempted up to four times with backoff (0.5s, 1s,
   * 2s), within one `startupTimeout` budget for the whole reconnect. Concurrent calls share one
   * reconnect. A client configured with `url` or a `transport` factory reconnects on a new transport;
   * a `transport` instance is restarted in place, which fails when it cannot start again (a `StreamableHTTPClientTransport`
   * cannot). A call that already reached the server may run twice, and with `tasksConfig` a call
   * re-sent while its task was running starts a second task, so leave this off for servers whose
   * tools are not safe to repeat or that keep per-session state. A call's `timeoutMs` does not bound
   * the reconnect on the direct (non-tasks) path. Defaults to false.
   */
  autoReconnect?: boolean

  /** Called when the server emits a log message. Defaults to routing through the Strands logger. */
  logHandler?: (params: LoggingMessageNotificationParams) => void
}

/** Arguments for configuring an MCP Client. */
export type McpClientConfig = McpClientOptions & {
  /**
   * A factory that returns a fresh transport, called on each connection attempt, including the first,
   * never in the constructor. Mutually exclusive with `url`.
   *
   * Passing a transport instance is deprecated: agents never disconnect a client built on one, because
   * most transports cannot start twice. Pass `() => new SomeTransport(...)` instead.
   */
  transport?: McpTransport | (() => McpTransport)

  /** Server URL. When provided, a StreamableHTTP transport is constructed automatically. */
  url?: string | URL

  /** Client credentials for OAuth machine-to-machine auth. Requires `url`. */
  auth?: McpClientCredentials

  /** Custom OAuth provider for advanced auth flows. Requires `url`. Mutually exclusive with `auth`. */
  authProvider?: OAuthClientProvider

  /** Custom headers to include on every request to the server. Requires `url`. */
  headers?: Record<string, string>
}

/**
 * MCP client using SDK v2, including legacy task execution.
 *
 * @example
 * ```typescript
 * const client = new McpClient({ url: 'https://example.com/mcp', tasksConfig: {} })
 * const agent = new Agent({ tools: [client] })
 * ```
 */
export class McpClient extends ToolProvider {
  /**
   * Default task lifecycle request timeout in milliseconds.
   *
   * @deprecated Use {@link McpClient.DEFAULT_REQUEST_TIMEOUT}.
   */
  public static readonly DEFAULT_TTL = 60000

  /** Default overall task operation deadline in milliseconds. */
  public static readonly DEFAULT_POLL_TIMEOUT = 300000

  /** Default task lifecycle request timeout in milliseconds. */
  public static readonly DEFAULT_REQUEST_TIMEOUT = 60000

  /** Default startup budget in milliseconds for connect: transport start, the version probe (a second launch on stdio), and the `initialize` handshake. */
  public static readonly DEFAULT_STARTUP_TIMEOUT = 30000

  /** Default polling interval when a legacy task response omits `pollInterval`. */
  public static readonly DEFAULT_POLL_INTERVAL_MS = 1000

  /**
   * Parses an MCP servers config (file path or object) and returns McpClient instances.
   *
   * @param config - A file path to a JSON config, or a flat server map object.
   * @param defaults - Options applied to all clients unless overridden per-server.
   * @param options - Loader behavior, such as prefixing tools with the server name.
   * @returns An array of McpClient instances ready to be passed to an Agent.
   *
   * @example
   * ```typescript
   * const clients = await McpClient.loadServers(
   *   {
   *     documentation: {
   *       command: 'uvx',
   *       args: ['awslabs.aws-documentation-mcp-server@latest'],
   *     },
   *     'remote-api': { url: 'https://api.example.com/mcp/' },
   *   },
   *   undefined,
   *   { prefixWithServerName: true }
   * )
   *
   * const agent = new Agent({ tools: clients })
   * ```
   *
   * The same config can be read from a JSON file: `McpClient.loadServers('mcp.json')`.
   */
  public static async loadServers(
    config: string | Record<string, McpServerConfig>,
    defaults?: McpClientOptions,
    options?: McpLoadServersOptions
  ): Promise<McpClient[]> {
    const configs = await mcpServerLoader.get()(config, defaults, options)
    const clients: McpClient[] = []
    for (const resolved of configs) {
      try {
        clients.push(new McpClient(resolved))
      } catch (error) {
        if (!resolved.continueOnError) throw error
        logger.warn(
          `server=<${resolved.applicationName}>, error=<${error}> | MCP client config failed, skipping (continueOnError)`
        )
      }
    }
    return clients
  }

  private _clientName: string
  private _clientVersion: string
  /** Assigned through _installTransport; a factory client has none until its first connection attempt. */
  private _transport: McpTransport | undefined
  private _taskTransport: TaskTransport | undefined
  private _taskSession: TaskEnabledSession | undefined
  /** Caller-supplied Streamable HTTP transports cannot carry the Mcp-Name task routing headers. */
  private _taskRoutingUnavailable = false
  private readonly _callerSuppliedTransport: boolean
  private _taskRoutingWarned = false
  /** Set for `url` and factory clients, so every connection attempt after the first builds a fresh transport. */
  private _buildTransport: (() => McpTransport) | undefined
  private _connectAttempted = false
  private _taskProgressWarned = false
  private _state: McpConnectionState
  private _client: TaskClient
  private _continueOnError: boolean
  private readonly _startupTimeoutMs: number
  private _logHandler: (params: LoggingMessageNotificationParams) => void
  private _disableMcpInstrumentation: boolean
  private _tasksConfig: ResolvedTasksConfig | undefined
  private _progressCallback: McpProgressCallback | undefined
  private _elicitationCallback: ElicitationCallback | undefined
  private _prefix: string | undefined
  private readonly _listMaxPages: number | undefined
  private _toolFilters: McpToolFilters | undefined
  /** Server-side name of each listed tool, which differs from `tool.name` when a prefix is set. */
  private _serverToolNames = new WeakMap<McpTool, string>()
  private _serverToolDefinitions = new Map<string, McpServerToolDefinition>()
  /** Whether tools/list ran for this client, independent of how many tools it returned. */
  private _serverToolsListed = false
  private _registeredToolNames = new Set<string>()
  private _onToolsChanged: ((oldTools: string[], newTools: McpTool[]) => void) | undefined
  /** One tools-changed listener per consumer, so every agent sharing the client gets refreshes. */
  private readonly _toolsChangedListeners = new Map<string, (oldTools: string[], newTools: McpTool[]) => void>()
  private _refreshingTools = false
  private _pendingRefresh = false
  private _connectionPromise: Promise<void> | undefined
  /** The generation `_connectionPromise` started under, so a caller never joins an attempt a disconnect cancelled. */
  private _connectionPromiseGeneration = 0
  /** Tail of the queued disconnects, so a connect never starts while a close is still running. */
  private _closing: Promise<void> | undefined
  private _connectionGeneration = 0
  private readonly _taskControllers = new Set<AbortController>()
  private readonly _consumers = new Set<string>()
  private _providerConnected = false
  private readonly _autoReconnectRequested: boolean
  /** Whether `autoReconnect` applies to the installed transport; set with each transport. */
  private _autoReconnect = false
  /** Incremented on every successful connect, so a caller can tell whether its session was replaced. */
  private _sessionEpoch = 0
  /** Set when a rebuild failed, so the next tool call rebuilds instead of connecting lazily. */
  private _sessionLost = false
  private _reconnectFailedAt: number | undefined
  /** The rebuild in flight, owned by the client: it stops once every caller waiting on it has left. */
  private _rebuild: Rebuild | undefined

  constructor(args: McpClientConfig) {
    super()
    this._clientName = args.applicationName || 'strands-agents-ts-sdk'
    this._clientVersion = args.applicationVersion || '0.0.1'
    this._buildTransport = McpClient._resolveTransportBuilder(args)
    this._state = 'disconnected'
    this._continueOnError = args.continueOnError ?? false
    if (args.startupTimeout !== undefined) assertPositiveDuration(args.startupTimeout, 'MCP startup timeout')
    this._startupTimeoutMs = args.startupTimeout ?? McpClient.DEFAULT_STARTUP_TIMEOUT
    this._logHandler = args.logHandler ?? defaultLogHandler
    this._tasksConfig = resolveTasksConfig(args.tasksConfig)
    this._progressCallback = args.progressCallback
    this._elicitationCallback = args.elicitationCallback
    this._prefix = args.prefix
    this._listMaxPages = args.listMaxPages
    this._toolFilters = args.toolFilters
    this._autoReconnectRequested = args.autoReconnect ?? false
    this._callerSuppliedTransport = !!args.transport
    if (typeof args.transport === 'function') {
      McpClient._assertTransportConfig(args)
    } else {
      this._installTransport(McpClient._resolveTransport(args))
    }
    this._client = this._createClient()

    this._disableMcpInstrumentation = args.disableMcpInstrumentation ?? false
  }

  /** Wraps the transport for task traffic when tasks are configured; reused on rebuilds. */
  private _installTransport(transport: McpTransport): void {
    this._taskRoutingUnavailable = this._callerSuppliedTransport && transport instanceof StreamableHTTPClientTransport
    // Not reconnected: a stdio server that exits would restart without its state, and an SSE
    // transport cannot start again.
    this._autoReconnect =
      this._autoReconnectRequested && !isStdioShapedTransport(transport) && !(transport instanceof SSEClientTransport)
    if (this._tasksConfig) {
      this._taskTransport = new TaskTransport(transport, () => this._client.outboundMetadata())
      this._transport = this._taskTransport
    } else {
      this._transport = transport
    }
  }

  private _createClient(): TaskClient {
    const capabilities = {
      ...(this._elicitationCallback ? { elicitation: { form: {}, url: {} } } : undefined),
      ...(this._tasksConfig ? { extensions: { [TASKS_EXTENSION]: {} } } : undefined),
    }
    const client = new TaskClient(
      {
        name: this._clientName,
        version: this._clientVersion,
      },
      {
        capabilities,
        ...(this._listMaxPages !== undefined && { listMaxPages: this._listMaxPages }),
        // Only on stdio is a probe timeout the legacy fallback path, so only stdio gets a
        // quarter of the startup budget for the probe: with the vendor default (the request
        // timeout, here the whole budget) the outer startup timer would always win and the
        // fallback would never run. On HTTP and SSE a probe timeout is a hard error and the
        // probe absorbs the server's cold start, so those keep the vendor default.
        versionNegotiation: {
          mode: 'auto',
          ...(this._transport !== undefined &&
            isStdioShapedTransport(this._transport) && {
              probe: { timeoutMs: Math.max(1, Math.floor(this._startupTimeoutMs / 4)) },
            }),
        },
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 300,
            onChanged: (): void => {
              this._handleToolsChanged()
            },
          },
        },
      }
    )

    client.setNotificationHandler('notifications/message', (notification) => {
      this._logHandler(notification.params)
    })

    return client
  }

  /** Returns how a url or factory client builds a fresh transport, or undefined for a caller-supplied instance. */
  private static _resolveTransportBuilder(args: McpClientConfig): (() => McpTransport) | undefined {
    if (typeof args.transport === 'function') return args.transport
    if (args.transport) return undefined
    const urlConfig: McpClientConfig = {
      ...(args.url && { url: args.url }),
      ...(args.auth && { auth: args.auth }),
      ...(args.authProvider && { authProvider: args.authProvider }),
      ...(args.headers && { headers: args.headers }),
      ...(args.tasksConfig !== undefined && { tasksConfig: args.tasksConfig }),
    }
    return () => McpClient._resolveTransport(urlConfig)
  }

  private static _assertTransportConfig(args: McpClientConfig): void {
    if (args.transport && args.url) {
      throw new Error('McpClientConfig: provide either "transport" or "url", not both')
    }
    if (!args.transport && !args.url) {
      throw new Error('McpClientConfig: either "transport" or "url" must be provided')
    }
    if (args.transport && (args.auth || args.authProvider || args.headers)) {
      throw new Error(
        'McpClientConfig: "auth", "authProvider", and "headers" require "url" (not compatible with "transport")'
      )
    }
  }

  private static _resolveTransport(args: McpClientConfig): McpTransport {
    McpClient._assertTransportConfig(args)
    if (args.transport) return typeof args.transport === 'function' ? args.transport() : args.transport
    if (args.auth && args.authProvider) {
      throw new Error('McpClientConfig: provide either "auth" or "authProvider", not both')
    }

    const url = args.url instanceof URL ? args.url : new URL(args.url!)
    const issuer = args.auth?.issuer
    if (issuer !== undefined && !/^https?:\/\//i.test(issuer)) {
      throw new Error('McpClientConfig: "auth.issuer" must be an http:// or https:// URL')
    }
    if (args.auth && issuer === undefined) {
      warnOnce(
        logger,
        `host=<${url.hostname}> | oauth client credentials have no issuer, the mcp server decides which authorization server receives them | set the auth issuer to pin the authorization server`
      )
    }
    const authProvider = args.auth
      ? new ClientCredentialsProvider({
          clientId: args.auth.clientId,
          clientSecret: args.auth.clientSecret,
          ...(args.auth.scopes && { scope: args.auth.scopes.join(' ') }),
          ...(issuer !== undefined && { expectedIssuer: issuer }),
        })
      : args.authProvider

    return new StreamableHTTPClientTransport(url, {
      ...(authProvider && { authProvider }),
      ...(args.headers && { requestInit: { headers: args.headers } }),
      ...(args.tasksConfig !== undefined && { fetch: createTaskRoutingFetch() }),
    })
  }

  get client(): Client {
    return this._client
  }

  get serverCapabilities(): ServerCapabilities | undefined {
    return this._client.getServerCapabilities()
  }

  get serverVersion(): Implementation | undefined {
    return this._client.getServerVersion()
  }

  get serverInstructions(): string | undefined {
    return this._client.getInstructions()
  }

  get connectionState(): McpConnectionState {
    return this._state
  }

  get clientName(): string {
    return this._clientName
  }

  get continueOnError(): boolean {
    return this._continueOnError
  }

  /**
   * Replaces the transport and vendor client of a url or factory client before a repeat connect
   * attempt, and builds the first transport of a factory client. A streamable HTTP transport cannot
   * start twice, and a reused transport carrying a sessionId makes the vendor client skip protocol
   * negotiation, so every attempt after the first needs fresh instances. A caller-supplied transport
   * instance cannot be rebuilt and is kept as is.
   */
  private async _rebuildForRetry(): Promise<void> {
    if (!this._buildTransport) return
    if (!this._connectAttempted) {
      // A disconnect that cancels this attempt closes these instances, so the next attempt rebuilds.
      this._connectAttempted = true
      if (this._transport) return
      const transport = this._buildTransport()
      this._installTransport(transport)
      // The constructor's client had no transport to size the stdio version probe for.
      if (isStdioShapedTransport(transport)) this._client = this._createClient()
      return
    }
    await this._closeTaskSession()
    this._installTransport(this._buildTransport())
    this._client = this._createClient()
  }

  /**
   * Connects the MCP client to the server.
   *
   * Called lazily before any operation that requires a connection. When `continueOnError` is true,
   * connection failures are swallowed and the client enters a `'failed'` state. Subsequent
   * calls are then no-ops until `connect(true)` is called explicitly to retry.
   *
   * A client configured with `url` or a `transport` factory retries on a fresh transport and
   * connection. A client configured with a `transport` instance reuses it, so the retry only works
   * when that transport can be started again (a `StreamableHTTPClientTransport` cannot, so pass a
   * factory or construct a new `McpClient` instead).
   *
   * A connect that starts while a {@link McpClient.disconnect} is still closing waits for it.
   *
   * @param reconnect - When true, forces a reconnect even if already connected or failed.
   * @param options - Optional abort signal that stops this caller's wait. The connection attempt
   *                  itself continues for other callers awaiting it.
   * @returns A promise that resolves when the connection is established.
   * @throws McpStartupTimeoutError When the connect does not finish within `startupTimeout` and
   *                                `continueOnError` is false.
   */
  public async connect(reconnect: boolean = false, options?: { signal?: AbortSignal }): Promise<void> {
    await this._connectShared(reconnect, options?.signal, this._startupTimeoutMs)
  }

  /** `connect` with the startup budget of this attempt, which a reconnect shrinks to what its rebuild has left. */
  private async _connectShared(
    reconnect: boolean,
    signal: AbortSignal | undefined,
    startupTimeoutMs: number
  ): Promise<void> {
    if (signal?.aborted) throw abortReason(signal)
    const generation = this._connectionGeneration
    const pending = this._currentAttempt()
    if (pending) {
      try {
        await (signal ? raceWithAbort(pending, signal) : pending)
      } catch (error) {
        if (!reconnect || signal?.aborted) throw error
      }
      this._assertConnectionCurrent(generation)
      if (!reconnect) return
    }

    if (this._state !== 'disconnected' && !reconnect) return

    const connectionPromise = this._connect(reconnect, startupTimeoutMs).finally(() => {
      if (this._connectionPromise === connectionPromise) {
        this._connectionPromise = undefined
      }
    })
    this._connectionPromise = connectionPromise
    this._connectionPromiseGeneration = generation
    await (signal ? raceWithAbort(connectionPromise, signal) : connectionPromise)
    this._assertConnectionCurrent(generation)
  }

  /** The pending connection attempt, unless a disconnect has cancelled it. */
  private _currentAttempt(): Promise<void> | undefined {
    return this._connectionPromiseGeneration === this._connectionGeneration ? this._connectionPromise : undefined
  }

  private async _connect(reconnect: boolean, startupTimeoutMs: number): Promise<void> {
    const generation = this._connectionGeneration
    if (this._closing) await this._closing
    this._assertConnectionCurrent(generation)
    if (this._state === 'connected' && reconnect) {
      await this._closeTaskSession()
      await this._client.close()
      this._assertConnectionCurrent(generation)
      this._state = 'disconnected'
    }

    // A disconnect can start a newer attempt that replaces `_client`, so a cancelled attempt closes only its own.
    let client = this._client
    try {
      await this._rebuildForRetry()
      this._assertConnectionCurrent(generation)
      client = this._client

      if (this._elicitationCallback) {
        const callback = this._elicitationCallback
        client.setRequestHandler('elicitation/create', async (request, requestContext) => {
          // The top-level `signal` mirrors `mcpReq.signal` for callbacks written against the
          // deprecated ElicitationContext.signal field.
          return await callback({ ...requestContext, signal: requestContext.mcpReq.signal }, request.params)
        })
      }

      this._connectAttempted = true
      await this._connectWithinStartupBudget(client, this._transport as Transport, startupTimeoutMs)
      this._assertConnectionCurrent(generation)
      this._state = 'connected'
      this._sessionEpoch++
      this._sessionLost = false
      this._reconnectFailedAt = undefined
    } catch (error) {
      if (generation !== this._connectionGeneration) {
        await client.close()
        this._assertConnectionCurrent(generation)
      }
      if (!this._continueOnError) throw error
      this._state = 'failed'
      logger.warn(
        `client=<${this._clientName}>, error=<${error}> | MCP server failed to connect, continuing (continueOnError)`
      )
    }
  }

  /**
   * Bounds the vendor connect with the startup budget. The budget doubles as the `initialize`
   * request timeout so the MCP SDK cancels the handshake itself; the outer race covers
   * `transport.start()`, which the request timeout cannot see. Expiry closes the client and
   * transport so a hung server does not keep a half-open connection or child process. It closes the
   * attempt's own instances, since a disconnect may have let a newer attempt replace them.
   */
  private async _connectWithinStartupBudget(client: TaskClient, transport: Transport, budgetMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new McpStartupTimeoutError(this._clientName, this._startupTimeoutMs)), budgetMs)
    })
    const connecting = client.connect(transport, { timeout: budgetMs })
    try {
      await Promise.race([connecting, expiry])
    } catch (error) {
      if (error instanceof McpStartupTimeoutError) {
        const settled = connecting.catch(() => undefined)
        // Closed independently: a failed client close must not leave the transport's child process running.
        try {
          await client.close()
        } catch (closeError) {
          logger.debug(
            `client=<${this._clientName}>, error=<${closeError}> | client close after startup timeout failed`
          )
        }
        try {
          await transport.close()
        } catch (closeError) {
          logger.debug(
            `client=<${this._clientName}>, error=<${closeError}> | transport close after startup timeout failed`
          )
        }
        // The abandoned vendor connect closes the transport again as it unwinds; wait for it to
        // settle so its teardown cannot kill the child a retry just spawned. Bounded, since a
        // transport start that never settles would otherwise hang this wait.
        let settleTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          settled,
          new Promise<void>((resolveSettle) => {
            settleTimer = setTimeout(resolveSettle, ABANDONED_CONNECT_SETTLE_MS)
          }),
        ])
        clearTimeout(settleTimer)
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  private _assertConnectionCurrent(generation: number): void {
    if (generation !== this._connectionGeneration) {
      throw new SdkError(SdkErrorCode.ConnectionClosed, 'MCP client disconnected')
    }
  }

  /** Connects lazily and throws when the connection previously failed under `continueOnError`. */
  private async _connectOrThrow(): Promise<void> {
    await this.connect()
    if (this._state === 'failed') throw new Error('MCP server failed to connect. Call connect(true) to retry.')
  }

  /**
   * Disconnects the MCP client from the server and cleans up resources.
   *
   * @returns A promise that resolves when the disconnection is complete.
   */
  public async disconnect(): Promise<void> {
    this._connectionGeneration++
    this._state = 'disconnected'
    this._providerConnected = false
    this._sessionLost = false
    this._rebuild?.controller.abort(new SdkError(SdkErrorCode.ConnectionClosed, 'MCP client disconnected'))
    for (const controller of this._taskControllers) {
      controller.abort(new SdkError(SdkErrorCode.ConnectionClosed, 'MCP client disconnected'))
    }
    const closing = this._closing ? this._closing.then(() => this._closeConnection()) : this._closeConnection()
    const tail = closing
      .catch(() => undefined)
      .then(() => {
        if (this._closing === tail) this._closing = undefined
      })
    this._closing = tail
    await closing
  }

  private async _closeConnection(): Promise<void> {
    await this._closeTaskSession()
    // Must be done sequentially
    await this._client.close()
    await this._transport?.close()
    this._state = 'disconnected'
  }

  /**
   * Loads the server's tools with the client's configured prefix and filters, the same as {@link McpClient.listTools}.
   *
   * A `url` or `transport` factory client that is not connected is connected here, and the last consumer to
   * leave afterwards (see {@link McpClient.removeConsumer}) disconnects it. A client already connected, or
   * being connected, through {@link McpClient.connect} stays the caller's. So does a client given a
   * `transport` instance, which cannot start again, so this method never marks it for disconnection.
   * Loading an instance client that is not connected logs a one-time deprecation warning.
   *
   * @returns A promise that resolves with an array of McpTool instances.
   */
  public async loadTools(): Promise<McpTool[]> {
    if (!this._buildTransport && this._state === 'disconnected' && !this._currentAttempt()) {
      this._warnUnmanagedInstance()
    }
    const claimed = this._claimIdleConnection()
    try {
      return await this.listTools()
    } finally {
      if (claimed) this._dropUnopenedClaim()
    }
  }

  /**
   * Marks a connection about to open for a consumer as agent-owned, so the last consumer to leave closes it.
   *
   * @returns Whether this call made the claim.
   */
  private _claimIdleConnection(): boolean {
    if (!this._buildTransport || this._state !== 'disconnected' || this._currentAttempt()) return false
    this._providerConnected = true
    return true
  }

  /** Drops a claim whose connection did not open, so a connection the user opens later stays theirs. */
  private _dropUnopenedClaim(): void {
    if (this._state !== 'connected' && !this._currentAttempt()) this._providerConnected = false
  }

  /** Connects for a consumer's tool call, claiming an idle connection the call opens. */
  private async _connectForConsumer(signal: AbortSignal | undefined): Promise<void> {
    const claimed = this._consumers.size > 0 && this._claimIdleConnection()
    try {
      await this.connect(false, signal ? { signal } : undefined)
    } finally {
      if (claimed) this._dropUnopenedClaim()
    }
  }

  private _warnUnmanagedInstance(): void {
    warnOnce(
      logger,
      `client=<${this._clientName}> | agents cannot close an mcp client built on a transport instance, passing an instance is deprecated | pass transport: () => new SomeTransport(...) or url so agents close the client on shutdown`
    )
  }

  /**
   * Adds a consumer of this client. Repeated calls with the same identifier have no further effect.
   *
   * @param consumerId - Unique identifier for the consumer
   */
  public addConsumer(consumerId: string): void {
    this._consumers.add(consumerId)
  }

  /**
   * Removes a consumer of this client. When the last consumer leaves, a `url` or `transport` factory client
   * disconnects if {@link McpClient.loadTools} opened the connection or the connection failed under
   * `continueOnError`, so a later consumer connects on a fresh transport. A connection opened through
   * {@link McpClient.connect} stays open.
   *
   * A client given a `transport` instance is never disconnected here, whatever its state: the instance
   * cannot start again, such as `StreamableHTTPClientTransport`, so closing it would break the next consumer.
   *
   * @param consumerId - Unique identifier for the consumer
   * @returns A promise that resolves when any resulting disconnect is complete.
   */
  public async removeConsumer(consumerId: string): Promise<void> {
    this._consumers.delete(consumerId)
    this._toolsChangedListeners.delete(consumerId)
    if (this._consumers.size > 0 || !this._buildTransport) return
    if (!(this._providerConnected || this._state === 'failed')) return
    await this.disconnect()
  }

  /**
   * Enables the `await using` pattern for automatic resource cleanup.
   * Delegates to {@link McpClient.disconnect}.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.disconnect()
  }

  /**
   * Lists the tools available on the server and returns them as executable McpTool instances.
   *
   * A prefix renames tools for the agent only; tools are always invoked, and matched by string and
   * `RegExp` filters, under their server-side name. Overlong prefixed names are skipped with a warning
   * when `continueOnError` is true; otherwise, listing throws. Unprefixed names are not length-checked.
   *
   * @param options - Overrides for the prefix and filters set on the client. An omitted field uses
   *                  the client's value; an explicit empty string or empty object disables it.
   * @returns A promise that resolves with an array of McpTool instances.
   * @throws ToolValidationError When a prefixed name exceeds the registry limit and `continueOnError` is false.
   */
  public async listTools(options?: McpListToolsOptions): Promise<McpTool[]> {
    await this.connect()
    if (this._state === 'failed') return []

    const prefix = options?.prefix === undefined ? this._prefix : options.prefix
    const toolFilters = options?.toolFilters === undefined ? this._toolFilters : options.toolFilters
    const tools: McpTool[] = []
    const toolDefinitions = new Map<string, McpServerToolDefinition>()
    const result = await this._client.listTools()

    for (const toolSpec of result.tools) {
      toolDefinitions.set(toolSpec.name, toMcpServerToolDefinition(toolSpec))
      const toolName = prefix ? `${prefix}_${toolSpec.name}` : toolSpec.name
      if (prefix) {
        logger.debug(`tool_rename=<${toolSpec.name}->${toolName}> | renamed tool`)
      }

      const tool = new McpTool({
        name: toolName,
        description: toolSpec.description || `Tool which performs ${toolSpec.name}`,
        inputSchema: toolSpec.inputSchema as JSONSchema,
        ...(toolSpec.outputSchema !== undefined && { outputSchema: toolSpec.outputSchema as JSONSchema }),
        // Pass through only the annotation keys the MCP SDK's Zod schema recognizes
        // (title, readOnlyHint, destructiveHint, idempotentHint, openWorldHint). The SDK strips
        // unknown keys before this code runs, so new annotation vocabulary won't surface here
        // until the SDK dependency updates. The MCP spec treats these as untrusted hints.
        // An empty annotations object is treated the same as no annotations.
        ...(toolSpec.annotations !== undefined &&
          Object.keys(toolSpec.annotations).length > 0 && {
            annotations: toolSpec.annotations,
          }),
        client: this,
      })
      this._serverToolNames.set(tool, toolSpec.name)

      if (!shouldIncludeTool(tool, toolSpec.name, toolFilters)) continue

      if (prefix && toolName.length > MAX_TOOL_NAME_LENGTH) {
        const message =
          `server=<${this.serverVersion?.name ?? 'unknown'}>, tool=<${toolSpec.name}>, ` +
          `name=<${toolName}>, length=<${toolName.length}>, limit=<${MAX_TOOL_NAME_LENGTH}> | ` +
          'tool name exceeds registry limit | use a shorter prefix or tool name'
        if (!this._continueOnError) throw new ToolValidationError(message)

        logger.warn(`${message} | skipping tool (continueOnError)`)
        continue
      }
      tools.push(tool)
    }

    this._serverToolDefinitions = toolDefinitions
    this._serverToolsListed = true

    // Per-call overrides are transient, so they must not become the baseline that a later
    // tools-changed refresh reports as the previously registered names.
    if (options?.prefix === undefined && options?.toolFilters === undefined) {
      this._registeredToolNames = new Set(tools.map((tool) => tool.name))
    }

    return tools
  }

  /**
   * Sets a callback invoked when the MCP server's tool list changes at runtime.
   *
   * @param callback - Handler receiving the previous tool names and the refreshed tool instances,
   *                   or undefined to remove the callback.
   */
  set onToolsChanged(callback: ((oldTools: string[], newTools: McpTool[]) => void) | undefined) {
    this._onToolsChanged = callback
  }

  /**
   * Registers a consumer's tools-changed listener, replacing any earlier one for that consumer.
   * {@link McpClient.removeConsumer} removes it.
   *
   * @internal
   * @param consumerId - The consumer the listener belongs to
   * @param listener - Handler receiving the previous tool names and the refreshed tool instances
   */
  addToolsChangedListener(consumerId: string, listener: (oldTools: string[], newTools: McpTool[]) => void): void {
    this._toolsChangedListeners.set(consumerId, listener)
  }

  private async _handleToolsChanged(): Promise<void> {
    if (this._state !== 'connected') return
    if (this._refreshingTools) {
      this._pendingRefresh = true
      return
    }
    this._refreshingTools = true
    try {
      do {
        this._pendingRefresh = false
        const oldTools = [...this._registeredToolNames]
        const newTools = await this.listTools()
        this._onToolsChanged?.(oldTools, newTools)
        for (const listener of [...this._toolsChangedListeners.values()]) listener(oldTools, newTools)
      } while (this._pendingRefresh && this._state === 'connected')
    } catch (err) {
      logger.warn(
        `client=<${this._clientName}>, error=<${err}> | failed to refresh tools after toolsChanged notification`
      )
    } finally {
      this._refreshingTools = false
    }
  }

  /**
   * Lists the prompts available on the server.
   *
   * Without a `paginationToken` the client aggregates every page into one result with no
   * `nextCursor`, and throws `ListPaginationExceeded` when the server pages past `listMaxPages`
   * (64 unless configured). With a token it fetches a single page whose `nextCursor` feeds the
   * next call.
   *
   * @param options - Pagination options.
   * @returns A promise that resolves with the raw MCP list prompts result.
   * @throws Error when an earlier connect attempt failed with `continueOnError` set. Call `connect(true)` to retry.
   */
  public async listPrompts(options?: McpListOptions): Promise<ListPromptsResult> {
    await this._connectOrThrow()
    return await this._client.listPrompts(paginationParams(options))
  }

  /**
   * Retrieves a prompt from the server by name.
   *
   * @param promptId - The name of the prompt to retrieve.
   * @param args - Arguments for the prompt's template substitution.
   * @returns A promise that resolves with the raw MCP prompt result.
   * @throws Error when an earlier connect attempt failed with `continueOnError` set. Call `connect(true)` to retry.
   */
  public async getPrompt(promptId: string, args?: Record<string, string>): Promise<GetPromptResult> {
    await this._connectOrThrow()
    return await this._client.getPrompt({ name: promptId, ...(args && { arguments: args }) })
  }

  /**
   * Lists the resources available on the server.
   *
   * Without a `paginationToken` the client aggregates every page into one result with no
   * `nextCursor`, and throws `ListPaginationExceeded` when the server pages past `listMaxPages`
   * (64 unless configured). With a token it fetches a single page whose `nextCursor` feeds the
   * next call.
   *
   * @param options - Pagination options.
   * @returns A promise that resolves with the raw MCP list resources result.
   * @throws Error when an earlier connect attempt failed with `continueOnError` set. Call `connect(true)` to retry.
   */
  public async listResources(options?: McpListOptions): Promise<ListResourcesResult> {
    await this._connectOrThrow()
    return await this._client.listResources(paginationParams(options))
  }

  /**
   * Reads a resource from the server.
   *
   * @param uri - The URI of the resource to read.
   * @returns A promise that resolves with the raw MCP resource content.
   * @throws Error when an earlier connect attempt failed with `continueOnError` set. Call `connect(true)` to retry.
   */
  public async readResource(uri: string | URL): Promise<ReadResourceResult> {
    await this._connectOrThrow()
    return await this._client.readResource({ uri: uri instanceof URL ? uri.toString() : uri })
  }

  /**
   * Lists the resource templates available on the server.
   *
   * Without a `paginationToken` the client aggregates every page into one result with no
   * `nextCursor`, and throws `ListPaginationExceeded` when the server pages past `listMaxPages`
   * (64 unless configured). With a token it fetches a single page whose `nextCursor` feeds the
   * next call.
   *
   * @param options - Pagination options.
   * @returns A promise that resolves with the raw MCP list resource templates result.
   * @throws Error when an earlier connect attempt failed with `continueOnError` set. Call `connect(true)` to retry.
   */
  public async listResourceTemplates(options?: McpListOptions): Promise<ListResourceTemplatesResult> {
    await this._connectOrThrow()
    return await this._client.listResourceTemplates(paginationParams(options))
  }

  /**
   * Invoke a tool on the connected MCP server using an McpTool instance.
   *
   * When `tasksConfig` is set, task-backed execution is completed automatically on both
   * server generations: SEP-2663 tasks on servers that advertise the tasks extension, and the
   * legacy 2025-11-25 task protocol. Direct tool results are returned unchanged. With `autoReconnect`,
   * a dropped session is rebuilt and the call re-sent once.
   *
   * @param tool - The McpTool instance to invoke.
   * @param args - The arguments to pass to the tool.
   * @param options - Optional settings for the request.
   * @returns The final tool result.
   * @throws {@link McpTaskCancelledError} When the server reports a cancelled task.
   * @throws {@link McpTaskFailedError} When the server reports a failed task.
   */
  public async callTool(tool: McpTool, args: JSONValue, options?: McpCallToolOptions): Promise<JSONValue> {
    if (options?.timeoutMs !== undefined) assertPositiveDuration(options.timeoutMs, 'MCP call timeout')
    if (!this._tasksConfig) {
      const outcome = await this._withReconnect(tool, options?.signal, () =>
        this._invokeTool(tool, args, {
          ...(options?.signal && { signal: options.signal }),
          ...(options?.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
          ...(options?.progressCallback && { progressCallback: options.progressCallback }),
        })
      )
      return outcome.result as JSONValue
    }

    const tasksConfig = this._tasksConfig
    const operation = this._createTaskOperation(options?.signal, options?.timeoutMs ?? tasksConfig.pollTimeoutMs)
    try {
      const outcome = await this._withReconnect(tool, operation.signal, () =>
        this._invokeTool(
          tool,
          args,
          {
            signal: operation.signal,
            timeoutMs: tasksConfig.requestTimeoutMs,
            ...(options?.progressCallback && { progressCallback: options.progressCallback }),
          },
          operation,
          true
        )
      )
      return outcome.result as JSONValue
    } catch (error) {
      throw operation.signal.aborted ? abortReason(operation.signal) : error
    } finally {
      operation.dispose()
    }
  }

  /**
   * Invokes a tool once and returns either its direct result or a server-created task handle.
   *
   * This operation never polls or consumes a returned task handle. Task creation is controlled
   * by the server; the client only advertises support when `tasksConfig` is configured.
   *
   * @param tool - The McpTool instance to invoke.
   * @param args - The arguments to pass to the tool.
   * @param options - Optional settings for the request.
   * @returns The direct tool result or task handle returned by the server.
   */
  public async submitTool(tool: McpTool, args: JSONValue, options?: McpCallToolOptions): Promise<McpSubmitToolResult> {
    if (options?.timeoutMs !== undefined) assertPositiveDuration(options.timeoutMs, 'MCP call timeout')
    if (!this._tasksConfig) {
      throw new Error('SEP-2663 task operations require McpClient tasksConfig')
    }

    const operation = this._createTaskOperation(options?.signal, options?.timeoutMs ?? this._tasksConfig.pollTimeoutMs)
    try {
      await this.connect(false, { signal: operation.signal })
      if (this._state === 'failed') throw new Error('MCP server failed to connect. Call connect(true) to retry.')
      this._assertTaskLifecycleAvailable()

      const ext = await loadExtTasks()
      const params = this._prepareToolCall(tool, args)
      const definition = this._serverToolDefinitions.get(params.name)
      const response = await this._taskTransport!.request('tools/call', params as Record<string, unknown>, {
        signal: operation.signal,
        timeoutMs: remainingTime(operation.deadline, this._tasksConfig.requestTimeoutMs),
        maxTotalTimeoutMs: remainingTime(operation.deadline, this._tasksConfig.pollTimeoutMs),
        resetTimeoutOnProgress: true,
        ...(!isBrowserRuntime() && { headers: buildMcpParamHeaders(definition?.inputSchema, params.arguments ?? {}) }),
      })
      if (ext.core.isCreateTaskResultV2(response)) {
        return parseTaskResponse(
          response,
          (value) => ext.core.CreateTaskResultV2Schema.parse(value),
          'tools/call'
        ) as unknown as McpSubmitToolResult
      }
      const direct = parseTaskResponse(
        response,
        (value) => ext.core.CallToolResultV2Schema.parse(value),
        'tools/call'
      ) as Record<string, unknown>
      delete direct.resultType
      return direct as McpSubmitToolResult
    } catch (error) {
      throw operation.signal.aborted ? abortReason(operation.signal) : error
    } finally {
      operation.dispose()
    }
  }

  /**
   * Retrieves the current state of a SEP-2663 task.
   *
   * @param taskId - Server-issued task identifier.
   * @param options - Optional lifecycle request settings.
   * @returns The validated task state, including terminal result or error data when present.
   */
  public async getTask(taskId: string, options?: McpTaskRequestOptions): Promise<McpGetTaskResult> {
    assertTaskId(taskId)
    const ext = await loadExtTasks()
    const result = await this._requestTask('tasks/get', { taskId }, options)
    const task = parseTaskResponse(result, (value) => ext.core.GetTaskResultV2Schema.parse(value), 'tasks/get')
    if (task.taskId !== taskId) {
      throw new SdkError(SdkErrorCode.InvalidResult, 'MCP tasks/get response returned a different taskId')
    }
    return task as unknown as McpGetTaskResult
  }

  /**
   * Supplies one or more responses to outstanding task input requests.
   *
   * Partial response sets are supported; the server may keep the task in `input_required`
   * until every outstanding request has been answered.
   *
   * @param taskId - Server-issued task identifier.
   * @param inputResponses - Responses keyed by the corresponding input request key.
   * @param options - Optional lifecycle request settings.
   * @returns The server's validated acknowledgement.
   */
  public async updateTask(
    taskId: string,
    inputResponses: McpInputResponses,
    options?: McpTaskRequestOptions
  ): Promise<McpUpdateTaskResult> {
    assertTaskId(taskId)
    const ext = await loadExtTasks()
    const outbound = parseTaskResponse(
      inputResponses,
      (value) => ext.core.InputResponsesV2Schema.parse(value),
      'tasks/update input'
    )
    const result = await this._requestTask('tasks/update', { taskId, inputResponses: outbound }, options)
    return parseTaskResponse(
      result,
      (value) => ext.core.UpdateTaskResultV2Schema.parse(value),
      'tasks/update'
    ) as unknown as McpUpdateTaskResult
  }

  /**
   * Requests cooperative cancellation of a SEP-2663 task.
   *
   * A successful acknowledgement does not guarantee that the server stopped the work or that
   * the task will eventually report `cancelled`.
   *
   * @param taskId - Server-issued task identifier.
   * @param options - Optional lifecycle request settings.
   * @returns The server's validated acknowledgement.
   */
  public async cancelTask(taskId: string, options?: McpTaskRequestOptions): Promise<McpCancelTaskResult> {
    assertTaskId(taskId)
    const ext = await loadExtTasks()
    const result = await this._requestTask('tasks/cancel', { taskId }, options)
    return parseTaskResponse(
      result,
      (value) => ext.core.CancelTaskResultV2Schema.parse(value),
      'tasks/cancel'
    ) as unknown as McpCancelTaskResult
  }

  private async _invokeTool(
    tool: McpTool,
    args: JSONValue,
    options: McpCallToolOptions,
    operation?: TaskOperation,
    completeLegacyTask = false
  ): Promise<McpToolCallOutcome> {
    await this._connectForConsumer(operation?.signal ?? options.signal)
    if (this._state === 'failed') throw new Error('MCP server failed to connect. Call connect(true) to retry.')

    const params = this._prepareToolCall(tool, args)

    // Task support is read from tools/list metadata, so a tool invoked before any listing
    // fetches it once.
    if (
      completeLegacyTask &&
      this._client.getNegotiatedProtocolVersion() === '2025-11-25' &&
      this._client.getServerCapabilities()?.tasks?.requests?.tools?.call !== undefined
    ) {
      await this._ensureServerToolDefinitions(operation!)
    }

    // The upstream codec rejects extension result types before custom result schemas run.
    if (completeLegacyTask && this._supportsLegacyTask(params.name)) {
      this._warnTaskProgressUnsupported(options)
      const outputSchema = compileToolOutputSchema(
        params.name,
        this._serverToolDefinitions.get(params.name)?.outputSchema
      )
      const result = await this._callLegacyTask(params, operation!)
      await validateToolOutput(params.name, outputSchema, result)
      return { result }
    }

    if (operation && this._supportsTaskExtension()) {
      if (!this._taskRoutingUnavailable) {
        this._warnTaskProgressUnsupported(options)
        return await this._invokeTaskTool(tool, params, operation, options.timeoutMs!)
      }
      if (!this._taskRoutingWarned) {
        this._taskRoutingWarned = true
        logger.warn(
          `client=<${this._clientName}> | server advertises SEP-2663 tasks but a caller-supplied Streamable HTTP transport cannot carry Mcp-Name routing headers, calling tools directly | use the url configuration for task execution`
        )
      }
    }

    // A progress token only goes on the wire when a progress handler is registered, which is
    // what makes resetTimeoutOnProgress take effect; a no-op stands in without a user callback.
    const onprogress = this._buildProgressHandler(options)
    return {
      result: await this._client.callTool(params, {
        ...(options.signal && { signal: options.signal }),
        ...(options.timeoutMs !== undefined && {
          timeout: options.timeoutMs,
          maxTotalTimeout: operation
            ? remainingTime(operation.deadline, this._tasksConfig!.pollTimeoutMs)
            : options.timeoutMs,
          resetTimeoutOnProgress: true,
        }),
        ...(onprogress ? { onprogress } : options.timeoutMs !== undefined && { onprogress: (): void => {} }),
      }),
    }
  }

  /** Runs a tool call and, with `autoReconnect`, rebuilds a dropped session around it at most once. */
  private async _withReconnect(
    tool: McpTool,
    signal: AbortSignal | undefined,
    invoke: () => Promise<McpToolCallOutcome>
  ): Promise<McpToolCallOutcome> {
    if (!this._autoReconnect) return await invoke()

    let retryAllowed = true
    let epoch = this._sessionEpoch
    let brokenEpoch: number | undefined
    try {
      if (this._canReconnect() && !this._isSessionReady()) {
        // A rebuild this call ran uses up its retry; one another caller already finished does not.
        retryAllowed = false
        retryAllowed = !(await this._reconnect(undefined, signal))
      }
      // Connects a client that never has before, so `epoch` names the session the call runs on.
      await this._connectForConsumer(signal)
      epoch = this._sessionEpoch
      return await invoke()
    } catch (error) {
      if (!retryAllowed || !isSessionLostError(error) || !this._canReconnect()) throw error
      logger.warn(
        `client=<${this._clientName}>, tool=<${tool.name}>, error=<${error}> | mcp session lost, retrying tool call once`
      )
      if (isSessionTerminatedError(error) || isNetworkFailure(error)) brokenEpoch = epoch
    }
    await this._reconnect(brokenEpoch, signal)
    return await invoke()
  }

  /** Whether a dropped session may be rebuilt: the client connected or tried to, and was not disconnected on purpose. */
  private _canReconnect(): boolean {
    return this._state !== 'disconnected' || this._sessionLost || this._rebuild !== undefined
  }

  private _isSessionReady(): boolean {
    return this._state === 'connected' && this._client.transport !== undefined
  }

  /**
   * Rebuilds the session unless a usable one is already up. A `brokenEpoch` names a session whose
   * transport is alive but which the server terminated; it is replaced even though it looks ready.
   * Concurrent callers wait for one rebuild. Returns whether this call ran the rebuild.
   */
  private async _reconnect(brokenEpoch: number | undefined, signal: AbortSignal | undefined): Promise<boolean> {
    if (signal?.aborted) throw abortReason(signal)
    while (this._rebuild) {
      try {
        await this._awaitRebuild(this._rebuild, signal)
      } catch (error) {
        if (signal?.aborted) throw error
      }
    }
    if (this._isSessionReady() && this._sessionEpoch !== brokenEpoch) return false
    if (!this._canReconnect()) throw new SdkError(SdkErrorCode.ConnectionClosed, 'MCP client disconnected')

    logger.warn(`client=<${this._clientName}> | mcp session lost, reconnecting`)
    const controller = new AbortController()
    const rebuild: Rebuild = {
      promise: this._rebuildWithBackoff(controller.signal).finally(() => {
        if (this._rebuild === rebuild) this._rebuild = undefined
      }),
      controller,
      waiters: 0,
    }
    this._rebuild = rebuild
    await this._awaitRebuild(rebuild, signal)
    return true
  }

  /** Waits for a shared rebuild; when the last caller waiting on it cancels, the rebuild stops. */
  private async _awaitRebuild(rebuild: Rebuild, signal: AbortSignal | undefined): Promise<void> {
    rebuild.waiters++
    try {
      await (signal ? raceWithAbort(rebuild.promise, signal) : rebuild.promise)
    } finally {
      rebuild.waiters--
      if (signal?.aborted && rebuild.waiters === 0) rebuild.controller.abort(abortReason(signal))
    }
  }

  /**
   * Reconnects with up to `RECONNECT_MAX_ATTEMPTS` attempts, or one while a recent failure is fresh.
   * The attempts share one `startupTimeout` budget, so one that waited the server out is the last.
   */
  private async _rebuildWithBackoff(signal: AbortSignal): Promise<void> {
    const generation = this._connectionGeneration
    const recentlyFailed =
      this._reconnectFailedAt !== undefined &&
      globalThis.performance.now() - this._reconnectFailedAt < RECONNECT_FAILURE_COOLDOWN_MS
    const maxAttempts = recentlyFailed ? 1 : RECONNECT_MAX_ATTEMPTS
    const deadline = globalThis.performance.now() + this._startupTimeoutMs
    try {
      for (let attempt = 1; ; attempt++) {
        this._assertConnectionCurrent(generation)
        try {
          if (signal.aborted) throw abortReason(signal)
          await this._connectShared(true, undefined, Math.max(1, Math.ceil(deadline - globalThis.performance.now())))
          if (this._state === 'failed') throw new Error('MCP server failed to connect. Call connect(true) to retry.')
          break
        } catch (error) {
          const delayMs = RECONNECT_INITIAL_DELAY_MS * 2 ** (attempt - 1)
          const isLast = attempt === maxAttempts || globalThis.performance.now() + delayMs >= deadline
          if (signal.aborted || generation !== this._connectionGeneration || isLast) throw error
          logger.warn(
            `client=<${this._clientName}>, attempt=<${attempt}/${maxAttempts}>, delay=<${delayMs}ms>, error=<${error}> | mcp reconnect failed, retrying`
          )
          await abortableDelay(delayMs, signal)
        }
      }
    } catch (error) {
      if (generation !== this._connectionGeneration) throw error
      if (signal.aborted) {
        this._sessionLost = !this._isSessionReady()
        throw abortReason(signal)
      }
      this._sessionLost = true
      this._reconnectFailedAt = globalThis.performance.now()
      throw this._buildTransport ? error : transportNotReconnectedError(error)
    }
  }

  private _supportsLegacyTask(toolName: string): boolean {
    if (this._client.getNegotiatedProtocolVersion() !== '2025-11-25') return false
    const tasks = this._client.getServerCapabilities()?.tasks
    const support = this._serverToolDefinitions.get(toolName)?.execution?.taskSupport
    return tasks?.requests?.tools?.call !== undefined && (support === 'optional' || support === 'required')
  }

  private _prepareToolCall(tool: McpTool, args: JSONValue): CallToolRequest['params'] {
    if (args === null || args === undefined) {
      args = {}
    }
    if (typeof args !== 'object' || Array.isArray(args)) {
      throw new Error(
        `MCP Protocol Error: Tool arguments must be a JSON Object (named parameters). Received: ${Array.isArray(args) ? 'Array' : typeof args}`
      )
    }
    // Inject OpenTelemetry trace context into tool arguments for distributed tracing
    const enhancedArgs = this._disableMcpInstrumentation ? args : injectTraceContext(args)
    return {
      name: this._serverToolNames.get(tool) ?? tool.name,
      arguments: enhancedArgs as Record<string, unknown>,
    }
  }

  private _supportsTaskExtension(): boolean {
    if (!this._taskTransport || this._client.getProtocolEra() !== 'modern') return false
    const extensions = this._client.getServerCapabilities()?.extensions
    return isRecord(extensions) && isRecord(extensions[TASKS_EXTENSION])
  }

  private async _invokeTaskTool(
    tool: McpTool,
    params: CallToolRequest['params'],
    operation: TaskOperation,
    requestTimeoutMs: number
  ): Promise<McpToolCallOutcome> {
    const ext = await loadExtTasks()
    const session = this._ensureTaskSession(ext)
    const definition = this._serverToolDefinitions.get(params.name) ?? {
      ...(tool.toolSpec.inputSchema !== undefined && { inputSchema: tool.toolSpec.inputSchema }),
      ...(tool.toolSpec.outputSchema !== undefined && { outputSchema: tool.toolSpec.outputSchema }),
    }
    const outputSchema = compileToolOutputSchema(params.name, definition.outputSchema)
    const execution = await session.callTool(params.name, (params.arguments ?? {}) as Record<string, JsonValue>, {
      signal: operation.signal,
      requestTimeoutMs: remainingTime(operation.deadline, requestTimeoutMs),
      resetTimeoutOnProgress: true,
      ...(!isBrowserRuntime() && { headers: buildMcpParamHeaders(definition.inputSchema, params.arguments ?? {}) }),
    })
    try {
      const { outcome } = await execution.settle()
      const result = taskOutcomeResult(ext, outcome)
      await validateToolOutput(params.name, outputSchema, result)
      return { result }
    } finally {
      // An aborted lifecycle signal settles the execution locally, so close() alone would skip
      // the cooperative cancel and leave the server-side task running until its TTL.
      if (operation.signal.aborted) await execution.cancel().catch(() => undefined)
      await execution.close()
    }
  }

  private _ensureTaskSession(ext: ExtTasks): TaskEnabledSession {
    if (this._taskSession) return this._taskSession
    const taskTransport = this._taskTransport!
    this._taskSession = ext.client.createTaskSessionFromClient(this._client, {
      endpointId: this._clientName,
      tools: {
        currentTool: (name) => {
          const definition = this._serverToolDefinitions.get(name)
          if (!definition) return undefined
          return ext.client.toolDeclaration({
            name,
            inputSchema: (definition.inputSchema ?? {}) as Readonly<Record<string, JsonValue>>,
            ...(definition.outputSchema !== undefined && {
              outputSchema: definition.outputSchema as Readonly<Record<string, JsonValue>>,
            }),
            ...(definition.execution?.taskSupport !== undefined && {
              execution: { taskSupport: definition.execution.taskSupport },
            }),
          })
        },
      },
      rawDispatch: async (request, options) => {
        const { method, params } = request as { method: string; params?: Record<string, unknown> }
        try {
          const result = await taskTransport.request(method as Parameters<TaskTransport['request']>[0], params ?? {}, {
            timeoutMs: options?.context?.requestTimeoutMs ?? this._tasksConfig!.requestTimeoutMs,
            ...(options?.context?.resetTimeoutOnProgress !== undefined && {
              resetTimeoutOnProgress: options.context.resetTimeoutOnProgress,
            }),
            ...(options?.signal && { signal: options.signal }),
            ...(options?.context?.headers && { headers: options.context.headers }),
          })
          return { kind: 'result', result: result as JsonValue }
        } catch (error) {
          if (error instanceof ProtocolError) {
            return {
              kind: 'error',
              error: {
                code: error.code,
                message: error.message,
                ...(error.data !== undefined && { data: error.data as JsonValue }),
              },
            }
          }
          throw error
        }
      },
      v2RequestFraming: {
        protocolVersion: this._client.getNegotiatedProtocolVersion() ?? TASKS_PROTOCOL_VERSION,
        clientInfo: { name: this._clientName, version: this._clientVersion },
        clientCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
      },
      onInputRequest: ext.client.createApplicationInputHandler({
        elicitation: async (request, context) => {
          const callback = this._elicitationCallback
          if (!callback) {
            throw new SdkError(
              SdkErrorCode.CapabilityNotSupported,
              'No MCP input handler is registered for "elicitation/create"'
            )
          }
          const inputId =
            context.taskId !== undefined ? `task:${context.taskId}:${context.inputId ?? ''}` : context.inputId
          const wireParams = request.params as Parameters<ElicitationCallback>[1] & { elicitationId?: string }
          // Modern URL elicitation omits the legacy elicitationId; synthesize the task-scoped id so
          // existing callbacks typed against ElicitRequestParams keep working.
          const params =
            wireParams.mode === 'url' && wireParams.elicitationId === undefined
              ? { ...wireParams, elicitationId: inputId ?? 'task-input' }
              : wireParams
          const response = await callback(this._createTaskInputContext(inputId, context.signal), params)
          const validated = ext.core.ElicitResultV2Schema.safeParse(response)
          if (!validated.success) {
            throw new SdkError(SdkErrorCode.InvalidResult, 'MCP elicitation callback returned a malformed response')
          }
          return validated.data as ApplicationElicitResult
        },
        sampling: () => {
          throw new SdkError(
            SdkErrorCode.CapabilityNotSupported,
            'No MCP input handler is registered for "sampling/createMessage"'
          )
        },
        roots: () => {
          throw new SdkError(SdkErrorCode.CapabilityNotSupported, 'No MCP input handler is registered for "roots/list"')
        },
      }),
      onError: (error) => {
        logger.warn(`client=<${this._clientName}>, error=<${error}> | mcp task session error`)
      },
    })
    return this._taskSession
  }

  private async _closeTaskSession(): Promise<void> {
    const session = this._taskSession
    this._taskSession = undefined
    await session?.close().catch(() => undefined)
  }

  private _createTaskInputContext(inputId: string | undefined, signal: AbortSignal | undefined): ElicitationContext {
    const inputSignal = signal ?? new AbortController().signal
    const unavailable = async (): Promise<never> => {
      throw new SdkError(SdkErrorCode.SendFailed, 'Related messaging is unavailable for an embedded MCP input request')
    }
    return {
      ...(this._transport?.sessionId && { sessionId: this._transport.sessionId }),
      // The top-level `signal` mirrors `mcpReq.signal` for callbacks written against the
      // deprecated ElicitationContext.signal field.
      signal: inputSignal,
      mcpReq: {
        id: inputId ?? 'task-input',
        method: 'elicitation/create',
        signal: inputSignal,
        requestState: (): undefined => undefined,
        send: unavailable,
        notify: unavailable,
      },
    } as unknown as ElicitationContext
  }

  private async _requestTask(
    method: 'tasks/get' | 'tasks/update' | 'tasks/cancel',
    params: Record<string, unknown>,
    options?: McpTaskRequestOptions
  ): Promise<unknown> {
    const timeoutMs = options?.timeoutMs ?? this._tasksConfig?.requestTimeoutMs ?? McpClient.DEFAULT_REQUEST_TIMEOUT
    assertPositiveDuration(timeoutMs, 'MCP task request timeout')
    const operation = this._createTaskOperation(options?.signal, timeoutMs)
    try {
      await this.connect(false, { signal: operation.signal })
      if (this._state === 'failed') throw new Error('MCP server failed to connect. Call connect(true) to retry.')
      this._assertTaskLifecycleAvailable()
      return await this._taskTransport!.request(method, params, {
        signal: operation.signal,
        timeoutMs: remainingTime(operation.deadline, timeoutMs),
      })
    } catch (error) {
      throw operation.signal.aborted ? abortReason(operation.signal) : error
    } finally {
      operation.dispose()
    }
  }

  private _assertTaskLifecycleAvailable(): void {
    if (!this._tasksConfig) {
      throw new Error('SEP-2663 task operations require McpClient tasksConfig')
    }
    if (this._taskRoutingUnavailable) {
      throw new Error(
        'SEP-2663 tasks over Streamable HTTP require the "url" configuration so Mcp-Name task routing headers can be applied'
      )
    }
    if (!this._supportsTaskExtension()) {
      throw new Error(`MCP server did not advertise the ${TASKS_EXTENSION} extension`)
    }
  }

  private async _ensureServerToolDefinitions(operation: TaskOperation): Promise<void> {
    if (this._serverToolsListed) return
    try {
      const result = await this._client.listTools(undefined, {
        timeout: remainingTime(operation.deadline, this._tasksConfig!.requestTimeoutMs),
        signal: operation.signal,
      })
      this._serverToolDefinitions = new Map(result.tools.map((tool) => [tool.name, toMcpServerToolDefinition(tool)]))
    } catch (error) {
      // A cancelled or expired operation must surface as such, not as a listing failure.
      if (operation.signal.aborted) throw error
      logger.warn(`error=<${error}> | failed to list tools for legacy task support detection`)
    }
    // Set only once the listing settles: an aborted fetch must stay retryable, and a concurrent
    // first call must not skip the fetch while this one is still in flight.
    this._serverToolsListed = true
  }

  private async _callLegacyTask(params: CallToolRequest['params'], operation: TaskOperation): Promise<CallToolResult> {
    const requestOptions = (): CallToolRequestOptions => ({
      signal: operation.signal,
      timeout: remainingTime(operation.deadline, this._tasksConfig!.requestTimeoutMs),
      maxTotalTimeout: remainingTime(operation.deadline, this._tasksConfig!.pollTimeoutMs),
      resetTimeoutOnProgress: true,
      // A progress token only goes on the wire when a progress handler is registered, which is
      // what makes resetTimeoutOnProgress take effect.
      onprogress: (): void => {},
    })
    const { task } = await this._client.request(
      { method: 'tools/call', params: { ...params, task: {} } },
      specTypeSchemas.CreateTaskResult,
      requestOptions()
    )
    let state = task
    try {
      while (state.status === 'working') {
        await abortableDelay(
          Math.max(MINIMUM_POLL_INTERVAL_MS, state.pollInterval ?? this._tasksConfig!.pollIntervalMs),
          operation.signal
        )
        state = await this._client.request(
          { method: 'tasks/get', params: { taskId: task.taskId } },
          specTypeSchemas.GetTaskResult,
          requestOptions()
        )
      }
      if (state.status === 'cancelled') throw new McpTaskCancelledError(state.statusMessage)
      if (state.status === 'failed') throw new McpTaskFailedError(state.statusMessage)
      // tasks/result delivers queued server requests when a legacy task requires input. The server
      // holds this request while input is pending and sends no progress, so the wait is bounded by
      // the overall operation deadline instead of the per-request inactivity timeout.
      return await this._client.request(
        { method: 'tasks/result', params: { taskId: task.taskId } },
        specTypeSchemas.CallToolResult,
        state.status === 'input_required'
          ? { ...requestOptions(), timeout: remainingTime(operation.deadline, this._tasksConfig!.pollTimeoutMs) }
          : requestOptions()
      )
    } catch (error) {
      if (
        state.status !== 'completed' &&
        state.status !== 'failed' &&
        state.status !== 'cancelled' &&
        this._state === 'connected' &&
        this._client.getServerCapabilities()?.tasks?.cancel !== undefined
      ) {
        // Cleanup is best-effort and tightly bounded so a stalled server cannot delay surfacing
        // the original failure.
        void this._client
          .request({ method: 'tasks/cancel', params: { taskId: task.taskId } }, specTypeSchemas.CancelTaskResult, {
            timeout: Math.min(1_000, this._tasksConfig!.requestTimeoutMs),
          })
          .catch(() => undefined)
      }
      throw error
    }
  }

  /** Warns once when a progress callback is registered on a call that is routed as a task. */
  private _warnTaskProgressUnsupported(options?: McpCallToolOptions): void {
    if (this._taskProgressWarned || !(options?.progressCallback ?? this._progressCallback)) return
    this._taskProgressWarned = true
    logger.warn(
      `client=<${this._clientName}> | progress callbacks are not delivered for tool calls the server runs as a task`
    )
  }

  private _buildProgressHandler(options?: McpCallToolOptions): ((progress: McpProgress) => void) | undefined {
    const progressCallback = options?.progressCallback ?? this._progressCallback
    if (!progressCallback) return undefined
    // The vendor client discards handler failures (a sync throw goes to the unset onerror and a
    // rejected promise becomes an unhandled rejection), so failures are logged here instead.
    return (progress: McpProgress): void => {
      void Promise.resolve()
        .then(() => progressCallback(progress))
        .catch((error: unknown) => {
          logger.warn(`client=<${this._clientName}>, error=<${String(error)}> | progress callback failed`)
        })
    }
  }

  private _createTaskOperation(externalSignal: AbortSignal | undefined, timeoutMs: number): TaskOperation {
    const controller = new AbortController()
    this._taskControllers.add(controller)
    const deadline = Date.now() + timeoutMs
    const abortFromExternal = (): void => controller.abort(abortReason(externalSignal))
    const timeout = setTimeout(() => {
      controller.abort(
        new SdkError(SdkErrorCode.RequestTimeout, `MCP task did not complete within ${timeoutMs}ms`, {
          timeoutMs,
        })
      )
    }, timeoutMs)

    if (externalSignal?.aborted) {
      abortFromExternal()
    } else {
      externalSignal?.addEventListener('abort', abortFromExternal, { once: true })
    }

    return {
      deadline,
      signal: controller.signal,
      dispose: (): void => {
        clearTimeout(timeout)
        externalSignal?.removeEventListener('abort', abortFromExternal)
        this._taskControllers.delete(controller)
      },
    }
  }
}

class TaskClient extends Client {
  public outboundMetadata(): Record<string, unknown> | undefined {
    return this._outboundMetaEnvelope()
  }
}

function taskOutcomeResult(ext: ExtTasks, outcome: TaskOutcome<unknown>): CallToolResult {
  if (outcome.status === 'cancelled') throw new McpTaskCancelledError(outcome.task?.statusMessage)
  if (outcome.status === 'failed') {
    throw new McpTaskFailedError(outcome.error.message, {
      ...(outcome.error.code !== undefined && { code: outcome.error.code }),
      ...(outcome.error.data !== undefined && { data: outcome.error.data }),
    })
  }
  const result = { ...(ext.client.resultFromTaskOutcome(outcome) as Record<string, unknown>) }
  delete result.resultType
  return result as CallToolResult
}

function assertTaskId(taskId: string): void {
  if (taskId.length === 0) throw new TypeError('MCP taskId must not be empty')
}

function parseTaskResponse<Result>(value: unknown, parse: (value: unknown) => Result, operation: string): Result {
  try {
    return parse(value)
  } catch {
    throw new SdkError(SdkErrorCode.InvalidResult, `MCP ${operation} returned a malformed SEP-2663 response`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isBrowserRuntime(): boolean {
  return globalThis.window !== undefined && globalThis.document !== undefined
}

function resolveTasksConfig(config: TasksConfig | undefined): ResolvedTasksConfig | undefined {
  if (config === undefined) return undefined

  const resolved = {
    pollTimeoutMs: config.pollTimeout ?? McpClient.DEFAULT_POLL_TIMEOUT,
    requestTimeoutMs: config.requestTimeout ?? config.ttl ?? McpClient.DEFAULT_REQUEST_TIMEOUT,
    pollIntervalMs: config.pollInterval ?? McpClient.DEFAULT_POLL_INTERVAL_MS,
  }
  assertPositiveDuration(resolved.pollTimeoutMs, 'MCP task overall timeout')
  assertPositiveDuration(resolved.requestTimeoutMs, 'MCP task request timeout')
  assertPositiveDuration(resolved.pollIntervalMs, 'MCP task poll interval')
  return resolved
}

function remainingTime(deadline: number, limit: number): number {
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    throw new SdkError(SdkErrorCode.RequestTimeout, 'MCP task operation timed out')
  }
  return Math.max(1, Math.min(limit, remaining))
}

/** Whether a failed tool call points at a dropped session rather than at the tool itself. */
function isSessionLostError(error: unknown): boolean {
  if (
    error instanceof SdkError &&
    (error.code === SdkErrorCode.ConnectionClosed || error.code === SdkErrorCode.NotConnected)
  ) {
    return true
  }
  return isSessionTerminatedError(error) || isNetworkFailure(error)
}

/** Whether a fetch failed on the network (refused, reset, cut off) rather than with an HTTP response. */
function isNetworkFailure(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false
  for (let cause: unknown = error.cause, depth = 0; cause && depth < 3; depth++) {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string' && NETWORK_FAILURE_CODES.has(code)) return true
    cause = (cause as { cause?: unknown }).cause
  }
  return false
}

/** Whether the server rejected the call because it no longer knows the session (transport still alive). */
function isSessionTerminatedError(error: unknown): boolean {
  const isSessionError =
    (error instanceof SdkHttpError && error.status === 404) ||
    (error instanceof ProtocolError && SESSION_LOST_ERROR_CODES.has(error.code))
  if (!isSessionError) return false
  const message = (error as Error).message.toLowerCase()
  return SESSION_LOST_ERROR_PATTERNS.some((pattern) => message.includes(pattern))
}

/** The failed rebuild of a caller-supplied transport, which can only be restarted in place. */
function transportNotReconnectedError(cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause)
  return new Error(
    `MCP transport could not be reconnected; pass "url" or a transport factory to reconnect on a new transport: ${reason}`,
    { cause }
  )
}

function abortReason(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException('The operation was aborted', 'AbortError')
}

async function abortableDelay(delayMs: number, signal: AbortSignal): Promise<undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await raceWithAbort(
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), Math.min(delayMs, MAX_TIMER_DELAY_MS))
      }),
      signal
    )
  } finally {
    clearTimeout(timeout)
  }
}

async function raceWithAbort<Result>(promise: Promise<Result>, signal: AbortSignal): Promise<Result> {
  if (signal.aborted) throw abortReason(signal)

  return await new Promise<Result>((resolve, reject) => {
    const abort = (): void => {
      cleanup()
      reject(abortReason(signal))
    }
    const cleanup = (): void => {
      signal.removeEventListener('abort', abort)
    }

    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      (result) => {
        cleanup()
        resolve(result)
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      }
    )
  })
}

/** The vendor's own stdio detection; it gates whether a probe timeout falls back to legacy. */
function isStdioShapedTransport(transport: McpTransport): boolean {
  return 'stderr' in transport && 'pid' in transport
}

function assertPositiveDuration(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) {
    throw new TypeError(`${name} must be a positive safe integer no greater than ${MAX_TIMER_DELAY_MS}`)
  }
}

function toMcpServerToolDefinition(tool: McpSdkTool): McpServerToolDefinition {
  return {
    inputSchema: tool.inputSchema as JSONSchema,
    ...(tool.execution !== undefined && { execution: tool.execution }),
    ...(tool.outputSchema !== undefined && { outputSchema: tool.outputSchema as JSONSchema }),
  }
}

function compileToolOutputSchema(
  toolName: string,
  outputSchema: JSONSchema | undefined
): CompiledToolOutputSchema | undefined {
  if (outputSchema === undefined) return undefined

  try {
    return fromJsonSchema(outputSchema as JsonSchemaType)
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 200)
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Tool '${toolName}' has an invalid outputSchema: ${message}`
    )
  }
}

async function validateToolOutput(
  toolName: string,
  outputSchema: CompiledToolOutputSchema | undefined,
  result: CallToolResult
): Promise<void> {
  if (outputSchema === undefined) return
  if (result.structuredContent === undefined && !result.isError) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      `Tool ${toolName} has an output schema but did not return structured content`
    )
  }
  if (result.structuredContent === undefined || result.isError) return

  try {
    const validation = await outputSchema['~standard'].validate(result.structuredContent)
    if (validation.issues !== undefined) {
      const message = validation.issues.map((issue) => issue.message).join('; ')
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Structured content does not match the tool's output schema: ${message}`
      )
    }
  } catch (error) {
    if (error instanceof ProtocolError) throw error
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Failed to validate structured content: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

/** Maps the public `paginationToken` option to the MCP wire's `cursor` request parameter. */
function paginationParams(options?: McpListOptions): { cursor: string } | undefined {
  return options?.paginationToken !== undefined ? { cursor: options.paginationToken } : undefined
}

/**
 * Decides whether a listed tool is exposed: allowed is applied first, then rejected, so a rejected
 * tool is excluded even when also allowed.
 */
function shouldIncludeTool(tool: McpTool, serverToolName: string, filters: McpToolFilters | undefined): boolean {
  if (!filters) return true
  if (filters.allowed !== undefined && !matchesAnyMatcher(tool, serverToolName, filters.allowed)) return false
  if (filters.rejected !== undefined && matchesAnyMatcher(tool, serverToolName, filters.rejected)) return false
  return true
}

function matchesAnyMatcher(tool: McpTool, serverToolName: string, matchers: McpToolMatcher[]): boolean {
  return matchers.some((matcher) => {
    if (typeof matcher === 'function') return matcher(tool)
    if (typeof matcher === 'string') return matcher === serverToolName

    // The sticky flag anchors the match at the start of the name, matching Python's Pattern.match.
    // A fresh RegExp keeps the caller's lastIndex untouched.
    const anchored = new RegExp(matcher.source, matcher.flags.includes('y') ? matcher.flags : `${matcher.flags}y`)
    return anchored.test(serverToolName)
  })
}

function defaultLogHandler(params: LoggingMessageNotificationParams): void {
  const { level, logger: serverLogger, data } = params
  const message = `logger=<${serverLogger ?? 'mcp'}>, data=<${JSON.stringify(data)}> | MCP server log`
  if (level === 'debug') {
    logger.debug(message)
  } else if (level === 'info' || level === 'notice') {
    logger.info(message)
  } else if (level === 'warning') {
    logger.warn(message)
  } else {
    logger.error(message)
  }
}

/**
 * Carrier object for OpenTelemetry context propagation.
 */
interface ContextCarrier {
  [key: string]: string | string[] | undefined
}

/**
 * Injects OpenTelemetry trace context into MCP tool call arguments.
 * Returns the args with a `_meta` field containing W3C traceparent headers.
 * If no active span exists or injection fails, returns the original args unchanged.
 *
 * @param args - The tool call arguments (must be a non-null object)
 * @returns The args with trace context injected, or the original args on failure
 */
function injectTraceContext(args: JSONValue): JSONValue {
  try {
    const currentContext = context.active()
    const currentSpan = trace.getSpan(currentContext)

    if (!currentSpan || !currentSpan.spanContext().traceId) {
      return args
    }

    const carrier: ContextCarrier = {}
    propagation.inject(currentContext, carrier)

    const existingMeta = (args as Record<string, unknown>)._meta
    const mergedMeta =
      existingMeta && typeof existingMeta === 'object' && !Array.isArray(existingMeta)
        ? { ...existingMeta, ...carrier }
        : carrier

    return {
      ...(args as Record<string, unknown>),
      _meta: mergedMeta as unknown as JSONValue,
    }
  } catch (error) {
    logger.warn(`error=<${error}> | failed to inject trace context into mcp tool call args`)
    return args
  }
}
