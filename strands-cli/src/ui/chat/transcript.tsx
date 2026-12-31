import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { Box, measureElement, type DOMElement } from '#ink'
import { type ChatNotice, type ChatSnapshot } from './controller.js'
import { type ChatTurn } from '../../agent/types.js'
import { CompletedTurnView, TurnView } from './transcript-turn.js'
import { registerElement } from '../interaction.js'
import { Text, useTheme } from '../theme.js'
import { hyperlinkEscapes } from '../../terminal/terminal.js'
import type { ScreenSelectionSegment } from '../../terminal/mouse-input.js'
import { anchorsAtRow, rowWithin, type RowAnchor } from './transcript-scroll.js'

export interface TranscriptWindow {
  start: number
  end: number
  before: number
  after: number
}

export interface TranscriptLayoutPlan {
  window: TranscriptWindow
  /** The first content row to show, or `undefined` to follow the end. */
  top: number | undefined
}

/**
 * Decide which completed turns to mount and how far to scroll the transcript from the heights
 * measured so far. An `undefined` height marks a turn that has not been measured yet; such turns are
 * always mounted so the next measurement can fill them in. A zero viewport height means nothing has
 * been measured at all, so every turn mounts. `top` is clamped only once every height is known: an unmeasured turn
 * counts as empty, and clamping to that would move the view. `margin` rows mount beyond both ends of the viewport, for
 * a render whose heights are about to change.
 */
export function planTranscriptLayout(
  heights: readonly (number | undefined)[],
  rootHeight: number,
  activeHeight: number,
  viewportHeight: number,
  top: number | undefined,
  margin = 0
): TranscriptLayoutPlan {
  const known = heights.map((height) => Math.max(0, height ?? 0))
  const contentHeight = rootHeight + known.reduce((sum, height) => sum + height, 0) + activeHeight
  if (viewportHeight <= 0) {
    return {
      window: { start: 0, end: heights.length, before: 0, after: 0 },
      top,
    }
  }
  const maximum = Math.max(0, contentHeight - viewportHeight)
  const firstUnmeasured = heights.findIndex((height) => height === undefined)
  const bounded = top === undefined || firstUnmeasured !== -1 ? top : Math.min(top, maximum)
  const visibleStart = bounded ?? maximum
  const contentStart = visibleStart - rootHeight
  const window = transcriptWindow(known, contentStart - margin, contentStart + viewportHeight + margin)
  if (firstUnmeasured !== -1) {
    const lastUnmeasured = [...heights].lastIndexOf(undefined)
    window.start = Math.min(window.start, firstUnmeasured)
    window.end = Math.max(window.end, lastUnmeasured + 1)
    window.before = known.slice(0, window.start).reduce((sum, height) => sum + height, 0)
    window.after = known.slice(window.end).reduce((sum, height) => sum + height, 0)
  }
  return { window, top: bounded }
}

export function sameTranscriptLayoutPlan(previous: TranscriptLayoutPlan, next: TranscriptLayoutPlan): boolean {
  return (
    previous.top === next.top &&
    previous.window.start === next.window.start &&
    previous.window.end === next.window.end &&
    previous.window.before === next.window.before &&
    previous.window.after === next.window.after
  )
}

export function transcriptWindow(
  heights: readonly number[],
  visibleStart: number,
  visibleEnd: number
): TranscriptWindow {
  const normalized = heights.map((height) => Math.max(0, height))
  const total = normalized.reduce((sum, height) => sum + height, 0)
  let before = 0
  let start = 0
  while (start < normalized.length && before + normalized[start]! <= visibleStart) {
    before += normalized[start]!
    start++
  }

  let end = start
  let rendered = 0
  while (end < normalized.length && before + rendered < visibleEnd) {
    rendered += normalized[end]!
    end++
  }
  return {
    start,
    end,
    before,
    after: Math.max(0, total - before - rendered),
  }
}

const EMPTY_TOOL_GROUPS: ReadonlySet<string> = new Set()

interface TurnUnit {
  turn: ChatTurn
  notices: readonly ChatNotice[]
  heightKey: string
}

interface TranscriptMeasurementCache {
  /** A height from another layout, such as another width, is an estimate until the turn is measured again. */
  completed: Map<string, { turn: ChatTurn; heightKey: string; layout: string; height: number }>
  /** The layout of the measured render. */
  layout: string | undefined
  rootHeight: number
  activeTurnId: string | undefined
  activeHeight: number
  /** The tool output that was open in the active turn when it was measured. */
  activeExpandedKey: string
  viewportHeight: number
  /** The `rows` of the measured render. */
  rows: number | undefined
}

