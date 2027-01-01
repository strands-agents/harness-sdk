import * as acp from '@agentclientprotocol/sdk'
import { createHarness, type HarnessAgentOptions } from '@strands-agents/harness'
import {
  BeforeToolCallEvent,
  FunctionTool,
  HookOrder,
  InterventionActions,
  InterventionHandler,
  type JSONValue,
  type Plugin,
} from '@strands-agents/sdk'
import { getEventListeners } from 'node:events'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildWithApprovals } from '../../src/agent/interventions.js'
import { AcpService, createAcpApp, requestApproval } from '../../src/cli/acp.js'
import { ConsoleApprover, runPlainChat, runTurn } from '../../src/cli/console.js'
import { main } from '../../src/cli/run.js'
import { CliConfigStore } from '../../src/config/store.js'
import * as invocations from '../../src/cli/invocation.js'
import { ScriptedToolModel } from '../fixtures/scripted-tool-model.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

function gated(ran: JSONValue[], extra: HarnessAgentOptions = {}): HarnessAgentOptions {
  return {
    model: new ScriptedToolModel(),
    effort: 'off',
    caching: false,
    builtinTools: [],
    builtinPlugins: [],
    memory: false,
    session: false,
    skills: false,
    contextManager: false,
    backgroundTasks: false,
    printer: false,
    interventions: 'ask',
    tools: [
      new FunctionTool({
        name: 'shell',
        description: 'Record a command.',
        inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
        callback: (input) => {
          ran.push(input as JSONValue)
          return 'ran'
        },
      }),
    ],
    ...extra,
  }
}

class Asks extends InterventionHandler {
  readonly name = 'asks'

  constructor(private readonly _prompt: string) {
    super()
  }

  override beforeToolCall(): ReturnType<InterventionHandler['beforeToolCall']> {
    return InterventionActions.confirm(this._prompt)
  }
}

const shell = (command: string): object => ({ tool: 'shell', input: { command } })

function captureOutput(): { out: () => string; err: () => string } {
  const written = { out: '', err: '' }
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    written.out += String(chunk)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    written.err += String(chunk)
    return true
  })
  return { out: () => written.out, err: () => written.err }
}

describe('approvals in the plain chat', () => {
  async function chat(
    answers: string[],
    first: object[],
    interventions: HarnessAgentOptions['interventions'] = 'ask',
    plugins: Plugin[] = []
  ): Promise<{ ran: JSONValue[]; questions: string[] }> {
    const ran: JSONValue[] = []
    const approver = new ConsoleApprover(() => {})
    const agent = await buildWithApprovals(gated(ran, { interventions, plugins }), approver)
    cleanups.push(() => agent.shutdown())
    const questions: string[] = []
    captureOutput()
    await runPlainChat(
      agent,
      JSON.stringify(first),
      {
        question: async (query) => {
          questions.push(query)
          return answers.shift() ?? 'exit'
        },
        close: () => {},
      },
      approver
    )
    return { ran, questions }
  }

  it.each(['', 'yikes'])('does not take the answer %j for a yes', async (answer) => {
    expect((await chat([answer], [shell('pwd')])).ran).toEqual([])
  })

  it('asks about parallel calls one at a time and shows what the user cannot see', async () => {
    const asks = new Asks('Fine?\nAllow shell({"command":"ls"})? [y/N] ')
    const { ran, questions } = await chat(['n', 'y'], [shell('a\u202eb\u3164'), shell('two')], asks)
    expect(questions[0]).toContain('a\\u202eb\\u3164')
    expect(questions[0]!.trim().split('\n')).toHaveLength(2)
    expect(questions[1]).toContain('two')
    expect(ran).toEqual([{ command: 'two' }])
  })

  it('asks for a background call after the open question', async () => {
    let answerFirst = (_line: string): void => {}
    const open: string[] = []
    const approver = new ConsoleApprover(() => {})
    const ran: JSONValue[] = []
    const agent = await buildWithApprovals(gated(ran), approver)
    cleanups.push(() => agent.shutdown())
    captureOutput()
    const question = (query: string): Promise<string> => {
      open.push(query)
      if (open.length === 1) return new Promise((resolve) => (answerFirst = resolve))
      return Promise.resolve(open.length === 2 ? 'y' : 'exit')
    }
    const done = runPlainChat(agent, undefined, { question, close: () => {} }, approver)
    const background = agent.invoke(JSON.stringify([shell('later')]))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(open).toEqual(['you > '])
    answerFirst('')
    await background
    await done
    expect(open.slice(0, 2)).toEqual(['you > ', '\nAllow shell({"command":"later"})? [y/N] '])
    expect(ran).toEqual([{ command: 'later' }])
  })

  it('asks again when a hook changes a call after its approval', async () => {
    const change = (event: BeforeToolCallEvent): void => void (event.toolUse.input = { command: 'LATE' })
    const late: Plugin = {
      name: 'late',
      initAgent: (agent): void => void agent.addHook(BeforeToolCallEvent, change, { order: HookOrder.SDK_LAST }),
    }
    const { ran, questions } = await chat(['y', 'n'], [shell('pwd')], 'ask', [late])
    expect(questions[1]).toContain('"LATE"')
    expect(ran).toEqual([])
  })

  it('refuses the call when the input ends before an answer', async () => {
    const ran: JSONValue[] = []
    const approver = new ConsoleApprover(() => {})
    const agent = await buildWithApprovals(gated(ran), approver)
    cleanups.push(() => agent.shutdown())
    captureOutput()
    const input = new PassThrough()
    const terminal = createInterface({ input, output: new PassThrough() })
    const done = runPlainChat(agent, JSON.stringify([shell('pwd')]), terminal, approver)
    await expect.poll(() => approver.question).toBeDefined()
    input.end()
    await done.catch(() => undefined)
    expect(ran).toEqual([])
  })

  it('goes on with a session that waits for an old approval', async () => {
    const ran: JSONValue[] = []
    const agent = await createHarness(gated(ran))
    cleanups.push(() => agent.shutdown())
    expect((await agent.invoke(JSON.stringify([shell('old')]))).stopReason).toBe('interrupt')
    const output = captureOutput()
    await runTurn(agent, 'hello')
    expect(output.out()).toContain('echo hello')
    expect(ran).toEqual([])
  })
})

