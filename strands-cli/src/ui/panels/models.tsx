import { type ReactElement, type ReactNode } from 'react'
import { type DOMElement } from '#ink'
import {
  type ChatEffortPanel,
  type ChatModelPanel,
  type ChatPanelRow,
  type ChatPanelSlider,
} from '../chat/controller.js'
import {
  awsProfileItems,
  sectionedPanelSidebarWidth,
  trailingWindowStart,
  type ModelPanelFocus,
  sliderStops,
} from '../interaction.js'
import {
  LoadingList,
  PanelSearchHeader,
  badgeColor,
  type PanelRowsProps,
  PanelSection,
  PanelSectionList,
  ProviderList,
} from './shared.js'
import { Box, Text, useTheme } from '../theme.js'
import { mixHexColors } from '../../terminal/colors.js'
import stringWidth from 'string-width'
import { PanelHelpFooter } from '../footer.js'
import { EFFORT_VALUE, SPEED_VALUE, speedSlider } from '../chat/panel-state.js'
import { SPEED_ROW } from './panel-keys.js'
import { hash01 } from '../frog-drawing.js'

export function ModelPicker({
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
  profileSelected = 0,
  animate,
  pressedFilter,
  hoveredFilter,
  pressedRow,
  hoveredRow,
  onRowElement,
  onFilterElement,
  onSearchElement,
}: Omit<PanelRowsProps, 'panel' | 'onPanelElement'> & {
  panel: ChatModelPanel
  allRows: readonly ChatPanelRow[]
  height: number
  query: string
  filter: string
  focus: ModelPanelFocus
  profileSelected?: number
  animate: boolean
  pressedFilter?: string
  hoveredFilter?: string
  onFilterElement?: (id: string, element: DOMElement | null) => void
  onSearchElement?: (element: DOMElement | null) => void
}): ReactElement {
  if (panel.loading) {
    return <LoadingList label="Loading models" query={query} focus={focus} height={height} animate={animate} />
  }
  const filters = panel.filters ?? []
  const profiles = awsProfileItems(panel, filter)
  const sidebarWidth = profiles.length
    ? Math.max(sectionedPanelSidebarWidth(width), Math.min(58, Math.floor(width / 2)))
    : sectionedPanelSidebarWidth(width)
  const contentWidth = Math.max(1, sidebarWidth - 4)
  const providerWidth = Math.max(1, Math.floor(contentWidth / 2))
  const profileWidth = Math.max(1, contentWidth - providerWidth)
  const capacity = Math.max(1, height - 4)
  const providerStart = trailingWindowStart(
    filters.findIndex((item) => item.id === filter),
    capacity,
    filters.length
  )
  const [profileToggle, ...profileOptions] = profiles
  // The heading and the closed box take a row each.
  const profileCapacity = Math.max(1, capacity - 2)
  const profileStart = trailingWindowStart(profileSelected, profileCapacity, profileOptions.length)
  const profilesFocused = focus === 'profiles'
  const emptyMessage = query.trim()
    ? 'No matching models'
    : filter === 'all' || filter === 'current'
      ? 'No models available'
      : 'No models available. Configure this provider with /setup.'
  return (
    <Box flexGrow={1} height={height} overflow="hidden">
      {profiles.length ? (
        <PanelSection
          header={<AreaTitle focused={focus === 'providers'}>Providers</AreaTitle>}
          focused={focus === 'providers' || profilesFocused}
          width={sidebarWidth}
          height={height}
        >
          <Box paddingX={1}>
            <Box width={providerWidth} flexShrink={0} flexDirection="column">
              <ProviderList
                items={filters.slice(providerStart, providerStart + capacity).map((item) => ({
                  ...item,
                  label: providerWidth < 25 && item.id === 'bedrock-mantle' ? 'Mantle' : item.label,
                }))}
                selected={filter}
                focused={focus === 'providers'}
                width={providerWidth}
                {...(pressedFilter ? { pressed: pressedFilter } : {})}
                {...(hoveredFilter ? { hovered: hoveredFilter } : {})}
                {...(onFilterElement ? { onElement: onFilterElement } : {})}
              />
            </Box>
            <Box width={profileWidth} flexShrink={0} flexDirection="column">
              <AreaTitle focused={profilesFocused}>
                AWS profile
                {profileOptions.length > profileCapacity ? ` ${profileSelected + 1}/${profileOptions.length}` : ''}
              </AreaTitle>
              <ProviderList
                items={[
                  ...(profileToggle && (capacity > 2 || !profileOptions.length) ? [profileToggle] : []),
                  ...profileOptions.slice(profileStart, profileStart + profileCapacity),
                ]}
                selected={profilesFocused ? ((profileOptions[profileSelected] ?? profileToggle)?.id ?? '') : ''}
                focused={profilesFocused}
                width={profileWidth}
                {...(pressedFilter ? { pressed: pressedFilter } : {})}
                {...(hoveredFilter ? { hovered: hoveredFilter } : {})}
                {...(onFilterElement ? { onElement: onFilterElement } : {})}
              />
            </Box>
          </Box>
        </PanelSection>
      ) : (
        <PanelSectionList
          title="Providers"
          items={filters}
          selected={filter}
          focused={focus === 'providers'}
          width={sidebarWidth}
          height={height}
          {...(pressedFilter ? { pressed: pressedFilter } : {})}
          {...(hoveredFilter ? { hovered: hoveredFilter } : {})}
          {...(onFilterElement ? { onElement: onFilterElement } : {})}
        />
      )}
      <PanelSection
        focused={focus === 'models' || focus === 'search'}
        meta={
          allRows.length > rows.length
            ? `${start + 1}-${Math.min(start + rows.length, allRows.length)} / ${allRows.length}`
            : `${allRows.length}`
        }
        header={
          <PanelSearchHeader
            query={query}
            placeholder="Search models"
            focused={focus === 'search'}
            {...(onSearchElement ? { onElement: onSearchElement } : {})}
          />
        }
      >
        <ModelRows
          panel={panel}
          rows={rows}
          selected={selected}
          focused={focus === 'models'}
          start={start}
          emptyMessage={emptyMessage}
          {...(pressedRow !== undefined ? { pressed: pressedRow } : {})}
          {...(hoveredRow !== undefined ? { hovered: hoveredRow } : {})}
          {...(onRowElement ? { onRowElement } : {})}
        />
      </PanelSection>
    </Box>
  )
}

