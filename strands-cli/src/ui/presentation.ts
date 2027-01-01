import type { JSONValue } from '@strands-agents/sdk'
import stringWidth from 'string-width'

import type { ChatDetailPanel, ChatPermissionPanel, ChatSnapshot } from './chat/controller.js'
import type { ChatEntry, ChatToolResultContent } from '../agent/types.js'
import { isBackgroundTaskTool, type BackgroundAgentActivity } from '../agent/background.js'
import { DEFAULT_CHAT_SETTINGS, type ThemeColors } from './chat/types.js'
import { modelDisplayName } from '../model/metadata.js'
import { FILE_TOOLS } from '../agent/permission-rules.js'
import { permissionModeDisplayLabel } from './permission-options.js'
import {
  expandTabs,
  normalizeDetailText,
  sanitizeTerminalText,
  truncateText,
  trimBlankLines,
  trimProse,
  wrapCells,
  wrapWords,
  escapePermissionText,
} from '../terminal/text.js'
import {
  COMPOSER_RESOURCE_PANEL_HEIGHT,
  COMPOSER_EXPANDED_PANEL_HEIGHT,
  detailPageSize,
  permissionPanelLayout,
  permissionPreviewCapacity,
} from './interaction.js'
import { isOnScreenQuestionTool } from './chat/state.js'
import { getTheme } from './theme.js'
import { isRecord } from '../values.js'

const METADATA_START_COLUMN = 2

interface MetadataPlacement {
  target: 'model' | 'cwd' | 'settings'
  text: string
  width: number
  alignment: 'flex-start' | 'center' | 'flex-end'
  controls?: { target: 'model' | 'effort' | 'permissions' | 'context'; text: string }[]
  actions?: { target: 'setup' | 'settings' | 'update'; text: string }[]
}

export function maxPermissionScroll(
  panel: ChatPermissionPanel,
  terminalHeight: number,
  terminalWidth: number,
  composerHeight = Math.min(COMPOSER_EXPANDED_PANEL_HEIGHT, Math.max(1, terminalHeight - 2)),
  selected = 0
): number {
  const layout = permissionPanelLayout(Math.max(1, terminalWidth - 2), composerHeight, panel.rows.length)
  const lines = permissionLines(panel, layout.previewTextWidth, undefined, selected)
  return Math.max(0, lines.length - permissionPreviewCapacity(lines.length, layout.previewHeight))
}

export interface PermissionLine {
  label: string
  text: string
  color?: string
  bold?: boolean
  dimColor?: boolean
}

export const PERMISSION_LABEL_WIDTH = 9
/** The rows that a reason takes before the call's own details; the whole text follows them. */
const REASON_ROWS = 3

export function permissionLines(
  panel: ChatPermissionPanel,
  width: number,
  palette: ThemeColors = getTheme(DEFAULT_CHAT_SETTINGS),
  selected = 0
): PermissionLine[] {
  const { request } = panel
  const lines: PermissionLine[] = []
  const textWidth = Math.max(1, width - PERMISSION_LABEL_WIDTH)
  const add = (label: string, rows: readonly string[], style: Omit<PermissionLine, 'label' | 'text'> = {}): void => {
    lines.push(...rows.map((text, index) => ({ label: index === 0 ? label : '', text, ...style })))
  }
  const field = (label: string, value: string, style: Omit<PermissionLine, 'label' | 'text'> = {}): void =>
    add(label, wrapCells(value, textWidth), style)
  field('Tool', request.toolName, { color: palette.accent, bold: true })
  const scope = panel.stage ? request.scopes?.[selected] : undefined
  if (scope) {
    field('Rule', escapePermissionText(scope.rule), {
      color: panel.stage === 'deny-always' ? palette.error : palette.success,
      bold: true,
    })
  }
  if (request.action !== undefined) {
    field('Action', escapePermissionText(request.action), { bold: true })
  }
  const diff = request.diff
  const reason = request.reason === undefined ? [] : wrapWords(escapePermissionText(request.reason), textWidth)
  // Without an action, only the input shows what the call does.
  const inputFirst = request.action === undefined && !diff
  if (inputFirst) field('Input', panel.body ?? '')
  const longReason = !inputFirst && reason.length > REASON_ROWS
  add('Reason', longReason ? cutRows(reason, REASON_ROWS, textWidth) : reason, { color: palette.warning })
  if (diff && !FILE_TOOLS.has(request.toolName)) {
    field('File', diff.path)
  }
  const added = diff?.lines.filter((line) => line.kind === 'add').length ?? 0
  const removed = diff?.lines.filter((line) => line.kind === 'remove').length ?? 0
  if (added + removed > 0) {
    field('Changes', `+${added} -${removed} lines${diff?.truncated ? ' (preview truncated)' : ''}`, { dimColor: true })
  }
  for (const line of diff?.lines ?? []) {
    field(line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : '', escapePermissionText(line.text), {
      ...(line.kind === 'add' ? { color: palette.success } : line.kind === 'remove' ? { color: palette.error } : {}),
      dimColor: line.kind === 'header',
    })
  }
  if (diff ? diff.truncated : !inputFirst) field('Input', panel.body ?? '')
  if (longReason) add('Reason', reason, { color: palette.warning })
  return lines
}

