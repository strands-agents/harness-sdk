import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { ChatController } from '../../src/ui/chat/controller.js'
import { type ChatBackend, type ChatEvent, type ChatRunResult, type ChatTask } from '../../src/agent/types.js'
import { ConversationManager } from '../../src/ui/chat/conversations.js'
import { AgentMessaging } from '../../src/agent/messaging.js'
import type { McpServerInfo } from '../../src/agent/mcp.js'
import type { ConversationManagerOptions } from '../../src/ui/chat/conversations.js'
import { changingSnapshot, WaitingChat } from '../../src/ui/chat/waiting-chat.js'
import * as configWatch from '../../src/config/watch.js'
import { DEFAULT_CHAT_SETTINGS, type ChatSettings } from '../../src/config/settings.js'
import * as projectWatch from '../../src/project/watch.js'
import type { VoiceInput, VoiceSessionSnapshot, VoiceSupervisorRequest } from '../../src/agent/voice.js'
import type { VoiceReadiness } from '../../src/agent/voice-readiness.js'
import { canDownloadUv } from '../../src/agent/voice-uv.js'

function backend(
  id: string,
  run: (prompt: string) => AsyncGenerator<ChatEvent, ChatRunResult, undefined>,
  name = 'Strands harness'
): ChatBackend {
  return {
    id,
    name,
    protocol: 'strands',
    stream: run,
    cancel: vi.fn(),
    dispose: vi.fn(),
  }
}

