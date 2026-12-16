/**
 * `programmatic_tool_caller`: let the agent orchestrate its other tools with Python code.
 *
 * The model calls this tool with a `code` string; the code runs in a Monty sandbox
 * (https://github.com/pydantic/monty) with every other registered tool exposed as an `async`
 * function, so the model can chain, loop over, filter, and parallelize tool calls in a single turn
 * instead of one tool call per model round-trip. Only text the code passes to `print()` is returned
 * to the model; a tool's return value stays in the code's local scope unless printed, which keeps
 * large intermediate payloads out of context.
 *
 * Security posture: Monty is a Python interpreter written in Rust that performs no host operations
 * itself. It has no network, FFI, or process access, and it hands filesystem and environment calls to
 * the host, which refuses them because this tool mounts no directory and installs no OS handler.
 * Memory/time/recursion limits are enforced by the VM. The only way out of the sandbox is the tool
 * functions handed in here, so the sandbox reaches exactly what the agent's own tools reach. Under
 * Node the interpreter runs in a separate worker process (native addon) or, where the addon cannot
 * load, in a worker thread as WebAssembly; the language-level sandbox holds either way. For an OS
 * boundary around the *tools*, run the agent under a Docker/SSH sandbox.
 *
 * Inner tool calls run through the agent's tool executor, like a model-issued call: `beforeToolCall`
 * hooks, tool middleware, the tool, `afterToolCall` hooks and retry. So `interventions` gate them: a
 * denied call raises a catchable `RuntimeError` in the code, and a call that needs interactive approval
 * is refused the same way, since a call made from code cannot prompt.
 */

import { z } from 'zod'
import { assertTimerDelay } from '../../background-tasks/timer.js'
import { Agent } from '../../agent/agent.js'
import { InterruptError } from '../../interrupt.js'
import { logger } from '../../logging/logger.js'
import { tool } from '../../tools/tool-factory.js'
import type { Tool, ToolContext } from '../../tools/tool.js'
import type { LocalAgent } from '../../types/agent.js'
import type { InterruptParams } from '../../types/interrupt.js'
import type { JSONValue } from '../../types/json.js'
import type { ToolResultBlock } from '../../types/messages.js'

type MontyModule = typeof import('@pydantic/monty')

// Enforced by the Monty VM. Duration counts interpreter time only (the clock pauses while a tool
// call is in flight), so it bounds runaway guest code without penalizing slow tools; the wall clock
// is bounded separately by `timeout`. Suspensions are host round trips: a tool call costs one and
// `asyncio.gather` adds more, so this is roughly 500 to 1,000 tool calls per run.
/** @internal Exported for tests, which lower the duration to exercise the limit quickly. */
export const LIMITS = { maxFeedDurationSecs: 60, maxMemory: 256 * 1024 * 1024, maxSuspensions: 1_000 }

/**
 * Inner tool calls in flight at once per run: `asyncio.gather` over a big list must not fan out
 * unbounded against the same agent (a model turn is naturally bounded by its handful of tool_use blocks).
 *
 * @internal
 */
export const MAX_CONCURRENT_TOOL_CALLS = 10

// Every caller made by this module; none is ever exposed to another's code (no nested runs).
const INSTANCES = new WeakSet<Tool>()

const USER_CODE_FILENAME = '<programmatic_tool_caller>'

// Cap on the text returned to the model; a runaway `print` should not blow up the context window.
const MAX_OUTPUT_CHARS = 200_000

// Wall-clock ceilings in milliseconds: a whole run, tool calls included, and one tool call within it.
// Long enough for the code to drive subagents and other slow tools.
const DEFAULT_TIMEOUT = 3_600_000
const DEFAULT_TOOL_TIMEOUT = 1_800_000

const PY_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

