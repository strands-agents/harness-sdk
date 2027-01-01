import { setImmediate } from 'node:timers'

import { Message, TextBlock, type ContentBlockData } from '@strands-agents/sdk'
import { describe, expect, it, vi } from 'vitest'

import { fileMarker } from '../../src/terminal/composer.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import type { DevChatCommand, DevChatCommandContext, DevChatPanelView } from '../../src/ui/chat/controller.js'
import { ConversationManager } from '../../src/ui/chat/conversations.js'
import {
  type ChatAttachment,
  type ChatBackend,
  type ChatConfigurationSource,
  type ChatContextUsage,
  type ChatEvent,
  type ChatPermissionRequest,
  type ChatRunResult,
  type ChatTask,
} from '../../src/agent/types.js'
import type { BackgroundAgentActivity } from '../../src/agent/background.js'
import { ModelControlError, resolveModelTarget } from '../../src/model/selection.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { jobStore } from '../fixtures/chat-app.js'
import type { McpServerInfo } from '../../src/agent/mcp.js'

function backend(
  run: (prompt: string) => AsyncGenerator<ChatEvent, ChatRunResult, undefined> = async function* () {
    yield* []
    return { stopReason: 'endTurn' }
  }
): ChatBackend & { cancel: ReturnType<typeof vi.fn<() => void>> } {
  const cancel = vi.fn<() => void>()
  return {
    id: 'test',
    name: 'Test',
    protocol: 'strands',
    stream(prompt) {
      if (typeof prompt !== 'string') {
        throw new Error('This test backend only accepts text prompts.')
      }
      return run(prompt)
    },
    cancel,
  }
}

