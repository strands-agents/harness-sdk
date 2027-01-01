import { mkdir, writeFile } from 'node:fs/promises'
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
})