describe('ConversationManager', () => {
  it('shouldForwardChangedFilesWithoutClaimingSuccessBeforeReload', async () => {
    let changed: (paths: readonly string[]) => void = () => undefined
    const watcher = vi.spyOn(projectWatch, 'watchAgentProject').mockImplementation((_project, onChange) => {
      changed = onChange
      return () => undefined
    })
    const primary = new ChatController(backend('primary', emptyRun))
    const reloadProject = vi.fn()
    const manager = new ConversationManager(primary, {
      fork: async () => primary,
      project: { root: '/project', entrypoint: '/project/agent.ts', language: 'typescript' },
      projectPrivatePaths: [],
      reloadProject,
    })
    try {
      manager.markReloaded(['earlier.ts'])
      changed(['agent.ts'])
      expect(reloadProject).toHaveBeenCalledExactlyOnceWith('agent-1', ['agent.ts'])
      expect(manager.getSnapshot().runtime.reloadStatus).toBeUndefined()
      manager.markReloaded(['agent.ts'])
      expect(manager.getSnapshot().runtime.reloadStatus).toBe('↻ agent.ts reloaded · session kept')
    } finally {
      await manager.dispose()
      watcher.mockRestore()
    }
  })

  // A manager that watches cli.toml, checked after that file changed.
  const afterCliTomlChanged = async (
    watch: Omit<NonNullable<ConversationManagerOptions['configWatch']>, 'path'>,
    check: (chat: {
      manager: ConversationManager
      primary: ChatController
      reloadProject: ReturnType<typeof vi.fn>
      watcher: unknown
    }) => Promise<void>
  ): Promise<void> => {
    let changed: () => void = () => undefined
    const watcher = vi.spyOn(configWatch, 'watchConfigFile').mockImplementation((_path, onChange) => {
      changed = onChange
      return () => undefined
    })
    const primary = new ChatController(backend('primary', emptyRun))
    const reloadProject = vi.fn()
    const manager = new ConversationManager(primary, {
      fork: async () => primary,
      reloadProject,
      configWatch: { path: '/home/.strands/cli.toml', ...watch },
    })
    try {
      changed()
      await check({ manager, primary, reloadProject, watcher })
    } finally {
      await manager.dispose()
      watcher.mockRestore()
    }
  }

  it.each([
    ['the profile changed', true, [['agent-1', ['cli.toml']]]],
    ['the profile is unchanged', false, []],
  ])('shouldReloadTheChatOnlyWhenACliTomlChangeMeans%s', async (_name, profileChanged, reloads) => {
    const profileReloaded = vi.fn(async () => profileChanged)
    await afterCliTomlChanged({ changed: profileReloaded }, async ({ reloadProject, watcher }) => {
      await vi.waitFor(() => expect(profileReloaded).toHaveBeenCalledOnce())
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(reloadProject.mock.calls).toEqual(reloads)
      expect(watcher).toHaveBeenCalledWith('/home/.strands/cli.toml', expect.any(Function))
    })
  })

  it('shouldReloadForAChangeOfTheHarnessThatCliTomlNames', async () => {
    const callbacks = new Map<string, () => void>()
    const watcher = vi.spyOn(configWatch, 'watchConfigFile').mockImplementation((path, onChange) => {
      callbacks.set(path, onChange)
      return () => void callbacks.delete(path)
    })
    onTestFinished(() => watcher.mockRestore())
    const primary = new ChatController(backend('primary', emptyRun))
    const reloadProject = vi.fn()
    let harness = '/harnesses/first/harness.json'
    const manager = new ConversationManager(primary, {
      fork: async () => primary,
      reloadProject,
      configWatch: { path: '/cli.toml', alsoWatch: () => [harness], changed: async () => true },
    })
    onTestFinished(() => manager.dispose())
    harness = '/harnesses/second/harness.json'
    callbacks.get('/cli.toml')!()
    await vi.waitFor(() => expect([...callbacks.keys()]).toEqual(['/cli.toml', harness]))
    callbacks.get(harness)!()
    await vi.waitFor(() => expect(reloadProject).toHaveBeenLastCalledWith('agent-1', ['harness.json']))
  })

  it('shouldApplySavedSettingsToTheOpenChatWithoutAReload', async () => {
    const settings = (): ChatSettings => ({ ...DEFAULT_CHAT_SETTINGS, frogTheme: 'spectre' })
    await afterCliTomlChanged({ changed: async () => false, settings }, async ({ primary, reloadProject }) => {
      await vi.waitFor(() => expect(primary.getSnapshot().settings.frogTheme).toBe('spectre'))
      expect(reloadProject).not.toHaveBeenCalled()
    })
  })

  it('shouldShowTheReasonAndKeepTheChatWhenACliTomlChangeCannotBeRead', async () => {
    const changed = async (): Promise<boolean> => {
      throw new Error('invalid TOML on line 3')
    }
    await afterCliTomlChanged({ changed }, async ({ manager, reloadProject }) => {
      await vi.waitFor(() =>
        expect(manager.getSnapshot().panel).toMatchObject({
          kind: 'error',
          title: 'live reload failed',
          rows: [{ label: '/home/.strands/cli.toml', description: 'invalid TOML on line 3' }],
        })
      )
      expect(reloadProject).not.toHaveBeenCalled()
    })
  })

  it('opens MCP failure details and retries through the active conversation', async () => {
    let server: McpServerInfo = {
      name: 'docs',
      state: 'failed',
      transport: 'streamable-http',
      target: 'https://example.test/mcp',
      source: '/workspace/.strands/mcp.json',
      canRetry: true,
      error: 'connect ECONNREFUSED',
    }
    const setEnabled = vi.fn(async () => {
      server = { ...server, state: 'connected', toolCount: 2 }
      delete server.error
      return undefined
    })
    const primary = new ChatController(backend('primary', emptyRun), {
      mcp: {
        paths: [],
        warnings: [],
        list: async () => [server],
        setEnabled,
        dispose: async () => undefined,
      },
    })
    const manager = new ConversationManager(primary, { fork: async () => primary })
    try {
      await manager.submit('/mcp')
      const listId = manager.getSnapshot().panel?.id
      expect(manager.openMcpDetail('docs')).toBe(true)
      expect(manager.getSnapshot().panel).toMatchObject({
        kind: 'detail',
        title: 'MCP: docs',
        body: 'Full error\nconnect ECONNREFUSED',
        rows: expect.arrayContaining([{ label: 'Source', description: '/workspace/.strands/mcp.json' }]),
      })
      expect(manager.dismissPanel()).toBe(true)
      expect(manager.getSnapshot().panel?.id).toBe(listId)
      expect(await manager.retryMcpServer('docs')).toBe(true)
      expect(setEnabled).toHaveBeenCalledExactlyOnceWith('docs', true)
      expect(manager.getSnapshot().panel).toMatchObject({
        id: listId,
        kind: 'mcp',
        rows: [{ label: 'docs', badge: { text: 'connected' } }],
      })
    } finally {
      await manager.dispose()
    }
  })

  it('does not dispatch MCP actions behind a manager panel or after closing', async () => {
    const primary = new ChatController(backend('primary', emptyRun))
    const details = vi.spyOn(primary, 'openMcpDetail').mockReturnValue(true)
    const retry = vi.spyOn(primary, 'retryMcpServer').mockResolvedValue(true)
    const manager = new ConversationManager(primary, { fork: async () => primary })
    try {
      await manager.submit('/agents')
      expect(manager.openMcpDetail('docs')).toBe(false)
      expect(await manager.retryMcpServer('docs')).toBe(false)
      manager.dismissPanel()
      manager.close()
      expect(manager.openMcpDetail('docs')).toBe(false)
      expect(await manager.retryMcpServer('docs')).toBe(false)
      expect(details).not.toHaveBeenCalled()
      expect(retry).not.toHaveBeenCalled()
    } finally {
      await manager.dispose()
    }
  })

  it('refreshes project source immediately and reloads after active work finishes', async () => {
    let changed!: () => void
    const stopWatching = vi.fn()
    const watch = vi.spyOn(projectWatch, 'watchAgentProject').mockImplementation((_project, onChange) => {
      changed = () => onChange(['agent.ts'])
      return stopWatching
    })
    const root = await mkdtemp(join(tmpdir(), 'strands-live-reload-'))
    const entrypoint = join(root, 'agent.ts')
    const helper = join(root, 'helper.ts')
    await writeFile(entrypoint, "createHarness({ name: 'Before' })\n")
    await writeFile(helper, "export const name = 'Before'\n")
    let finish!: () => void
    const active = new Promise<void>((resolve) => {
      finish = resolve
    })
    const primary = new ChatController(
      backend('primary', async function* () {
        yield { type: 'textDelta', text: 'Working' }
        await active
        return { stopReason: 'endTurn' }
      }),
      {
        configurationSource: () => ({
          preferredLanguage: 'typescript',
          documents: {
            typescript: {
              source: readFileSync(entrypoint, 'utf8'),
              generated: false,
              path: entrypoint,
            },
            python: { source: 'agent = create_harness()', generated: true },
          },
          project: { root, entrypoint },
        }),
      }
    )
    const reloadProject = vi.fn()
    const manager = new ConversationManager(primary, {
      fork: async () => primary,
      project: { root, entrypoint, language: 'typescript' },
      reloadProject,
    })
    try {
      const running = manager.submit('Keep working')
      await vi.waitFor(() => expect(manager.busy).toBe(true))
      await writeFile(entrypoint, "createHarness({ name: 'After' })\n")
      changed()
      await vi.waitFor(
        () => expect(manager.getSnapshot().configuration?.documents.typescript.source).toContain('After'),
        { timeout: 5_000 }
      )
      expect(reloadProject).not.toHaveBeenCalled()

      finish()
      await running
      await vi.waitFor(() => expect(reloadProject).toHaveBeenCalledWith('agent-1', expect.any(Array)), {
        timeout: 5_000,
      })

      reloadProject.mockClear()
      await writeFile(helper, "export const name = 'After'\n")
      changed()
      await vi.waitFor(() => expect(reloadProject).toHaveBeenCalledWith('agent-1', expect.any(Array)), {
        timeout: 5_000,
      })
    } finally {
      finish()
      await manager.dispose()
      watch.mockRestore()
      await rm(root, { recursive: true, force: true })
      expect(stopWatching).toHaveBeenCalledOnce()
    }
  })

  it('refuses a setup capture while another conversation is running', async () => {
    const snapshot = {
      scope: 'agent' as const,
      schemaVersion: '1.0',
      createdAt: new Date().toISOString(),
      data: {},
      appData: {},
    }
    const primary = new ChatController({
      ...backend('primary', emptyRun),
      captureConversation: async () => snapshot,
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fork = new ChatController({
      ...backend('fork', async function* () {
        yield { type: 'textDelta', text: 'Working' }
        await gate
        return { stopReason: 'endTurn' }
      }),
      captureConversation: async () => snapshot,
    })
    const manager = new ConversationManager(primary, { fork: async () => fork })
    try {
      await manager.submit('/fork')
      const running = manager.submit('Keep working')
      await vi.waitFor(() => expect(manager.busy).toBe(true))
      await expect(manager.captureConversations()).rejects.toThrow('all conversations')
      release()
      await running
      await expect(manager.captureConversations()).resolves.toMatchObject({
        entries: [{ conversation: { snapshot } }, { conversation: { snapshot } }],
      })
    } finally {
      release()
      await manager.dispose()
    }
  })

  it('reloads a changed project after fork startup settles', async () => {
    const root = process.cwd()
    const entrypoint = join(root, 'agent.ts')
    const primary = new ChatController(backend('primary', emptyRun))
    const fork = new ChatController(backend('fork', emptyRun))
    let notifyChange!: () => void
    const watch = vi.spyOn(projectWatch, 'watchAgentProject').mockImplementation((_project, onChange) => {
      notifyChange = () => onChange(['agent.ts'])
      return () => {}
    })
    let finish!: (controller: ChatController) => void
    const pendingFork = new Promise<ChatController>((resolve) => {
      finish = resolve
    })
    const reloadProject = vi.fn()
    const manager = new ConversationManager(primary, {
      fork: () => pendingFork,
      project: { root, entrypoint, language: 'typescript' },
      reloadProject,
    })
    const forking = manager.submit('/fork')
    try {
      notifyChange()
      expect(reloadProject).not.toHaveBeenCalled()
      finish(fork)
      await forking
      expect(reloadProject).toHaveBeenCalledExactlyOnceWith('agent-2', expect.any(Array))
    } finally {
      finish(fork)
      await forking
      await manager.dispose()
      watch.mockRestore()
    }
  })

  it.each(['off', 'error'] as const)('applies voice On/Off choices idempotently from %s', async (status) => {
    const primary = new ChatController(backend('primary', emptyRun))
    const voice = fakeVoiceInput(status)
    const manager = new ConversationManager(primary, { fork: async () => primary, voice })
    const choose = (choice?: string) =>
      manager.activatePanelRow({
        label: 'Voice',
        description: '',
        value: choice === undefined ? 'voice:enabled' : `voice:enabled=${choice}`,
      })
    try {
      await manager.submit('/voice')
      await choose('off')
      expect(voice.stop).not.toHaveBeenCalled()
      await choose('on')
      expect(manager.getSnapshot().panel?.kind).toBe('voice')
      await choose('on')
      expect(voice.start).toHaveBeenCalledOnce()
      expect(manager.getSnapshot().panel?.rows[0]?.control).toMatchObject({
        options: [{ value: 'off' }, { value: 'on', active: true }],
      })

      manager.toggleVoiceMute()
      await choose('on')
      expect(voice.start).toHaveBeenCalledOnce()
      expect(manager.getSnapshot().voice?.status).toBe('muted')
      await choose('off')
      await choose('off')
      expect(voice.stop).toHaveBeenCalledOnce()

      await choose()
      expect(voice.start).toHaveBeenCalledTimes(2)
      await choose()
      expect(voice.stop).toHaveBeenCalledTimes(2)
      expect(manager.getSnapshot().voice?.status).toBe('off')
      expect(await choose('invalid')).toBe(false)
    } finally {
      await manager.dispose()
    }
  })

  it.each([false, true])('keeps voice settings open while connecting (fails=%s)', async (fails) => {
    const primary = new ChatController(backend('primary', emptyRun))
    const voice = fakeVoiceInput()
    let finish!: () => void
    const connecting = new Promise<void>((resolve) => {
      finish = resolve
    })
    voice.start.mockImplementationOnce(async () => {
      voice.emitStatus('connecting')
      await connecting
      if (fails) {
        voice.emitStatus('error', { message: 'Connection timed out' })
        throw new Error('Connection timed out')
      }
      voice.emitStatus('listening')
    })
    const manager = new ConversationManager(primary, { fork: async () => primary, voice })
    try {
      await manager.submit('/settings')
      await manager.submit('/voice')
      const panelId = manager.getSnapshot().panel?.id
      const enabling = manager.activatePanelRow({ label: 'Voice', description: '', value: 'voice:enabled=on' })
      await vi.waitFor(() => expect(manager.getSnapshot().voice?.status).toBe('connecting'))
      expect(manager.getSnapshot().panel).toMatchObject({ kind: 'voice', id: panelId })
      finish()
      await enabling
      if (fails) {
        expect(manager.getSnapshot().panel).toMatchObject({
          kind: 'error',
          rows: [{ description: 'Connection timed out' }],
        })
      } else {
        expect(manager.getSnapshot().voice?.status).toBe('listening')
        expect(manager.getSnapshot().panel).toMatchObject({ kind: 'voice', id: panelId })
        voice.emitStatus('muted')
        expect(manager.getSnapshot().panel?.kind).toBe('voice')
        await manager.activatePanelRow({ label: 'Voice', description: '', value: 'voice:voice=matthew' })
        expect(manager.getSnapshot().panel?.kind).toBe('voice')
        expect(manager.dismissPanel()).toBe(true)
        expect(manager.getSnapshot().panel?.kind).toBe('settings')
      }
    } finally {
      finish()
      await manager.dispose()
    }
  })

  it.each([
    ['provider', 'openai', 'setProvider'],
    ['model', 'amazon.nova-2-5-sonic', 'setModel'],
    ['voice', 'matthew', 'setVoice'],
    ['endpointing', 'MEDIUM', 'setEndpointingSensitivity'],
  ] as const)('shows failed %s changes without rejecting the voice panel action', async (action, value, setter) => {
    const primary = new ChatController(backend('primary', emptyRun))
    const voice = fakeVoiceInput('listening')
    voice[setter].mockImplementationOnce(async () => {
      voice.emitStatus('error', { message: 'Voice connection failed.' })
      throw new Error('Voice connection failed.')
    })
    const manager = new ConversationManager(primary, { fork: async () => primary, voice })
    try {
      await manager.submit('/voice')
      await expect(
        manager.activatePanelRow({ label: action, description: value, value: `voice:${action}=${value}` })
      ).resolves.toBe(false)
      expect(manager.getSnapshot().panel).toMatchObject({
        kind: 'error',
        title: 'voice failed',
        rows: [{ description: 'Voice connection failed.' }],
      })
    } finally {
      await manager.dispose()
    }
  })

  function voiceChat(target = backend('primary', emptyRun), status?: VoiceSessionSnapshot['status']) {
    const primary = new ChatController(target)
    const voice = fakeVoiceInput(status)
    const manager = new ConversationManager(primary, { fork: async () => primary, voice })
    onTestFinished(() => manager.dispose())
    /** Holds the next check of the microphone until the test answers it. */
    const holdCheck = (): ((readiness: VoiceReadiness) => void) => {
      let finish!: (readiness: VoiceReadiness) => void
      voice.checkReadiness.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
      return (readiness) => finish(readiness)
    }
    return { manager, voice, holdCheck, panel: () => manager.getSnapshot().panel }
  }

  it('leaves an open panel in place when voice stops', async () => {
    const { manager, voice, panel } = voiceChat(undefined, 'listening')
    await manager.submit('/settings')
    voice.emitStatus('error', { message: 'The microphone stopped.' })
    expect(panel()?.kind).toBe('settings')
  })

  it('runs the install command only when asked, once, and then starts voice', async () => {
    const { manager, voice } = voiceChat()
    const command = ['sudo', 'apt-get', 'install', 'libpulse0']
    const run = vi.fn(async () => void voice.checkReadiness.mockResolvedValue({}))
    manager.attachCommandRunner(run)
    voice.checkReadiness.mockResolvedValue({ missing: 'library', command })
    await manager.submit('/voice on')
    expect(run).not.toHaveBeenCalled()

    const install = { label: 'Install', description: '', value: 'voice:install' }
    await Promise.all([manager.activatePanelRow(install), manager.activatePanelRow(install)])
    expect(run).toHaveBeenCalledExactlyOnceWith(command)
    expect(voice.start).toHaveBeenCalledOnce()
  })

  it.runIf(canDownloadUv)(
    'downloads uv after one Enter, then starts voice unless the user closed the panel',
    async () => {
      for (const closed of [false, true]) {
        const { manager, voice } = voiceChat()
        let finish!: () => void
        voice.downloadUv.mockReturnValue(new Promise((resolve) => (finish = resolve)))
        voice.checkReadiness.mockResolvedValueOnce({ missing: 'uv' })
        await manager.submit('/voice on')
        expect(voice.downloadUv).not.toHaveBeenCalled()

        const download = manager.activatePanelRow({ label: 'Download', description: '', value: 'voice:install' })
        await vi.waitFor(() => expect(voice.downloadUv).toHaveBeenCalledOnce())
        if (closed) manager.dismissPanel()
        finish()
        await download
        expect(voice.start).toHaveBeenCalledTimes(closed ? 0 : 1)
      }
    }
  )

  const recheck = { label: '', description: '', value: 'voice:check' }
  it.each<[string, (manager: ConversationManager) => Promise<unknown>, (manager: ConversationManager) => unknown]>([
    ['/voice off', (manager) => manager.submit('/voice on'), (manager) => manager.submit('/voice off')],
    ['closing its screen', (manager) => manager.activatePanelRow(recheck), (manager) => manager.dismissPanel()],
  ])('keeps the microphone off after %s during the check', async (_name, check, stop) => {
    const { manager, voice, holdCheck } = voiceChat()
    voice.checkReadiness.mockResolvedValueOnce({ missing: 'microphone' })
    await manager.submit('/voice on')
    const finish = holdCheck()
    const checked = check(manager)
    await vi.waitFor(() => expect(voice.checkReadiness).toHaveBeenCalledTimes(2))
    await stop(manager)
    finish({})
    await checked
    expect(voice.start).not.toHaveBeenCalled()
  })

  it('shows a permission question over the open voice panel', async () => {
    let ask!: () => void
    const target = backend('primary', async function* () {
      await new Promise<void>((resolve) => (ask = resolve))
      yield { type: 'permission', request: { id: 'request', toolName: 'read', input: {}, options: [] } }
      return { stopReason: 'endTurn' }
    })
    const { manager, panel } = voiceChat(target)
    void manager.submit('go')
    await manager.submit('/voice')
    expect(panel()?.kind).toBe('voice')
    ask()
    await vi.waitFor(() => expect(panel()?.kind).toBe('permission'))
  })

  it('hands its voice session to the chat that replaces it, and is silent from then on', async () => {
    const answers = (): ChatBackend =>
      backend('primary', async function* (prompt) {
        yield { type: 'textDelta', text: `Answer to ${prompt}` }
        return { stopReason: 'endTurn' }
      })
    const { manager: previous, voice } = voiceChat(answers())
    const { manager: next } = voiceChat(answers())
    await previous.submit('/voice on')
    const resume = previous.pauseVoiceInput()
    next.adopt(previous)
    resume()
    expect(next.getSnapshot().voice).toMatchObject({ status: 'listening' })

    voice.emitSupervisorRequest({ requestId: '1', action: 'send_instruction', instruction: 'two' })
    expect(voice.resolveSupervisorRequest).toHaveBeenCalledExactlyOnceWith('1', expect.objectContaining({ ok: true }))
    await vi.waitFor(() => expect(voice.narrate.mock.calls).toEqual([['Answer to two']]))
    expect(previous.getSnapshot().completedTurns).toEqual([])
    await previous.dispose()
    expect(voice.dispose).not.toHaveBeenCalled()
    expect(voice.start).toHaveBeenCalledOnce()
  })

  it('preserves errors raised while closing another panel with /voice on', async () => {
    const target = backend('primary', emptyRun)
    target.watchTasks = (listener) => {
      listener([{ id: 'task', label: 'Working', source: 'background', status: 'working' }])
      return () => {}
    }
    const apply = vi.fn()
    const primary = new ChatController(target, {
      builtinTools: {
        choices: () => [{ name: 'shell', description: 'Run commands', enabled: true }],
        apply,
      },
    })
    const manager = new ConversationManager(primary, { fork: async () => primary, voice: fakeVoiceInput() })
    try {
      await manager.submit('/tools')
      await manager.activatePanelRow(manager.getSnapshot().panel!.rows[0]!)
      await manager.submit('/voice')
      await manager.submit('/voice on')
      expect(manager.getSnapshot().panel).toMatchObject({ kind: 'error', title: 'tools not changed' })
      expect(apply).not.toHaveBeenCalled()
    } finally {
      await manager.dispose()
    }
  })

  it('routes only delegated voice turns into the active harness conversation', async () => {
    const prompts: string[] = []
    const target = backend('primary', async function* (prompt) {
      prompts.push(prompt)
      yield { type: 'textDelta', text: `coding:${prompt}` }
      return { stopReason: 'endTurn' }
    })
    const primary = new ChatController(target)
    const voice = fakeVoiceInput()
    const manager = new ConversationManager(primary, { fork: async () => primary, voice })

    expect(manager.commandTokens('/voice')[0]?.token).toBe('/voice')
    await manager.submit('/voice')
    expect(voice.start).not.toHaveBeenCalled()
    expect(manager.getSnapshot().panel).toMatchObject({
      kind: 'voice',
      rows: expect.arrayContaining([
        expect.objectContaining({
          label: 'Voice',
          description: 'off',
          value: 'voice:enabled',
          control: {
            kind: 'segmented',
            options: [
              { label: 'Off', value: 'off', active: true },
              { label: 'On', value: 'on' },
            ],
          },
        }),
      ]),
    })
    await manager.submit('/voice on')
    expect(voice.start).toHaveBeenCalledOnce()
    expect(manager.getSnapshot().voice).toMatchObject({
      status: 'listening',
      model: 'amazon.nova-2-5-sonic',
    })
    expect(manager.getSnapshot().panel).toBeUndefined()

    expect(prompts).toEqual([])

    voice.emitSupervisorRequest({
      requestId: 'supervisor-1',
      action: 'send_instruction',
      instruction: 'inspect the parser',
    })
    await vi.waitFor(() => expect(manager.getSnapshot().completedTurns).toHaveLength(1))
    expect(prompts).toEqual(['inspect the parser'])
    expect(manager.getSnapshot().completedTurns.at(-1)).toMatchObject({
      prompt: 'inspect the parser',
      entries: [{ type: 'assistant', text: 'coding:inspect the parser' }],
    })
    expect(voice.narrate).toHaveBeenCalledExactlyOnceWith('coding:inspect the parser')
    expect(voice.resolveSupervisorRequest).toHaveBeenCalledWith('supervisor-1', {
      ok: true,
      result: {
        accepted: true,
        state: 'started',
        conversation: 'Strands harness',
      },
    })
    voice.emitSupervisorRequest({
      requestId: 'supervisor-2',
      action: 'get_current_work',
    })
    expect(voice.resolveSupervisorRequest).toHaveBeenLastCalledWith('supervisor-2', {
      ok: true,
      result: expect.objectContaining({
        conversation: 'Strands harness',
        status: 'idle',
        latest_result: 'coding:inspect the parser',
      }),
    })

    expect(manager.toggleVoiceMute()).toBe(true)
    expect(manager.getSnapshot().voice?.status).toBe('muted')
    await manager.submit('/voice status')
    expect(manager.getSnapshot().panel).toMatchObject({
      kind: 'voice',
      title: 'Voice',
      rows: expect.arrayContaining([
        expect.objectContaining({
          label: 'Voice',
          description: 'muted',
          value: 'voice:enabled',
          control: {
            kind: 'segmented',
            options: [
              { label: 'Off', value: 'off' },
              { label: 'On', value: 'on', active: true },
            ],
          },
        }),
        expect.objectContaining({
          label: 'Nova 2.5 Sonic',
          description: 'amazon.nova-2-5-sonic',
          value: 'voice:model=amazon.nova-2-5-sonic',
        }),
        expect.objectContaining({
          label: 'provider',
          control: expect.objectContaining({ kind: 'segmented' }),
        }),
        expect.objectContaining({
          label: 'end of turn',
          control: expect.objectContaining({ kind: 'segmented' }),
        }),
      ]),
    })

    expect(manager.getSnapshot().panel?.rows.some((row) => row.value === 'voice:spokenReplies')).toBe(false)

    await manager.activatePanelRow({
      label: 'end of turn',
      description: 'balanced',
      value: 'voice:endpointing=MEDIUM',
    })
    expect(voice.setEndpointingSensitivity).toHaveBeenCalledWith('MEDIUM')

    await manager.activatePanelRow({
      label: 'provider',
      description: 'OpenAI',
      value: 'voice:provider=openai',
    })
    expect(voice.setProvider).toHaveBeenCalledWith('openai')
    expect(manager.getSnapshot().panel?.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'GPT Realtime 2.1',
          description: 'gpt-realtime-2.1',
          value: 'voice:model=gpt-realtime-2.1',
        }),
      ])
    )

    await manager.activatePanelRow({
      label: 'GPT Realtime 2.1',
      description: 'gpt-realtime-2.1',
      value: 'voice:model=gpt-realtime-2.1',
    })
    expect(voice.setModel).toHaveBeenCalledWith('gpt-realtime-2.1')

    await manager.activatePanelRow({ label: 'provider', description: 'Gemini', value: 'voice:provider=google' })
    expect(voice.setProvider).toHaveBeenCalledWith('google')
    await manager.activatePanelRow({ label: 'Firm', description: 'Kore / Orus', value: 'voice:voice=Kore' })
    expect(voice.setVoice).toHaveBeenCalledWith('Kore')

    await manager.activatePanelRow({
      label: 'English (US)',
      description: 'matthew',
      value: 'voice:voice=matthew',
    })
    expect(voice.setVoice).toHaveBeenCalledWith('matthew')

    await manager.submit('/voice off')
    expect(voice.stop).toHaveBeenCalledOnce()
    expect(manager.getSnapshot().voice?.status).toBe('off')
    await manager.dispose()
    expect(voice.dispose).toHaveBeenCalledOnce()
  })

  it('publishes voice meter levels without rebuilding the conversation snapshot', async () => {
    const primary = new ChatController(backend('primary', emptyRun))
    const voice = fakeVoiceInput()
    const manager = new ConversationManager(primary, { fork: async () => primary, voice })
    await manager.submit('/voice on')
    const conversationUpdate = vi.fn()
    const meterUpdate = vi.fn()
    const unsubscribeConversation = manager.subscribe(conversationUpdate)
    const unsubscribeMeter = manager.voice!.subscribe(meterUpdate)
    const snapshot = manager.getSnapshot()

    voice.emitLevel(0.5)

    expect(meterUpdate).toHaveBeenCalledOnce()
    expect(conversationUpdate).not.toHaveBeenCalled()
    expect(manager.getSnapshot()).toBe(snapshot)
    expect(manager.voice?.getSnapshot()).toMatchObject({
      inputLevel: 0.5,
    })

    voice.toggleMuted()
    expect(conversationUpdate).toHaveBeenCalledOnce()
    expect(manager.getSnapshot().voice?.status).toBe('muted')

    unsubscribeConversation()
    unsubscribeMeter()
    await manager.dispose()
  })

  it('rejects voice actions during a reload and accepts them again after rollback', async () => {
    const stream = vi.fn(emptyRun)
    const primary = new ChatController(backend('primary', stream))
    const voice = fakeVoiceInput()
    const manager = new ConversationManager(primary, { fork: async () => primary, voice })
    try {
      const resume = manager.pauseVoiceInput()
      voice.emitSupervisorRequest({
        requestId: 'during-reload',
        action: 'send_instruction',
        instruction: 'Inspect the parser',
      })
      expect(stream).not.toHaveBeenCalled()
      expect(voice.resolveSupervisorRequest).toHaveBeenLastCalledWith('during-reload', {
        ok: false,
        error: 'The harness agent is reloading. Try again after the reload finishes.',
      })

      resume()
      voice.emitSupervisorRequest({
        requestId: 'after-rollback',
        action: 'send_instruction',
        instruction: 'Inspect the parser',
      })
      await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
      expect(voice.resolveSupervisorRequest).toHaveBeenLastCalledWith('after-rollback', {
        ok: true,
        result: { accepted: true, state: 'started', conversation: 'Strands harness' },
      })
    } finally {
      await manager.dispose()
    }
  })

  it('speaks every answer after /clear', async () => {
    const answering = backend('primary', async function* (prompt) {
      yield { type: 'textDelta', text: `Answer to ${prompt}` }
      return { stopReason: 'endTurn' }
    })
    const { manager, voice } = voiceChat({ ...answering, clear: async () => {} }, 'listening')
    for (const prompt of ['one', '/clear', 'two']) await manager.submit(prompt)
    expect(voice.narrate.mock.calls).toEqual([['Answer to one'], ['Answer to two']])
    await manager.dispose()
  })

  it('mutes the microphone while the agent reloads', async () => {
    const { manager, voice } = voiceChat(undefined, 'listening')
    const waiting = new WaitingChat(changingSnapshot(manager, 'Reloading agent...'), () => {}, manager)
    expect(waiting.toggleVoiceMute()).toBe(true)
    expect(voice.getSnapshot().muted).toBe(true)
    expect(waiting.getSnapshot().voice?.status).toBe('muted')
  })

  it('returns one completed harness response to the voice agent as grounded narration', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let markFirstChunk!: () => void
    const firstChunk = new Promise<void>((resolve) => {
      markFirstChunk = resolve
    })
    const target = backend('primary', async function* () {
      yield { type: 'textDelta', text: 'First sentence.' }
      markFirstChunk()
      await gate
      yield { type: 'textDelta', text: ' Second sentence without punctuation' }
      return { stopReason: 'endTurn' }
    })
    const primary = new ChatController(target)
    const voice = fakeVoiceInput()
    const manager = new ConversationManager(primary, { fork: async () => primary, voice })

    await manager.submit('/voice on')
    const running = manager.submit('explain the change')
    await firstChunk
    expect(voice.narrate).not.toHaveBeenCalled()
    expect(manager.getSnapshot().status).toBe('running')

    release()
    await running
    expect(voice.narrate).toHaveBeenCalledOnce()
    expect(voice.narrate).toHaveBeenCalledWith('First sentence. Second sentence without punctuation')

    await manager.dispose()
  })

  it.each(['I will update the build configuration now.', ''])(
    'reports a failed request to voice when partial text is "%s"',
    async (partial) => {
      const primary = new ChatController(
        backend('primary', async function* () {
          if (partial) yield { type: 'textDelta', text: partial }
          throw new Error('Provider connection lost')
        })
      )
      const voice = fakeVoiceInput()
      const manager = new ConversationManager(primary, { fork: async () => primary, voice })
      try {
        await manager.submit('/voice on')
        await manager.submit('update the build')

        const turn = manager.getSnapshot().completedTurns.at(-1)
        expect(turn).toMatchObject({ status: 'error', error: 'Provider connection lost' })
        expect(turn?.entries).toMatchObject(partial ? [{ type: 'assistant', text: partial }] : [])
        expect(voice.narrate).toHaveBeenCalledExactlyOnceWith('The harness request failed: Provider connection lost')
        voice.emitSupervisorRequest({ requestId: 'failed-work', action: 'get_current_work' })
        expect(voice.resolveSupervisorRequest).toHaveBeenLastCalledWith('failed-work', {
          ok: true,
          result: expect.objectContaining({
            latest_result: 'The harness request failed: Provider connection lost',
          }),
        })
      } finally {
        await manager.dispose()
      }
    }
  )

  it('routes busy voice requests once and follows the active conversation', async () => {
    const prompts: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const primary = new ChatController(
      backend('primary', async function* (prompt) {
        prompts.push(`primary:${prompt}`)
        yield { type: 'textDelta', text: 'primary finished' }
        return { stopReason: 'endTurn' }
      })
    )
    const fork = new ChatController(
      backend('fork', async function* (prompt) {
        prompts.push(`fork:${prompt}`)
        if (prompt === 'long task') await gate
        yield { type: 'textDelta', text: 'fork finished' }
        return { stopReason: 'endTurn' }
      })
    )
    const voice = fakeVoiceInput()
    const manager = new ConversationManager(primary, { fork: async () => fork, voice })
    try {
      await manager.submit('/voice on')
      await manager.submit('/fork')
      const running = manager.submit('long task')
      await vi.waitFor(() => expect(fork.getSnapshot().status).toBe('running'))
      voice.emitSupervisorRequest({ requestId: 'queued', action: 'send_instruction', instruction: 'queued voice' })
      expect(voice.resolveSupervisorRequest).toHaveBeenCalledWith('queued', {
        ok: true,
        result: { accepted: true, state: 'queued', conversation: 'Strands harness' },
      })
      await manager.submit('/agents')
      const main = manager.getSnapshot().panel!.rows.find((row) => row.label === 'Strands harness')!
      await manager.activatePanelRow(main)
      voice.emitSupervisorRequest({ requestId: 'active', action: 'send_instruction', instruction: 'primary voice' })
      await vi.waitFor(() => expect(primary.getSnapshot().completedTurns).toHaveLength(1))
      release()
      await running
      await vi.waitFor(() => expect(fork.getSnapshot().completedTurns).toHaveLength(2))
      expect(prompts).toEqual(['fork:long task', 'primary:primary voice', 'fork:queued voice'])
    } finally {
      release()
      await manager.dispose()
    }
  })

  it('keeps harness work running through playback interruption and voice Off until explicit cancellation', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const target = backend('primary', async function* () {
      await gate
      yield { type: 'textDelta', text: 'finished' }
      return { stopReason: 'endTurn' }
    })
    const primary = new ChatController(target)
    const voice = fakeVoiceInput()
    const manager = new ConversationManager(primary, { fork: async () => primary, voice })

    try {
      await manager.submit('/voice on')
      const running = manager.submit('long task')
      await vi.waitFor(() => expect(manager.getSnapshot().status).toBe('running'))
      voice.emitStatus('speaking')
      voice.emitStatus('listening')
      await manager.submit('/voice off')
      expect(manager.getSnapshot().status).toBe('running')
      expect(target.cancel).not.toHaveBeenCalled()
      await manager.submit('/voice on')
      voice.emitSupervisorRequest({
        requestId: 'supervisor-1',
        action: 'cancel_current_work',
      })
      expect(target.cancel).toHaveBeenCalledOnce()
      expect(voice.resolveSupervisorRequest).toHaveBeenCalledWith('supervisor-1', {
        ok: true,
        result: {
          cancelled: true,
          state: 'cancelled',
          conversation: 'Strands harness',
        },
      })
      release()
      await running
    } finally {
      release()
      await manager.dispose()
    }
  })

  it.each([
    ['investigate the parser', 'investigate the parser'],
    ['a'.repeat(44) + '👩‍💻' + 'b'.repeat(10), 'a'.repeat(44) + '👩‍💻...'],
    ['a'.repeat(44) + 'e\u0301' + 'b'.repeat(10), 'a'.repeat(44) + 'e\u0301...'],
  ])('forks into an independent conversation and switches between transcripts (%s)', async (prompt, title) => {
    const primary = new ChatController(
      backend(
        'primary',
        async function* (prompt) {
          yield { type: 'textDelta', text: `main:${prompt}` }
          return { stopReason: 'endTurn' }
        },
        'Research Strands harness'
      )
    )
    const fork = new ChatController(
      backend('fork', async function* (prompt) {
        yield { type: 'textDelta', text: `fork:${prompt}` }
        return { stopReason: 'endTurn' }
      })
    )
    const factory = vi.fn(async () => fork)
    const manager = new ConversationManager(primary, { fork: factory })

    await manager.submit('baseline')
    await manager.submit(`/fork ${JSON.stringify(prompt)}`)

    expect(factory).toHaveBeenCalledWith(primary)
    expect(manager.getSnapshot().completedTurns.at(-1)).toMatchObject({
      prompt,
      entries: [{ type: 'assistant', text: `fork:${prompt}` }],
    })

    await manager.submit('/agents')
    expect(manager.getSnapshot().panel).toMatchObject({
      kind: 'agents',
      title: 'Agents',
    })
    expect(manager.getSnapshot().panel?.rows).toContainEqual(expect.objectContaining({ label: title }))
    const main = manager.getSnapshot().panel?.rows.find((row) => row.label === 'Research Strands harness')
    await manager.activatePanelRow(main!)
    expect(manager.getSnapshot().completedTurns.at(-1)).toMatchObject({
      prompt: 'baseline',
      entries: [{ type: 'assistant', text: 'main:baseline' }],
    })
  })

  it('keeps one fork working while the user chats in another', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const primary = new ChatController(
      backend('primary', async function* (prompt) {
        yield { type: 'textDelta', text: `main:${prompt}` }
        return { stopReason: 'endTurn' }
      })
    )
    const fork = new ChatController(
      backend('fork', async function* (prompt) {
        await gate
        yield { type: 'textDelta', text: `fork:${prompt}` }
        return { stopReason: 'endTurn' }
      })
    )
    const manager = new ConversationManager(primary, { fork: async () => fork })

    await manager.submit('/fork')
    const running = manager.submit('long task')
    await vi.waitFor(() => expect(manager.getSnapshot().status).toBe('running'))
    await manager.submit('/rename Background reviewer')
    expect(manager.getSnapshot().activeTurn?.agentName).toBe('Background reviewer')

    await manager.submit('/agents')
    const main = manager.getSnapshot().panel?.rows.find((row) => row.label === 'Strands harness')
    await manager.activatePanelRow(main!)
    expect(manager.busy).toBe(false)
    await manager.submit('keep talking')
    expect(manager.getSnapshot().completedTurns.at(-1)?.prompt).toBe('keep talking')

    release()
    await running
    await manager.submit('/agents')
    expect(manager.getSnapshot().panel?.rows).toEqual([
      expect.objectContaining({
        label: 'Strands harness',
        description: 'Primary agent',
        bold: true,
        current: true,
        badge: { text: 'idle', tone: 'success' },
      }),
      expect.objectContaining({
        label: 'Background reviewer',
        description: 'Fork of Strands harness',
        bold: true,
        current: false,
        badge: { text: 'idle', tone: 'success' },
      }),
    ])
    expect(manager.getSnapshot().panel?.searchable).toBeUndefined()
    expect(manager.getSnapshot().panel?.rows.every((row) => row.section === undefined)).toBe(true)
  })

  it.each(['success', 'failure'])('keeps fork progress in the conversation until %s', async (result) => {
    const primary = new ChatController(backend('primary', emptyRun))
    const fork = new ChatController(backend('fork', emptyRun))
    let finishFork!: () => void
    const ready = new Promise<ChatController>((resolve, reject) => {
      finishFork = () => (result === 'success' ? resolve(fork) : reject(new Error('Fork startup failed')))
    })
    const factory = vi.fn(() => ready)
    const manager = new ConversationManager(primary, { fork: factory })

    await manager.submit('Keep this conversation visible')
    const lastTurn = manager.getSnapshot().completedTurns.at(-1)!
    await manager.submit('/agents')
    const pending = manager.submit('/fork')
    expect(manager.getSnapshot()).toMatchObject({
      completedTurns: [lastTurn],
      notices: [
        {
          id: 'manager-fork-progress',
          text: 'Forking agent…',
          status: 'running',
          afterTurnId: lastTurn.id,
        },
      ],
    })
    expect(manager.getSnapshot().panel).toBeUndefined()
    expect(manager.getSnapshot().composerStatus).toBeUndefined()
    await manager.submit('/fork')
    expect(factory).toHaveBeenCalledOnce()

    finishFork()
    await pending
    expect(manager.getSnapshot().notices).toEqual([])
    expect(manager.backend.id).toBe(result === 'success' ? 'fork' : 'primary')
    if (result === 'failure') {
      expect(manager.getSnapshot().panel).toMatchObject({
        kind: 'error',
        title: 'fork failed',
        rows: [{ description: 'Fork startup failed' }],
      })
      await fork.dispose()
    }
    await manager.dispose()
  })

  it('renames the active agent in the transcript and peer directory without changing its session', async () => {
    const agentMessaging = new AgentMessaging()
    agentMessaging.register({ id: 'agent-1', name: 'Original name', status: () => 'idle', enqueue: () => true })
    const receive = vi.fn(() => true)
    agentMessaging.register({ id: 'receiver', name: 'Reader', status: () => 'idle', enqueue: receive })
    const primary = new ChatController(backend('primary', emptyRun), {
      runtime: { session: 'Release audit', sessionName: 'Release audit' },
    })
    const manager = new ConversationManager(primary, {
      fork: async () => primary,
      agentMessaging,
    })

    await manager.submit('Review this change')
    await manager.submit('/rename Lead Reviewer')
    expect(manager.getSnapshot().runtime).toMatchObject({
      agent: 'Lead Reviewer',
      session: 'Release audit',
      sessionName: 'Release audit',
    })
    expect(manager.getSnapshot().completedTurns[0]?.agentName).toBe('Lead Reviewer')
    await manager.submit('/agents')

    expect(agentMessaging.list('receiver')).toEqual([{ id: 'agent-1', name: 'Lead Reviewer', status: 'idle' }])
    await agentMessaging.send('agent-1', 'receiver', 'Review the release')
    expect(receive).toHaveBeenCalledWith({
      from: { id: 'agent-1', name: 'Lead Reviewer' },
      body: 'Review the release',
    })
    expect(manager.getSnapshot().panel?.rows[0]).toMatchObject({
      label: 'Lead Reviewer',
      current: true,
      badge: { text: 'idle' },
    })
    expect(manager.getSnapshot().runtime.configuration).toContainEqual({
      label: 'agent',
      value: 'Lead Reviewer (1 total)',
    })
    await manager.dispose()
  })

  it.each(['fork', 'resume'] as const)('waits for %s startup before opening another conversation', async (opening) => {
    const target = {
      sessionId: 'saved-two',
      sessionDirectory: '/work/two/.agent/sessions',
      workspace: '/work/two',
      active: false,
    }
    const primary = new ChatController(backend('primary', emptyRun), {
      sessions: {
        current: undefined,
        directory: target.sessionDirectory,
        list: async () => [{ id: target.sessionId, reference: target.sessionId, active: false }],
        resolve: async () => target,
      },
    })
    const fork = vi.fn(async () => new ChatController(backend('fork', emptyRun)))
    const resume = vi.fn(async () => new ChatController(backend('resume', emptyRun)))
    let finish!: (controller: ChatController) => void
    const ready = new Promise<ChatController>((resolve) => {
      finish = resolve
    })
    const firstFactory = opening === 'fork' ? fork : resume
    const secondFactory = opening === 'fork' ? resume : fork
    firstFactory.mockImplementationOnce(() => ready)
    const manager = new ConversationManager(primary, { fork, resume })
    await manager.submit('/sessions')
    const row = manager.getSnapshot().panel!.rows[0]!
    const first = opening === 'fork' ? manager.submit('/fork') : manager.activatePanelRow(row)
    try {
      await vi.waitFor(() => expect(firstFactory).toHaveBeenCalledOnce())
      if (opening === 'fork') await manager.activatePanelRow(row)
      else await manager.submit('/fork')
      expect(secondFactory).not.toHaveBeenCalled()
      expect(manager.busy).toBe(true)
      expect(manager.getSnapshot().panel).toMatchObject({
        kind: 'error',
        title: opening === 'fork' ? 'session resume blocked' : 'fork unavailable',
        rows: [{ description: 'Wait for the conversation that is opening to finish.' }],
      })
    } finally {
      finish(new ChatController(backend(opening, emptyRun)))
      await first
      await manager.dispose()
    }
  })

  it('retries failed session lookup and startup before opening a separate workspace conversation', async () => {
    const reference = 'strands-session:remote'
    const target = {
      sessionId: 'saved-two',
      name: 'Parser cleanup',
      sessionDirectory: '/work/two/.agent/sessions',
      workspace: '/work/two',
      active: false,
    }
    const resolveSession = vi.fn(async () => target).mockRejectedValueOnce(new Error('Session lookup failed'))
    const primary = new ChatController(
      backend('primary', async function* (prompt) {
        yield { type: 'textDelta', text: `main:${prompt}` }
        return { stopReason: 'endTurn' }
      }),
      {
        runtime: { cwd: '/work/one' },
        sessions: {
          current: undefined,
          directory: 'all registered workspaces',
          list: async () => [
            {
              id: target.sessionId,
              reference,
              active: false,
              directory: target.sessionDirectory,
              workspace: target.workspace,
            },
          ],
          resolve: resolveSession,
        },
      }
    )
    const resumed = new ChatController(backend('resumed', emptyRun), {
      runtime: { cwd: target.workspace, session: `saved: ${target.sessionId}` },
    })
    const resume = vi.fn(async () => resumed).mockRejectedValueOnce(new Error('Session startup failed'))
    const manager = new ConversationManager(primary, { fork: async () => resumed, resume })

    await manager.submit('keep this conversation')
    for (const message of ['Session lookup failed', 'Session startup failed']) {
      await manager.submit('/sessions')
      await manager.activatePanelRow(manager.getSnapshot().panel!.rows[0]!)
      expect(manager.getSnapshot().panel).toMatchObject({
        kind: 'error',
        title: 'session resume failed',
        rows: [expect.objectContaining({ description: message })],
      })
      expect(manager.getSnapshot().runtime.cwd).toBe('/work/one')
    }
    await manager.submit('/sessions')
    const row = manager.getSnapshot().panel?.rows[0]
    expect(row?.value).toBe(reference)
    await manager.activatePanelRow(row!)

    expect(resume).toHaveBeenCalledWith(primary, target)
    expect(manager.getSnapshot().runtime).toMatchObject({
      cwd: target.workspace,
      session: `saved: ${target.sessionId}`,
    })

    await manager.submit('/agents')
    expect(manager.getSnapshot().panel?.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Strands harness · two' }),
        expect.objectContaining({ label: 'Strands harness' }),
      ])
    )
    const main = manager.getSnapshot().panel?.rows.find((candidate) => candidate.label === 'Strands harness')
    await manager.activatePanelRow(main!)
    expect(manager.getSnapshot()).toMatchObject({
      runtime: { cwd: '/work/one' },
      completedTurns: [{ prompt: 'keep this conversation' }],
    })
  })

  it('blocks saved-session activation while a background result awaits delivery', async () => {
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    const target = backend('primary', emptyRun)
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return () => {}
    }
    const primary = new ChatController(target, {
      sessions: {
        current: undefined,
        directory: '/tmp/sessions',
        list: async () => [{ id: 'saved-one', active: false }],
        resolve: async (reference) => ({
          reference,
          sessionId: 'saved-one',
          sessionDirectory: '/tmp/sessions',
          workspace: '/tmp',
          active: false,
        }),
      },
    })
    const resume = vi.fn(async () => primary)
    const manager = new ConversationManager(primary, { fork: async () => primary, resume })
    taskListener?.([
      {
        id: 'task-1',
        label: 'reviewer',
        status: 'completed',
        source: 'background',
        deliveryState: 'ready',
      },
    ])

    await manager.submit('/sessions')
    await manager.activatePanelRow(manager.getSnapshot().panel!.rows[0]!)

    expect(manager.getSnapshot().panel).toMatchObject({
      kind: 'error',
      title: 'session resume blocked',
    })
    expect(resume).not.toHaveBeenCalled()
  })

  it('closes and disposes every conversation plus shared resources', async () => {
    const primaryDispose = vi.fn()
    const forkDispose = vi.fn()
    const primary = new ChatController({ ...backend('primary', emptyRun), dispose: primaryDispose })
    const fork = new ChatController({ ...backend('fork', emptyRun), dispose: forkDispose })
    const disposeShared = vi.fn()
    const manager = new ConversationManager(primary, { fork: async () => fork, dispose: disposeShared })

    await manager.submit('/fork')
    manager.close()
    expect(manager.getSnapshot().status).toBe('closed')
    await manager.dispose()

    expect(primaryDispose).toHaveBeenCalledOnce()
    expect(forkDispose).toHaveBeenCalledOnce()
    expect(disposeShared).toHaveBeenCalledOnce()
  })

  it('accepts exit while forking and disposes a fork that finishes after shutdown', async () => {
    let finishFork!: (controller: ChatController) => void
    const forkReady = new Promise<ChatController>((resolve) => {
      finishFork = resolve
    })
    const primary = new ChatController(backend('primary', emptyRun))
    const forkDispose = vi.fn()
    const fork = new ChatController({ ...backend('fork', emptyRun), dispose: forkDispose })
    const manager = new ConversationManager(primary, { fork: () => forkReady })

    const pending = manager.submit('/fork')
    expect(manager.getSnapshot().panel).toBeUndefined()
    expect(manager.getSnapshot().notices).toEqual([
      { id: 'manager-fork-progress', text: 'Forking agent…', status: 'running' },
    ])
    await manager.submit('/exit')
    expect(manager.getSnapshot().status).toBe('closed')
    expect(manager.getSnapshot().notices).toEqual([])
    await manager.dispose()
    finishFork(fork)
    await pending

    expect(fork.getSnapshot().status).toBe('closed')
    expect(forkDispose).toHaveBeenCalledOnce()
    expect(manager.getSnapshot().notices).toEqual([])
  })
})