// The sandbox limits stated here hold across this package's Monty dependency range; re-check them when it moves.
export const DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION =
  "Execute Python code that orchestrates the agent's other tools, each exposed as an async function " +
  'taking keyword arguments -- always `await` them, e.g. `result = await read(path="/etc/hosts")`. ' +
  'Top-level `await` works, so no `async def main()` or `asyncio.run(...)` is needed. Nothing is ' +
  'pre-imported: write `import asyncio`, `import json`, `import re` (or any other module) before using it. ' +
  'A tool call returns the result value itself, never a `{status, content}` envelope, so do not index ' +
  "`['content']`: a result that is structured content or JSON text (an object or array) arrives parsed, " +
  'as a dict/list; anything else arrives as a str. A tool that fails or exceeds its time limit raises ' +
  'RuntimeError, which you can catch. ' +
  "Only text sent to `print()` is returned to you: a tool's return value stays in the code's local " +
  'scope unless you print it. The run is also time-limited; if it is cut off you get back only what ' +
  'was printed so far, so print results as you go. A tool whose name is not a valid Python identifier (for example ' +
  '`fetch-url` or `ns.fetch`) is also available with those characters replaced by underscores ' +
  '(`fetch_url`, `ns_fetch`). The code runs in a sandboxed Python subset: `asyncio`, `json`, `re`, ' +
  '`math`, `datetime`, `collections`, `itertools`, `functools`, `dataclasses`, `typing`, `base64` ' +
  "are importable; filesystem, network, and subprocess access are not available -- use the agent's " +
  'tools for those; other standard-library modules may be missing (for example `difflib`, `string`, ' +
  '`heapq`). Generators (`yield`), class inheritance, and `del` are not supported. `asyncio.gather` ' +
  'takes positional arguments only (no `return_exceptions`; catch errors inside each coroutine instead), ' +
  'and `re` has no `subn`. Use this ' +
  'to chain, loop over, filter, or parallelize tool calls in a single turn instead of one tool call ' +
  'per model round-trip, keeping large intermediate results out of the conversation.'

/** Data of the tool stream events the tool emits while the code runs: output as the code prints it. */
export interface ProgrammaticToolCallerPrintEvent {
  type: 'print'
  /** The printed text, newlines included. */
  text: string
}

/** Options for {@link makeProgrammaticToolCaller}. */
export interface MakeProgrammaticToolCallerOptions {
  /**
   * Registry names of the tools to expose to the code. Defaults to every other registered tool.
   * No programmatic tool caller is ever exposed, this one or another instance, even if named here.
   */
  allowedTools?: string[]
  /** Tool name. Defaults to `'programmatic_tool_caller'`. */
  name?: string
  /** Tool description shown to the model. */
  description?: string
  /**
   * Wall-clock ceiling for a run, tool calls included, in milliseconds. Pass `Infinity` for no limit.
   * The code's own compute time is bounded separately by the sandbox.
   *
   * @defaultValue 3_600_000 (60 minutes)
   */
  timeout?: number
  /**
   * Wall-clock ceiling for one tool call made by the code, in milliseconds. Pass `Infinity` for no
   * limit. A call that exceeds it raises a `RuntimeError` the code can catch. The tool's cancel signal
   * fires, but a tool that ignores it may still finish.
   *
   * @defaultValue 1_800_000 (30 minutes)
   */
  toolTimeout?: number
}

let montyRuntime: Promise<MontyModule> | undefined
// The WebAssembly build delivers prints only when the code awaits a tool or ends.
let printsAtToolCallsOnly = false

/**
 * The Monty runtime: the native addon when it loads, else the bundled WebAssembly build, which runs
 * the interpreter in a worker thread (same language-level sandbox, slower).
 */
function loadMonty(): Promise<MontyModule> {
  montyRuntime ??= import('@pydantic/monty').then(
    (monty) => monty,
    async (cause: unknown) => {
      let monty: MontyModule
      try {
        monty = (await import('@pydantic/monty/wasm')) as unknown as MontyModule
      } catch {
        throw new Error(
          "programmatic_tool_caller requires the '@pydantic/monty' package. " +
            'Install it with: npm install @pydantic/monty@^1.6.0',
          { cause }
        )
      }
      logger.warn(
        `error=<${errorMessage(cause)}> | native monty addon did not load, falling back to the webassembly build`
      )
      printsAtToolCallsOnly = true
      return monty
    }
  )
  return montyRuntime
}

