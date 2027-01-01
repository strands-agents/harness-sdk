#!/usr/bin/env node

import { promises as fs } from 'node:fs'
import { setTimeout } from 'node:timers/promises'

import { FileSessionRuntime } from '../../src/session/sessions.js'

const [directory, sessionId, method, name] = process.argv.slice(2)
const sessions = new FileSessionRuntime({ sessionId, sessionDirectory: directory }, directory, { workspace: directory })

// Holds the saved names between the read and the write, so that the other process can read them too.
const { readFile } = fs
fs.readFile = async (...args) => {
  const contents = await readFile(...args)
  await setTimeout(300)
  return contents
}

process.stdout.write('ready\n')
await new Promise((resolve) => process.stdin.once('data', resolve))
await sessions[method](name)
process.exit(0)
