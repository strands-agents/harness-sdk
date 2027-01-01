import { isAuthorized } from '@cedar-policy/cedar-wasm/nodejs'
import type { BeforeToolCallEvent, JSONValue } from '@strands-agents/sdk'
import { InterventionActions } from '@strands-agents/sdk'
import { resolve } from 'node:path'

import { CliConfigStore, type CliConfigSnapshot, type PermissionMode, type RuntimeConfig } from '../config/store.js'
import { containsPath } from '../paths.js'
import { errorMessage, sanitizeTerminalText } from '../terminal/text.js'
import { isRecord } from '../values.js'
import { buildFileChangePreview, sanitizeDiffPreview } from './file-changes.js'
import { ToolCallGate, type ToolCallDecision } from './interventions.js'
import { canonicalPath, permissionAction, permissionRuleDecision, permissionScopes } from './permission-rules.js'
import { type ChatDiffPreview, type ChatPermissionOption, type ChatPermissionRequest } from './types.js'

export const DEFAULT_CEDAR_POLICIES = `
permit (
  principal,
  action == Action::"read",
  resource
) when {
  context.session.path_in_workspace
};

permit (
  principal,
  action == Action::"todo_write",
  resource
);

permit (
  principal,
  action == Action::"retrieve_context",
  resource
);

// Vended by a ContextOffloader (one a project adds, or an older harness release).
permit (
  principal,
  action == Action::"retrieve_offloaded_content",
  resource
);
`

const PERMISSION_OPTIONS: readonly ChatPermissionOption[] = [
  { id: 'allow-once', label: 'Allow once', kind: 'allow_once' },
  { id: 'allow-always', label: 'Always allow', kind: 'allow_always' },
  { id: 'deny', label: 'Deny once', kind: 'reject_once' },
  { id: 'deny-always', label: 'Always deny', kind: 'reject_always' },
]

export type PermissionDecision =
  | { type: 'allow-once' }
  | { type: 'deny' }
  | { type: 'allow-always'; rule: string }
  | { type: 'deny-always'; rule: string }
type PermissionListener = (request: ChatPermissionRequest | undefined) => void

interface PermissionRequestDetails {
  agent?: object
  diff?: ChatDiffPreview
  action?: string
  scopes?: ChatPermissionRequest['scopes']
  /** Set when an intervention asks. A saved allow rule does not answer for it, so the request offers none. */
  reason?: string
  /** Whether a deny rule covers the call. A new rule also refuses the calls that already wait. */
  coveredBy?: (rule: string) => boolean
}

interface PendingPermission {
  request: ChatPermissionRequest
  details: PermissionRequestDetails
  resolve: (decision: PermissionDecision) => void
}

const INTERVENTION_REASON = 'The interventions setting asks about this call.'

const DENY: PermissionDecision = { type: 'deny' }

export class ToolPermissionBroker {
  private readonly _listeners = new Set<PermissionListener>()
  private _queue: PendingPermission[] = []
  private _active: PendingPermission | undefined
  private _nextRequest = 1
  private _disposed = false

  request(
    toolName: string,
    input: BeforeToolCallEvent['toolUse']['input'],
    details: PermissionRequestDetails = {}
  ): Promise<PermissionDecision> {
    if (this._disposed) {
      return Promise.resolve(DENY)
    }
    const { diff, action, scopes = [{ rule: toolName, label: '*' }], reason } = details
    const request: ChatPermissionRequest = {
      id: `strands-permission-${this._nextRequest++}`,
      toolName: sanitizeTerminalText(toolName),
      input: globalThis.structuredClone(input),
      options: PERMISSION_OPTIONS.filter(({ id }) => reason === undefined || id !== 'allow-always').map((option) => ({
        ...option,
      })),
      scopes: scopes.map((scope) => ({ ...scope })),
      ...(action !== undefined ? { action } : {}),
      ...(reason !== undefined ? { reason: sanitizeTerminalText(reason) } : {}),
      ...(diff ? { diff } : {}),
    }
    return new Promise((resolveDecision) => {
      this._queue.push({ request, details, resolve: resolveDecision })
      this._activateNext()
    })
  }

