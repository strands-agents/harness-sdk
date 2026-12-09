import { describe, it, expect, vi } from 'vitest'
import {
  makeBash,
  makeShell,
  ShellTimeoutError,
  ShellExecutionError,
  SANDBOX_SHELL_DESCRIPTION,
  SANDBOX_SHELL_STDIO_DESCRIPTION,
  type MakeShellOptions,
  type ShellOutput,
} from '../index.js'
import { BashTimeoutError, BashSessionError } from '../../bash/types.js'
import { Agent, TextBlock, ToolResultBlock, type ToolContext } from '../../../index.js'
import { createMockAgent } from '../../../__fixtures__/agent-helpers.js'
import { MockMessageModel } from '../../../__fixtures__/mock-message-model.js'
import { TestSandbox } from '../../../__fixtures__/test-sandbox.node.js'
import type { ExecuteOptions } from '../../../sandbox/base.js'
import type { ExecutionResult } from '../../../sandbox/types.js'
import { SandboxAbortError } from '../../../sandbox/errors.js'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

describe.skipIf(process.platform === 'win32')('makeShell', () => {
  const createContext = (sandbox?: TestSandbox): ToolContext => {
    const agent = createMockAgent(sandbox ? { extra: { sandbox } } : undefined)
    return {
      toolUse: { name: 'shell', toolUseId: 'test-id', input: {} },
      agent,
      invocationState: {},
      cancelSignal: agent.cancelSignal,
      interrupt: () => {
        throw new Error('interrupt not available in mock context')
      },
    }
  }

  const createSandboxShell = (
    options?: MakeShellOptions
  ): {
    sandboxShell: ReturnType<typeof makeShell>
    context: ToolContext
    sandbox: TestSandbox
  } => {
    const sandbox = new TestSandbox(mkdtempSync(join(tmpdir(), 'shell-sandbox-test-')))
    return { sandboxShell: makeShell(sandbox, options), context: createContext(sandbox), sandbox }
  }

  it('executes command via sandbox', async () => {
    const { sandboxShell, context } = createSandboxShell()
    const result = await sandboxShell.invoke({ command: 'echo "hello sandbox"' }, context)

    expect((result as ShellOutput).output).toContain('hello sandbox')
    expect((result as ShellOutput).error).toBe('')
    expect((result as ShellOutput).exit_code).toBe(0)
  })

  it('reports a non-zero exit code', async () => {
    const { sandboxShell, context } = createSandboxShell()
    const result = await sandboxShell.invoke({ command: 'exit 42' }, context)

    expect((result as ShellOutput).exit_code).toBe(42)
  })

  it('captures stderr via sandbox', async () => {
    const { sandboxShell, context } = createSandboxShell()
    const result = await sandboxShell.invoke({ command: 'echo "oops" >&2' }, context)

    expect((result as ShellOutput).error).toContain('oops')
    expect((result as ShellOutput).exit_code).toBe(0)
  })

  it('does not persist state between calls (stateless)', async () => {
    const { sandboxShell, context } = createSandboxShell()
    await sandboxShell.invoke({ command: 'export MY_VAR=hello' }, context)
    const result = await sandboxShell.invoke({ command: 'echo "${MY_VAR:-empty}"' }, context)

    expect((result as ShellOutput).output.trim()).toBe('empty')
  })

  it('respects timeout', async () => {
    const { sandboxShell, context } = createSandboxShell()
    await expect(sandboxShell.invoke({ command: 'sleep 10', timeout: 0.1 }, context)).rejects.toThrow()
  })

  describe('cancellation', () => {
    it.each([
      ['bound', undefined],
      ['bound', 7],
      ['agent', undefined],
      ['agent', 7],
    ] as const)('forwards the execution-scoped signal to the %s sandbox with timeout %s', async (binding, timeout) => {
      const { sandboxShell, context, sandbox } = createSandboxShell()
      const shell = binding === 'bound' ? sandboxShell : makeShell()
      const controller = new AbortController()
      const execute = vi.spyOn(sandbox, 'execute').mockResolvedValue({
        type: 'executionResult',
        stdout: 'done',
        stderr: '',
        exitCode: 0,
        outputFiles: [],
      })
      const result = await shell.invoke(
        { command: 'test-command', timeout },
        {
          ...context,
          cancelSignal: controller.signal,
        }
      )

      expect(controller.signal).not.toBe(context.agent.cancelSignal)
      expect(execute).toHaveBeenCalledExactlyOnceWith('test-command', {
        timeout: timeout ?? 120,
        signal: controller.signal,
      })
      expect(result).toEqual({ output: 'done', error: '', exit_code: 0 })
    })

    it('rejects pre-aborted work without executing a command', async () => {
      const { sandboxShell, context, sandbox } = createSandboxShell()
      const controller = new AbortController()
      controller.abort(new Error('caller cancellation'))
      const execute = vi.spyOn(sandbox, 'execute').mockResolvedValue({
        type: 'executionResult',
        stdout: '',
        stderr: '',
        exitCode: 0,
        outputFiles: [],
      })

      const error = await sandboxShell
        .invoke({ command: 'must-not-run' }, { ...context, cancelSignal: controller.signal })
        .catch((e) => e)
      expect(error).toBeInstanceOf(SandboxAbortError)
      // Same shape as a call aborted mid-run, so the model sees one result format for cancellation.
      const partial = { output: '', error: '', exit_code: 130 }
      expect(error.message).toBe(`Execution aborted\n${JSON.stringify(partial)}`)
      expect(execute).not.toHaveBeenCalled()
    })
  })

  it('throws ShellTimeoutError on timeout', async () => {
    const { sandboxShell, context } = createSandboxShell()
    await expect(sandboxShell.invoke({ command: 'sleep 10', timeout: 0.1 }, context)).rejects.toThrow(ShellTimeoutError)
  })

  it('timeout error carries the partial output with the same field names as a success result', async () => {
    const { sandboxShell, context } = createSandboxShell()
    const error = await sandboxShell
      .invoke({ command: 'echo partial; echo warn >&2; sleep 5', timeout: 0.3 }, context)
      .catch((e) => e)

    expect(error).toBeInstanceOf(ShellTimeoutError)
    expect(error.partial).toStrictEqual({ output: 'partial\n', error: 'warn\n', exit_code: 124 })
    expect(error.message).toBe(`Execution timed out after 0.3 seconds\n${JSON.stringify(error.partial)}`)
  })

  it('timeout surfaces as a failed tool result that still includes the partial output', async () => {
    const { sandboxShell, context } = createSandboxShell()
    const toolContext = {
      ...context,
      toolUse: { name: 'shell', toolUseId: 'test-id', input: { command: 'echo partial; sleep 5', timeout: 0.3 } },
    }
    const generator = sandboxShell.stream(toolContext)
    let next = await generator.next()
    while (!next.done) next = await generator.next()

    const result = next.value
    expect(result.status).toBe('error')
    const text = (result.content[0] as { text: string }).text
    expect(text).toMatch(/^Error: Execution timed out after 0.3 seconds\n/)
    expect(JSON.parse(text.split('\n')[1]!)).toStrictEqual({ output: 'partial\n', error: '', exit_code: 124 })
  })

  it('stops the command when the tool call is cancelled', async () => {
    const { sandboxShell, context } = createSandboxShell()
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 300)

    const error = await sandboxShell
      .invoke({ command: 'echo partial; echo warn >&2; sleep 60' }, { ...context, cancelSignal: controller.signal })
      .catch((e) => e)

    // SandboxAbortError, not ShellExecutionError: cancellation is not a shell failure.
    expect(error).toBeInstanceOf(SandboxAbortError)
    const partial = { output: 'partial\n', error: 'warn\n', exit_code: 130 }
    expect(error.message).toBe(`Execution aborted\n${JSON.stringify(partial)}`)
  })

  it('agent.cancel() stops a running command', async () => {
    const { sandboxShell } = createSandboxShell()
    const toolUse = { type: 'toolUseBlock' as const, name: 'shell', toolUseId: 't1', input: { command: 'sleep 60' } }
    const agent = new Agent({ model: new MockMessageModel().addTurn(toolUse), tools: [sandboxShell], printer: false })
    setTimeout(() => agent.cancel(), 300)

    const result = await agent.invoke('go')

    expect(result.stopReason).toBe('cancelled')
    const partial = JSON.stringify({ output: '', error: '', exit_code: 130 })
    expect(agent.messages[2]!.content).toEqual([
      new ToolResultBlock({
        toolUseId: 't1',
        status: 'error',
        content: [new TextBlock(`Error: Execution aborted\n${partial}`)],
        error: expect.any(SandboxAbortError),
      }),
    ])
  })

  it('timeout error still matches the pre-rename BashTimeoutError', async () => {
    const { sandboxShell, context } = createSandboxShell()
    await expect(sandboxShell.invoke({ command: 'sleep 10', timeout: 0.1 }, context)).rejects.toThrow(BashTimeoutError)
  })

  it('ShellTimeoutError.partial keeps the default ShellOutput typing', () => {
    const err = new ShellTimeoutError('timed out', { output: 'a', error: '', exit_code: 124 })
    const output: string = err.partial!.output
    expect(output).toBe('a')
  })

  it('ShellExecutionError still matches the pre-rename BashSessionError', () => {
    expect(new ShellExecutionError('boom')).toBeInstanceOf(BashSessionError)
  })

  describe('defaultTimeout', () => {
    class RecordingSandbox extends TestSandbox {
      timeouts: (number | undefined)[] = []

      override execute(command: string, options?: ExecuteOptions): Promise<ExecutionResult> {
        this.timeouts.push(options?.timeout)
        return super.execute(command, options)
      }
    }

    it.each([
      [{}, 120],
      [{ defaultTimeout: 300 }, 300],
    ])('shows the model the default in the schema (%o)', (options, expected) => {
      const schema = makeShell(options).toolSpec.inputSchema as {
        properties: Record<string, unknown>
        required: string[]
      }
      expect(schema.required).toEqual(['command'])
      expect(schema.properties.timeout).toEqual({
        type: 'number',
        exclusiveMinimum: 0,
        default: expected,
        description: 'Optional per-execution timeout in seconds.',
      })
    })

    it('reaches the sandbox when the model omits timeout', async () => {
      const sandbox = new RecordingSandbox(mkdtempSync(join(tmpdir(), 'shell-sandbox-test-')))
      await makeShell(sandbox, { defaultTimeout: 300 }).invoke({ command: 'true' }, createContext())
      expect(sandbox.timeouts).toEqual([300])
    })

    it('loses to an explicit timeout from the model', async () => {
      const sandbox = new RecordingSandbox(mkdtempSync(join(tmpdir(), 'shell-sandbox-test-')))
      await makeShell(sandbox, { defaultTimeout: 300 }).invoke({ command: 'true', timeout: 7 }, createContext())
      expect(sandbox.timeouts).toEqual([7])
    })

    // Infinity would reach setTimeout, which clamps the overflow to 1 ms and times out every call.
    it.each([0, -1, Infinity, NaN])('rejects a non-positive or non-finite default (%s) at construction', (value) => {
      expect(() => makeShell({ defaultTimeout: value })).toThrow('defaultTimeout must be a positive finite number')
    })
  })

  describe('resultKeys', () => {
    // Pins the result that existing callers read: the opt-in must not change it.
    it.each([[{}], [{ resultKeys: 'outputError' as const }]])(
      'keeps output, error, and exit_code by default (%o)',
      async (options) => {
        const { sandboxShell, context } = createSandboxShell(options)
        const result = await sandboxShell.invoke({ command: 'echo out; echo warn >&2; exit 3' }, context)

        expect(result).toStrictEqual({ output: 'out\n', error: 'warn\n', exit_code: 3 })
        expect(sandboxShell.description).toBe(SANDBOX_SHELL_DESCRIPTION)
      }
    )

    it.each([
      ['echo out', { stdout: 'out\n', stderr: '', exit_code: 0 }],
      ['echo out; echo warn >&2; exit 3', { stdout: 'out\n', stderr: 'warn\n', exit_code: 3 }],
    ])("'stdoutStderr' returns stdout, stderr, and exit_code (%s)", async (command, expected) => {
      const { sandboxShell, context } = createSandboxShell({ resultKeys: 'stdoutStderr' })

      expect(await sandboxShell.invoke({ command }, context)).toStrictEqual(expected)
    })

    it("'stdoutStderr' keeps large output on both streams apart", async () => {
      const { sandboxShell, context } = createSandboxShell({ resultKeys: 'stdoutStderr' })
      const command = "head -c 300000 /dev/zero | tr '\\0' o; head -c 200000 /dev/zero | tr '\\0' e >&2"

      const result = await sandboxShell.invoke({ command }, context)

      expect(result).toStrictEqual({ stdout: 'o'.repeat(300000), stderr: 'e'.repeat(200000), exit_code: 0 })
    })

    it("'stdoutStderr' puts the timeout partial on partialStdio and in the message", async () => {
      const { sandboxShell, context } = createSandboxShell({ resultKeys: 'stdoutStderr' })
      const error = await sandboxShell
        .invoke({ command: 'echo partial; echo warn >&2; sleep 5', timeout: 0.3 }, context)
        .catch((e) => e)

      expect(error).toBeInstanceOf(ShellTimeoutError)
      expect(error.partialStdio).toStrictEqual({ stdout: 'partial\n', stderr: 'warn\n', exit_code: 124 })
      expect(error.partial).toBeUndefined()
      expect(error.message).toBe(`Execution timed out after 0.3 seconds\n${JSON.stringify(error.partialStdio)}`)
    })

    it('the default keys leave partialStdio unset on a timeout', async () => {
      const { sandboxShell, context } = createSandboxShell()
      const error = await sandboxShell
        .invoke({ command: 'echo partial; sleep 5', timeout: 0.3 }, context)
        .catch((e) => e)

      expect(error.partial).toStrictEqual({ output: 'partial\n', error: '', exit_code: 124 })
      expect(error.partialStdio).toBeUndefined()
    })

    it("'stdoutStderr' uses the same keys for the partial output of a cancelled call", async () => {
      const { sandboxShell, context } = createSandboxShell({ resultKeys: 'stdoutStderr' })
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 300)

      const error = await sandboxShell
        .invoke({ command: 'echo partial; echo warn >&2; sleep 60' }, { ...context, cancelSignal: controller.signal })
        .catch((e) => e)

      expect(error).toBeInstanceOf(SandboxAbortError)
      const partial = { stdout: 'partial\n', stderr: 'warn\n', exit_code: 130 }
      expect(error.message).toBe(`Execution aborted\n${JSON.stringify(partial)}`)
    })

    // 'stdout_stderr' is the Python spelling: it must fail loudly here instead of falling back to the default keys.
    it.each(['stdout', 'stdout_stderr', 'output_error'])('rejects an unknown resultKeys value (%s)', (value) => {
      expect(() => makeShell({ resultKeys: value } as unknown as MakeShellOptions)).toThrow(
        `resultKeys must be 'outputError' or 'stdoutStderr', got '${value}'`
      )
    })

    it('defaults the description to match the keys; an explicit description wins', () => {
      expect(makeShell({ resultKeys: 'stdoutStderr' }).description).toBe(SANDBOX_SHELL_STDIO_DESCRIPTION)
      expect(makeShell({ resultKeys: 'stdoutStderr', description: 'custom' }).description).toBe('custom')
    })
  })
})

