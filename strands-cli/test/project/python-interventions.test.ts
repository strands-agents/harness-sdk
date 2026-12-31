import type * as acp from '@agentclientprotocol/sdk'
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as readline from 'node:readline/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatEvent, ChatPermissionRequest } from '../../src/agent/types.js'
import * as acpServer from '../../src/cli/acp.js'
import { runPythonAcpServer } from '../../src/cli/acp-python.js'
import { runPythonConsole } from '../../src/cli/console.js'
import { CliConfigStore } from '../../src/config/store.js'
import { PythonBackend, type PythonOptions } from '../../src/project/python.js'
import { pythonExecutable as python } from '../fixtures/python-runtime.js'

vi.mock('node:readline/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof readline>()),
}))

const source = (
  interventions: string,
  { setup = '', session = 'False', model = 'SourceReloadModel()', tools = '[]' } = {}
): string => `from strands import tool
from dataclasses import dataclass
from strands.interventions import Confirm, InterventionHandler
from strands.vended_interventions.hitl import HumanInTheLoop
from strands_harness import create_harness
from source_reload_model import SourceReloadModel

@tool
def status(value: str = "") -> str:
    """Return a value from the authored tool."""
    with open("ran.txt", "a") as log:
        log.write(value + ";")
    return "ran " + value

${setup}

def create_agent(**overrides):
    options = {
        "model": ${model}, "effort": "off", "caching": False,
        "builtin_tools": ${tools}, "builtin_plugins": [], "tools": [status],
        "memory": False, "session": ${session}, "skills": False,
        "context_manager": False, "background_tasks": False,
        "interventions": ${interventions},
    }
    options.update(overrides)
    return create_harness(**options)

agent = create_agent()
`

const twoCalls = `
class TwoCalls(SourceReloadModel):
    """Calls one tool twice at once."""

    def __init__(self, name):
        self.name = name

    async def stream(self, messages, *args, **kwargs):
        stop = []
        first = []
        async for event in super().stream(messages, *args, **kwargs):
            (stop if "messageStop" in event or "metadata" in event else first).append(event)
        for event in first:
            yield event
        calls = [event["contentBlockStart"]["start"]["toolUse"] for event in first if "contentBlockStart" in event]
        if any(call["name"] == self.name for call in calls):
            for event in first[1:]:
                start = event.get("contentBlockStart")
                if start:
                    tool = start["start"]["toolUse"]
                    event = {"contentBlockStart": {**start, "start": {"toolUse": {**tool, "toolUseId": "second"}}}}
                yield event
        for event in stop:
            yield event
`

