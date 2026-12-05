import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { STRANDS_EVALS_VERSION } from '../../../../src/dev/evals/package.js'
import type { EvalsAgentFacts } from '../../../../src/dev/evals/host.js'
import { evalsSessionHistory } from '../../../../src/dev/evals/sessions/session-converter.js'
import type { DevWorkspace } from '../../../../src/dev/workspace.js'
import { writeFileAt } from '../../../fixtures/optimizer-run.js'
import { temporaryDirectory } from '../../../fixtures/tempdir.js'

const CURRENT = '20261117t101500z-current'
const PYTHON = '/desk/strands-dev/tmp/.state/evals-env/bin/python'
const SKILL_MD = [
  '---',
  'name: session-converter',
  'description: Turns past chats into an experiment.',
  '---',
  '',
  '# session-converter',
  '',
  'Follow [assets/segmenter.md](assets/segmenter.md).',
].join('\n')
const SKILL_FILES: ReadonlyMap<string, string> = new Map([
  ['SKILL.md', SKILL_MD],
  ['assets/segmenter.md', '# segmenter'],
  ['scripts/synthesize_cases.py', 'print("cases")'],
  ['scripts/__pycache__/synthesize_cases.cpython-312.pyc', 'compiled'],
])

const installedSkill = async (): Promise<string> => {
  const folder = join(await temporaryDirectory(), 'strands_evals', '.agents', 'skills', 'session-converter')
  for (const [file, text] of SKILL_FILES) await writeFileAt(join(folder, ...file.split('/')), text)
  return folder
}

const workspaceFixture = async (language: DevWorkspace['config']['language'] = 'python'): Promise<DevWorkspace> => {
  const root = await temporaryDirectory()
  return {
    directory: join(root, 'strands-dev'),
    root,
    entrypoint: join(root, 'agent.py'),
    config: { version: 1, name: 'desk', language, entrypoint: 'agent.py', origin: { kind: 'discovered' } },
  }
}

const setup = async (
  facts: EvalsAgentFacts = { sessionId: CURRENT },
  language: DevWorkspace['config']['language'] = 'python'
) => {
  const workspace = await workspaceFixture(language)
  const folder = await installedSkill()
  const asked: string[] = []
  const history = evalsSessionHistory({
    workspace,
    agent: () => facts,
    python: async () => PYTHON,
    skillFolder: async (python) => {
      asked.push(python)
      return folder
    },
  })
  return { workspace, history, folder, asked }
}

const savedChat = async (folder: string, name: string, messages = 2): Promise<void> => {
  const snapshots = join(folder, name, 'scopes', 'agent', 'agent', 'snapshots')
  await mkdir(snapshots, { recursive: true })
  const turns = Array.from({ length: messages }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: [{ text: `turn ${index}` }],
  }))
  await writeFile(join(snapshots, 'snapshot_latest.json'), JSON.stringify({ data: { messages: turns } }))
}