describe('ChatController', () => {
  it('opens the live configuration source in either language without running a turn', async () => {
    const stream = vi.fn<ChatBackend['stream']>()
    const controller = new ChatController(backend(), {
      configurationSource: () => ({
        preferredLanguage: 'typescript',
        documents: {
          typescript: { source: 'export const agent = await createHarness({})', generated: true },
          python: { source: 'agent = create_harness()', generated: true },
        },
      }),
    })
    Object.assign(controller.backend, { stream })

    await controller.submit('/config python')

    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'config',
      title: 'Configuration',
      language: 'python',
      configuration: {
        documents: { python: { source: 'agent = create_harness()' } },
      },
    })
    expect(stream).not.toHaveBeenCalled()

    await controller.submit('/config rust')
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'error',
      title: 'unknown configuration language',
    })
  })

  it('refreshes the embedded configuration after strands_config changes it', async () => {
    let revision = 'before'
    let finishTool!: () => void
    let finishTurn!: () => void
    const toolPending = new Promise<void>((resolve) => {
      finishTool = resolve
    })
    const turnPending = new Promise<void>((resolve) => {
      finishTurn = resolve
    })
    const controller = new ChatController(
      backend(async function* () {
        yield { type: 'toolStart', toolUseId: 'config-1', name: 'strands_config', input: { action: 'update' } }
        await toolPending
        revision = 'after'
        yield { type: 'toolResult', toolUseId: 'config-1', status: 'success', content: [] }
        await turnPending
        return { stopReason: 'endTurn' }
      }),
      {
        configurationSource: () => ({
          preferredLanguage: 'typescript',
          documents: {
            typescript: { source: `createHarness({ name: '${revision}' })`, generated: true },
            python: { source: `create_harness(name="${revision}")`, generated: true },
          },
        }),
      }
    )

    const running = controller.submit('Update the config')
    await vi.waitFor(() =>
      expect(controller.getSnapshot().activeTurn?.entries).toContainEqual(
        expect.objectContaining({ type: 'tool', name: 'strands_config', status: 'running' })
      )
    )
    expect(controller.getSnapshot().configuration?.documents.typescript.source).toContain('before')
    await controller.submit('/config')
    expect(controller.getSnapshot().panel?.kind).toBe('config')

    finishTool()
    await vi.waitFor(() =>
      expect(controller.getSnapshot().configuration?.documents.typescript.source).toContain('after')
    )
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'config',
      configuration: { documents: { typescript: { source: expect.stringContaining('after') } } },
    })
    expect(controller.getSnapshot().configurationDiffs?.typescript?.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'remove', text: expect.stringContaining('before') }),
        expect.objectContaining({ kind: 'add', text: expect.stringContaining('after') }),
      ])
    )
    expect(controller.getSnapshot().activeTurn).toBeDefined()

    finishTurn()
    await running
  })

  it('keeps the configuration diff through apply and into the next session until the next prompt', async () => {
    let revision = 'before'
    let applyStarted = false
    const source = (): ChatConfigurationSource => ({
      preferredLanguage: 'typescript',
      documents: {
        typescript: { source: `createHarness({\n  name: '${revision}',\n})`, generated: true },
        python: { source: `create_harness(name="${revision}")`, generated: true },
      },
    })
    const target = backend(async function* () {
      yield { type: 'toolStart', toolUseId: 'config-1', name: 'strands_config', input: { action: 'update' } }
      revision = 'after'
      yield { type: 'toolResult', toolUseId: 'config-1', status: 'success', content: [] }
      yield { type: 'toolStart', toolUseId: 'config-2', name: 'strands_config', input: { action: 'apply' } }
      applyStarted = true
      await new Promise<void>((resolve) => setImmediate(resolve))
      yield { type: 'toolResult', toolUseId: 'config-2', status: 'success', content: [] }
      return { stopReason: 'endTurn' }
    })
    target.captureConversation = vi.fn(
      async () => ({}) as Awaited<ReturnType<NonNullable<ChatBackend['captureConversation']>>>
    )
    const controller = new ChatController(target, { configurationSource: source })
    const changed = expect.arrayContaining([
      expect.objectContaining({ kind: 'context', text: 'createHarness({' }),
      expect.objectContaining({ kind: 'remove', text: "  name: 'before'," }),
      expect.objectContaining({ kind: 'add', text: "  name: 'after'," }),
    ])

    const running = controller.submit('Update the config')
    await vi.waitFor(() => expect(applyStarted).toBe(true))
    expect(controller.getSnapshot().configurationDiffs?.typescript?.lines).toEqual(changed)
    await running
    expect(controller.getSnapshot().configurationDiffs?.typescript?.lines).toEqual(changed)

    const conversation = await controller.captureConversation()
    const reloaded = new ChatController(backend(), {
      configurationSource: source,
      initialTurns: conversation.completedTurns,
      ...(conversation.configurationBaseline
        ? { initialConfigurationBaseline: conversation.configurationBaseline }
        : {}),
    })
    expect(reloaded.getSnapshot().configurationDiffs?.typescript?.lines).toEqual(changed)
  })

  it('clears a denied draft from an earlier turn without showing a reverse configuration diff', async () => {
    let name = 'Active'
    let finishDenial!: () => void
    const denialPending = new Promise<void>((resolve) => {
      finishDenial = resolve
    })
    const controller = new ChatController(
      backend(async function* (prompt) {
        const applying = prompt === 'apply'
        yield {
          type: 'toolStart',
          toolUseId: 'config',
          name: 'strands_config',
          input: { action: applying ? 'apply' : 'update' },
        }
        if (applying) {
          await denialPending
          yield {
            type: 'toolResult',
            toolUseId: 'config',
            status: 'error',
            content: [{ type: 'text', text: 'DENIED: Tool call denied by the user: strands_config' }],
          }
        } else {
          name = prompt
          yield { type: 'toolResult', toolUseId: 'config', status: 'success', content: [] }
        }
        return { stopReason: 'endTurn' }
      }),
      {
        configurationSource: () => ({
          preferredLanguage: 'typescript',
          documents: {
            typescript: { source: `createHarness({ name: '${name}' })`, generated: true },
            python: { source: `create_harness(name="${name}")`, generated: true },
          },
        }),
      }
    )

    await controller.submit('Rejected')
    expect(controller.getSnapshot().configurationDiffs?.typescript?.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'remove', text: expect.stringContaining('Active') }),
        expect.objectContaining({ kind: 'add', text: expect.stringContaining('Rejected') }),
      ])
    )
    const applying = controller.submit('apply')
    await vi.waitFor(() =>
      expect(controller.getSnapshot().activeTurn?.entries).toContainEqual(
        expect.objectContaining({ type: 'tool', name: 'strands_config', status: 'running' })
      )
    )
    await controller.submit('/config')
    name = 'Active'
    controller.refreshConfiguration(true)

    expect(controller.getSnapshot().configuration?.documents.typescript.source).toContain('Active')
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'config',
      configuration: { documents: { typescript: { source: expect.stringContaining('Active') } } },
    })
    expect(controller.getSnapshot().configurationDiffs).toBeUndefined()
    finishDenial()
    await applying
    expect(controller.getSnapshot().configurationDiffs).toBeUndefined()

    await controller.submit('Next')
    for (const language of ['typescript', 'python'] as const) {
      const lines = controller.getSnapshot().configurationDiffs?.[language]?.lines
      expect(lines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'remove', text: expect.stringContaining('Active') }),
          expect.objectContaining({ kind: 'add', text: expect.stringContaining('Next') }),
        ])
      )
      expect(lines?.some((line) => line.text.includes('Rejected'))).toBe(false)
    }
  })

  it('offers to reload the session from a directory export so source edits hot-reload', async () => {
    const useExportedProject = vi.fn()
    const exportAgentProject = vi.fn(async () => '/tmp/exported-agent')
    const controller = new ChatController(backend(), { exportAgentProject, useExportedProject })

    await controller.submit('/export')
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows.find((row) => row.label === 'TypeScript')!)
    await controller.activatePanelRow({
      label: 'Continue',
      description: 'portable',
      value: 'export:name:typescript:portable',
    })
    await controller.activatePanelRow(
      controller.getSnapshot().panel!.rows.find((row) => row.label === 'Default folder')!
    )
    expect(exportAgentProject).toHaveBeenCalledWith('typescript', expect.any(String), 'directory')
    const panel = controller.getSnapshot().panel!
    expect(panel.title).toBe('Export complete')
    expect(panel.body).toBe('Saved a copy. No automatic updates.')
    expect(panel.rows[0]).toMatchObject({ label: 'Use for this session', value: 'export:use-project' })

    await controller.activatePanelRow(panel.rows[0]!)
    expect(useExportedProject).toHaveBeenCalledExactlyOnceWith('/tmp/exported-agent')
  })

  it('does not offer to reload from a zip export', async () => {
    const useExportedProject = vi.fn()
    const exportAgentProject = vi.fn(async () => '/tmp/exported-agent.zip')
    const controller = new ChatController(backend(), { exportAgentProject, useExportedProject })

    await controller.submit('/export typescript /tmp/exported-agent.zip')
    expect(exportAgentProject).toHaveBeenCalled()
    const panel = controller.getSnapshot().panel!
    expect(panel.title).toBe('Export complete')
    expect(panel.rows.map((row) => row.label)).toEqual(['Copy path', 'Copy launch command'])
    expect(useExportedProject).not.toHaveBeenCalled()
  })

  it('sends a file after its marker, and shows the marker on the turn', async () => {
    const prompts: Array<string | ContentBlockData[]> = []
    const controller = new ChatController(
      idleBackend({
        id: 'attachment-test',
        async *stream(prompt) {
          prompts.push(prompt)
          yield { type: 'textDelta', text: 'I can see it.' }
          return { stopReason: 'endTurn' }
        },
      })
    )
    const bytes = new Uint8Array([1, 2, 3])
    const marker = fileMarker(0, 'Image #1')

    const turn = await controller.submit({
      text: `Describe ${marker} briefly`,
      attachments: [
        {
          marker,
          path: '/tmp/frog.png',
          name: 'frog.png',
          size: bytes.byteLength,
          kind: 'image',
          content: { image: { format: 'png', source: { bytes } } },
        },
      ],
    })

    expect(prompts).toEqual([
      [{ text: 'Describe [Image #1]' }, { image: { format: 'png', source: { bytes } } }, { text: ' briefly' }],
    ])
    expect(turn).toMatchObject({
      prompt: 'Describe [Image #1] briefly',
      entries: [{ type: 'assistant', text: 'I can see it.' }],
    })
  })

  it('sanitizes runtime display metadata while preserving the workspace path', () => {
    const target = backend()
    Object.assign(target, {
      id: 'test\u0007',
      name: 'Te\u001b[31mst',
      info: () => ({
        model: 'model\u009b31m',
        tools: [{ name: 're\u001b[2Jad', description: 'line\tone\nline\u0007two' }],
      }),
    })
    const controller = new ChatController(target, {
      runtime: {
        session: 'saved\u001b]52;c;x\u0007',
        cwd: '/tmp/\u009b31mproject',
        configuration: [{ label: 'source\u0007', value: 'local\u001b[2J' }],
      },
    })

    expect(controller.getSnapshot().runtime).toMatchObject({
      agent: 'Test',
      backendId: 'test',
      model: 'model',
      session: 'saved',
      cwd: '/tmp/\u009b31mproject',
      tools: [{ name: 'read', description: 'line\tone\nlinetwo' }],
      configuration: [{ label: 'source', value: 'local' }],
    })
  })

  it.each(['synchronous', 'late'] as const)(
    'refreshes latest context spend on %s completion without retaining unavailable token splits',
    async (timing) => {
      const occupancy: ChatContextUsage = {
        currentTokens: 5,
        projectedTokens: 8,
        contextWindow: 1000,
        breakdown: {
          categories: [
            { kind: 'userMessages', tokens: 5 },
            { kind: 'assistantMessages', tokens: 3 },
          ],
        },
      }
      const total = { totalTokens: 116, cacheReadInputTokens: 10, cacheWriteInputTokens: 2 }
      let publish!: (usage: ChatRunResult['usage']) => void
      const unsubscribe = vi.fn()
      const controller = new ChatController(
        backend(async function* () {
          yield { type: 'textDelta', text: 'done' }
          return {
            stopReason: 'endTurn',
            context: { ...occupancy, inputTokens: 5, outputTokens: 3, totalTokens: 8 },
            watchUsage: (listener) => {
              publish = listener
              if (timing === 'synchronous') {
                listener(total)
              }
              return unsubscribe
            },
          }
        })
      )
      await controller.submit('work')
      await controller.submit('/context')
      if (timing === 'late') {
        expect(controller.getSnapshot().context.inputTokens).toBe(5)
        publish(total)
      }
      expect(controller.getSnapshot().panel?.kind).toBe('context')
      expect(controller.getSnapshot().context).toEqual({ ...occupancy, ...total })
      expect(controller.getSnapshot().completedTurns[0]?.usage).toEqual(total)
      expect(unsubscribe).toHaveBeenCalledTimes(1)
      await controller.dispose()
    }
  )

  it.each(['active', 'completed'] as const)(
    'preserves a newer %s turn context when an older turn finishes spending',
    async (state) => {
      let publish!: (usage: ChatRunResult['usage']) => void
      let finish!: () => void
      const pending = new Promise<void>((resolve) => {
        finish = resolve
      })
      const context = { currentTokens: 20, projectedTokens: 28, inputTokens: 20, outputTokens: 8, totalTokens: 28 }
      const controller = new ChatController(
        backend(async function* (prompt) {
          if (prompt === 'first') {
            yield { type: 'textDelta', text: 'done' }
            return {
              stopReason: 'endTurn',
              watchUsage: (listener) => {
                publish = listener
                return (): void => {}
              },
            }
          }
          yield { type: 'context', usage: context }
          await pending
          return { stopReason: 'endTurn', context }
        })
      )
      await controller.submit('first')
      const submitting = controller.submit('second')
      await vi.waitFor(() => expect(controller.getSnapshot().context).toEqual(context))
      if (state === 'completed') {
        finish()
        await submitting
      }
      publish({ totalTokens: 116, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 })
      expect(controller.getSnapshot().completedTurns[0]?.usage?.totalTokens).toBe(116)
      expect(controller.getSnapshot().context).toEqual(context)
      finish()
      await submitting
      await controller.dispose()
    }
  )

  it.each(['clear', 'close', 'dispose'] as const)('removes pending usage subscriptions on %s', async (action) => {
    let publish: ((usage: ChatRunResult['usage']) => void) | undefined
    const unsubscribe = vi.fn()
    const target = backend(async function* () {
      yield { type: 'textDelta', text: 'done' }
      return {
        stopReason: 'endTurn',
        watchUsage: (listener) => {
          publish = listener
          return unsubscribe
        },
      }
    })
    target.clear = vi.fn(async () => {})
    const controller = new ChatController(target)
    await controller.submit('work')
    const publishStaleUsage = publish
    expect(unsubscribe).not.toHaveBeenCalled()
    if (action === 'clear') {
      await controller.submit('/clear')
      await controller.submit('new conversation')
    } else {
      await controller[action]()
    }
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    publishStaleUsage?.({ totalTokens: 116, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 })
    expect(controller.getSnapshot().completedTurns[0]?.usage).toBeUndefined()
    await controller.dispose()
  })

  it('does not register late usage subscriptions after disposal during a stream', async () => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const watchUsage = vi.fn()
    const target = backend(async function* () {
      yield { type: 'textDelta', text: 'working' }
      await pending
      return { stopReason: 'endTurn', watchUsage }
    })
    const controller = new ChatController(target)
    const submitting = controller.submit('work')
    await controller.dispose()
    finish()
    await submitting
    expect(watchUsage).not.toHaveBeenCalled()
  })

  it('reports unknown slash commands without starting a turn', async () => {
    const command = 'loop'
    const controller = new ChatController(backend())

    expect(controller.commandTokens(`/${command}`)[0]?.token).toBeUndefined()

    await controller.submit(`/${command}`)

    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'error',
      title: 'unknown command',
      rows: [{ label: `/${command}`, description: 'Type / to browse commands or use /skills to list skills.' }],
    })
    expect(controller.getSnapshot().completedTurns).toEqual([])
  })

  it('sends a message that starts with a path or an amount, and not a mistyped command', async () => {
    const controller = new ChatController(backend())
    const texts = ['/etc/hosts explain this file', '$5 is what I paid, why?', '/modle now']
    for (const text of texts) await controller.submit(text)
    expect(controller.getSnapshot()).toMatchObject({
      completedTurns: texts.slice(0, 2).map((prompt) => ({ prompt })),
      panel: { kind: 'error', title: 'unknown command' },
    })
  })

  it('toggles MCP and skill discovery from settings and persists them', async () => {
    const setSettings = vi.fn(async () => {})
    const controller = new ChatController(backend(), { setSettings })

    await controller.submit('/settings')
    await controller.activatePanelRow({ label: '', description: '', value: 'settings:Auto-Discovery' })
    const rows = controller.getSnapshot().panel!.rows
    const mcpRow = rows.find((row) => row.value === 'mcpDiscovery')!
    const skillRow = rows.find((row) => row.value === 'skillDiscovery')!
    expect(mcpRow).toMatchObject({
      description: 'off · only explicit --mcp-config sources load · applies at next launch',
      control: { kind: 'toggle', checked: false },
    })
    expect(skillRow).toMatchObject({
      description: 'off · only configured skills directories load · applies at next launch',
      control: { kind: 'toggle', checked: false },
    })

    expect(await controller.activatePanelRow(mcpRow)).toBe(true)
    expect(setSettings).toHaveBeenNthCalledWith(1, { mcpDiscovery: true })
    expect(controller.getSnapshot().settings.mcpDiscovery).toBe(true)
    expect(controller.getSnapshot().panel!.rows.find((row) => row.value === 'mcpDiscovery')).toMatchObject({
      description: 'on · adds conventional Claude, Kiro, Gemini, Codex, and Strands sources · applies at next launch',
      control: { kind: 'toggle', checked: true },
    })

    expect(await controller.activatePanelRow(skillRow)).toBe(true)
    expect(setSettings).toHaveBeenNthCalledWith(2, { skillDiscovery: true })
    expect(controller.getSnapshot().settings.skillDiscovery).toBe(true)
    expect(controller.getSnapshot().panel!.rows.find((row) => row.value === 'skillDiscovery')).toMatchObject({
      description: 'on · adds conventional user and workspace sources · applies at next launch',
      control: { kind: 'toggle', checked: true },
    })
  })

  it('selects a context offload threshold from settings', async () => {
    const setSettings = vi.fn(async () => {})
    const controller = new ChatController(backend(), { setSettings })

    await controller.submit('/settings')
    await controller.activatePanelRow({ label: '', description: '', value: 'settings:Agent' })
    const threshold = controller.getSnapshot().panel!.rows.find((row) => row.value === 'contextOffloadThreshold')!

    expect(threshold).toMatchObject({
      description: 'applies at next launch',
      control: {
        kind: 'segmented',
        options: [
          { label: 'Default', value: 'default', active: true },
          { label: '1.5k', value: '1500' },
          { label: '2.5k', value: '2500' },
          { label: '5k', value: '5000' },
          { label: '10k', value: '10000' },
        ],
      },
    })

    expect(await controller.activatePanelRow({ ...threshold, value: 'contextOffloadThreshold=5000' })).toBe(true)
    expect(setSettings).toHaveBeenCalledWith({ contextOffloadThreshold: 5_000 })
    expect(controller.getSnapshot().settings.contextOffloadThreshold).toBe(5_000)
  })

  it('disables startup update prompts outside the settings panel', async () => {
    const setSettings = vi.fn(async () => {})
    const controller = new ChatController(backend(), { setSettings })

    await controller.submit('/settings')
    await controller.activatePanelRow({ label: '', description: '', value: 'settings:Updates' })
    expect(controller.getSnapshot().panel?.rows.find((row) => row.value === 'updatePrompts')).toMatchObject({
      label: 'Startup update prompts',
      control: { kind: 'toggle', checked: true },
    })

    expect(await controller.setSettings({ updatePrompts: false })).toBe(true)
    expect(setSettings).toHaveBeenCalledWith({ updatePrompts: false })
    expect(controller.getSnapshot().settings.updatePrompts).toBe(false)
    expect(controller.getSnapshot().panel?.rows.find((row) => row.value === 'updatePrompts')).toMatchObject({
      description: 'off · available updates remain visible in the footer',
      control: { kind: 'toggle', checked: false },
    })
  })

  it('runs bang commands through the active backend shell stream', async () => {
    const modelPrompts: string[] = []
    const shellCommands: string[] = []
    const target = backend(async function* (prompt) {
      modelPrompts.push(prompt)
      yield { type: 'textDelta', text: 'model response' }
      return { stopReason: 'endTurn' }
    })
    target.streamShell = async function* (command) {
      shellCommands.push(command)
      yield { type: 'toolStart', toolUseId: 'shell-1', name: 'shell', input: { command } }
      yield {
        type: 'toolOutputDelta',
        toolUseId: 'shell-1',
        stream: 'stdout',
        text: '/workspace\n',
      }
      yield {
        type: 'toolResult',
        toolUseId: 'shell-1',
        status: 'success',
        content: [{ type: 'text', text: '/workspace\n' }],
      }
      return { stopReason: 'endTurn' }
    }
    const controller = new ChatController(target)

    expect(controller.commandTokens('!pwd')[0]?.token).toBe('!')
    const turn = await controller.submit('!  pwd ')

    expect(shellCommands).toEqual(['pwd'])
    expect(modelPrompts).toEqual([])
    expect(turn).toMatchObject({
      prompt: '!  pwd',
      status: 'complete',
      entries: [
        {
          type: 'tool',
          name: 'shell',
          input: { command: 'pwd' },
          status: 'success',
          result: [{ type: 'text', text: '/workspace\n' }],
        },
      ],
    })
  })

  it('reports bang commands as unavailable when the backend has no sandbox execution capability', async () => {
    const controller = new ChatController(backend())

    await controller.submit('!pwd')

    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'error',
      title: 'shell unavailable',
      rows: [
        {
          label: '!pwd',
          description: expect.stringContaining('built-in Strands connection'),
        },
      ],
    })
  })

  it('queues a bang command behind a running turn', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const shellCommands: string[] = []
    const target = backend(async function* () {
      yield { type: 'textDelta', text: 'Working.' }
      await gate
      return { stopReason: 'endTurn' }
    })
    target.queueSteering = vi.fn(() => true)
    target.streamShell = async function* (command) {
      shellCommands.push(command)
      yield { type: 'toolStart', toolUseId: 'shell-1', name: 'shell', input: { command } }
      yield { type: 'toolResult', toolUseId: 'shell-1', status: 'success', content: [] }
      return { stopReason: 'endTurn' }
    }
    const controller = new ChatController(target)

    const running = controller.submit('work')
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))
    const queued = controller.steer('!pwd')

    expect(target.queueSteering).not.toHaveBeenCalled()
    expect(controller.getSnapshot().queuedPrompts).toMatchObject([{ prompt: '!pwd' }])
    expect(target.cancel).not.toHaveBeenCalled()

    release()
    await running
    await queued
    expect(shellCommands).toEqual(['pwd'])
  })

  it('publishes backend-owned tasks and exact context metrics', async () => {
    const controller = new ChatController(
      backend(async function* () {
        yield {
          type: 'tasks',
          tasks: [{ id: 'todo-1', label: 'Do work', status: 'in_progress', source: 'todo' }],
        }
        yield { type: 'context', usage: { currentTokens: 120, projectedTokens: 145, contextWindow: 1_000 } }
        yield { type: 'textDelta', text: 'done' }
        return {
          stopReason: 'endTurn',
          context: { inputTokens: 100, outputTokens: 25 },
        }
      })
    )

    await controller.submit('work')

    expect(controller.getSnapshot()).toMatchObject({
      status: 'idle',
      tasks: [{ id: 'todo-1', label: 'Do work', status: 'in_progress', source: 'todo' }],
      context: {
        currentTokens: 120,
        projectedTokens: 145,
        contextWindow: 1_000,
        inputTokens: 100,
        outputTokens: 25,
      },
      completedTurns: [{ status: 'complete', entries: [{ type: 'assistant', text: 'done' }] }],
    })
  })

  it('keeps an open tasks panel synchronized with idle backend updates', async () => {
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    const stopWatching = vi.fn()
    const target = backend()
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return stopWatching
    }
    const controller = new ChatController(target)

    await controller.submit('/tasks')
    taskListener?.([
      {
        id: 'task-completed',
        label: 'Archive report',
        status: 'completed',
        source: 'background',
      },
      {
        id: 'todo-1',
        label: 'Update documentation',
        status: 'in_progress',
        source: 'todo',
      },
      {
        id: 'task-failed',
        label: 'Run deployment',
        status: 'failed',
        source: 'background',
      },
      {
        id: 'task-waiting',
        label: 'Await approval',
        status: 'paused',
        source: 'background',
      },
      {
        id: 'task-1',
        label: 'Review authentication',
        status: 'working',
        source: 'background',
        detail: 'subagent | task-1',
      },
    ])

    expect(controller.getSnapshot()).toMatchObject({
      tasks: [
        { id: 'task-completed' },
        { id: 'todo-1' },
        { id: 'task-failed' },
        { id: 'task-waiting' },
        { id: 'task-1' },
      ],
      panel: {
        kind: 'tasks',
        title: 'Tasks (4)',
        searchable: true,
        rows: [
          {
            label: 'Review authentication',
            description: 'subagent · task-1',
            badge: { text: 'running', tone: 'success' },
          },
          {
            label: 'Await approval',
            badge: { text: 'waiting', tone: 'warning' },
          },
          {
            label: 'Archive report',
            badge: { text: 'completed', tone: 'success' },
          },
          {
            label: 'Run deployment',
            badge: { text: 'failed', tone: 'danger' },
          },
        ],
      },
    })

    await controller.dispose()
    expect(stopWatching).toHaveBeenCalledOnce()
  })

  it('opens a live background task detail panel and releases its subscription on close', async () => {
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    let activityListener: ((activity: BackgroundAgentActivity | undefined) => void) | undefined
    const stopActivity = vi.fn()
    let activity: BackgroundAgentActivity = {
      toolUseId: 'dispatch-1',
      taskId: 'task-1',
      name: 'reviewer',
      task: 'Review authentication.',
      status: 'working',
      entries: [{ type: 'reasoning', text: 'Inspecting routes.' }],
    }
    const target = backend()
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return () => {}
    }
    target.getTaskActivity = () => activity
    target.watchTaskActivity = (_taskId, listener) => {
      activityListener = listener
      listener(activity)
      return stopActivity
    }
    const controller = new ChatController(target)

    taskListener?.([
      {
        id: 'task-1',
        label: 'reviewer: Review authentication.',
        status: 'working',
        source: 'background',
        toolUseId: 'dispatch-1',
      },
    ])
    await controller.submit('/tasks')
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[0]!)

    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'detail',
      title: 'agent reviewer | working',
      activity: expect.objectContaining({
        name: 'reviewer',
        status: 'working',
        entries: expect.arrayContaining([{ type: 'reasoning', text: 'Inspecting routes.' }]),
      }),
    })

    activity = {
      ...activity,
      status: 'completed',
      entries: [
        ...activity.entries,
        {
          type: 'tool',
          toolUseId: 'child-tool-1',
          name: 'read',
          input: { path: 'auth.ts' },
          status: 'success',
          result: 'source',
        },
        { type: 'assistant', text: 'Authentication is sound.' },
      ],
    }
    const detailUpdates = vi.fn()
    controller.subscribe(detailUpdates)
    activityListener?.(activity)
    activityListener?.(activity)

    await vi.waitFor(() =>
      expect(controller.getSnapshot().panel).toMatchObject({
        title: 'agent reviewer | completed',
        activity: expect.objectContaining({
          status: 'completed',
          entries: expect.arrayContaining([{ type: 'assistant', text: 'Authentication is sound.' }]),
        }),
      })
    )
    expect(detailUpdates).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().panel).toMatchObject({
      activity: {
        entries: expect.arrayContaining([expect.objectContaining({ type: 'tool', name: 'read', status: 'success' })]),
      },
    })

    expect(controller.dismissPanel()).toBe(true)
    expect(stopActivity).toHaveBeenCalledOnce()
  })

  it('shows one completion notice until the result is delivered', () => {
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    const target = backend()
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return () => {}
    }
    const controller = new ChatController(target)
    const task = {
      id: 'task-1',
      label: 'reviewer',
      source: 'background' as const,
      toolUseId: 'dispatch-1',
    }

    taskListener?.([{ ...task, status: 'working', deliveryState: 'pending' }])
    taskListener?.([{ ...task, status: 'completed', deliveryState: 'ready', result: 'No issue found.' }])

    expect(controller.getSnapshot().notices).toMatchObject([
      { status: 'success', text: 'Background task completed (reviewer)', taskId: 'task-1' },
    ])

    taskListener?.([])

    expect(controller.getSnapshot().notices).toEqual([])
  })

  it('stays interactive while background work runs and wakes the agent when a result is ready', async () => {
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    let resultReady = false
    const prompts: string[] = []
    const target = backend(async function* (prompt) {
      prompts.push(prompt)
      yield { type: 'textDelta', text: `reply to ${prompt}` }
      return { stopReason: 'endTurn' }
    })
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return () => {}
    }
    target.hasReadyBackgroundResults = () => resultReady
    target.streamBackgroundResults = async function* () {
      resultReady = false
      yield { type: 'reasoningDelta', text: 'Considering the completed review.' }
      yield { type: 'textDelta', text: 'The background review found no issues.' }
      return { stopReason: 'endTurn' }
    }
    const controller = new ChatController(target)
    const task = {
      id: 'task-1',
      label: 'reviewer: Review authentication.',
      status: 'working' as const,
      source: 'background' as const,
      deliveryState: 'pending' as const,
    }

    taskListener?.([task])
    expect(controller.getSnapshot().status).toBe('idle')
    await controller.submit('Can we discuss something else?')
    expect(prompts).toEqual(['Can we discuss something else?'])

    resultReady = true
    taskListener?.([{ ...task, status: 'completed', deliveryState: 'ready' }])
    await vi.waitFor(() => expect(controller.getSnapshot().completedTurns).toHaveLength(2))

    expect(controller.getSnapshot().completedTurns[1]).toMatchObject({
      prompt: '',
      source: 'background',
      status: 'complete',
      entries: [
        { type: 'reasoning', text: 'Considering the completed review.' },
        { type: 'assistant', text: 'The background review found no issues.' },
      ],
    })
  })

  it('queues an automatic result continuation behind an active user turn', async () => {
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    let releaseUserTurn!: () => void
    let resultReady = false
    let backgroundRuns = 0
    const userTurn = new Promise<void>((resolve) => {
      releaseUserTurn = resolve
    })
    const target = backend(async function* () {
      await userTurn
      yield { type: 'textDelta', text: 'Foreground response.' }
      return { stopReason: 'endTurn' }
    })
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return () => {}
    }
    target.hasReadyBackgroundResults = () => resultReady
    target.streamBackgroundResults = async function* () {
      backgroundRuns += 1
      resultReady = false
      yield { type: 'textDelta', text: 'Background result received.' }
      return { stopReason: 'endTurn' }
    }
    target.streamPeer = async function* () {
      yield { type: 'textDelta', text: 'Peer message received.' }
      return { stopReason: 'endTurn' }
    }
    const controller = new ChatController(target)
    const running = controller.submit('Keep chatting.')
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))

    resultReady = true
    taskListener?.([
      {
        id: 'task-1',
        label: 'reviewer',
        status: 'completed',
        source: 'background',
        deliveryState: 'ready',
      },
    ])
    controller.enqueuePeerMessage({
      from: { id: 'agent-2', name: 'Reviewer' },
      body: 'One more thing.',
    })
    await Promise.resolve()
    expect(backgroundRuns).toBe(0)

    releaseUserTurn()
    await running
    await vi.waitFor(() => expect(controller.getSnapshot().completedTurns).toHaveLength(3))
    expect(backgroundRuns).toBe(1)
    expect(controller.getSnapshot().completedTurns.map((turn) => turn.source ?? 'user')).toEqual([
      'user',
      'background',
      'peer',
    ])
  })

  it('attempts each ready background-task generation only once after delivery failure', async () => {
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    let attempts = 0
    const target = backend()
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return () => {}
    }
    target.hasReadyBackgroundResults = () => true
    target.streamBackgroundResults = async function* () {
      attempts += 1
      yield* []
      throw new Error('provider unavailable')
    }
    const controller = new ChatController(target)
    const ready = {
      id: 'task-1',
      label: 'reviewer',
      status: 'completed' as const,
      source: 'background' as const,
      deliveryState: 'ready' as const,
      result: 'done',
    }

    vi.useFakeTimers()
    try {
      taskListener?.([ready])
      await vi.runAllTimersAsync()
      expect(controller.getSnapshot().completedTurns).toHaveLength(1)
      taskListener?.([ready])
      await vi.runAllTimersAsync()
      expect(attempts).toBe(1)

      taskListener?.([{ ...ready, id: 'task-2' }])
      await vi.runAllTimersAsync()
      expect(attempts).toBe(2)
    } finally {
      await controller.dispose()
      vi.useRealTimers()
    }
  })

  it('shows unknown context values before the first model response', async () => {
    const controller = new ChatController(backend())

    await controller.submit('/context')

    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'context',
      rows: [],
    })
    expect(controller.getSnapshot().context).toEqual({})
  })

  it('replaces final context instead of retaining unavailable fields from the prior turn', async () => {
    let turn = 0
    const controller = new ChatController(
      backend(async function* () {
        yield* []
        turn++
        return turn === 1
          ? {
              stopReason: 'endTurn',
              context: {
                currentTokens: 100,
                projectedTokens: 125,
                contextWindow: 1_000,
                inputTokens: 100,
                outputTokens: 25,
                totalTokens: 125,
              },
            }
          : {
              stopReason: 'endTurn',
              context: {
                projectedTokens: 155,
                contextWindow: 1_000,
                totalTokens: 155,
              },
            }
      })
    )

    await controller.submit('first')
    await controller.submit('second')

    expect(controller.getSnapshot().context).toEqual({
      projectedTokens: 155,
      contextWindow: 1_000,
      totalTokens: 155,
    })
  })

  it('restores the prior context when a turn fails after a partial update', async () => {
    let turn = 0
    const controller = new ChatController(
      backend(async function* () {
        turn++
        if (turn === 1) {
          return {
            stopReason: 'endTurn',
            context: {
              currentTokens: 100,
              projectedTokens: 125,
              contextWindow: 1_000,
            },
          }
        }
        yield { type: 'context', usage: { currentTokens: 200, projectedTokens: 250, contextWindow: 1_000 } }
        throw new Error('model failed')
      })
    )

    await controller.submit('first')
    const expected = { currentTokens: 100, projectedTokens: 125, contextWindow: 1_000 }
    expect(controller.getSnapshot().context).toEqual(expected)

    await controller.submit('second')

    expect(controller.getSnapshot().context).toEqual(expected)
  })

  it('returns control immediately, forwards repeated cancellation, and queues the next turn behind the SDK lock', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const prompts: string[] = []
    const target = backend(async function* (prompt) {
      prompts.push(prompt)
      if (prompt === 'long task') {
        yield { type: 'toolStart', toolUseId: 'tool-1', name: 'bash', input: { command: 'sleep 10' } }
        await gate
        return { stopReason: 'cancelled' }
      }
      yield { type: 'textDelta', text: 'Ready again.' }
      return { stopReason: 'endTurn' }
    })
    const controller = new ChatController(target)
    const running = controller.submit('long task')
    await vi.waitFor(() => expect(controller.getSnapshot().activeTurn?.entries).toHaveLength(1))

    expect(controller.cancel()).toBe(true)
    expect(target.cancel).toHaveBeenCalledOnce()
    expect(controller.getSnapshot()).toMatchObject({
      status: 'interrupting',
      completedTurns: [{ status: 'cancelled' }],
    })
    expect(controller.getSnapshot().activeTurn).toBeUndefined()
    expect(controller.getSnapshot().completedTurns[0]?.entries[0]).toMatchObject({
      type: 'tool',
      status: 'cancelled',
    })
    expect(controller.cancel()).toBe(true)
    expect(target.cancel).toHaveBeenCalledTimes(2)
    const queued = controller.submit('next task')
    await Promise.resolve()
    expect(prompts).toEqual(['long task'])

    release()
    await Promise.all([running, queued])
    expect(prompts).toEqual(['long task', 'next task'])
    expect(controller.getSnapshot().completedTurns.map((turn) => turn.status)).toEqual(['cancelled', 'complete'])
  })

  it('keeps attachment content when editing and steering a queued prompt', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const prompts: Array<string | ContentBlockData[]> = []
    const queueSteering = vi.fn(() => true)
    const controller = new ChatController(
      idleBackend({
        id: 'attachment-queue-test',
        queueSteering,
        drainSteering: () => [],
        async *stream(prompt) {
          prompts.push(prompt)
          yield { type: 'textDelta', text: 'Done.' }
          if (typeof prompt === 'string') {
            await gate
          }
          return { stopReason: 'endTurn' }
        },
      })
    )
    const first = controller.submit('first')
    await vi.waitFor(() => expect(prompts).toEqual(['first']))
    const marker = fileMarker(0, 'notes.md')
    const attachments = [
      { marker, path: '/tmp/notes.md', name: 'notes.md', size: 5, kind: 'document', content: { text: 'hello' } },
    ] as const
    const queued = controller.submit({ text: `second ${marker}`, attachments })

    const { id } = controller.getSnapshot().queuedPrompts[0]!
    expect(controller.updateQueuedPrompt(id, { text: marker, attachments })).toBe(true)
    expect(controller.getSnapshot().queuedPrompts).toEqual([{ id, prompt: marker }])

    const followUp = controller.submit('follow-up')
    controller.moveQueuedPrompt(id, 1)
    expect(controller.steerQueued(id)).toBe(true)
    expect(queueSteering).not.toHaveBeenCalled()
    expect(controller.getSnapshot().queuedPrompts.map(({ prompt }) => prompt)).toEqual([marker, 'follow-up'])
    release()
    await Promise.all([first, queued, followUp])
    expect(prompts).toEqual([
      'first',
      [{ text: '[notes.md]' }, { text: '<file name="notes.md">\nhello\n</file>' }],
      'follow-up',
    ])
  })

  it('accepts and runs queued prompts in order while the active turn continues', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const prompts: string[] = []
    const target = backend(async function* (prompt) {
      prompts.push(prompt)
      if (prompt === 'first') {
        yield { type: 'textDelta', text: 'Working.' }
        await gate
      }
      return { stopReason: 'endTurn' }
    })
    const controller = new ChatController(target)
    const idle = vi.fn()
    controller.subscribe(() => {
      if (!controller.busy) idle()
    })

    const first = controller.submit('first')
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))
    const second = controller.submit('second')
    const third = controller.submit('third')

    expect(prompts).toEqual(['first'])
    expect(controller.getSnapshot().queuedPrompts).toMatchObject([{ prompt: 'second' }, { prompt: 'third' }])

    release()
    await Promise.all([first, second, third])

    expect(prompts).toEqual(['first', 'second', 'third'])
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    expect(controller.getSnapshot().completedTurns.map((turn) => turn.prompt)).toEqual(['first', 'second', 'third'])
    await vi.waitFor(() => expect(idle).toHaveBeenCalledOnce())
  })

  it.each([
    { queued: false, fails: false },
    { queued: false, fails: true },
    { queued: true, fails: false },
    { queued: true, fails: true },
  ])('resumes work after a live setting save, queued=$queued fails=$fails', async ({ queued, fails }) => {
    let finishTurn!: () => void
    const turnGate = new Promise<void>((resolve) => {
      finishTurn = resolve
    })
    let finishSave!: () => void
    const saveGate = new Promise<void>((resolve) => {
      finishSave = resolve
    })
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    let resultReady = false
    const runs: string[] = []
    const target = backend(async function* (prompt) {
      runs.push(prompt)
      if (prompt === 'first') await turnGate
      yield { type: 'textDelta', text: `reply to ${prompt}` }
      return { stopReason: 'endTurn' }
    })
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return () => {}
    }
    target.hasReadyBackgroundResults = () => resultReady
    target.streamBackgroundResults = async function* () {
      runs.push('background')
      resultReady = false
      yield { type: 'textDelta', text: 'Background result received.' }
      return { stopReason: 'endTurn' }
    }
    const controller = new ChatController(target, {
      settings: { animations: true },
      setSettings: async () => {
        await saveGate
        if (fails) throw new Error('Settings could not be saved')
      },
    })
    try {
      const first = controller.submit('first')
      await vi.waitFor(() => expect(runs).toEqual(['first']))
      const second = queued ? controller.submit('second') : undefined
      await controller.submit('/settings')
      const saving = controller.activatePanelRow({ label: '', description: '', value: 'animations=false' })
      resultReady = true
      taskListener?.([
        { id: 'task-1', label: 'reviewer', status: 'completed', source: 'background', deliveryState: 'ready' },
      ])
      finishTurn()
      await first
      expect(runs).toEqual(['first'])

      finishSave()
      expect(await saving).toBe(!fails)
      await vi.waitFor(() => expect(runs).toEqual(queued ? ['first', 'second', 'background'] : ['first', 'background']))
      await second
      await vi.waitFor(() => expect(controller.busy).toBe(false))
      expect(controller.getSnapshot().settings.animations).toBe(fails)
      expect(controller.getSnapshot().queuedPrompts).toEqual([])
    } finally {
      finishTurn()
      finishSave()
      await controller.dispose()
    }
  })

  it('does not resume background work when a pending setting save finishes after disposal', async () => {
    let finishSave!: () => void
    const saveGate = new Promise<void>((resolve) => {
      finishSave = resolve
    })
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    const target = backend()
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return () => {}
    }
    target.hasReadyBackgroundResults = () => true
    const background = vi.fn(async function* () {
      yield { type: 'textDelta' as const, text: 'Background result received.' }
      return { stopReason: 'endTurn' }
    })
    target.streamBackgroundResults = background
    const controller = new ChatController(target, { setSettings: () => saveGate })
    const saving = controller.setSettings({ animations: false })
    taskListener?.([
      { id: 'task-1', label: 'reviewer', status: 'completed', source: 'background', deliveryState: 'ready' },
    ])
    expect(background).not.toHaveBeenCalled()
    await controller.dispose()
    finishSave()
    await saving
    expect(background).not.toHaveBeenCalled()
  })

  it('deletes queued user messages, settles their submissions, and preserves the remaining order', async () => {
    // https://github.com/strands-agents/harness-sdk/issues/5531
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const prompts: string[] = []
    const target = backend(async function* (prompt) {
      prompts.push(prompt)
      yield { type: 'textDelta', text: 'Working.' }
      if (prompt === 'first') await gate
      return { stopReason: 'endTurn' }
    })
    target.streamPeer = async function* (message) {
      prompts.push(message.body)
      yield* []
      return { stopReason: 'endTurn' }
    }
    const controller = new ChatController(target)
    const first = controller.submit('first')
    try {
      await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))
      const deleted = controller.submit('delete me')
      controller.enqueuePeerMessage({ from: { id: 'peer', name: 'Peer' }, body: 'peer message' })
      const blanked = controller.submit('clear me')
      const kept = controller.submit('keep me')
      const [unwanted, peer, blank, last] = controller.getSnapshot().queuedPrompts.map(({ id }) => id)
      expect(controller.removeQueuedPrompt(unwanted!)).toBe(true)
      await expect(deleted).resolves.toBeUndefined()
      expect(controller.removeQueuedPrompt(unwanted!)).toBe(false)
      expect(controller.removeQueuedPrompt(peer!)).toBe(false)
      expect(controller.updateQueuedPrompt(blank!, '  ')).toBe(true)
      await expect(blanked).resolves.toBeUndefined()
      expect(controller.getSnapshot().queuedPrompts.map(({ prompt }) => prompt)).toEqual(['peer message', 'keep me'])
      release()
      await Promise.all([first, kept])
      expect(prompts).toEqual(['first', 'peer message', 'keep me'])
      expect(controller.removeQueuedPrompt(last!)).toBe(false)
    } finally {
      release()
      await first
      await controller.dispose()
    }
  })

  it('queues peer messages at the turn boundary without interpreting them as local commands', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const prompts: string[] = []
    const peerMessages: string[] = []
    const target = backend(async function* (prompt) {
      prompts.push(prompt)
      if (prompt === 'first') {
        yield { type: 'textDelta', text: 'Working.' }
        await gate
      }
      return { stopReason: 'endTurn' }
    })
    target.streamPeer = async function* (message) {
      peerMessages.push(message.body)
      yield { type: 'textDelta', text: 'Peer message handled.' }
      return { stopReason: 'endTurn' }
    }
    const controller = new ChatController(target)
    const message = {
      from: { id: 'agent-2', name: 'Reviewer' },
      body: '/exit',
    }

    const first = controller.submit('first')
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))
    expect(controller.enqueuePeerMessage(message)).toBe(true)
    const human = controller.submit('human follow-up')

    expect(controller.getSnapshot().queuedPrompts).toMatchObject([
      { prompt: '/exit', source: 'peer', from: 'Reviewer' },
      { prompt: 'human follow-up' },
    ])

    release()
    await Promise.all([first, human])
    await vi.waitFor(() => expect(controller.getSnapshot().completedTurns).toHaveLength(3))

    expect(prompts).toEqual(['first', 'human follow-up'])
    expect(peerMessages).toEqual(['/exit'])
    expect(controller.getSnapshot()).toMatchObject({
      status: 'idle',
      completedTurns: [
        { prompt: 'first' },
        {
          prompt: '/exit',
          source: 'peer',
          peer: { id: 'agent-2', name: 'Reviewer' },
          entries: [{ type: 'assistant', text: 'Peer message handled.' }],
        },
        { prompt: 'human follow-up' },
      ],
    })
  })

  it('caps the pending peer inbox while a turn is running', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const target = backend(async function* () {
      yield { type: 'textDelta', text: 'Working.' }
      await gate
      return { stopReason: 'endTurn' }
    })
    target.streamPeer = async function* () {
      yield* []
      return { stopReason: 'endTurn' }
    }
    const controller = new ChatController(target)
    const running = controller.submit('first')
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))

    for (let index = 0; index < 32; index += 1) {
      expect(
        controller.enqueuePeerMessage({
          from: { id: 'agent-2', name: 'Reviewer' },
          body: `Message ${index}.`,
        })
      ).toBe(true)
    }
    expect(
      controller.enqueuePeerMessage({
        from: { id: 'agent-2', name: 'Reviewer' },
        body: 'Overflow.',
      })
    ).toBe(false)

    controller.close()
    release()
    await running
  })

  it('interrupts for steering and runs that prompt ahead of queued follow-ups', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const prompts: string[] = []
    const target = backend(async function* (prompt) {
      prompts.push(prompt)
      if (prompt === 'first') {
        yield { type: 'textDelta', text: 'Initial direction.' }
        await gate
      }
      return { stopReason: 'endTurn' }
    })
    target.queueSteering = vi.fn(() => true)
    target.drainSteering = vi.fn().mockReturnValueOnce(['change direction now']).mockReturnValue([])
    const controller = new ChatController(target)

    const first = controller.submit('first')
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))
    const queued = controller.submit('ordinary follow-up')
    const steering = controller.steer('change direction now')

    expect(target.cancel).not.toHaveBeenCalled()
    expect(controller.cancel()).toBe(true)
    expect(target.cancel).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().queuedPrompts.map((prompt) => prompt.prompt)).toEqual([
      'change direction now',
      'ordinary follow-up',
    ])

    release()
    await Promise.all([first, steering, queued])

    expect(prompts).toEqual(['first', 'change direction now', 'ordinary follow-up'])
    expect(controller.getSnapshot().completedTurns.map((turn) => turn.status)).toEqual([
      'cancelled',
      'complete',
      'complete',
    ])
  })

  /** An agent that takes no text while it works, as in Python. Its first turn runs until it is cancelled. */
  function busyController(result: Partial<ChatRunResult> = {}) {
    const prompts: string[] = []
    let stop!: () => void
    const stopped = new Promise<void>((resolve) => (stop = resolve))
    const target = backend(async function* (prompt) {
      prompts.push(prompt)
      yield { type: 'textDelta', text: 'Working.' }
      if (prompts.length > 1) return { stopReason: 'endTurn' }
      await stopped
      return { stopReason: 'cancelled', ...result }
    })
    target.cancel = vi.fn(stop)
    const controller = new ChatController(target)
    void controller.submit('first')
    for (const text of ['one', 'two', 'three']) void controller.submit(text)
    return { controller, prompts, target }
  }

  it('sends the first waiting message on Esc, once, and keeps the order of the others', async () => {
    const { controller, prompts, target } = busyController()
    await vi.waitFor(() => expect(prompts).toEqual(['first']))
    expect(controller.cancelAndRecall()).toBeUndefined()
    await vi.waitFor(() => expect(controller.busy).toBe(false))
    expect(target.cancel).toHaveBeenCalledOnce()
    expect(prompts).toEqual(['first', 'one', 'two', 'three'])
  })

  it('sends two messages that are steered one after the other in that order', async () => {
    const { controller, prompts } = busyController()
    await vi.waitFor(() => expect(prompts).toEqual(['first']))
    const [, two, three] = controller.getSnapshot().queuedPrompts
    controller.steerQueued(three!.id)
    controller.steerQueued(two!.id)
    await vi.waitFor(() => expect(controller.busy).toBe(false))
    expect(prompts).toEqual(['first', 'three', 'two', 'one'])
  })

  it('sends the message of a turn again when steering cut it off before the agent took it', async () => {
    const { controller, prompts } = busyController({ inputDropped: true })
    await vi.waitFor(() => expect(prompts).toEqual(['first']))
    controller.steerQueued()
    await vi.waitFor(() => expect(controller.busy).toBe(false))
    expect(prompts).toEqual(['first', 'first', 'one', 'two', 'three'])
    expect(controller.getSnapshot().completedTurns.map((turn) => turn.prompt)).toEqual(['first', 'one', 'two', 'three'])
  })

  it.each(['direct', 'queued'])('injects %s steering into a running turn without cancelling it', async (source) => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const target = backend(async function* () {
      yield { type: 'textDelta', text: 'Working.' }
      await gate
      return { stopReason: 'endTurn' }
    })
    let consumeSteering = (): void => {}
    target.queueSteering = vi.fn((_prompt, onConsumed) => {
      consumeSteering = onConsumed
      return true
    })
    target.drainSteering = () => []
    const controller = new ChatController(target)

    const running = controller.submit('first')
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))
    if (source === 'queued') {
      const queued = controller.submit('/etc/hosts is wrong')
      expect(controller.steerQueued('missing')).toBe(false)
      expect(controller.steerQueued()).toBe(true)
      await expect(queued).resolves.toBeUndefined()
      expect(controller.steerQueued()).toBe(false)
    } else {
      await controller.steer('/etc/hosts is wrong')
    }

    expect(target.queueSteering).toHaveBeenCalledWith('/etc/hosts is wrong', expect.any(Function))
    expect(target.cancel).not.toHaveBeenCalled()
    expect(controller.getSnapshot()).toMatchObject({
      pendingSteering: ['/etc/hosts is wrong'],
      queuedPrompts: [],
    })

    consumeSteering()
    expect(controller.getSnapshot().pendingSteering).toEqual([])
    expect(controller.getSnapshot().activeTurn?.entries).toEqual([
      expect.objectContaining({ type: 'assistant', text: 'Working.' }),
      expect.objectContaining({ type: 'user', text: '/etc/hosts is wrong' }),
    ])
    release()
    await running
  })

  it.each(['complete', 'cancel', 'error'] as const)(
    'settles remote steering before queued work after %s',
    async (ending) => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let finishDrain!: (prompts: string[]) => void
      const drain = new Promise<string[]>((resolve) => {
        finishDrain = resolve
      })
      const prompts: string[] = []
      const receipts: Array<() => void> = []
      const target = backend(async function* (prompt) {
        prompts.push(prompt)
        if (prompt === 'first') {
          yield { type: 'textDelta', text: 'Working.' }
          await gate
          if (ending === 'error') throw new Error('stream failed')
          if (ending === 'cancel') yield { type: 'textDelta', text: 'Ignored after cancellation.' }
        }
        return { stopReason: 'endTurn' }
      })
      target.queueSteering = (_prompt, consumed) => {
        receipts.push(consumed)
        return true
      }
      target.drainSteering = vi.fn().mockReturnValueOnce(drain).mockReturnValue([])
      const controller = new ChatController(target)
      const running = controller.submit('first')
      await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))
      await controller.steer('same prompt')
      await controller.steer('same prompt')
      const queued = controller.submit('ordinary follow-up')
      if (ending === 'cancel') {
        expect(controller.cancel()).toBe(true)
        expect(target.cancel).toHaveBeenCalledOnce()
        expect(controller.getSnapshot().completedTurns[0]?.status).toBe('cancelled')
      }
      release()
      await vi.waitFor(() => expect(target.drainSteering).toHaveBeenCalledOnce())
      expect(prompts).toEqual(['first'])
      receipts[0]!()
      finishDrain(['same prompt'])
      await Promise.all([running, queued])
      receipts[0]!()
      receipts[1]!()
      expect(prompts).toEqual(['first', 'same prompt', 'ordinary follow-up'])
      expect(controller.getSnapshot().pendingSteering).toEqual([])
      expect(controller.getSnapshot().completedTurns[0]?.status).toBe(ending === 'cancel' ? 'cancelled' : ending)
      expect(controller.getSnapshot().completedTurns[0]?.entries.filter((entry) => entry.type === 'user')).toEqual([
        expect.objectContaining({ text: 'same prompt' }),
      ])
      if (ending === 'cancel') {
        expect(controller.getSnapshot().completedTurns[0]?.entries[0]).toMatchObject({
          type: 'assistant',
          text: 'Working.',
        })
      }
      await controller.dispose()
    }
  )

  it.each(['complete', 'error'] as const)('queues new steering behind an outstanding %s drain', async (ending) => {
    let finishDrain!: (prompts: string[]) => void
    const drain = new Promise<string[]>((resolve) => {
      finishDrain = resolve
    })
    const prompts: string[] = []
    const target = backend(async function* (prompt) {
      prompts.push(prompt)
      yield* []
      if (prompt === 'first' && ending === 'error') throw new Error('stream failed')
      return { stopReason: 'endTurn' }
    })
    target.queueSteering = vi.fn(() => true)
    target.drainSteering = vi.fn().mockReturnValueOnce(drain).mockReturnValue([])
    const controller = new ChatController(target)
    const first = controller.submit('first')
    await vi.waitFor(() => expect(target.drainSteering).toHaveBeenCalledOnce())
    const next = controller.steer('after drain started')
    expect(target.queueSteering).not.toHaveBeenCalled()
    expect(target.cancel).not.toHaveBeenCalled()
    expect(prompts).toEqual(['first'])
    finishDrain([])
    await Promise.all([first, next])
    expect(prompts).toEqual(['first', 'after drain started'])
    expect(controller.getSnapshot().completedTurns[0]?.status).toBe(ending)
    await controller.dispose()
  })

  it.each(['throw', 'reject'] as const)(
    'does not replay uncertain steering when drain fails by %s',
    async (failure) => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const prompts: string[] = []
      const target = backend(async function* (prompt) {
        prompts.push(prompt)
        await gate
        yield* []
        return { stopReason: 'endTurn' }
      })
      let consumed = (): void => {}
      target.queueSteering = (_prompt, onConsumed) => {
        consumed = onConsumed
        return true
      }
      target.drainSteering = vi
        .fn()
        .mockImplementationOnce(() => {
          if (failure === 'throw') throw new Error('worker stopped')
          return Promise.reject(new Error('worker stopped'))
        })
        .mockReturnValue([])
      const controller = new ChatController(target)
      const first = controller.submit('first')
      await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))
      await controller.steer('delivery uncertain')
      release()
      await first
      consumed()
      expect(prompts).toEqual(['first'])
      expect(controller.getSnapshot()).toMatchObject({
        status: 'idle',
        pendingSteering: [],
        queuedPrompts: [],
        notices: [
          expect.objectContaining({
            status: 'error',
            text: expect.stringContaining('worker stopped\ndelivery uncertain'),
          }),
        ],
      })
      expect(controller.getSnapshot().completedTurns[0]?.entries).toEqual([])
      await controller.dispose()
    }
  )

  it.each(['close', 'dispose'] as const)(
    'discards remote steering while %s settles outstanding work',
    async (ending) => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let finishDrain!: (prompts: string[]) => void
      let rejectDrain!: (error: Error) => void
      const drain = new Promise<string[]>((resolve, reject) => {
        finishDrain = resolve
        rejectDrain = reject
      })
      const prompts: string[] = []
      const target = backend(async function* (prompt) {
        prompts.push(prompt)
        await gate
        yield* []
        return { stopReason: 'endTurn' }
      })
      target.queueSteering = () => true
      target.drainSteering = vi.fn(() => drain)
      target.dispose = vi.fn(async () => {
        if (ending === 'close') finishDrain(['must not replay'])
        else rejectDrain(new Error('disposed'))
        release()
      })
      const controller = new ChatController(target)
      const first = controller.submit('first')
      await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))
      await controller.steer('must not replay')
      const queued = controller.submit('also discarded')
      controller.cancel()
      if (ending === 'close') controller.close()
      await controller.dispose()
      await Promise.all([first, queued])
      expect(target.dispose).toHaveBeenCalledOnce()
      expect(target.drainSteering).toHaveBeenCalledOnce()
      expect(prompts).toEqual(['first'])
      expect(controller.getSnapshot()).toMatchObject({ status: 'closed', queuedPrompts: [], pendingSteering: [] })
    }
  )

  it('closes on exit words and converts backend failures into turn errors', async () => {
    const target = backend(async function* () {
      yield* []
      throw new Error('provider unavailable')
    })
    const controller = new ChatController(target)

    await controller.submit('hello')
    expect(controller.getSnapshot().completedTurns[0]).toMatchObject({
      status: 'error',
      error: 'provider unavailable',
    })

    await controller.submit('QUIT')
    expect(controller.getSnapshot()).toMatchObject({ status: 'closed', exitCode: 0 })
  })

  it.each([
    [false, 'Enter'],
    [true, 'Enter'],
    [false, 'Steer'],
    [true, 'Steer'],
  ])('sends a message whose credentials failed once more on request (reload=%s, %s)', async (reload, request) => {
    const marker = fileMarker(0, 'Image #1')
    const text = `first ${marker}`
    const image = {
      marker,
      path: '/tmp/image.png',
      name: 'image.png',
      size: 1,
      kind: 'image' as const,
      content: { image: { format: 'png' as const, source: { bytes: new Uint8Array([0]) } } },
    }
    const prompts: unknown[] = []
    let fail!: () => void
    const controller = new ChatController(
      idleBackend({
        async *stream(prompt) {
          prompts.push(prompt)
          yield* []
          if (prompts.length > 1) return { stopReason: 'endTurn' }
          await new Promise<void>((resolve) => (fail = resolve))
          throw new Error('The security token included in the request is expired')
        },
      }),
      { credentials: { awsFromShell: () => false, reloadChanged: () => reload } }
    )
    const failed = controller.submit({ text, attachments: [image] })
    void controller.submit('second')
    await vi.waitFor(() => expect(fail).toBeDefined())
    fail()
    await failed

    expect(controller.busy).toBe(false)
    expect(controller.getSnapshot()).toMatchObject({
      queueHeld: true,
      queuedPrompts: [{ prompt: text }, { prompt: 'second' }],
    })
    expect(prompts).toHaveLength(1)

    if (request === 'Steer') controller.steerQueued()
    else {
      controller.sendHeld()
      controller.sendHeld()
    }
    if (reload) {
      expect(controller.takeUnsent().map(({ input }) => input)).toMatchObject([
        { text, attachments: [image] },
        { text: 'second' },
      ])
    } else {
      await vi.waitFor(() => expect(prompts).toHaveLength(3))
      await vi.waitFor(() => expect(controller.busy).toBe(false))
      expect(prompts[1]).toEqual(prompts[0])
      expect(prompts[2]).toBe('second')
      expect(controller.getSnapshot().queuedPrompts).toEqual([])
    }
    expect(prompts).toHaveLength(reload ? 1 : 3)
    await controller.dispose()
  })

  it('sends what waits since the credentials failed before a new message', async () => {
    const prompts: unknown[] = []
    const controller = new ChatController(
      idleBackend({
        async *stream(prompt) {
          prompts.push(prompt)
          yield* []
          if (prompts.length === 1) throw new Error('The security token included in the request is expired')
          return { stopReason: 'endTurn' }
        },
      })
    )
    await controller.submit('first')
    await controller.submit('new')
    expect(prompts).toEqual(['first', 'first', 'new'])
    await controller.dispose()
  })

  const failingBackend = (message: string): ChatBackend =>
    idleBackend({
      async *stream() {
        yield* []
        throw new Error(message)
      },
    })

  const devChat = (backend: ChatBackend, options: ConstructorParameters<typeof ChatController>[1] = {}) =>
    new ChatController(backend, {
      streamPresentation: {},
      runtime: {
        devWorkspace: {
          root: '/project/strands-dev',
          entrypoint: '/project/agent.ts',
          boundEntrypoint: '/project/agent.ts',
          origin: 'discovered',
        },
        cwd: '/project',
      },
      ...options,
    })

  it('shouldOpenAFixPanelWhenATurnFailsInADevChat', async () => {
    const controller = devChat(failingBackend('Python agent exited (1). Traceback: boom'))

    await controller.submit('hello')

    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'error',
      title: 'Agent turn failed',
      fixDirectory: '/project',
      rows: [{ description: 'Python agent exited (1). Traceback: boom' }],
    })
    await controller.dispose()
  })

  it.each([
    ['missing AWS credentials', 'Could not load credentials from any providers'],
    ['an invalid security token', 'The security token included in the request is invalid.'],
  ])('shouldOfferModelSetupWhenADevChatTurnFailsWith %s', async (_, message) => {
    const controller = devChat(failingBackend(message), { requestSetup: vi.fn() })

    await controller.submit('hello')

    const panel = controller.getSnapshot().panel
    expect(panel).toMatchObject({
      kind: 'error',
      title: 'Model provider needs setup',
      modelSetup: true,
      rows: [{ description: message }],
    })
    expect(panel).not.toHaveProperty('fixDirectory')
    expect(controller.getSnapshot().completedTurns[0]?.recoveryHint).toContain(
      'Press Ctrl+S to choose a model provider'
    )
    await controller.dispose()
  })

  it('shouldNotAskForARestartOrBlameTheAgentWhenTheCredentialsOfADevChatExpire', async () => {
    const controller = devChat(failingBackend('The security token included in the request is expired'), {
      requestSetup: vi.fn(),
    })

    await controller.submit('hello')

    expect(controller.getSnapshot().panel).toBeUndefined()
    expect(controller.getSnapshot().completedTurns[0]?.recoveryHint).toContain('in another terminal')
    await controller.dispose()
  })

  it('shouldSaveTheFailedPromptForAResumeWhenAUserTurnFails', async () => {
    const saveFailedTurns = vi.fn(async () => {})
    const controller = new ChatController(
      idleBackend({
        async *stream() {
          yield* []
          throw new Error('provider unavailable')
        },
      }),
      {
        streamPresentation: {},
        failedTurns: { saved: [], save: saveFailedTurns },
        sessions: {
          current: 'saved-session',
          directory: '/sessions',
          list: vi.fn(),
          resolve: vi.fn(),
        },
      }
    )

    await controller.submit('first question')
    await controller.submit('second question')

    expect(saveFailedTurns).toHaveBeenLastCalledWith([
      { prompt: 'first question', error: 'provider unavailable' },
      { prompt: 'second question', error: 'provider unavailable' },
    ])
    await controller.dispose()
  })

  it('shouldClearTheSavedFailedPromptsWhenALaterTurnCompletes', async () => {
    const saveFailedTurns = vi.fn(async () => {})
    let fail = true
    const controller = new ChatController(
      idleBackend({
        async *stream() {
          yield* []
          if (fail) throw new Error('socket hang up')
          return { stopReason: 'endTurn' }
        },
      }),
      {
        streamPresentation: {},
        failedTurns: { saved: [], save: saveFailedTurns },
        sessions: {
          current: 'saved-session',
          directory: '/sessions',
          list: vi.fn(),
          resolve: vi.fn(),
        },
      }
    )

    await controller.submit('first question')
    fail = false
    await controller.submit('first question')
    await controller.submit('next question')

    expect(saveFailedTurns.mock.calls).toEqual([[[{ prompt: 'first question', error: 'socket hang up' }]], [[]]])
    await controller.dispose()
  })

  it('shouldReportANoticeWhenTheFailedPromptCannotBeSaved', async () => {
    const saveFailedTurns = vi.fn(async () => Promise.reject(new Error('disk full')))
    const controller = new ChatController(
      idleBackend({
        async *stream() {
          yield* []
          throw new Error('socket hang up')
        },
      }),
      {
        streamPresentation: {},
        failedTurns: { saved: [], save: saveFailedTurns },
        sessions: {
          current: 'saved-session',
          directory: '/sessions',
          list: vi.fn(),
          resolve: vi.fn(),
        },
      }
    )

    await controller.submit('hello')

    expect(controller.getSnapshot().notices).toContainEqual(
      expect.objectContaining({
        status: 'error',
        text: 'The failed message could not be saved for a resume: disk full',
      })
    )
    await controller.dispose()
  })

  it('shouldShowTheSavedFailedPromptsAfterTheRestoredConversationWhenASessionResumes', async () => {
    const controller = new ChatController(idleBackend(), {
      initialMessages: [
        new Message({ role: 'user', content: [new TextBlock('earlier question')] }),
        new Message({ role: 'assistant', content: [new TextBlock('earlier answer')] }),
      ],
      failedTurns: {
        saved: [{ prompt: 'failed question', error: 'The security token included in the request is expired' }],
        save: vi.fn(async () => {}),
      },
    })

    expect(controller.getSnapshot().completedTurns).toMatchObject([
      { prompt: 'earlier question', status: 'complete' },
      {
        prompt: 'failed question',
        status: 'error',
        error: 'The security token included in the request is expired',
        recoveryHint: 'The conversation does not include this message. Send it again to retry.',
      },
    ])
    await controller.dispose()
  })

  it('shouldShowWhatDevDeactivatedWhenADevChatOpensAnAgentWithCustomState', async () => {
    const controller = devChat(idleBackend(), {
      devStateNotice: 'Dev deactivated the custom session manager and memory of this agent in this chat.',
    })

    expect(controller.getSnapshot().notices).toContainEqual({
      id: 'dev-state',
      status: 'error',
      text: 'Dev deactivated the custom session manager and memory of this agent in this chat.',
    })
    await controller.dispose()
  })

  it('shouldNotOpenAFixPanelWhenATurnFailsOutsideADevChat', async () => {
    const controller = new ChatController(failingBackend('The security token included in the request is expired'), {
      streamPresentation: {},
      runtime: { cwd: '/project' },
    })

    await controller.submit('hello')

    expect(controller.getSnapshot().completedTurns[0]?.status).toBe('error')
    expect(controller.getSnapshot().panel).toBeUndefined()
    await controller.dispose()
  })

  it('marks a silent response as delayed, clears on progress, and allows exit while cancellation is stuck', async () => {
    vi.useFakeTimers()
    let respond!: () => void
    let finish!: () => void
    const response = new Promise<void>((resolve) => {
      respond = resolve
    })
    const completion = new Promise<void>((resolve) => {
      finish = resolve
    })
    const target = backend(async function* () {
      await response
      yield { type: 'textDelta', text: 'Still here' }
      await completion
      return { stopReason: 'cancelled' }
    })
    let permissionChanged!: (request: ChatPermissionRequest | undefined) => void
    target.watchPermissions = (listener) => {
      permissionChanged = listener
      return () => {}
    }
    const controller = new ChatController(target)
    const running = controller.submit('hello')
    try {
      await vi.advanceTimersByTimeAsync(29_999)
      expect(controller.getSnapshot().activeTurn?.responseDelayed).toBeUndefined()
      permissionChanged({ id: 'background-permission', toolName: 'shell', input: {}, options: [] })
      await vi.advanceTimersByTimeAsync(1)
      expect(controller.getSnapshot().panel?.kind).toBe('permission')
      permissionChanged(undefined)
      expect(controller.getSnapshot().panel).toBeUndefined()
      expect(controller.getSnapshot().activeTurn?.responseDelayed).toBe(true)
      respond()
      await vi.advanceTimersByTimeAsync(0)
      expect(controller.getSnapshot().activeTurn?.responseDelayed).toBeUndefined()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(controller.getSnapshot().activeTurn?.responseDelayed).toBe(true)
      controller.cancel()
      expect(controller.getSnapshot().completedTurns[0]).toMatchObject({ status: 'cancelled' })
      expect(controller.getSnapshot().completedTurns[0]?.responseDelayed).toBeUndefined()
      await controller.submit('/exit')
      expect(controller.getSnapshot().status).toBe('closed')
      expect(controller.hardExitCode).toBe(130)
    } finally {
      respond()
      finish()
      await running
      await controller.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['tool', 'permission', 'shell'] as const)(
    'does not label a %s wait as a delayed model response',
    async (kind) => {
      vi.useFakeTimers()
      let finish!: () => void
      const completion = new Promise<void>((resolve) => {
        finish = resolve
      })
      const stream = async function* (): AsyncGenerator<ChatEvent, ChatRunResult, undefined> {
        if (kind === 'tool') {
          yield { type: 'toolStart', toolUseId: 'slow-tool', name: 'shell', input: {} }
        } else if (kind === 'permission') {
          yield {
            type: 'permission',
            request: { id: 'permission', toolName: 'shell', input: {}, options: [] },
          }
        }
        await completion
        return { stopReason: 'endTurn' }
      }
      const target = backend(stream)
      target.streamShell = stream
      const controller = new ChatController(target)
      const running = controller.submit(kind === 'shell' ? '!sleep 60' : 'hello')
      try {
        await vi.advanceTimersByTimeAsync(60_000)
        expect(controller.getSnapshot().activeTurn?.status).toBe('running')
        expect(controller.getSnapshot().activeTurn?.responseDelayed).toBeUndefined()
      } finally {
        finish()
        await running
        await controller.dispose()
        vi.useRealTimers()
      }
    }
  )

  it('shows all built-in provider filters when discovery returns no models', async () => {
    const target = backend()
    target.info = () => ({ model: 'bedrock/current-model' })
    target.listModels = vi.fn(() => [])
    const controller = new ChatController(target)

    await controller.openModelPanel()

    const panel = controller.getSnapshot().panel!
    expect(panel.filters).toEqual([
      { id: 'all', label: 'All' },
      { id: 'bedrock', label: 'Amazon Bedrock' },
      { id: 'bedrock-mantle', label: 'Amazon Bedrock (Mantle)' },
      { id: 'anthropic', label: 'Anthropic' },
      { id: 'openai', label: 'OpenAI' },
      { id: 'google', label: 'Google Gemini' },
      { id: 'ollama', label: 'Ollama' },
      { id: 'litellm', label: 'LiteLLM' },
    ])
    expect(panel.rows).toHaveLength(1)
    expect(panel.rows.flatMap((row) => (row.value ? [row.value] : []))).toEqual([])
    expect(target.listModels).toHaveBeenCalledOnce()
  })

  it.each([undefined, 'openai', 'remote-catalog'])(
    'keeps ACP provider filters limited to its reported catalog: %s',
    async (catalog) => {
      const target = backend()
      target.listModels = () => [
        { id: 'remote-model', name: 'Remote model', description: '', ...(catalog ? { catalog } : {}) },
        { id: 'other-model', name: 'Other model', description: '', ...(catalog ? { catalog } : {}) },
      ]
      const controller = new ChatController({ ...target, protocol: 'acp' })

      await controller.openModelPanel()

      expect(controller.getSnapshot().panel?.filters).toEqual([
        { id: 'all', label: 'All' },
        ...(catalog ? [{ id: catalog, label: catalog === 'openai' ? 'OpenAI' : catalog }] : []),
      ])
      expect(controller.getSnapshot().panel?.rows).toHaveLength(2)
    }
  )

  it('changes only known AWS profiles and skips the current explicit selection', async () => {
    const target = backend()
    target.listModels = () => []
    target.switchModel = vi.fn()
    const select = vi.fn()
    let profile = ''
    const controller = new ChatController(target, {
      awsProfile: {
        get: () => ({
          value: profile,
          options: [
            { value: '', label: 'Default credential chain' },
            { value: 'team/a b', label: 'team/a b' },
          ],
        }),
        select,
      },
    })
    const activate = (value: string): Promise<boolean> =>
      controller.activatePanelRow({ label: '', description: '', value })
    try {
      await controller.openModelPanel()
      expect(await activate('aws-profile:toggle')).toBe(true)
      expect(controller.getSnapshot().panel).toMatchObject({ awsProfile: { open: true } })
      expect(await activate('aws-profile:select:')).toBe(true)
      expect(controller.getSnapshot().panel).toMatchObject({ awsProfile: { open: false } })
      expect(await activate('aws-profile:select:unknown')).toBe(false)
      expect(select).not.toHaveBeenCalled()
      expect(await activate('aws-profile:select:team%2Fa%20b')).toBe(true)
      expect(select).toHaveBeenCalledExactlyOnceWith('team/a b')
      expect(target.switchModel).not.toHaveBeenCalled()

      profile = 'team/a b'
      await controller.openModelPanel()
      expect(await activate('aws-profile:select:team%2Fa%20b')).toBe(true)
      expect(select).toHaveBeenCalledTimes(1)
      expect(await activate('aws-profile:select:')).toBe(true)
      expect(select).toHaveBeenLastCalledWith('')
    } finally {
      await controller.dispose()
    }
  })

  it('rebuilds immediately for a model change that requires restart', async () => {
    const target = backend(async function* () {
      yield* []
      return {
        stopReason: 'endTurn',
        context: { currentTokens: 800, projectedTokens: 850, contextWindow: 200_000 },
      }
    })
    const currentId = 'bedrock/current-model'
    const nextId = 'bedrock/next-model'
    let currentModel = currentId
    target.info = () => ({ model: currentModel })
    target.listModels = () => [
      { id: currentId, name: 'Current Model', description: 'current', active: true },
      { id: nextId, name: 'Next Model', description: 'other model' },
    ]
    target.modelChangeMode = () => 'restart'
    target.switchModel = vi.fn()
    target.restartModel = vi.fn(async () => {
      currentModel = nextId
      return currentModel
    })
    const controller = new ChatController(target)

    await controller.submit('seed context')
    expect(controller.getSnapshot().context.projectedTokens).toBe(850)
    await controller.submit('/model')
    expect(controller.getSnapshot().panel?.kind).toBe('models')
    expect(controller.getSnapshot().panel?.rows[0]).toMatchObject({
      label: 'Current Model',
      badge: { text: 'current', tone: 'success' },
    })
    expect(controller.getSnapshot().panel?.rows[1]).toMatchObject({
      label: 'Next Model',
    })
    expect(controller.getSnapshot().panel?.rows[1]?.badge).toBeUndefined()
    expect(controller.getSnapshot().panel?.rows[1]?.tone).toBeUndefined()
    expect(controller.getSnapshot().panel?.body).toBe('bedrock/current-model\nbedrock/current-model')
    const nextIndex = controller.getSnapshot().panel?.rows.findIndex((row) => row.value === nextId) ?? -1
    expect(nextIndex).toBeGreaterThanOrEqual(0)
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[nextIndex]!)
    expect(target.restartModel).toHaveBeenCalledWith(nextId)
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'models',
      body: `${nextId}\n${nextId}`,
      rows: [{ label: 'Current Model' }, { label: 'Next Model', badge: { text: 'current', tone: 'success' } }],
    })
    expect(controller.getSnapshot().runtime.model).toBe(nextId)
    expect(controller.getSnapshot().context).toEqual({})
  })

  it('continues to effort after selecting a model that supports it', async () => {
    const target = backend()
    let model = 'bedrock/current-model'
    target.info = () => ({ model, effort: 'Low' })
    target.listModels = () => [
      { id: model, name: 'Current Model', description: '', active: true },
      { id: 'bedrock/next-model', name: 'Next Model', description: '' },
    ]
    target.listEfforts = vi.fn(() => [
      { id: 'low', label: 'Low', active: true },
      { id: 'high', label: 'High' },
    ])
    target.switchModel = vi.fn(async (selected) => {
      model = selected
      return selected
    })
    const controller = new ChatController(target)

    await controller.openModelPanel()
    expect(controller.getSnapshot().panel).not.toHaveProperty('slider')
    expect(target.listEfforts).not.toHaveBeenCalled()
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[1]!)

    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'effort',
      body: 'bedrock/next-model\nbedrock/next-model',
    })
  })

  it('sets effort from /effort and opens an effort-only panel without an argument', async () => {
    const target = backend()
    let effort = 'high'
    target.info = () => ({ model: 'bedrock/current-model', effort: effort === 'low' ? 'Low' : 'High' })
    target.listModels = vi.fn(() => [
      { id: 'bedrock/current-model', name: 'Current Model', description: '', active: true },
    ])
    target.listEfforts = () => [
      { id: 'low', label: 'Low', ...(effort === 'low' ? { active: true } : {}) },
      { id: 'high', label: 'High', ...(effort === 'high' ? { active: true } : {}) },
    ]
    target.setEffort = vi.fn(async (selected) => {
      effort = selected
      return selected
    })
    const controller = new ChatController(target)

    await controller.submit('/effort LOW')
    expect(target.setEffort).toHaveBeenCalledWith('low')
    expect(target.listModels).not.toHaveBeenCalled()
    expect(controller.getSnapshot().panel).toBeUndefined()
    expect(controller.getSnapshot().runtime.effort).toBe('Low')

    await controller.submit('/effort')
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'effort',
      rows: [],
      slider: { options: [{ id: 'low', active: true }, { id: 'high' }] },
    })
    expect(target.listModels).not.toHaveBeenCalled()

    await controller.activatePanelRow({ label: 'Effort', description: 'High', value: 'effort:high' })
    expect(target.setEffort).toHaveBeenLastCalledWith('high')
    expect(controller.getSnapshot().panel).toHaveProperty('slider.options', [
      { id: 'low', label: 'Low' },
      expect.objectContaining({ id: 'high', active: true }),
    ])

    await controller.submit('/model')
    expect(controller.getSnapshot().panel?.kind).toBe('models')
  })

  it('switches Ultrafast at once, only on a model that has it', async () => {
    const target = backend()
    let model = 'openai/gpt-5.4'
    let ultrafast = false
    let save!: () => void
    const saved = new Promise<void>((resolve) => (save = resolve))
    target.info = () => ({ model, effort: 'Low' })
    target.listModels = () => []
    target.listEfforts = () => [
      { id: 'low', label: 'Low', active: true },
      { id: 'high', label: 'High' },
    ]
    target.switchModel = async (selected) => (model = selected)
    target.ultrafast = () => (model.includes('gpt-6') ? ultrafast : undefined)
    const setUltrafast = vi.fn(async (enabled: boolean) => {
      await saved
      ultrafast = enabled
    })
    target.setUltrafast = setUltrafast
    const controller = new ChatController(target)
    const choose = (speed: string) => controller.activatePanelRow({ label: '', description: '', value: speed })
    await controller.submit('/effort')
    expect(controller.getSnapshot().panel).not.toHaveProperty('ultrafast')

    await controller.submit('/model openai/gpt-6-astra')
    const choices = [choose('speed:ultrafast'), choose('speed:standard'), choose('speed:ultrafast')]
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'effort', ultrafast: true })
    save()
    await Promise.all(choices)
    expect(setUltrafast.mock.calls).toEqual([[true], [false], [true]])
    expect(controller.getSnapshot().runtime.ultrafast).toBe(true)

    await controller.submit('/model openai/gpt-5.4')
    expect(controller.getSnapshot().runtime.ultrafast).toBeUndefined()
  })

  it('reports /effort as unavailable when the model has no effort levels', async () => {
    const target = backend()
    target.info = () => ({ model: 'ollama/llama3.2' })
    target.listEfforts = () => []
    const controller = new ChatController(target)

    await controller.submit('/effort')

    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'error', title: 'effort unavailable' })
  })

  it('reports an unsupported /effort level as an error', async () => {
    const target = backend()
    target.info = () => ({ model: 'bedrock/model', effort: 'High' })
    target.setEffort = vi.fn(async () => {
      throw new ModelControlError('Reasoning effort "turbo" is not supported. Choose: low, high, auto.')
    })
    const controller = new ChatController(target)

    await controller.submit('/effort turbo')
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'error',
      title: 'effort change failed',
      rows: [{ description: 'Reasoning effort "turbo" is not supported. Choose: low, high, auto.' }],
    })
    expect(controller.getSnapshot().runtime).toMatchObject({ model: 'bedrock/model', effort: 'High' })
  })

  it('catches invalid model arguments before backend mode selection can escape the TUI', async () => {
    const target = backend()
    target.info = () => ({ model: 'ollama/test-model', effort: 'Auto' })
    target.modelChangeMode = (model) => {
      resolveModelTarget(model)
      return 'restart'
    }
    target.restartModel = vi.fn()
    const controller = new ChatController(target)

    await expect(controller.submit('/model unknown/invalid-id')).resolves.toBeUndefined()
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'error',
      rows: [{ description: 'Unsupported model provider "unknown". Use /model to choose a model.' }],
    })
    expect(controller.getSnapshot().runtime).toMatchObject({ model: 'ollama/test-model', effort: 'Auto' })
    expect(target.restartModel).not.toHaveBeenCalled()
  })

  it.each(['model', 'effort'] as const)('keeps raw provider failures out of /%s errors', async (command) => {
    const target = backend()
    target.info = () => ({ model: 'ollama/qwen3:8b', effort: 'Auto' })
    const failure = vi.fn(async () => {
      throw new Error('HTTP 400 {"provider":"raw response"}\n    at provider.request (sdk.js:12)')
    })
    target.restartModel = failure
    target.setEffort = failure
    const controller = new ChatController(target)

    await controller.submit(`/${command} invalid`)
    expect(failure).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'error',
      rows: [{ description: `Could not change ${command}. Check your provider connection and try again.` }],
    })
    expect(controller.getSnapshot().runtime).toMatchObject({ model: 'ollama/qwen3:8b', effort: 'Auto' })
  })

  it('keeps live controls available and defers the latest model change', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const currentId = 'bedrock/current-model'
    const nextId = 'bedrock/next-model'
    const latestId = 'bedrock/latest-model'
    let currentModel = currentId
    const target = backend(async function* () {
      yield { type: 'textDelta', text: 'Working.' }
      await gate
      return { stopReason: 'endTurn' }
    })
    target.info = () => ({ model: currentModel })
    target.listModels = () => [
      { id: currentId, name: 'Current Model', description: 'current', active: true },
      { id: nextId, name: 'Next Model', description: 'other model' },
      { id: latestId, name: 'Latest Model', description: 'latest choice' },
    ]
    target.modelChangeMode = () => 'restart'
    target.switchModel = vi.fn()
    target.restartModel = vi.fn(async (modelId) => {
      currentModel = modelId
      return currentModel
    })
    const controller = new ChatController(target)

    const running = controller.submit('long task')
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))

    await controller.submit('/settings')
    expect(controller.getSnapshot().panel?.kind).toBe('settings')
    await controller.submit('/context')
    expect(controller.getSnapshot().panel?.kind).toBe('context')
    await controller.submit('/model')
    expect(controller.getSnapshot().panel?.kind).toBe('models')
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    expect(target.cancel).not.toHaveBeenCalled()

    const nextIndex = controller.getSnapshot().panel?.rows.findIndex((row) => row.value === nextId) ?? -1
    expect(nextIndex).toBeGreaterThanOrEqual(0)
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[nextIndex]!)
    expect(target.restartModel).not.toHaveBeenCalled()
    expect(controller.getSnapshot().notices).toEqual([
      expect.objectContaining({
        status: 'running',
        text: 'Model change queued for after the current turn: bedrock/next-model',
      }),
    ])

    await controller.openModelPanel()
    const latestIndex = controller.getSnapshot().panel?.rows.findIndex((row) => row.value === latestId) ?? -1
    expect(latestIndex).toBeGreaterThanOrEqual(0)
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[latestIndex]!)
    expect(controller.getSnapshot().notices).toEqual([
      expect.objectContaining({
        status: 'delivered',
        text: 'Model change to bedrock/next-model superseded by bedrock/latest-model',
      }),
      expect.objectContaining({
        status: 'running',
        text: 'Model change queued for after the current turn: bedrock/latest-model',
      }),
    ])

    release()
    await running

    expect(target.restartModel).toHaveBeenCalledOnce()
    expect(target.restartModel).toHaveBeenCalledWith(latestId)
    expect(controller.getSnapshot().runtime.model).toBe(latestId)
    expect(controller.getSnapshot().notices[1]).toMatchObject({
      status: 'delivered',
      text: 'bedrock/latest-model · Context window unknown',
    })
  })

  it('keeps the current model when it is chosen again after a change was queued', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const currentId = 'bedrock/current-model'
    const target = backend(async function* () {
      yield* []
      await gate
      return { stopReason: 'endTurn' }
    })
    target.info = () => ({ model: currentId })
    target.modelChangeMode = (modelId) => (modelId === currentId ? 'live' : 'restart')
    target.switchModel = vi.fn(async (modelId) => modelId)
    target.restartModel = vi.fn(async (modelId) => modelId)
    const controller = new ChatController(target)
    const running = controller.submit('long task')
    await controller.submit('/model bedrock/next-model')
    await controller.submit(`/model ${currentId}`)
    release()
    await running

    expect(target.switchModel).toHaveBeenCalledExactlyOnceWith(currentId)
    expect(target.restartModel).not.toHaveBeenCalled()
    expect(controller.getSnapshot().runtime.model).toBe(currentId)
  })

  it('stays busy until a model change queued in a turn is done, so that no reload starts before it', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const target = backend(async function* () {
      yield* []
      await gate
      return { stopReason: 'endTurn' }
    })
    let model = 'bedrock/current-model'
    target.info = () => ({ model })
    target.modelChangeMode = () => 'restart'
    target.restartModel = async (modelId) => (model = modelId)
    const controller = new ChatController(target)
    const running = controller.submit('long task')
    await controller.submit('/model bedrock/next-model')
    const idleModels = new Set<string>()
    controller.subscribe(() => {
      if (!controller.busy) idleModels.add(model)
    })

    release()
    await running

    expect([...idleModels]).toEqual(['bedrock/next-model'])
  })

  it('blocks agent replacement while background work is unresolved', async () => {
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    const target = backend()
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return () => {}
    }
    target.listModels = () => [
      { id: 'old', name: 'old', description: 'current', active: true },
      { id: 'new', name: 'new', description: 'other family' },
    ]
    target.modelChangeMode = () => 'restart'
    target.switchModel = vi.fn()
    target.restartModel = vi.fn()
    const controller = new ChatController(target)
    taskListener?.([
      {
        id: 'task-1',
        label: 'reviewer',
        status: 'working',
        source: 'background',
        deliveryState: 'pending',
      },
    ])

    await controller.submit('/model')
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[1]!)

    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'error',
      title: 'model change blocked',
    })
    expect(target.restartModel).not.toHaveBeenCalled()
  })

  it('shows cached sessions immediately while refreshing them in the background', async () => {
    let resolveRefresh!: (sessions: { id: string; name?: string; active: boolean }[]) => void
    const refresh = new Promise<{ id: string; name?: string; active: boolean }[]>((resolve) => {
      resolveRefresh = resolve
    })
    let listing = 0
    const list = vi.fn(() => {
      listing++
      return listing === 1 ? Promise.resolve([{ id: 'session-1', name: 'Initial name', active: true }]) : refresh
    })
    const controller = new ChatController(backend(), {
      sessions: {
        current: 'session-1',
        directory: '/tmp/sessions',
        list,
        resolve: async (reference) => ({
          reference,
          sessionId: 'session-1',
          sessionDirectory: '/tmp/sessions',
          workspace: '/tmp',
          active: true,
        }),
      },
    })

    await controller.submit('/sessions')
    controller.dismissPanel()
    await controller.submit('/sessions')

    const cachedPanelId = controller.getSnapshot().panel?.id
    expect(list).toHaveBeenCalledTimes(2)
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'sessions',
      title: 'Sessions (1)',
      rows: [{ label: 'Initial name' }],
    })

    resolveRefresh([
      { id: 'session-1', name: 'Updated name', active: true },
      { id: 'session-2', active: false },
    ])
    await vi.waitFor(() => expect(controller.getSnapshot().panel?.title).toBe('Sessions (2)'))
    expect(controller.getSnapshot().panel).toMatchObject({
      id: cachedPanelId,
      rows: [{ label: 'Updated name' }, { label: 'session-2' }],
    })
  })

  it('renames the current saved session and refreshes the sessions panel', async () => {
    let name: string | undefined
    const renameCurrent = vi.fn(async (nextName: string) => {
      name = nextName
      return { sessionId: 'session-1', name: nextName }
    })
    const controller = new ChatController(backend(), {
      runtime: { session: 'session-1' },
      sessions: {
        current: 'session-1',
        directory: '/tmp/sessions',
        list: vi.fn(async () => [{ id: 'session-1', ...(name ? { name } : {}), active: true }]),
        resolve: async (reference) => ({
          reference,
          sessionId: 'session-1',
          sessionDirectory: '/tmp/sessions',
          workspace: '/tmp',
          active: true,
        }),
        renameCurrent,
      },
    })

    await controller.submit('/sessions')
    controller.dismissPanel()
    await controller.submit('/sessions rename Release planning')

    expect(renameCurrent).toHaveBeenCalledWith('Release planning')
    expect(controller.getSnapshot()).toMatchObject({
      runtime: { session: 'Release planning' },
      panel: {
        kind: 'sessions',
        rows: [
          {
            label: 'Release planning',
            description: '',
            columns: ['unknown workspace', '—', 'not saved yet'],
            current: true,
          },
        ],
      },
    })
  })

  it('generates a session name in the background without replacing another panel', async () => {
    let resolveName!: (name: string) => void
    const generated = new Promise<string>((resolve) => {
      resolveName = resolve
    })
    const target = backend()
    target.generateSessionName = vi.fn(() => generated)
    const renameCurrent = vi.fn(async (name: string) => ({ sessionId: 'session-1', name }))
    const controller = new ChatController(target, {
      runtime: { session: 'Original name' },
      sessions: {
        current: 'session-1',
        directory: '/tmp/sessions',
        list: vi.fn(async () => [{ id: 'session-1', name: 'Original name', active: true }]),
        resolve: async () => ({
          sessionId: 'session-1',
          sessionDirectory: '/tmp/sessions',
          workspace: '/tmp',
          active: true,
        }),
        renameCurrent,
      },
    })

    await controller.submit('/sessions rename')
    expect(controller.busy).toBe(false)
    expect(controller.getSnapshot().notices).toMatchObject([{ status: 'running', text: 'Generating session name' }])
    await controller.submit('/help')
    const panel = controller.getSnapshot().panel
    resolveName('Generated Session Name')

    await vi.waitFor(() => expect(renameCurrent).toHaveBeenCalledWith('Generated Session Name'))
    expect(controller.getSnapshot()).toMatchObject({
      runtime: { session: 'Generated Session Name' },
      notices: [{ status: 'success', text: 'Session renamed: Generated Session Name' }],
    })
    expect(controller.getSnapshot().panel).toEqual(panel)
  })

  it('cancels a generated session name when an explicit rename supersedes it', async () => {
    let resolveName!: (name: string) => void
    let signal!: AbortSignal
    const target = backend()
    target.generateSessionName = vi.fn(
      (cancelSignal) =>
        new Promise<string>((resolve) => {
          signal = cancelSignal
          resolveName = resolve
        })
    )
    const renameCurrent = vi.fn(async (name: string) => ({ sessionId: 'session-1', name }))
    const controller = new ChatController(target, {
      runtime: { session: 'Original name' },
      sessions: {
        current: 'session-1',
        directory: '/tmp/sessions',
        list: vi.fn(async () => [{ id: 'session-1', name: 'Original name', active: true }]),
        resolve: async () => ({
          sessionId: 'session-1',
          sessionDirectory: '/tmp/sessions',
          workspace: '/tmp',
          active: true,
        }),
        renameCurrent,
      },
    })

    await controller.submit('/sessions rename')
    await controller.submit('/sessions rename Chosen name')
    resolveName('Stale Generated Name')

    await vi.waitFor(() => expect(signal.aborted).toBe(true))
    await vi.waitFor(() =>
      expect(controller.getSnapshot().notices).toMatchObject([
        { status: 'delivered', text: 'Session naming cancelled' },
      ])
    )
    expect(renameCurrent).toHaveBeenCalledExactlyOnceWith('Chosen name')
    expect(controller.getSnapshot().runtime.session).toBe('Chosen name')
  })

  it('does not apply a queued generated name after clearing the conversation', async () => {
    let releaseRename!: () => void
    const renameBlocked = new Promise<void>((resolve) => {
      releaseRename = resolve
    })
    let current = 'session-1'
    const target = backend()
    target.generateSessionName = vi
      .fn()
      .mockResolvedValueOnce('First Generated Name')
      .mockResolvedValueOnce('Second Generated Name')
    target.clear = vi.fn(async () => {
      current = 'session-2'
    })
    target.info = () => ({ sessionId: current })
    const renameCurrent = vi.fn(async (name: string) => {
      await renameBlocked
      return { sessionId: current, name }
    })
    const controller = new ChatController(target, {
      sessions: {
        get current() {
          return current
        },
        directory: '/tmp/sessions',
        list: vi.fn(async () => [{ id: current, active: true }]),
        resolve: async () => ({
          sessionId: current,
          sessionDirectory: '/tmp/sessions',
          workspace: '/tmp',
          active: true,
        }),
        renameCurrent,
      },
    })

    await controller.submit('/sessions rename')
    await vi.waitFor(() => expect(renameCurrent).toHaveBeenCalledExactlyOnceWith('First Generated Name'))
    await controller.submit('/sessions rename')
    await vi.waitFor(() => expect(target.generateSessionName).toHaveBeenCalledTimes(2))
    await controller.submit('/clear')
    releaseRename()

    await vi.waitFor(() => expect(controller.getSnapshot().runtime.session).toBe('session-2'))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(renameCurrent).toHaveBeenCalledTimes(1)
  })

  it('opens settings during a pending permission and restores it without responding', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const target = backend(async function* () {
      yield {
        type: 'permission',
        request: {
          id: 'permission-1',
          toolName: 'bash',
          input: { command: 'rm file' },
          options: [
            { id: 'allow', label: 'Allow once', kind: 'allow_once' },
            { id: 'reject', label: 'Reject', kind: 'reject_once' },
          ],
        },
      }
      await gate
      return { stopReason: 'endTurn' }
    })
    target.respondPermission = vi.fn(() => true)
    const controller = new ChatController(target)
    const running = controller.submit('do it')
    await vi.waitFor(() => expect(controller.getSnapshot().panel?.kind).toBe('permission'))
    expect(controller.getSnapshot().panel?.body).toBe('{\n  "command": "rm file"\n}')
    expect(target.cancel).not.toHaveBeenCalled()
    expect(controller.dismissPanel()).toBe(false)
    const permissionPanel = controller.getSnapshot().panel
    const openingSettings = controller.submit('/settings')
    expect(controller.getSnapshot().panel?.kind).toBe('settings')
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    expect(target.respondPermission).not.toHaveBeenCalled()
    await openingSettings
    expect(controller.dismissPanel()).toBe(true)
    expect(controller.getSnapshot().panel).toEqual(permissionPanel)
    const answering = controller.activatePanelRow(controller.getSnapshot().panel!.rows[0]!)
    expect(target.respondPermission).toHaveBeenCalledWith('permission-1', 'allow', undefined)
    expect(controller.getSnapshot().panel).toBeUndefined()
    await answering

    release()
    await running
  })

  it('handles detached permissions while idle and restores the interrupted panel', async () => {
    let permissionListener: ((request: ChatPermissionRequest | undefined) => void) | undefined
    const stopWatching = vi.fn()
    const target = backend()
    target.watchPermissions = (listener) => {
      permissionListener = listener
      return stopWatching
    }
    target.respondPermission = vi.fn((requestId, optionId) => {
      permissionListener?.(undefined)
      return Boolean(requestId && optionId)
    })
    const controller = new ChatController(target)

    await controller.submit('/tasks')
    const request: ChatPermissionRequest = {
      id: 'permission-1',
      toolName: 'bash',
      input: { command: 'git status' },
      action: 'git status',
      options: [
        { id: 'allow-once', label: 'Allow once', kind: 'allow_once' },
        { id: 'allow-always', label: 'Always allow', kind: 'allow_always' },
        { id: 'deny', label: 'Deny once', kind: 'reject_once' },
        { id: 'deny-always', label: 'Always deny', kind: 'reject_always' },
      ],
      scopes: [
        { rule: 'bash(git status)', label: 'git status' },
        { rule: 'bash', label: '* any command' },
      ],
    }
    permissionListener?.(request)

    expect(controller.getSnapshot()).toMatchObject({
      status: 'idle',
      panel: {
        kind: 'permission',
        rows: [
          { label: 'Allow once' },
          { label: 'Always allow…', description: 'Always allow · choose how broadly' },
          { label: 'Deny once', tone: 'danger' },
          { label: 'Always deny…', tone: 'danger' },
        ],
      },
    })
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[1]!)
    expect(target.respondPermission).not.toHaveBeenCalled()
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'permission',
      stage: 'allow-always',
      rows: [
        { label: 'git status', description: 'Always allow bash(git status) · remember in CLI settings' },
        { label: '* any command', description: 'Always allow bash · remember in CLI settings' },
        { label: '← Back' },
      ],
    })
    const scopePanel = controller.getSnapshot().panel
    for (const command of ['/settings', '/help', '/settings', '/settings']) {
      await controller.submit(command)
      expect(controller.getSnapshot().panel?.kind).toBe(command.slice(1))
      expect(target.respondPermission).not.toHaveBeenCalled()
    }
    expect(controller.dismissPanel()).toBe(true)
    expect(controller.getSnapshot().panel).toEqual(scopePanel)
    expect(controller.dismissPanel()).toBe(false)
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[2]!)
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'permission', selected: 1 })
    expect(controller.getSnapshot().panel).not.toHaveProperty('stage')
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[1]!)
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[1]!)
    expect(target.respondPermission).toHaveBeenCalledWith('permission-1', 'allow-always', 'bash')
    expect(controller.getSnapshot().panel?.kind).toBe('tasks')

    permissionListener?.({
      ...request,
      id: 'permission-2',
      toolName: 'write',
      input: { command: 'replace file' },
    })
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[2]!)
    expect(target.respondPermission).toHaveBeenCalledWith('permission-2', 'deny', undefined)
    expect(controller.getSnapshot().panel?.kind).toBe('tasks')

    await controller.dispose()
    expect(stopWatching).toHaveBeenCalledOnce()
  })

  it.each(['watcher', 'cancel'] as const)(
    'does not restore a hidden permission after it is cleared by %s',
    async (clear) => {
      let permissionListener: ((request: ChatPermissionRequest | undefined) => void) | undefined
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const target = backend(async function* () {
        yield {
          type: 'permission',
          request: {
            id: 'permission-1',
            toolName: 'bash',
            input: { command: 'git status' },
            options: [{ id: 'allow', label: 'Allow once', kind: 'allow_once' }],
          },
        }
        await gate
        return { stopReason: 'endTurn' }
      })
      target.watchPermissions = (listener) => {
        permissionListener = listener
        return () => {}
      }
      target.cancel.mockImplementation(() => {
        permissionListener?.(undefined)
      })
      target.respondPermission = vi.fn(() => true)
      const controller = new ChatController(target)
      const running = controller.submit('do it')
      try {
        await vi.waitFor(() => expect(controller.getSnapshot().panel?.kind).toBe('permission'))
        const openingSettings = controller.submit('/settings')
        expect(controller.getSnapshot().panel?.kind).toBe('settings')
        await openingSettings

        if (clear === 'watcher') {
          permissionListener?.(undefined)
        } else {
          expect(controller.cancel()).toBe(true)
        }

        expect(controller.getSnapshot().panel?.kind).toBe('settings')
        expect(controller.dismissPanel()).toBe(true)
        expect(controller.getSnapshot().panel).toBeUndefined()
        expect(target.respondPermission).not.toHaveBeenCalled()
      } finally {
        release()
        await running
        await controller.dispose()
      }
    }
  )

  it('keeps newer and hidden permission panels when a remote acknowledgement arrives', async () => {
    let notify: (request: ChatPermissionRequest | undefined) => void = () => {}
    let acknowledge!: (accepted: boolean) => void
    const response = new Promise<boolean>((resolve) => {
      acknowledge = resolve
    })
    const target = backend()
    target.watchPermissions = (listener) => {
      notify = listener
      return () => {}
    }
    target.respondPermission = vi.fn(() => response)
    const controller = new ChatController(target)
    const request: ChatPermissionRequest = {
      id: 'first',
      toolName: 'bash',
      input: {},
      options: [{ id: 'allow', label: 'Allow once', kind: 'allow_once' }],
    }
    notify(request)
    const row = controller.getSnapshot().panel!.rows[0]!
    const pending = controller.activatePanelRow(row)
    expect(controller.getSnapshot().panel?.kind).toBe('permission')
    expect(await controller.activatePanelRow(row)).toBe(false)
    expect(target.respondPermission).toHaveBeenCalledOnce()
    notify(undefined)
    notify({ ...request, id: 'second' })
    await controller.submit('/settings')
    acknowledge(true)
    expect(await pending).toBe(true)
    expect(controller.getSnapshot().panel?.kind).toBe('settings')
    controller.dismissPanel()
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'permission', request: { id: 'second' } })
    await controller.dispose()
  })

  it.each(['false', 'reject', 'closed'] as const)(
    'handles remote permission response %s without hiding the request',
    async (outcome) => {
      let notify: (request: ChatPermissionRequest | undefined) => void = () => {}
      let acknowledge!: (accepted: boolean) => void
      let reject!: (error: Error) => void
      const response = new Promise<boolean>((resolve, rejectResponse) => {
        acknowledge = resolve
        reject = rejectResponse
      })
      const target = backend()
      target.watchPermissions = (listener) => {
        notify = listener
        return () => {}
      }
      target.respondPermission = () => response
      const controller = new ChatController(target)
      notify({
        id: 'first',
        toolName: 'bash',
        input: {},
        options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }],
      })
      const pending = controller.activatePanelRow(controller.getSnapshot().panel!.rows[0]!)
      if (outcome === 'closed') controller.close()
      if (outcome === 'reject') reject(new Error('worker stopped'))
      else acknowledge(outcome === 'closed')
      expect(await pending).toBe(false)
      expect(controller.getSnapshot().panel).toMatchObject({ kind: 'permission', request: { id: 'first' } })
      if (outcome === 'reject')
        expect(controller.getSnapshot().notices).toEqual([
          expect.objectContaining({ status: 'error', text: expect.stringContaining('worker stopped') }),
        ])
      await controller.dispose()
    }
  )

  it('persists permission modes and toggles always-allowed tools through /permissions', async () => {
    let mode: 'default' | 'bypassPermissions' = 'default'
    let allowedTools = ['bash']
    const target = backend()
    target.info = () => ({
      model: 'test',
      tools: [
        { name: 'bash', description: 'Run commands' },
        { name: 'write', description: 'Write files' },
      ],
    })
    target.permissionStatus = () => ({
      mode,
      allowedTools: [...allowedTools],
      deniedTools: [],
      configPath: '/Users/test/.strands/cli.toml',
    })
    target.setPermissionMode = vi.fn(async (nextMode) => {
      mode = nextMode
    })
    target.allowPermission = vi.fn(async (toolName) => {
      allowedTools = [...allowedTools, toolName]
    })
    target.removeAllowedPermission = vi.fn(async (toolName) => {
      allowedTools = allowedTools.filter((candidate) => candidate !== toolName)
    })
    const controller = new ChatController(target)
    expect(controller.getSnapshot().permissionMode).toBe('default')
    expect(controller.getSnapshot().permissionPreset).toBe('custom')

    await controller.submit('/permissions')
    expect(controller.getSnapshot()).toMatchObject({
      panel: {
        kind: 'permissions',
        title: 'Permissions',
        searchable: true,
        slider: {
          label: 'Permission mode',
          options: [
            { id: 'ask', label: 'Ask' },
            { id: 'bypass', label: 'Bypass' },
            { id: 'custom', label: 'Custom', active: true },
          ],
        },
        rows: [
          { label: 'bash', control: { kind: 'toggle', checked: true } },
          { label: 'write', control: { kind: 'toggle', checked: false } },
        ],
      },
    })
    expect(controller.getSnapshot().panel?.body).toBeUndefined()
    const permissionsPanelId = controller.getSnapshot().panel?.id

    await controller.activatePanelRow({
      label: 'Permission mode',
      description: 'Bypass',
      value: 'permissions:preset:bypass',
    })
    expect(target.setPermissionMode).toHaveBeenCalledWith('bypassPermissions')
    expect(controller.getSnapshot().permissionMode).toBe('bypassPermissions')
    expect(controller.getSnapshot().panel?.id).toBe(permissionsPanelId)
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'permissions',
      slider: { options: expect.arrayContaining([expect.objectContaining({ id: 'bypass', active: true })]) },
    })
    const bypassedToolRows = controller.getSnapshot().panel?.rows ?? []
    expect(bypassedToolRows).toMatchObject([
      { label: 'bash', control: { kind: 'toggle', checked: true } },
      { label: 'write', control: { kind: 'toggle', checked: true } },
    ])
    expect(bypassedToolRows.every((row) => row.value === undefined)).toBe(true)

    await controller.submit('/permissions default')
    expect(controller.getSnapshot().permissionMode).toBe('default')
    expect(controller.getSnapshot().panel?.id).toBe(permissionsPanelId)
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[1]!)
    expect(target.allowPermission).toHaveBeenCalledWith('write')
    expect(controller.getSnapshot().panel?.id).toBe(permissionsPanelId)
    expect(controller.getSnapshot().panel?.rows.find((row) => row.label === 'write')?.control).toEqual({
      kind: 'toggle',
      checked: true,
    })

    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[0]!)
    expect(target.removeAllowedPermission).toHaveBeenCalledWith('bash')
    expect(controller.getSnapshot().panel?.rows.find((row) => row.label === 'bash')?.control).toEqual({
      kind: 'toggle',
      checked: false,
    })

    expect(target.setPermissionMode).toHaveBeenLastCalledWith('default')

    await controller.activatePanelRow({
      label: 'Permission mode',
      description: 'Ask',
      value: 'permissions:preset:ask',
    })
    expect(target.removeAllowedPermission).toHaveBeenCalledWith('write')
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'permissions',
      slider: { options: expect.arrayContaining([expect.objectContaining({ id: 'ask', active: true })]) },
    })
    expect(controller.getSnapshot().permissionPreset).toBe('ask')
    expect(controller.getSnapshot().panel?.rows.every((row) => row.value === undefined)).toBe(true)
  })

  it('toggles built-in tools through /tools and applies the selection on close', async () => {
    const apply = vi.fn()
    const controller = new ChatController(backend(), {
      builtinTools: {
        choices: () => [
          { name: 'shell', description: 'Run shell commands', enabled: true },
          { name: 'web_search', description: 'Search the web', enabled: false, thirdParty: true },
        ],
        apply,
      },
    })

    await controller.submit('/tools')
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'tools',
      title: 'Tools',
      rows: [
        { label: 'shell', control: { kind: 'toggle', checked: true } },
        { label: 'web_search', tone: 'warning', control: { kind: 'toggle', checked: false } },
      ],
    })
    const panelId = controller.getSnapshot().panel?.id

    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[1]!)
    expect(controller.getSnapshot().panel?.id).toBe(panelId)
    expect(controller.getSnapshot().panel?.rows[1]?.control).toEqual({ kind: 'toggle', checked: true })
    expect(apply).not.toHaveBeenCalled()

    expect(controller.dismissPanel()).toBe(true)
    expect(apply).toHaveBeenCalledWith(['shell', 'web_search'])
    expect(controller.getSnapshot().panel).toBeUndefined()
  })

  it('closes /tools without reloading when nothing changed', async () => {
    const apply = vi.fn()
    const controller = new ChatController(backend(), {
      builtinTools: { choices: () => [{ name: 'shell', description: 'Run shell commands', enabled: true }], apply },
    })

    await controller.submit('/tools')
    controller.dismissPanel()
    expect(apply).not.toHaveBeenCalled()
  })

  it('keeps apart the messages that wait since the last agent and the new ones', async () => {
    const { backend: target } = gatedBackend()
    const previous = new ChatController(target)
    const controller = new ChatController(gatedBackend().backend)
    for (const message of ['first', 'one', 'two']) void previous.submit(message)
    controller.queueMessages(previous.takeUnsent())
    for (const message of ['three', 'four']) void controller.submit(message)
    const last = controller.getSnapshot().queuedPrompts.at(-1)!
    controller.updateQueuedPrompt(last.id, 'four edited')
    expect(controller.getSnapshot().queuedPrompts.map(({ prompt }) => prompt)).toEqual(['two', 'three', 'four edited'])
    await Promise.all([previous.dispose(), controller.dispose()])
  })

  it('keeps messages from a stopped agent, says so once, and sends them after /clear', async () => {
    const { backend: target, stream } = gatedBackend()
    const stopped = Object.assign(target, { stopped: true })
    const clear = async (): Promise<void> => void (stopped.stopped = false)
    const controller = new ChatController(Object.assign(stopped, { clear }))
    for (const message of ['one', 'two']) void controller.submit(message)
    expect(controller.getSnapshot()).toMatchObject({
      queuedPrompts: [{ prompt: 'one' }, { prompt: 'two' }],
      notices: [{ text: expect.stringContaining('use /clear to start over') }],
    })
    expect(stream).not.toHaveBeenCalled()
    await controller.submit('/clear')
    await vi.waitFor(() => expect(stream).toHaveBeenCalledWith('one'))
    await controller.dispose()
  })

  it('keeps the panel of a waiting command, and what waits behind it, until the user closes it', async () => {
    const { backend: target, stream, release } = gatedBackend()
    const choices = [{ name: 'shell', description: 'Run shell commands', enabled: true }]
    const apply = vi.fn()
    const controller = new ChatController(target, { builtinTools: { choices: () => choices, apply } })
    const panel = (): string | undefined => controller.getSnapshot().panel?.kind
    void controller.submit('first')
    for (const waiting of ['second', '/tools', 'third']) void controller.submit(waiting)
    await controller.submit('/settings')
    release()
    await vi.waitFor(() => expect(stream).toHaveBeenLastCalledWith('second'))
    release()
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('idle'))
    expect(panel()).toBe('settings')

    controller.dismissPanel()
    await vi.waitFor(() => expect(panel()).toBe('tools'))
    await vi.waitFor(() => expect(controller.busy).toBe(false))
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[0]!)
    void controller.submit('fourth')
    expect(stream).toHaveBeenCalledTimes(2)
    controller.dismissPanel()
    expect(apply).toHaveBeenCalledWith([])
    await vi.waitFor(() => expect(stream).toHaveBeenLastCalledWith('third'))
    release()
    await vi.waitFor(() => expect(stream).toHaveBeenLastCalledWith('fourth'))
    release()
    await controller.dispose()
  })

  it.each([false, true])(
    'resumes queued input after an overlapping model change settles (failure=%s)',
    async (fail) => {
      let finishTurn!: () => void
      const turnPending = new Promise<void>((resolve) => {
        finishTurn = resolve
      })
      let finishChange!: () => void
      const changePending = new Promise<void>((resolve) => {
        finishChange = resolve
      })
      const prompts: string[] = []
      const target = backend(async function* (prompt) {
        prompts.push(prompt)
        if (prompt === 'first') await turnPending
        yield { type: 'textDelta', text: prompt }
        return { stopReason: 'endTurn' }
      })
      target.switchModel = async () => {
        await changePending
        if (fail) throw new Error('Unable to save selection')
        return 'next-model'
      }
      const controller = new ChatController(target)
      try {
        const first = controller.submit('first')
        const queued = controller.submit('queued')
        const changing = controller.submit('/model next-model')
        finishTurn()
        await first
        expect(prompts).toEqual(['first'])
        finishChange()
        await changing
        await vi.waitFor(() => expect(prompts).toEqual(['first', 'queued']))
        await queued
        expect(controller.busy).toBe(false)
      } finally {
        await controller.dispose()
      }
    }
  )

  it('waits for an overlapping settings save before applying a deferred model restart', async () => {
    let finishTurn!: () => void
    const turnPending = new Promise<void>((resolve) => {
      finishTurn = resolve
    })
    let finishSave!: () => void
    const savePending = new Promise<void>((resolve) => {
      finishSave = resolve
    })
    const operations: string[] = []
    const target = backend(async function* (prompt) {
      operations.push(prompt)
      if (prompt === 'first') await turnPending
      yield { type: 'textDelta', text: prompt }
      return { stopReason: 'endTurn' }
    })
    target.modelChangeMode = () => 'restart'
    target.restartModel = vi.fn(async () => {
      operations.push('restart')
      return 'next-model'
    })
    const controller = new ChatController(target, {
      setSettings: async () => {
        await savePending
        operations.push('saved')
      },
    })
    try {
      const first = controller.submit('first')
      const queued = controller.submit('queued')
      await controller.submit('/model next-model')
      const saving = controller.setSettings({ animations: false })
      finishTurn()
      await first
      expect(target.restartModel).not.toHaveBeenCalled()
      expect(operations).toEqual(['first'])

      finishSave()
      await saving
      await queued
      expect(operations).toEqual(['first', 'saved', 'restart', 'queued'])
      expect(controller.busy).toBe(false)
    } finally {
      finishTurn()
      finishSave()
      await controller.dispose()
    }
  })

  it('shows /model as loading until models are discovered', async () => {
    let resolveModels: (models: Awaited<ReturnType<NonNullable<ChatBackend['listModels']>>>) => void = () => {}
    const target = backend()
    target.listModels = () => new Promise((resolve) => (resolveModels = resolve))
    const controller = new ChatController(target)

    const opening = controller.submit('/model')
    await vi.waitFor(() =>
      expect(controller.getSnapshot().panel).toMatchObject({ kind: 'models', loading: true, rows: [] })
    )

    resolveModels([{ id: 'bedrock/test', name: 'Test', description: '', active: true }])
    await opening
    expect(controller.getSnapshot().panel).not.toHaveProperty('loading')
    expect(controller.getSnapshot().panel?.rows).toHaveLength(1)
  })

  it('toggles reasoning visibility through terminal settings', async () => {
    const controller = new ChatController(backend())

    await controller.submit('/settings')
    const reasoningIndex = controller.getSnapshot().panel?.rows.findIndex((row) => row.value === 'showReasoning')
    expect(reasoningIndex).toBeGreaterThanOrEqual(0)
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[reasoningIndex!]!)

    expect(controller.getSnapshot()).toMatchObject({
      settings: { showReasoning: false },
      panel: {
        kind: 'settings',
        rows: expect.arrayContaining([
          expect.objectContaining({
            value: 'showReasoning',
            control: { kind: 'toggle', checked: false },
          }),
        ]),
      },
    })
  })

  it('keeps /setup available after appearance updates', async () => {
    const requestSetup = vi.fn()
    const controller = new ChatController(backend(), { requestSetup })

    await controller.submit('/setup')

    expect(requestSetup).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().completedTurns).toEqual([])
    requestSetup.mockClear()
    await controller.submit('/settings')
    await controller.activatePanelRow({ label: '', description: '', value: 'frogTheme=minimal' })
    await controller.activatePanelRow({ label: '', description: '', value: 'settings:Agent' })
    const rows = controller.getSnapshot().panel?.rows ?? []
    expect(rows.map(({ value }) => value)).toEqual(['contextOffloadThreshold', 'settings-action:setup'])
    expect(await controller.activatePanelRow(rows[1]!)).toBe(true)
    expect(requestSetup).toHaveBeenCalledOnce()
  })

  it('compacts context, keeps the visible transcript, and shows the measured context', async () => {
    const target = backend(async function* (prompt) {
      yield { type: 'textDelta', text: `reply to ${prompt}` }
      return { stopReason: 'endTurn', context: { currentTokens: 120 } }
    })
    let compacted: ChatContextUsage | undefined
    target.compact = vi.fn(async () => compacted)
    target.clear = vi.fn(async () => {})
    const controller = new ChatController(target, { runtime: { session: 'saved: active' } })

    await controller.submit('Remember this')
    await controller.submit('/compact')

    expect(target.compact).toHaveBeenCalledOnce()
    expect(controller.getSnapshot()).toMatchObject({
      completedTurns: [{ prompt: 'Remember this' }],
      context: { currentTokens: 120 },
      notices: [{ status: 'delivered', text: 'Nothing to compact yet' }],
    })

    compacted = { currentTokens: 40, contextWindow: 1_000 }
    await controller.submit('/compact')

    expect(target.compact).toHaveBeenCalledTimes(2)
    expect(controller.getSnapshot().completedTurns).toMatchObject([{ prompt: 'Remember this' }])
    expect(controller.getSnapshot().context).toEqual({ currentTokens: 40, contextWindow: 1_000 })
    expect(controller.getSnapshot().notices.at(-1)).toMatchObject({
      status: 'success',
      text: 'Compacted older conversation context into a summary',
    })
    expect(controller.getSnapshot().composerStatus).toBeUndefined()
    expect(controller.getSnapshot().panel).toBeUndefined()
    await controller.submit('/clear')

    expect(target.clear).toHaveBeenCalledOnce()
    expect(controller.getSnapshot()).toMatchObject({
      completedTurns: [],
      notices: [],
      tasks: [],
      context: {},
      runtime: { session: 'in-memory' },
    })
    expect(controller.getSnapshot().panel).toBeUndefined()
  })

  it('shows compaction without a panel and sends what was typed meanwhile when it is over', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const target = backend()
    target.compact = vi.fn(async () => {
      await gate
      return {}
    })
    const controller = new ChatController(target)

    const compacting = controller.submit('/compact')
    await vi.waitFor(() => expect(controller.getSnapshot().composerStatus).toBe('Compacting context...'))

    expect(controller.getSnapshot().panel).toBeUndefined()
    void controller.submit('typed meanwhile')
    expect(controller.getSnapshot()).toMatchObject({
      completedTurns: [],
      queuedPrompts: [{ prompt: 'typed meanwhile' }],
    })
    release()
    await compacting

    expect(controller.getSnapshot().composerStatus).toBeUndefined()
    await vi.waitFor(() =>
      expect(controller.getSnapshot().completedTurns).toMatchObject([{ prompt: 'typed meanwhile', status: 'complete' }])
    )
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  describe('/qq', () => {
    function asking(extra: Partial<ChatBackend> = {}) {
      const target = backend(async function* () {
        yield { type: 'toolStart', toolUseId: '1', name: 'shell', input: { command: 'npm test' } }
        await finished
        return { stopReason: 'endTurn' }
      })
      let finish = (): void => {}
      const finished = new Promise<void>((resolve) => (finish = resolve))
      const calls: { prompt: string; signal: AbortSignal; say(text: string): void; end(text: string): void }[] = []
      target.answerQuickQuestion = (prompt, signal, say) =>
        new Promise((resolve, reject) => {
          calls.push({ prompt, signal, say, end: resolve })
          signal.addEventListener('abort', () => reject(new Error('stopped')))
        })
      const controller = new ChatController(Object.assign(target, extra))
      return { controller, calls, finish: () => finish() }
    }

    it('answers in a panel while the turn goes on, and stays out of the conversation', async () => {
      const { controller, calls, finish } = asking()
      const turn = controller.submit('Fix the tests')
      await vi.waitFor(() => expect(controller.getSnapshot().activeTurn?.entries).toHaveLength(1))

      await controller.submit('/qq which  command runs?')

      expect(controller.getSnapshot()).toMatchObject({
        status: 'running',
        queuedPrompts: [],
        panel: { kind: 'question', title: 'which command runs?', answer: 'pending' },
      })
      expect(calls[0]!.prompt).toContain('npm test')
      calls[0]!.say('It is')
      expect(controller.getSnapshot().panel).toMatchObject({ answer: 'pending', body: 'It is' })
      calls[0]!.end('It is npm test.')
      await vi.waitFor(() =>
        expect(controller.getSnapshot().panel).toMatchObject({ answer: 'complete', body: 'It is npm test.' })
      )
      controller.dismissPanel()
      finish()
      await turn
      expect(JSON.stringify(controller.getSnapshot().completedTurns)).not.toContain('It is')
    })

    it('stops the question when its panel closes or another one takes its place', async () => {
      const { controller, calls } = asking()
      await controller.submit('/qq first?')
      await controller.submit('/qq second?')
      expect(calls.map(({ signal }) => signal.aborted)).toEqual([true, false])
      expect(controller.getSnapshot().panel).toMatchObject({ title: 'second?', answer: 'pending' })

      controller.dismissPanel()
      expect(calls[1]!.signal.aborted).toBe(true)
      expect(controller.getSnapshot().panel).toBeUndefined()
    })

    it.each(['dispose', 'close'] as const)('stops the question on %s and ignores a late answer', async (end) => {
      const { controller, calls } = asking()
      await controller.submit('/qq first?')

      await controller[end]()

      expect(calls[0]!.signal.aborted).toBe(true)
      const last = controller.getSnapshot()
      calls[0]!.say('Too late')
      await new Promise(setImmediate)
      expect(controller.getSnapshot()).toBe(last)
    })

    it('goes on behind a permission request', async () => {
      let askPermission: ((request: ChatPermissionRequest | undefined) => void) | undefined
      const { controller, calls } = asking({
        watchPermissions(listener) {
          askPermission = listener
          return () => {}
        },
      })
      await controller.submit('/qq first?')
      askPermission!({ id: '1', toolName: 'shell', input: {}, options: [], action: 'ls' })
      expect(controller.getSnapshot().panel?.kind).toBe('permission')

      calls[0]!.end('All of it.')
      await new Promise(setImmediate)
      expect(controller.getSnapshot().panel?.kind).toBe('permission')
      askPermission!(undefined)

      expect(controller.getSnapshot().panel).toMatchObject({
        kind: 'question',
        answer: 'complete',
        body: 'All of it.',
      })
      expect(calls[0]!.signal.aborted).toBe(false)
    })

    it('says what is wrong with a question that it cannot ask', async () => {
      const { controller } = asking()
      await controller.submit('/qq')
      expect(controller.getSnapshot().panel).toMatchObject({ kind: 'error', title: 'question required' })
      const other = new ChatController(backend())
      await other.submit('/qq what is left?')
      expect(other.getSnapshot().panel).toMatchObject({ kind: 'error', title: 'quick question unavailable' })
    })
  })

  it('shows clearing without a panel and sends what was typed meanwhile when it is over', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const target = backend()
    target.clear = vi.fn(async () => {
      await gate
    })
    const controller = new ChatController(target)

    const clearing = controller.submit('/clear')
    await vi.waitFor(() => expect(controller.getSnapshot().composerStatus).toBe('Starting fresh conversation...'))

    expect(controller.getSnapshot().panel).toBeUndefined()
    void controller.submit('typed meanwhile')
    expect(controller.getSnapshot()).toMatchObject({
      completedTurns: [],
      queuedPrompts: [{ prompt: 'typed meanwhile' }],
    })
    release()
    await clearing

    expect(controller.getSnapshot().composerStatus).toBeUndefined()
    await vi.waitFor(() =>
      expect(controller.getSnapshot().completedTurns).toMatchObject([{ prompt: 'typed meanwhile', status: 'complete' }])
    )
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('activates slash and dollar skills once while preserving their visible commands', async () => {
    const prompts: string[] = []
    const activate = vi.fn(async (name: string) =>
      name.toLowerCase() === 'review'
        ? {
            skill: {
              name: 'review',
              description: 'Review code',
              instructions: 'Inspect carefully.',
              active: true,
            },
            content: 'Inspect carefully.\nAvailable resources:\n  references/checklist.md',
          }
        : undefined
    )
    const controller = new ChatController(
      backend(async function* (prompt) {
        prompts.push(prompt)
        yield { type: 'textDelta', text: 'done' }
        return { stopReason: 'endTurn' }
      }),
      {
        skills: { list: async () => [], activate },
        skillNames: ['review'],
      }
    )

    expect(controller.commandTokens('/review this change')[0]?.token).toBe('/review')
    expect(controller.commandTokens('$review that change')[0]?.token).toBe('$review')
    expect(controller.commandTokens('/not-a-command')[0]?.token).toBeUndefined()

    await controller.submit('/review this change')
    await controller.submit('$review that change')

    expect(activate).toHaveBeenNthCalledWith(1, 'review')
    expect(activate).toHaveBeenNthCalledWith(2, 'review')
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toContain('It is already activated; do not call the skills tool again.')
    expect(prompts[0]).toContain('Inspect carefully.\nAvailable resources:\n  references/checklist.md')
    expect(prompts[0]).toContain('</strands_skill_activation>\n\n/review this change')
    expect(prompts[1]).toContain('</strands_skill_activation>\n\n$review that change')
    expect(prompts.join('\n')).not.toContain('Use the review skill.')
    expect(controller.getSnapshot().completedTurns.map((turn) => turn.prompt)).toEqual([
      '/review this change',
      '$review that change',
    ])
  })

  it.each(['/', '$'])('sends a file with the skill that %s runs', async (prefix) => {
    const prompts: unknown[] = []
    const skill = { name: 'review', description: '', instructions: 'Inspect.', active: true }
    const controller = new ChatController(
      idleBackend({
        async *stream(prompt) {
          prompts.push(prompt)
          yield { type: 'textDelta', text: 'done' }
          return { stopReason: 'endTurn' }
        },
      }),
      {
        skills: { list: async () => [], activate: async () => ({ skill, content: 'Inspect.' }) },
        skillNames: ['review'],
      }
    )
    const marker = fileMarker(0, 'Image #1')
    const content = { image: { format: 'png', source: { bytes: new Uint8Array([1]) } } } as const
    const file: ChatAttachment = { marker, path: '/tmp/a.png', name: 'a.png', size: 1, kind: 'image', content }

    await controller.submit({ text: `${prefix}review ${marker}`, attachments: [file] })

    expect(prompts).toEqual([
      [{ text: expect.stringMatching(/Inspect\.[^]*review \[Image #1\]$/u) as unknown }, content],
    ])
    expect(controller.getSnapshot().completedTurns[0]?.prompt).toBe(`${prefix}review [Image #1]`)
  })

  it('runs a skill command and keeps its panel details reachable', async () => {
    const prompts: string[] = []
    const review = { name: 'review', description: 'Review code', instructions: 'Inspect carefully.', active: false }
    const activate = vi.fn(async () => ({
      skill: { ...review, active: true },
      content: review.instructions,
    }))
    const controller = new ChatController(
      backend(async function* (prompt) {
        prompts.push(prompt)
        yield { type: 'textDelta', text: 'done' }
        return { stopReason: 'endTurn' }
      }),
      { skills: { list: async () => [review], activate } }
    )

    await controller.submit('/skills')
    expect(controller.openSkillDetail('review')).toBe(true)
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'detail', body: 'Inspect carefully.' })
    controller.dismissPanel()

    controller.dismissPanel()
    await controller.submit('/review')

    expect(activate).toHaveBeenCalledWith('review')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('<skill_instructions>\nInspect carefully.\n</skill_instructions>')
    expect(prompts[0]).toContain('</strands_skill_activation>\n\n/review')
    expect(controller.getSnapshot().completedTurns.at(-1)?.prompt).toBe('/review')
    expect(controller.getSnapshot().panel).toBeUndefined()
  })

  it('discovers skill command names after startup returns', async () => {
    const review = { name: 'review', description: 'Review code', instructions: 'Inspect carefully.', active: false }
    const list = vi.fn(async () => [review])
    const controller = new ChatController(backend(), { skills: { list, activate: async () => undefined } })

    await controller.start()

    expect(list).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(controller.commandTokens('$review')[0]?.token).toBe('$review'))
    expect(controller.commandAssistance('/rev')?.completions).toEqual([
      {
        name: 'review',
        usage: '/review [request]',
        description: 'Review code',
      },
    ])
    expect(controller.commandAssistance('/review ')?.signature).toBe('/review [request]')
    expect(list).toHaveBeenCalledOnce()
  })

  describe('skills without commands', () => {
    const tune = { name: 'optimize-harness', description: 'Tune this agent', instructions: 'Tune.', active: false }
    const review = { name: 'review', description: 'Review code', instructions: 'Inspect carefully.', active: false }
    const setup = () => {
      const prompts: string[] = []
      const activate = vi.fn(async (name: string) => {
        const skill = [tune, review].find((candidate) => candidate.name === name)
        return skill ? { skill: { ...skill, active: true }, content: skill.instructions } : undefined
      })
      const controller = new ChatController(
        backend(async function* (prompt) {
          prompts.push(prompt)
          yield { type: 'textDelta', text: 'done' }
          return { stopReason: 'endTurn' }
        }),
        {
          skills: { list: async () => [tune, review], activate },
          skillNames: [tune.name, review.name],
          skillsWithoutCommands: ['Optimize-Harness'],
        }
      )
      return { controller, activate, prompts }
    }
    const listedCommands = (controller: ChatController, input: string): string[] =>
      controller.commandAssistance(input)?.completions.map(({ name }) => name) ?? []

    it('shouldLeaveTheSkillOutOfTheSlashCommandsWhenTheHostGivesItNoCommand', async () => {
      const { controller } = setup()

      await controller.start()

      await vi.waitFor(() => expect(listedCommands(controller, '/')).toContain('review'))
      expect(listedCommands(controller, '/')).not.toContain('optimize-harness')
      expect(controller.commandAssistance('/optimize-harness')).toEqual({ message: 'not found', completions: [] })
      expect(controller.commandTokens('/optimize-harness')[0]?.token).toBeUndefined()
      expect(controller.commandTokens('/review')[0]?.token).toBe('/review')
    })

    it('shouldReportAnUnknownCommandWithoutActivatingTheSkillWhenTheDeveloperTypesItsSlashName', async () => {
      const { controller, activate, prompts } = setup()

      await controller.submit('/optimize-harness improve refunds')

      expect(activate).not.toHaveBeenCalled()
      expect(prompts).toEqual([])
      expect(controller.getSnapshot().panel).toMatchObject({
        kind: 'error',
        title: 'unknown command',
        rows: [{ label: '/optimize-harness' }],
      })
    })

    it('shouldActivateTheSkillAndKeepItOutOfTheSlashCommandsWhenTheDeveloperUsesTheDollarPrefix', async () => {
      const { controller, activate, prompts } = setup()

      expect(controller.commandTokens('$optimize-harness')[0]?.token).toBe('$optimize-harness')
      await controller.submit('$optimize-harness improve refunds')

      expect(activate).toHaveBeenCalledWith('optimize-harness')
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('</strands_skill_activation>\n\n$optimize-harness improve refunds')
      expect(listedCommands(controller, '/opt')).toEqual([])
    })
  })

  it('represents an empty MCP configuration as zero servers with its checked path', async () => {
    const list = vi.fn(async () => [])
    const controller = new ChatController(backend(), {
      mcp: {
        paths: ['/Users/test/.strands/mcp.json'],
        list,
        dispose: async () => undefined,
        warnings: [],
      },
    })

    await controller.submit('/mcp')

    expect(list).toHaveBeenCalledWith(true)
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'mcp',
      title: 'MCP servers (0)',
      rows: [],
      body: expect.stringContaining('Checked: /Users/test/.strands/mcp.json'),
    })
    expect(controller.getSnapshot().panel?.searchable).toBeUndefined()
  })

  it.each([
    ['Environment variable "AIM_CREDS_AGENT_URL" is not set.', 'Missing environment variable: AIM_CREDS_AGENT_URL'],
    ['Version negotiation failed: the server requires authorization (HTTP HTTP 401)', 'Authentication required'],
    ['connect ECONNREFUSED 127.0.0.1:401', 'Server is not accepting connections'],
    ['spawn /tools/403 ENOENT', 'Server command or working directory not found'],
    [
      'Version negotiation failed: the connection closed during the server/discover probe. ' + 'diagnostic '.repeat(30),
      'Server closed the connection',
    ],
  ])('keeps an actionable MCP summary and the complete failure in details: %s', async (error, summary) => {
    const controller = new ChatController(backend(), {
      mcp: {
        paths: ['/Users/test/.strands/mcp.json'],
        warnings: ['Skipped invalid server in /Users/test/.codex/config.toml'],
        list: async () => [
          {
            name: 'failing/server',
            transport: 'stdio',
            target: 'node',
            state: 'failed',
            source: '/Users/test/.strands/mcp.json',
            error,
            canRetry: false,
          },
        ],
        dispose: async () => undefined,
      },
    })
    await controller.submit('/mcp')
    const panel = controller.getSnapshot().panel!
    expect(panel.rows[0]).toMatchObject({
      value: 'mcp:toggle:failing%2Fserver',
      description: `stdio | ${summary}`,
    })
    expect(panel.rows[0]?.control).toBeUndefined()
    expect(panel).toHaveProperty('retryable', [])
    expect(controller.openMcpDetail('failing/server')).toBe(true)
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'detail',
      title: 'MCP: failing/server',
      rows: [
        { label: 'Problem', description: summary },
        { label: 'Next step', description: expect.any(String) },
        { label: 'Source', description: '/Users/test/.strands/mcp.json' },
        { label: 'Transport', description: 'stdio' },
        { label: 'Target', description: 'node' },
      ],
      body: `Full error\n${error}\n\nConfiguration warnings\nSkipped invalid server in /Users/test/.codex/config.toml`,
    })
    controller.dismissPanel()
    expect(controller.getSnapshot().panel?.id).toBe(panel.id)
  })

  it('retries a failed MCP server without changing saved settings or losing the panel', async () => {
    let server: McpServerInfo = {
      name: 'docs/server',
      transport: 'streamable-http',
      target: 'https://example.test/mcp',
      state: 'failed',
      error: 'ECONNREFUSED',
    }
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const setEnabled = vi.fn(async () => {
      await pending
      server = { ...server, state: 'connected', toolCount: 2 }
      return undefined
    })
    const setSettings = vi.fn(async () => {})
    const controller = new ChatController(backend(), {
      setSettings,
      mcp: {
        paths: [],
        warnings: [],
        list: async () => [server],
        setEnabled,
        dispose: async () => undefined,
      },
    })
    await controller.submit('/mcp')
    const panelId = controller.getSnapshot().panel?.id
    const retry = controller.retryMcpServer('docs/server')
    expect(controller.busy).toBe(true)
    expect(await controller.retryMcpServer('docs/server')).toBe(false)
    expect(controller.dismissPanel()).toBe(false)
    finish()
    expect(await retry).toBe(true)
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith('docs/server', true)
    expect(setSettings).not.toHaveBeenCalled()
    expect(controller.getSnapshot().panel).toMatchObject({
      id: panelId,
      kind: 'mcp',
      retryable: [],
      rows: [{ badge: { text: 'connected' }, control: { checked: true } }],
    })
    expect(controller.getSnapshot().composerStatus).toBeUndefined()
  })

  it('keeps failed MCP servers toggleable without offering unsupported retry', async () => {
    let state: McpServerInfo['state'] = 'failed'
    const setEnabled = vi.fn(async (_name: string, enabled: boolean) => {
      state = enabled ? 'failed' : 'disabled'
      return enabled ? 'Environment variable "MCP_URL" is not set.' : undefined
    })
    const setSettings = vi.fn(async () => {})
    const controller = new ChatController(backend(), {
      setSettings,
      mcp: {
        paths: [],
        warnings: [],
        list: async () => [
          { name: 'creds', transport: 'stdio', target: 'creds', state, canRetry: false, error: 'Missing environment' },
        ],
        setEnabled,
        dispose: async () => undefined,
      },
    })
    await controller.submit('/mcp')
    expect(await controller.retryMcpServer('creds')).toBe(false)
    expect(setEnabled).not.toHaveBeenCalled()
    expect(await controller.activatePanelRow(controller.getSnapshot().panel!.rows[0]!)).toBe(true)
    expect(setEnabled).toHaveBeenLastCalledWith('creds', false)
    expect(setSettings).toHaveBeenLastCalledWith({ disabledMcpServers: ['creds'] })
    expect(controller.getSnapshot().panel?.rows[0]?.control).toEqual({ kind: 'toggle', checked: false })
    expect(await controller.retryMcpServer('creds')).toBe(false)
    expect(await controller.activatePanelRow(controller.getSnapshot().panel!.rows[0]!)).toBe(true)
    expect(setSettings).toHaveBeenLastCalledWith({ disabledMcpServers: [] })
    expect(controller.getSnapshot().panel?.rows[0]?.badge?.text).toBe('failed')
  })
})