/** Raise an error the sandbox sees as a Python exception of the given type. */
function guestError(type: string, message: string, cause?: unknown): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause })
  error.name = type
  return error
}

function extractText(content: readonly unknown[]): string {
  const parts: string[] = []
  for (const block of content) {
    const b = block as { text?: unknown; json?: unknown }
    if (typeof b.text === 'string') {
      parts.push(b.text)
    } else if (b.json !== undefined) {
      parts.push(JSON.stringify(b.json))
    }
  }
  return parts.join('\n')
}

/**
 * The value the code receives for a tool result: structured data (an MCP `structuredContent`, a lone
 * `json` block, or a lone text block that is a JSON object/array) as data so the code can index into
 * it, otherwise the `text` blocks joined.
 */
function unwrapResult(result: ToolResultBlock): unknown {
  const structured = (result as { structuredContent?: unknown }).structuredContent
  if (structured !== undefined && structured !== null) {
    return structured
  }
  const blocks = result.content as readonly { json?: unknown }[]
  if (blocks.length === 1 && blocks[0]!.json !== undefined) {
    return blocks[0]!.json
  }
  const text = extractText(result.content)
  if (blocks.length === 1 && (text.startsWith('{') || text.startsWith('['))) {
    try {
      return JSON.parse(text)
    } catch {
      // not JSON after all; hand back the text
    }
  }
  return text
}

class ToolTimedOut extends Error {}

/** A fixed pool of slots; `acquire` waits for one and resolves with the function that hands it on. */
class Semaphore {
  private readonly waiters: (() => void)[] = []
  private free: number

  constructor(size: number) {
    this.free = size
  }

  async acquire(): Promise<() => void> {
    if (this.free === 0) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    } else {
      this.free--
    }
    let released = false
    return () => {
      if (released) {
        return
      }
      released = true
      const next = this.waiters.shift()
      if (next) {
        next()
      } else {
        this.free++
      }
    }
  }
}

/** One run's inner calls: the slots they share, and the tool name of each call the code has not seen end. */
class Run {
  readonly slots = new Semaphore(MAX_CONCURRENT_TOOL_CALLS)
  readonly calls = new Map<object, string>()
}

/**
 * Wrap a tool as a host function for the sandbox. Python keyword arguments arrive as one object,
 * which is the tool's input; positional arguments are rejected with a hint. Runs the call the way the
 * executor would (`beforeToolCall` hooks, then the tool, then `afterToolCall` hooks); an error result is
 * raised as a `RuntimeError` in the code.
 */
function makeToolFunction(
  agent: LocalAgent,
  toolName: string,
  parent: ToolContext,
  signal: AbortSignal,
  run: Run,
  toolTimeout: number
): (...args: unknown[]) => Promise<unknown> {
  const toolFunction = async (...args: unknown[]): Promise<unknown> => {
    const [input = {}] = args
    if (args.length > 1 || typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw guestError('TypeError', `${toolName}() takes keyword arguments only, e.g. ${toolName}(key=value)`)
    }
    const call = {}
    run.calls.set(call, toolName)
    try {
      const release = await run.slots.acquire()
      return await callTool(agent, toolName, parent, signal, input as JSONValue, toolTimeout, release)
    } finally {
      run.calls.delete(call)
    }
  }
  // The sandbox looks a function passed around as a value up again by its name.
  return Object.defineProperty(toolFunction, 'name', { value: toolName })
}

