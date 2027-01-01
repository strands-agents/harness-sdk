import { spawn } from 'node:child_process'
import { fstatSync, writeSync } from 'node:fs'
import { POP_KEYBOARD_PROTOCOL, popKeyboardProtocol, pushKeyboardProtocol } from './keyboard.js'
import { oneLine } from './text.js'

// Some terminals draw an emoji wider than Ink counts, and a row that then wraps would push down all rows below it.
const DISABLE_AUTOWRAP = '\u001b[?7l'
const ENABLE_AUTOWRAP = '\u001b[?7h'
const ENTER_ALTERNATE_SCREEN = `\u001b[?1049h${DISABLE_AUTOWRAP}\u001b[2J\u001b[H`
const RESET_KITTY_KEYBOARD = POP_KEYBOARD_PROTOCOL.repeat(16)
// Without the SGR format, a report ends in plain characters that are typed into the message.
const SGR_MOUSE_FORMAT = '\u001b[?1006h'
const ENABLE_MOUSE = `\u001b[?1002h${SGR_MOUSE_FORMAT}`
const ENABLE_MOUSE_MOTION = `\u001b[?1002l\u001b[?1003h${SGR_MOUSE_FORMAT}`
const ENABLE_MOUSE_CLICKS = `\u001b[?1003l\u001b[?1002h${SGR_MOUSE_FORMAT}`
const PAUSE_MOUSE_REPORTING = '\u001b[?1003l\u001b[?1002l'
const DISABLE_MOUSE = '\u001b[?1006l\u001b[?1003l\u001b[?1002l'
const LEAVE_ALTERNATE_SCREEN = `${DISABLE_MOUSE}\u001b[?25h\u001b[?1049l${ENABLE_AUTOWRAP}\u001b[?25h`
const SYNCHRONIZED_OUTPUT_START = '\u001b[?2026h'
const SYNCHRONIZED_OUTPUT_END = '\u001b[?2026l'
const SAVE_CURSOR = '\u001b7'
const RESTORE_CURSOR = '\u001b8'
const CURSOR_HOME = '\u001b[H'
const HIDE_CURSOR = '\u001b[?25l'
const SHOW_CURSOR = '\u001b[?25h'
const HOME_AND_ERASE_DOWN = '\u001b[1;1H\u001b[J'

export interface TerminalOutput {
  isTTY?: boolean
  fd?: number
  write(value: string): unknown
}

export function setTerminalTitle(title: string, output: TerminalOutput = process.stdout): void {
  if (!output.isTTY) return
  const text = oneLine(title) || 'Strands'
  output.write(`\u001b]2;${text}\u0007`)
}

/** Names the terminal tab (the icon name), which a shell otherwise leaves as the command it ran. */
export function setTerminalTabTitle(title: string, output: TerminalOutput = process.stdout): void {
  if (!output.isTTY) return
  const text = oneLine(title) || 'strands'
  output.write(`\u001b]1;${text}\u0007`)
}

export function saveTerminalTitle(output: TerminalOutput = process.stdout): () => void {
  let saved = output.isTTY === true
  if (saved) output.write('\u001b[22;0t')
  return (): void => {
    if (!saved) return
    saved = false
    writeTerminalReset(output, '\u001b[23;0t')
  }
}

// Apple's Terminal renders OSC 8 markers as literal text instead of a hyperlink.
export function hyperlinkEscapes(url: string): { open: string; close: string } | undefined {
  if (process.env.TERM_PROGRAM === 'Apple_Terminal') {
    return undefined
  }
  return { open: `\u001b]8;;${url}\u0007`, close: '\u001b]8;;\u0007' }
}

/**
 * Apple's Terminal ignores SGR mouse encoding (`?1006`) and sends legacy X10 reports (`ESC [ M` and three raw bytes).
 * Ink ends the escape sequence at `M` and hands the three bytes on as typed text, so each move or click would type
 * characters into the composer. Mouse reporting stays off there.
 */
export function supportsSgrMouse(): boolean {
  return process.env.TERM_PROGRAM !== 'Apple_Terminal'
}

let appleTerminalReplied = false
const glyphListeners = new Set<() => void>()

/** Reports changes to `blockGlyphsLeaveGaps`, since the terminal can answer after the first frame. */
export function subscribeBlockGlyphs(listener: () => void): () => void {
  glyphListeners.add(listener)
  return () => glyphListeners.delete(listener)
}