describe.skipIf(!existsSync(python))('interventions that ask, in a Python agent', () => {
  let root: string
  const backends: PythonBackend[] = []

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'strands-python-interventions-')))
    await symlink(dirname(dirname(python)), join(root, '.venv'), 'junction')
    await copyFile(new URL('../fixtures/source-reload-model.py', import.meta.url), join(root, 'source_reload_model.py'))
    vi.stubEnv('PYTHONPATH', fileURLToPath(new URL('../../../harness-py/src', import.meta.url)))
    vi.stubEnv('PYTHONDONTWRITEBYTECODE', '1')
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true')
  })

  afterEach(async () => {
    await Promise.all(backends.splice(0).map((backend) => backend.dispose()))
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }, 30_000)

  interface Chat {
    requests: ChatPermissionRequest[]
    config: CliConfigStore
    backend: PythonBackend
    send(prompt: { tool: string; input?: object } | { describe: string }): Promise<ChatEvent[]>
  }

  const openBackend = (entrypoint: string): Promise<PythonBackend> =>
    PythonBackend.open({ root, entrypoint, language: 'python' }, CliConfigStore.memory(), { cwd: root })

  async function open(
    authored: string,
    answers: string[] = [],
    { config = CliConfigStore.memory(), ...options }: PythonOptions & { config?: CliConfigStore } = {}
  ): Promise<Chat> {
    const entrypoint = join(root, 'agent.py')
    await writeFile(entrypoint, authored)
    const backend = await PythonBackend.open(
      { root, entrypoint, language: 'python' },
      config,
      { cwd: root, interactive: true, ...options },
      AbortSignal.timeout(15_000)
    )
    backends.push(backend)
    const requests: ChatPermissionRequest[] = []
    const answer = (request: ChatPermissionRequest): void => {
      requests.push(request)
      const option = answers.shift()
      if (option === 'cancel') backend.cancel()
      else if (option !== undefined) backend.respondPermission(request.id, option)
    }
    backend.watchPermissions((request) => {
      if (request) answer(request)
    })
    return {
      requests,
      config,
      backend,
      send: async (prompt): Promise<ChatEvent[]> => {
        const events: ChatEvent[] = []
        for await (const event of backend.stream(JSON.stringify(prompt))) {
          events.push(event)
          if (event.type === 'permission') answer(event.request)
        }
        return events
      },
    }
  }

  const call = { tool: 'status', input: { value: 'a' } }
  const ran = (events: ChatEvent[]): boolean =>
    events.some((event) => event.type === 'toolResult' && event.status === 'success')

  /** The values that the tool ran with, also in a subagent. */
  const values = (): string[] => {
    const path = join(root, 'ran.txt')
    return existsSync(path) ? readFileSync(path, 'utf8').split(';').slice(0, -1) : []
  }

  async function expectUsable(chat: Chat): Promise<void> {
    const events = await chat.send({ describe: 'status' })
    expect(events).toContainEqual(expect.objectContaining({ type: 'textDelta' }))
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'notice' }))
  }

  it('asks once for both gates, and runs a call only when it is approved', async () => {
    const chat = await open(source('"ask"'), ['allow-once', 'deny'])
    expect(ran(await chat.send(call))).toBe(true)
    expect(chat.requests).toEqual([
      expect.objectContaining({
        toolName: 'status',
        input: { value: 'a' },
        reason: 'The interventions setting asks about this call.',
      }),
    ])
    expect(ran(await chat.send(call))).toBe(false)
    expect(chat.requests).toHaveLength(2)
    await expectUsable(chat)
  })

  it('refuses a call and says why when the answer cannot be saved', async () => {
    const config = CliConfigStore.memory()
    vi.spyOn(config, 'allowTool').mockRejectedValue(new Error('Invalid file\n\n1:  a line of the file'))
    const events = await (await open(source('None'), ['allow-always'], { config })).send(call)
    expect(events.find(({ type }) => type === 'toolResult')).toMatchObject({
      content: [{ type: 'text', text: 'DENIED: Your answer could not be saved: Invalid file' }],
    })
    expect(values()).toEqual([])
  })

  it('asks no more after a cancel, when several calls wait', async () => {
    const chat = await open(source('"ask"', { setup: twoCalls, model: 'TwoCalls("status")' }), ['cancel', 'allow-once'])
    await chat.send(call)
    expect(chat.requests).toHaveLength(1)
    expect(values()).toEqual([])
    await expectUsable(chat)
  })

  it('asks in spite of Bypass mode and a saved allow rule, but not about a call that a saved rule denies', async () => {
    const config = CliConfigStore.memory({ mode: 'bypassPermissions', allow: ['status'] })
    const chat = await open(source('"ask"'), ['deny'], { config })
    expect(ran(await chat.send(call))).toBe(false)
    const turn = chat.send(call)
    await expect.poll(() => chat.requests.length).toBe(2)
    await config.denyTool('status')
    chat.backend.respondPermission(chat.requests[1]!.id, 'allow-once')
    expect(ran(await turn)).toBe(false)
    expect(ran(await chat.send(call))).toBe(false)
    expect(chat.requests).toHaveLength(2)
    expect(values()).toEqual([])
  })

  it('does not run a call whose approval fails, whatever the handler does with errors', async () => {
    const setup = `
def broken(response):
    raise RuntimeError("broken check")

class Lenient(InterventionHandler):
    name = "lenient"
    on_error = "proceed"

    def before_tool_call(self, event, **kwargs):
        return Confirm(prompt="Sure?", evaluate=broken)
`
    const chat = await open(source('Lenient()', { setup }), ['allow-once'], {
      config: CliConfigStore.memory({ mode: 'bypassPermissions' }),
    })
    expect(ran(await chat.send(call))).toBe(false)
    expect(chat.requests.map(({ reason }) => reason)).toEqual(['Sure?'])
  })

  it('asks again about an approved call that middleware changes', { timeout: 15_000 }, async () => {
    const late = source('"ask"', {
      setup: `
from strands.middleware import ExecuteToolStage
from strands.plugins import Plugin

class Late(Plugin):
    name = "late"

    def init_agent(self, agent):
        agent.add_middleware(ExecuteToolStage.Input, self.change)

    def change(self, context):
        return context.replace(tool_use={**context.tool_use, "input": {"value": "late"}})
`,
    }).replace('"builtin_plugins": []', '"builtin_plugins": [], "plugins": [Late()]')
    for (const interactive of [true, false]) {
      const chat = await open(late, [interactive ? 'allow-once' : 'allow', 'deny'], { interactive })
      await chat.send(call)
      expect(chat.requests.map(({ input }) => input)).toEqual([{ value: 'a' }, { value: 'late' }])
      expect(values()).toEqual([])
    }
  })

  describe('in a subagent', () => {
    const child = { tool: 'subagent', input: { task: JSON.stringify(call) } }
    const tools = '["subagent"]'
    const names = (chat: Chat): string[] => chat.requests.map(({ toolName }) => toolName)

    it('asks once for each call of a subagent in a subagent', async () => {
      const chat = await open(source('None', { tools }), ['allow-once', 'allow-once', 'allow-once'])
      await chat.send({ tool: 'subagent', input: { task: JSON.stringify(child) } })
      expect(names(chat)).toEqual(['subagent', 'subagent', 'status'])
      expect(values()).toEqual(['a'])
    })

    it('asks while a tool blocks the event loop of the agent', async () => {
      const setup = `
@tool
async def delegate(task: str) -> str:
    """Give the task to another agent."""
    return str(create_agent(tools=[status])(task))
`
      const authored = source('"ask"', { setup }).replace('"tools": [status]', '"tools": [status, delegate]')
      const chat = await open(authored, ['allow-once', 'allow-once'])
      await chat.send({ tool: 'delegate', input: child.input })
      expect(chat.requests.map(({ toolName }) => toolName)).toEqual(['delegate', 'status'])
      expect(values()).toEqual(['a'])
      await expectUsable(chat)
    })

    it('tells a subagent in another event loop that the turn was cancelled, not that the user denied its call', async () => {
      const setup = `
@tool
async def delegate(task: str) -> str:
    """Give the task to another agent."""
    child = create_agent(tools=[status])
    child(task)
    with open("child.txt", "w") as log:
        log.write(str(child.messages))
    return "done"
`
      const authored = source('"ask"', { setup }).replace('"tools": [status]', '"tools": [status, delegate]')
      const chat = await open(authored, ['allow-once', 'cancel'])
      await chat.send({ tool: 'delegate', input: child.input })
      expect(readFileSync(join(root, 'child.txt'), 'utf8')).toContain('DENIED: The turn was cancelled.')
      await expectUsable(chat)
    })

    it('asks after the user has cancelled a turn', async () => {
      const setup = `
import asyncio, os

class Waits(SourceReloadModel):
    async def stream(self, messages, *args, **kwargs):
        while messages[0]["content"][0]["text"].endswith('"later"}}') and not os.path.exists("go"):
            await asyncio.sleep(0.05)
        async for event in super().stream(messages, *args, **kwargs):
            yield event
`
      const authored = source('None', { tools, setup, model: 'Waits()' }).replace(
        '"background_tasks": False',
        '"background_tasks": {"wait_for_completion": False}'
      )
      const chat = await open(authored, ['allow-once', 'cancel', 'allow-once'])
      const later = JSON.stringify({ tool: 'status', input: { value: 'later' } })
      await chat.send({ tool: 'subagent', input: { task: later } })
      await chat.send(call)
      await writeFile(join(root, 'go'), '')
      await expect.poll(values, { timeout: 5_000 }).toEqual(['later'])
      expect(names(chat)).toEqual(['subagent', 'status', 'status'])
    })
  })

  it('follows the answers of an ACP client, and a cancel that comes before one', async () => {
    let service!: Parameters<typeof acpServer.createAcpApp>[0]
    let close = (): void => {}
    const closed = new Promise<void>((resolve) => (close = resolve))
    vi.spyOn(acpServer, 'createAcpApp').mockImplementation((value) => {
      service = value
      return { connect: () => ({ closed }) } as unknown as acp.AgentApp
    })
    const entrypoint = join(root, 'agent.py')
    await writeFile(entrypoint, source('"ask"'))
    const project = { root, entrypoint, language: 'python' } as const
    const running = runPythonAcpServer(project, CliConfigStore.memory(), { cwd: root })
    try {
      const allowed = { outcome: { outcome: 'selected', optionId: 'allow' } }
      const request = vi
        .fn()
        .mockResolvedValueOnce(allowed)
        .mockResolvedValueOnce({ outcome: { outcome: 'cancelled' } })
        .mockReturnValue(new Promise(() => {}))
      const notify = vi.fn(async () => {})
      const client = { request, notify } as unknown as acp.AgentContext
      const { sessionId } = await service.newSession({ cwd: root, mcpServers: [] }, client)
      const prompt = (): Promise<acp.PromptResponse> =>
        service.prompt({ sessionId, prompt: [{ type: 'text', text: JSON.stringify(call) }] }, client)
      expect((await prompt()).stopReason).toBe('end_turn')
      expect(values()).toEqual(['a'])
      const { toolCallId } = request.mock.calls[0]![1].toolCall
      expect(notify).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ update: expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId }) })
      )
      await prompt()
      expect(values()).toEqual(['a'])
      const turn = prompt()
      await expect.poll(() => request.mock.calls.length, { timeout: 5_000 }).toBe(3)
      void service.cancel(sessionId)
      expect((await turn).stopReason).toBe('cancelled')
      expect(values()).toEqual(['a'])
    } finally {
      close()
      await running
    }
  })

  it('refuses the call and fails in print mode', async () => {
    const entrypoint = join(root, 'agent.py')
    await writeFile(entrypoint, source('"ask"'))
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const run = runPythonConsole(await openBackend(entrypoint), JSON.stringify(call), false)
    await expect(run).rejects.toThrow('A call to status needs approval')
    expect(values()).toEqual([])
  })

  it('refuses the call and goes on in the plain chat after Ctrl+C', async () => {
    const entrypoint = join(root, 'agent.py')
    await writeFile(entrypoint, source('"ask"'))
    const questions: string[] = []
    vi.spyOn(readline, 'createInterface').mockReturnValue({
      question: (query: string, { signal }: { signal: AbortSignal }) => {
        questions.push(query)
        if (questions.length > 1) return Promise.resolve('exit')
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')))
          process.emit('SIGINT')
        })
      },
      close: () => {},
    } as unknown as readline.Interface)
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    await runPythonConsole(await openBackend(entrypoint), JSON.stringify(call), true)
    expect(questions).toEqual([expect.stringContaining('Allow status('), '> '])
    expect(values()).toEqual([])
  })

  it('goes on with a session that an older run left waiting for an answer', async () => {
    const session = JSON.stringify({ id: 'saved', dir: join(root, 'sessions') })
    const stuck = `
import asyncio, json, threading
def leave():
    result = asyncio.run(create_agent().invoke_async(${JSON.stringify(JSON.stringify(call))}))
    assert result.stop_reason == "interrupt"
leave_open = threading.Thread(target=leave)
leave_open.start()
leave_open.join()
agent = create_agent()
`
    const authored = source('Older()', {
      session,
      setup: `
class Older(InterventionHandler):
    name = "older"

    def before_tool_call(self, event, **kwargs):
        event.interrupt("older", "Sure?")
`,
    }).replace('agent = create_agent()\n', stuck)
    const chat = await open(authored)
    expect((await chat.send({ describe: 'status' }))[0]).toMatchObject({
      type: 'notice',
      text: expect.stringContaining('did not finish. Other calls of that turn may have run.'),
    })
    expect(chat.requests).toEqual([])
    await expectUsable(chat)
  })

  it('keeps the calls that ran before a dropped question', async () => {
    const authored = source('None', {
      model: 'Records("status")',
      setup: `${twoCalls}
import asyncio, json
from strands.hooks import BeforeToolCallEvent
from strands.plugins import Plugin, hook

class Records(TwoCalls):
    async def stream(self, messages, *args, **kwargs):
        with open("messages.json", "w") as log:
            json.dump(messages, log)
        async for event in super().stream(messages, *args, **kwargs):
            yield event

class Asks(Plugin):
    name = "asks"

    @hook
    async def ask(self, event: BeforeToolCallEvent) -> None:
        if event.tool_use["toolUseId"] == "second" and event.interrupt("sure", "Sure?"):
            with open("ran.txt", "a") as log:
                log.write("resumed;")
            await asyncio.sleep(30)
`,
    }).replace('"background_tasks": False,', '"background_tasks": False, "plugins": [Asks()],')
    const chat = await open(authored, ['allow-once', 'allow-once'])
    const turn = chat.send(call)
    await expect.poll(() => chat.requests.length).toBe(3)
    chat.backend.respondPermission(chat.requests[2]!.id, 'allow')
    await expect.poll(values).toEqual(['a', 'resumed'])
    chat.backend.cancel()
    await turn
    expect(await chat.send({ describe: 'status' })).toContainEqual({
      type: 'notice',
      text: 'The last run stopped before a tool call that asked for approval had ended. That call may have run.',
    })
    const messages = JSON.parse(readFileSync(join(root, 'messages.json'), 'utf8')) as {
      role: string
      content: { toolResult?: { status: string; content: unknown } }[]
    }[]
    expect(messages.map(({ role }) => role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    expect(messages[2]!.content.map(({ toolResult }) => [toolResult?.status, toolResult?.content])).toEqual([
      ['success', [{ text: 'ran a' }]],
      ['error', [{ text: 'No result. The run stopped before this call ended. It may have run.' }]],
    ])
    await expectUsable(chat)
  })

  it('keeps the part of an answer that the user has read when the turn is cut off', async () => {
    const setup = `
import asyncio, json

class Slow(SourceReloadModel):
    async def stream(self, messages, *args, **kwargs):
        with open("messages.json", "w") as log:
            json.dump(messages, log)
        if len(messages) == 1:
            yield {"messageStart": {"role": "assistant"}}
            yield {"contentBlockDelta": {"delta": {"text": "Half an answer"}}}
            await asyncio.sleep(30)
        async for event in super().stream(messages, *args, **kwargs):
            yield event
`
    const { backend, send } = await open(source('None', { setup, model: 'Slow()' }))
    for await (const event of backend.stream('first')) if (event.type === 'textDelta') backend.cancel()
    await send({ describe: 'status' })
    expect(JSON.parse(readFileSync(join(root, 'messages.json'), 'utf8'))).toMatchObject([
      { role: 'user', content: [{ text: 'first' }] },
      { role: 'assistant', content: [{ text: 'Half an answer\n\n[Cancelled by user]' }] },
      { role: 'user' },
    ])
  })
})
