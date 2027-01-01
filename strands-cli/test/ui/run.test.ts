import { captureFrame, render, ttyInput, ttyOutput } from '../fixtures/terminal.js'
import { PassThrough } from 'node:stream'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Instance } from '#ink'
import { Message, TextBlock } from '@strands-agents/sdk'
import { describe, expect, it, onTestFinished, vi, afterEach } from 'vitest'

import { ChatController, type ChatControllerApi, type DevChatCommand } from '../../src/ui/chat/controller.js'
import type { ChatConversation, ChatConversations } from '../../src/agent/types.js'
import { applyProviderEnvironmentValues, CliConfigStore } from '../../src/config/store.js'
import { configurationFromStore, type RequestSetup, type SetupChange } from '../../src/agent/configuration.js'
import { runInkChat } from '../../src/ui/run.js'
import * as processTree from '../../src/terminal/process-tree.js'
import { ConversationManager } from '../../src/ui/chat/conversations.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'
import { spawn } from 'node:child_process'
import { ProjectWatch } from '../../src/project/watch.js'

describe('runInkChat', () => {
  /** A chat in a terminal that encodes keys for the mode it was left in, and answers what it is asked late. */
  async function chatIn(kitty: boolean) {
    vi.stubEnv('TERM_PROGRAM', '')
    let release = (): void => {}
    const cancel = vi.fn(() => release())
    const prompts: unknown[] = []
    const controller = new ChatController(
      idleBackend({
        cancel,
        async *stream(prompt) {
          prompts.push(prompt)
          yield { type: 'textDelta', text: 'holding' }
          await new Promise<void>((resolve) => (release = resolve))
          return { stopReason: 'cancelled' }
        },
      })
    )
    const input = ttyInput()
    const output = ttyOutput(80, 24)
    const lines = captureFrame(output)
    let written = ''
    let answered = false
    output.on('data', (chunk: Buffer) => {
      written += chunk.toString()
      if (answered || !written.includes('\u001b]11;?')) return
      answered = true
      setTimeout(() => input.write(`${kitty ? '\u001b[?0u' : ''}\u001b]11;rgb:0000/0000/0000\u001b\\`), 300)
    })
    const running = runInkChat(controller, {
      input,
      output,
      errorOutput: output,
      intro: false,
      renderApp: (node, options) =>
        render(node, { ...options, patchConsole: false, debug: true, incrementalRendering: false }),
    })
    onTestFinished(async () => {
      vi.unstubAllEnvs()
      controller.close(0)
      await running
    })
    const count = (sequence: string): number => (written.split('?1049h')[1] ?? '').split(sequence).length
    const extended = (): boolean => kitty && count('\u001b[>5u') > count('\u001b[<u')
    const shows = (text: string): Promise<void> => vi.waitFor(() => expect(lines().join('\n')).toContain(text))
    await shows(`Enter to send • ${kitty ? 'Shift+Enter' : 'Ctrl+J'} for newline`)
    return {
      controller,
      cancel,
      prompts,
      running,
      shows,
      /** Presses a key given as what the terminal sends without and with the protocol. */
      press: (legacy: string, kittyKey = legacy): void => void input.write(extended() ? kittyKey : legacy),
      extended,
    }
  }

  // The sequences were recorded from real key presses in a terminal, without the protocol and with flags 5.
  it.each([true, false])('adds lines and stops with the keys of a terminal (kitty protocol=%s)', async (kitty) => {
    const chat = await chatIn(kitty)
    chat.press('one')
    chat.press('\u001b[27;2;13~', '\u001b[13;2u') // Shift+Enter
    chat.press('two')
    chat.press('\u001b\r', '\u001b[13;3u') // Alt+Enter
    chat.press('three')
    chat.press('\n', '\u001b[106;5u') // Ctrl+J
    chat.press('four')
    await chat.shows('four▌')
    chat.press('\r')
    await vi.waitFor(() => expect(chat.prompts).toEqual(['one\ntwo\nthree\nfour']))
    chat.press('\u0003', '\u001b[99;5u')
    await vi.waitFor(() => expect(chat.controller.busy).toBe(false))
    // The terminal has shown that it reports the key.
    await chat.shows('Shift+Enter for newline')
    chat.press('\u0003', '\u001b[99;5u')
    expect(await chat.running).toBe(130)
  })

  it('stops a turn with Ctrl+C on a Cyrillic layout, also when the terminal does not report the key', async () => {
    const chat = await chatIn(true)
    void chat.controller.submit('hold')
    await chat.shows('holding')
    chat.press('\u0003', '\u001b[1089;5u')
    // The chat leaves the protocol, so that the next press is the plain control character.
    expect(chat.cancel).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(chat.extended()).toBe(false))
    chat.press('\u0003', '\u001b[1089;5u')
    await vi.waitFor(() => expect(chat.cancel).toHaveBeenCalledOnce())
  })

  it('tracks saved names through rename, conversation switches, and clear, then restores the terminal title', async () => {
    let currentSession = 'saved-session'
    const primary = new ChatController(
      {
        ...idleBackend(),
        info: () => ({ sessionId: currentSession }),
        clear: async () => {
          currentSession = 'fresh-session'
        },
      },
      {
        runtime: { session: 'Original name', sessionName: 'Original name' },
        sessions: {
          get current() {
            return currentSession
          },
          directory: '/tmp/sessions',
          list: async () => [],
          resolve: async () => {
            throw new Error('No session selected')
          },
          renameCurrent: async (name) => ({ sessionId: currentSession, name }),
        },
      }
    )
    const fork = new ChatController(idleBackend(), {
      runtime: { session: 'Other saved name', sessionName: 'Other saved name' },
    })
    const manager = new ConversationManager(primary, { fork: async () => fork })
    const writes: string[] = []
    const output = {
      isTTY: true,
      write: (value: string) => {
        writes.push(value)
        return true
      },
    } as unknown as NodeJS.WriteStream
    let finish!: () => void
    const instance = {
      unmount: vi.fn(),
      cleanup: vi.fn(),
      rerender: vi.fn(),
      waitUntilExit: () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    } as unknown as Instance
    const running = runInkChat(manager, {
      input: new PassThrough() as unknown as NodeJS.ReadStream,
      output,
      errorOutput: output,
      alternateScreen: false,
      intro: false,
      renderApp: (() => instance) as never,
    })

    try {
      await vi.waitFor(() => expect(finish).toBeDefined())
      await manager.submit('/sessions rename Renamed session')
      await manager.submit('/rename Reviewer')
      await manager.submit('/help')
      await manager.submit('/fork')
      await manager.submit('/agents')
      await manager.activatePanelRow(manager.getSnapshot().panel!.rows.find((row) => !row.current)!)
      await manager.submit('/clear')
      expect(writes).toEqual([
        '\u001b[22;0t',
        '\u001b]1;strands\u0007',
        '\u001b]2;Original name\u0007',
        '\u001b]2;Renamed session\u0007',
        '\u001b]2;Other saved name\u0007',
        '\u001b]2;Renamed session\u0007',
        '\u001b]2;Strands\u0007',
      ])
    } finally {
      finish()
      await running
    }
    expect(writes.at(-1)).toContain('?2004l')
    expect(writes.at(-1)).toContain('?2031l')
    expect(writes.at(-1)).toContain('?25h')
    expect(writes.filter((value) => value === '\u001b[23;0t')).toHaveLength(1)
  })

  it.each(['environment', 'profile'] as const)('restores chat and %s auth on failure', async (auth) => {
    vi.stubEnv('AWS_PROFILE', 'shell-profile')
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'shell-token')
    const config = CliConfigStore.memory(
      {},
      { toolOutput: 'full', animations: false, showReasoning: false, frogTheme: 'merlin' },
      {
        onboardingVersion: 0,
        profile: { name: 'Original' },
        providerEnvironment: auth === 'profile' ? { AWS_PROFILE: 'saved-profile' } : {},
      }
    )
    config.applyProviderEnvironment()
    const activeProfile = config.providerEnvironment().AWS_PROFILE
    const activeToken = process.env.AWS_BEARER_TOKEN_BEDROCK
    const messages = [new Message({ role: 'user', content: [new TextBlock('Remember the blue frog.')] })]
    const snapshot: ChatConversation['snapshot'] = {
      scope: 'agent',
      schemaVersion: '1.0',
      createdAt: new Date().toISOString(),
      data: { messages: [{ role: 'user', content: [{ text: 'Remember the blue frog.' }] }] },
      appData: {},
    }
    const session: NonNullable<ChatConversation['session']> = {
      sessionId: 'portable-session',
      sessionDirectory: '/tmp/sessions',
      workspace: '/tmp/workspace',
      configured: { sessionId: null, sessionDir: '.agent/sessions' },
    }
    const sourceSelection: NonNullable<ChatConversation['sourceSelection']> = {
      source: '/tmp/agent.ts',
      configured: { model: 'bedrock/authored', thinking: 'off' },
      selected: { model: 'bedrock/selected', thinking: 'high' },
    }
    const previousBackend = {
      ...idleBackend(),
      captureConversation: async () => snapshot,
      sessionIdentity: session,
      sourceSelection: () => sourceSelection,
    }
    const previousController = new ChatController(previousBackend, { initialMessages: messages })
    const previous = new ConversationManager(previousController, { fork: async () => previousController })
    let current = previous
    const source = vi.fn(async (_signal: AbortSignal, _setup: () => void, conversations?: ChatConversations) => {
      if (!conversations) return previous
      const conversation = conversations.entries[0]!.conversation
      expect(previousBackend.dispose).not.toHaveBeenCalled()
      const controller = new ChatController(
        { ...idleBackend(), name: 'Customized Strands harness', captureConversation: async () => snapshot },
        { initialTurns: conversation.completedTurns }
      )
      current = new ConversationManager(controller, { fork: async () => controller })
      return current
    })
    let finish!: () => void
    let root!: {
      props: { onSetupComplete(code: 0, changed: boolean, change?: SetupChange): void; controller?: ChatControllerApi }
    }
    const instance = {
      unmount: vi.fn(),
      cleanup: vi.fn(),
      clear: vi.fn(),
      waitUntilExit: () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
      rerender: (element: unknown) => {
        root = element as typeof root
      },
    } as unknown as Instance
    const running = runInkChat(source, {
      config,
      intro: false,
      alternateScreen: false,
      errorOutput: new PassThrough() as unknown as NodeJS.WriteStream,
      renderApp: ((element: unknown) => {
        root = element as typeof root
        return instance
      }) as never,
    })
    try {
      await vi.waitFor(() => expect(finish).toBeDefined())
      root.props.onSetupComplete(0, false)
      expect(source).toHaveBeenCalledOnce()
      root.props.onSetupComplete(0, true)
      await vi.waitFor(() => expect(previousBackend.dispose).toHaveBeenCalledOnce())
      expect(current.getSnapshot().completedTurns).toEqual(previous.getSnapshot().completedTurns)
      expect(source.mock.calls[1]?.[2]?.entries[0]?.conversation.snapshot).toEqual(snapshot)
      expect(source.mock.calls[1]?.[2]?.entries[0]?.conversation.session).toEqual(session)
      expect(source.mock.calls[1]?.[2]?.entries[0]?.conversation.sourceSelection).toEqual(sourceSelection)
      source.mockImplementationOnce(async () => {
        config.applyProviderEnvironment()
        expect(process.env.AWS_PROFILE).toBe(auth === 'profile' ? 'shell-profile' : 'replacement-profile')
        expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBe(auth === 'profile' ? 'shell-token' : undefined)
        throw new Error('Invalid configuration')
      })
      const before = configurationFromStore(config)
      root.props.onSetupComplete(0, true, {
        configuration: {
          ...before,
          profile: { ...before.profile, name: 'Invalid' },
          providerEnvironment: auth === 'profile' ? {} : { AWS_PROFILE: 'replacement-profile' },
          settings: {
            ...before.settings,
            toolOutput: 'hidden',
            animations: true,
            showReasoning: true,
            frogTheme: 'green',
          },
        },
      })
      await vi.waitFor(() => expect(current.getSnapshot().panel?.title).toBe('Setup failed'))
      expect(configurationFromStore(config)).toEqual(before)
      expect(config.providerEnvironment().AWS_PROFILE).toEqual(activeProfile)
      expect(process.env.AWS_PROFILE).toBe(activeProfile?.value)
      expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBe(activeToken)
      expect(config.providerEnvironment().AWS_BEARER_TOKEN_BEDROCK?.value).toBe(activeToken)
      expect(config.needsSetup()).toBe(true)
      expect(root.props.controller).toBe(current)
      expect(current.getSnapshot().completedTurns[0]?.prompt).toBe('Remember the blue frog.')
      current.dismissPanel()
      await current.submit('Continue.')
      expect(current.getSnapshot().completedTurns).toHaveLength(2)
    } finally {
      finish()
      await running
      applyProviderEnvironmentValues({})
      vi.unstubAllEnvs()
    }
  })

  it.each([
    { kind: 'setup', fails: false },
    { kind: 'setup', fails: true },
    { kind: 'profile', fails: false },
    { kind: 'profile', fails: true },
  ])('preserves the applying conversation and CLI settings (kind=$kind, failure=$fails)', async ({ kind, fails }) => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-setup-'))
    const configPath = join(directory, 'cli.toml')
    const config = await CliConfigStore.load(configPath)
    await config.saveSetup(configurationFromStore(config))
    let saved = await readFile(configPath, 'utf8')
    const configuration = {
      ...configurationFromStore(config),
      profile: { ...config.snapshot().profile, name: 'Replacement' },
    }
    const agentProject = join(directory, 'agent.ts')
    const snapshot: ChatConversation['snapshot'] = {
      scope: 'agent',
      schemaVersion: '1.0',
      createdAt: new Date().toISOString(),
      data: {},
      appData: {},
    }
    const primary = new ChatController({ ...idleBackend(), captureConversation: async () => snapshot })
    const fork = new ChatController({ ...idleBackend(), captureConversation: async () => snapshot })
    const previous = new ConversationManager(primary, { fork: async () => fork })
    let voicePaused = false
    const resumeVoiceInput = vi.fn(() => {
      voicePaused = false
    })
    vi.spyOn(previous, 'pauseVoiceInput').mockImplementation(() => {
      voicePaused = true
      return resumeVoiceInput
    })
    const captureConversations = previous.captureConversations.bind(previous)
    vi.spyOn(previous, 'captureConversations').mockImplementation(() => {
      expect(voicePaused).toBe(true)
      return captureConversations()
    })
    let finishDisposal!: () => void
    const disposal = new Promise<void>((resolve) => {
      finishDisposal = resolve
    })
    const dispose = previous.dispose.bind(previous)
    vi.spyOn(previous, 'dispose').mockImplementation(async () => {
      await dispose()
      await disposal
    })
    await previous.submit('Primary history')
    await previous.submit('/fork')
    await previous.submit('Fork history')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let requestSetup!: RequestSetup
    let captured: ChatConversations | undefined
    let replacement: ConversationManager | undefined
    const replacementError = 'Replacement \u001b[31mfailed\u001b[0m'
    const onFailure = vi.fn(async () => {})
    const source = async (
      _signal: AbortSignal,
      setup: RequestSetup,
      conversations?: ChatConversations
    ): Promise<ChatControllerApi> => {
      requestSetup = setup
      if (!conversations) return previous
      captured = conversations
      await gate
      if (fails) throw new Error(replacementError)
      const entries = conversations.entries.map(({ id, title, description, conversation }) => ({
        id,
        title,
        description,
        controller: new ChatController(idleBackend(), { initialTurns: conversation.completedTurns }),
      }))
      replacement = new ConversationManager(
        { activeId: conversations.activeId, entries },
        {
          fork: async () => {
            throw new Error('Unused')
          },
        }
      )
      vi.spyOn(replacement, 'adopt')
      return replacement
    }
    const input = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: vi.fn(),
      ref: vi.fn(),
      unref: vi.fn(),
    }) as unknown as NodeJS.ReadStream
    const output = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 100,
      rows: 30,
    }) as unknown as NodeJS.WriteStream
    let rendered = ''
    output.on('data', (chunk: Buffer) => {
      rendered += chunk.toString()
    })
    let instance!: Instance
    const running = runInkChat(source, {
      config,
      intro: false,
      alternateScreen: false,
      input,
      output,
      errorOutput: output,
      renderApp: (element, options) => {
        instance = render(element, { ...options, interactive: true, patchConsole: false })
        return instance
      },
    })
    try {
      await vi.waitFor(() => expect(rendered).toContain('Fork history'))
      previous.markReloaded(['earlier.ts'])
      requestSetup({
        conversationId: 'agent-1',
        reloadedFiles: ['agent.ts'],
        ...(kind === 'profile' ? { profile: configuration.profile } : { configuration, agentProject }),
        onFailure,
      })
      await vi.waitFor(() => expect(captured).toBeDefined())
      await vi.waitFor(() => expect(rendered).toContain('Reloading agent...'))
      expect(voicePaused).toBe(true)
      expect(previous.pauseVoiceInput).toHaveBeenCalledExactlyOnceWith(kind === 'setup')
      expect(config.snapshot().profile.name).toBe(kind === 'profile' ? 'Strands harness' : 'Replacement')
      expect(config.snapshot().agentProject).toBe(kind === 'profile' ? undefined : agentProject)
      expect(await readFile(configPath, 'utf8')).toBe(saved)
      if (kind === 'profile') {
        await config.saveSetup({
          ...configurationFromStore(config),
          providers: ['ollama'],
          providerEnvironment: { AWS_REGION: 'us-west-2' },
          permissionMode: 'bypassPermissions',
          allowedTools: ['write'],
          settings: { frogTheme: 'oak', skillDiscovery: true },
        })
        saved = await readFile(configPath, 'utf8')
      }
      expect(captured!.activeId).toBe('agent-2')
      expect(
        captured!.entries.map(({ id, conversation }) => [id, conversation.completedTurns.map((turn) => turn.prompt)])
      ).toEqual([
        ['agent-1', ['Primary history']],
        ['agent-2', ['Fork history']],
      ])
      expect(primary.getSnapshot().completedTurns).toHaveLength(1)
      expect(fork.getSnapshot().completedTurns).toHaveLength(1)
      rendered = ''
      release()
      if (!fails) {
        await vi.waitFor(() => expect(previous.dispose).toHaveBeenCalledOnce())
        expect(replacement!.adopt).toHaveBeenCalledExactlyOnceWith(previous)
        expect(vi.mocked(replacement!.adopt)).toHaveBeenCalledBefore(vi.mocked(previous.dispose))
        expect(voicePaused).toBe(true)
        await instance.waitUntilRenderFlush()
        expect(rendered).not.toContain('Primary history')
        finishDisposal()
      }
      await vi.waitFor(() => {
        const active = fails ? previous : replacement
        expect(active?.getSnapshot().completedTurns.map((turn) => turn.prompt)).toEqual(['Fork history'])
        expect(active?.getSnapshot().completedTurns.every((turn) => turn.status === 'complete')).toBe(true)
      })
      await vi.waitFor(() => expect(resumeVoiceInput).toHaveBeenCalledOnce())
      expect(voicePaused).toBe(false)
      const reloaded = (await CliConfigStore.load(configPath)).snapshot()
      expect(reloaded).toEqual(config.snapshot())
      expect(reloaded.profile.name).toBe(fails ? 'Strands harness' : 'Replacement')
      expect(reloaded.agentProject).toBe(fails || kind === 'profile' ? undefined : agentProject)
      if (kind === 'profile') {
        expect(reloaded).toMatchObject({
          providers: { enabled: ['ollama'] },
          permissions: { mode: 'bypassPermissions', allow: ['write'] },
          settings: { frogTheme: 'oak', skillDiscovery: true },
        })
        expect(config.configuredProviderEnvironment()).toEqual({ AWS_REGION: 'us-west-2' })
      }
      if (fails) {
        expect(await readFile(configPath, 'utf8')).toBe(saved)
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(replacementError)
        expect(previous.getSnapshot().runtime.reloadStatus).toBeUndefined()
        expect(rendered).toContain('error: Failed to apply setup: Replacement failed')
        expect(rendered).not.toContain(replacementError)
      } else {
        expect(onFailure).not.toHaveBeenCalled()
        expect(replacement?.getSnapshot().runtime.reloadStatus).toBe('↻ agent.ts reloaded · session kept')
      }
    } finally {
      release()
      finishDisposal()
      instance.unmount()
      await running
      await rm(directory, { recursive: true, force: true })
    }
  })

  const agentSnapshot: ChatConversation['snapshot'] = {
    scope: 'agent',
    schemaVersion: '1.0',
    createdAt: new Date().toISOString(),
    data: {},
    appData: {},
  }
  const unusedFork = async (): Promise<ChatController> => {
    throw new Error('Unused')
  }
  // Runs the chat on a terminal that nobody types into; the returned function unmounts it and waits for the run to end.
  const runOnTerminal = (source: Parameters<typeof runInkChat>[0], config = CliConfigStore.memory()) => {
    const output = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 100,
      rows: 30,
    }) as unknown as NodeJS.WriteStream
    output.resume()
    let instance!: Instance
    const running = runInkChat(source, {
      config,
      intro: false,
      alternateScreen: false,
      input: Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode: vi.fn(),
        ref: vi.fn(),
        unref: vi.fn(),
      }) as unknown as NodeJS.ReadStream,
      output,
      errorOutput: output,
      renderApp: (element, options) => {
        instance = render(element, { ...options, interactive: true, patchConsole: false })
        return instance
      },
    })
    return async (): Promise<void> => {
      instance.unmount()
      await running
    }
  }

  it('shouldReopenTheDevPanelWhenAFileChangeReloadsTheAgent', async () => {
    const open = vi.fn<NonNullable<DevChatCommand['open']>>(() => () => null)
    const devCommands: DevChatCommand[] = [
      { spec: { name: 'optimize', usage: '/optimize', description: 'Tune this agent' }, open },
    ]
    const conversation = (): ChatController =>
      new ChatController({ ...idleBackend(), captureConversation: async () => agentSnapshot }, { devCommands })
    const previous = new ConversationManager(conversation(), { fork: unusedFork })
    let replacement: ConversationManager | undefined
    let requestSetup: RequestSetup | undefined
    const source = async (
      _signal: AbortSignal,
      setup: RequestSetup,
      conversations?: ChatConversations
    ): Promise<ChatControllerApi> => {
      requestSetup = setup
      if (!conversations) return previous
      replacement = new ConversationManager(
        {
          activeId: conversations.activeId,
          entries: conversations.entries.map(({ id, title, description }) => ({
            id,
            title,
            description,
            controller: conversation(),
          })),
        },
        { fork: unusedFork }
      )
      return replacement
    }
    const stop = runOnTerminal(source)
    try {
      await vi.waitFor(() => expect(requestSetup).toBeDefined())
      await previous.submit('/optimize')
      expect(previous.getSnapshot().panel).toMatchObject({ kind: 'dev', command: 'optimize' })

      requestSetup!({ agentProject: '/w/agent.ts', reloadedFiles: ['agent.ts'] })

      await vi.waitFor(() =>
        expect(replacement?.getSnapshot().panel).toMatchObject({ kind: 'dev', command: 'optimize' })
      )
      expect(replacement?.getSnapshot().runtime.reloadStatus).toBe('↻ agent.ts reloaded · session kept')
      expect(open).toHaveBeenCalledTimes(2)
    } finally {
      await stop()
    }
  })

  it('saves only the AWS profile that is chosen in an older chat', async () => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await (await CliConfigStore.load(path)).setPermissionMode('bypassPermissions')
    const config = await CliConfigStore.load(path)
    const other = await CliConfigStore.load(path)
    await other.setPermissionMode('default')
    await other.setProfileModel('openai/gpt-5.4', 'low')

    let requestSetup: RequestSetup | undefined
    const controller = new ChatController(idleBackend({ captureConversation: async () => agentSnapshot }))
    const stop = runOnTerminal(async (_signal, setup) => {
      requestSetup = setup
      return new ConversationManager(controller, { fork: unusedFork })
    }, config)
    onTestFinished(async () => void (await stop()))
    await vi.waitFor(() => expect(requestSetup).toBeDefined())
    requestSetup!({ agentProject: '/w/agent.ts', providerEnvironment: { AWS_PROFILE: 'team' } })
    await vi.waitFor(async () => {
      const saved = await CliConfigStore.load(path)
      expect(saved.configuredProviderEnvironment()).toEqual({ AWS_PROFILE: 'team' })
      expect(saved.snapshot()).toMatchObject({
        permissions: { mode: 'default' },
        profile: { model: 'openai/gpt-5.4', effort: 'low' },
      })
      expect(saved.snapshot().agentProject).toBeUndefined()
    })
  })

  it('restores the AWS profile when exiting while a replacement is starting', async () => {
    vi.stubEnv('AWS_PROFILE', 'shell-profile')
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'shell-token')
    const config = CliConfigStore.memory()
    const configuration = configurationFromStore(config)
    const snapshot: ChatConversation['snapshot'] = {
      scope: 'agent',
      schemaVersion: '1.0',
      createdAt: new Date().toISOString(),
      data: {},
      appData: {},
    }
    const previous = new ChatController({ ...idleBackend(), captureConversation: async () => snapshot })
    const replacement = new ChatController(idleBackend())
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const source = vi.fn(async (): Promise<ChatControllerApi> => {
      if (source.mock.calls.length === 1) return previous
      config.applyProviderEnvironment()
      expect(process.env.AWS_PROFILE).toBe('replacement-profile')
      expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined()
      await gate
      return replacement
    })
    let finish!: () => void
    let root!: {
      props: { onSetupComplete(code: 0, changed: boolean, change?: SetupChange): void; controller?: ChatControllerApi }
    }
    const instance = {
      unmount: vi.fn(() => finish?.()),
      cleanup: vi.fn(),
      clear: vi.fn(),
      waitUntilExit: () => new Promise<void>((resolve) => (finish = resolve)),
      rerender: (element: unknown) => {
        root = element as typeof root
      },
    } as unknown as Instance
    const running = runInkChat(source, {
      config,
      alternateScreen: false,
      errorOutput: new PassThrough() as unknown as NodeJS.WriteStream,
      renderApp: ((element: unknown) => {
        root = element as typeof root
        return instance
      }) as never,
    })
    try {
      await vi.waitFor(() => expect(finish).toBeDefined())
      root.props.onSetupComplete(0, true, {
        agentProject: '/w/agent.ts',
        providerEnvironment: { AWS_PROFILE: 'replacement-profile' },
      })
      await vi.waitFor(() => expect(source).toHaveBeenCalledTimes(2))
      root.props.controller!.close(130)
      release()
      await expect(running).resolves.toBe(130)
      expect(configurationFromStore(config)).toEqual(configuration)
      expect(config.providerEnvironment().AWS_PROFILE).toEqual({ value: 'shell-profile', source: 'process' })
      expect(process.env.AWS_PROFILE).toBe('shell-profile')
      expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBe('shell-token')
    } finally {
      release()
      instance.unmount()
      await running
      applyProviderEnvironmentValues({})
      vi.unstubAllEnvs()
    }
  })

  it('waits for resume advice to flush before forcing an interrupted session to exit', async () => {
    const controller = new ChatController(idleBackend())
    controller.close(130)
    Object.defineProperty(controller, 'resumeSession', {
      value: {
        sessionId: 'interrupted-session',
        sessionDirectory: join(process.cwd(), '.agent', 'sessions'),
        workspace: process.cwd(),
      },
    })
    const writes: string[] = []
    let finishWrite: (() => void) | undefined
    const output = {
      write: (value: string, callback?: () => void) => {
        writes.push(value)
        if (callback) finishWrite = callback
        return true
      },
    } as unknown as NodeJS.WriteStream
    const stopped = new Error('process exited')
    vi.spyOn(controller, 'hardExitCode', 'get').mockReturnValue(130)
    const hardExit = vi.spyOn(processTree, 'hardExitProcessTree').mockImplementation(() => {
      expect(writes.join('')).toContain('?1049l')
      expect(writes.join('')).toContain('Resume with: strands --session-id interrupted-session')
      throw stopped
    })
    try {
      const exited = expect(
        runInkChat(controller, {
          output,
          intro: false,
          renderApp: (() => ({
            unmount: vi.fn(),
            cleanup: vi.fn(),
            waitUntilExit: async () => {},
            rerender: vi.fn(),
            clear: vi.fn(),
          })) as never,
        })
      ).rejects.toThrow(stopped)
      await vi.waitFor(() => expect(finishWrite).toBeDefined())
      expect(hardExit).not.toHaveBeenCalled()
      finishWrite!()
      await exited
      expect(hardExit).toHaveBeenCalledExactlyOnceWith(130)
    } finally {
      hardExit.mockRestore()
    }
  })

  it('finishes terminal restoration when renderer cleanup throws', async () => {
    const controller = new ChatController(idleBackend())
    controller.close(23)
    const writes: string[] = []
    const output = { isTTY: true, write: (value: string) => writes.push(value) } as unknown as NodeJS.WriteStream
    const cleanup = vi.fn()
    const result = await runInkChat(controller, {
      output,
      input: ttyInput(),
      intro: false,
      renderApp: (() => ({
        unmount: () => {
          throw new Error('Renderer cleanup failed')
        },
        cleanup,
        rerender: () => {},
        waitUntilExit: async () => {},
      })) as never,
    })
    expect(result).toBe(23)
    expect(cleanup).toHaveBeenCalledOnce()
    expect(writes.join('')).toContain('?1049l')
    expect(writes.join('')).toContain('\u001b[23;0t')
    expect(writes.at(-1)).toContain('?2004l')
    expect(writes.at(-1)).toContain('?2031l')
    expect(writes.at(-1)).toContain('?25h')
  })

  it('cancels startup MCP trust with Ctrl-C and restores the terminal before forced exit', async () => {
    const forcedExit = new Error('forced startup exit')
    const input = ttyInput()
    vi.mocked(input.setRawMode).mockImplementation((mode) => {
      input.isRaw = mode
      return input
    })
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 40 })
    let written = ''
    output.on('data', (chunk: Buffer) => {
      written += chunk.toString()
    })
    const sigintListeners = process.listenerCount('SIGINT')
    const hardExit = vi.spyOn(processTree, 'hardExitProcessTree').mockImplementation(() => {
      expect(input.setRawMode).toHaveBeenLastCalledWith(false)
      expect(written).toContain('?1049l')
      expect(written).toContain('?2031l')
      throw forcedExit
    })
    let startupSignal: AbortSignal | undefined
    const running = runInkChat(
      async (signal, _setup, _conversation, _launch, confirmMcp) => {
        startupSignal = signal
        await confirmMcp('/workspace', ['mcp.json'])
        throw new Error('trust declined')
      },
      {
        input,
        output: output as unknown as NodeJS.WriteStream,
        errorOutput: output as unknown as NodeJS.WriteStream,
        renderApp: (element, options) => render(element, { ...options, interactive: true, patchConsole: false }),
      }
    ).catch((error: unknown) => error)
    try {
      await vi.waitFor(() => expect(written).toContain("Trust this project's MCP configuration?"))
      input.push('\u0003')
      await vi.waitFor(() => expect(startupSignal?.aborted).toBe(true))
      expect(await running).toBe(forcedExit)
      expect(hardExit).toHaveBeenCalledExactlyOnceWith(130)
      // The invariant we own is that runInkChat removes its own SIGINT handler. Counting all listeners is
      // not portable: on Windows, ink's cursor handling makes restore-cursor install a permanent signal-exit hook.
      await vi.waitFor(() => {
        const sources = process.listeners('SIGINT').map((listener) => listener.toString())
        expect(sources.filter((source) => source.includes('closeForExit'))).toEqual([])
        expect(sources.length).toBeGreaterThanOrEqual(sigintListeners)
      })
    } finally {
      if (!startupSignal?.aborted) input.push('n')
      await running
      hardExit.mockRestore()
      input.destroy()
      output.destroy()
    }
  })

  it('opens chat on Escape from fresh setup, supports returning to setup, and exits on Ctrl+C', async () => {
    const input = ttyInput()
    const output = ttyOutput(100, 30)
    const frame = captureFrame(output)
    const config = CliConfigStore.memory({}, { animations: false }, { onboardingVersion: 0 })
    const backend = idleBackend()
    let controller: ChatController | undefined
    const source = vi.fn(async (_signal: AbortSignal, requestSetup: RequestSetup) => {
      controller = new ChatController(backend, { requestSetup, settings: config.snapshot().settings })
      return controller
    })
    const running = runInkChat(source, {
      input,
      output,
      errorOutput: output,
      alternateScreen: false,
      intro: false,
      setup: true,
      config,
      checkForUpdate: async () => undefined,
      renderApp: (element, options) => render(element, { ...options, incrementalRendering: false }),
    })

    try {
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Esc to open chat'))
      expect(source).not.toHaveBeenCalled()
      input.write('\u001b')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Enter to send'))
      expect(source).toHaveBeenCalledOnce()

      input.write('/setup')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('/setup▌'))
      input.write('\r')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Esc to return to chat'))
      input.write('\u001b')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Enter to send'))
      expect(source).toHaveBeenCalledOnce()
      expect(config.needsSetup()).toBe(true)

      input.write('\u0003')
      await expect(running).resolves.toBe(130)
      expect(backend.dispose).toHaveBeenCalledOnce()
    } finally {
      controller?.close(0)
      input.write('\u0003')
      await running
      input.destroy()
    }
  })

  it('leaves terminal mode before handing an accepted update back to the CLI', async () => {
    const controller = new ChatController(idleBackend())
    const onUpdateRequested = vi.fn()
    let finish!: () => void
    let root!: { props: { onUpdateRequested(): void } }
    const instance = {
      unmount: vi.fn(() => finish()),
      cleanup: vi.fn(),
      waitUntilExit: () => new Promise<void>((resolve) => (finish = resolve)),
      rerender: vi.fn(),
      clear: vi.fn(),
    } as unknown as Instance

    const running = runInkChat(controller, {
      alternateScreen: false,
      onUpdateRequested,
      renderApp: ((element: unknown) => {
        root = element as typeof root
        return instance
      }) as never,
    })

    await vi.waitFor(() => expect(root).toBeDefined())
    root.props.onUpdateRequested()

    await expect(running).resolves.toBe(0)
    expect(onUpdateRequested).toHaveBeenCalledOnce()
    expect(instance.cleanup).toHaveBeenCalledOnce()
  })
})

