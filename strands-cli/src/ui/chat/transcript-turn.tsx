import { type ChatEntry, type ChatTurn } from '../../agent/types.js'
import { type ChatSnapshot } from './controller.js'
import { memo, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { Box, type DOMElement } from '#ink'
import { Markdown } from '../markdown.js'
import { MediaView, ToolResultContentView, AttachmentPreview } from '../media.js'
import {
  backgroundTaskDispatch,
  formatValue,
  formatDuration,
  formatTokensUsed,
  formatTurnMetrics,
  isBackgroundAgent,
  sentPeerMessage,
  summarizeToolInput,
  summarizeToolResult,
  toolAction,
} from '../presentation.js'
import { expandTabs, trimBlankLines, trimProse } from '../../terminal/text.js'
import { isOnScreenQuestionTool } from './state.js'
import { askingOnScreen, isPendingQuestion, isSilentOpening, PAUSED_MARKER } from './turn-status.js'
import { useSpinner } from '../animation.js'
import { Text, useTheme } from '../theme.js'

const SAFETY_STOP_REASONS: ReadonlySet<string> = new Set(['contentFiltered', 'content_filtered', 'refusal'])

type ToolStatus = Extract<ChatEntry, { type: 'tool' }>['status']

/** A tool row's displayed state; `paused` is a running call held on an approval prompt. */
export type ToolActivity = 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled'

export const TOOL_ACTIVITY: Record<
  ToolActivity,
  { label?: string; marker?: string; color: 'yellow' | 'green' | 'red' }
> = {
  running: { label: 'running', color: 'yellow' },
  paused: { label: 'paused', marker: PAUSED_MARKER, color: 'yellow' },
  succeeded: { marker: '✓', color: 'green' },
  failed: { label: 'failed', marker: '×', color: 'red' },
  cancelled: { label: 'cancelled', marker: '○', color: 'yellow' },
}

const TOOL_ACTIVITY_BY_STATUS: Record<ToolStatus, ToolActivity> = {
  running: 'running',
  success: 'succeeded',
  error: 'failed',
  cancelled: 'cancelled',
}

/** Only a running call shows the spinner; its frames must not redraw the finished ones. */
const entrySpinner = (entry: ChatEntry, spinner: string): string =>
  entry.type === 'tool' && entry.status === 'running' ? spinner : ''

export function toolActivity(status: ToolStatus, paused: boolean): ToolActivity {
  return status === 'running' && paused ? 'paused' : TOOL_ACTIVITY_BY_STATUS[status]
}

/** A group reads as its most pressing member: any running call, then failures, then cancellations. */
export function toolGroupActivity(statuses: readonly ToolStatus[], paused: boolean): ToolActivity {
  if (statuses.includes('running')) return paused ? 'paused' : 'running'
  if (statuses.includes('error')) return 'failed'
  return statuses.includes('cancelled') ? 'cancelled' : 'succeeded'
}

export function toolActivityMarker(activity: ToolActivity, spinner: string): string {
  return TOOL_ACTIVITY[activity].marker ?? spinner
}

type BlockKind = 'message' | 'reasoning' | 'answer' | 'tool' | 'status'

interface TurnBlock {
  kind: BlockKind
  key: string
  content: ReactElement
}

/** Compact spacing lets tool rows touch each other, and an answer touch the message above it. */
const COMPACT_TOUCHING: ReadonlySet<string> = new Set(['tool-tool', 'message-answer', 'answer-answer'])

/** The one place that decides the blank rows between two blocks of a turn. A block has no margins of its own. */
function blankRows(
  above: BlockKind | undefined,
  below: BlockKind,
  { transcriptSpacing, toolOutput }: ChatSnapshot['settings']
): number {
  if (!above) return 0
  // Without their output, tool calls are the rows of one list.
  if (toolOutput === 'hidden' && above === 'tool' && below === 'tool') return 0
  return transcriptSpacing === 'compact' && COMPACT_TOUCHING.has(`${above}-${below}`) ? 0 : 1
}

const ENTRY_KIND: Record<TranscriptEntry['type'], BlockKind> = {
  user: 'message',
  reasoning: 'reasoning',
  assistant: 'answer',
  media: 'answer',
  tool: 'tool',
  toolGroup: 'tool',
}

/** Models send line breaks alone between their thinking and their tool calls, which draw nothing. */
const isBlankText = (entry: ChatEntry): boolean => 'text' in entry && !/\S/u.test(entry.text)

/** How a turn ended, below its entries. */
function endingBlocks(turn: ChatTurn, showMetrics: boolean): TurnBlock[] {
  if (turn.status === 'running') return []
  const blocks: TurnBlock[] = []
  const add = (key: string, content: ReactElement): void => void blocks.push({ kind: 'status', key, content })
  if (turn.status === 'cancelled') {
    add('cancelled', <CancelledLine {...(showMetrics ? { durationMs: turn.durationMs, usage: turn.usage } : {})} />)
  }
  if (turn.status === 'error') {
    add(
      'error',
      <>
        <Text color="red">Error: {trimBlankLines(turn.error ?? '')}</Text>
        {turn.recoveryHint ? <Text dimColor>{turn.recoveryHint}</Text> : null}
      </>
    )
  }
  const stopped = stopReasonNotice(turn.stopReason)
  if (stopped) add('stopped', stopped)
  if (showMetrics && turn.status !== 'cancelled' && (turn.durationMs !== undefined || turn.usage)) {
    add('metrics', <Text dimColor>{formatTurnMetrics(turn.durationMs, turn.usage?.totalTokens)}</Text>)
  }
  return blocks
}

function CancelledLine({
  durationMs,
  usage,
}: {
  [Key in 'durationMs' | 'usage']?: ChatTurn[Key] | undefined
}): ReactElement {
  const tokens = formatTokensUsed(usage?.totalTokens)
  return (
    <Text>
      <Text color="yellow">Cancelled{durationMs === undefined ? '' : ` after ${formatDuration(durationMs)}`}</Text>
      {tokens ? <Text dimColor> · {tokens}</Text> : null}
    </Text>
  )
}

function stopReasonNotice(stopReason: string | undefined): ReactElement | undefined {
  if (!stopReason || ['endTurn', 'end_turn', 'cancelled'].includes(stopReason)) return undefined
  if (stopReason === 'maxTokens') return <Text color="yellow">Response reached its output limit.</Text>
  if (stopReason === 'interrupt') {
    return (
      <Text color="yellow">
        Stopped: a tool waits for an answer that the chat cannot give. Your next message goes on without it.
      </Text>
    )
  }
  if (!SAFETY_STOP_REASONS.has(stopReason)) return <Text dimColor>Stopped: {stopReason}</Text>
  return (
    <>
      <Text color="yellow">Stopped by the model&apos;s safety filter ({stopReason}).</Text>
      <Text dimColor>Rephrase the request or switch models.</Text>
    </>
  )
}

/**
 * A message to the agent. What the user wrote gets a lighter band with a row of its color above and below the text, so
 * that it stands out from tool rows and from the messages of other agents.
 */
function IncomingMessage({
  from,
  settings,
  children,
}: {
  /** The agent that sent it; without one, the user did. */
  from?: string
  settings: ChatSnapshot['settings']
  children: ReactNode
}): ReactElement {
  const { accent, band, surface } = useTheme()
  const padding = from === undefined && settings.transcriptSpacing === 'comfortable' ? 1 : 0
  return (
    <Box
      width="100%"
      flexDirection="column"
      paddingX={1}
      paddingY={padding}
      backgroundColor={from === undefined ? band : surface}
    >
      {from === undefined ? null : (
        <Text bold>
          <Text color={accent}>◆</Text> Message from {from}
        </Text>
      )}
      {children}
    </Box>
  )
}

export function TurnView({
  turn,
  settings,
  active = false,
  approvalToolName,
  expandedToolGroups,
  onToolGroupElement,
}: {
  turn: ChatTurn
  settings: ChatSnapshot['settings']
  active?: boolean
  /** The tool whose call is paused on an open approval prompt; stills the spinners. */
  approvalToolName?: string
  expandedToolGroups: ReadonlySet<string>
  onToolGroupElement?: (id: string, element: DOMElement | null) => void
}): ReactElement {
  const silentOpening = isSilentOpening(turn)
  const awaitingApproval = active && approvalToolName !== undefined
  // The question on screen says everything; a tool row next to it is noise.
  const asking = active && askingOnScreen(turn)
  const toolRunning = turn.entries.some((entry) => entry.type === 'tool' && entry.status === 'running')
  const spinner = useSpinner(active && toolRunning && !silentOpening && !awaitingApproval, settings.animations)
  const directShell = turn.prompt.trimStart().startsWith('!')
  // All of this comes before grouping, so that what is not shown neither splits a group nor hides in one.
  const visibleEntries = turn.entries.filter(
    (entry) =>
      !isBlankText(entry) &&
      (settings.showReasoning || entry.type !== 'reasoning') &&
      (!silentOpening || entry.type === 'assistant' || entry.type === 'media') &&
      !(asking && isPendingQuestion(entry))
  )
  const entries = settings.toolOutput === 'hidden' ? visibleEntries : groupToolEntries(visibleEntries)
  const blocks: TurnBlock[] = []
  if ((turn.prompt || turn.attachments?.length) && turn.source !== 'background') {
    blocks.push({
      kind: 'message',
      key: 'prompt',
      content: (
        <IncomingMessage settings={settings} {...(turn.source === 'peer' ? { from: turn.peer?.name ?? 'agent' } : {})}>
          {turn.attachments?.length ? <AttachmentPreview attachments={turn.attachments} maxRows={3} /> : null}
          {turn.prompt ? <Text>{trimBlankLines(expandTabs(turn.prompt))}</Text> : null}
        </IncomingMessage>
      ),
    })
  }
  for (const entry of entries) {
    const shared = {
      ...(awaitingApproval ? { approvalToolName } : {}),
      settings,
      agentName: turn.agentName,
      forceFullResult: directShell,
      ...(onToolGroupElement ? { onElement: onToolGroupElement } : {}),
    }
    blocks.push({
      kind: entry.type === 'tool' && sentPeerMessage(entry) ? 'message' : ENTRY_KIND[entry.type],
      key: entry.id,
      content:
        entry.type === 'toolGroup' ? (
          <ToolActivityGroup
            entries={entry.entries}
            spinner={entry.entries.some(({ status }) => status === 'running') ? spinner : ''}
            expanded={expandedToolGroups.has(entry.id)}
            {...shared}
          />
        ) : (
          <EntryView
            entry={entry}
            spinner={entrySpinner(entry, spinner)}
            expanded={expandedToolGroups.has(`${entry.id}:output`)}
            streaming={active && turn.status === 'running' && entry === turn.entries.at(-1)}
            {...shared}
          />
        ),
    })
  }
  blocks.push(...endingBlocks(turn, !silentOpening))
  return (
    <Box flexDirection="column" marginBottom={blocks.length > 0 ? 1 : 0}>
      {blocks.map(({ kind, key, content }, index) => (
        <Box key={key} flexDirection="column" marginTop={blankRows(blocks[index - 1]?.kind, kind, settings)}>
          {content}
        </Box>
      ))}
    </Box>
  )
}

export const CompletedTurnView = memo(
  TurnView,
  (previous, next) =>
    previous.turn === next.turn &&
    previous.settings.transcriptSpacing === next.settings.transcriptSpacing &&
    previous.settings.animations === next.settings.animations &&
    previous.settings.showReasoning === next.settings.showReasoning &&
    previous.settings.toolOutput === next.settings.toolOutput &&
    previous.expandedToolGroups === next.expandedToolGroups
)

type ToolEntry = Extract<ChatEntry, { type: 'tool' }>
type TranscriptEntry =
  | ChatEntry
  | {
      id: string
      type: 'toolGroup'
      entries: readonly ToolEntry[]
    }

function groupToolEntries(entries: readonly ChatEntry[]): TranscriptEntry[] {
  const grouped: TranscriptEntry[] = []
  let tools: ToolEntry[] = []
  const flushTools = (): void => {
    if (tools.length === 1) {
      grouped.push(tools[0]!)
    } else if (tools.length > 1) {
      grouped.push({ id: tools[0]!.id, type: 'toolGroup', entries: tools })
    }
    tools = []
  }
  for (const entry of entries) {
    if (entry.type === 'tool' && !sentPeerMessage(entry) && !isBackgroundAgent(entry)) {
      tools.push(entry)
      continue
    }
    flushTools()
    grouped.push(entry)
  }
  flushTools()
  return grouped
}

type ToolGroupProps = Omit<ComponentProps<typeof EntryView>, 'entry'> & {
  entries: readonly ToolEntry[]
  expanded: boolean
}

const ToolActivityGroup = memo(function ToolActivityGroup({
  entries,
  spinner,
  settings,
  agentName,
  forceFullResult,
  approvalToolName,
  expanded,
  onElement,
}: ToolGroupProps): ReactElement {
  const theme = useTheme()
  const id = entries[0]!.id
  const running = entries.filter((entry) => entry.status === 'running')
  const previewed = running.filter((entry) => !isOnScreenQuestionTool(entry.name))
  const paused = approvalToolName !== undefined && running.some((entry) => entry.name === approvalToolName)
  const failed = entries.filter((entry) => entry.status === 'error').length
  const cancelled = entries.filter((entry) => entry.status === 'cancelled').length
  const activity = toolGroupActivity(
    entries.map((entry) => entry.status),
    paused
  )
  const marker = toolActivityMarker(activity, spinner)
  const { color } = TOOL_ACTIVITY[activity]
  const counts = new Map<string, number>()
  for (const entry of entries) {
    const action = toolAction(entry.name, entry.input)
    counts.set(action, (counts.get(action) ?? 0) + 1)
  }
  const details = [
    `${entries.length} calls`,
    ...Array.from(counts, ([action, count]) => `${action} ×${count}`),
    ...(failed > 0 ? [`${failed} failed`] : []),
    ...(cancelled > 0 ? [`${cancelled} cancelled`] : []),
  ]
  return (
    <Box flexDirection="column">
      <Box ref={(element) => onElement?.(id, element)} width="100%" paddingX={1} backgroundColor={theme.surface}>
        <Text wrap="wrap">
          <Text dimColor>{expanded ? '▾' : '▸'} </Text>
          <Text color={color} bold>
            {marker} Tools
          </Text>
          <Text dimColor> · {details.join(' · ')}</Text>
        </Text>
      </Box>
      {(expanded ? entries : previewed.slice(-1)).map((entry) => (
        <Box key={entry.id} paddingLeft={2} flexDirection="column">
          <EntryView
            entry={entry}
            spinner={entrySpinner(entry, spinner)}
            {...(approvalToolName !== undefined ? { approvalToolName } : {})}
            settings={settings}
            agentName={agentName}
            forceFullResult={forceFullResult}
          />
        </Box>
      ))}
    </Box>
  )
}, sameToolGroup)

/** Every render groups the entries of the turn into new arrays, so the group compares what is in them. */
function sameToolGroup(previous: ToolGroupProps, next: ToolGroupProps): boolean {
  const { entries: previousEntries, ...previousProps } = previous
  const { entries: nextEntries, ...nextProps } = next
  const names = Object.keys({ ...previousProps, ...nextProps }) as (keyof typeof nextProps)[]
  return (
    previousEntries.length === nextEntries.length &&
    previousEntries.every((entry, index) => entry === nextEntries[index]) &&
    names.every((name) => previousProps[name] === nextProps[name])
  )
}

const EntryView = memo(function EntryView({
  entry,
  spinner,
  settings,
  agentName,
  forceFullResult,
  approvalToolName,
  expanded = false,
  streaming = false,
  onElement,
}: {
  entry: ChatEntry
  spinner: string
  settings: ChatSnapshot['settings']
  agentName: string
  forceFullResult: boolean
  approvalToolName?: string
  expanded?: boolean
  streaming?: boolean
  onElement?: (id: string, element: DOMElement | null) => void
}): ReactElement {
  const theme = useTheme()
  if (entry.type === 'user') {
    return (
      <IncomingMessage settings={settings} {...(entry.peer ? { from: entry.peer.name } : {})}>
        <Text>{trimBlankLines(expandTabs(entry.text))}</Text>
      </IncomingMessage>
    )
  }
  if (entry.type === 'reasoning') {
    return (
      <Box flexDirection="column">
        <Text dimColor bold>
          Reasoning
        </Text>
        <Text dimColor italic>
          {trimProse(expandTabs(entry.text))}
        </Text>
      </Box>
    )
  }
  if (entry.type === 'assistant') {
    return (
      <Box flexDirection="column">
        <Text color={theme.accent} bold>
          {agentName}
        </Text>
        <Markdown streaming={streaming}>{entry.text}</Markdown>
      </Box>
    )
  }
  if (entry.type === 'media') {
    return <MediaView content={entry.content} />
  }

  const peerMessage = sentPeerMessage(entry)
  if (peerMessage) {
    const color =
      entry.status === 'running'
        ? theme.warning
        : entry.status === 'success'
          ? theme.accent
          : entry.status === 'error'
            ? 'red'
            : 'yellow'
    return (
      <Box flexDirection="column" paddingX={1} backgroundColor={theme.surface}>
        <Text bold>
          <Text color={color}>◆</Text> Message to {peerMessage.recipient}
        </Text>
        <Text>{trimBlankLines(expandTabs(peerMessage.body))}</Text>
        {entry.error ? <Text color="red">Failed: {trimBlankLines(entry.error)}</Text> : null}
      </Box>
    )
  }

  const backgroundAgent = isBackgroundAgent(entry)
  const activity = toolActivity(entry.status, entry.name === approvalToolName)
  const dispatched = backgroundAgent && activity === 'succeeded'
  const marker = dispatched ? '↗' : toolActivityMarker(activity, spinner)
  const color = dispatched ? theme.accent : TOOL_ACTIVITY[activity].color
  if (backgroundAgent) {
    const dispatch = backgroundTaskDispatch(entry)
    const state =
      entry.status === 'error'
        ? `Background task failed (${entry.name})`
        : entry.status === 'cancelled'
          ? `Background task cancelled (${entry.name})`
          : dispatch
            ? `Background task started (${dispatch.toolName}) - ${dispatch.taskId}`
            : `Background task starting (${entry.name})`
    return (
      <Box flexDirection="column">
        <Box width="100%" paddingX={1} backgroundColor={theme.surface}>
          <Text color={color} bold>
            {marker} {state}
          </Text>
        </Box>
        {entry.error ? (
          <Box paddingLeft={3}>
            <Text color="red">└ {trimBlankLines(entry.error)}</Text>
          </Box>
        ) : null}
      </Box>
    )
  }

  const statusLabel = TOOL_ACTIVITY[activity].label
  const hiddenOutput = settings.toolOutput === 'hidden'
  // Direct shell output starts open even when tool output is hidden; clicking its row still collapses it.
  const open = forceFullResult ? !expanded : expanded
  const showDetails = !hiddenOutput || open
  const hasResult = entry.result?.some((item) => item.type !== 'text' || /\S/u.test(item.text))
  const showResult = showDetails && hasResult ? entry.result : undefined
  const fullResult = forceFullResult || settings.toolOutput === 'full'
  const resultPreview = showResult
    ? summarizeToolResult(showResult.filter((item) => item.type === 'text' || item.type === 'json'))
    : undefined
  const mediaResults = showResult?.filter((item) => item.type !== 'text' && item.type !== 'json') ?? []
  return (
    <Box flexDirection="column">
      <Box
        ref={hiddenOutput ? (element): void => onElement?.(`${entry.id}:output`, element) : undefined}
        width="100%"
        paddingX={1}
        backgroundColor={theme.surface}
      >
        <Text wrap="wrap">
          {hiddenOutput ? <Text dimColor>{open ? '▾' : '▸'} </Text> : null}
          <Text color={color} bold>
            {marker} {toolAction(entry.name, entry.input)}
          </Text>
          <Text dimColor> {summarizeToolInput(entry.name, entry.input)}</Text>
          {statusLabel ? <Text color={color}> · {statusLabel}</Text> : null}
        </Text>
      </Box>
      {settings.toolOutput === 'full' ? (
        <Box paddingLeft={3} flexDirection="column">
          <Text dimColor>input</Text>
          <Text dimColor>{formatValue(entry.input)}</Text>
        </Box>
      ) : null}
      {showResult ? (
        <Box paddingLeft={3} flexDirection="column">
          {fullResult ? <Text dimColor>result</Text> : null}
          {fullResult ? (
            <ToolResultContentView content={showResult} />
          ) : (
            <>
              {resultPreview?.lines.map((line, index) => (
                <Text key={`${entry.id}-result-${index}`} dimColor>
                  <Text color={color}>
                    {index === resultPreview.lines.length - 1 && resultPreview.hiddenLines === 0 ? '└' : '│'}
                  </Text>{' '}
                  {line || ' '}
                </Text>
              ))}
              {resultPreview && resultPreview.hiddenLines > 0 ? (
                <Text dimColor>
                  <Text color={color}>└</Text> … {resultPreview.hiddenLines} more lines
                </Text>
              ) : null}
              {mediaResults.length > 0 ? <ToolResultContentView content={mediaResults} /> : null}
            </>
          )}
        </Box>
      ) : null}
      {showDetails && entry.error ? (
        <Box paddingLeft={3}>
          <Text color="red">└ {trimBlankLines(entry.error)}</Text>
        </Box>
      ) : null}
    </Box>
  )
})
