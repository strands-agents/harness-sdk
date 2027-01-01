import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { evalsDevCommands } from '../../../../src/dev/evals/chat/command.js'
import { evalsDevSessions } from '../../../../src/dev/evals/sessions/sessions.js'
import { uiTools } from '../../../../src/dev/evals/chat/ui-tools.js'
import type { DevChatTool } from '../../../../src/dev/chat-extension.js'
import { evalsCommandWorkflows } from '../../../../src/dev/evals/chat/workflow-skills.js'
import type { DevWorkspace } from '../../../../src/dev/workspace.js'
import type { ImportedAgentProject } from '../../../../src/project/import.js'
import { ChatController } from '../../../../src/ui/chat/controller.js'
import { idleBackend } from '../../../fixtures/chat-backend.js'
import { temporaryDirectory } from '../../../fixtures/tempdir.js'

const fixture = async (): Promise<{ workspace: DevWorkspace; project: ImportedAgentProject }> => {
  const root = await temporaryDirectory()
  return {
    workspace: {
      directory: join(root, 'strands-dev'),
      root,
      entrypoint: join(root, 'agent.py'),
      config: { version: 1, name: 'desk', language: 'python', entrypoint: 'agent.py', origin: { kind: 'discovered' } },
    },
    project: { root, entrypoint: join(root, 'agent.py'), language: 'python' } as ImportedAgentProject,
  }
}

const experimentChat = async (
  stream: (tool: (name: string) => DevChatTool) => Parameters<typeof idleBackend>[0]
): Promise<{ controller: ChatController; broker: ReturnType<typeof evalsDevSessions>['ask'] }> => {
  const { workspace, project } = await fixture()
  const [experiment, , ask] = evalsDevCommands(workspace, project)
  const broker = evalsDevSessions({ workspace, agent: () => ({}) }).ask
  const tools = uiTools(() => broker)
  const tool = (name: string): DevChatTool => tools.find((candidate) => candidate.name === name)!
  const controller = new ChatController(idleBackend(stream(tool)), {
    devCommands: [experiment!, ask!],
    skills: {
      list: async () => [],
      activate: async (name) => ({ skill: { name, description: '', instructions: '', active: true }, content: '' }),
    },
  })
  return { controller, broker }
}

describe('dev commands', () => {
  it('shouldRunEachEvalsCommandAsItsSkillWithoutAPanel', async () => {
    const { workspace, project } = await fixture()

    const commands = evalsDevCommands(workspace, project).slice(0, 2)

    expect(commands.map(({ open }) => open)).toEqual([undefined, undefined])
    expect(commands.map(({ skill }) => skill?.skill)).toEqual(['strands-evals', 'optimize'])
    expect(commands.map(({ skill }) => skill?.workflow)).toEqual(Object.values(evalsCommandWorkflows))
    expect(commands[1]!.skill?.unavailable).toContain('could not load the optimize skill from https://')
    expect(commands.map(({ skill }) => skill?.job?.('missing'))).toEqual([
      'how is the evaluation of the experiment going?',
      'how is the optimization of the experiment going?',
    ])
  })

  it('shouldPutEachQuestionOnScreenWhenAnExperimentTurnAsksAfterAndWithoutAPermissionPrompt', async () => {
    let allow!: () => void
    const allowed = new Promise<void>((resolve) => {
      allow = resolve
    })
    const answers: string[] = []
    const prompts: unknown[] = []
    const { controller, broker } = await experimentChat((tool) => ({
      async *stream(prompt) {
        prompts.push(prompt)
        yield {
          type: 'permission',
          request: {
            id: 'permission-1',
            toolName: 'strands_dev_single_select',
            input: {},
            options: [{ id: 'allow', label: 'Allow once', kind: 'allow_once' }],
          },
        }
        await allowed
        for (const key of ['experiments', 'cases'])
          answers.push(
            await tool('strands_dev_single_select').run({ question: key, options: [{ value: 'a', label: 'a' }] })
          )
        return { stopReason: 'endTurn' }
      },
      // The worker runs the tool before its answer to the permission reply arrives.
      respondPermission: vi.fn(async () => {
        allow()
        await new Promise((resolve) => setTimeout(resolve, 0))
        return true
      }),
    }))
    const answer = async (): Promise<void> => {
      await vi.waitFor(() => expect(broker.pending()).toBeDefined())
      const panel = controller.getSnapshot().panel
      expect(panel).toMatchObject({ kind: 'dev', command: 'ask' })
      const { id, fields } = broker.pending()!
      broker.respond(id, { [fields[0]!.key]: 'a' })
      // The panel closes itself once its question is answered.
      if (panel?.kind === 'dev') panel.close()
    }

    void controller.submit('/experiment')
    await vi.waitFor(() => expect(controller.getSnapshot().panel?.kind).toBe('permission'))
    await controller.activatePanelRow(controller.getSnapshot().panel!.rows[0]!)
    await answer()
    await answer()
    await vi.waitFor(() => expect(answers).toHaveLength(2))

    expect(String(prompts[0])).toContain('<strands_dev_command name="experiment">')
    expect(answers.map((reply) => JSON.parse(reply) as unknown)).toEqual([
      { status: 'answered', answer: 'a' },
      { status: 'answered', answer: 'a' },
    ])
    controller.close()
  })

  it('shouldCancelTheQuestionAndRunTheNextCommandWhenTheDeveloperClicksOutOfItAndPressesEscape', async () => {
    const answers: string[] = []
    const { controller, broker } = await experimentChat((tool) => ({
      async *stream() {
        yield* []
        answers.push(await tool('strands_dev_confirm').run({ question: 'Run it?' }))
        return { stopReason: 'endTurn' }
      },
    }))
    await controller.start()

    void controller.submit('/experiment')
    await vi.waitFor(() => expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', command: 'ask' }))
    // A click outside the panel dismisses it, and Esc in the chat input cancels the turn.
    controller.dismissPanel()
    controller.cancel()
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    void controller.submit('/experiment')
    await vi.waitFor(() => expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', command: 'ask' }))
    broker.respond(broker.pending()!.id, { answer: 'yes' })
    await vi.waitFor(() => expect(answers).toHaveLength(2))

    expect(answers.map((reply) => (JSON.parse(reply) as { status: string }).status)).toEqual(['cancelled', 'answered'])
    controller.close()
  })
})