describe('deprecated makeBash alias', () => {
  // Consumers key registries, hooks, and defaults lists on the runtime name, so an
  // alias that returned a tool named 'shell' would still break them.
  it('keeps the pre-rename tool name', () => {
    expect(makeBash().name).toBe('bash')
  })

  it('matches makeShell apart from the name', () => {
    expect(makeBash().toolSpec).toEqual({ ...makeShell().toolSpec, name: 'bash' })
  })

  it('an explicit name still wins', () => {
    expect(makeBash({ name: 'sandbox_bash' }).name).toBe('sandbox_bash')
  })

  it('forwards resultKeys', () => {
    expect(makeBash({ resultKeys: 'stdoutStderr' }).description).toBe(SANDBOX_SHELL_STDIO_DESCRIPTION)
  })
})

describe('pre-rename bash import path (kept until v2.0.0)', () => {
  // The bash barrel re-exports the shell names so imports written before the
  // rename keep working. Nothing else exercises that path, so assert it here.
  it('still exposes every shell name', async () => {
    const barrel = await import('../../bash/index.js')
    expect(barrel.makeShell).toBe(makeShell)
    expect(barrel.makeBash).toBe(makeBash)
    expect(barrel.ShellTimeoutError).toBe(ShellTimeoutError)
    expect(barrel.ShellExecutionError).toBe(ShellExecutionError)
    expect(barrel.SANDBOX_SHELL_DESCRIPTION).toBeDefined()
    expect(barrel.SANDBOX_BASH_DESCRIPTION).toBe(barrel.SANDBOX_SHELL_DESCRIPTION)
  })
})
