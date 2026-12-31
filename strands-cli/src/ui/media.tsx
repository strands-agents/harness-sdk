import { extname } from 'node:path'
import chalk from 'chalk'
import { useCallback, type ReactElement } from 'react'
import type { ChatAttachment, ChatAttachmentSummary, ChatMediaContent, ChatToolResultContent } from '../agent/types.js'
import { Box, Text, useTheme } from './theme.js'
import { Box as InkBox, Text as InkText, type DOMElement } from '#ink'
import { formatValue } from './presentation.js'
import { expandTabs, sanitizeTerminalText, trimBlankLines } from '../terminal/text.js'
import { useThumbnails, type Thumbnail, type ThumbnailRequest } from './thumbnail.js'

const REMOVE_LABEL = ' ✕ '
const PREVIEW_WIDTH = 20
const PREVIEW_ROWS = 5
// Room for the number of an image and its ✕ below a narrow one.
const MIN_PREVIEW_WIDTH = 6
const PREVIEW_GAP = 1
const MORE_WIDTH = 8
// Below a narrower image, a name would be a few letters that tell nothing.
const MIN_NAMED_WIDTH = 12
// Shorter editors keep their rows for the message.
const MIN_PREVIEW_EDITOR_HEIGHT = 14

export interface AttachmentRemoval {
  focused?: string
  hovered?: string
  onElement?: (marker: string, element: DOMElement | null) => void
}

/** Rows the previews of the draft's files take. The text names the files too, so small windows have none. */
export function draftAttachmentRows(count: number, width: number, editorMaxHeight: number): number {
  const fits = editorMaxHeight >= MIN_PREVIEW_EDITOR_HEIGHT && width >= PREVIEW_WIDTH + PREVIEW_GAP + MORE_WIDTH
  return count > 0 && fits ? PREVIEW_ROWS + 1 : 0
}

/** How many previews fit side by side, with room for the count of the others. */
function fittingPreviews(widths: readonly number[], width: number): number {
  let used = 0
  const overflow = widths.findIndex((preview, index) => {
    used += preview + PREVIEW_GAP
    return used + (index < widths.length - 1 ? MORE_WIDTH : -PREVIEW_GAP) > width
  })
  return overflow < 0 ? widths.length : overflow
}

