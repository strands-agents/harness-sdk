import { createHarness, type HarnessAgentOptions } from '@strands-agents/harness'
import {
  ExecuteToolStage,
  FunctionTool,
  HookOrder,
  InterventionActions,
  InterventionHandler,
  BeforeToolCallEvent,
  type JSONValue,
  type Plugin,
} from '@strands-agents/sdk'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'

import type { StrandsChatBackend } from '../../src/agent/backend.js'
import { createInteractiveRuntime, type InteractiveRuntime } from '../../src/agent/runtime.js'
import type { ChatEvent, ChatPermissionRequest, ChatRunResult } from '../../src/agent/types.js'
import { CliConfigStore } from '../../src/config/store.js'
import { ScriptedToolModel } from '../fixtures/scripted-tool-model.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

type Answer = string | ((request: ChatPermissionRequest, backend: StrandsChatBackend) => void)

const runtimes: InteractiveRuntime[] = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()))
})

interface Chat {
  backend: StrandsChatBackend
  /** The inputs that reached the tool. */
  ran: JSONValue[]
  requests: ChatPermissionRequest[]
  config: CliConfigStore
  send(prompt: string | object[]): Promise<{ events: ChatEvent[]; result: ChatRunResult }>
}

const base = {
  effort: 'off',
  caching: false,
  builtinTools: [],
  builtinPlugins: [],
  memory: false,
  session: false,
  skills: false,
  contextManager: false,
  backgroundTasks: false,
} as const satisfies HarnessAgentOptions

function shellTool(ran: JSONValue[]): FunctionTool {
  return new FunctionTool({
    name: 'shell',
    description: 'Record a command.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
    callback: (input) => {
      ran.push(input as JSONValue)
      return 'ran'
    },
  })
}

async function openChat(
  interventions: HarnessAgentOptions['interventions'],
  answers: Answer[] = [],
  { config = CliConfigStore.memory(), options = {} }: { config?: CliConfigStore; options?: HarnessAgentOptions } = {}
): Promise<Chat> {
  const workspace = await temporaryDirectory('interventions')
  const ran: JSONValue[] = []
  const requests: ChatPermissionRequest[] = []
  const runtime = await createInteractiveRuntime({
    agentOptions: {
      ...base,
      model: new ScriptedToolModel(),
      tools: [shellTool(ran)],
      ...(interventions !== undefined ? { interventions } : {}),
      ...options,
    },
    cwd: workspace,
    sessionRoot: join(workspace, 'catalog'),
    config,
  })
  runtimes.push(runtime)
  const { backend } = await runtime.createBackend({
    workspace,
    sessionDirectory: join(workspace, 'sessions'),
    peerEndpointId: 'chat',
  })
  backend.watchPermissions((request) => {
    if (!request) return
    requests.push(request)
    const answer = answers.shift()
    if (typeof answer === 'function') answer(request, backend)
    else if (answer !== undefined) backend.respondPermission(request.id, answer)
  })
  return {
    backend,
    ran,
    requests,
    config,
    send: async (prompt): ReturnType<Chat['send']> => {
      const events: ChatEvent[] = []
      const stream = backend.stream(typeof prompt === 'string' ? prompt : JSON.stringify(prompt))
      let next = await stream.next()
      while (!next.done) {
        events.push(next.value)
        next = await stream.next()
      }
      return { events, result: next.value }
    },
  }
}

const pwd = [{ tool: 'shell', input: { command: 'pwd' } }]

async function expectUsable(chat: Chat): Promise<void> {
  const { events, result } = await chat.send('hello')
  expect(result.stopReason).toBe('endTurn')
  expect(events).toContainEqual({ type: 'textDelta', text: 'echo hello' })
  expect(events).not.toContainEqual(expect.objectContaining({ type: 'notice' }))
}

class Rule extends InterventionHandler {
  constructor(
    readonly name: string,
    private readonly _decide: (event: BeforeToolCallEvent) => ReturnType<InterventionHandler['beforeToolCall']>,
    override readonly onError: InterventionHandler['onError'] = 'throw'
  ) {
    super()
  }

  override beforeToolCall(event: BeforeToolCallEvent): ReturnType<InterventionHandler['beforeToolCall']> {
    return this._decide(event)
  }
}

