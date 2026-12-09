/**
 * Sandbox-bound shell tool factory.
 *
 * Lives apart from the bash tool so sandbox implementations can import it
 * without pulling in Node dependencies (child_process, Buffer).
 *
 * The command runs in whichever shell the sandbox provides -- `sh` for the Docker
 * and local environments, the remote login shell over SSH -- so it must not rely
 * on shell-specific syntax.
 */

import { tool } from '../../tools/tool-factory.js'
import { z } from 'zod'
import { SandboxAbortError, SandboxTimeoutError } from '../../sandbox/errors.js'
import { Sandbox } from '../../sandbox/base.js'
import {
  ShellTimeoutError,
  ShellExecutionError,
  SANDBOX_SHELL_DESCRIPTION,
  SANDBOX_SHELL_STDIO_DESCRIPTION,
  type ShellOutput,
  type ShellResultKeys,
  type ShellStdioOutput,
} from './types.js'

const DEFAULT_TIMEOUT = 120

export interface MakeShellOptions {
  name?: string
  description?: string
  inputSchema?: z.ZodType
  /** Timeout in seconds used when the model omits `timeout`. Defaults to 120. */
  defaultTimeout?: number
  /**
   * `'output_error'` (default) returns `{ output, error, exit_code }`; `'stdout_stderr'` returns
   * `{ stdout, stderr, exit_code }`. Also picks the default description.
   */
  resultKeys?: ShellResultKeys
}

/**
 * Create a sandbox shell tool. If a sandbox is passed, it's bound at creation time.
 * Otherwise, the tool reads from `context.agent.sandbox` at call time.
 * Used by sandbox implementations in `getTools()` and by users who want a customized shell tool.
 */
function resolveShellArgs(
  sandboxOrOptions?: Sandbox | MakeShellOptions,
  maybeOptions?: MakeShellOptions
): { boundSandbox: Sandbox | undefined; options: MakeShellOptions } {
  const boundSandbox = sandboxOrOptions instanceof Sandbox ? sandboxOrOptions : undefined
  const options = sandboxOrOptions instanceof Sandbox || maybeOptions ? (maybeOptions ?? {}) : (sandboxOrOptions ?? {})
  return { boundSandbox, options }
}

/** The typed timeout error: the partial output on the field for its key names, and as JSON in the message. */
function toTimeoutError(err: SandboxTimeoutError, stdio: boolean): ShellTimeoutError {
  if (stdio) {
    const partial: ShellStdioOutput = { stdout: err.stdout, stderr: err.stderr, exit_code: 124 }
    return new ShellTimeoutError(`${err.message}\n${JSON.stringify(partial)}`, undefined, partial)
  }
  const partial: ShellOutput = { output: err.stdout, error: err.stderr, exit_code: 124 }
  return new ShellTimeoutError(`${err.message}\n${JSON.stringify(partial)}`, partial)
}

export function makeShell(options?: MakeShellOptions): ReturnType<typeof tool>
export function makeShell(sandbox: Sandbox | undefined, options?: MakeShellOptions): ReturnType<typeof tool>
export function makeShell(
  sandboxOrOptions?: Sandbox | MakeShellOptions,
  maybeOptions?: MakeShellOptions
): ReturnType<typeof tool> {
  const { boundSandbox, options } = resolveShellArgs(sandboxOrOptions, maybeOptions)
  const defaultTimeout = options.defaultTimeout ?? DEFAULT_TIMEOUT
  if (!Number.isFinite(defaultTimeout) || defaultTimeout <= 0) {
    throw new Error(`defaultTimeout must be a positive finite number, got ${defaultTimeout}`)
  }
  const sandboxShellInputSchema = z.object({
    command: z.string().describe('The shell command to execute.'),
    // .meta rather than .default: .default would mark timeout as required in the JSON schema.
    timeout: z
      .number()
      .positive()
      .optional()
      .meta({ default: defaultTimeout, description: 'Optional per-execution timeout in seconds.' }),
  })
  if (options.resultKeys !== undefined && !['output_error', 'stdout_stderr'].includes(options.resultKeys)) {
    throw new Error(`resultKeys must be 'output_error' or 'stdout_stderr', got '${String(options.resultKeys)}'`)
  }
  const stdio = options.resultKeys === 'stdout_stderr'
  const toResult = (stdout: string, stderr: string, exitCode: number): ShellOutput | ShellStdioOutput =>
    stdio ? { stdout, stderr, exit_code: exitCode } : { output: stdout, error: stderr, exit_code: exitCode }

  return tool({
    name: options.name ?? 'shell',
    description: options.description ?? (stdio ? SANDBOX_SHELL_STDIO_DESCRIPTION : SANDBOX_SHELL_DESCRIPTION),
    inputSchema: (options.inputSchema ?? sandboxShellInputSchema) as typeof sandboxShellInputSchema,
    callback: async (input, context) => {
      if (!context) {
        throw new Error('Tool context is required for shell operations')
      }
      const sandbox = boundSandbox ?? context.agent.sandbox
      try {
        if (context.cancelSignal.aborted) throw new SandboxAbortError()
        const result = await sandbox.execute(input.command, {
          timeout: input.timeout ?? defaultTimeout,
          signal: context.cancelSignal,
        })
        return toResult(result.stdout, result.stderr, result.exitCode)
      } catch (err) {
        if (err instanceof SandboxAbortError) {
          // Not a shell failure: rethrown unwrapped, with the partial output appended. 130 is the interrupt convention.
          const partial = toResult(err.stdout, err.stderr, 130)
          err.message = `${err.message}\n${JSON.stringify(partial)}`
          throw err
        }
        // Shell* extends Bash* so pre-rename catch clauses keep matching.
        if (err instanceof SandboxTimeoutError) {
          // Thrown errors reach the model as `Error: <message>`, so the partial output rides in the message.
          // 124 is the timeout(1) convention for a command killed by its time limit.
          throw toTimeoutError(err, stdio)
        }
        throw new ShellExecutionError((err as Error).message)
      }
    },
  })
}

/**
 * @deprecated makeBash is deprecated and will be removed in v2.0.0. Use makeShell instead. The tool
 * routes commands through the sandbox, which runs sh or the remote login shell rather than bash
 * specifically.
 *
 * Defaults the tool name to `'bash'` so callers keyed on the pre-rename name (hooks, prompts,
 * tool lists) keep working until the alias is removed.
 */
export function makeBash(options?: MakeShellOptions): ReturnType<typeof tool>
export function makeBash(sandbox: Sandbox | undefined, options?: MakeShellOptions): ReturnType<typeof tool>
export function makeBash(
  sandboxOrOptions?: Sandbox | MakeShellOptions,
  maybeOptions?: MakeShellOptions
): ReturnType<typeof tool> {
  const { boundSandbox, options } = resolveShellArgs(sandboxOrOptions, maybeOptions)
  return makeShell(boundSandbox, { ...options, name: options.name ?? 'bash' })
}

/**
 * @deprecated MakeBashOptions is deprecated and will be removed in v2.0.0. Use MakeShellOptions instead.
 */
export type MakeBashOptions = MakeShellOptions