describe('saving model choices into the dev agent', () => {
  const modelBackend = (mode: 'live' | 'restart') => {
    const target = backend()
    target.info = () => ({ model: 'bedrock/current-model' })
    target.modelChangeMode = () => mode
    target.switchModel = vi.fn(async (model: string) => model)
    target.restartModel = vi.fn(async (model: string) => model)
    target.listEfforts = () => [
      { id: 'low', label: 'Low' },
      { id: 'high', label: 'High', active: true },
    ]
    target.setEffort = vi.fn(async (effort: string) => effort)
    return target
  }

  it.each(['live', 'restart'] as const)('shouldSaveTheChosenModelIntoTheAgentWhenTheModelChangeIs%s', async (mode) => {
    const saveAgentOptions = vi.fn(async () => true)
    const controller = new ChatController(modelBackend(mode), { saveAgentOptions })

    await controller.submit('/model bedrock/next-model')

    expect(saveAgentOptions).toHaveBeenCalledExactlyOnceWith({ model: 'bedrock/next-model' })
    expect(controller.getSnapshot().panel?.kind).not.toBe('error')
  })

  it('shouldSaveTheChosenEffortIntoTheAgent', async () => {
    const saveAgentOptions = vi.fn(async () => true)
    const controller = new ChatController(modelBackend('live'), { saveAgentOptions })

    await controller.submit('/effort LOW')

    expect(saveAgentOptions).toHaveBeenCalledExactlyOnceWith({ effort: 'low' })
  })

  it('shouldKeepTheModelForThisSessionAndSayWhyWhenTheAgentCannotSaveIt', async () => {
    const target = modelBackend('live')
    const saveAgentOptions = vi.fn(async () => {
      throw new Error('agent.ts sets model in code. Set it to "bedrock/next-model" there yourself.')
    })
    const controller = new ChatController(target, { saveAgentOptions })

    await controller.submit('/model bedrock/next-model')

    expect(target.switchModel).toHaveBeenCalledWith('bedrock/next-model')
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'error',
      title: 'model kept for this session only',
      rows: [{ description: 'agent.ts sets model in code. Set it to "bedrock/next-model" there yourself.' }],
    })
  })

  it('shouldNotSaveTheModelWhenTheModelChangeFails', async () => {
    const target = modelBackend('live')
    target.switchModel = vi.fn(async () => {
      throw new ModelControlError('Model unavailable.')
    })
    const saveAgentOptions = vi.fn(async () => true)
    const controller = new ChatController(target, { saveAgentOptions })

    await controller.submit('/model bedrock/next-model')

    expect(saveAgentOptions).not.toHaveBeenCalled()
    expect(controller.getSnapshot().panel?.title).toBe('model switch failed')
  })
})