describe('conversation portability', () => {
  it('refuses to fork a source that cannot reconstruct its agent', async () => {
    const primary = new ChatController({ ...idleBackend(), reconstructable: () => false })
    const fork = vi.fn(async () => new ChatController(idleBackend()))
    const conversations = new ConversationManager(primary, { fork })

    try {
      await conversations.submit('/fork')
      expect(conversations.getSnapshot().panel).toMatchObject({
        kind: 'error',
        title: 'fork unavailable',
        rows: [expect.objectContaining({ description: expect.stringContaining('reconstructable agent factory') })],
      })
      expect(fork).not.toHaveBeenCalled()
    } finally {
      await conversations.dispose()
    }
  })
})

const MODULE = resolve(import.meta.dirname, '../../src/terminal/terminal.ts')
const SCRIPT = `
import { runTerminalCommand } from ${JSON.stringify(MODULE)}
process.on('SIGINT', () => process.stdout.write('[interrupted]'))
await runTerminalCommand(JSON.parse(process.argv[1]))
process.stdout.write('[returned ' + process.listenerCount('SIGINT') + ']')
`

/** Run `command` as the chat does, in a process whose terminal is a pipe. */
function run(command: readonly string[]) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', SCRIPT, JSON.stringify(command)],
    {
      cwd: resolve(import.meta.dirname, '../..'),
      detached: true,
      stdio: ['pipe', 'pipe', 'inherit'],
    }
  )
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  const closed = new Promise<void>((done) => child.once('close', () => done()))
  const until = async (text: string): Promise<void> => {
    while (!output.includes(text)) await new Promise((next) => child.stdout.once('data', next))
  }
  return { child, closed, until, output: () => output }
}