/** An image has only a number in the text, which tells here which one it is, also where its name has no room. */
function previewName({ marker, name }: ChatAttachment, width: number): string {
  const number = /\[Image (#\d+)\]/u.exec(marker)?.[1]
  if (!number) return name
  return width < MIN_NAMED_WIDTH ? number : `${number} ${name}`
}

export function DraftAttachments({
  attachments,
  width,
  removal = {},
}: {
  attachments: readonly ChatAttachment[]
  width: number
  removal?: AttachmentRemoval
}): ReactElement {
  const thumbnails = useThumbnails(attachments.map(thumbnailRequest))
  const widths = thumbnails.map((thumbnail) => Math.max(MIN_PREVIEW_WIDTH, thumbnail?.width ?? PREVIEW_WIDTH))
  const shown = fittingPreviews(widths, width)
  return (
    <Box height={PREVIEW_ROWS + 1} flexShrink={0} gap={PREVIEW_GAP} overflow="hidden">
      {attachments.slice(0, shown).map((attachment, index) => (
        <Box key={attachment.marker} width={widths[index]} flexShrink={0} flexDirection="column">
          <FilePreview attachment={attachment} thumbnail={thumbnails[index]} />
          <Box height={1} flexShrink={0}>
            <Text dimColor wrap="truncate-middle">
              {previewName(attachment, widths[index]!)}
            </Text>
            <RemoveButton marker={attachment.marker} removal={removal} />
          </Box>
        </Box>
      ))}
      {shown < attachments.length ? (
        <Box alignItems="flex-end">
          <Text dimColor>+{attachments.length - shown} more</Text>
        </Box>
      ) : null}
    </Box>
  )
}

function thumbnailRequest({ content }: ChatAttachment): ThumbnailRequest | undefined {
  if (!('image' in content) || !('bytes' in content.image.source) || chalk.level === 0) return undefined
  const { format, source } = content.image
  return { bytes: source.bytes, format, maxWidth: PREVIEW_WIDTH, maxHeight: PREVIEW_ROWS * 2 }
}

function FilePreview({
  attachment: { content, name },
  thumbnail,
}: {
  attachment: ChatAttachment
  thumbnail: Thumbnail | undefined
}): ReactElement {
  const theme = useTheme()
  if (thumbnail || !('text' in content)) {
    return (
      <Box height={PREVIEW_ROWS} backgroundColor={theme.surface} alignItems="center" justifyContent="center">
        {thumbnail ? (
          <ThumbnailView thumbnail={thumbnail} />
        ) : (
          <Text dimColor>{extname(name).slice(1).toUpperCase() || 'FILE'}</Text>
        )}
      </Box>
    )
  }
  // Only the start can show, and a file may be megabytes on one line.
  const lines = content.text.slice(0, 2000).split(/\r?\n/, PREVIEW_ROWS)
  return (
    <Box height={PREVIEW_ROWS} backgroundColor={theme.surface} paddingX={1} flexDirection="column">
      {lines.map((line, index) => (
        <Text key={index} dimColor wrap="truncate-end">
          {expandTabs(sanitizeTerminalText(line)) || ' '}
        </Text>
      ))}
    </Box>
  )
}

/** Each character cell shows two pixels, one above the other. */
function ThumbnailView({ thumbnail: { width, height, pixels } }: { thumbnail: Thumbnail }): ReactElement {
  return (
    <InkBox flexDirection="column">
      {Array.from({ length: Math.ceil(height / 2) }, (_, row) => (
        <InkText key={row}>
          {Array.from({ length: width }, (_, column) => {
            const top = pixels[row * 2 * width + column]
            const bottom = pixels[(row * 2 + 1) * width + column]
            if (!top) {
              return (
                <InkText key={column} {...(bottom ? { color: bottom } : {})}>
                  {bottom ? '▄' : ' '}
                </InkText>
              )
            }
            return (
              <InkText key={column} color={top} {...(bottom ? { backgroundColor: bottom } : {})}>
                ▀
              </InkText>
            )
          })}
        </InkText>
      ))}
    </InkBox>
  )
}

/** The files of a message from a saved chat that has no markers in its text. */
export function AttachmentPreview({ attachments }: { attachments: readonly ChatAttachmentSummary[] }): ReactElement {
  const { accent } = useTheme()
  return (
    <Box flexDirection="column" flexShrink={0}>
      {attachments.map(({ kind, name, size }, index) => (
        <Text key={index} wrap="truncate-end">
          <Text color={accent}>
            {kind === 'image' ? '▣' : '◆'} {name}
          </Text>
          <Text dimColor> · {formatBytes(size)}</Text>
        </Text>
      ))}
    </Box>
  )
}

function RemoveButton({
  marker,
  removal: { focused, hovered, onElement },
}: {
  marker: string
  removal: AttachmentRemoval
}): ReactElement {
  const { selection, foreground } = useTheme()
  const registerElement = useCallback(
    (element: DOMElement | null): void => onElement?.(marker, element),
    [onElement, marker]
  )
  const active = focused === marker || hovered === marker
  return (
    <Box ref={registerElement} flexShrink={0} {...(active ? { backgroundColor: selection } : {})}>
      <Text {...(active ? { color: foreground, bold: true } : { dimColor: true })}>{REMOVE_LABEL}</Text>
    </Box>
  )
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function MediaView({ content }: { content: ChatMediaContent }): ReactElement {
  const theme = useTheme()
  if (content.type !== 'document') {
    return (
      <Text color={theme.accent}>
        {content.type}: {content.format}, {sourceLabel(content.source)}
        {content.type === 'video' ? ' (terminal preview unavailable)' : null}
      </Text>
    )
  }

  return (
    <InkBox flexDirection="column">
      <Text color={theme.accent}>
        document: {content.name}.{content.format}, {sourceLabel(content.source)}
      </Text>
      {content.source.type === 'text' ? <DocumentPreview text={content.source.text} /> : null}
      {content.source.type === 'content' ? <DocumentPreview text={content.source.content.join('\n')} /> : null}
      {content.context ? <Text dimColor>{content.context}</Text> : null}
    </InkBox>
  )
}

export function ToolResultContentView({ content }: { content: readonly ChatToolResultContent[] }): ReactElement {
  return (
    <InkBox flexDirection="column">
      {content.map((item, index) => {
        if (item.type === 'text' || item.type === 'json') {
          return (
            <Text key={`${item.type}-${index}`} dimColor>
              {item.type === 'text' ? trimBlankLines(expandTabs(item.text)) : formatValue(item.value)}
            </Text>
          )
        }
        return <MediaView key={`media-${index}`} content={item} />
      })}
    </InkBox>
  )
}

function DocumentPreview({ text }: { text: string }): ReactElement {
  const theme = useTheme()
  const lines = text.split('\n')
  const visible = lines.slice(0, 6)
  return (
    <InkBox backgroundColor={theme.surface} paddingX={1} flexDirection="column" marginTop={1}>
      {visible.map((line, index) => (
        <Text key={`document-${index}`} dimColor>
          {expandTabs(line) || ' '}
        </Text>
      ))}
      {lines.length > visible.length ? <Text dimColor>... {lines.length - visible.length} more lines</Text> : null}
    </InkBox>
  )
}

function sourceLabel(source: ChatMediaContent['source']): string {
  switch (source.type) {
    case 'bytes':
      return `${source.bytes.byteLength.toLocaleString()} bytes`
    case 'url':
      return source.url
    case 's3':
      return source.location.uri
    case 'text':
      return `${source.text.length.toLocaleString()} characters`
    case 'content':
      return `${source.content.length.toLocaleString()} blocks`
  }
}