const EmptyPanel: DevChatPanelView = () => null

const devCommand = (open: DevChatCommand['open'] = vi.fn(() => EmptyPanel)): DevChatCommand => ({
  spec: { name: 'optimize', usage: '/optimize', description: 'Tune this agent' },
  open,
})

const skillCommand = (): DevChatCommand => ({
  spec: { name: 'evaluate', usage: '/evaluate [request]', description: 'Run the cases' },
  skill: {
    skill: 'strands-evals',
    workflow: 'Run the cases.',
    unavailable: 'The skill did not load.',
    job: (id) => `how is ${id} going?`,
  },
})

const evalsSkills = () => ({
  list: async () => [],
  activate: vi.fn(async (name: string) =>
    name === 'strands-evals'
      ? { skill: { name, description: 'Evals', instructions: 'Use evals.', active: true }, content: 'Use evals.' }
      : undefined
  ),
})

const capture = (): { command: DevChatCommand; context: () => DevChatCommandContext } => {
  let received: DevChatCommandContext | undefined
  const command = devCommand((context) => {
    received = context
    return EmptyPanel
  })
  return { command, context: () => received! }
}

// A chat that records what each turn sends to the agent.
const chat = (commands: readonly DevChatCommand[], options?: ConstructorParameters<typeof ChatController>[1]) => {
  const prompts: unknown[] = []
  const controller = new ChatController(
    idleBackend({
      async *stream(prompt) {
        prompts.push(prompt)
        yield* []
        return { stopReason: 'endTurn' }
      },
    }),
    { devCommands: [...commands], ...options }
  )
  return { controller, prompts, shown: () => controller.getSnapshot().completedTurns.map(({ prompt }) => prompt) }
}

