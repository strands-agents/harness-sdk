/**
 * Spawn a process and stream its stdout/stderr as an async generator.
 */

import { spawn, type ChildProcess } from 'child_process'
import { SandboxAbortError, SandboxTimeoutError } from './errors.js'
import type { ExecutionResult, StreamChunk } from './types.js'

const SIGNAL_CODES: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGABRT: 6,
  SIGKILL: 9,
  SIGSEGV: 11,
  SIGPIPE: 13,
  SIGTERM: 15,
}

/**
 * Options for {@link streamProcess}.
 */
export interface StreamProcessOptions {
  /** Maximum execution time in seconds. */
  timeout?: number | undefined
  /** Abort signal to cancel execution. */
  signal?: AbortSignal | undefined
  /** Custom error message when the spawned binary is not found (ENOENT). */
  enoentMessage?: string | undefined
  /** Working directory for the child. */
  cwd?: string | undefined
  /** Environment for the child (replaces, not merges). */
  env?: Record<string, string | undefined> | undefined
  /** Written to the child's stdin, which is then closed. Without it stdin is empty: a read sees end of file. */
  input?: string | undefined
}

/**
 * Spawn a command and stream its stdout/stderr, yielding the final result.
 *
 * Bridges Node.js event emitters to an async generator. Chunks are
 * yielded incrementally as the process produces output. The final
 * yield is an ExecutionResult with the exit code and complete output.
 *
 * All listeners are attached synchronously before any await to prevent
 * missed events from fast-completing processes.
 *
 * @param command - The binary to spawn.
 * @param args - Arguments to pass to the binary.
 * @param options - Timeout, abort signal, and ENOENT handling options.
 * @returns An async generator yielding StreamChunks followed by a final ExecutionResult.
 */
export async function* streamProcess(
  command: string,
  args: string[],
  options?: StreamProcessOptions
): AsyncGenerator<StreamChunk | ExecutionResult, void, undefined> {
  if (options?.signal?.aborted) throw new SandboxAbortError()
  const proc = spawn(command, args, {
    // Own process group on POSIX, so abort and timeout reach the command's children, not only `sh -c`.
    detached: process.platform !== 'win32',
    stdio: [options?.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    ...(options?.cwd !== undefined && { cwd: options.cwd }),
    ...(options?.env !== undefined && { env: options.env }),
  })
  if (options?.input !== undefined) {
    // A missing binary surfaces through the 'error' event below; EPIPE here would only duplicate it.
    proc.stdin?.on('error', () => {})
    proc.stdin?.end(options.input)
  }
  // Decode with a StringDecoder that holds partial multibyte bytes across chunk
  // boundaries, so a UTF-8 sequence split across two pipe reads is not decoded
  // as two invalid halves.
  proc.stdout?.setEncoding('utf8')
  proc.stderr?.setEncoding('utf8')
  const chunks: StreamChunk[] = []
  let stdout = ''
  let stderr = ''
  let done = false
  let terminating = false
  let exitCode = 0
  let error: Error | undefined
  let enoent = false
  let resolveWait: (() => void) | undefined
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined

  const wake = (): void => {
    if (resolveWait) {
      resolveWait()
      resolveWait = undefined
    }
  }

  // SIGTERM now, SIGKILL a second later. The timer outlives the generator, so a command that ignores SIGTERM still dies.
  const killTree = (): void => {
    signalTree(proc, 'SIGTERM')
    setTimeout(() => {
      if (!done) signalTree(proc, 'SIGKILL')
    }, 1000).unref()
  }

  const terminate = (reason: Error): void => {
    if (terminating || done) return
    terminating = true
    error = reason
    killTree()
    wake()
  }

  proc.stdout?.on('data', (data) => {
    const text = String(data)
    stdout += text
    chunks.push({ type: 'streamChunk', data: text, streamType: 'stdout' })
    wake()
  })

  proc.stderr?.on('data', (data) => {
    const text = String(data)
    stderr += text
    chunks.push({ type: 'streamChunk', data: text, streamType: 'stderr' })
    wake()
  })

  proc.on('close', (code, signal) => {
    if (!done) {
      if (code !== null) {
        exitCode = code
      } else if (signal) {
        exitCode = 128 + (SIGNAL_CODES[signal] ?? 1)
      } else {
        exitCode = 1
      }
      done = true
      wake()
    }
  })

  proc.on('error', (err) => {
    if (!done) {
      if (options?.enoentMessage && 'code' in err && err.code === 'ENOENT') {
        enoent = true
      } else {
        error = err
      }
      done = true
      wake()
    }
  })

  const onAbort = (): void => terminate(new SandboxAbortError(stdout, stderr))

  options?.signal?.addEventListener('abort', onAbort, { once: true })

  if (options?.timeout !== undefined) {
    timeoutHandle = setTimeout(() => {
      terminate(new SandboxTimeoutError(options.timeout!, stdout, stderr))
    }, options.timeout * 1000)
  }

  try {
    while (true) {
      if (chunks.length > 0) {
        const batch = chunks.splice(0, chunks.length)
        for (const chunk of batch) {
          yield chunk
        }
      }

      if (done || terminating) break

      await new Promise<void>((resolve) => {
        resolveWait = resolve
        setTimeout(resolve, 50)
      })
    }

    if (enoent) {
      yield {
        type: 'executionResult',
        exitCode: 127,
        stdout: '',
        stderr: options!.enoentMessage!,
        outputFiles: [],
      } satisfies ExecutionResult
      return
    }

    if (error) throw error

    yield {
      type: 'executionResult',
      exitCode,
      stdout,
      stderr,
      outputFiles: [],
    } satisfies ExecutionResult
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
    if (options?.signal) options.signal.removeEventListener('abort', onAbort)
    if (!done && !terminating) killTree()
  }
}

/** Signal the child's process group on POSIX; Windows has no process groups, so only the child. */
function signalTree(proc: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  // No pid means the spawn failed. `proc.kill` could then signal this process's own group.
  if (proc.pid === undefined) return
  if (process.platform === 'win32') {
    proc.kill(signal)
    return
  }
  try {
    process.kill(-proc.pid, signal)
  } catch {
    // The group has already exited.
  }
}
