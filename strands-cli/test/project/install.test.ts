import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installAgentProject } from '../../src/project/install.js'
import * as archive from '../../src/project/archive.js'
import * as exporter from '../../src/project/export.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

afterEach(() => vi.restoreAllMocks())

describe('shared agent project installation', () => {
  it('shouldUseTheSourceExporterWhenInstallingACandidate', async () => {
    const root = await temporaryDirectory()
    const source = join(root, 'source')
    await mkdir(source)
    await writeFile(join(source, 'package.json'), '{"type":"module"}')
    await writeFile(join(source, 'agent.ts'), 'export const agent = {}')
    const sourceProject = { root: source, entrypoint: join(source, 'agent.ts'), language: 'typescript' as const }
    const exportProject = vi.spyOn(exporter, 'exportSourceProject')
    const install = vi.spyOn(archive, 'prepareWorkspaceDependencies').mockResolvedValue()

    const project = await installAgentProject({
      destination: join(root, 'candidate'),
      source: sourceProject,
      name: 'candidate',
      privatePaths: [],
    })

    expect(exportProject).toHaveBeenCalledWith(sourceProject, 'candidate', 'typescript', [], project.root, 'directory')
    expect(install).toHaveBeenCalledExactlyOnceWith(project.root, 'typescript')
  })
})