function AreaTitle({ focused, children }: { focused: boolean; children: ReactNode }): ReactElement {
  const { accent } = useTheme()
  return (
    <Text {...(focused ? { color: accent } : { dimColor: true })} bold={focused} wrap="truncate-end">
      {children}
    </Text>
  )
}

export function EffortSlider({
  slider,
  width,
  compact,
  focused = false,
  onElement,
}: {
  slider: ChatPanelSlider
  width: number
  compact: boolean
  focused?: boolean
  onElement?: (element: DOMElement | null) => void
}): ReactElement {
  const { accent } = useTheme()
  const activeIndex = Math.max(
    0,
    slider.options.findIndex((option) => option.active)
  )
  const stops = sliderStops(slider.options, width)
  const thumbStart = Math.max(0, Math.min(width - 3, (stops[activeIndex]?.position ?? 0) - 1))
  const [first, last] = [stops[0]?.position ?? 0, stops.at(-1)?.position ?? 0]
  const track = Array.from({ length: width }, (_, column): string => (column >= first && column <= last ? '─' : ' '))
  for (const { position } of stops) track[position] = '┬'
  track.fill('█', thumbStart, thumbStart + 3)
  const labels = slider.options.flatMap((option, index) => {
    const { start, width: columns } = stops[index]!
    return columns > 0 ? [{ ...option, start, end: start + columns, active: index === activeIndex }] : []
  })
  return (
    <Box marginTop={compact ? 0 : 1} flexDirection="column" alignItems="center">
      <Box ref={onElement} width={width} flexDirection="column">
        <Text {...(slider.disabled ? { dimColor: true } : { color: accent })} bold={focused && !slider.disabled}>
          {track.join('')}
        </Text>
        <Box width={width} height={1}>
          {labels.map(({ id, label, start, end, active }, index) => (
            <Box
              key={id}
              marginLeft={start - (labels[index - 1]?.end ?? 0)}
              width={end - start}
              flexShrink={0}
              overflow="hidden"
            >
              <Text
                {...(active && !slider.disabled ? { color: accent } : {})}
                dimColor={!active || slider.disabled === true}
                wrap="truncate-end"
              >
                {label}
              </Text>
            </Box>
          ))}
        </Box>
      </Box>
    </Box>
  )
}

