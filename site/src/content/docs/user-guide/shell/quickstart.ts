import { Shell } from '@strands-agents/shell'

async function runCommand() {
  // --8<-- [start:run_command]
  const shell = await Shell.create({
    binds: [
      {
        source: '/my/project',
        destination: '/workspace',
        mode: 'copy',
      },
    ],
  })

  const result = await shell.run('grep -rn TODO /workspace')
  console.log(result.stdout)
  // --8<-- [end:run_command]
}

async function checkStatus() {
  // --8<-- [start:check_status]
  const shell = await Shell.create({
    binds: [
      {
        source: '/my/project',
        destination: '/workspace',
        mode: 'copy',
      },
    ],
  })
  const result = await shell.run('test -f /workspace/package.json')
  if (result.status === 0) {
    console.log('found package.json')
  }
  // --8<-- [end:check_status]
}

async function fileOperations() {
  // --8<-- [start:file_operations]
  const shell = await Shell.create({
    binds: [
      {
        source: '/my/project',
        destination: '/workspace',
        mode: 'copy',
      },
    ],
  })
  const enc = new TextEncoder()
  const dec = new TextDecoder()

  await shell.writeFile('/workspace/note.txt', enc.encode('hello'))
  const data = await shell.readFile('/workspace/note.txt')
  console.log(dec.decode(data))

  const entries = await shell.listFiles('/workspace')
  for (const entry of entries) {
    console.log(entry.name)
  }

  await shell.removeFile('/workspace/note.txt')
  // --8<-- [end:file_operations]
}