async function callTool(
  agent: LocalAgent,
  toolName: string,
  parent: ToolContext,
  signal: AbortSignal,
  input: JSONValue,
  toolTimeout: number,
  release: () => void
): Promise<unknown> {
  // A cancelled run makes no further real tool calls (writes, shell, MCP) behind the model's back.
  if (signal.aborted) {
    release()
    throw guestError('RuntimeError', 'programmatic_tool_caller was cancelled; no further tool calls are made.')
  }
  let result: ToolResultBlock
  try {
    result = await withToolTimeout(signal, toolTimeout, (callSignal) => {
      const running = runInnerCall(agent, toolName, parent, callSignal, input)
      // The slot stays taken until the tool settles, even when the code stopped waiting at the timeout.
      void running.then(release, release)
      return running
    })
  } catch (error) {
    if (error instanceof ToolTimedOut) {
      throw guestError(
        'RuntimeError',
        `Tool '${toolName}' timed out after ${toolTimeout / 1000} seconds; it may still be running.`
      )
    }
    if (error instanceof InterruptError) {
      throw guestError(
        'RuntimeError',
        `Tool '${toolName}' needs approval, which programmatic_tool_caller cannot prompt for; ` +
          'call it as a normal tool call instead.'
      )
    }
    throw guestError('RuntimeError', `Failed to execute tool '${toolName}': ${errorMessage(error)}`, error)
  }
  if (result.status === 'error') {
    throw guestError('RuntimeError', `Tool '${toolName}' error: ${extractText(result.content) || 'Unknown error'}`)
  }
  return unwrapResult(result)
}

/**
 * Run `call` with a signal that aborts when `parent` does or when `timeout` elapses. On the latter the
 * call is abandoned and this rejects with `ToolTimedOut`; a tool that ignores its cancel signal keeps
 * running in the background, since a promise cannot be preempted.
 */
async function withToolTimeout<T>(
  parent: AbortSignal,
  timeout: number,
  call: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new globalThis.AbortController()
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined
  const forwardCancel = (): void => {
    globalThis.clearTimeout(timer)
    controller.abort()
  }
  parent.addEventListener('abort', forwardCancel, { once: true })
  const expired = new Promise<never>((_, reject) => {
    if (timeout !== Infinity) {
      timer = globalThis.setTimeout(() => {
        controller.abort()
        reject(new ToolTimedOut())
      }, timeout)
    }
  })
  const running = call(controller.signal)
  // Abandoned on timeout; swallow the late rejection.
  running.catch(() => {})
  try {
    return await Promise.race([running, expired])
  } finally {
    globalThis.clearTimeout(timer)
    parent.removeEventListener('abort', forwardCancel)
  }
}

/**
 * One inner call, run through the agent's tool executor. An interrupt (a request for approval) that has
 * no answer yet refuses the call, since nothing can prompt from here.
 */
async function runInnerCall(
  agent: LocalAgent,
  toolName: string,
  parent: ToolContext,
  signal: AbortSignal,
  input: JSONValue
): Promise<ToolResultBlock> {
  if (!(agent instanceof Agent)) {
    throw new Error(`Cannot reach the agent's tool executor to run '${toolName}'; refusing to run it ungated.`)
  }
  return agent._executeToolCall(
    { toolUseId: `ptc_${globalThis.crypto.randomUUID()}`, name: toolName, input },
    {
      // A copy, so an inner call cannot change the parent's invocation state.
      invocationState: { ...parent.invocationState },
      cancelSignal: signal,
      ...(parent.invocationContext && { invocationContext: parent.invocationContext }),
      interrupt: <T>(params: InterruptParams): T => {
        if (Object.hasOwn(params, 'response') && params.response !== undefined) {
          return params.response as T
        }
        throw new Error(
          `needs approval (${params.reason ?? params.name}), which programmatic_tool_caller cannot prompt for; ` +
            'call it as a normal tool call instead.'
        )
      },
    }
  )
}

/**
 * The set of tools to expose to the code: every registered tool that is not a programmatic tool caller
 * (not this one, not another instance -- two callers exposing each other would recurse).
 */
