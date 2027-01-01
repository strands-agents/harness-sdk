import { type ChatEntry, type ChatToolResultContent, type ChatTurn } from '../../agent/types.js'
import { toolOutcome, type ToolOutcome } from '../../agent/tool-outcome.js'
import { type ChatSnapshot } from './controller.js'
import { memo, type ReactElement, type ReactNode } from 'react'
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
import { skillTokens } from './commands.js'
import { isOnScreenQuestionTool } from './state.js'
import { askingOnScreen, isPendingQuestion, isSilentOpening } from './turn-status.js'
import { usePulse } from '../animation.js'
import { mixHexColors } from '../../terminal/colors.js'
import { Text, useTheme } from '../theme.js'

const SAFETY_STOP_REASONS: ReadonlySet<string> = new Set(['contentFiltered', 'content_filtered', 'refusal'])

type ToolStatus = Extract<ChatEntry, { type: 'tool' }>['status']

/** A tool row's displayed state; `paused` is a running call held on an approval prompt. */
export type ToolActivity = 'running' | 'paused' | 'succeeded' | 'failed' | 'denied' | 'cancelled'

const TOOL_ACTIVITY: Record<
  ToolActivity,
  { label?: string; marker: string; color: 'yellow' | 'green' | 'red' | 'gray' }
> = {
  running: { label: 'running', marker: '●', color: 'gray' },
  paused: { label: 'paused', marker: '●', color: 'gray' },
  succeeded: { marker: '✓', color: 'green' },
  failed: { label: 'failed', marker: '×', color: 'red' },
  denied: { label: 'denied', marker: '○', color: 'yellow' },
  cancelled: { label: 'cancelled', marker: '○', color: 'yellow' },
}

const TOOL_ACTIVITY_BY_STATUS: Record<ToolStatus, ToolActivity> = {
  running: 'running',
  success: 'succeeded',
  error: 'failed',
  cancelled: 'cancelled',
}

/** Where the name of a tool starts, below which its output stands. */
const TOOL_NAME_COLUMN = 5

export function toolActivity(status: ToolStatus, paused: boolean): ToolActivity {
  return status === 'running' && paused ? 'paused' : TOOL_ACTIVITY_BY_STATUS[status]
}

/** A group reads as its most pressing member: any running call, then failures, then cancellations. */
export function toolGroupActivity(statuses: readonly ToolStatus[], paused: boolean): ToolActivity {
  if (statuses.includes('running')) return paused ? 'paused' : 'running'
  if (statuses.includes('error')) return 'failed'
  return statuses.includes('cancelled') ? 'cancelled' : 'succeeded'
}

type BlockKind = 'message' | 'reasoning' | 'answer' | 'tool' | 'status'

interface TurnBlock {
  kind: BlockKind
  key: string
  content: ReactElement
}

/** Compact spacing lets an answer touch the message above it. */
const COMPACT_TOUCHING: ReadonlySet<string> = new Set(['message-answer', 'answer-answer'])

