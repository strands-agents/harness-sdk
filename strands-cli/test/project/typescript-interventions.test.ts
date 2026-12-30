import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const run = promisify(execFile)
const source = (path: string): string => JSON.stringify(new URL(`../../src/${path}`, import.meta.url).href)

const authored = (interventions: string): string => `
import { createHarness } from '@strands-agents/harness'
import { tool } from '@strands-agents/sdk'
import { ScriptedToolModel } from ${JSON.stringify(new URL('../fixtures/scripted-tool-model.ts', import.meta.url).href)}

const status = tool({
  name: 'status',
  description: 'Record a call.',
  inputSchema: { type: 'object', properties: {} },
  callback: () => { globalThis.ran.push('status'); return 'ran' },
})
export const agent = await createHarness({
  model: new ScriptedToolModel(), effort: 'off', caching: false, builtinTools: [], builtinPlugins: [], memory: false,
  session: { dir: './sessions' }, skills: false, contextManager: false, backgroundTasks: false, printer: false, tools: [status],
  interventions: '${interventions}',
})
`

/** Opens a session, edits the file, and opens a second session. Each one reports its questions and whether it ran. */
const CLIENTS = {
  acp: `
const { AcpService } = await import(${source('cli/acp.ts')})
const service = new AcpService(options, { buildAgent })
const client = {
  notify: async () => {},
  request: async () => { asked++; return { outcome: { outcome: 'selected', optionId: 'deny' } } },
}
dispose = () => service.dispose()
send = async (text) => {
  const { sessionId } = await service.newSession({ cwd: project.root, mcpServers: [] }, client)
  await service.prompt({ sessionId, prompt: [{ type: 'text', text }] }, client)
}
`,
  chat: `
const { createInteractiveRuntime } = await import(${source('agent/runtime.ts')})
const { CliConfigStore } = await import(${source('config/store.ts')})
const runtime = await createInteractiveRuntime({
  cwd: project.root,
  project,
  agentOptions: options,
  // A rebuild names its model, which would replace the scripted one.
  buildAgent: (built, prepare) => buildAgent({ ...built, model: options.model }, prepare),
  sessionRoot: project.root + '/catalog',
  config: CliConfigStore.memory(
    { mode: 'bypassPermissions' }, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false }
  ),
})
dispose = () => runtime.dispose()
send = async (text) => {
  const { backend } = await runtime.createBackend({
    workspace: project.root, sessionDirectory: project.root + '/sessions', peerEndpointId: 'chat',
  })
  backend.watchPermissions((request) => {
    if (!request) return
    asked++
    backend.respondPermission(request.id, 'deny')
  })
  for await (const _event of backend.stream(text)) void _event
}
`,
}

describe('interventions of an authored TypeScript file that is edited', { timeout: 30_000 }, () => {
  let root: string

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'strands-source-interventions-')))
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
  })

  afterEach(() => rm(root, { recursive: true, force: true }))

  async function edit(
    client: keyof typeof CLIENTS,
    before: string,
    after: string,
    flags: string[] = []
  ): Promise<{ asked: number; ran: number }[]> {
    const entrypoint = join(root, 'agent.ts')
    await writeFile(entrypoint, authored(before))
    const { stdout } = await run(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx/esm'),
        '--input-type=module',
        '--eval',
        `
import { writeFile } from 'node:fs/promises'
const { invocationAgentForRun } = await import(${source('cli/invocation.ts')})
const { parseArgs } = await import(${source('cli/arguments.ts')})
const { CliConfigStore: Store } = await import(${source('config/store.ts')})
const project = ${JSON.stringify({ root, entrypoint, language: 'typescript' })}
const args = parseArgs(${JSON.stringify(['--agent', entrypoint, ...flags])})
const { options, buildAgent } = await invocationAgentForRun(args, Store.memory())
let asked = 0
let send, dispose
globalThis.ran = []
${CLIENTS[client]}
const turn = async () => {
  asked = 0
  globalThis.ran = []
  await send(JSON.stringify([{ tool: 'status' }]))
  return { asked, ran: globalThis.ran.length }
}
const turns = [await turn()]
await writeFile(project.entrypoint, ${JSON.stringify(authored(after))})
turns.push(await turn())
console.log(JSON.stringify(turns))
await dispose()
process.exit(0)
`,
      ],
      { cwd: root, env: { ...process.env, DO_NOT_TRACK: '1' } }
    )
    return JSON.parse(stdout.trim().split('\n').at(-1)!) as { asked: number; ran: number }[]
  }

  it.each(Object.keys(CLIENTS) as (keyof typeof CLIENTS)[])('asks once the file says so: %s', async (client) => {
    expect(await edit(client, 'off', 'ask')).toEqual([
      { asked: 0, ran: 1 },
      { asked: 1, ran: 0 },
    ])
  })

  it('keeps the policy of the command line, also when the file had the same one', async () => {
    expect(await edit('chat', 'ask', 'off', ['--interventions', 'ask'])).toEqual([
      { asked: 1, ran: 0 },
      { asked: 1, ran: 0 },
    ])
  })
})