describe('dev chat commands', () => {
  it('shouldOpenTheDevCommandPanelWhenTheUserTypesIt', async () => {
    const stream = vi.fn()
    const open = vi.fn(() => EmptyPanel)
    const controller = new ChatController(idleBackend({ stream }), { devCommands: [devCommand(open)] })

    await controller.submit('/optimize')

    expect(open).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', title: '/optimize', view: EmptyPanel })
    expect(stream).not.toHaveBeenCalled()
  })

  it('shouldCloseTheDevPanelWhenTheViewAsksToClose', async () => {
    const controller = new ChatController(idleBackend(), { devCommands: [devCommand()] })
    await controller.submit('/optimize')
    const panel = controller.getSnapshot().panel
    if (panel?.kind !== 'dev') throw new Error('The dev panel did not open.')

    panel.close()

    expect(controller.getSnapshot().panel).toBeUndefined()
  })

  it('shouldKeepAnotherPanelWhenAnOldDevPanelAsksToClose', async () => {
    const controller = new ChatController(idleBackend(), { devCommands: [devCommand()] })
    await controller.submit('/optimize')
    const panel = controller.getSnapshot().panel
    if (panel?.kind !== 'dev') throw new Error('The dev panel did not open.')
    await controller.submit('/help')

    panel.close()

    expect(controller.getSnapshot().panel?.kind).toBe('help')
  })

  it('shouldOfferTheDevCommandWhenTheUserTypesASlash', () => {
    const controller = new ChatController(idleBackend(), { devCommands: [devCommand()] })

    expect(controller.commandTokens('/optimize')[0]?.token).toBe('/optimize')
    expect(controller.commandAssistance('/opt')?.completions).toEqual([expect.objectContaining({ name: 'optimize' })])
  })

  it('shouldListTheDevCommandsBeforeTheBuiltInCommandsWhenTheUserTypesOnlyASlash', () => {
    const experiment = {
      ...devCommand(),
      spec: { name: 'experiment', usage: '/experiment', description: 'Make cases' },
    }
    const controller = new ChatController(idleBackend(), { devCommands: [experiment, devCommand()] })

    const names = controller.commandAssistance('/')?.completions.map((command) => command.name)

    expect(names?.slice(0, 3)).toEqual(['experiment', 'optimize', 'help'])
  })

  it('shouldListTheDevCommandsInHelpWhenTheUserOpensIt', async () => {
    const controller = new ChatController(idleBackend(), { devCommands: [devCommand()] })

    await controller.submit('/help')

    const rows = controller.getSnapshot().panel?.rows.filter((row) => row.section === 'Commands') ?? []
    expect(rows[0]).toMatchObject({ label: '/optimize', description: 'Tune this agent' })
  })

  it('shouldShowTheUsageInsteadOfOpeningWhenTheUserPicksADevCommandInHelp', async () => {
    const open = vi.fn(() => EmptyPanel)
    const controller = new ChatController(idleBackend(), { devCommands: [devCommand(open)] })
    await controller.submit('/help')
    const row = controller.getSnapshot().panel!.rows.find((candidate) => candidate.label === '/optimize')!

    await controller.activatePanelRow(row)

    expect(open).not.toHaveBeenCalled()
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'help-detail', body: 'Tune this agent' })
  })

  it('shouldExplainTheDevCommandBelowItsSummaryWhenTheUserPicksItInHelp', async () => {
    const explained: DevChatCommand = {
      ...devCommand(),
      spec: {
        name: 'optimize',
        usage: '/optimize',
        description: 'Tune this agent',
        details: 'Select an experiment.\n\nReview the edits.',
      },
    }
    const controller = new ChatController(idleBackend(), { devCommands: [explained] })
    await controller.submit('/help')
    const row = controller.getSnapshot().panel!.rows.find((candidate) => candidate.label === '/optimize')!

    await controller.activatePanelRow(row)

    expect(row.description.split('\n')[0]).toBe('Tune this agent')
    expect(controller.getSnapshot().panel).toMatchObject({
      kind: 'help-detail',
      title: '/optimize',
      body: 'Tune this agent\n\nSelect an experiment.\n\nReview the edits.',
    })
  })

  it('shouldTreatTheCommandAsUnknownWhenNoDevCommandsAreGiven', async () => {
    const controller = new ChatController(idleBackend())

    expect(controller.commandTokens('/optimize')[0]?.token).toBeUndefined()
  })

  it('shouldActivateTheSkillAndSendTheWorkflowWhenTheUserTypesASkillCommand', async () => {
    const skills = evalsSkills()
    const { controller, prompts } = chat([skillCommand()], { skills })

    await controller.submit('/evaluate refunds')
    controller.openDevCommand('evaluate', { job: 'refunds.json' })
    await vi.waitFor(() => expect(prompts).toHaveLength(2))

    expect(skills.activate).toHaveBeenCalledWith('strands-evals')
    expect(prompts[0]).toContain('<skill_instructions>\nUse evals.\n</skill_instructions>')
    expect(prompts[0]).toContain('<strands_dev_command name="evaluate">\nRun the cases.\n</strands_dev_command>')
    expect(String(prompts[0]).endsWith('\n\n/evaluate refunds')).toBe(true)
    expect(String(prompts[1]).endsWith('\n\n/evaluate how is refunds.json going?')).toBe(true)
    expect(controller.getSnapshot().completedTurns.map((turn) => turn.prompt)).toEqual([
      '/evaluate refunds',
      '/evaluate how is refunds.json going?',
    ])
    expect(controller.openDevCommand('evaluate', { restore: true })).toBe(false)
    expect(controller.getSnapshot().panel).toBeUndefined()
  })

  it('shouldOpenTheSkillCommandPanelOnlyWhenItsToolAsks', async () => {
    let context: DevChatCommandContext | undefined
    const command: DevChatCommand = {
      ...skillCommand(),
      open: vi.fn(() => EmptyPanel),
      attach: (received) => (context = received),
    }
    const controller = new ChatController(idleBackend(), { devCommands: [command] })
    await controller.start()

    expect(controller.openDevCommand('evaluate')).toBe(true)
    expect(controller.getSnapshot().panel).toBeUndefined()
    expect(context!.openPanel('evaluate')).toBe(true)
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', command: 'evaluate', view: EmptyPanel })
  })

  it('shouldOpenAFileThroughTheScreenOpenerUntilTheScreenRemovesIt', async () => {
    let context: DevChatCommandContext | undefined
    const controller = new ChatController(idleBackend(), {
      devCommands: [{ ...skillCommand(), attach: (received) => (context = received) }],
    })
    await controller.start()
    const opener = vi.fn(async (_path: string): Promise<void> => {})
    const detach = controller.attachFileOpener(opener)

    await context!.openFile!('/w/a.json')
    const newer = vi.fn(async (_path: string): Promise<void> => {})
    const removeNewer = controller.attachFileOpener(newer)
    // An older opener's removal leaves a newer one in place.
    detach()
    await context!.openFile!('/w/b.json')
    removeNewer()

    expect(opener.mock.calls).toEqual([['/w/a.json']])
    expect(newer.mock.calls).toEqual([['/w/b.json']])
    await expect(context!.openFile!('/w/c.json')).rejects.toThrow('This terminal cannot open an editor.')
  })

  it('shouldKeepOnePanelWaitingUnderAPermissionPromptWhenTheToolAsksTwice', async () => {
    let context: DevChatCommandContext | undefined
    const open = vi.fn(() => EmptyPanel)
    const command: DevChatCommand = { ...skillCommand(), open, attach: (received) => (context = received) }
    const controller = new ChatController(
      idleBackend({
        async *stream() {
          yield {
            type: 'permission',
            request: {
              id: 'permission-1',
              toolName: 'shell',
              input: {},
              options: [{ id: 'allow', label: 'Allow once', kind: 'allow_once' }],
            },
          }
          await new Promise(() => undefined)
          return { stopReason: 'endTurn' }
        },
        respondPermission: vi.fn(async () => true),
      }),
      { devCommands: [command] }
    )
    await controller.start()
    void controller.submit('hello')
    await vi.waitFor(() => expect(controller.getSnapshot().panel?.kind).toBe('permission'))

    expect([context!.openPanel('evaluate'), context!.openPanel('evaluate'), context!.openPanel('missing')]).toEqual([
      true,
      true,
      false,
    ])
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[0]!)
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', command: 'evaluate' })
    controller.dismissPanel()

    expect(open).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().panel).toBeUndefined()
    controller.close()
  })

  it('shouldNeitherListNorRunAHiddenCommandButStillOpenItsPanelForATool', async () => {
    let context: DevChatCommandContext | undefined
    const hidden: DevChatCommand = {
      ...devCommand(vi.fn(() => EmptyPanel)),
      spec: { name: 'ask', usage: '/ask', description: 'Answer the question' },
      hidden: true,
      attach: (received) => (context = received),
    }
    const controller = new ChatController(idleBackend(), { devCommands: [hidden] })
    await controller.start()

    expect(controller.commandTokens('/ask')[0]?.token).toBeUndefined()
    expect(controller.commandAssistance('/as')?.completions ?? []).not.toContainEqual(
      expect.objectContaining({ name: 'ask' })
    )
    expect(context!.openPanel('ask')).toBe(true)
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', command: 'ask' })
  })

  it('shouldExplainWhyWhenTheSkillOfASkillCommandIsMissing', async () => {
    const stream = vi.fn()
    const controller = new ChatController(idleBackend({ stream }), {
      devCommands: [skillCommand()],
      skills: { list: async () => [], activate: async () => undefined },
    })

    await controller.submit('/evaluate')

    expect(stream).not.toHaveBeenCalled()
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'error' })
    expect(JSON.stringify(controller.getSnapshot().panel)).toContain('The skill did not load.')
  })

  it('shouldUpdateTheSameNoticeWhenTheDevCommandReportsProgress', async () => {
    const { command, context } = capture()
    const controller = new ChatController(idleBackend(), { devCommands: [command] })
    await controller.submit('/optimize')

    const notice = context().report('running', 'Optimizing · candidate 0')
    notice.update('success', 'Optimization finished')

    const notices = controller.getSnapshot().notices.filter((candidate) => candidate.text.startsWith('Optimiz'))
    expect(notices).toEqual([expect.objectContaining({ status: 'success', text: 'Optimization finished' })])
  })

  it('shouldShowTheNoticeAgainWhenTheConversationWasClearedBeforeAnUpdate', async () => {
    const { command, context } = capture()
    const controller = new ChatController(idleBackend({ clear: vi.fn(async () => {}) }), { devCommands: [command] })
    await controller.submit('/optimize')
    const notice = context().report('running', 'Optimizing')

    await controller.submit('/clear')
    expect(controller.getSnapshot().notices).not.toContainEqual(expect.objectContaining({ text: 'Optimizing' }))
    notice.update('success', 'Optimization finished')

    expect(controller.getSnapshot().notices).toContainEqual(expect.objectContaining({ text: 'Optimization finished' }))
  })

  it('shouldMoveTheNoticeBelowTheNewestTurnWhenTheDevCommandUpdatesIt', async () => {
    const { command, context } = capture()
    const controller = new ChatController(idleBackend(), { devCommands: [command] })
    await controller.submit('/optimize')
    const notice = context().report('running', 'Optimizing')

    await controller.submit('first question')
    notice.update('running', 'Optimizing · candidate 1')

    const newest = controller.getSnapshot().completedTurns.at(-1)!.id
    expect(controller.getSnapshot().notices).toContainEqual(
      expect.objectContaining({ text: 'Optimizing · candidate 1', afterTurnId: newest })
    )
    expect(controller.getSnapshot().notices.filter((candidate) => candidate.text.startsWith('Optimiz'))).toHaveLength(1)
  })

  it('shouldLetTheDevCommandAttachWhenTheControllerStarts', () => {
    const attach = vi.fn<NonNullable<DevChatCommand['attach']>>(
      (context) => void context.report('running', 'Resumed view')
    )

    const controller = new ChatController(idleBackend(), { devCommands: [{ ...devCommand(), attach }] })

    expect(attach).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().notices).toContainEqual(expect.objectContaining({ text: 'Resumed view' }))
  })
})

