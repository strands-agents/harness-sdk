import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { attachmentContent, filePathsFromPaste, loadAttachments } from '../../src/ui/chat/attachments.js'
import type { LoadedFile } from '../../src/agent/types.js'
import { ComposerMemory } from '../../src/ui/chat/composer-memory.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { splitArguments } from '../../src/terminal/arguments.js'
import { readableText } from '../../src/terminal/composer.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])

describe('chat attachments', () => {
  it('parses quoted, escaped, and Windows paths without invoking a shell', () => {
    expect(splitArguments(`one.png "two words.pdf" three\\ words.md 'four words.txt'`)).toEqual([
      'one.png',
      'two words.pdf',
      'three words.md',
      'four words.txt',
    ])
    expect(splitArguments(`"C:\\Users\\Jane Doe\\frog.png"`)).toEqual(['C:\\Users\\Jane Doe\\frog.png'])
    expect(splitArguments(`  '' "" one''two ""three  `)).toEqual(['', '', 'onetwo', 'three'])
    expect(() => splitArguments(`one "two`)).toThrow('Close the quoted value and try again.')
  })

  it.each([
    String.raw`\\server\share\frog.png`,
    String.raw`"\\server\share\frog.png"`,
    String.raw`'\\server\share\frog.png'`,
    String.raw`\\\\server\share\frog.png`,
  ])('preserves the network root in %s', (input) => {
    expect(splitArguments(input, 'win32')).toEqual([String.raw`\\server\share\frog.png`])
  })

  it('preserves quoted UNC spaces and existing quote, whitespace, and backslash escapes', () => {
    expect(splitArguments(String.raw`"\\server\shared folder\frog.png" one\ two \"three\" four\\five`)).toEqual([
      String.raw`\\server\shared folder\frog.png`,
      'one two',
      '"three"',
      String.raw`four\five`,
    ])
    expect(splitArguments(String.raw`"\\"`)).toEqual(['\\'])
    expect(splitArguments(String.raw`\\ `)).toEqual(['\\'])
  })

  it('unescapes any character after a backslash on macOS and Linux', () => {
    expect(splitArguments(String.raw`/tmp/frog\ \(1\)\ \&\ O\'Brien\ \[draft\].png /tmp/a\\b`, 'linux')).toEqual([
      "/tmp/frog (1) & O'Brien [draft].png",
      String.raw`/tmp/a\b`,
    ])
  })

  it('keeps a message within its limits, and counts a file that is dropped again once', () => {
    const file = (path: string, size = 1): LoadedFile => ({
      path,
      name: path,
      size,
      kind: 'document',
      content: { text: String(size) },
    })
    const composer = new ComposerMemory()
    composer.insertFiles([file('a'), file('b')])
    composer.insertFiles([file('a', 2)])
    const { input } = composer.editor
    expect(composer.filesIn(input)).toMatchObject([file('a', 2), file('b')])
    expect(() => composer.insertFiles(Array.from({ length: 9 }, (_, index) => file(`${index}`)))).toThrow(
      'at most 10 files'
    )
    expect(() => composer.insertFiles([file('c', 50 * 1024 * 1024)])).toThrow('50 MB')
    expect(composer.editor.input).toBe(input)
  })

  it('leaves ordinary pasted text alone', async () => {
    const root = await temporaryDirectory()

    await expect(filePathsFromPaste('please review this text', root)).resolves.toBeUndefined()
  })

  it('resolves relative attachments against the unmodified conversation workspace', async () => {
    const root = join(await temporaryDirectory(), 'team\u007fagent')
    await mkdir(root)
    const path = join(root, 'notes.txt')
    await writeFile(path, 'fixture notes')
    const controller = new ChatController(idleBackend(), { runtime: { cwd: root } })
    try {
      const cwd = controller.getSnapshot().runtime.cwd
      expect(cwd).toBe(root)
      await expect(filePathsFromPaste('notes.txt', cwd)).resolves.toEqual([path])
      await expect(loadAttachments(['notes.txt'], cwd)).resolves.toMatchObject([
        { path, content: { text: 'fixture notes' } },
      ])
    } finally {
      await controller.dispose()
    }
  })

  it('loads images, binary documents, and UTF-8 source files as model content', async () => {
    const root = await temporaryDirectory()
    const imagePath = join(root, 'frog.png')
    const documentPath = join(root, 'report.pdf')
    const sourcePath = join(root, 'agent.ts')
    await writeFile(imagePath, PNG)
    await writeFile(documentPath, new Uint8Array([4, 5]))
    await writeFile(sourcePath, 'export const frog = true\n')

    const attachments = await loadAttachments([imagePath, documentPath, sourcePath], root)

    expect(attachments.map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: 'frog.png', kind: 'image' },
      { name: 'report.pdf', kind: 'document' },
      { name: 'agent.ts', kind: 'document' },
    ])
    const composer = new ComposerMemory()
    composer.insertFiles(attachments)
    const text = composer.editor.input.trim()
    expect(attachmentContent({ text, attachments: composer.filesIn(text) })).toEqual([
      { text: '[Image #1]' },
      { image: { format: 'png', source: { bytes: PNG } } },
      { text: ' [report.pdf]' },
      { document: { name: 'report pdf', format: 'pdf', source: { bytes: new Uint8Array([4, 5]) } } },
      { text: ' [agent.ts]' },
      { text: '<file name="agent.ts">\nexport const frog = true\n\n</file>' },
    ])
  })

  it('sends an image in the format of its bytes, and refuses one that is no image', async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, 'frog.heic'), PNG)
    const [attachment] = await loadAttachments(['frog.heic'], root)
    expect(attachment).toMatchObject({ kind: 'image', content: { image: { format: 'png', source: { bytes: PNG } } } })
    await writeFile(join(root, 'frog.png'), 'text')
    await expect(loadAttachments(['frog.png'], root)).rejects.toThrow(
      'frog.png is not a PNG, JPEG, GIF, or WebP image.'
    )
  })

  it('gives an image a number that no image of an opened conversation has', async () => {
    const root = await temporaryDirectory()
    for (const name of ['a.png', 'b.png']) await writeFile(join(root, name), PNG)
    const composer = new ComposerMemory()
    composer.insertFiles(await loadAttachments(['a.png', 'b.png'], root), ['Compare [Image #1] and [Image #2]', 'Hi'])
    expect(readableText(composer.editor.input).trim()).toBe('[Image #3] [Image #4]')
  })

  it('rejects unsupported binary files explicitly', async () => {
    const root = await temporaryDirectory()
    const path = join(root, 'archive.zip')
    await writeFile(path, new Uint8Array([0xff, 0xfe, 0xfd]))

    await expect(loadAttachments([path], root)).rejects.toThrow(
      'Unsupported file type: archive.zip. Attach an image, document, or UTF-8 text file.'
    )
  })

  it.each(['constructor', '__proto__'])('loads a UTF-8 .%s file as a document', async (extension) => {
    const root = await temporaryDirectory()
    const path = join(root, `notes.${extension}`)
    await writeFile(path, 'ordinary UTF-8 notes')

    const [attachment] = await loadAttachments([path], root)

    expect(attachment).toMatchObject({
      kind: 'document',
      content: { text: 'ordinary UTF-8 notes' },
    })
  })

  it.skipIf(process.platform === 'win32')(
    'sanitizes draft labels while preserving the actual attachment path',
    async () => {
      const root = await temporaryDirectory()
      const path = join(root, 'frog\u001b]2;changed title\u0007\nphoto.png')
      await writeFile(path, PNG)

      const [attachment] = await loadAttachments([path], root)

      expect(attachment).toMatchObject({ path, name: 'frog photo.png', kind: 'image' })
    }
  )
})
