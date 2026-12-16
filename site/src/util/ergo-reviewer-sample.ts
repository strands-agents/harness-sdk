import { existsSync } from 'node:fs'
import { join } from 'node:path'

const samplePath = 'rust/05-technical-use-cases/ergo-pr-reviewer'

export const ergoReviewerGitHubUrl = `https://github.com/strands-agents/samples/tree/main/${samplePath}`

export const ergoReviewerFiles = [
  'Cargo.lock',
  'Cargo.toml',
  'README.md',
  'review-prompt.md',
  'src/main.rs',
  'src/repository.rs',
  'src/verification.rs',
]

export function getErgoReviewerSample() {
  const samplesRoot = process.env.SAMPLES_SOURCE_DIR
  if (!samplesRoot) return undefined

  const projectDirectory = join(samplesRoot, samplePath)
  return existsSync(join(projectDirectory, 'Cargo.toml')) ? { samplesRoot, projectDirectory } : undefined
}
