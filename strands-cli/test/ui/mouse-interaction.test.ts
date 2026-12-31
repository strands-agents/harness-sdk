import { createElement } from 'react'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Text } from '#ink'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Agent } from '@strands-agents/sdk'
import { AgentSkills, Skill } from '@strands-agents/sdk/vended-plugins/skills'
import { render, captureFrame, mouseInputSequence, ttyInput, ttyOutput } from '../fixtures/terminal.js'

import { ComposerMemory } from '../../src/ui/chat/composer-memory.js'
import { startingSnapshot, WaitingChat } from '../../src/ui/chat/waiting-chat.js'
import { ChatRoot } from '../../src/ui/app.js'
import { ChatApp } from '../../src/ui/chat/screen.js'
import { ChatController, type DevChatCommandContext } from '../../src/ui/chat/controller.js'
import { type ChatPermissionRequest, type ChatTask } from '../../src/agent/types.js'
import { AgentMessaging } from '../../src/agent/messaging.js'
import { ConversationManager } from '../../src/ui/chat/conversations.js'
import { AgentSkillsRuntime } from '../../src/agent/skills.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { mountChat } from '../fixtures/chat-app.js'

// Mouse reporting is off in Apple's Terminal, so these tests pin a terminal that sends SGR reports.
beforeEach(() => vi.stubEnv('TERM_PROGRAM', 'ghostty'))
afterEach(() => vi.unstubAllEnvs())