function resolveAvailableTools(agent: LocalAgent, allowedTools: string[] | undefined): string[] {
  const tools = agent.toolRegistry.list()
  const others = tools.filter((t) => !INSTANCES.has(t)).map((t) => t.name)
  if (!allowedTools) {
    return others
  }
  // A name may be registered after the caller is created, so an unknown one is ignored rather than rejected.
  const dropped = allowedTools.filter((name) => !tools.some((t) => t.name === name))
  if (dropped.length > 0) {
    logger.debug(`dropped=<${dropped.sort().join(', ')}> | allowedTools entries are not registered and were ignored`)
  }
  return others.filter((name) => allowedTools.includes(name))
}

/**
 * The host functions handed to the sandbox: one per tool, plus an alias for each tool whose name is
 * not a valid identifier (MCP servers commonly use `-` or `.`): every non-identifier character
 * becomes `_`. An alias that would shadow a real tool name or another tool's alias is dropped rather
 * than guessed. The functions share one pool of concurrency slots per run.
 */
function buildExternalLookup(
  available: string[],
  agent: LocalAgent,
  parent: ToolContext,
  signal: AbortSignal,
  run: Run,
  toolTimeout: number
): Record<string, unknown> {
  const lookup: Record<string, unknown> = {}
  for (const name of available) {
    lookup[name] = makeToolFunction(agent, name, parent, signal, run, toolTimeout)
  }

  const aliases = new Map<string, string>()
  const ambiguous = new Set<string>()
  for (const name of [...available].sort()) {
    if (PY_IDENTIFIER.test(name)) {
      continue
    }
    const alias = name.replace(/[^A-Za-z0-9_]/g, '_')
    if (!PY_IDENTIFIER.test(alias) || available.includes(alias)) {
      continue
    }
    if (aliases.has(alias)) {
      ambiguous.add(alias)
      continue
    }
    aliases.set(alias, name)
  }
  for (const alias of ambiguous) {
    aliases.delete(alias)
    logger.warn(`alias=<${alias}> | multiple tools normalize to this name, no alias injected`)
  }
  for (const [alias, name] of aliases) {
    lookup[alias] = lookup[name]
  }

  return lookup
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Collects the code's `print()` output, capped at `MAX_OUTPUT_CHARS`.
 *
 * @internal Exported for tests.
 */
export class Output {
  readonly chunks: string[] = []
  private size = 0
  private takenChunks = 0
  private takenChars = 0
  private wake: (() => void) | undefined

  write(_stream: 'stdout' | 'stderr', text: string): void {
    // Buffer one char past the cap so `cap` still sees that the output overflowed.
    const room = MAX_OUTPUT_CHARS + 1 - this.size
    if (room > 0) {
      const kept = text.slice(0, room)
      this.chunks.push(kept)
      this.size += kept.length
      this.wake?.()
    }
  }

  /** What was printed since the last call, stopping at the cap. */
  take(): string {
    const text = this.chunks
      .slice(this.takenChunks)
      .join('')
      .slice(0, MAX_OUTPUT_CHARS - this.takenChars)
    this.takenChunks = this.chunks.length
    this.takenChars += text.length
    return text
  }

  /** Resolves when more output is buffered. Only the latest promise is kept. */
  nextWrite(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = resolve
    })
  }

  text(): string {
    return cap(this.chunks.join(''))
  }

  /**
   * The error message, preceded by whatever the code printed before failing. Both share the cap (a
   * traceback can carry a huge exception message): the error keeps at least half, the output the rest.
   */
  withError(message: string): string {
    const raw = this.chunks.join('')
    const messageLimit = Math.max(MAX_OUTPUT_CHARS - raw.length, MAX_OUTPUT_CHARS / 2)
    const capped = cap(message, messageLimit)
    const printed = cap(raw, MAX_OUTPUT_CHARS - Math.min(capped.length, messageLimit))
    return printed ? `${printed}\n\n${capped}` : capped
  }
}

function cap(raw: string, limit = MAX_OUTPUT_CHARS): string {
  if (raw.length <= limit) {
    return raw.trim()
  }
  return `${raw.slice(0, limit).trim()}\n[output truncated at ${limit} characters]`
}