function ModelRows({
  panel,
  rows,
  selected,
  start,
  pressed,
  hovered,
  focused,
  emptyMessage,
  onRowElement,
}: Pick<PanelRowsProps, 'panel' | 'rows' | 'selected' | 'start' | 'onRowElement'> & {
  pressed?: number
  hovered?: number
  focused: boolean
  emptyMessage: string
}): ReactElement {
  const { accent, selection } = useTheme()
  return (
    <Box flexGrow={1} flexDirection="column" overflow="hidden">
      {rows.length === 0 ? (
        <Text dimColor>{emptyMessage}</Text>
      ) : (
        rows.map((row, visibleIndex) => {
          const index = start + visibleIndex
          const active = index === selected
          const pressedRow = index === pressed
          return (
            <Box
              key={`${panel.id}-model-${index}`}
              ref={(element) => onRowElement?.(index, element)}
              width="100%"
              paddingX={1}
              justifyContent="space-between"
              backgroundColor={index === hovered || pressedRow ? selection : undefined}
            >
              <Box flexShrink={1} overflow="hidden">
                <Text
                  wrap="truncate-end"
                  {...(pressedRow && row.value ? { color: accent } : focused && active ? { color: accent } : {})}
                  bold={focused && active}
                >
                  {focused && active ? '› ' : '  '}
                  {row.label}
                </Text>
              </Box>
              {row.badge ? (
                <Box marginLeft={1} flexShrink={0}>
                  <Text color={badgeColor(row.badge.tone)}>{row.badge.text}</Text>
                </Box>
              ) : null}
            </Box>
          )
        })
      )}
    </Box>
  )
}

export function EffortPanel({
  panel,
  row,
  width,
  height,
  energyFrame,
  onElement,
  onSliderElement,
}: {
  panel: ChatEffortPanel
  row: number
  width: number
  height: number
  energyFrame: number
  onElement?: (element: DOMElement | null) => void
  onSliderElement?: (key: string, element: DOMElement | null) => void
}): ReactElement {
  const { slider, ultrafast } = panel
  const [modelName = '', modelId = ''] = panel.body?.split('\n') ?? []
  const contentWidth = Math.max(1, width)
  const model = modelName || modelId
  const showModel = model && stringWidth(`Reasoning effort · ${model}`) <= contentWidth
  const energized = isMaxEffort(slider)
  const hasSpeed = ultrafast !== undefined
  const onSpeed = hasSpeed && row === SPEED_ROW
  const gap = hasSpeed && height < 9 ? 0 : 1
  // Without room for both sliders, the one that the keys change is drawn.
  const single = height < 7
  return (
    <Box
      ref={onElement}
      width={width}
      height={height}
      flexGrow={1}
      flexDirection="column"
      alignItems="center"
      justifyContent="center"
      overflow="hidden"
    >
      {energized ? <EffortEnergyField width={contentWidth} height={height} frame={energyFrame} /> : null}
      {single && onSpeed ? null : (
        <Box flexDirection="column" alignItems="center" flexShrink={0}>
          <SliderTitle focused={!onSpeed} {...(showModel ? { note: model } : {})}>
            Reasoning effort
          </SliderTitle>
          <EffortSlider
            slider={slider}
            width={Math.min(contentWidth, 60)}
            compact={hasSpeed}
            focused={!onSpeed}
            onElement={(element) => onSliderElement?.(EFFORT_VALUE, element)}
          />
        </Box>
      )}
      {!hasSpeed || (single && !onSpeed) ? null : (
        <Box marginTop={single ? 0 : gap} flexDirection="column" alignItems="center" flexShrink={0}>
          <SliderTitle focused={onSpeed} note="Ultrafast costs up to 6x">
            Speed
          </SliderTitle>
          <EffortSlider
            slider={speedSlider(ultrafast)}
            width={Math.min(contentWidth, 26)}
            compact
            focused={onSpeed}
            onElement={(element) => onSliderElement?.(SPEED_VALUE, element)}
          />
        </Box>
      )}
      <Box marginTop={gap} width={contentWidth} flexShrink={0}>
        <PanelHelpFooter width={contentWidth} centered />
      </Box>
    </Box>
  )
}

function SliderTitle({ focused, note, children }: { focused: boolean; note?: string; children: string }): ReactElement {
  const { accent } = useTheme()
  return (
    <Text wrap="truncate-end">
      <Text bold={focused} {...(focused ? { color: accent } : {})}>
        {children}
      </Text>
      {note ? <Text dimColor> · {note}</Text> : null}
    </Text>
  )
}

export function isMaxEffort(slider: ChatPanelSlider | undefined): boolean {
  return (
    slider?.options.some(
      (option) => option.active && (option.id.toLowerCase() === 'max' || option.label.toLowerCase() === 'max')
    ) === true
  )
}