describe('TUI mouse input', () => {
  it.each([
    ['Always allow', 'allow-always'],
    ['Always deny', 'deny-always'],
  ])('navigates and clicks the %s scope buttons in a short terminal', async (label, optionId) => {
    const input = ttyInput()
    const output = ttyOutput(100, 16)
    const frame = captureFrame(output)
    let permissionListener: ((request: ChatPermissionRequest | undefined) => void) | undefined
    const target = idleBackend()
    target.watchPermissions = (listener) => {
      permissionListener = listener
      return () => {}
    }
    target.respondPermission = vi.fn(() => true)
    const controller = new ChatController(target, { settings: { animations: false } })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(100, 16),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    permissionListener?.({
      id: 'permission-scopes',
      toolName: 'shell',
      input: { command: 'git status --short --branch' },
      action: 'git status --short --branch',
      options: [
        { id: 'allow-once', label: 'Allow once', kind: 'allow_once' },
        { id: 'allow-always', label: 'Always allow', kind: 'allow_always' },
        { id: 'deny', label: 'Deny once', kind: 'reject_once' },
        { id: 'deny-always', label: 'Always deny', kind: 'reject_always' },
      ],
      scopes: [
        { rule: 'shell(git status --short --branch)', label: 'git status --short --branch' },
        { rule: 'shell(git status --short *)', label: 'git status --short *' },
        { rule: 'shell(git status *)', label: 'git status *' },
        { rule: 'shell(git *)', label: 'git *' },
        { rule: 'shell', label: '* any command' },
      ],
    })
    await instance.waitUntilRenderFlush()

    const forever = findText(frame(), label)
    input.write(mouseInputSequence(0, forever.column, forever.row, 'M'))
    input.write(mouseInputSequence(3, forever.column, forever.row, 'm'))
    await vi.waitFor(() => expect(controller.getSnapshot().panel).toHaveProperty('stage', optionId))
    expect(target.respondPermission).not.toHaveBeenCalled()
    await instance.waitUntilRenderFlush()
    expect(frame().find((line) => line.includes('Rule'))).toContain('shell(git status --short --branch)')

    for (const key of ['\u001b[C', '\u001b[B', '\u001b[B']) {
      input.write(key)
      await instance.waitUntilRenderFlush()
    }
    expect(frame().find((line) => line.includes('← Back'))).toContain('▸')
    const wholeTool = findText(frame(), '* any command')
    input.write(mouseInputSequence(0, wholeTool.column, wholeTool.row, 'M'))
    input.write(mouseInputSequence(3, wholeTool.column, wholeTool.row, 'm'))
    await vi.waitFor(() =>
      expect(target.respondPermission).toHaveBeenCalledExactlyOnceWith('permission-scopes', optionId, 'shell')
    )
  })

  it('switches the live configuration language without closing the panel', async () => {
    const input = ttyInput()
    const output = ttyOutput(100, 24)
    const frame = captureFrame(output)
    const project = { root: '/work/agent', entrypoint: '/work/agent/agent.ts' }
    const openProject = vi.fn(async () => {})
    const controller = new ChatController(idleBackend(), {
      settings: { animations: false },
      configurationSource: () => ({
        preferredLanguage: 'typescript',
        documents: {
          typescript: { source: 'export const agent = await createHarness({})', generated: true },
          python: { source: 'agent = create_harness()', generated: true },
        },
        project,
      }),
    })
    const instance = render(createElement(ChatApp, { controller, openProject }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(100, 24),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })

    await controller.submit('/config')
    await instance.waitUntilRenderFlush()
    expect(frame().join('\n')).toContain('createHarness')

    input.write('e')
    await vi.waitFor(() => expect(openProject).toHaveBeenCalledWith(project))
    openProject.mockClear()

    const open = findText(frame(), 'Open')
    input.write(mouseInputSequence(0, open.column, open.row, 'M'))
    input.write(mouseInputSequence(3, open.column, open.row, 'm'))
    await vi.waitFor(() => expect(openProject).toHaveBeenCalledWith(project))

    input.write('\u001b[C')
    await instance.waitUntilRenderFlush()
    expect(frame().join('\n')).toContain('create_harness')
    expect(controller.getSnapshot().panel?.kind).toBe('config')
  })

  it('opens a file that a dev tool asks for with the same opener as the project', async () => {
    let context: DevChatCommandContext | undefined
    const openProject = vi.fn(async () => {})
    const controller = new ChatController(idleBackend(), {
      settings: { animations: false },
      devCommands: [
        {
          spec: { name: 'experiment', usage: '/experiment', description: 'Cases' },
          attach: (received) => (context = received),
        },
      ],
    })
    await controller.start()
    const instance = render(createElement(ChatApp, { controller, openProject }), {
      stdin: ttyInput(),
      stdout: ttyOutput(100, 24),
      stderr: ttyOutput(100, 24),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    await instance.waitUntilRenderFlush()

    await context!.openFile!('/w/cases.json')

    expect(openProject).toHaveBeenCalledWith({ root: '/w/cases.json', entrypoint: '/w/cases.json' })
    instance.unmount()
  })

  it('activates model and permission metadata and the Setup and Settings buttons from direct clicks', async () => {
    const input = ttyInput()
    const output = ttyOutput(80, 16)
    const frame = captureFrame(output)
    const target = idleBackend()
    target.info = () => ({ model: 'bedrock/test' })
    target.listModels = () => [{ id: 'bedrock/test', name: 'bedrock/test', description: '', active: true }]
    target.permissionStatus = () => ({
      mode: 'default',
      allowedTools: [],
      deniedTools: [],
      configPath: '/work/cli.toml',
    })
    target.setPermissionMode = vi.fn(async () => {})
    target.allowPermission = vi.fn(async () => {})
    target.removeAllowedPermission = vi.fn(async () => {})
    target.stream = async function* () {
      yield { type: 'textDelta', text: '' }
      return { stopReason: 'endTurn', context: { projectedTokens: 100, contextWindow: 1_000 } }
    }
    const requestSetup = vi.fn()
    const controller = new ChatController(target, {
      settings: { animations: false },
      runtime: { version: '1.2.3', model: 'bedrock/test', cwd: '/work' },
      requestSetup,
    })
    await controller.submit('measure context')
    const manager = new ConversationManager(controller, { fork: async () => controller })
    const instance = render(createElement(ChatApp, { controller: manager }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(80, 16),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    try {
      await instance.waitUntilRenderFlush()

      const settingsTarget = findText(frame(), '/settings')
      const setupTarget = findText(frame(), '/setup')
      const modelTarget = findText(frame(), 'bedrock/test')
      const permissionTarget = findText(frame(), 'Ask')
      expect(setupTarget.row).toBe(settingsTarget.row)
      expect(setupTarget.column).toBeLessThan(settingsTarget.column)

      input.write(mouseInputSequence(0, settingsTarget.column, settingsTarget.row, 'M'))
      input.write(mouseInputSequence(3, settingsTarget.column, settingsTarget.row, 'm'))

      await vi.waitFor(() => expect(manager.getSnapshot().panel?.kind).toBe('settings'))
      await instance.waitUntilRenderFlush()
      input.write(mouseInputSequence(0, setupTarget.column, setupTarget.row, 'M'))
      input.write(mouseInputSequence(3, setupTarget.column, setupTarget.row, 'm'))
      await vi.waitFor(() => expect(requestSetup).toHaveBeenCalledOnce())

      manager.dismissPanel()
      controller.dismissPanel()
      await instance.waitUntilRenderFlush()
      input.write(mouseInputSequence(0, modelTarget.column, modelTarget.row, 'M'))
      input.write(mouseInputSequence(3, modelTarget.column, modelTarget.row, 'm'))

      await vi.waitFor(() => expect(manager.getSnapshot().panel?.kind).toBe('models'))

      manager.dismissPanel()
      await instance.waitUntilRenderFlush()
      input.write(mouseInputSequence(0, permissionTarget.column, permissionTarget.row, 'M'))
      input.write(mouseInputSequence(3, permissionTarget.column, permissionTarget.row, 'm'))

      await vi.waitFor(() => expect(manager.getSnapshot().panel?.kind).toBe('permissions'))
    } finally {
      await manager.dispose()
    }
  })

  it('opens and edits settings while preserving a pending tool approval', async () => {
    const input = ttyInput()
    const output = ttyOutput(100, 30)
    const frame = captureFrame(output)
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const target = idleBackend({
      stream: async function* () {
        yield {
          type: 'permission',
          request: {
            id: 'permission-1',
            toolName: 'read',
            input: { path: 'README.md' },
            options: [
              { id: 'allow', label: 'Allow once', kind: 'allow_once' },
              { id: 'deny', label: 'Deny once', kind: 'reject_once' },
            ],
          },
        }
        await pending
        return { stopReason: 'endTurn' }
      },
      respondPermission: vi.fn(() => {
        finish()
        return true
      }),
    })
    const setSettings = vi.fn(async () => {})
    const controller = new ChatController(target, { settings: { animations: false }, setSettings })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(100, 30),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    const running = controller.submit('read the README')

    try {
      await vi.waitFor(() => expect(controller.getSnapshot().panel?.kind).toBe('permission'))
      await instance.waitUntilRenderFlush()
      const approval = controller.getSnapshot().panel
      const settings = findText(frame(), '/settings')
      input.write(mouseInputSequence(0, settings.column, settings.row, 'M'))
      input.write(mouseInputSequence(3, settings.column, settings.row, 'm'))

      await vi.waitFor(() => expect(controller.getSnapshot().panel?.kind).toBe('settings'))
      await instance.waitUntilRenderFlush()
      const telemetry = findText(frame(), 'Telemetry')
      input.write(mouseInputSequence(0, telemetry.column, telemetry.row, 'M'))
      input.write(mouseInputSequence(3, telemetry.column, telemetry.row, 'm'))
      await vi.waitFor(() => expect(controller.getSnapshot().panel).toMatchObject({ settingsCategory: 'Telemetry' }))
      await instance.waitUntilRenderFlush()

      const usageLines = frame()
      const usageRow = findText(usageLines, 'Send anonymous usage data').row
      const usageToggleColumn = usageLines[usageRow]!.indexOf('●')
      expect(usageToggleColumn).toBeGreaterThanOrEqual(0)
      input.write(mouseInputSequence(0, usageToggleColumn, usageRow, 'M'))
      input.write(mouseInputSequence(3, usageToggleColumn, usageRow, 'm'))
      await vi.waitFor(() => expect(setSettings).toHaveBeenCalledWith({ telemetry: false }))
      expect(controller.getSnapshot().settings.telemetry).toBe(false)
      expect(target.respondPermission).not.toHaveBeenCalled()
      expect(target.cancel).not.toHaveBeenCalled()

      input.write('\u001b')
      await vi.waitFor(() => expect(controller.getSnapshot().panel).toEqual(approval))
      await instance.waitUntilRenderFlush()
      const allow = findText(frame(), 'Allow once')
      input.write(mouseInputSequence(0, allow.column, allow.row, 'M'))
      input.write(mouseInputSequence(3, allow.column, allow.row, 'm'))
      await vi.waitFor(() =>
        expect(target.respondPermission).toHaveBeenCalledExactlyOnceWith('permission-1', 'allow', undefined)
      )
      await running
      expect(controller.getSnapshot().panel).toBeUndefined()
    } finally {
      finish()
      await running
      await controller.dispose()
    }
  })

  it('keeps keyboard selection on hover and activates rows on click', async () => {
    const input = ttyInput()
    const output = ttyOutput(80, 20)
    const frame = captureFrame(output)
    let rendered = ''
    output.on('data', (chunk) => {
      rendered += chunk.toString()
    })
    const target = idleBackend()
    target.info = () => ({ model: 'model-00' })
    target.listModels = () => [
      { id: 'model-00', name: 'Model 00', description: '', active: true },
      { id: 'model-01', name: 'Model 01', description: '', active: false },
    ]
    target.modelChangeMode = () => 'live'
    target.switchModel = vi.fn()
    const controller = new ChatController(target, {
      settings: { animations: false },
      runtime: { version: '1.2.3', model: 'model-00', cwd: '/work' },
    })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(80, 20),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    await instance.waitUntilRenderFlush()

    await controller.submit('/model')
    await instance.waitUntilRenderFlush()
    expect(rendered).toContain('\u001b[?1003h')
    input.write('\t')
    await instance.waitUntilRenderFlush()
    const row = findText(frame(), 'Model 01')

    input.write(mouseInputSequence(35, row.column, row.row, 'M'))
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await vi.waitFor(() => expect(target.switchModel).toHaveBeenCalledWith('model-00'))
    await vi.waitFor(() => expect(controller.getSnapshot().panel).toBeUndefined())
    vi.mocked(target.switchModel).mockClear()

    await controller.submit('/model')
    await instance.waitUntilRenderFlush()
    input.write(mouseInputSequence(0, row.column, row.row, 'M'))
    input.write(mouseInputSequence(3, row.column, row.row, 'm'))
    await vi.waitFor(() => expect(target.switchModel).toHaveBeenCalledWith('model-01'))
  })

  it('switches conversations by clicking agent cards while leaving live delegates read-only', async () => {
    const input = ttyInput()
    const output = ttyOutput(100, 24)
    const frame = captureFrame(output)
    const primary = new ChatController(idleBackend({ name: 'Primary' }), { settings: { animations: false } })
    const fork = new ChatController(idleBackend({ name: 'Reviewer' }), { settings: { animations: false } })
    const agentMessaging = new AgentMessaging()
    agentMessaging.register({
      id: 'task-1',
      name: 'Build worker',
      status: () => 'working',
      enqueue: () => true,
    })
    const manager = new ConversationManager(primary, { fork: async () => fork, agentMessaging })
    await manager.submit('/fork')
    await manager.submit('/agents')
    await manager.activatePanelRow(manager.getSnapshot().panel!.rows.find((row) => row.label === 'Primary')!)
    await manager.submit('/agents')
    const instance = render(createElement(ChatApp, { controller: manager }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(100, 24),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })

    try {
      await instance.waitUntilRenderFlush()
      const delegate = manager.getSnapshot().panel!.rows.find((row) => row.label === 'Build worker')!
      expect(delegate.value).toBeUndefined()
      expect(await manager.activatePanelRow(delegate)).toBe(false)
      const delegateTarget = findText(frame(), 'Build worker')
      input.write(mouseInputSequence(0, delegateTarget.column, delegateTarget.row, 'M'))
      input.write(mouseInputSequence(3, delegateTarget.column, delegateTarget.row, 'm'))
      await instance.waitUntilRenderFlush()
      expect(manager.backend).toBe(primary.backend)
      expect(manager.getSnapshot().panel?.kind).toBe('agents')
      input.write('\u001b[F')
      await instance.waitUntilRenderFlush()
      input.write('\r')
      await instance.waitUntilRenderFlush()
      expect(manager.getSnapshot().panel?.kind).toBe('agents')
      expect(manager.backend).toBe(primary.backend)

      const forkTarget = findText(frame(), 'Fork 2')
      input.write(mouseInputSequence(0, forkTarget.column, forkTarget.row, 'M'))
      input.write(mouseInputSequence(3, forkTarget.column, forkTarget.row, 'm'))
      await vi.waitFor(() => expect(manager.getSnapshot().panel).toBeUndefined())
      expect(manager.backend).toBe(fork.backend)
      await manager.submit('/agents')
      expect(manager.getSnapshot().panel!.rows.find((row) => row.current)?.label).toBe('Fork 2')
      await instance.waitUntilRenderFlush()
      const renameTarget = findText(frame(), 'Rename')
      input.write(mouseInputSequence(0, renameTarget.column, renameTarget.row, 'M'))
      input.write(mouseInputSequence(3, renameTarget.column, renameTarget.row, 'm'))
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Rename agent'))
      input.write('\u0015')
      await instance.waitUntilRenderFlush()
      input.write('Reviewer')
      await instance.waitUntilRenderFlush()
      const saveTarget = findText(frame(), 'Save')
      input.write(mouseInputSequence(0, saveTarget.column, saveTarget.row, 'M'))
      input.write(mouseInputSequence(3, saveTarget.column, saveTarget.row, 'm'))
      await vi.waitFor(() => expect(manager.getSnapshot().runtime.agent).toBe('Reviewer'))
      expect(manager.getSnapshot().panel!.rows.find((row) => row.current)?.label).toBe('Reviewer')
    } finally {
      instance.unmount()
      await instance.waitUntilExit()
      await manager.dispose()
    }
  })

  it('scrolls through a long model list without changing the selected model', async () => {
    const input = ttyInput()
    const output = ttyOutput(80, 20)
    const frame = captureFrame(output)
    const target = idleBackend()
    target.info = () => ({ model: 'model-00' })
    target.listModels = () =>
      Array.from({ length: 12 }, (_, index) => ({
        id: `model-${String(index).padStart(2, '0')}`,
        name: `Model ${String(index).padStart(2, '0')}`,
        description: '',
        active: index === 0,
      }))
    target.modelChangeMode = () => 'live'
    target.switchModel = vi.fn()
    const controller = new ChatController(target, {
      settings: { animations: false },
      runtime: { version: '1.2.3', model: 'model-00', cwd: '/work' },
    })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(80, 20),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    await controller.submit('/model')
    await instance.waitUntilRenderFlush()

    const initialLastModel = lastVisibleModel(frame())

    for (let index = 0; index < 8; index++) {
      input.write(mouseInputSequence(65, initialLastModel.column, initialLastModel.row, 'M'))
    }
    await instance.waitUntilRenderFlush()
    expect(target.switchModel).not.toHaveBeenCalled()
    const scrolledLastModel = lastVisibleModel(frame())
    expect(scrolledLastModel.id).not.toBe(initialLastModel.id)

    input.write(mouseInputSequence(0, scrolledLastModel.column, scrolledLastModel.row, 'M'))
    input.write(mouseInputSequence(3, scrolledLastModel.column, scrolledLastModel.row, 'm'))

    await vi.waitFor(() => expect(target.switchModel).toHaveBeenCalledWith(scrolledLastModel.id))
  })

  it('drags the effort slider without rebuilding the panel', async () => {
    const input = ttyInput()
    const output = ttyOutput(80, 20)
    const frame = captureFrame(output)
    const target = idleBackend()
    target.info = () => ({ model: 'model-00', effort: 'Medium' })
    target.listEfforts = () => [
      { id: 'off', label: 'Model default' },
      { id: 'low', label: 'Low' },
      { id: 'medium', label: 'Medium', active: true },
      { id: 'high', label: 'High' },
      { id: 'max', label: 'Max' },
    ]
    target.setEffort = vi.fn(async (effort) => effort)
    const controller = new ChatController(target, {
      settings: { animations: false },
      runtime: { version: '1.2.3', model: 'model-00', cwd: '/work' },
    })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(80, 20),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    await controller.submit('/effort')
    await instance.waitUntilRenderFlush()

    const panelId = controller.getSnapshot().panel?.id
    const trackRow = frame().findIndex((line) => /[─┬]+███[─┬]+/u.test(line))
    const track = /[─┬]+███[─┬]+/u.exec(frame()[trackRow]!)
    expect(trackRow).toBeGreaterThanOrEqual(0)
    expect(track).toBeDefined()
    const start = track!.index
    const end = start + track![0].length - 1

    input.write(mouseInputSequence(0, start, trackRow, 'M'))
    await instance.waitUntilRenderFlush()
    input.write(mouseInputSequence(32, end, trackRow, 'M'))
    input.write(mouseInputSequence(3, end, trackRow, 'm'))

    await vi.waitFor(() => expect(target.setEffort).toHaveBeenLastCalledWith('max'))
    expect(controller.getSnapshot().panel).toMatchObject({
      id: panelId,
      slider: { options: expect.arrayContaining([expect.objectContaining({ id: 'max', active: true })]) },
    })
  })

  it.each([22, 60, 80])('selects the visible effort label at %i columns', async (width) => {
    const input = ttyInput()
    const output = ttyOutput(width, 20)
    const frame = captureFrame(output)
    const target = idleBackend()
    target.listEfforts = () => [
      { id: 'low', label: 'Low' },
      { id: 'medium', label: 'Medium' },
      { id: 'high', label: 'High', active: true },
      { id: 'xhigh', label: 'Extra high' },
      { id: 'max', label: 'Max' },
    ]
    target.setEffort = vi.fn(async (effort) => effort)
    const controller = new ChatController(target, {
      runtime: { version: '1.2.3', model: 'model-00', cwd: '/work' },
      settings: { animations: false },
    })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(width, 20),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    await controller.submit('/effort')
    await instance.waitUntilRenderFlush()

    const trackRow = frame().findIndex((line) => /[─┬]+███[─┬]+/u.test(line))
    expect(trackRow).toBeGreaterThanOrEqual(0)
    const labelRow = trackRow + 1
    const label = /Low|L…/u.exec(frame()[labelRow]!)
    expect(label).not.toBeNull()
    const column = label!.index + label![0].length - 1
    input.write(mouseInputSequence(0, column, labelRow, 'M'))
    input.write(mouseInputSequence(3, column, labelRow, 'm'))

    await vi.waitFor(() => expect(target.setEffort).toHaveBeenLastCalledWith('low'))
  })

  it.each(['\r', '\u001b'])('closes the /effort panel with %j', async (closeKey) => {
    const input = ttyInput()
    const output = ttyOutput(80, 20)
    const target = idleBackend()
    target.info = () => ({ model: 'model-00', effort: 'Medium' })
    target.listEfforts = () => [
      { id: 'low', label: 'Low' },
      { id: 'medium', label: 'Medium', active: true },
      { id: 'high', label: 'High' },
    ]
    target.setEffort = vi.fn(async (effort) => effort)
    const controller = new ChatController(target, {
      settings: { animations: false },
      runtime: { version: '1.2.3', model: 'model-00', cwd: '/work' },
    })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(80, 20),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    await controller.submit('/effort')
    await instance.waitUntilRenderFlush()

    input.write('\u001b[C')
    await vi.waitFor(() => expect(target.setEffort).toHaveBeenLastCalledWith('high'))
    input.write(closeKey)

    await vi.waitFor(() => expect(controller.getSnapshot().panel).toBeUndefined())
  })

  it('copies a hovered model, then searches and chooses a result', async () => {
    const input = ttyInput()
    const output = ttyOutput(120, 30)
    const frame = captureFrame(output)
    let rawOutput = ''
    output.on('data', (chunk: Buffer) => {
      rawOutput += chunk.toString()
    })
    const target = idleBackend()
    target.listModels = () => [
      { id: 'model-00', name: 'Model 00', description: '', active: true },
      { id: 'model-01', name: 'Model 01', description: '' },
    ]
    target.modelChangeMode = () => 'live'
    target.switchModel = vi.fn()
    const controller = new ChatController(target, {
      settings: { animations: false },
      runtime: { version: '1.2.3', model: 'model-00', cwd: '/work' },
    })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(80, 30),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    await controller.submit('/model')
    await instance.waitUntilRenderFlush()
    input.write('\t')
    await instance.waitUntilRenderFlush()

    const hovered = findText(frame(), 'Model 01')
    input.write(mouseInputSequence(32, hovered.column, hovered.row, 'M'))
    await instance.waitUntilRenderFlush()
    expect(frame().join('\n')).toContain('model-01')
    rawOutput = ''
    input.write('\u0019')
    await vi.waitFor(() => expect(rawOutput).toContain('\u001b]52;c;bW9kZWwtMDE=\u001b\\'))

    input.write('/')
    await instance.waitUntilRenderFlush()
    input.write('1')
    await vi.waitFor(() => expect(frame().join('\n')).not.toContain('Model 00'))
    expect(frame().join('\n')).toContain('Model 01')

    input.write('\r')
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await vi.waitFor(() => expect(target.switchModel).toHaveBeenCalledWith('model-01'))
    await vi.waitFor(() => expect(controller.getSnapshot().panel).toBeUndefined())
    expect(target.switchModel).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(frame().join('\n')).not.toContain('Models'))
  })

  it.each([80, 60])('clicks and steps through live theme settings at %i columns', async (width) => {
    const input = ttyInput()
    const output = ttyOutput(width, 30)
    const frame = captureFrame(output)
    const controller = new ChatController(idleBackend(), {
      settings: { animations: false },
      runtime: { version: '1.2.3', model: 'model-00', cwd: '/work' },
    })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(width, 30),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    await controller.submit('/settings')
    await instance.waitUntilRenderFlush()
    await vi.waitFor(() => expect(controller.getSnapshot().panel).toMatchObject({ settingsCategory: 'Appearance' }))
    input.write('\t')
    await instance.waitUntilRenderFlush()

    // Themes share one row that scrolls with the active theme; its overflow marker steps to the next hidden theme.
    expect(frame().join('\n')).toContain('Classic')
    expect(frame().join('\n')).not.toContain('Scarlet')

    const panelId = controller.getSnapshot().panel?.id
    const lines = frame()
    const themeRow = lines.findIndex((line) => line.includes('› Theme'))
    const next = { column: lines[themeRow]!.lastIndexOf('›'), row: themeRow }
    input.write(mouseInputSequence(0, next.column, next.row, 'M'))
    input.write(mouseInputSequence(3, next.column, next.row, 'm'))
    await vi.waitFor(() => expect(controller.getSnapshot().settings.frogTheme).not.toBe('green'))
    expect(controller.getSnapshot().panel?.id).toBe(panelId)

    while (controller.getSnapshot().settings.frogTheme !== 'scarlet') {
      const theme = controller.getSnapshot().settings.frogTheme
      input.write('\u001b[C')
      await vi.waitFor(() => expect(controller.getSnapshot().settings.frogTheme).not.toBe(theme))
    }
    await instance.waitUntilRenderFlush()
    const scarletLines = frame()
    expect(scarletLines[themeRow]).toContain('Scarlet')
    expect(scarletLines[themeRow]).not.toMatch(/Scarlet.*›/u)
    const previous = { column: scarletLines[themeRow]!.indexOf('‹'), row: themeRow }
    input.write(mouseInputSequence(0, previous.column, previous.row, 'M'))
    input.write(mouseInputSequence(3, previous.column, previous.row, 'm'))
    await vi.waitFor(() => expect(controller.getSnapshot().settings.frogTheme).not.toBe('scarlet'))
    expect(controller.getSnapshot().panel?.id).toBe(panelId)
  })

  it.each([
    { original: 'original guidance', replacement: 'rewritten guidance', skillName: undefined, mouse: false },
    { original: '/review-two', replacement: '/review-two', skillName: 'review-two', mouse: false },
    { original: '/review\u001b[31m', replacement: '/review\u001b[31m', skillName: 'review\u001b[31m', mouse: true },
  ])(
    'updates queued $original without duplicating it or losing its identity',
    async ({ original, replacement, skillName, mouse }) => {
      const input = ttyInput()
      const output = ttyOutput(100, 30)
      const frame = captureFrame(output)
      const writes: string[] = []
      output.on('data', (chunk: Buffer) => writes.push(chunk.toString()))
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const target = idleBackend()
      const streamed: string[] = []
      target.stream = async function* (prompt) {
        streamed.push(typeof prompt === 'string' ? prompt : JSON.stringify(prompt))
        yield { type: 'textDelta', text: 'Working.' }
        if (prompt === 'first') {
          await gate
        }
        return { stopReason: 'endTurn' }
      }
      const plugin = new AgentSkills({
        skills: ['review', skillName ?? 'review-two'].map(
          (name) => new Skill({ name, description: 'Review', instructions: `Use ${name}.` })
        ),
      })
      const agent = new Agent({ plugins: [plugin], printer: false })
      await agent.initialize()
      const controller = new ChatController(target, {
        settings: { animations: false },
        runtime: { version: '1.2.3', model: 'model-00', cwd: '/work' },
        skills: new AgentSkillsRuntime(
          () => agent,
          () => plugin
        ),
      })
      await controller.submit('/skills')
      controller.dismissPanel()
      const instance = render(createElement(ChatApp, { controller }), {
        stdin: input,
        stdout: output,
        stderr: ttyOutput(100, 30),
        exitOnCtrlC: false,
        patchConsole: false,
        interactive: true,
      })

      const running = controller.submit('first')
      await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('running'))
      const queued = controller.submit(original)
      await instance.waitUntilRenderFlush()
      const queuedPrompt = controller.getSnapshot().queuedPrompts[0]!

      const row = findText(frame(), '↳')
      input.write(mouseInputSequence(35, row.column, row.row, 'M'))
      await vi.waitFor(() => expect(frame()[row.row]).toContain('Edit'))
      const edit = findText(frame(), 'Edit')
      input.write(mouseInputSequence(0, edit.column, edit.row, 'M'))
      input.write(mouseInputSequence(3, edit.column, edit.row, 'm'))
      await vi.waitFor(() => expect(frame().join('\n')).toContain('editing ·'))

      if (!skillName) {
        input.write('\u007f'.repeat(original.length))
        input.write(replacement)
        await vi.waitFor(() => expect(frame().join('\n')).toContain(replacement))
      }
      if (mouse) {
        const suggestion = findText(frame(), '/review [request]')
        input.write(mouseInputSequence(0, suggestion.column, suggestion.row, 'M'))
        input.write(mouseInputSequence(3, suggestion.column, suggestion.row, 'm'))
      } else {
        input.write('\r')
      }
      await vi.waitFor(() => {
        const visible = frame().join('\n')
        expect(visible).not.toContain('editing ·')
        expect(controller.getSnapshot().queuedPrompts).toEqual([{ ...queuedPrompt, prompt: replacement }])
        if (!skillName) {
          expect(visible.match(/rewritten guidance/gu)).toHaveLength(1)
          expect(visible).toContain('↳ rewritten guidance')
        }
      })
      expect(writes.join('')).not.toContain('/review\u001b[31m')

      release()
      await Promise.all([running, queued])
      expect(streamed).toHaveLength(2)
      if (skillName) {
        expect(plugin.getActivatedSkills(agent)).toEqual([skillName])
        expect(streamed[1]).toContain(`Use ${skillName}.`)
      } else {
        expect(streamed[1]).toBe(replacement)
      }
      await controller.dispose()
    }
  )

  it('dismisses a non-permission panel only when clicking outside its bounds', async () => {
    const input = ttyInput()
    const output = ttyOutput(80, 20)
    const frame = captureFrame(output)
    const controller = new ChatController(idleBackend(), {
      settings: { animations: false },
      runtime: { version: '1.2.3', model: 'bedrock/test', cwd: '/work' },
    })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(80, 20),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    controller.openContextPanel()
    await instance.waitUntilRenderFlush()

    const title = findText(frame(), 'Context usage')
    input.write(mouseInputSequence(0, title.column, title.row, 'M'))
    input.write(mouseInputSequence(0, title.column, title.row, 'm'))
    await instance.waitUntilRenderFlush()
    expect(controller.getSnapshot().panel?.kind).toBe('context')

    input.write(mouseInputSequence(0, 0, 0, 'M'))
    input.write(mouseInputSequence(0, 0, 0, 'm'))
    await vi.waitFor(() => expect(controller.getSnapshot().panel).toBeUndefined())
  })

  it('scrolls a long queue to edit and reorder its last prompt, then clamps after resize and shrink', async () => {
    const input = ttyInput()
    const output = ttyOutput(80, 24)
    const frame = captureFrame(output)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const target = idleBackend({
      async *stream() {
        yield { type: 'textDelta', text: 'Working.' }
        await gate
        return { stopReason: 'endTurn' }
      },
    })
    const controller = new ChatController(target, { settings: { animations: false } })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: output,
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    const running = controller.submit('first')
    const queued: ReturnType<ChatController['submit']>[] = []
    const clickOnRow = async (rowText: string, button: string): Promise<void> => {
      const { row, column: textColumn } = findText(frame(), rowText)
      input.write(mouseInputSequence(35, textColumn, row, 'M'))
      await vi.waitFor(() => expect(frame()[row]).toContain(button))
      const column = frame()[row]!.lastIndexOf(button)
      input.write(mouseInputSequence(0, column, row, 'M'))
      input.write(mouseInputSequence(3, column, row, 'm'))
    }
    try {
      await vi.waitFor(() => expect(controller.busy).toBe(true))
      for (let index = 1; index <= 40; index++) queued.push(controller.submit(`Work item ${index}`))
      input.write('Keep draft')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Keep draft'))
      input.write('\u001b[Z')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Work item 40'))
      expect(frame()[findText(frame(), 'Work item 40').row]).toContain('›Steer')
      input.write('\u001b')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Keep draft'))
      input.write('\t')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('›Steer'))
      expect(frame()[findText(frame(), '›Steer').row]).toMatch(/Work item 1 /u)
      input.write('\u001b')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Keep draft'))
      const status = findText(frame(), 'Work item 1')
      for (let index = 0; index < 20; index++) {
        input.write(mouseInputSequence(65, status.column, status.row, 'M'))
      }
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Work item 40'))
      expect(frame().join('\n')).toContain('Keep draft')
      // A message that is scrolled out of view takes no click.
      input.write(mouseInputSequence(0, status.column, status.row - 2, 'M'))
      input.write(mouseInputSequence(3, status.column, status.row - 2, 'm'))
      await instance.waitUntilRenderFlush()
      expect(frame().join('\n')).not.toContain('›Steer')
      expect(frame().join('\n')).toContain('Keep draft')
      await clickOnRow('Work item 40', '↑')
      await vi.waitFor(() => expect(controller.getSnapshot().queuedPrompts[38]?.prompt).toBe('Work item 40'))
      await instance.waitUntilRenderFlush()
      await clickOnRow('Work item 40', 'Edit')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('editing · Ctrl+D delete'))
      input.write('\u007f'.repeat('Work item 40'.length) + 'Revised item')
      await instance.waitUntilRenderFlush()
      input.write('\r')
      await vi.waitFor(() => expect(controller.getSnapshot().queuedPrompts[38]?.prompt).toBe('Revised item'))
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Keep draft'))

      output.rows = 40
      output.emit('resize')
      await instance.waitUntilRenderFlush()
      expect(frame().join('\n')).toContain('↓ 0 hidden')
      expect(frame().join('\n')).toContain('Revised item')
      expect(frame().join('\n')).toContain('/settings')
      for (const prompt of controller.getSnapshot().queuedPrompts.slice(0, -2)) {
        controller.removeQueuedPrompt(prompt.id)
      }
      await vi.waitFor(() => expect(frame().join('\n')).toContain('↳ Revised item'))
      expect(frame().join('\n')).not.toContain('hidden ·')
      expect(frame().join('\n')).toContain('Revised item')
      release()
      await Promise.all([running, ...queued])
      expect(controller.getSnapshot().completedTurns.map((turn) => turn.prompt)).toEqual([
        'first',
        'Revised item',
        'Work item 39',
      ])
      await vi.waitFor(() => expect(frame().join('\n')).not.toContain('hidden ·'))
      expect(frame().join('\n')).toContain('Keep draft')
    } finally {
      instance.unmount()
      await controller.dispose()
      release()
      await Promise.all([running, ...queued])
    }
  }, 15_000)

  it.each(['review', 'review\u001b[31m-red'])(
    'opens and selects skill %j before activating it on submit',
    async (name) => {
      const input = ttyInput()
      const output = ttyOutput(80, 20)
      const frame = captureFrame(output)
      const skill = { name, description: 'Review code', instructions: 'Inspect carefully.', active: false }
      const activate = vi.fn(async () => ({ skill: { ...skill, active: true }, content: skill.instructions }))
      const controller = new ChatController(idleBackend(), {
        settings: { animations: false },
        skills: {
          list: async () => [skill],
          activate,
        },
      })
      const instance = render(createElement(ChatApp, { controller }), {
        stdin: input,
        stdout: output,
        stderr: ttyOutput(80, 20),
        exitOnCtrlC: false,
        patchConsole: false,
        interactive: true,
      })

      await controller.submit('/skills')
      await instance.waitUntilRenderFlush()
      input.write('\u001b[C')
      await vi.waitFor(() =>
        expect(controller.getSnapshot().panel).toMatchObject({ kind: 'detail', body: skill.instructions })
      )
      input.write('\u001b')
      await vi.waitFor(() => expect(controller.getSnapshot().panel?.kind).toBe('skills'))
      await instance.waitUntilRenderFlush()
      input.write('\r')

      await vi.waitFor(() => expect(frame().join('\n')).toContain(`/${name.replace('\u001b', '�')}`))
      expect(controller.getSnapshot().panel).toBeUndefined()
      expect(activate).not.toHaveBeenCalled()
      input.write('\r')
      await vi.waitFor(() => expect(activate).toHaveBeenCalledExactlyOnceWith(name))
    }
  )

  it('searches lifecycle-sorted background tasks and returns to the list', async () => {
    const input = ttyInput()
    const output = ttyOutput(100, 24)
    const frame = captureFrame(output)
    let taskListener: ((tasks: readonly ChatTask[]) => void) | undefined
    const target = idleBackend()
    target.watchTasks = (listener) => {
      taskListener = listener
      listener([])
      return () => {}
    }
    const controller = new ChatController(target, { settings: { animations: false } })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(100, 24),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })

    await controller.submit('/tasks')
    await instance.waitUntilRenderFlush()

    taskListener?.([
      { id: 'done', label: 'Archive report', status: 'completed', source: 'background' },
      { id: 'deploy', label: 'Run deployment', status: 'working', source: 'background' },
      { id: 'waiting', label: 'Await approval', status: 'paused', source: 'background' },
    ])
    await instance.waitUntilRenderFlush()
    const initial = frame().join('\n')
    expect(initial).toContain('Search tasks')
    expect(controller.getSnapshot().panel?.rows.map((row) => row.label)).toEqual([
      'Run deployment',
      'Await approval',
      'Archive report',
    ])

    input.write('\t')
    await instance.waitUntilRenderFlush()
    input.write('deploy')
    await vi.waitFor(() => {
      const filtered = frame().join('\n')
      expect(filtered).toContain('deploy')
      expect(filtered).toContain('1 / 3')
      expect(filtered).toContain('Run deployment')
      expect(filtered).not.toContain('Archive report')
      expect(filtered).not.toContain('Wait for completion')
    })
    input.write('\u001b')
    await vi.waitFor(() => {
      expect(frame().join('\n')).toContain('Archive report')
      expect(controller.getSnapshot().panel?.kind).toBe('tasks')
    })
    input.write('\u001b')
    await vi.waitFor(() => expect(controller.getSnapshot().panel).toBeUndefined())
  })

  it('opens interactive subagent chats from the background row and agent cards while preserving each draft', async () => {
    const input = ttyInput()
    const output = ttyOutput(100, 24)
    const frame = captureFrame(output)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const primary = new ChatController(
      idleBackend({
        watchTasks(listener) {
          listener([{ id: 'review', label: 'Reviewer', status: 'working', source: 'background' }])
          return () => {}
        },
      }),
      { settings: { animations: false } }
    )
    const childBackend = idleBackend()
    const send = vi.spyOn(childBackend, 'stream')
    const messaging = new AgentMessaging()
    messaging.register({
      id: 'reviewer',
      name: 'Reviewer',
      backgroundTask: { id: 'review', ownerId: 'agent-1' },
      status: () => 'working',
      enqueue: () => true,
      chat: {
        backend: childBackend,
        prompt: 'Review authentication.',
        stream: (async function* () {
          yield { type: 'textDelta' as const, text: 'Inspecting routes.' }
          await gate
          return { stopReason: 'endTurn' }
        })(),
      },
    })
    const controller = new ConversationManager(primary, { fork: async () => primary, agentMessaging: messaging })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(100, 24),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })
    try {
      await instance.waitUntilRenderFlush()
      input.write('Parent draft')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Parent draft'))
      input.write('\t')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('←→ choose · Enter view'))
      input.write('\r')
      await vi.waitFor(() => {
        expect(controller.getSnapshot().conversationId).toBe('reviewer')
        expect(controller.getSnapshot().panel).toBeUndefined()
        expect(frame().join('\n')).toContain('Inspecting routes.')
        expect(frame().join('\n')).not.toContain('Parent draft')
      })
      input.write('Child follow-up')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Child follow-up'))
      await controller.submit('/agents')
      await instance.waitUntilRenderFlush()
      input.write('\u001b[C')
      await instance.waitUntilRenderFlush()
      input.write('\r')
      await vi.waitFor(() => {
        expect(controller.getSnapshot().conversationId).toBe('agent-1')
        expect(frame().join('\n')).toContain('Parent draft')
        expect(frame().join('\n')).not.toContain('Child follow-up')
      })
      const background = findText(frame(), 'Background ·')
      input.write(mouseInputSequence(0, background.column, background.row, 'M'))
      input.write(mouseInputSequence(3, background.column, background.row, 'm'))
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Child follow-up'))
      input.write('\r')
      await vi.waitFor(() => expect(controller.getSnapshot().queuedPrompts).toHaveLength(1))
      release()
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith('Child follow-up'))
      await vi.waitFor(() => expect(controller.getSnapshot().completedTurns).toHaveLength(2))
      await controller.submit('/agents')
      await instance.waitUntilRenderFlush()
      input.write('\r')
      await vi.waitFor(() => {
        expect(controller.getSnapshot().conversationId).toBe('reviewer')
        expect(controller.getSnapshot().panel).toBeUndefined()
      })
      input.write('Another child draft')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Another child draft'))
      input.write('\u001b')
      await vi.waitFor(() => {
        expect(controller.getSnapshot().conversationId).toBe('agent-1')
        expect(frame().join('\n')).toContain('Parent draft')
      })
      controller.openTask('review')
      await vi.waitFor(() => expect(frame().join('\n')).toContain('Another child draft'))
      const back = findText(frame(), 'Esc back')
      input.write(mouseInputSequence(0, back.column, back.row, 'M'))
      input.write(mouseInputSequence(3, back.column, back.row, 'm'))
      await vi.waitFor(() => expect(controller.getSnapshot().conversationId).toBe('agent-1'))
      expect(primary.getSnapshot().completedTurns).toHaveLength(0)
    } finally {
      release()
      await controller.dispose()
    }
  })

  it('changes permission mode, searches tools, and toggles a custom grant', async () => {
    const input = ttyInput()
    const output = ttyOutput(100, 24)
    const frame = captureFrame(output)
    let mode: 'default' | 'bypassPermissions' = 'default'
    let allowedTools = ['bash']
    const target = idleBackend()
    target.info = () => ({
      model: 'model-00',
      tools: [
        { name: 'bash', description: 'Run commands' },
        { name: 'write', description: 'Write files' },
      ],
    })
    target.permissionStatus = () => ({
      mode,
      allowedTools,
      deniedTools: [],
      configPath: '/work/cli.toml',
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
    const controller = new ChatController(target, { settings: { animations: false } })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(100, 24),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })

    await controller.submit('/permissions')
    await instance.waitUntilRenderFlush()
    expect(frame().join('\n')).toContain('Search tools')

    input.write('\u001b[D')
    await vi.waitFor(() => expect(target.setPermissionMode).toHaveBeenCalledWith('bypassPermissions'))
    await instance.waitUntilRenderFlush()

    const modeLines = frame()
    const trackRow = modeLines.findIndex((line) => line.includes('┬') && line.includes('█'))
    const track = /[─┬█]+/u.exec(modeLines[trackRow]!)
    expect(track).toBeDefined()
    const custom = { column: track!.index + track![0].length - 1, row: trackRow }
    input.write(mouseInputSequence(0, custom.column, custom.row, 'M'))
    input.write(mouseInputSequence(3, custom.column, custom.row, 'm'))
    await vi.waitFor(() => expect(target.setPermissionMode).toHaveBeenLastCalledWith('default'))
    await instance.waitUntilRenderFlush()

    const search = findText(frame(), 'Search tools')
    input.write(mouseInputSequence(0, search.column, search.row, 'M'))
    input.write(mouseInputSequence(3, search.column, search.row, 'm'))
    await instance.waitUntilRenderFlush()
    input.write('write')
    await vi.waitFor(() => {
      expect(frame().join('\n')).toContain('write')
      expect(frame().join('\n')).not.toContain('bash')
    })

    const lines = frame()
    const writeRow = lines.findIndex((line) => line.includes('write') && line.includes('●'))
    expect(writeRow).toBeGreaterThanOrEqual(0)
    const writeControl = { column: lines[writeRow]!.indexOf('●'), row: writeRow }
    input.write(mouseInputSequence(0, writeControl.column, writeControl.row, 'M'))
    input.write(mouseInputSequence(3, writeControl.column, writeControl.row, 'm'))
    await vi.waitFor(() => expect(target.allowPermission).toHaveBeenCalledWith('write'))

    input.write(' ')
    await vi.waitFor(() => expect(target.removeAllowedPermission).toHaveBeenCalledWith('write'))
  })

  it('accepts an export folder name before saving to the harness directory', async () => {
    const input = ttyInput()
    const output = ttyOutput(80, 20)
    const exportAgentProject = vi.fn(async (_language: string, destination?: string) => destination)
    const controller = new ChatController(idleBackend(), { settings: { animations: false }, exportAgentProject })
    const instance = render(createElement(ChatApp, { controller }), {
      stdin: input,
      stdout: output,
      stderr: ttyOutput(80, 20),
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    })

    await controller.submit('/export')
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await vi.waitFor(() => expect(controller.getSnapshot().panel?.title).toBe('Name exported folder'))
    input.write('Customer Harness')
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await vi.waitFor(() => expect(controller.getSnapshot().panel?.title).toBe('Save Python copy'))
    input.write('\r')

    await vi.waitFor(() =>
      expect(exportAgentProject).toHaveBeenCalledWith(
        'python',
        join(homedir(), '.strands', 'harnesses', 'customer-harness'),
        'directory'
      )
    )
  })
})

