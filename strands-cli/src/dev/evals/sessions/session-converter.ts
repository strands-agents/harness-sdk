import { Skill } from '@strands-agents/sdk/vended-plugins/skills'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'

import { savedSessionCount } from '../../../session/sessions.js'
import { isRecord } from '../../../values.js'
import { STRANDS_EVALS_LABEL } from '../package.js'
import { devSessionsFolder } from '../../runtime.js'
import type { DevWorkspace } from '../../workspace.js'
import type { EvalsAgentFacts } from '../host.js'
import { installedEvalsSkill, prepareEvalsOptimizerEnvironment } from '../runs/environment.js'
import { evalsWorkspaceDirectory } from '../runs/evals-process.js'
import { evalsExperimentFile } from '../layout.js'

const SKILL_NAME = 'session-converter'
const CACHE_FOLDER = '__pycache__'
const TYPESCRIPT_EVALUATORS =
  'Evaluators: strands dev runs this TypeScript agent in its own runner, which records the answer but no trace. ' +
  'Use only evaluators that score the answer, such as OutputEvaluator.'

/** An experiment that is made from the chats with nobody to ask. */
export interface UnattendedConversion {
  /** The name of the experiment to save. */
  readonly name: string
  /** The fewest cases that are worth an experiment. */
  readonly fewestCases: number
  /** The folder of the chats to use, when it is not the session folder of the agent. */
  readonly chats?: string
  /** How the optimization scores the experiment, so the experiment has the evaluators it names. */
  readonly scoring?: string
}

/** The messages of each chat that a run used, by the chat, the scope of its snapshot, and its first message. */
export type UsedChatMessages = Readonly<Record<string, number>>

export interface StagedChats {
  /** The chats with new turns, copied with only those turns. */
  readonly chats: number
  /** The prompts of the developer in those turns. */
  readonly prompts: number
  /** The messages of every chat once this run uses them. */
  readonly used: UsedChatMessages
}

export interface EvalsSessionHistory {
  pastChats(): Promise<number>
  converter(): Promise<string>
  /** The skill with the rules for an agent that converts the chats on its own, away from the developer's chat. */
  unattendedConverter(conversion: UnattendedConversion): Promise<string>
  /** Copies into staging only the turns of the chats that come after those in used. */
  stageNewChats(used: UsedChatMessages, staging: string): Promise<StagedChats>
  /** The prompts of the developer in the turns after those in used, without a copy of them. */
  countNewPrompts(used: UsedChatMessages): Promise<number>
}

interface EvalsSessionHistoryOptions {
  readonly workspace: DevWorkspace
  readonly agent: () => EvalsAgentFacts
  readonly python?: () => Promise<string>
  readonly skillFolder?: (python: string) => Promise<string>
}

const chatsFolder = ({ sessionDirectory }: EvalsAgentFacts, workspaceDirectory: string): string =>
  sessionDirectory ?? devSessionsFolder(workspaceDirectory)

const skillFiles = async (folder: string): Promise<string[]> =>
  (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && !join(entry.parentPath, entry.name).split(sep).includes(CACHE_FOLDER))
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort()

interface Guide {
  readonly folder: string
  readonly files: readonly string[]
  readonly python: string
  readonly workspaceDirectory: string
  readonly chats: string
  readonly currentChat: string | undefined
  readonly language: DevWorkspace['config']['language']
}

const evaluatorRules = ({ language }: Guide, tell: string): string[] =>
  language === 'typescript' ? [`${TYPESCRIPT_EVALUATORS}${tell}`] : []

const strandsDevRules = (guide: Guide): string[] => {
  const { python, workspaceDirectory, chats, currentChat } = guide
  return [
    `Past chats: the chats with this agent are Strands CLI sessions, and ${chats} is ` +
      'their <directory>. Use only them, unless the developer asks for other harnesses, traces, or files.' +
      (currentChat ? ` Skip ${currentChat}, which is this chat.` : ''),
    "Questions: ask the skill's questions one at a time, in plain words, without numbered options. " +
      'Skip a question that the chat already answered.',
    `Commands: run strands-evals as "${python}" -m strands_evals.cli, for example "${python}" -m strands_evals.cli ` +
      `validate <file>. Run the Python scripts of the skill with "${python}". That environment has strands-evals, ` +
      'and python3 on the PATH may not.',
    ...evaluatorRules(guide, ' When you leave out an evaluator that the skill suggests, tell the developer.'),
    'Cases: give every case a non-blank input and expected_assertion.',
    `File: save the experiment as ${evalsExperimentFile(workspaceDirectory, '<name>')}. Use a short new ` +
      'name of letters, numbers, dots, dashes, and underscores, not <timestamp>_<uuid>. Never replace a file.',
    'Cost: reading the chats in step 3 uses the chat model, and synthesizing cases calls a Bedrock model about one ' +
      'time for each case. Before each, say what it reads or makes, and wait for a yes.',
    'Handoff: point to /experiment to review the cases and to run them, not to strands-evals run. ' +
      'For a smoke test, offer to run them.',
  ]
}

