import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  attachmentContent,
  filePathsFromPaste,
  loadAttachments,
  mergeAttachments,
} from '../../src/ui/chat/attachments.js'
import type { ChatAttachment } from '../../src/agent/types.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { splitArguments } from '../../src/terminal/arguments.js'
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

  it('merges attachments by path within the limits of one message', () => {
    const file = (path: string, size = 1): ChatAttachment => ({
      path,
      name: path,
      size,
      kind: 'document',
      content: { document: { name: path, format: 'txt', source: { text: String(size) } } },
    })
    const eleven = Array.from({ length: 11 }, (_, index) => file(`${index}`))

    expect(mergeAttachments([file('a'), file('b')], [file('a', 2), file('c')])).toEqual([
      file('a', 2),
      file('b'),
      file('c'),
    ])
    expect(() => mergeAttachments(eleven.slice(0, 6), eleven.slice(6))).toThrow('at most 10 files')
    expect(() => mergeAttachments([file('a', 30 * 1024 * 1024)], [file('b', 30 * 1024 * 1024)])).toThrow('50 MB')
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
        { path, content: { document: { source: { text: 'fixture notes' } } } },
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
    expect(attachmentContent('Review these', attachments)).toEqual([
      { text: 'Review these' },
      { image: { format: 'png', source: { bytes: PNG } } },
      { document: { name: 'report pdf', format: 'pdf', source: { bytes: new Uint8Array([4, 5]) } } },
      {
        document: {
          name: 'agent ts',
          format: 'txt',
          source: { text: 'export const frog = true\n' },
          context: 'Original filename: agent.ts',
        },
      },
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
      content: { document: { format: 'txt', source: { text: 'ordinary UTF-8 notes' } } },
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