describe.skipIf(process.platform === 'win32')('a command in the terminal', () => {
  it('is shown, runs with its arguments as they are, and returns when it worked', async () => {
    const { closed, output } = run(['printf', '<%s>', 'two words', '$HOME; false'])
    await closed
    expect(output()).toBe('\n$ printf <%s> two words $HOME; false\n\n<two words><$HOME; false>[returned 1]')
  })

  it('ends with Ctrl+C without interrupting the chat', async () => {
    const { child, closed, until, output } = run(['sh', '-c', 'echo waiting; exec sleep 30'])
    await until('waiting')
    process.kill(-child.pid!, 'SIGINT')
    await closed
    expect(output()).toContain('[returned 1]')
    expect(output()).not.toContain('[interrupted]')
  })
})

describe('the edits that reload an agent', () => {
  const saved: ChatConversation['snapshot'] = {
    scope: 'agent',
    schemaVersion: '1.0',
    createdAt: new Date().toISOString(),
    data: {},
    appData: {},
  }

  const closing: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0)) await close()
  })

  /** A chat with an agent in a real folder. `whileLoading` runs after load `number` has read the agent file. */
  async function openChat(
    whileLoading: (load: { number: number; root: string; type: (text: string) => void }) => Promise<void>
  ) {
    const root = await temporaryDirectory()
    const entrypoint = join(root, 'agent.py')
    await writeFile(entrypoint, 'version 1')
    const loads: string[] = []
    const prompts: string[] = []
    const input = ttyInput()
    const output = ttyOutput(120, 30)
    const frame = captureFrame(output)
    const project = { root, entrypoint, language: 'python' } as const
    const exit = runInkChat(
      async (_signal, requestSetup, conversations) => {
        const projectWatch = new ProjectWatch(project)
        const source = await readFile(entrypoint, 'utf8')
        loads.push(source)
        await whileLoading({ number: loads.length, root, type: (text) => void input.write(text) })
        // The events of the edits above arrive while the agent still loads.
        await new Promise((resolve) => setTimeout(resolve, 50))
        if (source.includes('error')) {
          projectWatch.stop()
          throw new Error('agent.py has a syntax error')
        }
        const controller = new ChatController(
          idleBackend({
            captureConversation: async () => saved,
            async *stream(prompt) {
              await writeFile(join(root, 'notes.json'), prompt as string)
              await new Promise((resolve) => setTimeout(resolve, 50))
              prompts.push(`${source}: ${prompt as string}`)
              yield { type: 'textDelta', text: 'answer' }
              return { stopReason: 'endTurn' }
            },
          }),
          { settings: { animations: false }, runtime: { cwd: root } }
        )
        const entries = [{ id: 'agent-1', title: 'Strands', description: '', controller }]
        return new ConversationManager(
          { activeId: conversations?.activeId ?? 'agent-1', entries },
          {
            fork: async (): Promise<never> => Promise.reject(new Error('Unused')),
            project,
            projectPrivatePaths: [],
            projectWatch,
            reloadProject: (conversationId) => requestSetup({ agentProject: entrypoint, conversationId }),
          }
        )
      },
      {
        config: CliConfigStore.memory(),
        intro: false,
        alternateScreen: false,
        input,
        output,
        errorOutput: output,
        renderApp: (element, renderOptions) => {
          const instance = render(element, { ...renderOptions, debug: true, patchConsole: false })
          closing.push(async () => {
            instance.unmount()
            await exit
          })
          return instance
        },
      }
    )
    const screen = (): string => frame().join('\n')
    return {
      loads,
      prompts,
      screen,
      /** Waits until the agent has loaded `count` times and does not load again. */
      settled: async (count: number): Promise<void> => {
        await vi.waitFor(() => expect(loads).toHaveLength(count), { timeout: 5000 })
        await vi.waitFor(() => expect(screen()).not.toContain('Reloading agent...'), { timeout: 5000 })
        await new Promise((resolve) => setTimeout(resolve, 500))
        expect(loads).toHaveLength(count)
      },
      type: (text: string): boolean => input.write(text),
      edit: (text: string, file = 'agent.py'): Promise<void> => writeFile(join(root, file), text),
    }
  }

  describe('the edits that reload an agent', () => {
    it('reloads again for an edit made during a reload, and sends a waiting message once, to the last agent', async () => {
      const chat = await openChat(async ({ number, root, type }) => {
        if (number !== 2) return
        type('hello')
        await new Promise((resolve) => setTimeout(resolve, 50))
        type('\r')
        await writeFile(join(root, 'agent.py'), 'version 3')
      })
      await chat.settled(1)
      await chat.edit('version 2')
      await chat.settled(3)
      expect(chat.loads).toEqual(['version 1', 'version 2', 'version 3'])
      expect(chat.prompts).toEqual(['version 3: hello'])
    })

    it('loads the repair that was saved while the reload of a broken file still ran', async () => {
      const chat = await openChat(async ({ number, root }) => {
        if (number === 2) await writeFile(join(root, 'agent.py'), 'repaired')
      })
      await chat.settled(1)
      await chat.edit('syntax error')
      await chat.settled(3)
      expect(chat.loads).toEqual(['version 1', 'syntax error', 'repaired'])
      expect(chat.screen()).not.toContain('agent.py has a syntax error')
    })

    it('stops, and says so, when a file has new text each time the agent loads', async () => {
      const chat = await openChat(({ number, root }) => writeFile(join(root, 'run.txt'), String(number)))
      await chat.settled(4)
      expect(chat.screen()).toContain('these files change each time it loads: run.txt')
    })

    it('reloads for a data file that the user saves, and not for one that the agent writes while it works', async () => {
      const chat = await openChat(async () => {})
      await chat.settled(1)
      chat.type('hello')
      await new Promise((resolve) => setTimeout(resolve, 50))
      chat.type('\r')
      await vi.waitFor(() => expect(chat.prompts).toHaveLength(1), { timeout: 5000 })
      await chat.settled(1)
      await chat.edit('[]', 'orders.json')
      await chat.settled(2)
    })
  })
})