/** Records whether the terminal's own reply named Apple's Terminal, which SSH does not tell through the environment. */
export function setAppleTerminalReplied(replied: boolean): void {
  if (replied === appleTerminalReplied) return
  appleTerminalReplied = replied
  for (const listener of glyphListeners) listener()
}

/** Apple's Terminal draws block glyphs short of the cell top, so glyphs in neighboring rows do not touch. */
export function blockGlyphsLeaveGaps(): boolean {
  return appleTerminalReplied || process.env.TERM_PROGRAM === 'Apple_Terminal'
}

/** Apple's Terminal reads 24-bit colors since macOS 26, whose builds are numbered above macOS 15's 455. */
export function supportsTrueColor(): boolean {
  const { TERM_PROGRAM, TERM_PROGRAM_VERSION, COLORTERM } = process.env
  return (
    TERM_PROGRAM !== 'Apple_Terminal' ||
    COLORTERM === 'truecolor' ||
    Number.parseInt(TERM_PROGRAM_VERSION ?? '', 10) > 455
  )
}

export function enterAlternateScreen(output: TerminalOutput = process.stdout): () => void {
  let active = true
  output.write(
    `${RESET_KITTY_KEYBOARD}${ENTER_ALTERNATE_SCREEN}${pushKeyboardProtocol()}${supportsSgrMouse() ? ENABLE_MOUSE : ''}`
  )

  return (): void => {
    if (!active) {
      return
    }
    active = false
    // Each screen has its own keyboard protocol stack, so the pop comes before the switch back.
    writeTerminalReset(output, `${popKeyboardProtocol()}${LEAVE_ALTERNATE_SCREEN}`)
  }
}

function writeTerminalReset(output: TerminalOutput, value: string): void {
  // Windows TTY writes are asynchronous; exit handlers cannot wait for them.
  if (output.isTTY && typeof output.fd === 'number') writeSync(output.fd, value)
  else output.write(value)
}

/** @internal */
export function restoreTerminalModes(output: TerminalOutput = process.stdout): void {
  if (!output.isTTY) return
  writeTerminalReset(output, `${SYNCHRONIZED_OUTPUT_END}${DISABLE_MOUSE}\u001b[?2004l\u001b[?2031l\u001b[?25h`)
}

export function setTerminalMouseMotion(enabled: boolean, output: TerminalOutput = process.stdout): void {
  if (!supportsSgrMouse()) return
  output.write(enabled ? ENABLE_MOUSE_MOTION : ENABLE_MOUSE_CLICKS)
}

export const pauseMouseReporting = (output: TerminalOutput = process.stdout): (() => void) => {
  if (!supportsSgrMouse()) return (): void => {}
  output.write(PAUSE_MOUSE_REPORTING)
  return (): void => {
    output.write(ENABLE_MOUSE_CLICKS)
  }
}

export async function copyTerminalText(text: string, output: TerminalOutput = process.stdout): Promise<boolean> {
  if (!text) {
    return false
  }
  try {
    output.write(`\u001b]52;c;${Buffer.from(text).toString('base64')}\u001b\\`)
    if (process.platform !== 'darwin' || !output.isTTY) {
      return true
    }
    return await new Promise<boolean>((resolve) => {
      const clipboard = spawn('pbcopy', { stdio: ['pipe', 'ignore', 'ignore'] })
      clipboard.once('error', () => resolve(false))
      clipboard.once('close', (code) => resolve(code === 0))
      clipboard.stdin.once('error', () => resolve(false))
      clipboard.stdin.end(text)
    })
  } catch {
    return false
  }
}

interface CursorPosition {
  x: number
  y: number
}

const inputCursors = new WeakMap<NodeJS.WritableStream, (position: CursorPosition | undefined) => void>()

/** Rests the cursor where text is edited, because terminals draw unfinished input method text at the cursor. */
export function setInputCursor(position: CursorPosition | undefined, output: NodeJS.WritableStream): void {
  inputCursors.get(output)?.(position)
}