describe('a message sent while a change is applied', () => {
  const model = 'bedrock/next-model'

  function changingModel() {
    let finish!: (error?: Error) => void
    const restarted = new Promise<string>((resolve, reject) => {
      finish = (error) => (error ? reject(error) : resolve(model))
    })
    const ran: unknown[] = []
    const target = idleBackend({
      restartModel: () => restarted,
      stream: async function* (prompt) {
        ran.push(prompt)
        yield* []
        return { stopReason: 'endTurn' }
      },
      streamShell: async function* (command) {
        ran.push(`!${command}`)
        yield* []
        return { stopReason: 'endTurn' }
      },
    })
    return { controller: new ChatController(target), ran, finish }
  }

  it('waits, and then goes to the agent with its file or runs as a shell command', async () => {
    const { controller, ran, finish } = changingModel()
    const content = { image: { format: 'png', source: { bytes: new Uint8Array([1]) } } } as const
    const marker = fileMarker(0, 'Image #1')
    const file: ChatAttachment = { marker, path: '/tmp/a.png', name: 'a.png', size: 1, kind: 'image', content }
    const changing = controller.submit(`/model ${model}`)
    const sent = [controller.submit({ text: `read ${marker}`, attachments: [file] }), controller.submit('!pwd')]
    expect(await controller.setSettings({ updatePrompts: false })).toBe(true)
    expect(controller.getSnapshot().queuedPrompts).toMatchObject([{ prompt: `read ${marker}` }, { prompt: '!pwd' }])
    expect(ran).toEqual([])

    finish()
    await Promise.all([changing, ...sent])
    expect(ran).toEqual([[{ text: 'read [Image #1]' }, content], '!pwd'])
  })

  it('runs the messages when the change fails', async () => {
    const { controller, ran, finish } = changingModel()
    const changing = controller.submit(`/model ${model}`)
    const sent = [controller.submit('hello'), controller.submit('again')]

    finish(new Error('no access'))
    await Promise.all([changing, ...sent])

    expect(ran).toEqual(['hello', 'again'])
  })

  it('keeps the result of an export and the question of a background tool open', async () => {
    let finishExport!: (path: string) => void
    let ask!: (request: ChatPermissionRequest) => void
    const target = idleBackend({
      watchPermissions: (listener) => {
        ask = listener
        return () => {}
      },
    })
    const controller = new ChatController(target, {
      exportAgentProject: () => new Promise((resolve) => (finishExport = resolve)),
    })
    const exporting = controller.submit('/export python /tmp/agent.zip')
    const sent = controller.submit('hello')
    finishExport('/tmp/agent.zip')
    ask({ id: 'request-1', toolName: 'shell', input: { command: 'ls' }, options: [] })
    await Promise.all([exporting, sent])

    expect(controller.getSnapshot()).toMatchObject({
      completedTurns: [{ prompt: 'hello' }],
      panel: { kind: 'export', title: 'Export complete' },
    })
    controller.dismissPanel()
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'permission', request: { id: 'request-1' } })
  })
})

