import { spawn } from 'node:child_process'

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