function cutRows(rows: readonly string[], count: number, width: number): string[] {
  const last = wrapCells(rows[count - 1]!, Math.max(1, width - 2))[0]
  return [...rows.slice(0, count - 1), `${last} …`]
}

export function maxDetailScroll(
  panel: ChatDetailPanel,
  terminalWidth: number,
  composerHeight = COMPOSER_RESOURCE_PANEL_HEIGHT
): number {
  return Math.max(0, detailLines(panel, Math.max(1, terminalWidth - 6)).length - detailPageSize(composerHeight))
}

interface DetailLine {
  text: string
  label?: string
  color?: string
  bold?: boolean
  dimColor?: boolean
  /** The row of a tool call: the color of its mark, and where the name behind the mark ends. */
  tool?: { color: string; nameEnd: number }
}

export function detailLines(
  panel: ChatDetailPanel,
  width: number,
  palette: ThemeColors = getTheme(DEFAULT_CHAT_SETTINGS)
): DetailLine[] {
  const labelWidth = Math.min(Math.max(0, ...panel.rows.map((row) => stringWidth(row.label))), Math.floor(width / 2))
  const valueWidth = Math.max(1, width - labelWidth - 2)
  const metadata = panel.rows.flatMap((row) => {
    const labels = wrapCells(normalizeDetailText(row.label), Math.max(1, labelWidth))
    const values = wrapCells(normalizeDetailText(row.description), valueWidth)
    return Array.from({ length: Math.max(labels.length, values.length) }, (_, index): DetailLine => {
      const label = labels[index] ?? ''
      return {
        label: label + ' '.repeat(Math.max(0, labelWidth - stringWidth(label)) + 2),
        text: values[index] ?? '',
      }
    })
  })
  const body = panel.activity
    ? activityDetailLines(panel.activity, width, palette)
    : (panel.wrapWords || panel.kind === 'question'
        ? wrapWords(panel.body ?? '', width)
        : wrapCells(normalizeDetailText(panel.body ?? ''), Math.max(1, width))
      ).map((text) => (panel.answer === 'failed' ? { text, color: palette.error } : { text }))
  return metadata.length > 0 ? [...metadata, { text: '' }, ...body] : body
}