export function createInkOutputs(
  output: NodeJS.WriteStream,
  errorOutput: NodeJS.WriteStream,
  alternateScreen: boolean
): { stdout: NodeJS.WriteStream; stderr: NodeJS.WriteStream } {
  const parkCursor = alternateScreen && output.isTTY
  // Apple Terminal leaves stale frames when it receives DEC synchronized-output markers.
  const stripSynchronization = process.env.TERM_PROGRAM === 'Apple_Terminal'
  if (!parkCursor && !stripSynchronization) return { stdout: output, stderr: errorOutput }

  let cursorSaved = false
  let restingPosition = CURSOR_HOME
  let drawing = false
  const wrap = (stream: NodeJS.WriteStream): NodeJS.WriteStream =>
    new Proxy(stream, {
      get(target, property): unknown {
        if (property === 'write') {
          return (chunk: unknown, ...args: unknown[]): unknown => {
            if (typeof chunk === 'string') {
              let text = chunk
              if (stripSynchronization) {
                text = text.replaceAll(SYNCHRONIZED_OUTPUT_START, '').replaceAll(SYNCHRONIZED_OUTPUT_END, '')
              }
              if (parkCursor && text && text !== SYNCHRONIZED_OUTPUT_START && text !== SYNCHRONIZED_OUTPUT_END) {
                // Ink hides the cursor to draw, or on Windows clears the screen for each full frame,
                // and shows the cursor before another program such as an editor takes over.
                drawing =
                  text === HIDE_CURSOR || text.startsWith(HOME_AND_ERASE_DOWN) || (drawing && text !== SHOW_CURSOR)
                // The cursor rests on the prompt caret, where terminals draw unfinished input method text.
                // Near the bottom row, a height shrink can briefly scroll the screen before the next repaint.
                // Both streams must resume from the last write to their shared terminal.
                text = `${cursorSaved ? RESTORE_CURSOR : ''}${text}${SAVE_CURSOR}${restingPosition}`
                cursorSaved = true
              }
              chunk = text
            }
            return Reflect.apply(target.write, target, [chunk, ...args])
          }
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  const stdout = wrap(output)
  inputCursors.set(stdout, (position) => {
    const next = position ? `\u001b[${position.y + 1};${position.x + 1}H` : CURSOR_HOME
    // Every proxied write already ends at the resting position, so an unchanged one needs no write.
    if (next === restingPosition) return
    restingPosition = next
    if (drawing) output.write(restingPosition)
  })
  const stderr =
    parkCursor && shareTerminal(output, errorOutput)
      ? errorOutput === output
        ? stdout
        : wrap(errorOutput)
      : errorOutput
  return { stdout, stderr }
}

function shareTerminal(output: NodeJS.WriteStream, errorOutput: NodeJS.WriteStream): boolean {
  if (output === errorOutput) return true
  if (!output.isTTY || !errorOutput.isTTY) return false
  const stdoutFd = 'fd' in output ? output.fd : undefined
  const stderrFd = 'fd' in errorOutput ? errorOutput.fd : undefined
  if (typeof stdoutFd !== 'number' || typeof stderrFd !== 'number') return false
  try {
    const stdout = fstatSync(stdoutFd)
    const stderr = fstatSync(stderrFd)
    return (
      stdout.isCharacterDevice() &&
      stderr.isCharacterDevice() &&
      stdout.dev === stderr.dev &&
      stdout.ino === stderr.ino &&
      stdout.rdev === stderr.rdev
    )
  } catch {
    return false
  }
}

// Shows the command, and keeps its output on screen until the user has read why it failed.
const SCRIPT = `
printf '\\n$ %s\\n\\n' "$*"
"$@" && exit
printf '\\nThat did not work (exit status %s). Press Enter to go back to Strands. ' "$?"
read -r _
`

/** Run a command in the terminal, which must be free for it: the user sees its output and answers its questions. */
export async function runTerminalCommand(command: readonly string[]): Promise<void> {
  const restoreInterrupts = holdInterrupts()
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/bin/sh', ['-c', SCRIPT, 'sh', ...command], { stdio: 'inherit' })
      child.once('error', reject)
      child.once('close', () => resolve())
    })
  } finally {
    restoreInterrupts()
  }
}

/** Ctrl+C reaches every program in the terminal. While a command has it, it must end only that command. */
function holdInterrupts(): () => void {
  const listeners = process.rawListeners('SIGINT') as NodeJS.SignalsListener[]
  const ignore = (): void => {}
  process.removeAllListeners('SIGINT')
  process.on('SIGINT', ignore)
  return (): void => {
    process.off('SIGINT', ignore)
    for (const listener of listeners) process.on('SIGINT', listener)
  }
}
