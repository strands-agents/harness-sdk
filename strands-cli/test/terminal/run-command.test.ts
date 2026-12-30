import { execFileSync, spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const MODULE = resolve(import.meta.dirname, '../../src/terminal/run-command.ts')
const SCRIPT = `
import { runTerminalCommand } from ${JSON.stringify(MODULE)}
process.on('SIGINT', () => process.stdout.write('[interrupted]'))
await runTerminalCommand(JSON.parse(process.argv[1]))
process.stdout.write('[returned ' + process.listenerCount('SIGINT') + ']')
`

/** Run `command` as the chat does, in a process whose terminal is a pipe. */
function run(command: readonly string[]) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', SCRIPT, JSON.stringify(command)],
    {
      cwd: resolve(import.meta.dirname, '../..'),
      detached: true,
      stdio: ['pipe', 'pipe', 'inherit'],
    }
  )
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  const closed = new Promise<void>((done) => child.once('close', () => done()))
  const until = async (text: string): Promise<void> => {
    while (!output.includes(text)) await new Promise((next) => child.stdout.once('data', next))
  }
  return { child, closed, until, output: () => output }
}

describe.skipIf(process.platform === 'win32')('a command in the terminal', () => {
  it('is shown, runs with its arguments as they are, and returns when it worked', async () => {
    const { closed, output } = run(['printf', '<%s>', 'two words', '$HOME; false'])
    await closed
    expect(output()).toBe('\n$ printf <%s> two words $HOME; false\n\n<two words><$HOME; false>[returned 1]')
  })

  it('ends with Ctrl+C without interrupting the chat', async () => {
    const { child, closed, until, output } = run(['sh', '-c', 'echo waiting; exec sleep 30'])
    await until('waiting')
    execFileSync('kill', ['-INT', `-${child.pid}`])
    await closed
    expect(output()).toContain('[returned 1]')
    expect(output()).not.toContain('[interrupted]')
  })
})