function activityDetailLines(activity: BackgroundAgentActivity, width: number, palette: ThemeColors): DetailLine[] {
  const lines: DetailLine[] = []
  const push = (text: string, style: Omit<DetailLine, 'text'>, prefix = ''): void => {
    const contentWidth = Math.max(1, width - prefix.length)
    for (const [index, chunk] of wrapCells(normalizeDetailText(text), contentWidth).entries()) {
      lines.push({ text: `${index === 0 ? prefix : ' '.repeat(prefix.length)}${chunk}`, ...style })
    }
  }
  const spacer = (): void => {
    if (lines.at(-1)?.text !== '') {
      lines.push({ text: '' })
    }
  }

  push('TASK', { color: palette.accent, bold: true })
  push(activity.task, {}, '  ')

  for (const entry of activity.entries) {
    spacer()
    if (entry.type !== 'tool') {
      if (entry.type === 'reasoning') {
        push('◇ Reasoning', { color: palette.warning, bold: true })
        push(trimProse(entry.text), { dimColor: true }, '  ')
      } else {
        push(`◆ ${activity.name}`, { color: palette.accent, bold: true })
        push(trimBlankLines(entry.text), {}, '  ')
      }
      continue
    }

    const [marker, color] = entry.denied
      ? ['○', palette.warning]
      : entry.status === 'running'
        ? ['◐', palette.warning]
        : entry.status === 'success'
          ? ['✓', palette.success]
          : ['×', palette.error]
    const name = toolAction(entry.name, entry.input)
    const row = lines.length
    push(`${name}  ${summarizeToolInput(entry.name, entry.input)}`, {}, `${marker} `)
    lines[row]!.tool = { color, nameEnd: marker.length + 1 + name.length }
    if (entry.result) {
      for (const resultLine of normalizeDetailText(entry.result).split('\n')) {
        push(resultLine, { dimColor: true }, '  │ ')
      }
    }
    if (entry.error) {
      push(entry.error, { color: palette.error }, '  × ')
    }
    if (entry.denied) {
      push(`Denied: ${entry.denied}`, { dimColor: true }, '  │ ')
    }
  }

  if (activity.entries.length === 0 && activity.status === 'working') {
    spacer()
    push('◐ Starting agent...', { color: palette.warning })
  }
  if (activity.error) {
    spacer()
    push(activity.error, { color: palette.error }, '× ')
  }
  return lines
}

