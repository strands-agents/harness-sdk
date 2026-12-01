import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isRecord } from '../../../values.js'

const RECIPE_FILE = 'auto-optimize.json'
const VERSION = 1

/** The parts of a run that the developer can leave to the agent that makes the experiment. */
export const AUTO_OPTIMIZE_PARTS = ['knobs', 'objective', 'constraints', 'budget'] as const

export type AutoOptimizePart = (typeof AUTO_OPTIMIZE_PARTS)[number]

/** What the developer approved in the chat for every automatic optimization: the flags of `optimize run`. */
export interface AutoOptimizeRecipe {
  readonly version: typeof VERSION
  readonly flags: readonly string[]
  /** The parts that the agent decides for each run; the flags hold none of them. */
  readonly decide?: readonly AutoOptimizePart[]
  readonly approvedAt: string
}

interface RecipeWrite {
  /** Throws with the reason when the optimizer would not take the flags. */
  readonly validate: (flags: readonly string[]) => void
  readonly now?: () => Date
  readonly decide?: readonly AutoOptimizePart[]
}

const PART_FLAGS: Readonly<Record<AutoOptimizePart, readonly string[]>> = {
  knobs: ['--tune', '--no-tune-instructions', '--tune-instructions'],
  objective: ['--objective', '--pareto'],
  constraints: ['--constraint'],
  budget: [
    '--max-iterations',
    '--proposals-per-iteration',
    '--runs-per-candidate',
    '--n-finalists',
    '--max-workers',
    '--max-rollouts',
    '--rerun-passes',
  ],
}

const VALUE_FREE: readonly string[] = ['--pareto', '--no-tune-instructions', '--tune-instructions']

const partOf = (flag: string): AutoOptimizePart | undefined =>
  AUTO_OPTIMIZE_PARTS.find((part) => PART_FLAGS[part].includes(flag))

/** The names of the flags, each with the value it takes, so a value is never read as a flag. */
const flagNames = (flags: readonly string[]): string[] => {
  const names: string[] = []
  for (let index = 0; index < flags.length; index++) {
    const [name, inline] = flags[index]!.split(/=(.*)/su)
    if (!name!.startsWith('--')) throw new Error(`${flags[index]} is not a flag.`)
    names.push(name!)
    if (inline === undefined && !VALUE_FREE.includes(name!)) index++
  }
  return names
}

/** A fixed flag of a part that the agent decides would be overridden on every run, so it is refused. */
const checkFixedFlags = (flags: readonly string[], decide: readonly AutoOptimizePart[]): void => {
  for (const name of flagNames(flags)) {
    const part = partOf(name)
    if (part && decide.includes(part))
      throw new Error(`${name} sets the ${part}, which the agent decides for each run. Leave it out of the flags.`)
  }
}

/** The flags that the agent chose for a run, when each one sets a part that it decides. */
export const autoOptimizeDecidedFlags = (
  flags: readonly string[],
  decide: readonly AutoOptimizePart[]
): readonly string[] => {
  for (const name of flagNames(flags)) {
    const part = partOf(name)
    if (!part) throw new Error(`The agent cannot set ${name}.`)
    if (!decide.includes(part)) throw new Error(`${name} sets the ${part}, which the recipe fixes.`)
  }
  return flags
}

const isDecide = (value: unknown): value is readonly AutoOptimizePart[] =>
  Array.isArray(value) &&
  value.every((part) => AUTO_OPTIMIZE_PARTS.includes(part as AutoOptimizePart)) &&
  new Set(value).size === value.length

/** The recipe sits in the strands-dev folder of the workspace, where the developer can read and commit it. */
export const autoOptimizeRecipeFile = (workspaceDirectory: string): string => join(workspaceDirectory, RECIPE_FILE)

const isRecipe = (value: unknown): value is AutoOptimizeRecipe =>
  isRecord(value) &&
  value.version === VERSION &&
  Array.isArray(value.flags) &&
  value.flags.every((flag) => typeof flag === 'string') &&
  (value.decide === undefined || isDecide(value.decide)) &&
  typeof value.approvedAt === 'string'

/** A missing or unreadable recipe reads as none, so the run takes the defaults of its plan. */
export const readAutoOptimizeRecipe = async (workspaceDirectory: string): Promise<AutoOptimizeRecipe | undefined> => {
  try {
    const saved: unknown = JSON.parse(await readFile(autoOptimizeRecipeFile(workspaceDirectory), 'utf8'))
    return isRecipe(saved) ? saved : undefined
  } catch {
    return undefined
  }
}

export const writeAutoOptimizeRecipe = async (
  workspaceDirectory: string,
  flags: readonly string[],
  { validate, now = (): Date => new Date(), decide = [] }: RecipeWrite
): Promise<AutoOptimizeRecipe> => {
  validate(flags)
  checkFixedFlags(flags, decide)
  const recipe: AutoOptimizeRecipe = {
    version: VERSION,
    flags: [...flags],
    ...(decide.length > 0 ? { decide: [...decide] } : {}),
    approvedAt: now().toISOString(),
  }
  const file = autoOptimizeRecipeFile(workspaceDirectory)
  await mkdir(workspaceDirectory, { recursive: true })
  await writeFile(`${file}.tmp`, `${JSON.stringify(recipe, null, 2)}\n`)
  await rename(`${file}.tmp`, file)
  return recipe
}