  /** `rule` picks one of the request's scopes for a forever choice; it defaults to the most specific. */
  respond(requestId: string, optionId?: string, rule?: string): boolean {
    const active = this._active
    const decision = active?.request.id === requestId ? permissionDecision(active.request, optionId, rule) : undefined
    if (!active || !decision) {
      return false
    }
    this._active = undefined
    active.resolve(decision)
    if (decision.type === 'deny-always') {
      this._denyAll(this._queue.filter(({ details }) => details.coveredBy?.(decision.rule)))
    }
    this._notify(undefined)
    void Promise.resolve().then(() => this._activateNext())
    return true
  }

  subscribe(listener: PermissionListener): () => void {
    this._listeners.add(listener)
    if (this._active) {
      listener(clonePermissionRequest(this._active.request))
    }
    return () => {
      this._listeners.delete(listener)
    }
  }

  cancelAll(agent?: object): void {
    const pending = [...(this._active ? [this._active] : []), ...this._queue].filter(
      ({ details }) => !agent || details.agent === agent
    )
    const activeCancelled = this._active !== undefined && pending.includes(this._active)
    if (activeCancelled) this._active = undefined
    this._denyAll(pending)
    if (activeCancelled) this._notify(undefined)
    this._activateNext()
  }

  dispose(): void {
    if (this._disposed) {
      return
    }
    this._disposed = true
    this.cancelAll()
    this._listeners.clear()
  }

  private _denyAll(pending: readonly PendingPermission[]): void {
    this._queue = this._queue.filter((permission) => !pending.includes(permission))
    for (const permission of pending) permission.resolve(DENY)
  }

  private _activateNext(): void {
    if (this._active || this._disposed) {
      return
    }
    this._active = this._queue.shift()
    if (this._active) {
      this._notify(this._active.request)
    }
  }

  private _notify(request: ChatPermissionRequest | undefined): void {
    for (const listener of this._listeners) {
      listener(request ? clonePermissionRequest(request) : undefined)
    }
  }
}

type PermissionConfig = Pick<
  RuntimeConfig,
  'snapshot' | 'setPermissionMode' | 'allowTool' | 'denyTool' | 'removeAllowedTool' | 'removeDeniedTool'
>

interface CedarPermissionsOptions {
  broker: ToolPermissionBroker
  config?: PermissionConfig
  cwd: string
  policies?: string
  configurationPreview?: () => ChatDiffPreview | undefined
  /** The revision that `configurationPreview` shows. */
  configurationRevision?: () => number | undefined
  configurationDenied?: (revision: number) => void
}

/** The gate of the chat: saved rules, the permission mode and the policies decide, and the user about the rest. */
export class CedarPermissions extends ToolCallGate {
  readonly name = 'strands:cedar-permissions'

  private readonly _broker: ToolPermissionBroker
  private readonly _config: PermissionConfig
  private readonly _policies: string
  private readonly _configurationPreview: CedarPermissionsOptions['configurationPreview']
  private readonly _configurationRevision: CedarPermissionsOptions['configurationRevision']
  private readonly _configurationDenied: CedarPermissionsOptions['configurationDenied']
  private readonly _workspace: string

  constructor(options: CedarPermissionsOptions) {
    super()
    this._broker = options.broker
    this._config = options.config ?? CliConfigStore.memory()
    this._configurationPreview = options.configurationPreview
    this._configurationRevision = options.configurationRevision
    this._configurationDenied = options.configurationDenied
    this._workspace = canonicalPath(options.cwd)
    this._policies = options.policies ?? DEFAULT_CEDAR_POLICIES
  }

  /** A saved deny rule. It also decides for the interventions, in every mode. */
  override refuse(event: BeforeToolCallEvent): ToolCallDecision | undefined {
    if (this._savedDecision(event) !== 'deny') return undefined
    const toolName = sanitizeTerminalText(event.toolUse.name)
    return this._discardIfDenied(event, InterventionActions.deny(`Tool call denied by user configuration: ${toolName}`))
  }

  override confirm(event: BeforeToolCallEvent, reason = INTERVENTION_REASON): Promise<ToolCallDecision> {
    return super.confirm(event, reason)
  }

  private _discardIfDenied(event: BeforeToolCallEvent, action: ToolCallDecision): ToolCallDecision {
    const { name, input } = event.toolUse
    if (
      action.type === 'deny' &&
      name === 'strands_config' &&
      isRecord(input) &&
      input.action === 'apply' &&
      typeof input.revision === 'number' &&
      Number.isInteger(input.revision)
    ) {
      this._configurationDenied?.(input.revision)
    }
    return action
  }