export function formatContext(context: ChatSnapshot['context'], width = 10): string {
  const used = context.projectedTokens ?? context.currentTokens
  if (!context.contextWindow) {
    return `${'░'.repeat(width)} —`
  }
  if (used === undefined) {
    return `${'░'.repeat(width)} 0%`
  }
  const percentage = (used / context.contextWindow) * 100
  const filled = used > 0 ? Math.max(1, Math.round(Math.min(1, used / context.contextWindow) * width)) : 0
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)} ${formatPercentage(percentage)}`
}

function formatPercentage(value: number): string {
  if (value === 0) {
    return '0%'
  }
  if (value > 0 && value < 0.1) {
    return '<0.1%'
  }
  if (value < 1) {
    return `${value.toFixed(1)}%`
  }
  return `${value.toFixed(1).replace(/\.0$/, '')}%`
}

export function contextColor(context: ChatSnapshot['context'], palette: ThemeColors): string {
  const used = context.projectedTokens ?? context.currentTokens
  if (used === undefined || !context.contextWindow) {
    return palette.accent
  }
  const percentage = (used / context.contextWindow) * 100
  return percentage >= 90 ? palette.error : percentage >= 75 ? palette.warning : palette.accent
}

export function metadataPlacements(
  snapshot: ChatSnapshot,
  terminalWidth: number,
  availableUpdate?: string
): MetadataPlacement[] {
  const separatorWidth = 2
  const available = Math.max(0, Math.floor(terminalWidth) - METADATA_START_COLUMN)
  const model = modelDisplayName(snapshot.runtime.model)
  const effortText = [snapshot.runtime.effort, snapshot.runtime.ultrafast && 'Ultrafast'].filter(Boolean).join(' · ')
  const effort = model && effortText ? ` • ${effortText}` : ''
  const baseModelLabel = model ? `${model}${effort}` : effortText
  const permission = snapshot.permissionMode
    ? permissionModeDisplayLabel(snapshot.permissionMode, snapshot.permissionPreset)
    : ''
  const permissionSuffix = permission ? `${baseModelLabel ? ' • ' : ''}${permission}` : ''
  const modelLabel = `${baseModelLabel}${permissionSuffix}`
  const settingsAction = { target: 'settings' as const, text: '/settings' }
  const fullUpdateAction = { target: 'update' as const, text: `↑ Update ${availableUpdate}` }
  const compactUpdateAction = { target: 'update' as const, text: '↑ Update' }
  const fullActionsWidth = stringWidth(`${fullUpdateAction.text}  ${settingsAction.text}`)
  const compactActionsWidth = stringWidth(`${compactUpdateAction.text}  ${settingsAction.text}`)
  const actions: NonNullable<MetadataPlacement['actions']> = !availableUpdate
    ? [{ ...settingsAction, text: truncateText(settingsAction.text, available) }]
    : fullActionsWidth <= available
      ? [fullUpdateAction, settingsAction]
      : compactActionsWidth <= available
        ? [compactUpdateAction, settingsAction]
        : [{ ...compactUpdateAction, text: truncateText(compactUpdateAction.text, available) }]
  const setupAction = { target: 'setup' as const, text: '/setup' }
  if (
    actions.at(-1)?.target === 'settings' &&
    stringWidth(actions.map(({ text }) => text).join('  ')) + stringWidth(setupAction.text) + separatorWidth <=
      available
  ) {
    actions.splice(actions.length - 1, 0, setupAction)
  }
  const settingsText = actions.map(({ text }) => text).join('  ')
  const settingsWidth = stringWidth(settingsText)
  const leftWidth = Math.max(0, available - settingsWidth - separatorWidth)
  const context = formatContext(snapshot.context)
  const minimumContextWidth = stringWidth(formatContext(snapshot.context, 1))
  const controlSeparatorWidth = modelLabel ? stringWidth(' • ') : 0
  const permissionRequiredWidth =
    stringWidth(model ? effort : baseModelLabel) + stringWidth(permissionSuffix) + Number(Boolean(model))
  const minimumModelWidth = Math.min(stringWidth(modelLabel), Math.max(1, permissionRequiredWidth))
  const contextBudget = Math.max(0, leftWidth - minimumModelWidth - controlSeparatorWidth)
  const contextWidth =
    contextBudget >= minimumContextWidth
      ? Math.min(
          stringWidth(context),
          Math.max(minimumContextWidth, leftWidth - stringWidth(modelLabel) - controlSeparatorWidth)
        )
      : 0
  const modelWidth = Math.min(
    stringWidth(modelLabel),
    Math.max(0, leftWidth - contextWidth - (contextWidth ? controlSeparatorWidth : 0))
  )
  const showEffort = !model || (effort && modelWidth > stringWidth(effort))
  const showPermission = Boolean(permission && modelWidth >= permissionRequiredWidth)
  const visiblePermissionWidth = showPermission ? stringWidth(permissionSuffix) : 0
  const modelName = truncateText(model, modelWidth - (showEffort ? stringWidth(effort) : 0) - visiblePermissionWidth)
  const effortLabel = showEffort ? truncateText(effortText, modelWidth) : ''
  const controls = [
    { target: 'model' as const, text: modelName },
    { target: 'effort' as const, text: effortLabel },
    { target: 'permissions' as const, text: showPermission ? permission : '' },
    {
      target: 'context' as const,
      text: contextWidth ? formatContext(snapshot.context, contextWidth - minimumContextWidth + 1) : '',
    },
  ].filter((control) => control.text)
  const modelText = controls.map((control) => control.text).join(' • ')
  const pathMinimumStart = modelText ? stringWidth(modelText) + separatorWidth : 0
  const pathMaximumEnd = Math.max(0, available - settingsWidth - separatorWidth)
  const pathText = truncateText(
    sanitizeTerminalText(
      snapshot.runtime.devWorkspace
        ? (snapshot.runtime.reloadStatus ??
            `dev · ${snapshot.runtime.agent} · ${snapshot.runtime.sourceWatching ? 'watching files' : 'watch off'}`)
        : snapshot.runtime.cwd
    ),
    Math.max(0, pathMaximumEnd - pathMinimumStart),
    true
  )
  const pathWidth = stringWidth(pathText)
  const pathStart = Math.max(
    pathMinimumStart,
    Math.min(Math.floor((available - pathWidth) / 2), pathMaximumEnd - pathWidth)
  )
  const modelSlotWidth = pathText ? pathStart : modelText ? available - settingsWidth : 0
  return [
    {
      target: 'model' as const,
      text: modelText,
      width: modelSlotWidth,
      alignment: 'flex-start' as const,
      controls,
    },
    {
      target: 'cwd' as const,
      text: pathText,
      width: pathWidth + (modelText ? 0 : pathStart),
      alignment: 'flex-end' as const,
    },
    {
      target: 'settings' as const,
      text: settingsText,
      width: available - modelSlotWidth - pathWidth,
      alignment: 'flex-end' as const,
      actions: actions.filter(({ text }) => text),
    },
  ].filter((placement) => placement.text)
}

export function formatTurnMetrics(durationMs: number | undefined, totalTokens: number | undefined): string {
  return [
    durationMs !== undefined ? `Worked for ${formatDuration(durationMs)}` : undefined,
    formatTokensUsed(totalTokens),
  ]
    .filter((value) => value !== undefined)
    .join(' · ')
}

export function formatTokensUsed(totalTokens: number | undefined): string | undefined {
  return totalTokens === undefined ? undefined : `${totalTokens.toLocaleString('en-US')} tokens used`
}

export function formatDuration(durationMs: number): string {
  if (durationMs < 100) {
    return '<0.1s'
  }
  if (durationMs < 10_000) {
    return `${(durationMs / 1_000).toFixed(1)}s`
  }
  const totalSeconds = Math.round(durationMs / 1_000)
  if (totalSeconds < 60) {
    return `${totalSeconds}s`
  }
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${seconds}s`
  }
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return `${hours}h ${minutes}m`
}