describe('startup screen mouse input', () => {
  const mouseModes = (written: string): string[] =>
    written.split('\u001b[?').flatMap((part) => /^100[23][hl]/.exec(part)?.[0] ?? [])

  it('shouldLeaveDragSelectionToTheTerminalWhenAStartupScreenIsShown', async () => {
    const input = ttyInput()
    const output = ttyOutput(100, 30)
    const frame = captureFrame(output)
    let written = ''
    output.on('data', (chunk: Buffer) => {
      written += chunk.toString()
    })
    const root = {
      controller: new WaitingChat(startingSnapshot(), () => {}),
      starting: true,
      composer: new ComposerMemory(),
      intro: false,
      setup: false,
      setupBridge: { request: () => {}, confirmMcp: async () => true },
      onSetupComplete: () => {},
      onExitSetup: () => {},
    }
    const startup = createElement(ChatRoot, {
      ...root,
      startupContent: createElement(Text, {}, 'Choose a workspace folder'),
    })
    const instance = render(startup, { stdin: input, stdout: output, stderr: ttyOutput(100, 30) })
    await vi.waitFor(() => expect(frame().join('\n')).toContain('Choose a workspace folder'))

    await vi.waitFor(() => expect(mouseModes(written)).toEqual(['1003l', '1002l']))

    const controller = new ChatController(idleBackend(), { settings: { animations: false } })
    instance.rerender(createElement(ChatRoot, { ...root, controller, starting: false }))

    await vi.waitFor(() => expect(mouseModes(written).slice(-4)).toEqual(['1003l', '1002h', '1002l', '1003h']))

    instance.rerender(startup)

    await vi.waitFor(() => expect(mouseModes(written).slice(-4)).toEqual(['1003l', '1002h', '1003l', '1002l']))
    await controller.dispose()
  })
})