describe('session-converter skill', () => {
  it('shouldGiveTheSkillOfTheInstalledEvalsWithTheStrandsDevRulesWhenTheChatAsksForIt', async () => {
    const { workspace, history, folder, asked } = await setup()

    const guide = await history.converter()

    expect(asked).toEqual([PYTHON])
    expect(guide).toContain(
      `the skill of strands-agents-evals ${STRANDS_EVALS_VERSION}, which strands dev installed in ${folder}.`
    )
    expect(guide).toContain('strands dev runs the same version of strands-evals.')
    expect(guide).toContain(join(folder, 'scripts', 'synthesize_cases.py'))
    expect(guide).toContain(join(folder, 'assets', 'segmenter.md'))
    expect(guide).not.toContain('__pycache__')
    expect(guide).toContain(`${join(workspace.directory!, '.strands/state/sessions')} is their <directory>`)
    expect(guide).toContain('Skip 20261117t101500z-current, which is this chat.')
    expect(guide).toContain(`"${PYTHON}" -m strands_evals.cli validate <file>`)
    expect(guide).toContain(join(workspace.directory!, 'experiments', '<name>', '<name>.json'))
    expect(guide).not.toContain('strands dev runs this TypeScript agent')
    expect(guide).toContain("ask the skill's questions one at a time")
    expect(guide).toContain('wait for a yes')
    expect(guide).toContain('point to /experiment to review the cases and to run them')
    expect(guide.endsWith('Follow [assets/segmenter.md](assets/segmenter.md).')).toBe(true)
  })

  it('shouldGiveAnAgentThatWorksOnItsOwnRulesThatAskNothingAndNameTheFileAndTheEvaluators', async () => {
    const { workspace, history } = await setup()

    const guide = await history.unattendedConverter({ name: 'history-20261123-1502', fewestCases: 3 })

    expect(guide).toContain('You work for strands dev on your own')
    expect(guide).toContain('Questions: ask none.')
    expect(guide).toContain('do not wait for a yes')
    expect(guide).toContain(
      `save the experiment as ${join(workspace.directory!, 'experiments', 'history-20261123-1502', 'history-20261123-1502.json')}`
    )
    expect(guide).toContain('fewer than 3 cases, save no file')
    expect(guide).toContain('Start no evaluation and no optimization')
    // The chat it works for is one of the chats: the agent keeps no session of its own to skip.
    expect(guide).toContain(
      `${join(workspace.directory!, '.strands/state/sessions')} is their <directory>. Use all of them`
    )
    expect(guide).not.toContain('Skip 20261117t101500z-current')
    // None of the rules for a chat with the developer are in it.
    expect(guide).not.toContain("ask the skill's questions one at a time")
    expect(guide).not.toContain('point to /experiment')
    expect(guide.endsWith('Follow [assets/segmenter.md](assets/segmenter.md).')).toBe(true)
  })

  it('shouldLimitTheEvaluatorsToThoseThatScoreTheAnswerWhenTheAgentIsTypeScript', async () => {
    const { history } = await setup({ sessionId: CURRENT }, 'typescript')

    const chat = await history.converter()
    const unattended = await history.unattendedConverter({ name: 'history-20261123-1502', fewestCases: 3 })

    const rule =
      'Evaluators: strands dev runs this TypeScript agent in its own runner, which records the answer but no trace. ' +
      'Use only evaluators that score the answer, such as OutputEvaluator.'
    expect(chat).toContain(`${rule} When you leave out an evaluator that the skill suggests, tell the developer.`)
    expect(unattended).toContain(`${rule} Replace any other that the skill suggests with the nearest of these.`)
  })
})

describe('past chats', () => {
  it('shouldCountTheChatsWithMessagesExceptThisOneWhenATypeScriptAgentSavedThem', async () => {
    const { workspace, history } = await setup()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions')
    await savedChat(chats, '20261116t090000z-first')
    await savedChat(chats, '20261116t100000z-second')
    await savedChat(chats, CURRENT)
    await savedChat(chats, '20261117t100000z-empty', 0)
    await mkdir(join(chats, '20261117t100500z-unsaved'))
    await writeFile(join(chats, 'notes.txt'), 'not a chat')

    await expect(history.pastChats()).resolves.toBe(2)
  })

  it('shouldCountTheChatsInTheSessionFolderOfTheAgentWhenAPythonAgentSavedThem', async () => {
    const workspace = await workspaceFixture()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions', 'session')
    const { history } = await setup({ sessionId: 'c66f1c2e', sessionDirectory: chats })
    await savedChat(chats, '29726c2f')
    await savedChat(chats, 'c66f1c2e', 0)
    await savedChat(join(workspace.directory!, '.strands', 'state', 'sessions', 'context'), '29726c2f')

    await expect(history.pastChats()).resolves.toBe(1)
  })

  it('shouldNameTheSessionFolderOfTheAgentInTheRulesWhenAPythonAgentRuns', async () => {
    const chats = '/desk/strands-dev/.strands/state/sessions/session'
    const { history } = await setup({ sessionId: 'c66f1c2e', sessionDirectory: chats })

    const guide = await history.converter()

    expect(guide).toContain(`Strands CLI sessions, and ${chats} is their <directory>`)
    expect(guide).toContain('Skip c66f1c2e, which is this chat.')
  })

  it('shouldCountNoChatsWhenTheWorkspaceHasNoSessionsFolder', async () => {
    const { history } = await setup()

    await expect(history.pastChats()).resolves.toBe(0)
  })
})

const prompt = (text: string) => ({ role: 'user', content: [{ text }] })
const answer = (text: string) => ({ role: 'assistant', content: [{ text }] })
const toolResult = () => ({ role: 'user', content: [{ toolResult: { toolUseId: 't1', content: [] } }] })