/**
 * Upper bound on measurement-driven re-renders between two prop changes. Measuring converges in a
 * pass or two; anything beyond this means heights depend on the layout they produce, and a stale
 * window is preferable to an unbounded render loop.
 */
const MAX_MEASUREMENT_RENDERS = 4

const COVERED_ROWS_GROW = 1000

/** About the rows of turns that are measured out of sight at a time, so that keys do not wait for all of them. */
const OUT_OF_SIGHT_ROWS = 250
const OUT_OF_SIGHT_PAUSE_MS = 5
/** While the edge of the window is dragged, only what is visible is laid out. */
const RESIZE_SETTLE_MS = 80

function noticesKey(notices: readonly ChatNotice[]): string {
  return notices
    .map((notice) => [notice.id, notice.status, notice.text, notice.taskId ?? ''].join('\u001f'))
    .join('\u001e')
}

/** The tool output opened in one turn, so opening some leaves the measured heights of the other turns in place. */
function expandedKey({ entries }: ChatTurn, expanded: ReadonlySet<string>): string {
  if (expanded.size === 0) return ''
  return entries
    .flatMap(({ id }) => [id, `${id}:output`])
    .filter((id) => expanded.has(id))
    .join('\u001f')
}

function measuredHeight(cache: TranscriptMeasurementCache, { turn, heightKey }: TurnUnit): number | undefined {
  const measurement = cache.completed.get(turn.id)
  return measurement?.turn === turn && measurement.heightKey === heightKey ? measurement.height : undefined
}

function isEstimated(cache: TranscriptMeasurementCache, { turn }: TurnUnit, layout: string): boolean {
  const measurement = cache.completed.get(turn.id)
  return measurement !== undefined && measurement.layout !== layout
}

/** The ids of the next turns to measure out of sight: the ones closest to the window. */
function nearestEstimated(
  units: readonly TurnUnit[],
  { start, end }: TranscriptWindow,
  cache: TranscriptMeasurementCache,
  layout: string
): ReadonlySet<string> {
  const ids = new Set<string>()
  let rows = 0
  for (let distance = 0; rows < OUT_OF_SIGHT_ROWS && distance < units.length; distance++) {
    for (const unit of [units[start - 1 - distance], units[end + distance]]) {
      if (!unit || !isEstimated(cache, unit, layout)) continue
      ids.add(unit.turn.id)
      rows += measuredHeight(cache, unit) ?? 0
    }
  }
  return ids
}

const sumRows = (heights: readonly (number | undefined)[]): number =>
  heights.reduce<number>((sum, height) => sum + (height ?? 0), 0)