describe('selecting text with the mouse', () => {
  const typed = async (text: string) => {
    const view = await mountChat({ columns: 100, rows: 30 })
    for (const character of text) await view.press(character)
    await view.press('\r')
    const row = view.row(text)
    expect(row).toBeGreaterThanOrEqual(0)
    return { ...view, row }
  }

  it('shouldPaintTheTextThatIsThereNowWhenTheScreenChangesMidDrag', async () => {
    const { press, screen, lines, controller, row } = await typed('first line of text')

    await press(mouseInputSequence(0, 3, row, 'M'))
    controller.notify('success', 'a notice that shifts the screen')
    await press(mouseInputSequence(32, 11, row, 'M'))

    expect(lines().filter((line) => line.includes('first line of text')).length).toBeLessThanOrEqual(1)
    expect(screen()).not.toContain('first line of textfirst')
  })

  it('shouldLeaveTheTextUnchangedWhileDraggingAcrossIt', async () => {
    const { press, screen, row } = await typed('selectable words here')

    await press(mouseInputSequence(0, 3, row, 'M'))
    await press(mouseInputSequence(32, 9, row, 'M'))
    await press(mouseInputSequence(32, 17, row, 'M'))
    const during = screen()
    await press(mouseInputSequence(0, 17, row, 'm'))

    expect(during).toContain('selectable words here')
    expect(screen()).toContain('selectable words here')
  })
})

function findText(lines: readonly string[], text: string): { column: number; row: number } {
  const row = lines.findIndex((line) => line.includes(text))
  expect(row).toBeGreaterThanOrEqual(0)
  return { column: lines[row]!.indexOf(text), row }
}

function lastVisibleModel(lines: readonly string[]): { column: number; row: number; id: string } {
  for (let row = lines.length - 1; row >= 0; row--) {
    const match = /Model (\d{2})/.exec(lines[row]!)
    if (match) {
      return { column: match.index, row, id: `model-${match[1]}` }
    }
  }
  throw new Error('No model row is visible')
}
