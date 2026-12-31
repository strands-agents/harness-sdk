import {
  createContext,
  memo,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { URL } from 'node:url'
import { Box, measureElement, Transform, type DOMElement } from '#ink'
import hexToAnsi256 from '#ink/ansi256'
import chalk from 'chalk'
import { marked, type Token, type Tokens } from 'marked'
import stringWidth from 'string-width'

import { layoutDiagram, NO_BREAK_SPACE, unfencedDiagram } from './markdown-diagram.js'
import { parseMarkdown, type ParsedMarkdown } from './markdown-parse.js'
import { layoutTable, withoutPartialRow, type Span, type SpanStyle } from './markdown-table.js'
import { Text, useTheme, type Theme } from './theme.js'
import { expandTabs, trimBlankLines } from '../terminal/text.js'
import { hyperlinkEscapes } from '../terminal/terminal.js'

marked.use({ breaks: true, gfm: true, extensions: [unfencedDiagram] })

/** The columns a reply can use. Tables and diagrams are laid out for this width before Ink measures them. */
export const MarkdownWidthContext = createContext(80)

export const Markdown = memo(function Markdown({
  children,
  streaming = false,
}: {
  children: string
  /** Whether more text is on its way, so a table row at the end can be incomplete. */
  streaming?: boolean
}): ReactElement {
  const width = useContext(MarkdownWidthContext)
  const parsed = useRef<ParsedMarkdown>(undefined)
  parsed.current = parseMarkdown(streaming ? withoutPartialRow(children) : children, parsed.current)
  const { tokens, definitions } = parsed.current
  return (
    <Box flexDirection="column" gap={1}>
      {tokens.filter(isDrawn).map((token, index) => (
        <Block key={`block-${index}`} token={token} width={width} definitions={definitions} />
      ))}
    </Box>
  )
})

const Block = memo(function Block({ token, ...context }: { token: Token } & Omit<BlockContext, 'theme'>): ReactNode {
  const theme = useTheme()
  return renderBlock(token, 'block', { theme, ...context })
})

/** The marker of a list item draws its checkbox. */
const NOT_DRAWN: ReadonlySet<string> = new Set(['space', 'def', 'checkbox'])
const isDrawn = ({ type }: Token): boolean => !NOT_DRAWN.has(type)

/** A list inside an item sits right under the text that it belongs to. */
const isBelowGap = (token: Token, above: Token | undefined): boolean =>
  above !== undefined && !(token.type === 'list' && (above.type === 'text' || above.type === 'paragraph'))

/** Whether a list item holds more than one paragraph and lists, so a blank row sets the next item apart. */
const isSpacious = ({ tokens }: Tokens.ListItem): boolean =>
  tokens
    .filter(isDrawn)
    .some((token, index) =>
      token.type === 'list' ? (token as Tokens.List).items.some(isSpacious) : index > 0 || token.type === 'code'
    )

interface BlockContext {
  theme: Theme
  width: number
  definitions: string
}

function renderBlock(token: Token, key: string, context: BlockContext): ReactNode {
  const { theme, width } = context
  switch (token.type) {
    case 'heading': {
      const heading = token as Tokens.Heading
      return (
        <Prose key={key} bold underline={heading.depth <= 2}>
          {renderInline(heading.tokens, theme, width)}
        </Prose>
      )
    }
    case 'paragraph': {
      const text = renderInline((token as Tokens.Paragraph).tokens, theme, width)
      return <Prose key={key}>{'indented' in token ? text.replaceAll(NO_BREAK_SPACE, ' ') : text}</Prose>
    }
    case 'text': {
      const text = token as Tokens.Text
      return <Prose key={key}>{text.tokens ? renderInline(text.tokens, theme, width) : expandTabs(text.text)}</Prose>
    }
    case 'code': {
      const { lang = '', text } = token as Tokens.Code
      return <CodeBlock key={key} language={lang} text={text.trimEnd()} width={width - 2} />
    }
    case 'blockquote': {
      const blockquote = token as Tokens.Blockquote
      return (
        <Box key={key} paddingLeft={1} gap={1} flexDirection="column" backgroundColor={theme.surface}>
          {blockquote.tokens
            .filter(isDrawn)
            .map((child, index) => renderBlock(child, `${key}-${index}`, { ...context, width: width - 1 }))}
        </Box>
      )
    }
    case 'list': {
      const list = token as Tokens.List
      return (
        <Box key={key} flexDirection="column">
          {Array.from({ length: Math.ceil(list.items.length / LIST_PART) }, (_, part) => {
            const start = part * LIST_PART
            return (
              <ListPart
                key={`${key}-part-${part}`}
                items={list.items.slice(start, start + LIST_PART)}
                first={list.ordered ? Number(list.start) + start : undefined}
                apart={start > 0 && isSpacious(list.items[start - 1]!)}
                followed={start + LIST_PART < list.items.length}
                width={width}
                definitions={context.definitions}
              />
            )
          })}
        </Box>
      )
    }
    case 'table':
      return <Table key={key} token={token as Tokens.Table} width={width} definitions={context.definitions} />
    case 'hr':
      return (
        <Text key={key} dimColor>
          {'─'.repeat(Math.max(1, Math.min(40, width)))}
        </Text>
      )
    default:
      return (
        <Text key={key}>
          {trimBlankLines(expandTabs('text' in token && typeof token.text === 'string' ? token.text : token.raw))}
        </Text>
      )
  }
}

/** A list that streams in only draws its last part again. */
const LIST_PART = 25

const ListPart = memo(
  function ListPart({
    items,
    first,
    apart,
    followed,
    ...context
  }: {
    items: readonly Tokens.ListItem[]
    /** The number of the first item, in an ordered list. */
    first: number | undefined
    /** Whether a blank row sets the first item apart from the one before it. */
    apart: boolean
    followed: boolean
  } & Omit<BlockContext, 'theme'>): ReactElement {
    const theme = useTheme()
    const ref = useRef<DOMElement>(null)
    const layout = `${items.map(({ raw }) => raw).join('')}${apart}${context.width}`
    const [measured, setMeasured] = useState<{ layout: string; height: number }>()
    // Yoga measures a box without a height again whenever the box around it grows, however little of it changed.
    const height = followed && measured?.layout === layout ? measured.height : undefined
    useLayoutEffect(() => {
      if (followed && ref.current) setMeasured({ layout, height: measureElement(ref.current).height })
    }, [followed, layout])
    return (
      <Box ref={ref} flexDirection="column" flexShrink={0} {...(height === undefined ? {} : { height })}>
        {items.map((item, index) => {
          const marker = first === undefined ? '•' : `${first + index}.`
          const spaced = index === 0 ? apart : isSpacious(items[index - 1]!)
          return renderListItem(item, marker, spaced, `item-${index}`, { theme, ...context })
        })}
      </Box>
    )
  },
  ({ items, ...previous }, { items: nextItems, ...next }) =>
    items.length === nextItems.length &&
    items.every((item, index) => item.raw === nextItems[index]!.raw) &&
    previous.first === next.first &&
    previous.apart === next.apart &&
    previous.followed === next.followed &&
    previous.width === next.width &&
    previous.definitions === next.definitions
)

function renderListItem(
  item: Tokens.ListItem,
  bullet: string,
  apart: boolean,
  key: string,
  context: BlockContext
): ReactElement {
  const marker = item.task ? (item.checked ? '[x]' : '[ ]') : bullet
  return (
    <Box key={key} marginTop={apart ? 1 : 0}>
      <Box width={marker.length + 1} flexShrink={0}>
        <Text color={context.theme.accent}>{marker} </Text>
      </Box>
      <Box flexDirection="column" flexGrow={1}>
        {item.tokens.filter(isDrawn).map((token, tokenIndex, tokens) => {
          const block = renderBlock(token, `${key}-${tokenIndex}`, {
            ...context,
            width: context.width - marker.length - 1,
          })
          if (!isBelowGap(token, tokens[tokenIndex - 1])) return block
          return (
            <Box key={`${key}-${tokenIndex}`} flexDirection="column" marginTop={1}>
              {block}
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}

const CodeBlock = memo(function CodeBlock({
  language,
  text,
  width,
}: {
  language: string
  text: string
  width: number
}): ReactElement {
  const theme = useTheme()
  const diagram = layoutDiagram(text, language, width)
  return (
    <Box backgroundColor={theme.surface} paddingX={1} flexDirection="column">
      {language ? <Text dimColor>{expandTabs(language)}</Text> : null}
      <Text color="green">{diagram?.text ?? expandTabs(text)}</Text>
      {diagram?.cutFrom ? <Text dimColor>Cut to fit. Full width: {diagram.cutFrom} columns.</Text> : null}
    </Box>
  )
})

const Table = memo(
  function Table({ token, width }: { token: Tokens.Table; width: number; definitions: string }): ReactElement {
    const theme = useTheme()
    const lines = layoutTable(
      [
        token.header.map((cell) => inlineSpans(cell.tokens, { bold: true })),
        ...token.rows.map((row) => row.map((cell) => inlineSpans(cell.tokens))),
      ],
      token.align,
      width - 2
    )
    return (
      <Box backgroundColor={theme.surface} paddingX={1}>
        <Text wrap="truncate">{lines.map((line) => paintSpans(line, theme)).join('\n')}</Text>
      </Box>
    )
  },
  // Every streamed chunk parses the reply into new tokens. A table with the same source only differs in its links, which
  // can be defined after it.
  (previous, next) =>
    previous.token.raw === next.token.raw && previous.width === next.width && previous.definitions === next.definitions
)

/** Text whose no-break spaces only guide the wrapping, so that copied text has plain ones. */
function Prose({ children, ...style }: { children: string; bold?: boolean; underline?: boolean }): ReactElement {
  return (
    <Transform transform={(line) => line.replaceAll(NO_BREAK_SPACE, ' ')}>
      <Text {...style}>{children}</Text>
    </Transform>
  )
}

/** The punctuation between a space and the code, on either side of it. */
const OPENING = /(?:^|\s)([\p{Ps}\p{Pi}"']*)$/u
const CLOSING = /^(\p{P}*)(?:\s|$)/u

/**
 * Code stands out from the text around it by its background, which needs a space on each side. A no-break space keeps to
 * the line of the code. Where the text has no space of its own, or the line no room, that would cut the code in two.
 */
function padCode(code: string, before: string, after: string, width: number): string {
  const opening = OPENING.exec(before)
  const closing = CLOSING.exec(after)
  const room = width - 2 - stringWidth(`${opening?.[1] ?? ''}${closing?.[1] ?? ''}`)
  const fits = code.split(' ').every((word) => stringWidth(word) <= room)
  return `${opening && fits ? NO_BREAK_SPACE : ' '}${code}${closing && fits ? NO_BREAK_SPACE : ' '}`
}

function renderInline(tokens: readonly Token[], theme: Theme, width: number): string {
  const spans = inlineSpans(tokens)
  const padded = spans.map((span, index) =>
    span.style.code
      ? { ...span, text: padCode(span.text, spans[index - 1]?.text ?? '', spans[index + 1]?.text ?? '', width) }
      : span
  )
  // A `<br>` on a line of its own is three line breaks.
  return paintSpans(padded, theme).replace(/\n{3,}/gu, '\n\n')
}

/** One styled string costs Ink far less to lay out and redraw than an element for each run of text. */
function paintSpans(spans: readonly Span[], theme: Theme): string {
  return spans.map((span) => paintSpan(span, theme)).join('')
}

function paintSpan({ text, style }: Span, theme: Theme): string {
  let paint = chalk
  if (style.bold) paint = paint.bold
  if (style.italic) paint = paint.italic
  if (style.strikethrough) paint = paint.strikethrough
  if (style.underline) paint = paint.underline
  const fewColors = chalk.level === 2
  if (style.color) {
    const color = theme[style.color]
    paint = fewColors ? paint.ansi256(hexToAnsi256(color)) : paint.hex(color)
  }
  if (style.code) {
    paint = fewColors ? paint.bgAnsi256(hexToAnsi256(theme.surface)) : paint.bgHex(theme.surface)
  }
  const escapes = style.href ? hyperlinkEscapes(style.href) : undefined
  return escapes ? `${escapes.open}${paint(text)}${escapes.close}` : paint(text)
}

/** Flattens nested inline Markdown into runs of text that can be measured and wrapped. */
function inlineSpans(tokens: readonly Token[], style: SpanStyle = {}): Span[] {
  return tokens.flatMap((token): Span[] => {
    switch (token.type) {
      case 'strong':
        return inlineSpans((token as Tokens.Strong).tokens, { ...style, bold: true })
      case 'em':
        return inlineSpans((token as Tokens.Em).tokens, { ...style, italic: true })
      case 'del':
        return inlineSpans((token as Tokens.Del).tokens, { ...style, strikethrough: true })
      case 'codespan':
        return [
          { text: expandTabs((token as Tokens.Codespan).text), style: { ...style, color: 'warning', code: true } },
        ]
      case 'link':
        return linkSpans(token as Tokens.Link, style)
      case 'image': {
        const image = token as Tokens.Image
        return [{ text: `[image: ${expandTabs(image.text || image.href)}]`, style: { ...style, color: 'accent' } }]
      }
      case 'checkbox':
        return []
      case 'br':
        return [{ text: '\n', style }]
      case 'html':
        return [{ text: /^<br\s*\/?>$/iu.test(token.raw.trim()) ? '\n' : expandTabs(token.raw), style }]
      case 'text': {
        const text = token as Tokens.Text
        return text.tokens ? inlineSpans(text.tokens, style) : [{ text: expandTabs(text.text), style }]
      }
      default:
        return [{ text: expandTabs('text' in token ? String(token.text) : token.raw), style }]
    }
  })
}

function linkSpans(link: Tokens.Link, style: SpanStyle): Span[] {
  const linkStyle: SpanStyle = { ...style, color: 'accent', underline: true }
  const target = hyperlinkTarget(link.href)
  if (target && hyperlinkEscapes(target)) return inlineSpans(link.tokens, { ...linkStyle, href: target })
  const label = inlineSpans(link.tokens, linkStyle)
  return link.text === link.href ? label : [...label, { text: ` (${expandTabs(link.href)})`, style: linkStyle }]
}

function hyperlinkTarget(href: string): string | undefined {
  try {
    const url = new URL(href)
    return ['http:', 'https:', 'mailto:', 'file:'].includes(url.protocol) ? url.href : undefined
  } catch {
    return undefined
  }
}
