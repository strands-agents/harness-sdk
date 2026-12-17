/**
 * Filesystem tools: `read`, `write`, `edit`.
 *
 * Thin tools that route file access through the same `context.agent.sandbox` seam the SDK's file
 * editor uses, so they behave identically across host and container filesystems. They are
 * candidates to port into the core SDK later; keep them minimal and SDK-idiomatic.
 */

import { posix, win32 } from 'node:path'

import { DocumentBlock, ImageBlock, tool } from '@strands-agents/sdk'
import type { DocumentFormat, ImageFormat, ToolContext } from '@strands-agents/sdk'
import { z } from 'zod'

const READ_DEFAULT_LIMIT = 2000

// Media formats the read tool returns as viewable content, selected by file extension because the
// sandbox seam exposes no MIME metadata. Text-representable document formats (csv, html, txt, md)
// stay on the numbered-lines path, which supports citing and paging. Video is omitted: the Python
// SDK's tool results do not accept video content, and the two libraries keep behavior parity.
const IMAGE_EXTENSIONS: readonly string[] = ['png', 'jpg', 'jpeg', 'gif', 'webp']
const DOCUMENT_FORMATS: readonly string[] = ['pdf', 'doc', 'docx', 'xls', 'xlsx']

// For images the extension only selects the media path; the signature decides the format. A non-image or
// mislabeled file sent as a success image block poisons history (every later request fails on it).
const IMAGE_SIGNATURES: readonly [Uint8Array, ImageFormat][] = [
  [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'png'],
  [new Uint8Array([0xff, 0xd8, 0xff]), 'jpeg'],
  [new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]), 'gif'], // GIF87a
  [new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), 'gif'], // GIF89a
]

function validatePath(path: string): void {
  // The path belongs to the sandbox, not the host, so accept either platform's notion of absolute. The two
  // libraries disagree only on backslash-rooted-without-drive (`\foo`: Node yes, Python 3.13 no); that
  // divergence is intentional and stdlib-driven, so do not hand-roll the check to make the SDKs agree.
  if (!posix.isAbsolute(path) && !win32.isAbsolute(path)) {
    throw new Error(
      `The path ${path} is not absolute; it should start with '/' (or a drive letter or UNC share on Windows).`
    )
  }
  if (path.split(/[/\\]/).includes('..')) {
    throw new Error('Invalid path: path traversal is not allowed.')
  }
}