/** Why {@link withDeadline} stopped waiting for a run that has not ended. */
class RunAbandoned extends Error {
  constructor(readonly reason: 'cancel' | 'timeout') {
    super(reason)
  }
}

/**
 * Await `run` until it settles, `timeout` elapses, or `cancelSignal` fires. Rejects with
 * {@link RunAbandoned} on the latter two; the caller then abandons the run.
 */
function withDeadline<T>(run: Promise<T>, timeout: number, cancelSignal: AbortSignal | undefined): Promise<T> {
  const cleanup = new globalThis.AbortController()
  return new Promise<T>((resolve, reject) => {
    if (cancelSignal?.aborted) {
      reject(new RunAbandoned('cancel'))
      return
    }
    cancelSignal?.addEventListener('abort', () => reject(new RunAbandoned('cancel')), {
      once: true,
      signal: cleanup.signal,
    })
    if (timeout !== Infinity) {
      const timer = globalThis.setTimeout(() => reject(new RunAbandoned('timeout')), timeout)
      cleanup.signal.addEventListener('abort', () => globalThis.clearTimeout(timer), { once: true })
    }
    run.then(resolve, reject)
  }).finally(() => cleanup.abort())
}

/**
 * Yield the output as the code prints it, until `run` settles.
 *
 * @internal Exported for tests.
 */
export async function* streamPrints(
  output: Output,
  run: Promise<unknown>
): AsyncGenerator<ProgrammaticToolCallerPrintEvent, void, undefined> {
  let settled = false
  const done = run.then(
    () => void (settled = true),
    () => void (settled = true)
  )
  while (true) {
    const finished = settled
    const text = output.take()
    if (text) {
      yield { type: 'print', text }
    } else if (finished) {
      return
    } else {
      await Promise.race([done, output.nextWrite()])
    }
  }
}

/** The error the tool reports for a failed run: what the code printed, then what went wrong. */
function describeRunError(
  error: unknown,
  monty: MontyModule,
  output: Output,
  timeout: number,
  computing: boolean
): unknown {
  if (error instanceof RunAbandoned) {
    const reason =
      error.reason === 'cancel' ? 'Execution cancelled.' : `Execution error: timed out after ${timeout / 1000} seconds.`
    const lost = printsAtToolCallsOnly && computing ? ' Output printed since the last tool call may be missing.' : ''
    return new Error(output.withError(reason + lost), { cause: error })
  }
  if (error instanceof monty.MontySyntaxError) {
    return new Error(cap(`Syntax error:\n${error.display('traceback')}`), { cause: error })
  }
  if (error instanceof monty.MontyRuntimeError) {
    return new Error(output.withError(`Execution error:\n${error.display('traceback')}`), { cause: error })
  }
  if (error instanceof monty.MontyError) {
    return new Error(output.withError(`Execution error: ${error.message}`), { cause: error })
  }
  return error
}