  private _savedDecision({ toolUse }: BeforeToolCallEvent): ReturnType<typeof permissionRuleDecision> {
    const { permissions } = this._config.snapshot()
    return permissionRuleDecision(sanitizeTerminalText(toolUse.name), toolUse.input, permissions, this._workspace)
  }

  protected override async judge(event: BeforeToolCallEvent): Promise<ToolCallDecision> {
    const toolName = sanitizeTerminalText(event.toolUse.name)
    if (this._config.snapshot().permissions.mode === 'bypassPermissions') {
      return InterventionActions.proceed({ reason: 'Permission checks bypassed by user configuration' })
    }
    if (this._savedDecision(event) === 'allow') {
      return InterventionActions.proceed({ reason: `Tool always allowed by user configuration: ${toolName}` })
    }
    if (isConfigurationDraft(toolName, event.toolUse.input)) {
      return InterventionActions.proceed({ reason: 'Configuration drafts and appearance changes need no approval' })
    }
    const { name, input } = event.toolUse
    const pathInWorkspace = name === 'read' && isRecord(input) && pathIsWithinWorkspace(input.path, this._workspace)
    return policiesAllow(this._policies, name, input, pathInWorkspace) ? InterventionActions.proceed() : this.ask(event)
  }

  protected override async ask(event: BeforeToolCallEvent, reason?: string): Promise<ToolCallDecision> {
    return this._discardIfDenied(event, await this._ask(event, reason))
  }