export const TranscriptViewport = memo(function TranscriptViewport({
  header,
  approvalToolName,
  settings,
  top,
  held = false,
  selection,
  layoutKey,
  rows,
  coveredBottomRows = 0,
  noticesAboveTurns = false,
  onElement,
  onMeasure,
  expandedToolGroups = EMPTY_TOOL_GROUPS,
  onToolGroupElement,
  ...content
}: {
  header?: ReactElement
  turns: readonly ChatTurn[]
  activeTurn?: ChatTurn
  /** The tool whose call is paused on an open approval prompt. */
  approvalToolName?: string
  notices: readonly ChatNotice[]
  settings: ChatSnapshot['settings']
  /** The first content row to show; without it the view follows the end. */
  top?: number
  /** Keeps showing the turns of the last render, so output that arrives does not move text being selected. */
  held?: boolean
  /** Selected text, in content rows. */
  selection?: readonly ScreenSelectionSegment[]
  /** Names what the height of every turn depends on, such as the width. */
  layoutKey: string
  /** The rows the viewport gets in this render. */
  rows?: number
  coveredBottomRows?: number
  noticesAboveTurns?: boolean
  onElement?: (element: DOMElement | null) => void
  /** The furthest `top`, and the rows by which the text at `top` moved because something above it changed height. */
  onMeasure?: (maximum: number, shift: number) => void
  expandedToolGroups?: ReadonlySet<string>
  onToolGroupElement?: (id: string, element: DOMElement | null) => void
}): ReactElement {
  const shownContent = useRef(content)
  if (!held) shownContent.current = content
  const { turns, activeTurn, notices } = shownContent.current
  const viewportRef = useRef<DOMElement>(null)
  const anchorRef = useRef<{ top: number; anchors: readonly RowAnchor[] } | undefined>(undefined)
  const contentRef = useRef<DOMElement>(null)
  const headerRef = useRef<DOMElement>(null)
  const rootNoticesRef = useRef<DOMElement>(null)
  const activeTurnRef = useRef<DOMElement>(null)
  const completedTurnRefs = useRef(new Map<string, DOMElement>())
  const maximumRef = useRef<number | undefined>(undefined)
  const renderedPlanRef = useRef<TranscriptLayoutPlan | undefined>(undefined)
  const measurementRenders = useRef({ inputs: [] as unknown[], count: 0, margin: 0 })
  const [, setMeasurementVersion] = useState(0)
  const measurementKey = `${layoutKey}:${settings.transcriptSpacing}:${settings.showReasoning}:${settings.toolOutput}`
  const [cache] = useState<TranscriptMeasurementCache>(() => ({
    completed: new Map(),
    layout: undefined,
    rootHeight: 0,
    activeTurnId: undefined,
    activeHeight: 0,
    activeExpandedKey: '',
    viewportHeight: 0,
    rows: undefined,
  }))
  const [outOfSight, setOutOfSight] = useState<{ layout: string; ids: ReadonlySet<string> }>()
  const { noticesByTurn, rootNotices } = useMemo(() => {
    const grouped = new Map<string, ChatNotice[]>()
    const roots: ChatNotice[] = []
    for (const notice of notices) {
      if (!notice.afterTurnId) {
        roots.push(notice)
        continue
      }
      const values = grouped.get(notice.afterTurnId) ?? []
      values.push(notice)
      grouped.set(notice.afterTurnId, values)
    }
    const byTurn = new Map<string, { notices: readonly ChatNotice[]; key: string }>()
    for (const [turnId, turnNotices] of grouped) {
      byTurn.set(turnId, { notices: turnNotices, key: noticesKey(turnNotices) })
    }
    return { noticesByTurn: byTurn, rootNotices: roots }
  }, [notices])
  const completedUnits = useMemo<readonly TurnUnit[]>(
    () =>
      turns.map((turn) => {
        const grouped = noticesByTurn.get(turn.id)
        const heightKey = `${grouped?.key ?? ''}\u001d${expandedKey(turn, expandedToolGroups)}`
        return { turn, notices: grouped?.notices ?? [], heightKey }
      }),
    [expandedToolGroups, noticesByTurn, turns]
  )
  const activeExpandedKey = activeTurn
    ? `${expandedKey(activeTurn, expandedToolGroups)}\u001d${activeTurn.entries.at(-1)?.type === 'tool'}`
    : ''
  const inputs = [measurementKey, completedUnits, activeTurn, activeExpandedKey, top, rows, header, settings]
  if (inputs.some((input, index) => input !== measurementRenders.current.inputs[index])) {
    measurementRenders.current = { inputs, count: 0, margin: 0 }
  }
  // Other rows can change the height of the header too, by less than a screen. Tool calls that close can shrink the
  // active turn by all it has.
  const margin =
    (cache.rows === rows && cache.layout === measurementKey ? 0 : (rows ?? 0)) +
    (cache.activeExpandedKey === activeExpandedKey ? 0 : cache.activeHeight) +
    measurementRenders.current.margin
  const plan = planTranscriptLayout(
    completedUnits.map((unit) => measuredHeight(cache, unit)),
    cache.rootHeight,
    cache.activeTurnId === activeTurn?.id ? cache.activeHeight : 0,
    cache.viewportHeight,
    top,
    margin
  )
  renderedPlanRef.current = plan
  const hasTurns = turns.length > 0 || activeTurn !== undefined
  const visibleUnits = completedUnits.slice(plan.window.start, plan.window.end)
  const hiddenUnits =
    outOfSight?.layout === measurementKey
      ? completedUnits.filter(
          (unit) =>
            outOfSight.ids.has(unit.turn.id) && isEstimated(cache, unit, measurementKey) && !visibleUnits.includes(unit)
        )
      : []

  const anchorShift = (contentElement: DOMElement): number => {
    if (top === undefined) {
      anchorRef.current = undefined
      return 0
    }
    const { anchors, top: anchoredTop } = anchorRef.current ?? {}
    // An element that is gone, such as hidden reasoning, leaves its place to the one around it.
    const mounted =
      anchoredTop === top ? anchors?.find(({ element }) => rowWithin(element, contentElement) !== undefined) : undefined
    if (mounted) {
      const { element, row } = mounted
      const shift = rowWithin(element, contentElement)! + Math.min(row, measureElement(element).height - 1) - top
      if (shift !== 0 || mounted === anchors![0]) return shift
    }
    anchorRef.current = { top, anchors: anchorsAtRow(contentElement, top) }
    return 0
  }

  // Yoga computes layout before effects run, so measuring here reads the committed frame. Nothing
  // below sets state unless the layout plan derived from the fresh heights differs from the one that
  // was just rendered, which is what keeps measurement from feeding back into itself.
  const measureLayout = (): void => {
    if (!viewportRef.current || !contentRef.current) {
      return
    }
    const currentIds = new Set(completedUnits.map((unit) => unit.turn.id))
    for (const id of cache.completed.keys()) {
      if (!currentIds.has(id)) {
        cache.completed.delete(id)
      }
    }
    // A turn that scrolls into view from above must not push down what is below it.
    const scrolledTo = cache.layout === measurementKey && anchorRef.current?.top !== top ? top : undefined
    let entered = 0
    for (const unit of [...visibleUnits, ...hiddenUnits]) {
      const element = completedTurnRefs.current.get(unit.turn.id)
      if (!element) continue
      const { height } = measureElement(element)
      const above = scrolledTo !== undefined && (rowWithin(element, contentRef.current) ?? 0) <= scrolledTo
      if (above && visibleUnits.includes(unit)) entered += height - (measuredHeight(cache, unit) ?? height)
      cache.completed.set(unit.turn.id, { turn: unit.turn, heightKey: unit.heightKey, layout: measurementKey, height })
    }
    cache.rootHeight = [headerRef.current, rootNoticesRef.current].reduce(
      (height, element) => height + (element ? measureElement(element).height : 0),
      0
    )
    cache.activeTurnId = activeTurn?.id
    cache.activeHeight = activeTurnRef.current ? measureElement(activeTurnRef.current).height : 0
    cache.activeExpandedKey = activeExpandedKey
    cache.viewportHeight = measureElement(viewportRef.current).height
    cache.rows = rows
    cache.layout = measurementKey
    const heights = completedUnits.map((unit) => measuredHeight(cache, unit))
    // What was measured out of sight changes the rows around the window in the next render, together with `top`.
    const { start, end, before, after } = plan.window
    const grownAbove = sumRows(heights.slice(0, start)) - before
    const grownBelow = sumRows(heights.slice(end)) - after
    const contentHeight = measureElement(contentRef.current).height + grownAbove + grownBelow
    const maximum = Math.max(0, contentHeight - cache.viewportHeight)
    const shift = anchorShift(contentRef.current) + (top === undefined ? 0 : grownAbove + entered)
    if (maximum !== maximumRef.current || shift !== 0) {
      maximumRef.current = maximum
      onMeasure?.(maximum, shift)
    }
    const next = planTranscriptLayout(heights, cache.rootHeight, cache.activeHeight, cache.viewportHeight, top)
    const renders = measurementRenders.current
    // Turns that got much shorter leave rows for more of them. Each render measures some, so this ends.
    const incomplete = completedUnits
      .slice(next.window.start, next.window.end)
      .some((unit) => isEstimated(cache, unit, measurementKey))
    renders.margin = incomplete ? Math.max(cache.viewportHeight, renders.margin * 2) : 0
    if (
      !incomplete &&
      (sameTranscriptLayoutPlan(renderedPlanRef.current!, next) || renders.count >= MAX_MEASUREMENT_RENDERS)
    ) {
      return
    }
    renders.count++
    setMeasurementVersion((version) => version + 1)
  }
  useLayoutEffect(measureLayout)

  const started = outOfSight?.layout === measurementKey
  // New heights move the rows of a selection, so they wait for its end.
  const measuresMore =
    !held && !selection?.length && completedUnits.some((unit) => isEstimated(cache, unit, measurementKey))
  useEffect(() => {
    if (!measuresMore) return undefined
    const timer = setTimeout(
      () =>
        setOutOfSight({
          layout: measurementKey,
          ids: nearestEstimated(completedUnits, renderedPlanRef.current!.window, cache, measurementKey),
        }),
      started ? OUT_OF_SIGHT_PAUSE_MS : RESIZE_SETTLE_MS
    )
    return (): void => clearTimeout(timer)
  }, [measuresMore, measurementKey, outOfSight])

  const completedTurn = ({ turn, notices: turnNotices }: TurnUnit, visible: boolean): ReactElement => (
    <Box
      key={turn.id}
      ref={(element) => {
        registerElement(completedTurnRefs.current, turn.id, element)
      }}
      flexDirection="column"
      flexShrink={0}
    >
      <CompletedTurnView
        turn={turn}
        settings={settings}
        expandedToolGroups={expandedToolGroups}
        {...(visible && onToolGroupElement ? { onToolGroupElement } : {})}
      />
      <Notices notices={turnNotices} />
    </Box>
  )

  // Flexbox pins the edge that must not move: the top while scrolled up, the bottom while following. A frame rendered
  // before measurement (a streamed chunk, a just-completed turn, a fresh mount) is then already in place.
  return (
    <Box
      ref={(element) => {
        viewportRef.current = element
        onElement?.(element)
      }}
      flexDirection="column"
      flexGrow={1}
      overflowY="hidden"
      justifyContent={plan.top === undefined ? 'flex-end' : 'flex-start'}
    >
      <Box ref={contentRef} flexDirection="column" flexShrink={0} minHeight="100%" marginTop={-(plan.top ?? 0)}>
        {noticesAboveTurns ? (
          <>
            <Box ref={headerRef} flexDirection="column">
              {header}
            </Box>
            <Box flexGrow={1} />
            <Box ref={rootNoticesRef} flexDirection="column">
              <Notices notices={rootNotices} last={!hasTurns} />
            </Box>
          </>
        ) : (
          <Box ref={rootNoticesRef} flexDirection="column">
            {header}
            <Notices notices={rootNotices} last={!hasTurns} />
          </Box>
        )}
        {plan.window.before > 0 ? <Box height={plan.window.before} flexShrink={0} /> : null}
        {visibleUnits.map((unit) => completedTurn(unit, true))}
        {plan.window.after > 0 ? <Box height={plan.window.after} flexShrink={0} /> : null}
        {activeTurn ? (
          <Box ref={activeTurnRef} flexDirection="column" flexShrink={0}>
            <TurnView
              turn={activeTurn}
              settings={settings}
              {...(approvalToolName !== undefined ? { approvalToolName } : {})}
              active
              expandedToolGroups={expandedToolGroups}
              {...(onToolGroupElement ? { onToolGroupElement } : {})}
            />
            <Notices notices={noticesByTurn.get(activeTurn.id)?.notices ?? []} />
          </Box>
        ) : null}
        {coveredBottomRows > 0 ? (
          <Box flexGrow={COVERED_ROWS_GROW} flexBasis={0} maxHeight={coveredBottomRows} />
        ) : null}
        <SelectionOverlay segments={selection} />
        {hiddenUnits.length > 0 ? (
          <Box position="absolute" width="100%" height={0} overflowY="hidden">
            {/* Without a second box, the turns would be measured as if they had no rows. */}
            <Box position="absolute" width="100%" flexDirection="column">
              {hiddenUnits.map((unit) => completedTurn(unit, false))}
            </Box>
          </Box>
        ) : null}
      </Box>
    </Box>
  )
})

