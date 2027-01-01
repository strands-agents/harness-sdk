import { statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TextDecoder } from 'node:util'

import type { ContentBlockData, DocumentFormat, ImageFormat } from '@strands-agents/sdk'

import type { ChatInputWithAttachments, LoadedFile } from '../../agent/types.js'
import { attachedText } from '../../session/desktop-profile.js'
import { splitArguments } from '../../terminal/arguments.js'
import { readableText, splitFileMarkers } from '../../terminal/composer.js'
import { oneLine } from '../../terminal/text.js'
import { fileCommandAtEnd } from './commands.js'

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_ATTACHMENTS = 10
const MAX_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024

// The bytes pick the format; unsupported types are listed so they fail with a conversion hint instead of as text.
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif', 'tif', 'tiff', 'bmp', 'avif'])

// null matches any byte: WebP's RIFF chunk size.
const IMAGE_SIGNATURES: readonly [ImageFormat, readonly (number | null)[]][] = [
  ['png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['jpeg', [0xff, 0xd8, 0xff]],
  ['gif', [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]],
  ['gif', [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]],
  ['webp', [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50]],
]

const BINARY_DOCUMENT_FORMATS = new Set<DocumentFormat>(['pdf', 'doc', 'docx', 'xls', 'xlsx'])

/** `relative` is whether names relative to `cwd` count too. A dropped file always comes with its full path. */
export async function filePathsFromPaste(input: string, cwd: string, relative = true): Promise<string[] | undefined> {
  const candidates = splitArguments(input.trim())
  // A real file-path paste never exceeds the attachment cap; bail before stat-ing every token of an ordinary text paste.
  if (candidates.length === 0 || candidates.length > MAX_ATTACHMENTS) {
    return undefined
  }
  if (!relative && !candidates.every(isFullPath)) return undefined
  const paths = candidates.map((candidate) => resolveFilePath(candidate, cwd))
  const results = await Promise.all(
    paths.map(async (path) => {
      try {
        return (await stat(path)).isFile()
      } catch {
        return false
      }
    })
  )
  return results.every(Boolean) ? paths : undefined
}

/**
 * A `/file` at the end of a message that already has other files or text. After words it can be a part of the sentence,
 * so there it is a command only for files that exist.
 */
export function addedFiles(input: string, cwd: string): ReturnType<typeof fileCommandAtEnd> {
  const command = fileCommandAtEnd(input)
  if (!command) return undefined
  const words = splitFileMarkers(command.before).filter((part, index) => index % 2 === 0 && part.trim())
  return words.length === 0 || allFiles(command.argument, cwd) ? command : undefined
}

function allFiles(argument: string, cwd: string): boolean {
  try {
    const paths = splitArguments(argument)
    return paths.length > 0 && paths.every((path) => statSync(resolveFilePath(path, cwd)).isFile())
  } catch {
    return false
  }
}

export async function loadAttachments(paths: readonly string[], cwd: string): Promise<LoadedFile[]> {
  if (paths.length === 0) {
    return []
  }
  checkLimits(paths.length, 0)

  const attachments: LoadedFile[] = []
  const seen = new Set<string>()
  let totalBytes = 0
  for (const input of paths) {
    const path = resolveFilePath(input, cwd)
    if (seen.has(path)) {
      continue
    }
    seen.add(path)
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile()) {
      throw new Error(`File not found: ${path}`)
    }
    if (info.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`${basename(path)} is larger than the 20 MB attachment limit.`)
    }
    totalBytes += info.size
    checkLimits(paths.length, totalBytes)
    attachments.push(await loadAttachment(path, info.size))
  }
  return attachments
}

export function checkAttachmentLimits(attachments: readonly LoadedFile[]): void {
  checkLimits(
    attachments.length,
    attachments.reduce((total, { size }) => total + size, 0)
  )
}

function checkLimits(count: number, bytes: number): void {
  if (count > MAX_ATTACHMENTS) throw new Error(`Attach at most ${MAX_ATTACHMENTS} files at a time.`)
  if (bytes > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error('Attachments exceed the 50 MB total limit.')
}

/** The message for the model: each file follows the marker that names it. */
export function attachmentContent({ text, attachments }: ChatInputWithAttachments): ContentBlockData[] {
  const content: ContentBlockData[] = []
  let rest = text
  for (const { marker, name, content: file } of attachments) {
    const end = rest.indexOf(marker) + marker.length
    content.push({ text: readableText(rest.slice(0, end)) })
    content.push('text' in file ? { text: attachedText(name, file.text) } : file)
    rest = rest.slice(end)
  }
  if (rest.trim()) content.push({ text: readableText(rest) })
  return content
}

function isFullPath(input: string): boolean {
  return isAbsolute(input) || /^(?:~\/|file:\/\/)/.test(input)
}

function resolveFilePath(input: string, cwd: string): string {
  const decoded = input.startsWith('file://') ? fileURLToPath(input) : input
  if (decoded === '~' || decoded.startsWith('~/')) {
    return resolve(homedir(), decoded.slice(2))
  }
  return isAbsolute(decoded) ? resolve(decoded) : resolve(cwd, decoded)
}

async function loadAttachment(path: string, size: number): Promise<LoadedFile> {
  const name = oneLine(basename(path)) || 'attachment'
  const extension = extname(path).slice(1).toLowerCase()
  const bytes = new Uint8Array(await readFile(path))
  if (IMAGE_EXTENSIONS.has(extension)) {
    return {
      path,
      name,
      size,
      kind: 'image',
      content: { image: { format: imageFormat(bytes, name), source: { bytes } } },
    }
  }

  if (BINARY_DOCUMENT_FORMATS.has(extension as DocumentFormat)) {
    return {
      path,
      name,
      size,
      kind: 'document',
      content: {
        document: {
          name: documentName(name),
          format: extension as DocumentFormat,
          source: { bytes },
        },
      },
    }
  }

  return { path, name, size, kind: 'document', content: { text: decodeText(bytes, name) } }
}

function imageFormat(bytes: Uint8Array, name: string): ImageFormat {
  const match = IMAGE_SIGNATURES.find(
    ([, signature]) =>
      bytes.length >= signature.length && signature.every((byte, index) => byte === null || bytes[index] === byte)
  )
  if (!match) {
    throw new Error(`${name} is not a PNG, JPEG, GIF, or WebP image. Convert it to one of those formats and try again.`)
  }
  return match[0]
}

function decodeText(bytes: Uint8Array, name: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error(`Unsupported file type: ${name}. Attach an image, document, or UTF-8 text file.`)
  }
}

function documentName(name: string): string {
  const sanitized = name
    .replace(/[^a-zA-Z0-9\s\-()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return sanitized || 'document'
}