  private async _ask(event: BeforeToolCallEvent, reason?: string): Promise<ToolCallDecision> {
    const toolName = sanitizeTerminalText(event.toolUse.name)
    const { input } = event.toolUse
    if (this._isStaleApply(toolName, input)) {
      return InterventionActions.deny('Inspect the latest configuration and pass its revision to apply.')
    }
    const diff = toolName === 'strands_config' ? this._configurationPreview?.() : await buildFileChangePreview(event)
    const signal = event.agent.cancelSignal
    const cancel = (): void => this._broker.cancelAll(event.agent)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const pending = requestToolPermission(this._broker, toolName, input, this._workspace, {
        ...(diff ? { diff } : {}),
        ...(reason !== undefined ? { reason } : {}),
        agent: event.agent,
      })
      if (signal.aborted) cancel()
      const decision = await pending
      // The cancel answered the question, not the user.
      if (signal.aborted && decision.type === 'deny') return InterventionActions.deny('The turn was cancelled.')
      return await applyPermissionDecision(this._config, toolName, decision)
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  /** An apply of a revision that the preview does not show, which could become the current one after the answer. */
  private _isStaleApply(toolName: string, input: JSONValue): boolean {
    if (toolName !== 'strands_config' || !isRecord(input) || input.action !== 'apply') return false
    const revision = this._configurationRevision?.()
    return revision !== undefined && input.revision !== revision
  }

  permissionStatus(): CliConfigSnapshot {
    return this._config.snapshot()
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this._config.setPermissionMode(mode)
    this._broker.cancelAll()
  }

  allowTool(toolName: string): Promise<void> {
    return this._config.allowTool(toolName)
  }

  removeAllowedTool(toolName: string): Promise<void> {
    return this._config.removeAllowedTool(toolName)
  }

  removeDeniedTool(rule: string): Promise<void> {
    return this._config.removeDeniedTool(rule)
  }
}

/** Prompts for a call, offering the action it performs and the rules a forever choice can save. */
export function requestToolPermission(
  broker: ToolPermissionBroker,
  toolName: string,
  input: BeforeToolCallEvent['toolUse']['input'],
  workspace: string,
  details: Pick<PermissionRequestDetails, 'agent' | 'diff' | 'reason'> = {}
): Promise<PermissionDecision> {
  const action = permissionAction(toolName, input, workspace)
  const call = globalThis.structuredClone(input)
  return broker.request(toolName, input, {
    ...details,
    coveredBy: (rule) => permissionRuleDecision(toolName, call, { allow: [], deny: [rule] }, workspace) === 'deny',
    ...(action !== undefined ? { action } : {}),
    scopes: permissionScopes(toolName, input, workspace),
  })
}

export async function savePermissionDecision(
  config: Pick<RuntimeConfig, 'allowTool' | 'denyTool'>,
  decision: PermissionDecision
): Promise<void> {
  try {
    if (decision.type === 'allow-always') await config.allowTool(decision.rule)
    if (decision.type === 'deny-always') await config.denyTool(decision.rule)
  } catch (error) {
    // The model reads this, and the lines after the first can quote the configuration file.
    const reason = errorMessage(error).split('\n', 1)[0]
    throw new Error(`Your answer could not be saved: ${reason}`, { cause: error })
  }
}

/** Saves a forever choice and returns the intervention action for the call being decided. */
export async function applyPermissionDecision(
  config: Pick<RuntimeConfig, 'allowTool' | 'denyTool'>,
  toolName: string,
  decision: PermissionDecision
): Promise<ToolCallDecision> {
  await savePermissionDecision(config, decision)
  if (decision.type === 'allow-always') {
    return InterventionActions.proceed({ reason: `Tool always allowed by user configuration: ${decision.rule}` })
  }
  if (decision.type === 'deny-always') {
    return InterventionActions.deny(`Tool call denied by user configuration: ${decision.rule}`)
  }
  if (decision.type === 'allow-once') {
    return InterventionActions.proceed({ reason: `Tool approved once by the user: ${toolName}` })
  }
  return InterventionActions.deny(`Tool call denied by the user: ${toolName}`)
}

function permissionDecision(
  request: ChatPermissionRequest,
  optionId: string | undefined,
  rule: string | undefined
): PermissionDecision | undefined {
  if (!request.options.some((option) => option.id === optionId)) return undefined
  if (optionId === 'allow-once' || optionId === 'deny') return { type: optionId }
  const scopes = request.scopes ?? []
  const scope = rule === undefined ? scopes[0] : scopes.find((candidate) => candidate.rule === rule)
  if (!scope || (optionId !== 'allow-always' && optionId !== 'deny-always')) return undefined
  return { type: optionId, rule: scope.rule }
}

const DRAFT_ACTIONS: readonly unknown[] = ['inspect', 'models', 'update', 'appearance']

/** Cedar cannot evaluate some inputs, such as decimals, and throws on others. The user decides on those. */
export function policiesAllow(policies: string, toolName: string, input: JSONValue, pathInWorkspace: boolean): boolean {
  try {
    const authorization = isAuthorized({
      principal: { type: 'User', id: 'anonymous' },
      action: { type: 'Action', id: toolName },
      resource: { type: 'Resource', id: 'agent' },
      entities: [],
      context: { input: withoutNulls(input) ?? {}, session: { path_in_workspace: pathInWorkspace } },
      policies: { staticPolicies: policies },
    })
    return authorization.type === 'success' && authorization.response.decision === 'allow'
  } catch {
    return false
  }
}

/** Cedar has no null, which models send for fields they leave out. */
function withoutNulls(value: JSONValue): JSONValue {
  if (Array.isArray(value)) return value.filter((item) => item !== null).map(withoutNulls)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== null)
      .map(([key, item]) => [key, withoutNulls(item)])
  )
}

/**
 * Whether a call only reads or drafts the configuration, or changes the look, which the user sees and can undo.
 * Checked outside Cedar, which cannot evaluate a decimal, such as a temperature.
 */
export function isConfigurationDraft(toolName: string, input: unknown): boolean {
  return toolName === 'strands_config' && isRecord(input) && DRAFT_ACTIONS.includes(input.action)
}

export function pathIsWithinWorkspace(value: unknown, workspace: string): boolean {
  if (typeof value !== 'string' || !value.trim()) {
    return false
  }
  return containsPath(workspace, canonicalPath(resolve(workspace, value)))
}

function clonePermissionRequest(request: ChatPermissionRequest): ChatPermissionRequest {
  return {
    id: request.id,
    toolName: request.toolName,
    input: globalThis.structuredClone(request.input),
    options: request.options.map((option) => ({ ...option })),
    ...(request.action !== undefined ? { action: request.action } : {}),
    ...(request.scopes ? { scopes: request.scopes.map((scope) => ({ ...scope })) } : {}),
    ...(request.reason !== undefined ? { reason: request.reason } : {}),
    ...(request.diff ? { diff: sanitizeDiffPreview(request.diff) } : {}),
  }
}