async function* emptyRun(): AsyncGenerator<ChatEvent, ChatRunResult, undefined> {
  yield { type: 'textDelta', text: '' }
  return { stopReason: 'endTurn' }
}

function fakeVoiceInput(status: VoiceSessionSnapshot['status'] = 'off') {
  let snapshot: VoiceSessionSnapshot = {
    status,
    muted: false,
    inputLevel: 0,
    endpointingSensitivity: 'LOW',
    provider: 'bedrock',
    voice: 'tiffany',
    model: 'amazon.nova-2-5-sonic',
  }
  const listeners = new Set<() => void>()
  const supervisorListeners = new Set<Parameters<VoiceInput['onSupervisorRequest']>[0]>()
  const emit = (): void => {
    for (const listener of listeners) {
      listener()
    }
  }
  const reset = async (): Promise<void> => {
    snapshot = {
      status: 'off',
      muted: false,
      inputLevel: 0,
      endpointingSensitivity: snapshot.endpointingSensitivity,
      provider: snapshot.provider,
      voice: snapshot.voice,
      model: snapshot.model,
    }
    emit()
  }
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onSupervisorRequest: (listener: Parameters<VoiceInput['onSupervisorRequest']>[0]) => {
      supervisorListeners.add(listener)
      return () => supervisorListeners.delete(listener)
    },
    getSnapshot: () => ({ ...snapshot }),
    checkReadiness: vi.fn(async (): Promise<VoiceReadiness> => ({})),
    downloadUv: vi.fn(async (_onProgress: (percent: number) => void) => {}),
    start: vi.fn(async () => {
      snapshot = { ...snapshot, status: 'listening', muted: false }
      emit()
    }),
    stop: vi.fn(reset),
    narrate: vi.fn((_text: string) => snapshot.status !== 'off'),
    resolveSupervisorRequest: vi.fn(() => snapshot.status !== 'off'),
    toggleMuted: () => {
      if (snapshot.status === 'off') {
        return false
      }
      const muted = !snapshot.muted
      snapshot = { ...snapshot, muted, status: muted ? 'muted' : 'listening' }
      emit()
      return true
    },
    setMuted: (muted: boolean) => {
      snapshot = { ...snapshot, muted, status: muted ? 'muted' : 'listening' }
      emit()
      return true
    },
    setEndpointingSensitivity: vi.fn(async (sensitivity: VoiceSessionSnapshot['endpointingSensitivity']) => {
      snapshot = { ...snapshot, endpointingSensitivity: sensitivity }
      emit()
      return true
    }),
    setProvider: vi.fn(async (provider: VoiceSessionSnapshot['provider']) => {
      snapshot = {
        ...snapshot,
        provider,
        ...{
          bedrock: { voice: 'tiffany' as const, model: 'amazon.nova-2-5-sonic' },
          openai: { voice: 'coral' as const, model: 'gpt-realtime-2.1' },
          google: { voice: 'Zephyr' as const, model: 'gemini-live-1' },
        }[provider],
      }
      emit()
      return true
    }),
    setModel: vi.fn(async (model: VoiceSessionSnapshot['model']) => {
      snapshot = { ...snapshot, model }
      emit()
      return true
    }),
    setVoice: vi.fn(async (voice: VoiceSessionSnapshot['voice']) => {
      snapshot = { ...snapshot, voice }
      emit()
      return true
    }),
    dispose: vi.fn(reset),
    emitLevel: (inputLevel: number) => {
      snapshot = { ...snapshot, inputLevel }
      emit()
    },
    emitStatus: (status: VoiceSessionSnapshot['status'], details: Partial<VoiceSessionSnapshot> = {}) => {
      snapshot = { ...snapshot, status, ...details }
      emit()
    },
    emitSupervisorRequest: (request: VoiceSupervisorRequest) => {
      for (const listener of supervisorListeners) {
        listener(request)
      }
    },
  }
}