/** Run the code until it ends, times out, or `controller` aborts; resolves with the printed output. */
async function runCode(
  code: string,
  context: ToolContext,
  output: Output,
  controller: AbortController,
  options: { allowedTools: string[] | undefined; timeout: number; toolTimeout: number }
): Promise<string> {
  const available = resolveAvailableTools(context.agent, options.allowedTools)
  const inner = new Run()
  const externalLookup = buildExternalLookup(
    available,
    context.agent,
    context,
    controller.signal,
    inner,
    options.toolTimeout
  )

  if (controller.signal.aborted) {
    throw new Error('Execution cancelled.')
  }
  const monty = await loadMonty()
  const pool = await monty.Monty.create()
  let session: Awaited<ReturnType<typeof pool.checkout>>
  try {
    session = await pool.checkout({ scriptName: USER_CODE_FILENAME, limits: LIMITS })
  } catch (error) {
    await pool.close()
    throw error
  }
  let abandoned = false
  let unfinished: string[]
  try {
    if (controller.signal.aborted) {
      throw new RunAbandoned('cancel')
    }
    const run = session.feedRun(code, {
      externalLookup,
      printCallback: (stream, text) => output.write(stream, text),
    })
    // On timeout/cancel the run is abandoned; swallow the late rejection.
    run.catch(() => {})
    await withDeadline(run, options.timeout, controller.signal)
    unfinished = [...new Set(inner.calls.values())].sort()
  } catch (error) {
    abandoned = error instanceof RunAbandoned
    // A run awaiting a tool has delivered its prints; one cut off while computing may not have.
    throw describeRunError(error, monty, output, options.timeout, inner.calls.size === 0)
  } finally {
    // Calls still queued or in flight must not outlive the run.
    controller.abort()
    // A session closes only once its feed ends, and code that is computing cannot be interrupted, so an
    // abandoned run is closed in the background: the VM duration limit ends it.
    const closed = session.close().finally(() => pool.close())
    if (abandoned) {
      closed.catch(() => {})
    } else {
      await closed
    }
  }

  if (unfinished.length > 0) {
    throw new Error(
      output.withError(
        `Execution error: the code ended with calls to ${unfinished.map((name) => `'${name}'`).join(', ')} unfinished ` +
          '(not awaited, or left behind by a failed asyncio.gather). They were cancelled and may have run ' +
          'partly, fully, or not at all.'
      )
    )
  }
  return output.text() || '(no output)'
}

/**
 * Create a programmatic-tool-caller tool. The returned tool executes agent-authored Python in a Monty
 * sandbox in which the agent's other tools are exposed as `async` functions. Only `print()` output is
 * returned. While the code runs, the tool also streams that output as
 * {@link ProgrammaticToolCallerPrintEvent} tool stream events.
 *
 * @param options - Exposed tools, tool name and description, and timeouts.
 * @returns A tool that runs code with access to the agent's other tools.
 * @throws TypeError if `timeout` or `toolTimeout` is neither `Infinity` nor a positive integer a timer accepts.
 */
export function makeProgrammaticToolCaller(options: MakeProgrammaticToolCallerOptions = {}): Tool {
  const {
    allowedTools,
    name = 'programmatic_tool_caller',
    description = DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION,
    timeout = DEFAULT_TIMEOUT,
    toolTimeout = DEFAULT_TOOL_TIMEOUT,
  } = options
  for (const [option, value] of Object.entries({ timeout, toolTimeout })) {
    if (value !== Infinity) {
      assertTimerDelay(option, value)
    }
  }

  const caller = tool({
    name,
    description,
    inputSchema: z.object({
      code: z.string().describe('Python code to execute. Use `await tool_name(...)` to call tools.'),
    }),
    callback: async function* (input, context): AsyncGenerator<ProgrammaticToolCallerPrintEvent, string, never> {
      if (!context?.agent) {
        throw new Error('No agent available. The programmatic tool caller requires an agent context.')
      }
      // One controller stops the run and its inner tool calls: on a parent cancel (forwarded here rather
      // than with AbortSignal.any, which needs Node >= 20.3), on a timeout, when the run ends, and
      // when the stream is closed early.
      const controller = new globalThis.AbortController()
      const forwardCancel = (): void => controller.abort()
      if (context.cancelSignal?.aborted) {
        controller.abort()
      } else {
        context.cancelSignal?.addEventListener('abort', forwardCancel, { once: true })
      }
      const output = new Output()
      const run = runCode(input.code, context, output, controller, { allowedTools, timeout, toolTimeout })
      // Awaited below unless the stream is closed first; keep that case from going unhandled.
      run.catch(() => {})
      try {
        yield* streamPrints(output, run)
        return await run
      } finally {
        controller.abort()
        context.cancelSignal?.removeEventListener('abort', forwardCancel)
      }
    },
  })
  INSTANCES.add(caller)
  return caller
}

/** Default programmatic tool caller. Exposes every other registered tool. */
export const programmaticToolCaller = makeProgrammaticToolCaller()
