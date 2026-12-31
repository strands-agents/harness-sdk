import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createElement } from 'react'

import { type Instance } from '#ink'
import chalk from 'chalk'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ChatController, type ChatControllerApi } from '../../src/ui/chat/controller.js'
import { type ChatBackend, type ChatPermissionRequest } from '../../src/agent/types.js'
import * as attachmentFiles from '../../src/ui/chat/attachments.js'
import * as filePicker from '../../src/terminal/directory-picker.js'
import { ConversationManager } from '../../src/ui/chat/conversations.js'
import { sanitizeTerminalText } from '../../src/terminal/text.js'
import { ChatApp } from '../../src/ui/chat/screen.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'
import { render, ttyInput, ttyOutput } from '../fixtures/terminal.js'

const instances: Instance[] = []
const controllers: ChatControllerApi[] = []
const permissionRequest: ChatPermissionRequest = {
  id: 'new-request',
  toolName: 'shell',
  input: { command: 'dangerous operation' },
  action: 'dangerous operation',
  options: [
    { id: 'allow-once', label: 'Allow once', kind: 'allow_once' },
    { id: 'deny', label: 'Deny once', kind: 'reject_once' },
  ],
}

afterEach(async () => {
  for (const instance of instances.splice(0)) {
    instance.unmount()
    await instance.waitUntilExit()
  }
  await Promise.all(controllers.splice(0).map((controller) => controller.dispose()))
  vi.restoreAllMocks()
})