/** The one place that decides the blank rows between two blocks of a turn. A block has no margins of its own. */
function blankRows(
  above: BlockKind | undefined,
  below: BlockKind,
  { transcriptSpacing }: ChatSnapshot['settings']
): number {
  if (!above) return 0
  // Tool calls are the rows of one list.
  if (above === 'tool' && below === 'tool') return 0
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

/** Text of the user, with the names of the skills it runs in color. */
export function SkillText({
  text,
  skills = [],
  dimColor = false,
}: {
  text: string
  skills?: readonly string[] | undefined
  dimColor?: boolean
}): ReactElement {
  const { accent } = useTheme()
  const names = new Set(skills.map((name) => name.toLowerCase()))
  const tokens = names.size > 0 ? skillTokens(text, (token) => names.has(token.slice(1).toLowerCase())) : []
  const cuts = [0, ...tokens.flatMap(({ start, end }) => [start, end]), text.length]
  return (
    <>
      {cuts.slice(1).map((end, index) => (
        <Text key={index} {...(index % 2 === 1 ? { color: accent } : { dimColor })}>
          {text.slice(cuts[index], end)}
        </Text>
      ))}
    </>
  )
}

/**
 * A message to the agent. What the user wrote gets a lighter band with a row of its color above and below the text, so
 * that it stands out from everything else in the conversation.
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
  const { accent, band } = useTheme()
  if (from !== undefined) {
    return (
      <AgentMessage title={`Message from ${from}`} color={accent}>
        {children}
      </AgentMessage>
    )
  }
  return (
    <Box
      width="100%"
      flexDirection="column"
      paddingX={1}
      paddingY={settings.transcriptSpacing === 'comfortable' ? 1 : 0}
      backgroundColor={band}
    >
      {children}
    </Box>
  )
}

function AgentMessage({ title, color, children }: { title: string; color: string; children: ReactNode }): ReactElement {
  return (
    <Box flexDirection="column">
      <RowTitle mark="◆" color={color} name={title} />
      <Box paddingLeft={3} paddingRight={1} flexDirection="column">
        {children}
      </Box>
    </Box>
  )
}

/** Only the mark has a color. Text that wraps stays to the right of it. */
function RowTitle({
  mark,
  color,
  pulse = false,
  name,
  disclosure,
  onElement,
  children,
}: {
  mark: string
  color: string
  /** Whether the mark gets brighter and darker, for what runs. */
  pulse?: boolean
  name: string
  /** The arrow of a row that a click opens or closes, or its empty place in the row of another tool. */
  disclosure?: '▾' | '▸' | ' '
  onElement?: (element: DOMElement | null) => void
  children?: ReactNode
}): ReactElement {
  return (
    <Box {...(onElement ? { ref: onElement } : {})} width="100%" paddingLeft={1}>
      <Box flexShrink={0}>
        <Text bold>
          {disclosure ? `${disclosure} ` : ''}
          {pulse ? <PulsingMark>{mark}</PulsingMark> : <Text color={color}>{mark}</Text>}{' '}
        </Text>
      </Box>
      <Text wrap="wrap">
        <Text bold>{name}</Text>
        {children}
      </Text>
    </Box>
  )
}

/** Draws itself, so that a tick leaves the conversation alone. */
function PulsingMark({ children }: { children: string }): ReactElement {
  const { border, foreground } = useTheme()
  return <Text color={mixHexColors(border, foreground, usePulse())}>{children}</Text>
}

/** What belongs to the tool above it, beside a line that ends at the last item. */
function Rail({ items }: { items: readonly ReactElement[] }): ReactElement | null {
  const { border } = useTheme()
  if (items.length === 0) return null
  return (
    <Box paddingLeft={TOOL_NAME_COLUMN} flexDirection="column">
      {items.length > 1 ? (
        <Box
          flexDirection="column"
          paddingLeft={1}
          borderStyle="single"
          borderColor={border}
          borderTop={false}
          borderRight={false}
          borderBottom={false}
        >
          {items.slice(0, -1)}
        </Box>
      ) : null}
      <Box>
        <Box flexShrink={0}>
          <Text color={border}>└ </Text>
        </Box>
        {items.at(-1)}
      </Box>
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
  /** The tool whose call is paused on an open approval prompt, during which nothing pulses. */
  approvalToolName?: string
  expandedToolGroups: ReadonlySet<string>
  onToolGroupElement?: (id: string, element: DOMElement | null) => void
}): ReactElement {
  const silentOpening = isSilentOpening(turn)
  const awaitingApproval = active && approvalToolName !== undefined
  // The question on screen says everything; a tool row next to it is noise.
  const asking = active && askingOnScreen(turn)
  const directShell = turn.prompt.trimStart().startsWith('!')
  // All of this comes before grouping, so that what is not shown neither splits a group nor hides in one.
  const visibleEntries = turn.entries.filter(
    (entry) =>
      !isBlankText(entry) &&
      (settings.showReasoning || entry.type !== 'reasoning') &&
      (!silentOpening || entry.type === 'assistant' || entry.type === 'media') &&
      !(asking && isPendingQuestion(entry))
  )
  const entries = settings.toolOutput === 'hidden' ? visibleEntries : groupToolEntries(visibleEntries, active)
  const blocks: TurnBlock[] = []
  if ((turn.prompt || turn.attachments?.length) && turn.source !== 'background') {
    blocks.push({
      kind: 'message',
      key: 'prompt',
      content: (
        <IncomingMessage settings={settings} {...(turn.source === 'peer' ? { from: turn.peer?.name ?? 'agent' } : {})}>
          {turn.attachments?.length ? <AttachmentPreview attachments={turn.attachments} /> : null}
          {turn.prompt ? (
            <Text>
              <SkillText text={trimBlankLines(expandTabs(turn.prompt))} skills={turn.skills} />
            </Text>
          ) : null}
        </IncomingMessage>
      ),
    })
  }
  for (const entry of entries) {
    const shared = {
      ...(awaitingApproval ? { approvalToolName } : {}),
      pulse: active && !awaitingApproval && settings.animations,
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
          <ToolActivityGroup entries={entry.entries} expanded={expandedToolGroups.has(entry.id)} {...shared} />
        ) : (
          <EntryView
            entry={entry}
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

/** Several tool calls in a row close into one line, in an active turn only once something follows them. */
function groupToolEntries(entries: readonly ChatEntry[], active: boolean): TranscriptEntry[] {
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
  if (active) return [...grouped, ...tools]
  flushTools()
  return grouped
}

type ToolGroupProps = Omit<EntryProps, 'entry'> & {
  entries: readonly ToolEntry[]
  expanded: boolean
}

const ToolActivityGroup = memo(function ToolActivityGroup({
  entries,
  pulse,
  settings,
  agentName,
  forceFullResult,
  approvalToolName,
  expanded,
  onElement,
}: ToolGroupProps): ReactElement {
  const id = entries[0]!.id
  const outcomes = entries.map(toolOutcome)
  const running = entries.filter((entry) => entry.status === 'running')
  const previewed = running.filter((entry) => !isOnScreenQuestionTool(entry.name))
  const paused = approvalToolName !== undefined && running.some((entry) => entry.name === approvalToolName)
  const denied = outcomes.filter((outcome) => outcome.denied !== undefined).length
  const failed = entries.filter((entry) => entry.status === 'error').length - denied
  const cancelled = entries.filter((entry) => entry.status === 'cancelled').length
  const activity = toolGroupActivity(
    // A call that was not allowed to run did not fail.
    entries.map((entry, index) => (outcomes[index]!.denied === undefined ? entry.status : 'cancelled')),
    paused
  )
  const { marker, color } = TOOL_ACTIVITY[activity]
  const counts = new Map<string, number>()
  for (const entry of entries) {
    const action = toolAction(entry.name, entry.input)
    counts.set(action, (counts.get(action) ?? 0) + 1)
  }
  const details = [
    `${entries.length} calls`,
    ...Array.from(counts, ([action, count]) => `${action} ×${count}`),
    ...(failed > 0 ? [`${failed} failed`] : []),
    ...(denied > 0 ? [`${denied} denied`] : []),
    ...(cancelled > 0 ? [`${cancelled} cancelled`] : []),
  ]
  const exitCodes = outcomes.flatMap(({ exitCode }) => (exitCode === undefined ? [] : [exitCode]))
  return (
    <Box flexDirection="column">
      <RowTitle
        mark={marker}
        color={color}
        pulse={pulse && activity === 'running'}
        name="Tools"
        disclosure={expanded ? '▾' : '▸'}
        onElement={(element) => onElement?.(id, element)}
      >
        <Text dimColor> · {details.join(' · ')}</Text>
        {exitCodes.length > 0 ? (
          <Text> · {exitCodes.length === 1 ? `exit ${exitCodes[0]}` : `${exitCodes.length} non-zero exits`}</Text>
        ) : null}
      </RowTitle>
      {(expanded ? entries : previewed.slice(-1)).map((entry) => (
        <EntryView
          key={entry.id}
          entry={entry}
          pulse={pulse}
          {...(approvalToolName !== undefined ? { approvalToolName } : {})}
          settings={settings}
          agentName={agentName}
          forceFullResult={forceFullResult}
        />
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

interface EntryProps {
  entry: ChatEntry
  /** Whether the marks of running calls pulse. */
  pulse: boolean
  settings: ChatSnapshot['settings']
  agentName: string
  forceFullResult: boolean
  approvalToolName?: string
  expanded?: boolean
  streaming?: boolean
  onElement?: (id: string, element: DOMElement | null) => void
}

const EntryView = memo(function EntryView(props: EntryProps): ReactElement {
  const { entry, settings, agentName, streaming = false } = props
  const { accent } = useTheme()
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
        <Text color={accent} bold>
          {agentName}
        </Text>
        <Markdown streaming={streaming}>{entry.text}</Markdown>
      </Box>
    )
  }
  if (entry.type === 'media') {
    return <MediaView content={entry.content} />
  }
  return <ToolView {...props} entry={entry} />
})

function ToolView({
  entry,
  pulse,
  settings,
  forceFullResult,
  approvalToolName,
  expanded = false,
  onElement,
}: EntryProps & { entry: ToolEntry }): ReactElement {
  const { accent } = useTheme()
  // What a command of the user printed is shown as it is.
  const outcome: ToolOutcome = forceFullResult
    ? { content: entry.result ?? [], ...(entry.error ? { error: entry.error } : {}) }
    : toolOutcome(entry)
  const peerMessage = sentPeerMessage(entry)
  if (peerMessage) {
    const { error, denied } = outcome
    const color = entry.status === 'success' ? accent : TOOL_ACTIVITY[toolActivity(entry.status, false)].color
    return (
      <AgentMessage title={`Message to ${peerMessage.recipient}`} color={color}>
        <Text>{trimBlankLines(expandTabs(peerMessage.body))}</Text>
        {error ? <Text color="red">Failed: {trimBlankLines(error)}</Text> : null}
        {denied ? <Text dimColor>Denied: {trimBlankLines(denied)}</Text> : null}
      </AgentMessage>
    )
  }

  const backgroundAgent = isBackgroundAgent(entry)
  const activity = outcome.denied === undefined ? toolActivity(entry.status, entry.name === approvalToolName) : 'denied'
  const dispatched = backgroundAgent && activity === 'succeeded'
  const { marker, color } = dispatched ? { marker: '↗', color: accent } : TOOL_ACTIVITY[activity]
  const mark = { mark: marker, color, pulse: pulse && activity === 'running' }
  if (backgroundAgent) {
    const dispatch = backgroundTaskDispatch(entry)
    const ended = activity === 'failed' || activity === 'denied' || activity === 'cancelled'
    const state = ended ? activity : dispatch ? 'started' : 'starting'
    return (
      <Box flexDirection="column">
        <RowTitle {...mark} disclosure=" " name={`Background task ${state}`}>
          <Text> {dispatch ? `(${dispatch.toolName}) - ${dispatch.taskId}` : `(${entry.name})`}</Text>
        </RowTitle>
        <Rail items={reasonRows(outcome)} />
      </Box>
    )
  }

  const statusLabel = TOOL_ACTIVITY[activity].label
  const hiddenOutput = settings.toolOutput === 'hidden'
  // Direct shell output starts open even when tool output is hidden; clicking its row still collapses it.
  const open = forceFullResult ? !expanded : expanded
  const showDetails = !hiddenOutput || open
  const hasResult = outcome.content.some((item) => item.type !== 'text' || /\S/u.test(item.text))
  const showResult = showDetails && hasResult ? outcome.content : undefined
  const fullResult = forceFullResult || settings.toolOutput === 'full'
  const endRows = [
    ...(outcome.exitCode === undefined ? [] : [<Text key="exit">exit {outcome.exitCode}</Text>]),
    ...reasonRows(outcome),
  ]
  const mediaResults = fullResult ? [] : (showResult ?? []).filter((item) => !isTextResult(item))
  return (
    <Box flexDirection="column">
      <RowTitle
        {...mark}
        name={toolAction(entry.name, entry.input)}
        {...(hiddenOutput
          ? {
              disclosure: open ? '▾' : '▸',
              onElement: (element: DOMElement | null): void => onElement?.(`${entry.id}:output`, element),
            }
          : { disclosure: ' ' })}
      >
        <Text> {summarizeToolInput(entry.name, entry.input)}</Text>
        {statusLabel ? <Text dimColor> · {statusLabel}</Text> : null}
        {!showDetails && outcome.exitCode !== undefined ? <Text> · exit {outcome.exitCode}</Text> : null}
      </RowTitle>
      {settings.toolOutput === 'full' ? (
        <Box paddingLeft={TOOL_NAME_COLUMN} flexDirection="column">
          <Text dimColor>input</Text>
          <Text dimColor>{formatValue(entry.input)}</Text>
        </Box>
      ) : null}
      {showDetails && fullResult ? (
        <Box paddingLeft={TOOL_NAME_COLUMN} flexDirection="column">
          {showResult && settings.toolOutput === 'full' ? <Text dimColor>result</Text> : null}
          {showResult ? <ToolResultContentView content={showResult} /> : null}
          {endRows}
        </Box>
      ) : null}
      {showDetails && !fullResult ? (
        <Rail items={[...(showResult ? previewRows(showResult, endRows.length > 0) : []), ...endRows]} />
      ) : null}
      {mediaResults.length > 0 ? (
        <Box paddingLeft={TOOL_NAME_COLUMN}>
          <ToolResultContentView content={mediaResults} />
        </Box>
      ) : null}
    </Box>
  )
}

const isTextResult = ({ type }: ChatToolResultContent): boolean => type === 'text' || type === 'json'

function previewRows(result: readonly ChatToolResultContent[], fromEnd: boolean): ReactElement[] {
  const { lines, hiddenLines } = summarizeToolResult(result.filter(isTextResult), fromEnd)
  const hidden = hiddenLines > 0 ? [`… ${hiddenLines} ${fromEnd ? 'earlier' : 'more'} lines`] : []
  const rows = fromEnd ? [...hidden, ...lines] : [...lines, ...hidden]
  return rows.map((row, index) => (
    <Text key={index} dimColor>
      {row || ' '}
    </Text>
  ))
}

/** Why a call has no result. */
function reasonRows({ error, denied }: ToolOutcome): ReactElement[] {
  if (denied) {
    return [
      <Text key="denied" dimColor>
        {trimBlankLines(denied)}
      </Text>,
    ]
  }
  return error
    ? [
        <Text key="error" color="red">
          {trimBlankLines(error)}
        </Text>,
      ]
    : []
}