const chatWith = async (folder: string, name: string, messages: readonly object[]): Promise<void> => {
  const snapshots = join(folder, name, 'scopes', 'agent', 'agent', 'snapshots')
  await mkdir(snapshots, { recursive: true })
  await writeFile(
    join(snapshots, 'snapshot_latest.json'),
    JSON.stringify({ scope: 'agent', createdAt: 'x', data: { messages, systemPrompt: 'Be brief.' } })
  )
}

const stagedMessages = async (staging: string, name: string): Promise<unknown> =>
  (
    JSON.parse(
      await readFile(join(staging, name, 'scopes', 'agent', 'agent', 'snapshots', 'snapshot_latest.json'), 'utf8')
    ) as { data: { messages: unknown } }
  ).data.messages

describe('the chats since the last automatic optimization', () => {
  const FIRST = '20261116t090000z-first'
  const SECOND = '20261116t100000z-second'

  it('shouldStageOnlyTheMessagesAfterThoseThatTheLastRunUsedWhenChatsGrew', async () => {
    const { workspace, history } = await setup()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions')
    await chatWith(chats, FIRST, [prompt('a'), answer('b')])
    await chatWith(chats, SECOND, [prompt('e'), answer('f')])
    const staging = join(await temporaryDirectory(), 'chats')
    const { used } = await history.stageNewChats({}, staging)
    await chatWith(chats, FIRST, [prompt('a'), answer('b'), prompt('c'), answer('d')])

    const staged = await history.stageNewChats(used, staging)

    expect(staged.chats).toBe(1)
    expect(Object.values(staged.used).sort()).toEqual([2, 4])
    expect(await readdir(staging)).toEqual([FIRST])
    expect(await stagedMessages(staging, FIRST)).toEqual([prompt('c'), answer('d')])
  })

  it('shouldStageEveryMessageOfEveryChatWhenNoRunUsedAnyYet', async () => {
    const { workspace, history } = await setup()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions')
    await chatWith(chats, FIRST, [prompt('a'), answer('b')])
    await chatWith(chats, CURRENT, [prompt('c'), answer('d')])
    const staging = join(await temporaryDirectory(), 'chats')

    const staged = await history.stageNewChats({}, staging)

    expect(staged.chats).toBe(2)
    expect((await readdir(staging)).sort()).toEqual([FIRST, CURRENT].sort())
    expect(await stagedMessages(staging, CURRENT)).toEqual([prompt('c'), answer('d')])
  })

  it('shouldCountThePromptsOfTheNewTurnsWithoutCopyingAnything', async () => {
    const { workspace, history } = await setup()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions')
    await chatWith(chats, FIRST, [prompt('a'), answer('b')])
    const staging = join(await temporaryDirectory(), 'chats')
    const { used } = await history.stageNewChats({}, staging)
    await chatWith(chats, FIRST, [prompt('a'), answer('b'), prompt('c'), toolResult(), answer('d'), prompt('e')])
    await chatWith(chats, SECOND, [prompt('f'), answer('g')])

    const counted = await history.countNewPrompts(used)
    const staged = await history.stageNewChats(used, staging)

    expect(counted).toBe(3)
    expect(staged.prompts).toBe(3)
  })

  it('shouldLeaveOutTheTurnsOfASlashCommandWorkflowAndKeepThoseForTheAgent', async () => {
    const { workspace, history } = await setup()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions')
    const devTool = (name: string) => ({
      role: 'assistant',
      content: [{ toolUse: { name, toolUseId: 't1', input: {} } }],
    })
    await chatWith(chats, FIRST, [
      prompt(
        '<strands_dev_command name="optimize">\nThe developer typed /optimize.\n</strands_dev_command>\n\n/optimize'
      ),
      answer('Which experiment should the run tune?'),
      prompt('approve'),
      devTool('strands_dev_run_background'),
      toolResult(),
      answer('Started.'),
      prompt('Can I return a shirt after 40 days?'),
      answer('The policy allows 30 days.'),
    ])
    const staging = join(await temporaryDirectory(), 'chats')

    const staged = await history.stageNewChats({}, staging)

    expect(staged.prompts).toBe(1)
    expect(await stagedMessages(staging, FIRST)).toEqual([
      prompt('Can I return a shirt after 40 days?'),
      answer('The policy allows 30 days.'),
    ])
  })

  it('shouldCountAChatOfOnlyWorkflowTurnsAsSeenAndStageNothingOfIt', async () => {
    const { workspace, history } = await setup()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions')
    await chatWith(chats, FIRST, [
      prompt('<strands_dev_command name="experiment">\n…\n</strands_dev_command>\n\n/experiment'),
      answer('Which experiment?'),
    ])
    const staging = join(await temporaryDirectory(), 'chats')

    const staged = await history.stageNewChats({}, staging)

    expect(staged.chats).toBe(0)
    expect(staged.prompts).toBe(0)
    expect(Object.values(staged.used)).toEqual([2])
    expect(await readdir(staging)).toEqual([])
  })

  it('shouldStartTheNewMessagesAtTheNextPromptOfTheDeveloper', async () => {
    const { workspace, history } = await setup()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions')
    await chatWith(chats, FIRST, [prompt('a'), answer('b')])
    const staging = join(await temporaryDirectory(), 'chats')
    const { used } = await history.stageNewChats({}, staging)
    await chatWith(chats, FIRST, [prompt('a'), answer('b'), toolResult(), answer('c'), prompt('d'), answer('e')])

    await history.stageNewChats(used, staging)

    expect(await stagedMessages(staging, FIRST)).toEqual([prompt('d'), answer('e')])
  })

  it('shouldStageNothingAndKeepTheCountWhenTheNewMessagesHoldNoPrompt', async () => {
    const { workspace, history } = await setup()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions')
    await chatWith(chats, FIRST, [prompt('a'), answer('b')])
    const staging = join(await temporaryDirectory(), 'chats')
    const { used } = await history.stageNewChats({}, staging)
    await chatWith(chats, FIRST, [prompt('a'), answer('b'), toolResult(), answer('c')])

    const staged = await history.stageNewChats(used, staging)

    expect(staged).toEqual({ chats: 0, prompts: 0, used })
  })

  it.each([
    ['shorter', [prompt('summary'), answer('ok')]],
    ['grown again', [prompt('summary'), answer('ok'), prompt('g'), answer('h'), prompt('i'), answer('j')]],
  ])('shouldStageTheWholeChatWhenACompactionRewroteItAndIt%s', async (_case, after) => {
    const { workspace, history } = await setup()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions')
    await chatWith(chats, FIRST, [prompt('a'), answer('b'), prompt('c'), answer('d')])
    const staging = join(await temporaryDirectory(), 'chats')
    const { used } = await history.stageNewChats({}, staging)
    await chatWith(chats, FIRST, after)

    const staged = await history.stageNewChats(used, staging)

    expect(staged.chats).toBe(1)
    expect(Object.values(staged.used)).toEqual([after.length])
    expect(await stagedMessages(staging, FIRST)).toEqual(after)
  })

  it('shouldStartFromAnEmptyStagingFolderAndSkipASnapshotItCannotRead', async () => {
    const { workspace, history } = await setup()
    const chats = join(workspace.directory!, '.strands', 'state', 'sessions')
    await chatWith(chats, FIRST, [prompt('a'), answer('b')])
    const broken = join(chats, SECOND, 'scopes', 'agent', 'agent', 'snapshots')
    await mkdir(broken, { recursive: true })
    await writeFile(join(broken, 'snapshot_latest.json'), '{')
    const staging = join(await temporaryDirectory(), 'chats')
    await mkdir(join(staging, 'left-over'), { recursive: true })

    const staged = await history.stageNewChats({}, staging)

    expect(staged.chats).toBe(1)
    expect(await readdir(staging)).toEqual([FIRST])
  })

  it('shouldStageNothingWhenTheWorkspaceHasNoChatsYet', async () => {
    const { history } = await setup()
    const staging = join(await temporaryDirectory(), 'chats')

    await expect(history.stageNewChats({}, staging)).resolves.toEqual({ chats: 0, prompts: 0, used: {} })
  })

  it('shouldPointTheAgentThatWorksOnItsOwnAtTheStagedChatsAndTheEvaluatorsOfTheRecipe', async () => {
    const { history } = await setup()

    const guide = await history.unattendedConverter({
      name: 'chat-history',
      fewestCases: 3,
      chats: '/desk/strands-dev/tmp/.state/auto-optimize/chats',
      scoring: 'WeightedSum(OutputEvaluator, Minimize(tokens, scale=1000)); tokens<=4000',
    })

    expect(guide).toContain('/desk/strands-dev/tmp/.state/auto-optimize/chats is their <directory>. Use all of them')
    expect(guide).toContain(
      'Scoring: the optimization scores the experiment with WeightedSum(OutputEvaluator, Minimize(tokens, scale=1000)); tokens<=4000. Give the experiment every evaluator that it names.'
    )
  })
})