// A backend whose turns each wait until the test releases them.
const gatedBackend = () => {
  const gates: (() => void)[] = []
  const stream = vi.fn(async function* () {
    await new Promise<void>((resolve) => gates.push(resolve))
    yield* []
    return { stopReason: 'endTurn' as const, context: {} }
  })
  return { backend: idleBackend({ stream }), stream, release: () => gates.shift()?.() }
}

const named = (name: string): DevChatCommand => ({
  ...devCommand(),
  spec: { name, usage: `/${name}`, description: name },
})

describe('dev command jobs and panels', () => {
  it.each([
    ['optimize', true, 'dev'],
    ['missing', false, undefined],
  ])('shouldOpenThePanelOf%sOnlyWhenTheCommandExists', (name, opened, kind) => {
    const controller = new ChatController(idleBackend(), { devCommands: [devCommand()] })

    const result = controller.openDevCommand(name)

    expect(result).toBe(opened)
    expect(controller.getSnapshot().panel?.kind).toBe(kind)
  })

  it('shouldListOnlyTheCommandsWithRunningJobsWhenJobsChange', () => {
    const experiment = jobStore()
    const commands = [
      { ...named('experiment'), jobs: experiment },
      { ...named('test'), jobs: jobStore() },
    ]
    const controller = new ChatController(idleBackend(), { devCommands: commands })

    experiment.set([{ id: 'g1', label: 'refunds', done: 3, total: 20 }])
    const running = controller.getSnapshot().devJobs
    experiment.set([])

    expect(running).toEqual([{ command: 'experiment', jobs: [{ id: 'g1', label: 'refunds', done: 3, total: 20 }] }])
    expect(controller.getSnapshot().devJobs).toBeUndefined()
  })

  it('shouldStopListeningForJobsWhenTheControllerIsDisposed', async () => {
    const jobs = jobStore()
    const controller = new ChatController(idleBackend(), { devCommands: [{ ...devCommand(), jobs }] })

    await controller.dispose()

    expect(jobs.listeners()).toBe(0)
  })

  it('shouldOpenTheDevPanelAtOnceWhenTheUserTypesItDuringATurn', async () => {
    const { backend, release } = gatedBackend()
    const controller = new ChatController(backend, { devCommands: [devCommand()] })
    const turn = controller.submit('a long question')
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))

    await controller.submit('/optimize')

    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', title: '/optimize' })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    release()
    await turn
  })

  it('shouldOpenTheDevPanelOfTheActiveConversationWhenTheManagerIsAsked', () => {
    const manager = new ConversationManager(new ChatController(idleBackend(), { devCommands: [devCommand()] }), {
      fork: async () => new ChatController(idleBackend()),
    })

    const opened = manager.openDevCommand('optimize')

    expect(opened).toBe(true)
    expect(manager.getSnapshot().panel).toMatchObject({ kind: 'dev', title: '/optimize' })
  })
})

