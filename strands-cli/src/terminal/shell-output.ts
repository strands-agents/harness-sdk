import { Buffer } from 'node:buffer'
import { isRecord } from '../values.js'
import { sanitizeTerminalText, trimBlankLines } from './text.js'

export const SHELL_OUTPUT_LIMIT_BYTES = 256 * 1024
export const SHELL_OUTPUT_PREVIEW_BYTES = 2 * 1024
export const SHELL_OUTPUT_PREVIEW_LABEL = '2 KiB'
export const SHELL_OUTPUT_HARD_LIMIT_BYTES = 16 * 1024 * 1024
export const SHELL_OUTPUT_HARD_LIMIT_LABEL = '16 MiB'
export const SHELL_OUTPUT_LIMIT_NOTICE =
  '\n[Output too large; remaining live output omitted while the command continues.]\n'

export interface CommandResult {
  /** The output, then the error text. */
  text: string
  exitCode: number
}

/** Reads the result of the shell and Python REPL tools. Sessions of older versions have no `exit_code`. */
export function commandResult(value: unknown): CommandResult | undefined {
  if (!isRecord(value)) return undefined
  const { output, error, exit_code: exitCode = 0, ...others } = value
  if (typeof output !== 'string' || typeof error !== 'string' || typeof exitCode !== 'number') return undefined
  if (Object.keys(others).length > 0) return undefined
  return { text: [output, error].map(trimBlankLines).filter(Boolean).join('\n'), exitCode }
}

const COMMAND_RESULT_JSON = /(?:^|\n)(\{"output": ?"[^\n]*"exit_code": ?-?\d+\})$/u

/**
 * Finds a command result that is the last line of a text. Agents in Python send every result as JSON text, and the error
 * of a command that ran out of time or was stopped ends with what the command had written.
 */
export function splitCommandResult(text: string): { before: string; result: CommandResult } | undefined {
  const match = COMMAND_RESULT_JSON.exec(text)
  if (!match) return undefined
  try {
    const result = commandResult(JSON.parse(match[1]!))
    // Escape sequences are plain letters in JSON, so they only come out now.
    return (
      result && { before: text.slice(0, match.index), result: { ...result, text: sanitizeTerminalText(result.text) } }
    )
  } catch {
    return undefined
  }
}

export function limitShellOutputChunk(
  chunk: string,
  retainedBytes: number,
  limitBytes = SHELL_OUTPUT_LIMIT_BYTES
): { text: string; bytes: number; truncated: boolean } {
  const remainingBytes = Math.max(0, limitBytes - retainedBytes)
  const chunkBytes = Buffer.byteLength(chunk)
  if (chunkBytes <= remainingBytes) {
    return { text: chunk, bytes: chunkBytes, truncated: false }
  }

  let bytes = 0
  let end = 0
  for (const character of chunk) {
    const characterBytes = Buffer.byteLength(character)
    if (bytes + characterBytes > remainingBytes) {
      break
    }
    bytes += characterBytes
    end += character.length
  }
  return { text: chunk.slice(0, end), bytes, truncated: true }
}

export function shellOutputSummary(outputBytes: number, path: string, preview: string): string {
  return (
    `Output too large (${formatShellOutputSize(outputBytes)}). Full output saved to: ${path}\n\n` +
    `Preview (first ${SHELL_OUTPUT_PREVIEW_LABEL}):\n${preview}`
  )
}

export function shellOutputHardLimitSummary(path: string, preview: string): string {
  return (
    `Output exceeded the ${SHELL_OUTPUT_HARD_LIMIT_LABEL} emergency limit and the command was stopped. ` +
    `Partial output saved to: ${path}\n\nPreview (first ${SHELL_OUTPUT_PREVIEW_LABEL}):\n${preview}`
  )
}

function formatShellOutputSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`
  }
  return `${bytes} B`
}
