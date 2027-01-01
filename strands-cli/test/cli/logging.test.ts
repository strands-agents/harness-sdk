import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { createFileLogger, resolveLogConfig } from '../../src/logging.js'

describe('resolveLogConfig', () => {
  it('leaves logging off until it is opted into', () => {
    expect(resolveLogConfig({}).enabled).toBe(false)
    expect(resolveLogConfig({ STRANDS_CLI_LOG: '  ' }).enabled).toBe(false)
  })

  it('honors explicitly enabled logging with a custom file path and level', () => {
    const config = resolveLogConfig({
      STRANDS_CLI_LOG: 'on',
      STRANDS_CLI_LOG_FILE: '/tmp/custom.log',
      STRANDS_CLI_LOG_LEVEL: 'warn',
    })
    expect(config.enabled).toBe(true)
    expect(config.filePath).toBe('/tmp/custom.log')
    expect(config.level).toBe('warn')
  })
})

describe('createFileLogger', () => {
  it('writes level-filtered entries to the file, creating the directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'strands-log-'))
    const filePath = join(dir, 'nested', 'cli.log')
    try {
      const logger = createFileLogger(filePath, 'info')
      logger.debug('skipped')
      logger.info('hello', { a: 1 })
      logger.warn('careful')
      logger.error(new Error('boom'))

      const contents = await readFile(filePath, 'utf8')
      expect(contents).not.toContain('skipped')
      expect(contents).toContain('INFO')
      expect(contents).toContain('hello {"a":1}')
      expect(contents).toContain('WARN')
      expect(contents).toContain('ERROR')
      expect(contents).toContain('boom')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'preserves parent permissions and tightens a pre-existing log file',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'strands-log-'))
      const filePath = join(dir, 'strands', 'cli.log')
      try {
        await mkdir(dirname(filePath), { mode: 0o750 })
        await writeFile(filePath, 'old\n', { mode: 0o644 })
        await chmod(dirname(filePath), 0o750)
        await chmod(filePath, 0o644)
        createFileLogger(filePath).info('hello')
        expect((await stat(dirname(filePath))).mode & 0o777).toBe(0o750)
        expect((await stat(filePath)).mode & 0o777).toBe(0o600)
        expect(await readFile(filePath, 'utf8')).toContain('old')
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  )

  it('degrades to a no-op when the directory cannot be created', () => {
    const logger = createFileLogger('/dev/null/nope/cli.log')
    expect(() => logger.info('nothing throws')).not.toThrow()
  })
})