const unattendedRules = (guide: Guide, { name, fewestCases, scoring }: UnattendedConversion): string[] => {
  const { python, workspaceDirectory, chats } = guide
  return [
    `Past chats: the chats with this agent are Strands CLI sessions, and ${chats} is their <directory>. Use all of ` +
      'them and nothing else.',
    ...(scoring
      ? [
          `Scoring: the optimization scores the experiment with ${scoring}. Give the experiment every evaluator that it names.`,
        ]
      : []),
    'Questions: ask none. Nobody reads what you write while you work, and nobody answers. Where the skill asks the ' +
      'developer, take its default, or the choice that keeps the most real requests of the chats.',
    `Commands: run strands-evals as "${python}" -m strands_evals.cli, for example "${python}" -m strands_evals.cli ` +
      `validate <file>. Run the Python scripts of the skill with "${python}". That environment has strands-evals, ` +
      'and python3 on the PATH may not.',
    ...evaluatorRules(guide, ' Replace any other that the skill suggests with the nearest of these.'),
    'Cases: give every case a non-blank input and expected_assertion.',
    `File: save the experiment as ${evalsExperimentFile(workspaceDirectory, name)}, under exactly that name. ` +
      'Never replace a file, and change no other file of the workspace or of the agent.',
    'Cost: the developer turned this on and knows it is paid, so do not wait for a yes.',
    `End: validate the file. When the chats give fewer than ${fewestCases} cases, save no file. Then reply in one ` +
      'line with the number of cases, or with why there is no file. Start no evaluation and no optimization: strands ' +
      'dev does that with the file.',
  ]
}

const guideText = (guide: Guide, unattended?: UnattendedConversion): string => {
  const { folder, files } = guide
  return [
    `Follow the ${SKILL_NAME} skill below. It is the skill of ${STRANDS_EVALS_LABEL}, which strands dev ` +
      `installed in ${folder}. Its links, such as assets/segmenter.md, and <skill_dir> refer to that folder. ` +
      'strands dev runs the same version of strands-evals.',
    `Files:\n${files.map((file) => `  ${join(folder, ...file.split('/'))}`).join('\n')}`,
    [
      unattended
        ? 'You work for strands dev on your own, and these rules replace the matching parts of the skill:'
        : 'In this strands dev chat, these rules replace the matching parts of the skill:',
      ...(unattended ? unattendedRules(guide, unattended) : strandsDevRules(guide)),
    ].join('\n- '),
    Skill.fromFile(folder).instructions,
  ].join('\n\n')
}

const SNAPSHOT = join('snapshots', 'snapshot_latest.json')