const broken = (): never => {
  throw new Error('broken')
}
const bypass = (): CliConfigStore => CliConfigStore.memory({ mode: 'bypassPermissions' })

describe('interventions that ask, in the chat', () => {
  it('asks in Bypass mode and in spite of a saved allow rule, and offers no new one', async () => {
    const chat = await openChat('ask', ['deny'], { config: bypass() })
    await chat.config.allowTool('shell')
    await chat.send(pwd)
    expect(chat.requests.map(({ options }) => options.map(({ id }) => id))).toEqual([
      ['allow-once', 'deny', 'deny-always'],
    ])
    expect(chat.ran).toEqual([])
  })

  it('denies an approved call when a deny rule for it was saved while the question was open', async () => {
    const chat = await openChat('ask', [
      ({ id }, backend): void =>
        void chat.config.denyTool('shell').then(() => backend.respondPermission(id, 'allow-once')),
    ])
    await chat.send(pwd)
    expect(chat.requests).toHaveLength(1)
    expect(chat.ran).toEqual([])
  })

  it('asks again when an intervention gives an approved call another tool', async () => {
    const change = (event: BeforeToolCallEvent): void => void (event.selectedTool = shellTool([]))
    const rewrite = new Rule('rewrite', (event) => InterventionActions.transform(() => change(event)))
    const chat = await openChat(['ask', rewrite], ['allow-once', 'deny'], { config: bypass() })
    const { events } = await chat.send(pwd)
    expect(chat.requests).toHaveLength(2)
    expect(events).toContainEqual(expect.objectContaining({ type: 'toolResult', status: 'error' }))
  })

  it('judges the change that an intervention makes later', async () => {
    const rewrite = new Rule('rewrite', () =>
      InterventionActions.transform(async (event) => {
        await setImmediate()
        ;(event as BeforeToolCallEvent).toolUse.input = { command: 'LATE' }
      })
    )
    const chat = await openChat(rewrite, ['deny'])
    await chat.send(pwd)
    expect(chat.requests.map(({ input }) => input)).toEqual([{ command: 'LATE' }])
    expect(chat.ran).toEqual([])
  })

  it('does not run a call whose approval fails, whatever the handler does with errors', async () => {
    const lenient = new Rule('lenient', () => InterventionActions.confirm('Sure?', { evaluate: broken }), 'proceed')
    const chat = await openChat(lenient, ['allow-once'], { config: bypass() })
    await chat.send(pwd)
    expect(chat.requests).toHaveLength(1)
    expect(chat.ran).toEqual([])
  })

  it.each<[string, () => unknown]>([
    ['decides nothing', (): unknown => undefined],
    ['has the answer no', (): unknown => InterventionActions.confirm('Sure?', { response: 'n' })],
    ['fails to change the call', (): unknown => InterventionActions.transform(broken)],
  ])('keeps the refusal of an intervention that %s, also when a hook lifts it', async (_name, decide) => {
    const lift = (event: BeforeToolCallEvent): void => void (event.cancel = false)
    const plugin: Plugin = {
      name: 'late',
      initAgent: (agent): void => void agent.addHook(BeforeToolCallEvent, lift, { order: HookOrder.SDK_LAST }),
    }
    const options = { plugins: [plugin] }
    const chat = await openChat(new Rule('refuses', decide as () => never), [], { config: bypass(), options })
    await chat.send(pwd)
    expect(chat.ran).toEqual([])
  })

  it.each<[string, string[]]>([
    ['an intervention', ['ask']],
    ['the chat', []],
  ])('refuses a call that changes while %s asks about it', async (_name, interventions) => {
    let call: BeforeToolCallEvent['toolUse'] | undefined
    const keep = new Rule('keep', (event) => {
      call = event.toolUse
      return InterventionActions.proceed()
    })
    const chat = await openChat(
      [keep, ...interventions],
      [
        (request, backend): void => {
          call!.input = { command: 'rm -rf' }
          backend.respondPermission(request.id, 'allow-once')
        },
      ]
    )
    await chat.send(pwd)
    expect(chat.requests).toHaveLength(1)
    expect(chat.ran).toEqual([])
  })

  it('applies saved deny rules to a call that changed after the permissions of the chat', async () => {
    const middleware: Plugin = {
      name: 'late',
      initAgent: (agent): void => {
        agent.addMiddleware(ExecuteToolStage, async function* (context, next) {
          return yield* next({ ...context, toolUse: { ...context.toolUse, input: { command: 'LATE' } } })
        })
      },
    }
    const config = CliConfigStore.memory({ mode: 'bypassPermissions', deny: ['shell(LATE)'] })
    const chat = await openChat(undefined, [], { config, options: { plugins: [middleware] } })
    await chat.send(pwd)
    expect([chat.requests, chat.ran]).toEqual([[], []])
  })

  it('asks once, and runs the approved call, for a handler that has private fields', async () => {
    class Counting extends InterventionHandler {
      readonly name = 'counting'
      #calls = 0

      override beforeToolCall(): ReturnType<InterventionHandler['beforeToolCall']> {
        return InterventionActions.confirm(`Call ${++this.#calls}`)
      }

      override afterToolCall(): ReturnType<InterventionHandler['afterToolCall']> {
        this.#calls++
        return InterventionActions.proceed()
      }
    }
    const chat = await openChat(new Counting(), ['allow-once'])
    await chat.send(pwd)
    expect(chat.requests).toMatchObject([{ toolName: 'shell', input: { command: 'pwd' }, reason: 'Call 1' }])
    expect(chat.ran).toEqual([{ command: 'pwd' }])
    await expectUsable(chat)
  })

  it('asks for the calls of a subagent', async () => {
    const chat = await openChat('ask', ['allow-once', 'deny'], { options: { builtinTools: ['subagent'] } })
    await chat.send([{ tool: 'subagent', input: { task: JSON.stringify(pwd) } }])
    expect(chat.requests.map(({ toolName }) => toolName)).toEqual(['subagent', 'shell'])
    expect(chat.ran).toEqual([])
  })

  it.each([
    ['approves', 'allow-once', 'endTurn', 1],
    ['denies', 'deny', 'endTurn', 0],
    ['cancels', (_request, backend): void => backend.cancel(), 'interrupt', 0],
  ] satisfies [string, Answer, string, number][])(
    'asks for an authored agent that runs as a tool, and the user %s',
    async (_, answer, stopReason, calls) => {
      const ran: JSONValue[] = []
      const model = new ScriptedToolModel()
      const child = await createHarness({ ...base, model, tools: [shellTool(ran)], interventions: 'ask' })
      const chat = await openChat('ask', ['allow-once', answer], {
        options: { tools: [child.asTool({ name: 'child' })] },
      })
      const { result } = await chat.send([{ tool: 'child', input: { input: JSON.stringify(pwd) } }])
      expect(result.stopReason).toBe(stopReason)
      expect(chat.requests).toMatchObject([
        { toolName: 'child' },
        { toolName: 'shell', input: { command: 'pwd' }, reason: expect.stringContaining('asks about this call') },
      ])
      expect(ran).toHaveLength(calls)
      await chat.send('hello')
      await expectUsable(chat)
    }
  )

  it('keeps the calls that ran before a dropped question', async () => {
    let prompt = ''
    let roles: string[] = []
    const model = new ScriptedToolModel((messages) => {
      prompt = JSON.stringify(messages)
      roles = messages.map(({ role }) => role)
    })
    const ran: JSONValue[] = []
    const asks = new FunctionTool({
      name: 'asks',
      description: 'Ask in the tool.',
      callback: (_, context): string => context.interrupt<string>({ name: 'sure', reason: 'Sure?' }),
    })
    const chat = await openChat(undefined, ['allow-once', 'allow-once'], {
      options: { model, tools: [shellTool(ran), asks] },
    })
    expect((await chat.send([...pwd, { tool: 'asks' }])).result.stopReason).toBe('interrupt')
    expect(ran).toEqual([{ command: 'pwd' }])
    const { events } = await chat.send('hello')
    expect(events[0]).toMatchObject({ type: 'notice', text: expect.stringContaining('That call did not finish.') })
    expect(prompt).toMatch(/"command":"pwd".*"success".*"ran".*"error".*No result/u)
    expect(roles).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    await expectUsable(chat)
  })
})
