import { extname } from 'node:path'
import chalk from 'chalk'
import stringWidth from 'string-width'
import { useCallback, type ReactElement } from 'react'
import type { ChatAttachment, ChatAttachmentSummary, ChatMediaContent, ChatToolResultContent } from '../agent/types.js'
import { Box, Text, useTheme } from './theme.js'
import { Box as InkBox, Text as InkText, type DOMElement } from '#ink'
import { formatValue } from './presentation.js'
import { expandTabs, sanitizeTerminalText, trimBlankLines } from '../terminal/text.js'
import { useThumbnail, type Thumbnail } from './thumbnail.js'

const REMOVE_LABEL = ' ✕ '
const CARD_WIDTH = 28
const CARD_GAP = 2
const CARD_PREVIEW_ROWS = 5
// Shorter editors keep their rows for the message.
const MIN_CARD_EDITOR_HEIGHT = 14

export interface AttachmentRemoval {
  focused?: string
  hovered?: string
  onElement?: (path: string, element: DOMElement | null) => void
}

function showsCards(count: number, width: number, editorMaxHeight: number): boolean {
  return editorMaxHeight >= MIN_CARD_EDITOR_HEIGHT && count * (CARD_WIDTH + CARD_GAP) - CARD_GAP <= width
}

/** Rows the draft's files take: preview cards when they all fit side by side, otherwise a line per file. */
export function draftAttachmentRows(count: number, width: number, editorMaxHeight: number): number {
  if (count === 0) return 0
  if (showsCards(count, width, editorMaxHeight)) return CARD_PREVIEW_ROWS + 1
  return Math.min(count, Math.max(2, Math.floor(Math.min(editorMaxHeight, 30) / 3)))
}

export function DraftAttachments({
  attachments,
  width,
  editorMaxHeight,
  removal = {},
}: {
  attachments: readonly ChatAttachment[]
  width: number
  editorMaxHeight: number
  removal?: AttachmentRemoval
}): ReactElement {
  if (!showsCards(attachments.length, width, editorMaxHeight)) {
    const maxRows = draftAttachmentRows(attachments.length, width, editorMaxHeight)
    return <AttachmentPreview attachments={attachments} maxRows={maxRows} removal={removal} />
  }
  return (
    <Box height={CARD_PREVIEW_ROWS + 1} flexShrink={0} gap={CARD_GAP} overflow="hidden">
      {attachments.map((attachment) => (
        <Box key={attachment.path} width={CARD_WIDTH} flexShrink={0} flexDirection="column">
          <Box height={CARD_PREVIEW_ROWS} flexShrink={0} overflow="hidden">
            <FilePreview attachment={attachment} />
          </Box>
          <AttachmentRow attachment={attachment} path={attachment.path} removal={removal} width={CARD_WIDTH} />
        </Box>
      ))}
    </Box>
  )
}

function FilePreview({ attachment: { content, name } }: { attachment: ChatAttachment }): ReactElement {
  const theme = useTheme()
  const source = 'image' in content ? content.image.source : undefined
  const thumbnail = useThumbnail(
    'image' in content && source && 'bytes' in source && chalk.level > 0
      ? { bytes: source.bytes, format: content.image.format, maxWidth: CARD_WIDTH, maxHeight: CARD_PREVIEW_ROWS * 2 }
      : undefined
  )
  if (thumbnail) return <ThumbnailView thumbnail={thumbnail} />
  const text = 'document' in content && 'text' in content.document.source ? content.document.source.text : undefined
  if (text === undefined) {
    return (
      <Box
        width={CARD_WIDTH}
        height={CARD_PREVIEW_ROWS}
        backgroundColor={theme.surface}
        alignItems="center"
        justifyContent="center"
      >
        <Text dimColor>{extname(name).slice(1).toUpperCase() || 'FILE'}</Text>
      </Box>
    )
  }
  // Only the start can show, and a file may be megabytes on one line.
  const lines = text.slice(0, 2000).split(/\r?\n/, CARD_PREVIEW_ROWS)
  return (
    <Box
      width={CARD_WIDTH}
      height={CARD_PREVIEW_ROWS}
      backgroundColor={theme.surface}
      paddingX={1}
      flexDirection="column"
    >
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

export function AttachmentPreview({
  attachments,
  maxRows = 2,
  removal,
}: {
  attachments: readonly (ChatAttachmentSummary & { path?: string })[]
  maxRows?: number
  removal?: AttachmentRemoval
}): ReactElement {
  const visible = attachments.length > maxRows ? attachments.slice(0, Math.max(0, maxRows - 1)) : attachments
  return (
    <Box flexDirection="column" flexShrink={0} overflow="hidden">
      {visible.map((attachment) => (
        <AttachmentRow
          key={attachment.path ?? `${attachment.name}:${attachment.size}`}
          attachment={attachment}
          {...(removal && attachment.path ? { path: attachment.path, removal } : {})}
        />
      ))}
      {attachments.length > visible.length ? (
        <Box height={1} flexShrink={0}>
          <Text dimColor>+ {attachments.length - visible.length} more attached</Text>
        </Box>
      ) : null}
    </Box>
  )
}

function AttachmentRow({
  attachment,
  path,
  removal,
  width = Infinity,
}: {
  attachment: ChatAttachmentSummary
  path?: string
  removal?: AttachmentRemoval
  width?: number
}): ReactElement {
  const { accent } = useTheme()
  const label = `${attachment.kind === 'image' ? '▣' : '◆'} ${attachment.name}`
  const size = ` · ${formatBytes(attachment.size)}`
  // The middle is cut so that the end of a name, which tells screenshots apart, stays visible.
  const showSize = stringWidth(label + size) + REMOVE_LABEL.length <= width
  return (
    <Box height={1} flexShrink={0} overflow="hidden">
      <Box flexShrink={1} overflow="hidden">
        <Text wrap={showSize ? 'truncate-end' : 'truncate-middle'}>
          <Text color={accent}>{label}</Text>
          {showSize ? <Text dimColor>{size}</Text> : null}
        </Text>
      </Box>
      {path && removal ? <RemoveButton path={path} removal={removal} /> : null}
    </Box>
  )
}

function RemoveButton({
  path,
  removal: { focused, hovered, onElement },
}: {
  path: string
  removal: AttachmentRemoval
}): ReactElement {
  const { selection, foreground } = useTheme()
  const registerElement = useCallback(
    (element: DOMElement | null): void => onElement?.(path, element),
    [onElement, path]
  )
  const active = focused === path || hovered === path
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