function EffortEnergyField({ width, height, frame }: { width: number; height: number; frame: number }): ReactElement {
  const { accent, muted } = useTheme()
  if (width < 12 || height < 8) {
    return <></>
  }
  const glyphs = energyDischargeGlyphs(width, height, frame)
  return (
    <Box
      position="absolute"
      marginTop={0}
      marginLeft={0}
      width={width}
      height={height}
      alignSelf="flex-start"
      aria-hidden
    >
      {glyphs.map((glyph) => (
        <Box
          key={`${glyph.row}:${glyph.column}`}
          position="absolute"
          marginLeft={glyph.column}
          marginTop={glyph.row}
          width={1}
          height={1}
        >
          <Text color={mixHexColors(muted, accent, glyph.intensity)} bold={glyph.intensity > 0.78}>
            {glyph.character}
          </Text>
        </Box>
      ))}
    </Box>
  )
}

interface EnergyGlyph {
  row: number
  column: number
  character: string
  intensity: number
}

function energyDischargeGlyphs(width: number, height: number, frame: number): EnergyGlyph[] {
  const glyphs = new Map<string, EnergyGlyph>()
  const phase = Math.floor(frame / 3)
  const arcCount = width >= 100 ? 3 : width >= 52 ? 2 : 1
  const zoneWidth = Math.floor(width / arcCount)
  const arcWidth = Math.max(8, Math.min(16, zoneWidth - 4))

  for (let zone = 0; zone < arcCount; zone += 1) {
    addEnergyArc(glyphs, {
      width,
      row: 0,
      column: energyArcColumn(zone, zoneWidth, arcWidth, phase, 17),
      length: arcWidth,
      phase,
      seed: zone * 31 + 7,
      mirrored: false,
    })
    addEnergyArc(glyphs, {
      width,
      row: height - 2,
      column: energyArcColumn(zone, zoneWidth, arcWidth, phase, 43),
      length: arcWidth,
      phase,
      seed: zone * 37 + 19,
      mirrored: true,
    })
  }
  return [...glyphs.values()]
}

function energyArcColumn(zone: number, zoneWidth: number, arcWidth: number, phase: number, seed: number): number {
  const available = Math.max(1, zoneWidth - arcWidth - 2)
  return zone * zoneWidth + 1 + Math.floor(hash01(phase * 5 + zone + seed) * available)
}

function addEnergyArc(
  glyphs: Map<string, EnergyGlyph>,
  {
    width,
    row,
    column,
    length,
    phase,
    seed,
    mirrored,
  }: {
    width: number
    row: number
    column: number
    length: number
    phase: number
    seed: number
    mirrored: boolean
  }
): void {
  let pathRow = hash01(seed + phase * 3) > 0.5 ? 1 : 0
  const hotspot = 2 + Math.floor(hash01(seed + phase * 7 + 11) * Math.max(1, length - 4))
  const branch = 1 + Math.floor(hash01(seed + phase * 11 + 23) * Math.max(1, length - 3))

  for (let offset = 0; offset < length && column + offset < width - 1; offset += 1) {
    const nextRow = hash01(seed + phase * 13 + offset * 17) > 0.56 ? 1 - pathRow : pathRow
    const displayRow = mirrored ? 1 - pathRow : pathRow
    const distance = Math.abs(offset - hotspot)
    const intensity = Math.min(1, 0.48 + Math.max(0, 1 - distance / 4) * 0.46 + hash01(seed + offset) * 0.12)
    const character =
      offset === hotspot
        ? phase % 2 === 0
          ? 'ϟ'
          : '✦'
        : pathRow === nextRow
          ? intensity > 0.75
            ? '━'
            : '─'
          : pathRow === 0
            ? mirrored
              ? '╱'
              : '╲'
            : mirrored
              ? '╲'
              : '╱'
    setEnergyGlyph(glyphs, {
      row: row + displayRow,
      column: column + offset,
      character,
      intensity,
    })

    if (offset === branch) {
      setEnergyGlyph(glyphs, {
        row: row + (mirrored ? pathRow : 1 - pathRow),
        column: column + offset,
        character: pathRow === 0 ? '╱' : '╲',
        intensity: 0.82,
      })
    }
    pathRow = nextRow
  }
}

function setEnergyGlyph(glyphs: Map<string, EnergyGlyph>, glyph: EnergyGlyph): void {
  const key = `${glyph.row}:${glyph.column}`
  if ((glyphs.get(key)?.intensity ?? 0) <= glyph.intensity) {
    glyphs.set(key, glyph)
  }
}
