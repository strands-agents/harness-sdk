import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isRecord } from '../../../values.js'

const RECIPE_FILE = 'auto-optimize.json'
const VERSION = 1

/** What the developer approved in the chat for every automatic optimization: the flags of `optimize run`. */
export interface AutoOptimizeRecipe {
  readonly version: typeof VERSION
  readonly flags: readonly string[]
  readonly approvedAt: string
}

interface RecipeWrite {
  /** Throws with the reason when the optimizer would not take the flags. */
  readonly validate: (flags: readonly string[]) => void
  readonly now?: () => Date
}

/** The recipe sits in the strands-dev folder of the workspace, where the developer can read and commit it. */
export const autoOptimizeRecipeFile = (workspaceDirectory: string): string => join(workspaceDirectory, RECIPE_FILE)

const isRecipe = (value: unknown): value is AutoOptimizeRecipe =>
  isRecord(value) &&
  value.version === VERSION &&
  Array.isArray(value.flags) &&
  value.flags.every((flag) => typeof flag === 'string') &&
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
  { validate, now = (): Date => new Date() }: RecipeWrite
): Promise<AutoOptimizeRecipe> => {
  validate(flags)
  const recipe: AutoOptimizeRecipe = { version: VERSION, flags: [...flags], approvedAt: now().toISOString() }
  const file = autoOptimizeRecipeFile(workspaceDirectory)
  await mkdir(workspaceDirectory, { recursive: true })
  await writeFile(`${file}.tmp`, `${JSON.stringify(recipe, null, 2)}\n`)
  await rename(`${file}.tmp`, file)
  return recipe
}