/** Selected text in reverse video, over the text it covers. `offset` is where column 0 of the segments is drawn. */
export function SelectionOverlay({
  segments,
  offset = 0,
}: {
  segments: readonly ScreenSelectionSegment[] | undefined
  offset?: number
}): ReactElement | undefined {
  if (!segments) return undefined
  return (
    <>
      {segments.map((segment) => (
        <Box
          key={`${segment.row}:${segment.column}`}
          position="absolute"
          marginLeft={segment.column + offset}
          marginTop={segment.row}
          aria-hidden
        >
          <Text>{`\u001b[7m${segment.text}\u001b[27m`}</Text>
        </Box>
      ))}
    </>
  )
}

/** Like a turn, notices leave a blank row below them. */
function Notices({ notices, last = false }: { notices: readonly ChatNotice[]; last?: boolean }): ReactElement | null {
  if (notices.length === 0) return null
  return (
    <Box flexDirection="column" marginBottom={last ? 0 : 1}>
      {notices.map((notice) => (
        <NoticeView key={notice.id} notice={notice} />
      ))}
    </Box>
  )
}

function NoticeView({ notice }: { notice: ChatNotice }): ReactElement {
  const theme = useTheme()
  const marker =
    notice.status === 'running' ? '◐' : notice.status === 'error' ? '×' : notice.status === 'delivered' ? '↳' : '✓'
  const color =
    notice.status === 'running'
      ? theme.warning
      : notice.status === 'error'
        ? 'red'
        : notice.status === 'delivered'
          ? theme.accent
          : 'green'
  const link = notice.url ? hyperlinkEscapes(notice.url) : undefined
  return (
    <Box paddingLeft={1}>
      <Text>
        <Text color={color}>{marker}</Text> {notice.text}
        {notice.url ? (
          <>
            {' '}
            <Text color={theme.accent} underline>
              {link?.open}
              {notice.url}
              {link?.close}
            </Text>
          </>
        ) : null}
        {notice.taskId ? <Text dimColor> - {notice.taskId}</Text> : null}
      </Text>
    </Box>
  )
}
