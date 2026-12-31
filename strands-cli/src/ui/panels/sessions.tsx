import type { ReactElement } from 'react'
import type { DOMElement } from '#ink'
import stringWidth from 'string-width'

import type { ChatSessionsPanel } from '../chat/controller.js'
import { sectionedPanelSidebarWidth, type ModelPanelFocus } from '../interaction.js'
import { PanelItemHeader, PanelSearchHeader, type PanelRowsProps, PanelSection, PanelSectionList } from './shared.js'
import { Box, Text, useTheme } from '../theme.js'

interface SessionWidths {
  sidebar: number
  label: number
  /** The width of a column, or 0 when there is no room for it. */
  directory: number
  messages: number
  time: number
}

const COLUMN_GAP = 2
/** The marker of the highlighted row. */
const MARKER_WIDTH = 2
const ID_WIDTH = 25 + MARKER_WIDTH
const LABEL_MAX_WIDTH = 40
const DIRECTORY_MIN_WIDTH = 4
const DIRECTORY_MAX_WIDTH = 20
const MESSAGES_WIDTH = 4
const MESSAGES_HEADER = '# messages'
const SIDEBAR_MIN_WIDTH = 18
/** The borders and the padding of the table. */
const TABLE_CHROME = 4

/**
 * An id is never cut, because its end tells the sessions of a minute apart. The sidebar gets narrower for it, and then
 * columns are left out, the directory first: the sidebar lists the directories too.
 */
function sessionWidths(width: number, rows: PanelRowsProps['rows']): SessionWidths {
  const widest = (texts: readonly string[]): number => Math.max(4, ...texts.map((text) => stringWidth(text)))
  const column = (index: number): number => widest(rows.map((row) => row.columns?.[index] ?? ''))
  const wanted = Math.min(LABEL_MAX_WIDTH, widest(rows.map((row) => row.label)) + MARKER_WIDTH)
  const label = Math.min(wanted, ID_WIDTH)
  const needed = label + column(2) + MESSAGES_WIDTH + 2 * COLUMN_GAP + TABLE_CHROME
  const sidebar = Math.min(sectionedPanelSidebarWidth(width), Math.max(SIDEBAR_MIN_WIDTH, width - needed))

  let room = Math.max(0, width - sidebar - TABLE_CHROME - label)
  const take = (size: number): number => {
    if (room < COLUMN_GAP + size) return 0
    room -= COLUMN_GAP + size
    return size
  }
  const time = take(column(2))
  const messages = take(MESSAGES_WIDTH)
  const directory = take(Math.max(DIRECTORY_MIN_WIDTH, Math.min(DIRECTORY_MAX_WIDTH, column(0), room - COLUMN_GAP)))
  const longLabel = Math.min(wanted, label + room)
  const fullHeader = messages > 0 && room - (longLabel - label) >= MESSAGES_HEADER.length - messages
  return {
    sidebar,
    label: longLabel,
    directory,
    messages: fullHeader ? MESSAGES_HEADER.length : messages,
    time,
  }
}

export function SessionsPanel({
  panel,
  rows,
  allRows,
  selected,
  start,
  width,
  height,
  query,
  filter,
  focus,
  pressedFilter,
  hoveredFilter,
  pressedRow,
  hoveredRow,
  onRowElement,
  onFilterElement,
  onSearchElement,
}: Omit<PanelRowsProps, 'panel' | 'onPanelElement'> & {
  panel: ChatSessionsPanel
  allRows: PanelRowsProps['rows']
  height: number
  query: string
  filter: string
  focus: ModelPanelFocus
  pressedFilter?: string
  hoveredFilter?: string
  onFilterElement?: (id: string, element: DOMElement | null) => void
  onSearchElement?: (element: DOMElement | null) => void
}): ReactElement {
  const { selection } = useTheme()
  const widths = sessionWidths(width, panel.rows)
  const total = `${panel.rows.length}`
  const meta = query || filter !== 'all' ? `${allRows.length} / ${total}` : total
  return (
    <Box flexGrow={1} height={height} overflow="hidden">
      <PanelSectionList
        title="Directories"
        items={panel.filters ?? []}
        selected={filter}
        focused={focus === 'providers'}
        width={widths.sidebar}
        height={height}
        {...(pressedFilter ? { pressed: pressedFilter } : {})}
        {...(hoveredFilter ? { hovered: hoveredFilter } : {})}
        {...(onFilterElement ? { onElement: onFilterElement } : {})}
      />
      <PanelSection focused={focus !== 'providers'} meta={meta} header={<Text dimColor>Sessions</Text>}>
        <PanelSearchHeader
          query={query}
          placeholder="Search sessions"
          focused={focus === 'search'}
          paddingX={1}
          {...(onSearchElement ? { onElement: onSearchElement } : {})}
        />
        <Box paddingX={1}>
          <Box width={widths.label} flexShrink={0} />
          <SessionColumns
            widths={widths}
            values={['dir', widths.messages >= MESSAGES_HEADER.length ? MESSAGES_HEADER : 'msgs', 'time']}
          />
        </Box>
        {rows.length === 0 ? (
          <Box paddingX={1}>
            <Text dimColor>{panel.rows.length === 0 ? 'No saved sessions' : 'No matching sessions'}</Text>
          </Box>
        ) : (
          rows.map((row, visibleIndex) => {
            const index = start + visibleIndex
            const selectedRow = index === selected
            const rowPressed = index === pressedRow
            return (
              <Box
                key={`${panel.id}-${index}`}
                ref={(element) => onRowElement?.(index, element)}
                paddingX={1}
                height={1}
                backgroundColor={index === hoveredRow || rowPressed ? selection : undefined}
              >
                <Box width={widths.label} flexShrink={0}>
                  <PanelItemHeader
                    label={row.label}
                    active={focus === 'models' && selectedRow}
                    pressed={rowPressed}
                    clickable={row.value !== undefined}
                    bold={row.current === true}
                  />
                </Box>
                <SessionColumns widths={widths} values={row.columns ?? ['', '', '']} />
              </Box>
            )
          })
        )}
      </PanelSection>
    </Box>
  )
}

function SessionColumns({ widths, values }: { widths: SessionWidths; values: readonly string[] }): ReactElement {
  const columns = [
    [widths.directory, values[0] ?? ''],
    [widths.messages, values[1] ?? ''],
    [widths.time, values[2] ?? ''],
  ] as const
  const shown = columns.filter(([width]) => width > 0)
  return (
    <>
      {shown.map(([width, value], index) => (
        <Box key={index} flexShrink={0}>
          <Box width={COLUMN_GAP} flexShrink={0} />
          <Box width={width} flexShrink={0}>
            <Text dimColor wrap="truncate-end">
              {value}
            </Text>
          </Box>
        </Box>
      ))}
    </>
  )
}