function splitLines(content: string): string[] {
  // A trailing newline terminates the last line; it does not start another one (`cat -n` semantics).
  const lines = content.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

function numberLines(lines: string[], start: number): string {
  return lines.map((line, i) => `${String(i + start).padStart(6)}\t${line}`).join('\n')
}

function extension(path: string): string {
  const name = path.split(/[/\\]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

/**
 * Sanitizes a filename into a model-safe document name. Bedrock accepts only alphanumerics,
 * whitespace, hyphens, parentheses, and square brackets in document names, with no consecutive
 * whitespace.
 */
function documentName(path: string): string {
  const name = path.split(/[/\\]/).pop() ?? ''
  const sanitized = name
    .replace(/[^a-zA-Z0-9\s\-()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return sanitized || 'document'
}

function startsWith(data: Uint8Array, prefix: Uint8Array, offset = 0): boolean {
  return data.length >= offset + prefix.length && prefix.every((byte, i) => data[offset + i] === byte)
}

const RIFF = new Uint8Array([0x52, 0x49, 0x46, 0x46])
const WEBP = new Uint8Array([0x57, 0x45, 0x42, 0x50])

function sniffImageFormat(data: Uint8Array): ImageFormat | undefined {
  if (startsWith(data, RIFF) && startsWith(data, WEBP, 8)) return 'webp'
  return IMAGE_SIGNATURES.find(([signature]) => startsWith(data, signature))?.[1]
}

function mediaPlaceholder(path: string, kind: string, mediaFormat: string, size: number): string {
  return (
    `[${kind} file: ${path} (${mediaFormat}, ${size} bytes). This model cannot view ` +
    `${kind.toLowerCase()} files, so its contents are not shown. Use shell tools if the file has a ` +
    'text-extractable form.]'
  )
}

const READ_SCHEMA = z.object({
  path: z.string().describe('Absolute path to the file.'),
  offset: z.number().optional().describe('1-indexed line to start from. Defaults to the first line. Text files only.'),
  limit: z.number().optional().describe('Maximum number of lines to return. Defaults to 2000. Text files only.'),
})

const READ_DESCRIPTION =
  'Read a file. Text returns `cat -n` style numbered lines so you can cite `path:line`; images ' +
  '(png/jpg/jpeg/gif/webp) and binary documents (pdf/doc/docx/xls/xlsx) return media you can view directly. ' +
  'Text defaults to the first 2000 lines; use offset/limit to page through larger files.'

type ReadInput = z.infer<typeof READ_SCHEMA>
type ReadOutput = string | ImageBlock | DocumentBlock

function readCallback(media: boolean): (input: ReadInput, context?: ToolContext) => Promise<ReadOutput> {
  return async (input: ReadInput, context?: ToolContext): Promise<ReadOutput> => {
    if (!context) throw new Error('Tool context is required for read.')
    validatePath(input.path)
    const ext = extension(input.path)

    if (IMAGE_EXTENSIONS.includes(ext)) {
      const bytes = await context.agent.sandbox.readFile(input.path)
      const imageFormat = sniffImageFormat(bytes)
      if (!imageFormat) {
        throw new Error(
          `${input.path} has a .${ext} extension but its ${bytes.length} bytes are not a png, jpeg, gif, or webp ` +
            'image. Identify it with `file`; if it is text, read it with `cat`.'
        )
      }
      if (!media) {
        return mediaPlaceholder(input.path, 'Image', imageFormat, bytes.length)
      }
      return new ImageBlock({ format: imageFormat, source: { bytes } })
    }

    if (DOCUMENT_FORMATS.includes(ext)) {
      const bytes = await context.agent.sandbox.readFile(input.path)
      if (!media) {
        return mediaPlaceholder(input.path, 'Document', ext, bytes.length)
      }
      return new DocumentBlock({ name: documentName(input.path), format: ext as DocumentFormat, source: { bytes } })
    }

    const content = await context.agent.sandbox.readText(input.path)

    const lines = splitLines(content)
    if (lines.length === 0) {
      return `[File ${input.path} is empty.]`
    }
    const start = Math.max(0, input.offset ? input.offset - 1 : 0)
    const count = input.limit ?? READ_DEFAULT_LIMIT
    const window = lines.slice(start, start + count)
    if (window.length === 0) {
      return `[File has ${lines.length} lines; offset ${input.offset} is past the end.]`
    }

    let numbered = numberLines(window, start + 1)
    if (start > 0 || start + count < lines.length) {
      const shownEnd = start + window.length
      numbered += `\n[Showing lines ${start + 1}-${shownEnd} of ${lines.length}. Use offset/limit to read more.]`
    }
    return numbered
  }
}

export const read = tool({
  name: 'read',
  description: READ_DESCRIPTION,
  inputSchema: READ_SCHEMA,
  callback: readCallback(true),
})

export interface MakeReadOptions {
  /** Return images and binary documents as viewable media. Defaults to true. */
  media?: boolean
}

/**
 * Build the `read` tool.
 *
 * Pass `media: false` for a model that rejects image and document blocks, and `read` describes those
 * files in text instead. See `supportsMedia` in `models.ts`.
 */
export function makeRead({ media = true }: MakeReadOptions = {}): typeof read {
  return tool({
    name: 'read',
    description: READ_DESCRIPTION,
    inputSchema: READ_SCHEMA,
    callback: readCallback(media),
  })
}

export const write = tool({
  name: 'write',
  description: 'Write a file, creating it or overwriting it. Use `edit` for surgical changes to a large file.',
  inputSchema: z.object({
    path: z.string().describe('Absolute path to the file.'),
    content: z.string().describe('The full file content to write.'),
  }),
  callback: async (input, context) => {
    if (!context) throw new Error('Tool context is required for write.')
    validatePath(input.path)
    await context.agent.sandbox.writeText(input.path, input.content)
    return `Wrote ${splitLines(input.content).length} lines to ${input.path}.`
  },
})

const LINE_BREAK = /\r?\n/g

// Match line breaks as LF or CRLF without compiling a potentially large old_str into a RegExp.
function matchEnd(content: string, end: number, rest: string[]): number {
  for (const line of rest) {
    if (content.startsWith('\r\n', end)) end++
    if (content[end] !== '\n' || !content.startsWith(line, end + 1)) return -1
    end += 1 + line.length
  }
  return end
}

function findUniqueMatch(content: string, oldStr: string, path: string): [number, number] {
  const [first = '', ...rest] = oldStr.split(LINE_BREAK)
  let match: [number, number] | undefined
  let occurrences = 0
  let start = content.indexOf(first)
  // When old_str starts with a line break, indexOf('') also matches at the end of the file.
  while (start !== -1 && start < content.length) {
    const end = matchEnd(content, start + first.length, rest)
    if (end !== -1) {
      match ??= [start, end]
      occurrences++
    }
    start = content.indexOf(first, end === -1 ? start + 1 : end)
  }
  if (!match) throw new Error(`old_str did not appear verbatim in ${path}.`)
  if (occurrences > 1) throw new Error(`old_str appears ${occurrences} times in ${path}; make it unique.`)
  return match
}

function lineEndingAt(content: string, index: number): string {
  let newline = content.indexOf('\n', index)
  if (newline === -1) newline = content.lastIndexOf('\n')
  return newline > 0 && content[newline - 1] === '\r' ? '\r\n' : '\n'
}

export const edit = tool({
  name: 'edit',
  description: 'Replace an exact string in a file. `old_str` must appear exactly once.',
  inputSchema: z.object({
    path: z.string().describe('Absolute path to the file.'),
    old_str: z.string().describe('Exact text to find. Must be unique within the file.'),
    new_str: z.string().describe('Replacement text.'),
  }),
  callback: async (input, context) => {
    if (!context) throw new Error('Tool context is required for edit.')
    validatePath(input.path)
    const sandbox = context.agent.sandbox
    if (input.old_str === '') {
      throw new Error('old_str must not be empty.')
    }
    const content = await sandbox.readText(input.path)
    const [start, end] = findUniqueMatch(content, input.old_str, input.path)
    const replacement = input.new_str.replace(LINE_BREAK, lineEndingAt(content, start))
    await sandbox.writeText(input.path, content.slice(0, start) + replacement + content.slice(end))
    return `Edited ${input.path}.`
  },
})