describe('/file', () => {
  it('attaches explicit paths and sends their content with the next prompt', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const path = join(root, 'frog notes.md')
    await writeFile(path, '# Frog notes')
    const { controller, input, frame, instance, stream } = await mount(root)

    input.write(`/file "${path}"`)
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await vi.waitFor(() => expect(frame()).toContain('[frog notes.md]'))

    input.write('Summarize this')
    await vi.waitFor(() => expect(frame()).toContain('Summarize this'))
    input.write('\r')

    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(stream.mock.calls[0]?.[0]).toEqual([
      { text: '[frog notes.md]' },
      { text: '<file name="frog notes.md">\n# Frog notes\n</file>' },
      { text: ' Summarize this' },
    ])
    expect(controller.getSnapshot().completedTurns[0]?.prompt).toBe('[frog notes.md] Summarize this')
  })

  it('treats a dragged or pasted file path as an attachment', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const path = join(root, 'frog.png')
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
    await writeFile(path, bytes)
    const { input, frame, stream } = await mount(root)

    input.write(`\u001b[200~"${path}"\u001b[201~`)
    await vi.waitFor(() => expect(frame()).toContain('[Image #1]'))
    input.write('\r')

    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(stream.mock.calls[0]?.[0]).toEqual([{ text: '[Image #1]' }, { image: { format: 'png', source: { bytes } } }])
  })

  it('attaches a terminal-escaped drop and keeps the text already typed', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const path = join(root, 'Screenshot at 4.10.34\u202fAM.txt')
    await writeFile(path, 'content')
    const { input, frame, instance, stream } = await mount(root)

    input.write('Describe this')
    await instance.waitUntilRenderFlush()
    input.write(`\u001b[200~${path.replaceAll(' ', '\\ ')}\u001b[201~`)
    await vi.waitFor(() => expect(frame()).toContain('✕'))
    input.write('\r')

    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(sentText(stream)).toMatch(/^Describe this \[.*AM\.txt\]<file name=".*AM\.txt">\ncontent\n<\/file>$/u)
  })

  it('sends a file at its place in the sentence, and again when the message comes back from the history', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    await writeFile(join(root, 'one.txt'), 'content')
    const { input, frame, instance, stream } = await mount(root)
    for (const key of ['fix  now [one.txt]', '\u0001', ...'\u0006'.repeat(4)]) {
      input.write(key)
      await instance.waitUntilRenderFlush()
    }
    input.write(`\u001b[200~${join(root, 'one.txt')}\u001b[201~`)
    await vi.waitFor(() => expect(frame()).toContain('✕'))
    input.write('\r')
    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    const sent = [
      { text: 'fix [one.txt]' },
      { text: '<file name="one.txt">\ncontent\n</file>' },
      // Typed by hand, so only text.
      { text: ' now [one.txt]' },
    ]
    expect(stream.mock.calls[0]?.[0]).toEqual(sent)

    await vi.waitFor(() => expect(frame()).toContain('Done.'))
    input.write('\u001b[A')
    await vi.waitFor(() => expect(frame()).toContain('✕'))
    input.write('\r')
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2))
    expect(stream.mock.calls[1]?.[0]).toEqual(sent)
  })

  it('gives a command the path of a dropped file, and keeps a message that cannot be sent with its file', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const path = join(root, 'one.txt')
    await writeFile(path, 'one')
    const { controller, input, frame, instance } = await mount(root)
    const submit = vi.spyOn(controller, 'submit')
    input.write('!cat ')
    await instance.waitUntilRenderFlush()
    input.write(`\u001b[200~${path}\u001b[201~`)
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await vi.waitFor(() => expect(submit).toHaveBeenLastCalledWith(`!cat ${path}`))
    controller.dismissPanel()

    await send(input, instance, '/file one.txt')
    await vi.waitFor(() => expect(frame()).toContain('✕'))
    input.write('\u0001')
    await instance.waitUntilRenderFlush()
    await send(input, instance, '!cat ')
    expect(submit).toHaveBeenCalledOnce()
    controller.dismissPanel()
    await vi.waitFor(() => expect(frame()).toContain('!cat [one.txt]'))
  })

  it('shows a PNG as colored blocks', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const image = new PNG({ width: 40, height: 20 })
    image.data.fill(255)
    await writeFile(join(root, 'white.png'), PNG.sync.write(image))
    const level = chalk.level
    chalk.level = 3
    try {
      const { input, frame, instance } = await mount(root)
      await send(input, instance, '/file white.png')
      await vi.waitFor(() => expect(frame()).toContain('▀'.repeat(20)), { timeout: 10_000 })
    } finally {
      chalk.level = level
    }
  })

  it('removes all files with /file clear, before or after their names', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    await writeFile(join(root, 'one.txt'), 'one')
    const { controller, input, frame, instance, stream } = await mount(root)
    for (const place of ['', '\u0001']) {
      await send(input, instance, '/file one.txt')
      await vi.waitFor(() => expect(frame()).toContain('one.txt'))
      input.write(place)
      await instance.waitUntilRenderFlush()
      await send(input, instance, '/file clear')
      await vi.waitFor(() => expect(frame()).not.toContain('one.txt'))
    }
    expect(controller.getSnapshot().panel).toBeUndefined()
    expect(stream).not.toHaveBeenCalled()
  })

  it('removes the file focused with Tab, or with Backspace after its marker', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    for (const name of ['one', 'two']) await writeFile(join(root, `${name}.txt`), name)
    const { input, frame, instance, stream } = await mount(root)
    await send(input, instance, '/file one.txt two.txt')
    await vi.waitFor(() => expect(frame()).toContain('two.txt'))

    for (const key of ['\t', '\u007f']) {
      input.write(key)
      await instance.waitUntilRenderFlush()
    }
    await vi.waitFor(() => expect(frame()).not.toContain('one.txt'))
    expect(frame()).toContain('two.txt')
    input.write('\u007f')
    await instance.waitUntilRenderFlush()
    input.write('\u007f')
    await vi.waitFor(() => expect(frame()).not.toContain('two.txt'))

    await send(input, instance, 'go')
    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(stream.mock.calls[0]?.[0]).toBe('go')
  })

  it('attaches a pasted file name only when the message box is empty', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    await writeFile(join(root, 'notes.txt'), 'notes')
    const { input, frame, instance } = await mount(root)
    input.write('rename ')
    await instance.waitUntilRenderFlush()
    input.write('\u001b[200~notes.txt\u001b[201~')
    await vi.waitFor(() => expect(frame()).toContain('rename notes.txt'))
    input.write(' to x')
    await vi.waitFor(() => expect(frame()).toContain('rename notes.txt to x'))
    expect(frame()).not.toContain('✕')

    input.write('\u0015')
    await instance.waitUntilRenderFlush()
    input.write('\u001b[200~notes.txt\u001b[201~')
    await vi.waitFor(() => expect(frame()).toMatch(/notes\.txt.*✕/u))
  })

  it('does not restore pending attachments after a message was sent', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    await writeFile(join(root, 'late.txt'), 'late')
    await writeFile(join(root, 'fresh.txt'), 'fresh')
    const { input, frame, instance, stream } = await mount(root)
    const gate = deferred<void>()
    const finished = deferred<void>()
    const load = attachmentFiles.loadAttachments
    vi.spyOn(attachmentFiles, 'loadAttachments').mockImplementation(async (paths, cwd) => {
      if (paths.includes('late.txt')) {
        await gate.promise
        try {
          return await load(paths, cwd)
        } finally {
          finished.resolve()
        }
      }
      return load(paths, cwd)
    })
    await send(input, instance, '/file late.txt')
    await send(input, instance, 'first')
    await send(input, instance, '/file fresh.txt')
    await vi.waitFor(() => expect(frame()).toContain('fresh.txt'))
    gate.resolve()
    await finished.promise
    await instance.waitUntilRenderFlush()
    await send(input, instance, 'second')

    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2))
    expect(stream.mock.calls.at(-1)?.[0]).toEqual([
      { text: '[fresh.txt]' },
      { text: '<file name="fresh.txt">\nfresh\n</file>' },
      { text: ' second' },
    ])
  })

  it('keeps both attachments when additions overlap', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    await writeFile(join(root, 'first.txt'), 'first')
    await writeFile(join(root, 'second.txt'), 'second')
    const { input, frame, instance, stream } = await mount(root)
    const gate = deferred<void>()
    const load = attachmentFiles.loadAttachments
    vi.spyOn(attachmentFiles, 'loadAttachments').mockImplementation(async (paths, cwd) => {
      if (paths.includes('first.txt')) await gate.promise
      return load(paths, cwd)
    })
    await send(input, instance, '/file first.txt')
    await send(input, instance, '/file second.txt')
    gate.resolve()
    await vi.waitFor(() => {
      expect(frame()).toContain('first.txt')
      expect(frame()).toContain('second.txt')
    })
    await send(input, instance, 'both')

    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(sentText(stream)).toMatch(/^\[first.txt\].*\nfirst\n.* \[second.txt\].*\nsecond\n.* both$/u)
  })

  it('adds a file to a message that has files and words, and sends a sentence about /file', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    for (const name of ['one', 'two', 'three']) await writeFile(join(root, `${name}.txt`), name)
    const { input, frame, instance, stream } = await mount(root)
    await send(input, instance, '/file one.txt')
    await vi.waitFor(() => expect(frame()).toMatch(/one\.txt.*✕/u))
    await send(input, instance, '/file two.txt')
    await vi.waitFor(() => expect(frame()).toMatch(/two\.txt.*✕/u))
    await send(input, instance, 'and /file three.txt')
    await vi.waitFor(() => expect(frame()).toMatch(/three\.txt.*✕/u))
    expect(stream).not.toHaveBeenCalled()
    await send(input, instance, 'what does /file missing.txt')

    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(sentText(stream)).toMatch(
      /^\[one.txt\].*\none\n.* \[two.txt\].*\ntwo\n.* and \[three.txt\].*\nthree\n.* what does \/file missing.txt$/u
    )
  })

  it('ignores a native picker result after the message was sent', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const { input, instance, stream } = await mount(root)
    const selection = deferred<string[]>()
    vi.spyOn(filePicker, 'canUseNativePicker').mockReturnValue(true)
    vi.spyOn(filePicker, 'chooseFiles').mockReturnValue(selection.promise)
    vi.spyOn(attachmentFiles, 'loadAttachments').mockResolvedValue([
      {
        path: join(root, 'late.txt'),
        name: 'late.txt',
        size: 4,
        kind: 'document',
        content: { text: 'late' },
      },
    ])
    await send(input, instance, '/file')
    await send(input, instance, 'first')
    selection.resolve([join(root, 'late.txt')])
    await instance.waitUntilRenderFlush()
    await send(input, instance, 'without files')

    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2))
    expect(stream.mock.calls[1]?.[0]).toBe('without files')
  })

  it('preserves paste, typing, and submit order while classifying a paste', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const { input, frame, instance, stream } = await mount(root)
    const gate = deferred<string[] | undefined>()
    vi.spyOn(attachmentFiles, 'filePathsFromPaste').mockReturnValueOnce(gate.promise)
    input.write('\u001b[200~hello\u001b[201~')
    await instance.waitUntilRenderFlush()
    input.write('world')
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await instance.waitUntilRenderFlush()
    gate.resolve(undefined)

    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(stream.mock.calls[0]?.[0]).toBe('helloworld')
    await instance.waitUntilRenderFlush()
    expect(frame()).not.toContain('hello▌')
  })

  it('cancels a pending paste immediately on Ctrl-C', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const { controller, input, instance, stream } = await mount(root)
    const gate = deferred<string[] | undefined>()
    vi.spyOn(attachmentFiles, 'filePathsFromPaste').mockReturnValueOnce(gate.promise)
    input.write('\u001b[200~late\u001b[201~')
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await instance.waitUntilRenderFlush()
    input.write('\u0003')
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe('closed'))
    gate.resolve(undefined)
    await instance.waitUntilExit()

    expect(stream).not.toHaveBeenCalled()
  })

  it('refreshes command suggestions before replaying a queued Enter', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const { controller, input, instance } = await mount(root)
    const submitted = vi.spyOn(controller, 'submit')
    const gate = deferred<string[] | undefined>()
    vi.spyOn(attachmentFiles, 'filePathsFromPaste').mockReturnValueOnce(gate.promise)
    input.write('/s')
    await instance.waitUntilRenderFlush()
    input.write('\u001b[200~ettings\u001b[201~')
    await vi.waitFor(() => expect(attachmentFiles.filePathsFromPaste).toHaveBeenCalledWith('ettings', root, false))
    input.write('\r')
    await instance.waitUntilRenderFlush()
    gate.resolve(undefined)

    await vi.waitFor(() => expect(submitted.mock.calls).toEqual([['/settings']]))
    expect(controller.getSnapshot().panel?.kind).toBe('settings')
  })

  it.each([false, true])('requires fresh input for an arriving permission (before paste settles=%s)', async (early) => {
    const root = await temporaryDirectory('strands-file-command-')
    let permissionListener!: (request: ChatPermissionRequest | undefined) => void
    const respondPermission = vi.fn(() => {
      permissionListener(undefined)
      return true
    })
    const { controller, input, instance, stream } = await mount(root, {
      watchPermissions(listener) {
        permissionListener = listener
        return () => {}
      },
      respondPermission,
    })
    const gate = deferred<string[] | undefined>()
    vi.spyOn(attachmentFiles, 'filePathsFromPaste').mockReturnValueOnce(gate.promise)
    input.write('\u001b[200~hello\u001b[201~')
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await instance.waitUntilRenderFlush()
    permissionListener(permissionRequest)
    await instance.waitUntilRenderFlush()
    if (early) {
      input.write('\r')
      await vi.waitFor(() => expect(respondPermission).toHaveBeenCalledOnce())
    }
    gate.resolve(undefined)
    await instance.waitUntilRenderFlush()

    expect(respondPermission).toHaveBeenCalledTimes(early ? 1 : 0)
    expect(stream).not.toHaveBeenCalled()
    if (!early) {
      expect(controller.getSnapshot().panel?.kind).toBe('permission')
      input.write('\r')
      await vi.waitFor(() => expect(respondPermission).toHaveBeenCalledOnce())
    }
  })

  it('does not replay a second Enter into a permission requested by the submitted turn', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    let permissionListener!: (request: ChatPermissionRequest | undefined) => void
    const completion = deferred<void>()
    const respondPermission = vi.fn(() => true)
    const { controller, input, instance } = await mount(root, {
      watchPermissions(listener) {
        permissionListener = listener
        return () => {}
      },
      respondPermission,
      async *stream() {
        permissionListener(permissionRequest)
        await completion.promise
        yield { type: 'textDelta', text: 'Done.' }
        return { stopReason: 'endTurn' }
      },
    })
    const gate = deferred<string[] | undefined>()
    vi.spyOn(attachmentFiles, 'filePathsFromPaste').mockReturnValueOnce(gate.promise)
    input.write('\u001b[200~hello\u001b[201~')
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await instance.waitUntilRenderFlush()
    gate.resolve(undefined)
    await vi.waitFor(() => expect(controller.getSnapshot().panel?.kind).toBe('permission'))
    await instance.waitUntilRenderFlush()

    expect(respondPermission).not.toHaveBeenCalled()
    // Sooner, this Enter could be the first one held down.
    await new Promise((resolve) => setTimeout(resolve, 750))
    input.write('\r')
    await vi.waitFor(() => expect(respondPermission).toHaveBeenCalledOnce())
    completion.resolve()
  })

  it('replays queued input against the panel opened by the preceding input', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const { controller, input, instance, stream } = await mount(root)
    const gate = deferred<string[] | undefined>()
    vi.spyOn(attachmentFiles, 'filePathsFromPaste').mockReturnValueOnce(gate.promise)
    input.write('\u001b[200~/settings\u001b[201~')
    await instance.waitUntilRenderFlush()
    for (const text of ['\r', '\u001b', '\u001b', 'after settings', '\r']) {
      input.write(text)
      await instance.waitUntilRenderFlush()
    }
    gate.resolve(undefined)

    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(stream.mock.calls[0]?.[0]).toBe('after settings')
    expect(controller.getSnapshot().panel).toBeUndefined()
  })

  it('does not send a pending paste to a fork that becomes active during classification', async () => {
    const root = await temporaryDirectory('strands-file-command-')
    const forkGate = deferred<ChatController>()
    const { controller, input, instance, stream } = await mount(root, {}, () => forkGate.promise)
    const forkStream = vi.fn<ChatBackend['stream']>(async function* () {
      yield { type: 'textDelta', text: 'Done.' }
      return { stopReason: 'endTurn' }
    })
    const forking = controller.submit('/fork')
    const gate = deferred<string[] | undefined>()
    vi.spyOn(attachmentFiles, 'filePathsFromPaste').mockReturnValueOnce(gate.promise)
    input.write('\u001b[200~hello\u001b[201~')
    await instance.waitUntilRenderFlush()
    input.write('\r')
    await instance.waitUntilRenderFlush()
    forkGate.resolve(
      new ChatController(idleBackend({ id: 'file-test', stream: forkStream }), {
        runtime: { cwd: root },
        settings: { animations: false },
      })
    )
    await forking
    await instance.waitUntilRenderFlush()
    gate.resolve(undefined)
    await instance.waitUntilRenderFlush()
    await instance.waitUntilRenderFlush()

    expect(stream).not.toHaveBeenCalled()
    expect(forkStream).not.toHaveBeenCalled()
    await send(input, instance, 'new conversation')
    await vi.waitFor(() => expect(forkStream).toHaveBeenCalledOnce())
    expect(forkStream.mock.calls[0]?.[0]).toBe('new conversation')
  })
})