describe('dev panels across turns and repeats', () => {
  it('shouldKeepTheDevPanelOpenWhenAQueuedPromptStartsItsTurn', async () => {
    const { backend, stream, release } = gatedBackend()
    const controller = new ChatController(backend, { devCommands: [devCommand()] })
    const first = controller.submit('first question')
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1))
    const second = controller.submit('second question')
    await controller.submit('/optimize')

    release()
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2))

    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', title: '/optimize' })
    release()
    await Promise.all([first, second])
  })

  it('shouldKeepTheOpenPanelWhenItsOwnCommandOpensAgain', async () => {
    const open = vi.fn(() => EmptyPanel)
    const controller = new ChatController(idleBackend(), { devCommands: [devCommand(open)] })
    await controller.submit('/optimize')
    const before = controller.getSnapshot().panel?.id

    const opened = controller.openDevCommand('optimize')

    expect(opened).toBe(true)
    expect(open).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().panel?.id).toBe(before)
  })

  it('shouldKeepTheManagerPanelWhenTheDevCommandCannotOpen', async () => {
    const jobs = jobStore()
    const manager = new ConversationManager(
      new ChatController(idleBackend(), { devCommands: [{ ...devCommand(), jobs }] }),
      { fork: async () => new ChatController(idleBackend()) }
    )
    await manager.submit('/agents')

    const opened = manager.openDevCommand('missing')
    jobs.set([{ id: 'a', label: 'refunds' }])

    expect(opened).toBe(false)
    expect(manager.getSnapshot().panel?.kind).toBe('agents')
  })

  it('shouldShowAJobLabelOnOneLineWhenItHasLineBreaksOrTabs', () => {
    const jobs = jobStore()
    const controller = new ChatController(idleBackend(), { devCommands: [{ ...devCommand(), jobs }] })

    jobs.set([{ id: 'a', label: ' refunds\n\tsecond ', done: 1, total: 2 }])

    expect(controller.getSnapshot().devJobs?.[0]?.jobs[0]?.label).toBe('refunds second')
  })
})

describe('a message typed beside an open dev panel', () => {
  const SHOWN = 'A diff of the run r1 is on screen: effort high → low.'

  /** A panel that stays open while the developer types, such as the diff of a finished run. */
  const standingPanel = (shown: () => string | undefined): DevChatCommand => ({
    spec: { name: 'ask', usage: '/ask', description: 'Answer what is on screen' },
    sticky: true,
    open: () => EmptyPanel,
    screenContext: shown,
  })

  it('shouldSendWhatThePanelShowsWithTheMessageAndShowOnlyTheMessageInTheChat', async () => {
    const { controller, prompts, shown } = chat([standingPanel(() => SHOWN)])
    await controller.submit('/ask')

    await controller.submit('approve this')

    expect(prompts).toEqual([`<strands_dev_screen>\n${SHOWN}\n</strands_dev_screen>\n\napprove this`])
    expect(shown()).toEqual(['approve this'])
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', command: 'ask' })
  })

  it('shouldReadWhatThePanelShowsWhenTheMessageIsSentAndNotBefore', async () => {
    let showing = 'edit 1 of 2'
    const { controller, prompts } = chat([standingPanel(() => showing)])
    await controller.submit('/ask')
    showing = 'edit 2 of 2'

    await controller.submit('apply it')

    expect(prompts).toEqual(['<strands_dev_screen>\nedit 2 of 2\n</strands_dev_screen>\n\napply it'])
  })

  it.each([
    ['the panel shows nothing a message could be about', [standingPanel(() => undefined)], '/ask'],
    ['the panel is closed', [standingPanel(() => SHOWN)], undefined],
    ['the open panel is another one', [standingPanel(() => SHOWN), devCommand()], '/optimize'],
  ] as const)('shouldSendTheMessageAloneWhen%s', async (_case, commands, open) => {
    const { controller, prompts } = chat(commands)
    if (open) await controller.submit(open)

    await controller.submit('approve this')

    expect(prompts).toEqual(['approve this'])
  })

  it('shouldNotAddItToACommandThatBringsItsOwnRequest', async () => {
    const { controller, prompts } = chat([standingPanel(() => SHOWN), skillCommand()], { skills: evalsSkills() })
    await controller.submit('/ask')

    await controller.submit('/evaluate refunds')

    expect(prompts).toHaveLength(1)
    expect(String(prompts[0])).not.toContain('<strands_dev_screen>')
    expect(String(prompts[0]).endsWith('\n\n/evaluate refunds')).toBe(true)
  })
})

describe('what a dev command hears and can change', () => {
  const replying = (fail = false) =>
    idleBackend({
      async *stream() {
        if (fail) throw new Error('The model did not answer.')
        yield { type: 'textDelta', text: 'done' } as const
        return { stopReason: 'endTurn' }
      },
    })

  const listening = (): { command: DevChatCommand; heard: string[]; contexts: DevChatCommandContext[] } => {
    const heard: string[] = []
    const contexts: DevChatCommandContext[] = []
    const command: DevChatCommand = {
      ...devCommand(),
      turnEnded: (context, { prompt }) => {
        contexts.push(context)
        heard.push(prompt)
      },
    }
    return { command, heard, contexts }
  }

  it('shouldTellACommandOfEachTurnOfTheDeveloperThatEndedWithAReply', async () => {
    const { command, heard } = listening()
    const controller = new ChatController(replying(), { devCommands: [command] })

    await controller.submit('first message')
    await controller.submit('second message')

    expect(heard).toEqual(['first message', 'second message'])
  })

  it('shouldNotTellACommandOfATurnThatFailed', async () => {
    const { command, heard } = listening()
    const controller = new ChatController(replying(true), { devCommands: [command] })

    await controller.submit('a message the model does not answer')

    expect(heard).toEqual([])
  })

  it('shouldKeepTheChatGoingWhenACommandFailsOnTheEndOfATurn', async () => {
    const failing: DevChatCommand = {
      ...devCommand(),
      turnEnded: () => {
        throw new Error('the command broke')
      },
    }
    const controller = new ChatController(replying(), { devCommands: [failing] })

    await controller.submit('first message')
    await controller.submit('second message')

    expect(controller.getSnapshot().completedTurns.map(({ prompt, status }) => [prompt, status])).toEqual([
      ['first message', 'complete'],
      ['second message', 'complete'],
    ])
  })

  it('shouldLetACommandChangeASettingAsTheSettingsPanelDoes', async () => {
    const { command, contexts } = listening()
    const setSettings = vi.fn(async () => undefined)
    const controller = new ChatController(replying(), { devCommands: [command], setSettings })
    await controller.submit('a message')

    const saved = await contexts[0]!.setSettings?.({ autoOptimize: 20 })

    expect(saved).toBe(true)
    expect(setSettings).toHaveBeenCalledExactlyOnceWith({ autoOptimize: 20 })
    expect(controller.getSnapshot().settings.autoOptimize).toBe(20)
  })
})