const folders = async (folder: string): Promise<string[]> =>
  (await readdir(folder, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
    .sort()

/** Each snapshot of the chats as `<chat>/<scope>/<name>`: the layout that the session-converter skill reads. */
const snapshotKeys = async (chats: string): Promise<string[]> => {
  const keys: string[] = []
  for (const chat of await folders(chats))
    for (const scope of await folders(join(chats, chat, 'scopes')))
      for (const name of await folders(join(chats, chat, 'scopes', scope))) keys.push(`${chat}/${scope}/${name}`)
  return keys
}

const snapshotPath = (chats: string, key: string): string => {
  const [chat = '', scope = '', name = ''] = key.split('/')
  return join(chats, chat, 'scopes', scope, name, SNAPSHOT)
}

interface Snapshot {
  readonly document: Record<string, unknown> & { readonly data: Record<string, unknown> }
  readonly messages: readonly unknown[]
}

const readSnapshot = async (path: string): Promise<Snapshot | undefined> => {
  try {
    const document: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!isRecord(document) || !isRecord(document.data) || !Array.isArray(document.data.messages)) return undefined
    return { document: { ...document, data: document.data }, messages: document.data.messages }
  } catch {
    return undefined
  }
}

/** A message the developer typed: a user message with text, not the result of a tool. */
const isPrompt = (message: unknown): boolean =>
  isRecord(message) &&
  message.role === 'user' &&
  Array.isArray(message.content) &&
  message.content.some((block) => isRecord(block) && typeof block.text === 'string') &&
  !message.content.some((block) => isRecord(block) && 'toolResult' in block)

/**
 * The mark of a chat in used: its snapshot and its first message. A compaction or a window that drops old turns
 * changes the first message, so the chat counts as new again and no turn of it is skipped.
 */
const markOf = (key: string, messages: readonly unknown[]): string =>
  `${key}#${createHash('sha256')
    .update(JSON.stringify(messages[0] ?? null))
    .digest('hex')
    .slice(0, 12)}`

const DEV_TOOL = 'strands_dev_'
const DEV_COMMAND = '<strands_dev_command'

const blocksOf = (message: unknown): readonly unknown[] =>
  isRecord(message) && Array.isArray(message.content) ? message.content : []

const sentCommand = (prompt: unknown): boolean =>
  blocksOf(prompt).some(
    (block) => isRecord(block) && typeof block.text === 'string' && block.text.includes(DEV_COMMAND)
  )

const calledDevTool = (message: unknown): boolean =>
  blocksOf(message).some(
    (block) =>
      isRecord(block) &&
      isRecord(block.toolUse) &&
      typeof block.toolUse.name === 'string' &&
      block.toolUse.name.startsWith(DEV_TOOL)
  )

/** The turns from each prompt to the next, without those of a strands dev workflow: a slash command, or dev tools. */
const agentTurns = (messages: readonly unknown[]): unknown[] => {
  const turns: unknown[][] = []
  for (const message of messages) {
    if (isPrompt(message) || turns.length === 0) turns.push([message])
    else turns.at(-1)!.push(message)
  }
  return turns.filter((turn) => !sentCommand(turn[0]) && !turn.some(calledDevTool)).flat()
}

/** With no staging folder, it only counts. */
const stageChats = async (
  chats: string | undefined,
  used: UsedChatMessages,
  staging?: string
): Promise<StagedChats> => {
  if (staging) {
    await rm(staging, { recursive: true, force: true })
    await mkdir(staging, { recursive: true })
  }
  // Only the chats that are there now: the mark of a chat before a compaction is not kept.
  const next: Record<string, number> = {}
  const staged = new Set<string>()
  let prompts = 0
  for (const key of chats ? await snapshotKeys(chats) : []) {
    const snapshot = await readSnapshot(snapshotPath(chats!, key))
    if (!snapshot) continue
    const { document, messages } = snapshot
    const mark = markOf(key, messages)
    // A chat with fewer messages than were used was rewritten, so all of it is new.
    const seen = (used[mark] ?? 0) > messages.length ? 0 : (used[mark] ?? 0)
    const start = messages.findIndex((message, index) => index >= seen && isPrompt(message))
    next[mark] = start < 0 ? seen : messages.length
    if (start < 0) continue
    // The turns of a /experiment or /optimize workflow count as seen, but they are no cases of this agent.
    const kept = agentTurns(messages.slice(start))
    if (kept.length === 0) continue
    staged.add(key.split('/')[0]!)
    prompts += kept.filter(isPrompt).length
    if (!staging) continue
    const target = snapshotPath(staging, key)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, JSON.stringify({ ...document, data: { ...document.data, messages: kept } }))
  }
  return { chats: staged.size, prompts, used: next }
}

export const evalsSessionHistory = ({
  workspace,
  agent,
  python,
  skillFolder = (interpreter): Promise<string> => installedEvalsSkill(interpreter, SKILL_NAME),
}: EvalsSessionHistoryOptions): EvalsSessionHistory => {
  const evalsPython = (workspaceDirectory: string): Promise<string> =>
    python?.() ??
    prepareEvalsOptimizerEnvironment({
      workspaceDirectory,
      projectRoot: workspace.root,
      language: workspace.config.language,
    })
  const guide = async (unattended?: UnattendedConversion): Promise<string> => {
    const workspaceDirectory = evalsWorkspaceDirectory(workspace)
    const interpreter = await evalsPython(workspaceDirectory)
    const folder = await skillFolder(interpreter)
    const facts = agent()
    return guideText(
      {
        folder,
        files: await skillFiles(folder),
        python: interpreter,
        workspaceDirectory,
        chats: unattended?.chats ?? chatsFolder(facts, workspaceDirectory),
        currentChat: facts.sessionId,
        language: workspace.config.language,
      },
      unattended
    )
  }
  return {
    pastChats: async (): Promise<number> => {
      if (!workspace.directory) return 0
      const facts = agent()
      return savedSessionCount(chatsFolder(facts, workspace.directory), facts.sessionId)
    },
    converter: (): Promise<string> => guide(),
    unattendedConverter: (conversion): Promise<string> => guide(conversion),
    stageNewChats: async (used, staging): Promise<StagedChats> => {
      const folder = workspace.directory ? chatsFolder(agent(), evalsWorkspaceDirectory(workspace)) : undefined
      return stageChats(folder, used, staging)
    },
    countNewPrompts: async (used): Promise<number> => {
      const folder = workspace.directory ? chatsFolder(agent(), evalsWorkspaceDirectory(workspace)) : undefined
      return (await stageChats(folder, used)).prompts
    },
  }
}