function sentText(stream: ReturnType<typeof vi.fn<ChatBackend['stream']>>): string {
  return (stream.mock.calls[0]![0] as { text: string }[]).map(({ text }) => text).join('')
}

async function send(input: ReturnType<typeof ttyInput>, instance: Instance, text: string): Promise<void> {
  input.write(text)
  await instance.waitUntilRenderFlush()
  input.write('\r')
  await instance.waitUntilRenderFlush()
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

async function mount(
  cwd: string,
  backendOptions: Partial<ChatBackend> = {},
  fork?: () => Promise<ChatController>
): Promise<{
  controller: ChatControllerApi
  input: ReturnType<typeof ttyInput>
  frame: () => string
  instance: Instance
  stream: ReturnType<typeof vi.fn<ChatBackend['stream']>>
}> {
  const input = ttyInput()
  const output = ttyOutput(100, 24)
  let frame = ''
  output.on('data', (chunk: Buffer) => {
    frame = sanitizeTerminalText(chunk.toString())
  })
  const stream = vi.fn<ChatBackend['stream']>(async function* () {
    yield { type: 'textDelta', text: 'Done.' }
    return { stopReason: 'endTurn' }
  })
  const initial = new ChatController(
    idleBackend({
      id: 'file-test',
      stream,
      ...backendOptions,
    }),
    {
      runtime: { cwd },
      settings: { animations: false },
    }
  )
  const controller = fork ? new ConversationManager(initial, { fork }) : initial
  controllers.push(controller)
  const instance = render(createElement(ChatApp, { controller }), {
    stdin: input,
    stdout: output,
    stderr: ttyOutput(100, 24),
    exitOnCtrlC: false,
    interactive: true,
    debug: true,
    patchConsole: false,
  })
  instances.push(instance)
  await instance.waitUntilRenderFlush()
  return { controller, input, frame: () => frame, instance, stream }
}