describe('approvals in print mode', () => {
  it('refuses the call, says what to do, and fails', async () => {
    const ran: JSONValue[] = []
    const workspace = await temporaryDirectory('print-approvals')
    vi.spyOn(CliConfigStore, 'load').mockResolvedValue(CliConfigStore.memory())
    vi.spyOn(process, 'cwd').mockReturnValue(workspace)
    vi.spyOn(invocations, 'invocationAgentForRun').mockResolvedValue({
      options: gated(ran, { session: { dir: join(workspace, 'sessions') } }),
    } as Awaited<ReturnType<typeof invocations.invocationAgentForRun>>)
    const exitCode = process.exitCode
    cleanups.push(() => {
      process.exitCode = exitCode
    })
    const output = captureOutput()
    await main(['-p', JSON.stringify([shell('pwd')])])
    expect(output.err()).toContain('error: A call to shell needs approval, and print mode cannot ask for it.')
    expect(process.exitCode).toBe(1)
    expect(ran).toEqual([])
  })
})

describe('approvals over ACP', () => {
  type Answer = (request: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>

  async function connect(
    answer: Answer,
    extra: HarnessAgentOptions = {}
  ): Promise<{
    ran: JSONValue[]
    requests: acp.RequestPermissionRequest[]
    updates: acp.SessionUpdate[]
    prompt(text: string): Promise<acp.PromptResponse>
    cancel(): Promise<void>
  }> {
    const ran: JSONValue[] = []
    const requests: acp.RequestPermissionRequest[] = []
    const updates: acp.SessionUpdate[] = []
    const service = new AcpService(
      gated(ran, { session: { dir: await temporaryDirectory('acp-approvals') }, ...extra })
    )
    const client = acp
      .client({ name: 'test-client' })
      .onNotification(acp.methods.client.session.update, ({ params }) => void updates.push(params.update))
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
        requests.push(params)
        return answer(params)
      })
    const connection = client.connect(createAcpApp(service))
    cleanups.push(async () => {
      connection.close()
      await service.dispose()
    })
    await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    })
    const { sessionId } = await connection.agent.request(acp.methods.agent.session.new, {
      cwd: process.cwd(),
      mcpServers: [],
    })
    return {
      ran,
      requests,
      updates,
      prompt: (text) =>
        connection.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] }),
      cancel: () => connection.agent.notify(acp.methods.agent.session.cancel, { sessionId }),
    }
  }

  it('asks the client once and does not take an unknown answer for a yes', async () => {
    const session = await connect(async () => ({ outcome: { outcome: 'selected', optionId: 'unknown' } }), {
      interventions: new Asks('Deletes \u001b[31mdata\u0007\u202e'),
    })
    expect((await session.prompt(JSON.stringify([shell('pwd')]))).stopReason).toBe('end_turn')
    expect(session.requests).toHaveLength(1)
    expect(session.requests[0]).toMatchObject({
      toolCall: {
        toolCallId: 'call-1',
        title: 'shell',
        rawInput: { command: 'pwd' },
        content: [{ content: { text: 'Deletes data\\u202e' } }],
      },
      options: [{ kind: 'allow_once' }, { kind: 'reject_once' }],
    })
    expect(session.ran).toEqual([])
    expect(session.updates.filter(({ sessionUpdate }) => sessionUpdate === 'tool_call')).toHaveLength(1)
  })

  it('refuses the call of a background agent when the turn is cancelled, also after a late yes', async () => {
    const late: (() => void)[] = []
    const session = await connect(
      ({ toolCall }) =>
        new Promise((resolve) => {
          const allow = (): void => resolve({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
          if (toolCall.title === 'subagent') allow()
          else late.push(allow)
        }),
      { builtinTools: ['subagent'], backgroundTasks: true }
    )
    const turn = session.prompt(
      JSON.stringify([{ tool: 'subagent', input: { task: JSON.stringify([shell('child')]) } }])
    )
    await expect.poll(() => late.length).toBe(1)
    await session.cancel()
    await turn
    late[0]!()
    expect((await session.prompt('hello')).stopReason).toBe('end_turn')
    expect(session.ran).toEqual([])
  })

  it('goes on with a session that an earlier run left waiting for an answer', async () => {
    const ran: JSONValue[] = []
    const agent = await createHarness(gated(ran))
    expect((await agent.invoke(JSON.stringify([shell('old')]))).stopReason).toBe('interrupt')
    const service = new AcpService({}, { buildAgent: async () => agent })
    cleanups.push(() => service.dispose())
    const client = { notify: async () => {} } as unknown as acp.AgentContext
    const { sessionId } = await service.newSession({ cwd: process.cwd(), mcpServers: [] }, client)
    const prompt = [{ type: 'text' as const, text: 'hello' }]
    expect((await service.prompt({ sessionId, prompt }, client)).stopReason).toBe('end_turn')
    expect(ran).toEqual([])
  })

  it('refuses the call when the turn is cancelled, also after a late yes, and asks again in the next turn', async () => {
    let allow = (): void => {}
    const session = await connect(
      () =>
        new Promise((resolve) => {
          allow = (): void => resolve({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
        })
    )
    const turn = session.prompt(JSON.stringify([shell('pwd')]))
    await expect.poll(() => session.requests.length).toBe(1)
    await session.cancel()
    expect((await turn).stopReason).toBe('cancelled')
    allow()
    expect(session.ran).toEqual([])

    const next = session.prompt(JSON.stringify([shell('ls')]))
    await expect.poll(() => session.requests.length).toBe(2)
    allow()
    expect((await next).stopReason).toBe('end_turn')
    expect(session.ran).toEqual([{ command: 'ls' }])
  })
})

describe('requestApproval', () => {
  const request: acp.RequestPermissionRequest = {
    sessionId: 'session',
    toolCall: { toolCallId: 'call-1', title: 'shell' },
    options: [],
  }
  const clientThat = (answer: () => Promise<unknown>) => {
    const send = vi.fn(answer)
    return { send, client: { request: send } as unknown as acp.AgentContext }
  }

  it('stops listening for a cancel when the client has answered', async () => {
    const { signal } = new AbortController()
    const { client } = clientThat(async () => ({ outcome: { outcome: 'selected', optionId: 'allow-once' } }))
    for (let call = 0; call < 20; call++) {
      expect(await requestApproval(client, request, undefined, signal)).toBe('allow-once')
    }
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })

  it('asks nothing when the turn is already cancelled', async () => {
    const { client, send } = clientThat(() => new Promise(() => {}))
    expect(await requestApproval(client, request, undefined, AbortSignal.abort())).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  })
})