export function formatValue(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function summarizeValue(value: unknown): string {
  return truncateText(formatValue(value).replace(/\s+/g, ' ').trim(), 160)
}

const TOOL_ACTIONS: Readonly<Record<string, string>> = {
  bash: 'Shell',
  edit: 'Edit',
  message_agent: 'Message',
  subagent: 'Subagent',
  read: 'Read',
  retrieve_context: 'Retrieve',
  retrieve_offloaded_content: 'Retrieve',
  search_memory: 'Memory',
  shell: 'Shell',
  skills: 'Skills',
  strands_config: 'Strands Config',
  strands_dev_confirm: 'Ask',
  strands_dev_multi_select: 'Ask',
  strands_dev_number_input: 'Ask',
  strands_dev_optimization_plan: 'Optimization plan',
  strands_dev_single_select: 'Ask',
  todo_write: 'Update tasks',
  web_fetch: 'Fetch',
  web_search: 'Search',
  write: 'Write',
}

export function toolAction(name: string, input?: JSONValue): string {
  const key = name.replaceAll('-', '_').toLowerCase()
  if (isBackgroundTaskTool(key)) {
    const action = isRecord(input) ? (input.mode ?? input.action) : undefined
    if (action === 'list') return 'List background tasks'
    if (action === 'get') return 'Read background task'
    if (action === 'cancel') return 'Cancel background task'
    return 'Background tasks'
  }
  return Object.hasOwn(TOOL_ACTIONS, key) ? TOOL_ACTIONS[key]! : name
}

function summarizeStrandsConfigInput(input: Record<string, JSONValue>): string | undefined {
  const action = typeof input.action === 'string' ? input.action : undefined
  if (!action) {
    return undefined
  }
  if (action === 'models') {
    const detail = [input.provider, input.query].filter((value): value is string => typeof value === 'string')
    return truncateText(detail.length > 0 ? `models: ${detail.join(' · ')}` : 'models', 160)
  }
  if (action === 'update') {
    const profile = input.profile
    const profileObject = isRecord(profile) ? profile : undefined
    const fields = profileObject ? Object.keys(profileObject) : []
    if (fields.length === 1 && fields[0] === 'model') {
      const model = profileObject?.model
      if (typeof model === 'string') {
        return truncateText(`update model: ${modelDisplayName(model)}`, 160)
      }
    }
    return truncateText(fields.length > 0 ? `update: ${fields.join(', ')}` : 'update', 160)
  }
  if (action === 'appearance' && isRecord(input.appearance)) {
    const changes = Object.entries(input.appearance).map(([key, value]) => `${key}=${String(value)}`)
    return truncateText(changes.length > 0 ? `appearance: ${changes.join(', ')}` : action, 160)
  }
  return truncateText(action, 160)
}

export function summarizeToolInput(name: string, input: JSONValue): string {
  if (isRecord(input)) {
    const normalizedName = name.replaceAll('-', '_').toLowerCase()
    if (normalizedName === 'strands_config') {
      const summary = summarizeStrandsConfigInput(input)
      if (summary) {
        return summary
      }
    }
    if (isOnScreenQuestionTool(normalizedName)) {
      // The component on screen already shows the fields, so only the question is worth a line.
      return truncateText(typeof input.question === 'string' ? input.question : 'a setup question', 160)
    }
    if (normalizedName === 'subagent') {
      return truncateText(typeof input.task === 'string' ? input.task : '', 160)
    }
    if (typeof input.command === 'string') {
      return truncateText(input.command, 160)
    }
    if (typeof input.path === 'string') {
      const offset = typeof input.offset === 'number' ? input.offset : undefined
      const limit = typeof input.limit === 'number' ? input.limit : undefined
      const range =
        offset !== undefined ? `:${offset}${limit !== undefined ? `-${offset + Math.max(0, limit - 1)}` : ''}` : ''
      return truncateText(`${input.path}${range}`, 160)
    }
    if (typeof input.url === 'string') {
      return truncateText(input.url, 160)
    }
    if (typeof input.query === 'string') {
      return truncateText(input.query, 160)
    }
    const action =
      typeof input.action === 'string' ? input.action : typeof input.mode === 'string' ? input.mode : undefined
    const taskId =
      typeof input.task_id === 'string' ? input.task_id : typeof input.taskId === 'string' ? input.taskId : undefined
    if (isBackgroundTaskTool(normalizedName)) {
      return truncateText(taskId ?? '', 160)
    }
    if (action || taskId) {
      return truncateText([action, taskId].filter(Boolean).join(' · '), 160)
    }
    if (Object.keys(input).length === 0) {
      return ''
    }
  }
  return summarizeValue(input)
}

export function sentPeerMessage(
  entry: Extract<ChatEntry, { type: 'tool' }>
): { recipient: string; body: string } | undefined {
  if (
    entry.name.replaceAll('-', '_').toLowerCase() !== 'message_agent' ||
    !entry.input ||
    typeof entry.input !== 'object' ||
    Array.isArray(entry.input) ||
    entry.input.action !== 'send' ||
    typeof entry.input.to !== 'string' ||
    typeof entry.input.message !== 'string'
  ) {
    return undefined
  }
  let recipient = entry.input.to
  if (entry.status === 'success') {
    for (const result of entry.result ?? []) {
      if (
        result.type === 'json' &&
        result.value &&
        typeof result.value === 'object' &&
        !Array.isArray(result.value) &&
        typeof result.value.recipient === 'string'
      ) {
        recipient = result.value.recipient
        break
      }
    }
  }
  return {
    recipient: truncateText(recipient, 80),
    body: entry.input.message,
  }
}

export function isBackgroundAgent(entry: Extract<ChatEntry, { type: 'tool' }>): boolean {
  return entry.background === true || backgroundTaskDispatch(entry) !== undefined
}

export function backgroundTaskDispatch(
  entry: Extract<ChatEntry, { type: 'tool' }>
): { taskId: string; toolName: string } | undefined {
  for (const item of entry.result ?? []) {
    if (item.type !== 'text' || !item.text.startsWith('Background task dispatched.')) {
      continue
    }
    const taskId = item.text.match(/^Task ID:\s*(.+)$/m)?.[1]?.trim()
    const toolName = item.text.match(/^Tool:\s*(.+)$/m)?.[1]?.trim()
    if (taskId && toolName) {
      return { taskId, toolName }
    }
  }
  return undefined
}

/** Shows the start of a result, or its end, where a command says why it did not succeed. */
export function summarizeToolResult(
  result: readonly ChatToolResultContent[],
  fromEnd = false
): {
  lines: string[]
  hiddenLines: number
} {
  const lines = result
    .map((item) => {
      if (item.type === 'text') {
        return expandTabs(item.text)
      }
      if (item.type === 'json') {
        return formatValue(item.value)
      }
      return `[${item.type}]`
    })
    .join('\n')
    .split('\n')
    .map((line) => line.trimEnd())
  while (lines[0] === '') {
    lines.shift()
  }
  while (lines.at(-1) === '') {
    lines.pop()
  }
  // A row that says that one more line is hidden takes the room of that line.
  const count = lines.length === 4 ? 4 : 3
  const visible = (fromEnd ? lines.slice(-count) : lines.slice(0, count)).map((line) => truncateText(line, 180))
  return { lines: visible, hiddenLines: lines.length - visible.length }
}
