import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { unzipSync } from 'fflate'

import { InputKeptError } from '../../src/agent/messaging.js'
import type { ChatConversations, ChatEvent, ChatPermissionRequest, ChatRunResult } from '../../src/agent/types.js'
import { CliConfigStore } from '../../src/config/store.js'
import { parseArgs } from '../../src/cli/arguments.js'
import { pythonInvocationOptions } from '../../src/cli/invocation.js'
import { PythonBackend, type PythonOptions } from '../../src/project/python.js'
import { createPythonChat } from '../../src/ui/chat/runtime.js'
import { exportSourceProject } from '../../src/project/export.js'
import { watchAgentProject } from '../../src/project/watch.js'
import { bindExistingAgent } from '../../src/dev/create.js'
import type { ConversationManager } from '../../src/ui/chat/conversations.js'
import { pythonExecutable as python } from '../fixtures/python-runtime.js'
import { pythonEnvironment } from '../fixtures/python-runtime.js'
import { attachedCopies, attachedImage } from '../fixtures/attached-image.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

const baseSource = `from strands import tool
from strands_harness import create_harness
from source_reload_model import SourceReloadModel

@tool
def status() -> str:
    """Return a value from the authored tool."""
    return "authored tool"

def build(**overrides):
    options = {
        "model": SourceReloadModel(), "effort": "off", "caching": False,
        "builtin_tools": [], "builtin_plugins": [], "tools": [status],
        "memory": False, "session": False, "skills": False,
        "context_manager": False, "background_tasks": False,
    }
    options.update(overrides)
    return create_harness(**options)

agent = build()
`

const factorySource = baseSource.replace(
  'agent = build()',
  'def create_agent(**overrides):\n    return build(**overrides)\n\nagent = create_agent()'
)

