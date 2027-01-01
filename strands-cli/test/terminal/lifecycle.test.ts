import { systemOpenCommand } from '../../src/terminal/open-url.js'
import { ChildProcess, spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { newlineKeyLabel, resetKeyboardSupport } from '../../src/terminal/keyboard.js'
import {
  copyTerminalText,
  enterAlternateScreen,
  pauseMouseReporting,
  saveTerminalTitle,
  setTerminalMouseMotion,
  setTerminalTabTitle,
  setTerminalTitle,
} from '../../src/terminal/terminal.js'

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}))

const platform = process.platform

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform })
  vi.mocked(spawn).mockReset()
  vi.restoreAllMocks()
})

describe('terminal lifecycle', () => {
  // Mouse reporting is off in Apple's Terminal, so these tests pin a terminal that sends SGR reports.
  beforeEach(() => vi.stubEnv('TERM_PROGRAM', 'ghostty'))
  afterEach(() => vi.unstubAllEnvs())

  it('sets a sanitized single-line title and restores the saved title once', () => {
    const writes: string[] = []
    const output = { isTTY: true, write: (value: string) => writes.push(value) }
    const restore = saveTerminalTitle(output)
    setTerminalTitle('  Release\nplanning\u0007\u001b]2;injected\u0007  ', output)
    restore()
    restore()
    expect(writes).toEqual(['\u001b[22;0t', '\u001b]2;Release planning\u0007', '\u001b[23;0t'])
  })

  it('names the terminal tab with a sanitized single-line title', () => {
    const writes: string[] = []
    const output = { isTTY: true, write: (value: string) => writes.push(value) }
    setTerminalTabTitle(' strands\ndev\u0007\u001b]1;injected\u0007 ', output)
    setTerminalTabTitle('strands dev', { isTTY: false, write: (value: string) => writes.push(value) })
    expect(writes).toEqual(['\u001b]1;strands dev\u0007'])
  })

  it('does not write title controls to redirected output', () => {
    const write = vi.fn()
    const output = { isTTY: false, write }
    const restore = saveTerminalTitle(output)
    setTerminalTitle('Release planning', output)
    restore()
    expect(write).not.toHaveBeenCalled()
  })

  it('enters and leaves the alternate screen with one mouse-reporting lifecycle', () => {
    const writes: string[] = []
    const leave = enterAlternateScreen({ write: (value) => writes.push(value) })
    leave()
    leave()
    expect(writes).toHaveLength(2)
    expect(writes[0]).toContain('?1049h')
    expect(writes[0]).toContain('?1002h')
    expect(writes[0]).not.toContain('?1003h')
    expect(writes[0]).toContain('?1006h')
    expect(writes[1]).toContain('?1049l')
    expect(writes[1]).toContain('?1002l')
    expect(writes[1]).toContain('?1003l')
    expect(writes[1]).toContain('?1006l')
    expect(writes[1]).toContain('?25h')
  })

  it('leaves the keyboard and the line wrapping to other programs as they were', () => {
    resetKeyboardSupport()
    onTestFinished(resetKeyboardSupport)
    let written = ''
    // The second visit is the return from an editor.
    for (let visit = 1; visit <= 2; visit++) {
      enterAlternateScreen({ write: (value: string) => (written += value) })()
      const screens = written.split('\u001b[?1049h').slice(1)
      expect(screens).toHaveLength(visit)
      // Each screen has a keyboard protocol of its own.
      expect(screens.at(-1)).toMatch(/\[>5u.*\[<u.*\[\?1049l.*\[\?7h/su)
    }
  })

  it.each([
    ['a terminal that does not say what it is', {}, 'Ctrl+J'],
    ['WezTerm', { TERM_PROGRAM: 'WezTerm' }, 'Shift+Enter'],
    ['xterm', { XTERM_VERSION: 'XTerm(394)' }, 'Shift+Enter'],
    ['tmux started from xterm', { XTERM_VERSION: 'XTerm(394)', TMUX: '/tmp/tmux,1,0' }, 'Ctrl+J'],
  ])('asks %s for Shift+Enter in the older form too', (_terminal, environment, key) => {
    resetKeyboardSupport()
    onTestFinished(resetKeyboardSupport)
    onTestFinished(() => void vi.unstubAllEnvs())
    for (const name of ['TERM_PROGRAM', 'TMUX', 'XTERM_VERSION']) vi.stubEnv(name, undefined)
    for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value)
    let written = ''
    const leave = enterAlternateScreen({ write: (value: string) => (written += value) })
    // The reset keeps a terminal that takes the request for a text style from underlining everything.
    expect(written).toContain('\u001b[>4;1m\u001b[m')
    expect(newlineKeyLabel()).toBe(key)
    leave()
    expect(written).toContain('\u001b[>4m\u001b[m')
  })

  it('enables all-motion reporting only for hoverable surfaces', () => {
    const writes: string[] = []
    const output = { write: (value: string) => writes.push(value) }

    setTerminalMouseMotion(true, output)
    setTerminalMouseMotion(false, output)

    expect(writes).toEqual(['\u001b[?1002l\u001b[?1003h\u001b[?1006h', '\u001b[?1003l\u001b[?1002h\u001b[?1006h'])
  })

  it('shouldStopMouseReportsUntilResumedWhenMouseReportingIsPaused', () => {
    const writes: string[] = []

    const resume = pauseMouseReporting({ write: (value) => writes.push(value) })
    resume()

    expect(writes).toEqual(['\u001b[?1003l\u001b[?1002l', '\u001b[?1003l\u001b[?1002h\u001b[?1006h'])
  })
})

describe('terminal clipboard', () => {
  it('copies text through OSC 52', async () => {
    const writes: string[] = []

    await expect(copyTerminalText('hello\nworld', { write: (value) => writes.push(value) })).resolves.toBe(true)

    expect(writes).toEqual([`\u001b]52;c;${Buffer.from('hello\nworld').toString('base64')}\u001b\\`])
    expect(spawn).not.toHaveBeenCalled()
  })

  it('does not copy empty text', async () => {
    const write = vi.fn()

    await expect(copyTerminalText('', { write })).resolves.toBe(false)

    expect(write).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('returns false when terminal output fails', async () => {
    const write = (): never => {
      throw new Error('Output closed')
    }

    await expect(copyTerminalText('hello', { write })).resolves.toBe(false)
  })

  describe('macOS clipboard', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'darwin' })
    })

    // A denied copy must not reject: https://github.com/strands-agents/harness-sdk/issues/4958
    it('returns false when spawning pbcopy throws', async () => {
      vi.mocked(spawn).mockImplementationOnce(() => {
        throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' })
      })

      await expect(copyTerminalText('hello', { isTTY: true, write: vi.fn() })).resolves.toBe(false)
    })

    it.each([
      ['successful copy', 'close', 0, true],
      ['failed copy', 'close', 1, false],
      ['spawn error', 'error', new Error('spawn EACCES'), false],
      ['stdin error', 'stdin', new Error('write EPIPE'), false],
    ])('handles %s', async (_name, event, value, expected) => {
      const stdin = new PassThrough()
      const clipboard = Object.assign(new ChildProcess(), { stdin })
      vi.mocked(spawn).mockReturnValueOnce(clipboard)

      const result = copyTerminalText('hello', { isTTY: true, write: vi.fn() })
      if (event === 'stdin') {
        stdin.emit('error', value)
      } else {
        clipboard.emit(event, value)
      }

      await expect(result).resolves.toBe(expected)
      expect(spawn).toHaveBeenCalledWith('pbcopy', { stdio: ['pipe', 'ignore', 'ignore'] })
      expect(stdin.read()?.toString()).toBe('hello')
    })

    it('returns false when writing to pbcopy throws', async () => {
      const stdin = new PassThrough()
      const clipboard = Object.assign(new ChildProcess(), { stdin })
      vi.mocked(spawn).mockReturnValueOnce(clipboard)
      vi.spyOn(stdin, 'end').mockImplementationOnce(() => {
        throw new Error('stdin closed')
      })

      await expect(copyTerminalText('hello', { isTTY: true, write: vi.fn() })).resolves.toBe(false)
    })
  })
})

describe('/strands', () => {
  it('uses the platform browser command without shell interpolation', () => {
    const url = "https://strandsagents.com/?q=a&b='value'"

    expect(systemOpenCommand('darwin', url)).toEqual({ command: 'open', args: [url] })
    expect(systemOpenCommand('linux', url)).toEqual({ command: 'xdg-open', args: [url] })
    expect(systemOpenCommand('win32', url)).toEqual({
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:STRANDS_CLI_OPEN_TARGET'],
      env: { STRANDS_CLI_OPEN_TARGET: url },
    })
  })
})