describe.skipIf(!existsSync(python))('Python source loading', () => {
  let root: string
  const backends: PythonBackend[] = []
  const chats: ConversationManager[] = []

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'strands-python-options-')))
    await symlink(dirname(dirname(python)), join(root, '.venv'), 'junction')
    await copyFile(new URL('../fixtures/source-reload-model.py', import.meta.url), join(root, 'source_reload_model.py'))
    vi.stubEnv('PYTHONPATH', fileURLToPath(new URL('../../../harness-py/src', import.meta.url)))
    vi.stubEnv('PYTHONDONTWRITEBYTECODE', '1')
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true')
  })

  afterEach(async () => {
    await Promise.all(backends.splice(0).map((backend) => backend.dispose()))
    await Promise.all(chats.splice(0).map((chat) => chat.dispose()))
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }, 30_000)

  it.skipIf(process.platform === 'win32')('says why Python stopped before it read its options', async () => {
    const project = await temporaryDirectory()
    await mkdir(join(project, '.venv', 'bin'), { recursive: true })
    await writeFile(
      join(project, '.venv', 'bin', 'python'),
      '#!/bin/sh\necho "No module named strands_harness" >&2\nexit 1\n',
      { mode: 0o755 }
    )
    const opening = PythonBackend.open(
      { root: project, entrypoint: join(project, 'agent.py'), language: 'python' },
      CliConfigStore.memory(),
      { cwd: project }
    )

    await expect(opening).rejects.toThrow('Python agent exited (1). No module named strands_harness')
  })

  async function open(authored: string | Uint8Array, options: PythonOptions = {}): Promise<PythonBackend> {
    const entrypoint = join(root, 'agent.py')
    await writeFile(entrypoint, authored)
    const backend = await PythonBackend.open(
      { root, entrypoint, language: 'python' },
      CliConfigStore.memory(),
      { cwd: root, ...options },
      AbortSignal.timeout(15_000)
    )
    backends.push(backend)
    return backend
  }

  async function turn(backend: PythonBackend): Promise<ChatEvent[]> {
    const events: ChatEvent[] = []
    for await (const event of backend.stream(JSON.stringify({ tool: 'status' }))) {
      events.push(event)
    }
    return events
  }

  async function runTurn(backend: PythonBackend): Promise<ChatRunResult> {
    const stream = backend.stream(JSON.stringify({ tool: 'status' }))
    let next = await stream.next()
    while (!next.done) {
      next = await stream.next()
    }
    return next.value
  }

  // https://github.com/strands-agents/harness-sdk/pull/6024
  it('keeps shell subprocess input separate from worker commands', { timeout: 15_000 }, async () => {
    const backend = await open(
      `from strands.types.tools import ToolContext\n${baseSource
        .replace('@tool\ndef status()', '@tool(context=True)\nasync def status(tool_context: ToolContext)')
        .replace('"builtin_plugins": [], ', '')
        .replace(
          'return "authored tool"',
          `result = await tool_context.agent.sandbox.execute(
        "node -e \\"process.stdin.resume(); process.stdin.on('end', () => console.log('CHILD_EOF'))\\"",
        timeout=5,
    )
    return result.stdout.strip()`
        )}`
    )
    expect(await turn(backend)).toContainEqual(
      expect.objectContaining({
        type: 'toolResult',
        status: 'success',
        content: [{ type: 'text', text: 'CHILD_EOF' }],
      })
    )
  })

  it.each([
    ['memory store', 'memory=MemoryManager(stores=[memory_store], injection=False)'],
    [
      'memory storage',
      'memory=MemoryManager(stores=[FileMemoryStore(name="private", storage=storage, extraction=False)], injection=False)',
    ],
    ['session storage', 'session=SnapshotSessionManager(session_id="private", storage=storage)'],
    ['context archive', 'context_manager=ContextManager(archive={"storage": storage})'],
    ['context offloader', 'plugins=[ContextOffloader(storage=storage)]'],
  ])(
    'refuses exports with unrecognized %s without preventing chat',
    async (name, options) => {
      const entrypoint = join(root, 'agent.py')
      await mkdir(join(root, 'private-data'))
      await writeFile(join(root, 'private-data', 'private.txt'), 'PRIVATE PYTHON SENTINEL')
      await writeFile(
        entrypoint,
        `from strands.memory import MemoryManager
from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage
from strands.context_manager import ContextManager
from strands.vended_memory_stores.file_memory_store import FileMemoryStore
from strands.vended_memory_stores.test_memory_store import TestMemoryStore
from strands.vended_plugins.context_offloader import ContextOffloader

class UnknownStorage:
    def __init__(self, base):
        self.base = base
    def __getattr__(self, name):
        return getattr(self.base, name)
    def namespace(self, prefix):
        return UnknownStorage(self.base.namespace(prefix))

storage = UnknownStorage(LocalFileStorage("private-data"))
memory_store = TestMemoryStore(name="private", path="private-data/notes.json", extraction=False)
${(name === 'memory store'
  ? baseSource
      .replace('def status()', 'async def status()')
      .replace('return "authored tool"', 'await memory_store.add("PRIVATE PYTHON MEMORY")\n    return "authored tool"')
  : baseSource
).replace('agent = build()', `agent = build(${options})`)}
`
      )
      const requestSetup = vi.fn()
      const config = CliConfigStore.memory()
      await config.setPermissionMode('bypassPermissions')
      const chat = await createPythonChat(entrypoint, config, { cwd: root }, AbortSignal.timeout(15_000), requestSetup)
      chats.push(chat)
      const startup = JSON.stringify(chat.getSnapshot())
      chat.dismissPanel()
      await chat.submit('{"tool":"status"}')
      expect(JSON.stringify(chat.getSnapshot())).toContain('authored tool')
      const archive = join(root, 'unsafe.zip')
      await chat.submit(`/export python "${archive}"`)
      expect(JSON.stringify(chat.getSnapshot())).toContain('Cannot safely export this agent')
      expect(existsSync(archive)).toBe(false)
      expect(startup).toContain('live reload unavailable')
      if (name === 'memory store') {
        expect(await readFile(join(root, 'private-data', 'notes.json'), 'utf8')).toContain('PRIVATE PYTHON MEMORY')
      }
      expect(await readFile(join(root, 'private-data', 'private.txt'), 'utf8')).toBe('PRIVATE PYTHON SENTINEL')
      await writeFile(entrypoint, `${await readFile(entrypoint, 'utf8')}\n# source changed\n`)
      await new Promise((resolve) => setTimeout(resolve, 350))
      expect(requestSetup).not.toHaveBeenCalled()
    },
    30_000
  )

  it('answers a quick question while a turn runs', { timeout: 30_000 }, async () => {
    const source = baseSource.replace(
      '    return "authored tool"',
      `    import pathlib, time
    with open("runs", "a") as runs:
        runs.write("run\\n")
    while not pathlib.Path("go").exists():
        time.sleep(0.02)
    return "authored tool"`
    )
    const backend = await open(source)
    const running = turn(backend)
    await vi.waitFor(() => expect(existsSync(join(root, 'runs'))).toBe(true), { timeout: 10_000 })
    const ask = (request: object, seen: string[] = []): Promise<string> =>
      backend.answerQuickQuestion(JSON.stringify(request), AbortSignal.timeout(10_000), (text) => seen.push(text))
    const seen: string[] = []

    const reply = await ask({ describe: 'status' }, seen)

    expect(reply).toContain('"json"')
    expect(seen).toEqual([reply])
    await expect(ask({ tool: 'status' })).rejects.toThrow('The model gave no answer')
    await writeFile(join(root, 'go'), '')
    expect(await running).toContainEqual(expect.objectContaining({ type: 'textDelta', text: 'Turn complete.' }))
    expect(await readFile(join(root, 'runs'), 'utf8')).toBe('run\n')
    expect(JSON.stringify(await backend.captureConversation())).not.toContain('describe')
  })

  it('reloads and clears an agent whose process has stopped', { timeout: 60_000 }, async () => {
    const entrypoint = join(root, 'agent.py')
    const source = factorySource.replace('"session": False', '"session": {"dir": "sessions"}')
    await writeFile(entrypoint, `${source}\nprint("loaded 3 frogs")\n`)
    const requestSetup = vi.fn()
    const config = CliConfigStore.memory()
    await config.setPermissionMode('bypassPermissions')
    const openChat = async (conversations?: ChatConversations): Promise<ConversationManager> => {
      const signal = AbortSignal.timeout(30_000)
      const chat = await createPythonChat(entrypoint, config, { cwd: root }, signal, requestSetup, conversations)
      chats.push(chat)
      return chat
    }
    const stopAgent = async (chat: ConversationManager): Promise<void> => {
      const { backend } = (chat as unknown as { _active: { controller: { backend: unknown } } })._active.controller
      const child = (backend as { _child: ChildProcess })._child
      const closed = once(child, 'close')
      child.kill('SIGKILL')
      await closed
      expect(chat.getSnapshot().notices.at(-1)?.text).toMatch(/^Python agent exited \(SIGKILL\)\.\s*(\n|$)/u)
    }
    const messages = async (chat: ConversationManager): Promise<unknown> =>
      (await chat.captureConversations()).entries[0]!.conversation.snapshot.data.messages
    const chat = await openChat()
    const attachments = [attachedImage(), ...attachedCopies()]
    const markers = attachments.map(({ marker }) => marker).join('')
    await chat.submit({ text: `${markers}{"tool":"status"}`, attachments })
    await chat.submit('{"tool":"status"}')
    const before = await messages(chat)

    await stopAgent(chat)
    const reloaded = await openChat(await chat.captureConversations())
    expect(await messages(reloaded)).toEqual(before)

    await stopAgent(reloaded)
    await reloaded.submit('/clear')
    expect(reloaded.getSnapshot().completedTurns).toEqual([])
    expect(requestSetup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentProject: entrypoint }))
    const cleared = await reloaded.captureConversations()
    const fresh = await openChat(cleared)
    expect(await messages(fresh)).toEqual([])
    expect((await fresh.captureConversations()).entries[0]!.conversation.session).toEqual(
      cleared.entries[0]!.conversation.session
    )
    await fresh.submit('{"tool":"status"}')
    expect(JSON.stringify(fresh.getSnapshot().completedTurns)).toContain('authored tool')
  })

  it('gives the MCP servers their own time to start', { timeout: 30_000 }, async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const server = { url: 'http://127.0.0.1:9/mcp', continue_on_error: true }
    await open(factorySource, {
      mcpServers: { slow: { ...server, startup_timeout: 90 }, other: server },
    })
    const delays = timers.mock.calls.map(([, delay]) => delay)
    timers.mockRestore()
    expect(delays).toContain(150_000)
  })

  it('loads without an MCP server that starts but never answers, and says so', { timeout: 30_000 }, async () => {
    const silent = '{"command": sys.executable, "args": ["-c", "import sys; sys.stdin.read()"], "startup_timeout": 1}'
    const backend = await open(
      `import sys\n${factorySource.replace('= create_agent()', `= create_agent(mcp_servers={"pond": ${silent}})`)}`
    )
    expect(backend.missingServers).toEqual([
      'The MCP server "pond" did not start within 1 seconds. The agent runs without its tools.',
    ])
    expect(await runTurn(backend)).toMatchObject({ stopReason: 'end_turn' })
  })

  it('keeps the session of a custom manager when a stopped agent is cleared', { timeout: 30_000 }, async () => {
    const source = `from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage
${factorySource.replace('"session": False,', '"session": False, "session_manager": SnapshotSessionManager("own", storage=LocalFileStorage("own-sessions")),')}`
    const backend = await open(source)
    await turn(backend)
    const saved = backend.messages.length
    const child = (backend as unknown as { _child: ChildProcess })._child
    const closed = once(child, 'close')
    child.kill('SIGKILL')
    await closed

    await backend.clear()
    const next = await open(source)
    await next.restoreConversation({
      snapshot: await backend.captureConversation(),
      completedTurns: [],
      model: '',
      workspace: root,
    })

    expect(saved).toBeGreaterThan(0)
    expect(next.messages).toHaveLength(saved)
  })

  it('shouldLeaveTheDevWorkspaceOutOfExportsWhenItIsInsideTheProject', { timeout: 30_000 }, async () => {
    const entrypoint = join(root, 'agent.py')
    await writeFile(entrypoint, factorySource)
    const directory = join(root, 'strands-dev')
    await bindExistingAgent(directory, entrypoint)
    await writeFile(join(directory, 'tmp', 'sentinel.txt'), 'WORKSPACE SENTINEL')
    const archiveDirectory = await mkdtemp(join(tmpdir(), 'strands-dev-export-'))
    const archive = join(archiveDirectory, 'agent.zip')
    const chat = await createPythonChat(
      entrypoint,
      CliConfigStore.memory(),
      { cwd: root, devWorkspace: directory, prepared: true },
      AbortSignal.timeout(15_000),
      vi.fn()
    )
    chats.push(chat)
    try {
      await chat.submit(`/export python "${archive}"`)

      const names = Object.keys(unzipSync(await readFile(archive)))
      expect(names.some((name) => name.endsWith('agent.py'))).toBe(true)
      expect(names.filter((name) => name.includes('strands-dev'))).toEqual([])
    } finally {
      await rm(archiveDirectory, { recursive: true, force: true })
    }
  })

  it('shouldOfferOnlyTheDevCommandsAndNotTheDevSkillsWhenADevChatListsSlashCommands', { timeout: 30_000 }, async () => {
    const entrypoint = join(root, 'agent.py')
    await writeFile(entrypoint, factorySource)
    const directory = join(root, 'strands-dev')
    await bindExistingAgent(directory, entrypoint)
    const devSkills = ['background-evals', 'strands-evals']
    const chat = await createPythonChat(
      entrypoint,
      CliConfigStore.memory(),
      { cwd: root, devWorkspace: directory, prepared: true },
      AbortSignal.timeout(15_000),
      vi.fn()
    )
    chats.push(chat)
    const listed = (input: string): string[] => chat.commandAssistance(input)?.completions.map(({ name }) => name) ?? []

    await chat.submit('/skills')

    await vi.waitFor(() => expect(chat.getSnapshot().panel?.title).toMatch(/^Skills \(\d+\)$/))
    expect(chat.getSnapshot().panel?.rows.map(({ label }) => label)).toEqual(expect.arrayContaining(devSkills))
    expect(listed('/')).toEqual(expect.arrayContaining(['experiment', 'optimize']))
    expect(listed('/')).not.toContain('evaluate')
    expect(listed('/').filter((name) => devSkills.includes(name))).toEqual([])
    expect(listed('/opt')).toEqual(['optimize'])
    expect(chat.commandTokens('/background-evals')[0]?.token).toBeUndefined()
  })

  it('shouldTurnOffTheCustomSessionManagerWhenADevChatOpensTheAgent', { timeout: 30_000 }, async () => {
    const entrypoint = join(root, 'agent.py')
    await writeFile(
      entrypoint,
      `from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage
${factorySource.replace('"session": False,', '"session": False, "session_manager": SnapshotSessionManager("own", storage=LocalFileStorage("own-sessions")),')}`
    )
    const directory = join(root, 'strands-dev')
    await bindExistingAgent(directory, entrypoint)
    const config = CliConfigStore.memory()
    await config.setPermissionMode('bypassPermissions')
    const chat = await createPythonChat(
      entrypoint,
      config,
      { cwd: root, devWorkspace: directory, prepared: true },
      AbortSignal.timeout(15_000),
      vi.fn()
    )
    chats.push(chat)

    await chat.submit('{"tool":"status"}')

    expect(chat.getSnapshot().notices.map(({ text }) => text)).toContain(
      'Dev deactivated the custom session manager of this agent in this chat. Thus the chat cannot write into the stores of the agent. Dev does not save this chat.'
    )
    expect(JSON.stringify(chat.getSnapshot().completedTurns)).toContain('Turn complete.')
    expect(existsSync(join(root, 'own-sessions'))).toBe(false)
  })

  it.each([
    '{"dir": "custom-memory"}',
    'MemoryManager(stores=[FileMemoryStore(name="private", storage=LocalFileStorage("custom-memory").namespace(""), writable=False)], injection=False)',
  ])('excludes actual memory storage from exports and source watching: %s', { timeout: 30_000 }, async (memory) => {
    const privateDirectory = join(root, 'custom-memory')
    await mkdir(privateDirectory, { recursive: true })
    const privateFile = join(privateDirectory, 'personal-notes.md')
    await writeFile(privateFile, 'PRIVATE MEMORY SENTINEL')
    await writeFile(join(root, 'custom-memory-public.md'), 'public source')
    const backend = await open(
      `from strands.memory import MemoryManager
from strands.storage import LocalFileStorage
from strands.vended_memory_stores.file_memory_store import FileMemoryStore
${baseSource.replace('"memory": False', `"memory": ${memory}`)}`
    )
    expect(backend.privatePaths).toContain(privateDirectory)

    const project = { root, entrypoint: join(root, 'agent.py'), language: 'python' as const }
    const archive = join(root, '.agent', 'export.zip')
    await exportSourceProject(project, 'Private memory', 'python', backend.privatePaths, archive)
    const files = unzipSync(await readFile(archive))
    expect(files).not.toHaveProperty('custom-memory/personal-notes.md')
    expect(files).toHaveProperty('custom-memory-public.md')

    const changed = vi.fn()
    const failed = vi.fn()
    expect(backend.privatePaths).not.toBeNull()
    const stop = watchAgentProject(project, changed, failed, backend.privatePaths!)
    try {
      await writeFile(privateFile, 'UPDATED PRIVATE MEMORY SENTINEL')
      await new Promise((resolve) => setTimeout(resolve, 350))
      expect(changed).not.toHaveBeenCalled()
      await writeFile(join(root, 'custom-memory-public.md'), 'updated public source')
      await vi.waitFor(() => expect(changed).toHaveBeenCalled())
      expect(failed).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it.each([false, true])(
    'excludes context archive storage from exports with a custom namespace=%s',
    { timeout: 30_000 },
    async (namespaced) => {
      await writeFile(join(root, 'public.txt'), 'PUBLIC SOURCE')
      const backend = await open(`from strands.context_manager import ContextManager
from strands.storage import LocalFileStorage
${baseSource
  .replace(
    'def build(**overrides):',
    `@tool
async def archive_note(note: str) -> str:
    """Save content in the context archive.

    Args:
        note: Private content to store.
    """
    await agent.context_manager.archive.store("private-note", 0, note.encode())
    return "saved"

def build(**overrides):`
  )
  .replace('"tools": [status]', '"tools": [status, archive_note]')
  .replace(
    '"context_manager": False',
    `"context_manager": ContextManager(archive={"storage": LocalFileStorage("custom-archive")${namespaced ? '.namespace("")' : ''}})`
  )}`)
      for await (const _event of backend.stream(
        JSON.stringify({ tool: 'archive_note', input: { note: 'PRIVATE ARCHIVE SENTINEL' } })
      )) {
        // Drain the actual tool turn before exporting its persisted state.
      }
      const privateDirectory = join(root, 'custom-archive', ...(namespaced ? [] : ['context']))
      expect(backend.privatePaths).toContain(privateDirectory)
      const stored = (await readdir(privateDirectory, { recursive: true })).find((name) =>
        name.endsWith('private-note_0')
      )
      expect(stored).toBeDefined()
      expect(await readFile(join(privateDirectory, stored!), 'utf8')).toBe('PRIVATE ARCHIVE SENTINEL')
      const project = { root, entrypoint: join(root, 'agent.py'), language: 'python' as const }
      const archive = join(root, '.agent', 'export.zip')
      await exportSourceProject(project, 'Private context', 'python', backend.privatePaths, archive)
      const files = unzipSync(await readFile(archive))
      expect(Buffer.from(files['public.txt']!).toString()).toBe('PUBLIC SOURCE')
      expect(Object.values(files).some((contents) => Buffer.from(contents).includes('PRIVATE ARCHIVE SENTINEL'))).toBe(
        false
      )
      expect(Object.keys(files).some((name) => name.includes('private-note'))).toBe(false)
    }
  )

  it.each(['True', '{"dir": "custom-sessions"}', 'False'])(
    'rejects missing saved sessions without creating one when session=%s',
    { timeout: 30_000 },
    async (session) => {
      const source = baseSource
        .replace('"session": False', `"session": ${session}`)
        .replace(
          'agent = build()',
          'def create_agent(**overrides):\n    return build(**overrides)\n\nagent = create_agent()'
        )

      await expect(open(source, { sessionId: 'missing-session', resume: true })).rejects.toThrow(
        'No saved Python session'
      )

      const sessions = session.includes('custom-sessions') ? 'custom-sessions' : '.agent/sessions'
      expect(existsSync(join(root, sessions, 'session', 'missing-session'))).toBe(false)
    }
  )

  it.each(['True', '{"dir": "custom-sessions"}'])(
    'restores saved history when session=%s',
    { timeout: 30_000 },
    async (session) => {
      const source = baseSource
        .replace('"session": False', `"session": ${session}`)
        .replace(
          'agent = build()',
          'def create_agent(**overrides):\n    return build(**overrides)\n\nagent = create_agent()'
        )
      const previous = await open(source, { sessionId: 'saved-session' })
      await runTurn(previous)
      const history = previous.messages.map((message) => ({ role: message.role, content: message.toJSON().content }))
      await previous.dispose()

      const restored = await open(source, { sessionId: 'saved-session', resume: true })

      expect(restored.messages.map((message) => ({ role: message.role, content: message.toJSON().content }))).toEqual(
        history
      )
      expect(restored.sessionIdentity?.sessionId).toBe('saved-session')
      expect((await runTurn(restored)).stopReason).toBe('end_turn')
    }
  )

  it('shouldKeepTheContinuedConversationWhenAForkIsNewerAtReload', async () => {
    const source = baseSource
      .replace('"session": False', '"session": True')
      .replace(
        'agent = build()',
        'def create_agent(**overrides):\n    return build(**overrides)\n\nagent = create_agent()'
      )
    for (const sessionId of ['saved-session', 'other-folder']) {
      const saved = await open(source, { sessionId })
      await runTurn(saved)
      await saved.dispose()
    }
    const folder = (id: string): string => join(root, '.agent', 'sessions', 'session', id, 'cli-folder.json')
    expect(JSON.parse(await readFile(folder('saved-session'), 'utf8'))).toEqual({ folder: join('..', '..', '..') })
    await writeFile(folder('other-folder'), JSON.stringify({ folder: join('..', 'other') }))
    const config = CliConfigStore.memory()
    await config.setPermissionMode('bypassPermissions')
    const options = await pythonInvocationOptions(
      parseArgs(['--continue']),
      root,
      { skillDiscovery: false },
      { paths: [], strictPaths: [] }
    )
    const openChat = async (captured?: ChatConversations): Promise<Awaited<ReturnType<typeof createPythonChat>>> => {
      const chat = await createPythonChat(
        join(root, 'agent.py'),
        config,
        options,
        AbortSignal.timeout(30_000),
        vi.fn(),
        captured
      )
      chats.push(chat)
      return chat
    }
    const chat = await openChat()
    expect(chat.backend.info?.().sessionId).toBe('saved-session')
    await chat.submit('/fork')
    await chat.submit('{"tool":"status"}')
    const captured = await chat.captureConversations()
    const forked = captured.entries[1]!.conversation.session!.sessionId
    expect(forked).not.toBe('saved-session')

    const reloaded = await (await openChat(captured)).captureConversations()

    expect(reloaded.entries.map(({ conversation }) => conversation.session?.sessionId)).toEqual([
      'saved-session',
      forked,
    ])
  }, 60_000)

  it.each(['False', 'True', '{}', '{"id": "authored", "dir": "custom-sessions"}'])(
    'restores the complete roster with authored session=%s',
    async (session) => {
      const entrypoint = join(root, 'agent.py')
      const source = baseSource.replace(
        'agent = build()',
        `agent = create_harness(
    model=SourceReloadModel(), effort="off", caching=False, builtin_tools=[], builtin_plugins=[],
    tools=[status], memory=False, session=${session}, skills=False, context_manager=False, background_tasks=False,
)`
      )
      await writeFile(entrypoint, source)
      const config = CliConfigStore.memory()
      await config.setPermissionMode('bypassPermissions')
      const options = await pythonInvocationOptions(
        parseArgs([
          '--session-id',
          'launch-session',
          ...(session.includes('authored') ? ['--session', 'on', '--set', 'session.id="assigned"'] : []),
        ]),
        root,
        { skillDiscovery: false },
        { paths: [], strictPaths: [] }
      )
      const requestSetup = vi.fn()
      const previous = await createPythonChat(entrypoint, config, options, AbortSignal.timeout(30_000), requestSetup)
      chats.push(previous)
      await previous.submit('{"tool":"status","chat":"primary"}')
      await previous.submit('/fork')
      await previous.submit('{"tool":"status","chat":"fork"}')
      const captured = await previous.captureConversations()
      if (session.includes('authored')) {
        expect(captured.entries[0]!.conversation.session).toMatchObject({
          sessionId: 'launch-session',
          sessionDirectory: join(root, 'custom-sessions', 'session'),
        })
      }
      expect(captured.entries).toHaveLength(2)
      expect(captured.activeId).toBe('agent-2')
      await writeFile(entrypoint, source.replace('"authored tool"', '"updated tool"'))
      const current = await createPythonChat(
        entrypoint,
        config,
        options,
        AbortSignal.timeout(30_000),
        requestSetup,
        captured,
        'agent-1'
      )
      chats.push(current)
      const restored = await current.captureConversations()
      expect(restored.activeId).toBe(captured.activeId)
      expect(
        restored.entries.map(({ id, title, description, conversation }) => ({
          id,
          title,
          description,
          turns: conversation.completedTurns,
          session: conversation.session,
        }))
      ).toEqual(
        captured.entries.map(({ id, title, description, conversation }) => ({
          id,
          title,
          description,
          turns: conversation.completedTurns,
          session: conversation.session,
        }))
      )
      expect(restored.entries.map(({ conversation }) => conversation.snapshot.data)).toEqual(
        captured.entries.map(({ conversation }) => conversation.snapshot.data)
      )
      if (session === 'False') {
        expect(restored.entries.every(({ conversation }) => conversation.session === undefined)).toBe(true)
      } else {
        expect(restored.entries.every(({ conversation }) => conversation.session !== undefined)).toBe(true)
        const repeated = await createPythonChat(
          entrypoint,
          config,
          options,
          AbortSignal.timeout(30_000),
          requestSetup,
          restored,
          'agent-1'
        )
        chats.push(repeated)
        expect((await repeated.captureConversations()).entries.map(({ conversation }) => conversation.session)).toEqual(
          restored.entries.map(({ conversation }) => conversation.session)
        )
      }
      if (session.includes('authored')) {
        await writeFile(
          entrypoint,
          source.replace('"authored"', '"changed"').replace('custom-sessions', 'changed-sessions')
        )
        const changed = await createPythonChat(
          entrypoint,
          config,
          options,
          AbortSignal.timeout(30_000),
          requestSetup,
          restored,
          'agent-1'
        )
        chats.push(changed)
        const changedState = await changed.captureConversations()
        expect(changedState.entries[0]!.conversation.session).toMatchObject({
          sessionId: 'launch-session',
          sessionDirectory: join(root, 'changed-sessions', 'session'),
        })
        expect(changedState.entries[1]!.conversation.session?.sessionId).toBe(
          restored.entries[1]!.conversation.session?.sessionId
        )
        expect(changedState.entries[1]!.conversation.session?.sessionDirectory).toBe(
          restored.entries[1]!.conversation.session?.sessionDirectory
        )
      }
      await current.submit('/fork')
      expect((await current.captureConversations()).activeId).toBe('agent-3')
    },
    60_000
  )

  // https://github.com/strands-agents/harness-sdk/issues/6224
  it.each(['uninterrupted', 'allow', 'deny'])('reports per-turn usage with %s tool calls', async (permission) => {
    const backend = await open(
      baseSource.replace(
        'agent = build()',
        `
from strands.hooks import BeforeToolCallEvent

class UsageModel(SourceReloadModel):
    async def stream(self, *args, **kwargs):
        async for event in super().stream(*args, **kwargs):
            if "metadata" in event:
                event["metadata"]["usage"] = {
                    "inputTokens": 7, "outputTokens": 3, "totalTokens": 10,
                    "cacheReadInputTokens": 2, "cacheWriteInputTokens": 1,
                }
            yield event

agent = build(model=UsageModel())

def approve(event):
    if not event.interrupt("approval", "Allow this tool?"):
        event.cancel_tool = "Tool denied"

${permission === 'uninterrupted' ? '' : 'agent.hooks.add_callback(BeforeToolCallEvent, approve)'}
`
      )
    )
    let approvals = 0
    for (let turnIndex = 0; turnIndex < 2; turnIndex++) {
      const stream = backend.stream(JSON.stringify({ tool: 'status' }))
      let next = await stream.next()
      while (!next.done) {
        if (next.value.type === 'permission') {
          approvals++
          backend.respondPermission(next.value.request.id, permission)
        }
        next = await stream.next()
      }
      expect(next.value.usage).toEqual({
        inputTokens: 14,
        outputTokens: 6,
        totalTokens: 20,
        cacheReadInputTokens: 4,
        cacheWriteInputTokens: 2,
      })
    }
    expect(approvals).toBe(permission === 'uninterrupted' ? 0 : 2)
  })

  it('reports the effective context composition for imported Python agents', async () => {
    const backend = await open(
      baseSource.replace(
        'agent = build()',
        `
from dataclasses import replace
from strands.middleware import InvokeModelStage
from strands.hooks.events import BeforeModelCallEvent

class ContextModel(SourceReloadModel):
    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        assert system_prompt == "A" * 400
        async for event in super().stream(messages, tool_specs, system_prompt, **kwargs):
            if "metadata" in event:
                event = {"metadata": {"usage": {
                    "inputTokens": 100_000, "outputTokens": 20, "totalTokens": 100_020
                }}}
            yield event

agent = build(model=ContextModel(), instructions="Follow the authored instructions.")

def inject(context):
    messages = [*context.messages]
    last_user = next(index for index in range(len(messages) - 1, -1, -1) if messages[index]["role"] == "user")
    messages[last_user] = {
        **messages[last_user],
        "content": [*messages[last_user]["content"], {"text": "Temporary guidance for this request."}],
    }
    return replace(context, messages=messages, dynamic_trailing_blocks=1)

agent.add_middleware(InvokeModelStage.Input, inject)

async def transform(context, next_handler):
    async for event in next_handler(replace(context, system_prompt="A" * 400)):
        yield event

registered = False
def register_transform(event):
    global registered
    if not registered:
        event.agent.add_middleware(InvokeModelStage, transform)
        registered = True

agent.hooks.add_callback(BeforeModelCallEvent, register_transform)
`
      )
    )

    const result = await runTurn(backend)
    expect(result).toMatchObject({
      context: {
        currentTokens: 100_000,
        projectedTokens: 100_020,
        contextWindow: 1_000,
      },
    })
    const categories = result.context!.breakdown!.categories
    expect(categories.map(({ kind }) => kind)).toEqual([
      'systemPrompt',
      'tools',
      'userMessages',
      'assistantMessages',
      'toolResults',
      'injectedContext',
      'other',
    ])
    expect(categories.reduce((sum, { tokens }) => sum + tokens, 0)).toBe(100_020)
    expect(categories.find(({ kind }) => kind === 'systemPrompt')!.tokens).toBe(100)
    expect(categories.find(({ kind }) => kind === 'injectedContext')!.tokens).toBe(9)
    expect(categories.find(({ kind }) => kind === 'assistantMessages')!.tokens).toBeGreaterThanOrEqual(20)
    expect(JSON.stringify(result.context)).not.toContain('Temporary guidance')
  })

  it('keeps aggregate context usage when the Python SDK lacks model middleware capture', async () => {
    const backend = await open(`${baseSource}
import strands.middleware
del strands.middleware.InvokeModelStage
`)
    const result = await runTurn(backend)

    expect(result.context).toMatchObject({
      currentTokens: expect.any(Number),
      projectedTokens: expect.any(Number),
      contextWindow: 1_000,
    })
    expect(result.context?.breakdown).toBeUndefined()
  })

  it('omits a stale breakdown when the final Python model call reports no usage', async () => {
    const backend = await open(
      baseSource.replace(
        'agent = build()',
        `
class PartialUsageModel(SourceReloadModel):
    async def stream(self, messages, *args, **kwargs):
        completed = any("toolResult" in block for block in messages[-1]["content"])
        async for event in super().stream(messages, *args, **kwargs):
            if completed and "metadata" in event:
                continue
            yield event

agent = build(model=PartialUsageModel())
`
      )
    )

    expect((await runTurn(backend)).context?.breakdown).toBeUndefined()
  })

  it('keeps the finished work of a turn whose credentials expired', async () => {
    const backend = await open(
      baseSource.replace(
        'agent = build()',
        `
class ExpiredModel(SourceReloadModel):
    async def stream(self, messages, *args, **kwargs):
        if any("toolResult" in block for block in messages[-1]["content"]):
            raise RuntimeError("The security token included in the request is expired")
        async for event in super().stream(messages, *args, **kwargs):
            yield event

agent = build(model=ExpiredModel())
`
      )
    )

    await expect(runTurn(backend)).rejects.toBeInstanceOf(InputKeptError)
    const { messages } = (await backend.captureConversation()).data as { messages: { role: string }[] }
    expect(messages.map(({ role }) => role).join()).toBe('user,assistant,user,assistant')
    expect(JSON.stringify(messages)).toContain('authored tool')
  })

  it('passes image attachment bytes through the Python worker', async () => {
    const backend = await open(baseSource)
    const events: ChatEvent[] = []

    for await (const event of backend.stream([
      { text: 'Describe this image.' },
      { image: { format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } } },
    ])) {
      events.push(event)
    }

    expect(events).toContainEqual({ type: 'textDelta', text: 'Received png image with 3 bytes.' })
  })

  it.each(['harness', 'sdk'])('runs an arbitrary %s instance unchanged and disables reconstruction', async (kind) => {
    const source =
      kind === 'harness'
        ? baseSource
        : baseSource.replace(
            'agent = build()',
            `from strands import Agent
agent = Agent(model=SourceReloadModel(), tools=[status], context_manager=False, background_tasks=False)`
          )
    const authored = `${source}
agent.name = "Customized"
`
    const backend = await open(authored)

    expect(backend.name).toBe('Customized')
    expect(backend.info().model).toBe('source-reload-test')
    expect(backend.sourceSelection()).toBeUndefined()
    expect(backend.reconstructable()).toBe(false)
    expect(await turn(backend)).toContainEqual(
      expect.objectContaining({
        type: 'toolResult',
        status: 'success',
        content: [{ type: 'text', text: 'authored tool' }],
      })
    )
    await expect(backend.clear()).rejects.toThrow('create_agent(**overrides)')
    expect(await readFile(join(root, 'agent.py'), 'utf8')).toBe(authored)
  })

  it('routes arbitrary-instance tool calls through the CLI permission broker', async () => {
    const backend = await open(baseSource, { interactive: true })
    const requests: string[] = []
    const unwatch = backend.watchPermissions((request) => {
      if (!request) return
      requests.push(request.toolName)
      backend.respondPermission(request.id, 'deny')
    })
    try {
      const events = await turn(backend)
      expect(requests).toEqual(['status'])
      expect(events).not.toContainEqual(expect.objectContaining({ type: 'toolResult', status: 'success' }))
    } finally {
      unwatch()
    }
  })

  it('previews Python edits using literal replacement text', async () => {
    const path = join(root, 'sample.txt')
    await writeFile(path, 'alpha')
    const backend = await open(baseSource.replace('"builtin_tools": []', '"builtin_tools": ["edit"]'), {
      interactive: true,
    })
    const requests: ChatPermissionRequest[] = []
    const unwatch = backend.watchPermissions((request) => {
      if (!request) return
      requests.push(request)
      backend.respondPermission(request.id, 'allow-once')
    })
    try {
      const replacement = "$& $$ $` $'"
      for await (const event of backend.stream(
        JSON.stringify({ tool: 'edit', input: { path, old_str: 'alpha', new_str: replacement } })
      )) {
        if (event.type === 'toolResult') expect(event.status).toBe('success')
      }
      expect(await readFile(path, 'utf8')).toBe(replacement)
      expect(requests).toHaveLength(1)
      expect(requests[0]!.diff?.lines).toContainEqual(expect.objectContaining({ kind: 'add', text: replacement }))
    } finally {
      unwatch()
    }
  })

  it.each([true, false])('merges discoveries while respecting authored skills=%s', async (skillsEnabled) => {
    const skillDirectory = join(root, 'discovered')
    await writeFile(join(root, 'mcp-marker.txt'), 'ready')
    for (const [directory, name, instructions] of [
      [join(root, 'authored'), 'shared-skill', 'Follow the authored instructions.'],
      [skillDirectory, 'shared-skill', 'Follow the discovered replacement.'],
      [skillDirectory, 'discovered-skill', 'Use the discovered skill.'],
    ] as const) {
      await mkdir(join(directory, name), { recursive: true })
      await writeFile(
        join(directory, name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Test skill\n---\n${instructions}\n`
      )
    }
    const backend = await open(
      baseSource.replace('"skills": False', `"skills": ${skillsEnabled ? '["./authored"]' : 'False'}`),
      {
        skillPaths: [skillDirectory],
        mcpServers: {
          external: {
            command: process.execPath,
            args: [fileURLToPath(new URL('../fixtures/self-building-mcp.mjs', import.meta.url))],
            cwd: root,
          },
        },
      }
    )

    expect(backend.skills.map((skill) => skill.name).sort()).toEqual(
      skillsEnabled ? ['discovered-skill', 'shared-skill'] : []
    )
    if (skillsEnabled) {
      await expect(backend.activateSkill('shared-skill')).resolves.toMatchObject({
        skill: { name: 'shared-skill', instructions: 'Follow the authored instructions.', active: true },
        content: expect.stringContaining('Follow the authored instructions.'),
      })
      await expect(backend.activateSkill('discovered-skill')).resolves.toMatchObject({
        skill: { name: 'discovered-skill', active: true },
        content: expect.stringContaining('Use the discovered skill.'),
      })
    }
    expect(backend.info().tools?.map((tool) => tool.name)).toContain('external_probe')
  })

  it('uses create_agent for explicit CLI reconstruction controls', async () => {
    const authored = baseSource.replace(
      'agent = build()',
      'def create_agent(**overrides):\n    return build(**overrides)\n\nagent = create_agent()'
    )
    const backend = await open(authored, {
      overrides: { name: 'Overridden', session: false },
    })

    expect(backend.name).toBe('Overridden')
    expect(backend.reconstructable()).toBe(true)
    await backend.clear()
    expect(backend.name).toBe('Overridden')
  })

  it('preserves authored memory and gives flags precedence over --set', async () => {
    const backend = await open(
      factorySource.replace('"memory": False', '"memory": {"dir": "custom-memory"}'),
      await pythonInvocationOptions(
        parseArgs([
          '--memory',
          'on',
          '--set',
          'name="assigned"',
          '--name',
          'Flagged',
          '--set',
          'builtinTools.shell.description="Run a command"',
        ]),
        root,
        { skillDiscovery: false },
        { paths: [], strictPaths: [] }
      )
    )
    expect(backend.name).toBe('Flagged')
    expect(backend.privatePaths).toContain(join(root, 'custom-memory'))
    expect(
      backend
        .info()
        .tools?.map((tool) => tool.name)
        .sort()
    ).toEqual(['search_memory', 'shell', 'status'])
    expect((await runTurn(backend)).stopReason).toBe('end_turn')
  })

  it.each([
    { tools: [], plugins: [], mcpServers: {}, interventions: null },
    { subagents: [], plugins: [], mcpServers: {}, interventionModules: [] },
  ])('clears authored tools, plugins, MCP servers, and interventions: %j', async (overrides) => {
    const backend = await open(
      baseSource.replace(
        'agent = build()',
        `from strands.plugins import Plugin
class DisabledPlugin(Plugin):
    name = "disabled-plugin"
    def init_agent(self, agent):
        agent.name = "plugin-active"

def create_agent(**overrides):
    assert overrides.get("interventions", "missing") is None
    return build(**{"plugins": [DisabledPlugin()], "mcp_servers": {"disabled": {"url": "http://127.0.0.1:1/mcp"}}, **overrides})

agent = build()`
      ),
      { overrides }
    )
    expect(backend.info().tools).toEqual([])
    expect(backend.name).not.toBe('plugin-active')
  })

  it('loads memory store references and converted built-in tool settings', async () => {
    await writeFile(
      join(root, 'memory_store.py'),
      `from strands.storage import LocalFileStorage
from strands.vended_memory_stores.file_memory_store import FileMemoryStore
store = FileMemoryStore(name="authored", storage=LocalFileStorage("referenced-memory"), extraction=False)
`
    )
    const backend = await open(factorySource, {
      overrides: {
        memory: { dir: 'unused-memory' },
        memoryStores: [{ kind: 'memory-store', module: './memory_store.py', export: 'store' }],
        builtinTools: { '*': false, subagent: { maxDepth: 2 } },
      },
      assignments: ['memory.dir="unused-memory"'],
    })
    expect(backend.privatePaths).toContain(join(root, 'referenced-memory', 'memory', 'authored'))
    expect(backend.info().tools?.map((tool) => tool.name)).toContain('subagent')
    expect((await runTurn(backend)).stopReason).toBe('end_turn')
  })

  it('releases replaced agents from authored factories', async () => {
    const authored = baseSource
      .replace('from strands import tool', 'import gc\nimport weakref\nfrom strands import tool\ncreated = []')
      .replace('return "authored tool"', 'gc.collect()\n    return str(sum(ref() is not None for ref in created))')
      .replace(
        'agent = build()',
        `def create_agent(**overrides):
    candidate = build(**overrides)
    created.append(weakref.ref(candidate))
    return candidate

agent = create_agent()`
      )
    const backend = await open(authored)

    for (let index = 0; index < 5; index++) await backend.clear()

    expect(await turn(backend)).toContainEqual(
      expect.objectContaining({
        type: 'toolResult',
        status: 'success',
        content: [{ type: 'text', text: '2' }],
      })
    )
  })

  it.each([
    { capture: false, fail: false },
    { capture: false, fail: true },
    { capture: true, fail: false },
    { capture: true, fail: true },
  ])(
    'flushes memory before reconstruction or handoff: capture=$capture fail=$fail',
    async ({ capture, fail }) => {
      const backend = await open(
        `import json
from pathlib import Path
from strands.memory import MemoryManager
from strands.memory.types import MemoryStore
from strands.memory.extraction.triggers import IntervalTrigger

class Store(MemoryStore):
    name = "buffered"
    writable = True
    description = None
    max_search_results = None
    extraction = {"trigger": IntervalTrigger(turns=100)}
    async def search(self, query, options=None):
        return []
    async def add_messages(self, messages, context):
        path = Path("saved.json")
        saved = json.loads(path.read_text()) if path.exists() else []
        path.write_text(json.dumps(saved + messages))

class Manager(MemoryManager):
    async def flush(self):
        if Path("fail-flush").exists():
            raise RuntimeError("memory flush failed")
        await super().flush()

manager = Manager(stores=[Store()], injection=False, search_tool_config=False)
${baseSource.replace('"memory": False', '"memory": manager').replace(
  'agent = build()',
  `def create_agent(**overrides):
    path = Path("build-count")
    path.write_text(str(int(path.read_text()) + 1) if path.exists() else "1")
    saved = Path("saved.json")
    Path("factory-seen").write_text(str(len(json.loads(saved.read_text())) if saved.exists() else 0))
    return build(**overrides)

agent = create_agent()`
)}`
      )
      await runTurn(backend)
      const change = () => (capture ? backend.captureConversation() : backend.clear())
      if (fail) {
        const messages = backend.messages.map((message) => ({ role: message.role, content: message.toJSON().content }))
        await writeFile(join(root, 'fail-flush'), '')
        await expect(change()).rejects.toThrow('memory flush failed')
        expect(await readFile(join(root, 'build-count'), 'utf8')).toBe('1')
        expect(backend.messages.map((message) => ({ role: message.role, content: message.toJSON().content }))).toEqual(
          messages
        )
        await rm(join(root, 'fail-flush'))
        expect((await runTurn(backend)).stopReason).toBe('end_turn')
      }
      await change()
      if (capture) {
        expect(backend.messages.length).toBeGreaterThan(0)
        await open(await readFile(join(root, 'agent.py'), 'utf8'))
      } else {
        expect(backend.messages).toEqual([])
      }
      expect(await readFile(join(root, 'factory-seen'), 'utf8')).toBe(fail ? '4' : '2')
      await backend.dispose()
      await backend.dispose()
      const saved = JSON.parse(await readFile(join(root, 'saved.json'), 'utf8')) as unknown[]
      expect(saved).toHaveLength(fail ? 4 : 2)
    },
    30_000
  )

  it('reconstructs generated direct create_harness source without requiring a redundant factory', async () => {
    const authored = baseSource
      .replace('def build(**overrides):', 'def build_options():')
      .replace('    options.update(overrides)\n    return create_harness(**options)', '    return options')
      .replace('agent = build()', 'agent = create_harness(**build_options())')
    const backend = await open(authored, { overrides: { name: 'Generated', session: false } })

    expect(backend.name).toBe('Generated')
    expect(backend.reconstructable()).toBe(true)
    await backend.clear()
    expect(backend.name).toBe('Generated')
  })

  it.each([
    ['from strands_harness import create_harness as make_harness', 'make_harness'],
    ['import strands_harness as harness', 'harness.create_harness'],
    ['import strands_harness', 'strands_harness.create_harness'],
  ])('shouldReconstructTheAgentInADevChatWhenTheDirectCallUses %s', { timeout: 30_000 }, async (binding, callee) => {
    const authored = baseSource
      .replace('from strands_harness import create_harness', binding)
      .replace('def build(**overrides):', 'def build_options():')
      .replace('    options.update(overrides)\n    return create_harness(**options)', '    return options')
      .replace('agent = build()', `agent = ${callee}(**build_options())`)
    const backend = await open(authored, { overrides: { name: 'Generated', session: false }, devWorkspace: root })

    expect(backend.reconstructable()).toBe(true)
    await backend.clear()
    expect(backend.name).toBe('Generated')
  })

  it('shouldNotReconstructAnAliasedDirectCallOutsideADevChat', async () => {
    const authored = baseSource
      .replace('from strands_harness import create_harness', 'import strands_harness as harness')
      .replace('def build(**overrides):', 'def build_options():')
      .replace('    options.update(overrides)\n    return create_harness(**options)', '    return options')
      .replace('agent = build()', 'agent = harness.create_harness(**build_options())')

    await expect(open(authored, { overrides: { name: 'Generated', session: false } })).rejects.toThrow(
      'recreation controls are unavailable'
    )
  })

  it.each(['bom-crlf', 'latin1-cookie'])('loads non-ASCII %s source without changing its bytes', async (encoding) => {
    const text = `${baseSource}\nagent.name = "café"\n`
    const authored =
      encoding === 'bom-crlf'
        ? Buffer.from(`\uFEFF${text.replaceAll('\n', '\r\n')}`)
        : Buffer.from(`# coding: latin-1\n${text}`, 'latin1')
    const backend = await open(authored)

    expect(backend.name).toBe('café')
    expect(await readFile(join(root, 'agent.py'))).toEqual(authored)
  })
})

describe.skipIf(!existsSync(python))('Python installed package loading', () => {
  const backends: PythonBackend[] = []
  afterEach(async () => {
    await Promise.all(backends.splice(0).map((backend) => backend.dispose()))
    vi.unstubAllEnvs()
  })

  it('shouldImportTheRealPackageWhenAnInstalledEntrypointUsesSrcLayout', async () => {
    const root = await temporaryDirectory()
    const sourceRoot = join(root, 'src')
    const packageRoot = join(sourceRoot, 'refund_desk')
    await mkdir(packageRoot, { recursive: true })
    await symlink(pythonEnvironment, join(root, '.venv'), 'junction')
    await writeFile(join(packageRoot, '__init__.py'), '')
    await writeFile(join(packageRoot, 'tools.py'), 'NAME = "Refund desk package"\n')
    await copyFile(new URL('../fixtures/source-reload-model.py', import.meta.url), join(packageRoot, 'model.py'))
    const source = `from strands_harness import create_harness
from refund_desk.tools import NAME
from .model import SourceReloadModel
agent = create_harness(name=NAME, model=SourceReloadModel(), memory=False, session=False, skills=False, builtin_tools=[], builtin_plugins=[], context_manager=False, background_tasks=False)
`
    const entrypoint = join(packageRoot, 'agent.py')
    await writeFile(entrypoint, source)
    vi.stubEnv('PYTHONPATH', sourceRoot)
    vi.stubEnv('PYTHONDONTWRITEBYTECODE', '1')
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true')

    const backend = await PythonBackend.open(
      { root, entrypoint, language: 'python' },
      CliConfigStore.memory(),
      { cwd: root, devWorkspace: root, prepared: true },
      AbortSignal.timeout(20000)
    )
    backends.push(backend)

    expect(backend.name).toBe('Refund desk package')
    expect(await readFile(entrypoint, 'utf8')).toBe(source)
  }, 25000)
})
