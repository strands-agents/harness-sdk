import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DocumentBlock, ImageBlock } from '@strands-agents/sdk'
import type { Agent, Tool, ToolContext } from '@strands-agents/sdk'

import { createHarness } from '../../src/agent.js'
import { edit, makeRead, read, write } from '../../src/tools/file-tools.js'

let agent: Agent
let dir: string

function ctx(): ToolContext {
  return { agent } as unknown as ToolContext
}

beforeEach(async () => {
  agent = await createHarness({ skills: false })
  dir = mkdtempSync(join(tmpdir(), 'strands-tools-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('read/write/edit', () => {
  it('writes then reads with numbered lines', async () => {
    const path = join(dir, 'f.txt')
    await write.invoke({ path, content: 'alpha\nbeta\n' }, ctx())
    const out = (await read.invoke({ path }, ctx())) as string
    expect(out).toContain('     1\talpha')
    expect(out).toContain('     2\tbeta')
  })

  it('pages with offset and limit', async () => {
    const path = join(dir, 'f.txt')
    const content = Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n')
    await write.invoke({ path, content }, ctx())
    const out = (await read.invoke({ path, offset: 3, limit: 2 }, ctx())) as string
    expect(out).toContain('     3\tline3')
    expect(out).toContain('     4\tline4')
    expect(out).not.toContain('line5')
    expect(out).toContain('Showing lines 3-4 of 10')
  })

  it('does not count a trailing newline as an extra line', async () => {
    const path = join(dir, 'f.txt')
    const content = Array.from({ length: 71 }, (_, i) => `line${i + 1}`).join('\n') + '\n'
    expect(await write.invoke({ path, content }, ctx())).toBe(`Wrote 71 lines to ${path}.`)
    expect((await read.invoke({ path }, ctx())) as string).toMatch(/\n {4}71\tline71$/)
    expect(await read.invoke({ path, limit: 1 }, ctx())).toContain('Showing lines 1-1 of 71')
    expect(await read.invoke({ path, offset: 72 }, ctx())).toBe('[File has 71 lines; offset 72 is past the end.]')
  })

  it('fits a 2000-line file in the default limit', async () => {
    const path = join(dir, 'f.txt')
    await write.invoke({ path, content: 'x\n'.repeat(2000) }, ctx())
    const out = (await read.invoke({ path }, ctx())) as string
    expect(out).not.toContain('Showing lines')
    expect(out).toMatch(/\n {2}2000\tx$/)
  })

  it('keeps genuine blank lines', async () => {
    const path = join(dir, 'f.txt')
    await write.invoke({ path, content: 'a\n\nb\n\n' }, ctx())
    expect(await read.invoke({ path }, ctx())).toBe('     1\ta\n     2\t\n     3\tb\n     4\t')
  })

  it.each([
    ['', 0],
    ['a', 1],
    ['a\n', 1],
    ['\n', 1],
    ['a\nb', 2],
    ['a\n\n', 2],
    ['a\r\nb\r\n', 2],
  ])('reports the line count of %j as %i without altering bytes', async (content, expected) => {
    const path = join(dir, 'f.txt')
    expect(await write.invoke({ path, content }, ctx())).toBe(`Wrote ${expected} lines to ${path}.`)
    expect(readFileSync(path, 'utf8')).toBe(content)
  })

  it('reports an empty file', async () => {
    const path = join(dir, 'f.txt')
    await write.invoke({ path, content: '' }, ctx())
    expect(await read.invoke({ path }, ctx())).toBe(`[File ${path} is empty.]`)
  })

  it('edits a unique occurrence', async () => {
    const path = join(dir, 'f.txt')
    await write.invoke({ path, content: 'one\ntwo\nthree\n' }, ctx())
    await edit.invoke({ path, old_str: 'two', new_str: 'TWO' }, ctx())
    const out = (await read.invoke({ path }, ctx())) as string
    expect(out).toContain('     2\tTWO')
  })

  it('rejects an edit whose old_str is missing', async () => {
    const path = join(dir, 'f.txt')
    await write.invoke({ path, content: 'hello\n' }, ctx())
    await expect(edit.invoke({ path, old_str: 'missing', new_str: 'x' }, ctx())).rejects.toThrow(
      'did not appear verbatim'
    )
  })

  it('rejects an edit whose old_str is not unique', async () => {
    const path = join(dir, 'f.txt')
    await write.invoke({ path, content: 'dup\ndup\n' }, ctx())
    await expect(edit.invoke({ path, old_str: 'dup', new_str: 'x' }, ctx())).rejects.toThrow('appears 2 times')
  })

  it.each(['$$', '$&', '$`', "$'", '$1', "$$ $& $` $' $1"])(
    'inserts new_str literally without expanding %s',
    async (replacement) => {
      const path = join(dir, 'script.sh')
      await write.invoke({ path, content: 'echo PID\n' }, ctx())
      await edit.invoke({ path, old_str: 'PID', new_str: replacement }, ctx())
      expect(readFileSync(path, 'utf8')).toBe(`echo ${replacement}\n`)
    }
  )

  it('handles regex metacharacters, multiline, backslashes, and unicode literally in edit', async () => {
    const path = join(dir, 'unicode.txt')
    await write.invoke({ path, content: 'line1 [a-z]+ (foo)\nline2 café 🚀\n' }, ctx())
    await edit.invoke({ path, old_str: '[a-z]+ (foo)\nline2 café', new_str: '$$1 .* \\n\nline2 日本語' }, ctx())
    expect(readFileSync(path, 'utf8')).toBe('line1 $$1 .* \\n\nline2 日本語 🚀\n')
  })

  it('rejects an empty old_str and leaves the file untouched', async () => {
    const path = join(dir, 'empty-old.txt')
    await write.invoke({ path, content: 'hello\n' }, ctx())
    await expect(edit.invoke({ path, old_str: '', new_str: 'x' }, ctx())).rejects.toThrow('old_str must not be empty')
    expect(readFileSync(path, 'utf8')).toBe('hello\n')
  })

  it('deletes the matched text when new_str is empty', async () => {
    const path = join(dir, 'empty-new.txt')
    await write.invoke({ path, content: 'keep\nremove-me\nkeep\n' }, ctx())
    await edit.invoke({ path, old_str: 'remove-me\n', new_str: '' }, ctx())
    expect(readFileSync(path, 'utf8')).toBe('keep\nkeep\n')
  })

  it('replaces content at the beginning and end of a file', async () => {
    const path = join(dir, 'bounds.txt')
    await write.invoke({ path, content: 'START middle END' }, ctx())
    await edit.invoke({ path, old_str: 'START', new_str: '$$HEAD' }, ctx())
    expect(readFileSync(path, 'utf8')).toBe('$$HEAD middle END')
    await edit.invoke({ path, old_str: 'END', new_str: "$&TAIL$'" }, ctx())
    expect(readFileSync(path, 'utf8')).toBe("$$HEAD middle $&TAIL$'")
  })

  it('preserves CRLF line endings during literal replacement', async () => {
    const path = join(dir, 'crlf.txt')
    await write.invoke({ path, content: 'first\r\ntarget\r\nlast\r\n' }, ctx())
    await edit.invoke({ path, old_str: 'target', new_str: '$$\\r\\n$&' }, ctx())
    expect(readFileSync(path, 'utf8')).toBe('first\r\n$$\\r\\n$&\r\nlast\r\n')
  })

  // https://github.com/strands-agents/harness-sdk/issues/5790
  it('matches LF across CRLF and preserves line endings outside the edit', async () => {
    const path = join(dir, 'mixed.txt')
    writeFileSync(path, 'head\none\r\ntwo\r\ntail\n')
    await edit.invoke({ path, old_str: 'one\ntwo', new_str: 'ONE\nTWO' }, ctx())
    expect(readFileSync(path, 'utf8')).toBe('head\nONE\r\nTWO\r\ntail\n')
  })

  it('uses the preceding line ending when expanding an unterminated last line', async () => {
    const path = join(dir, 'crlf.txt')
    writeFileSync(path, 'head\r\nlast')
    await edit.invoke({ path, old_str: 'last', new_str: 'one\ntwo' }, ctx())
    expect(readFileSync(path, 'utf8')).toBe('head\r\none\r\ntwo')
  })

  it('rejects a match repeated with different line endings without editing either copy', async () => {
    const path = join(dir, 'mixed.txt')
    const content = 'one\r\ntwo\r\none\ntwo\n'
    writeFileSync(path, content)
    await expect(edit.invoke({ path, old_str: 'one\ntwo', new_str: 'x' }, ctx())).rejects.toThrow('appears 2 times')
    expect(readFileSync(path, 'utf8')).toBe(content)
  })

  it('returns an ImageBlock for an image extension', async () => {
    const path = join(dir, 'pic.png')
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    writeFileSync(path, bytes)
    const out = await read.invoke({ path }, ctx())
    expect(out).toBeInstanceOf(ImageBlock)
    const image = out as ImageBlock
    expect(image.format).toBe('png')
    const imageSource = image.source as { type: string; bytes: Uint8Array }
    expect(imageSource.type).toBe('imageSourceBytes')
    expect(new Uint8Array(imageSource.bytes)).toEqual(bytes)
  })

  it('maps a jpg extension to the jpeg format', async () => {
    const path = join(dir, 'photo.JPG')
    writeFileSync(path, new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))
    const out = await read.invoke({ path }, ctx())
    expect((out as ImageBlock).format).toBe('jpeg')
  })

  it.each([
    ['a.gif', [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 'gif'],
    ['a.gif', [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], 'gif'],
    ['a.webp', [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38], 'webp'],
    ['photo.jpg', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'png'],
    ['shot.png', [0xff, 0xd8, 0xff, 0xe0], 'jpeg'],
  ])('image format follows the bytes, not the extension (%s)', async (name, bytes, expected) => {
    const path = join(dir, name)
    writeFileSync(path, new Uint8Array(bytes))
    const out = await read.invoke({ path }, ctx())
    expect((out as ImageBlock).format).toBe(expected)
  })

  it.each([
    ['plain text', new Uint8Array([0x74, 0x68, 0x69, 0x73, 0x20, 0x69, 0x73, 0x20, 0x74, 0x65, 0x78, 0x74, 0x0a])],
    ['empty', new Uint8Array([])],
    ['truncated png signature', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x58])],
    ['riff but not webp', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])],
  ])('rejects non-image bytes under an image extension (%s)', async (_label, bytes) => {
    const path = join(dir, 'notes.png')
    writeFileSync(path, bytes)
    const message = `.png extension but its ${bytes.length} bytes are not`
    await expect(read.invoke({ path }, ctx())).rejects.toThrow(message)
    await expect(makeRead({ media: false }).invoke({ path }, ctx())).rejects.toThrow(message)
  })

  it('surfaces a non-image as an error tool result, never a success image block', async () => {
    const path = join(dir, 'notes.png')
    writeFileSync(path, 'this is plain text\n')
    const result = await agent.tool.read!.invoke({ path }, { recordDirectToolCall: false })
    expect(result.status).toBe('error')
    expect(result.content).toHaveLength(1)
    expect((result.content[0] as { text?: string }).text).toContain('19 bytes are not a png, jpeg, gif, or webp image')
  })

  it('returns a DocumentBlock with a sanitized name for a binary document', async () => {
    const path = join(dir, 'my report_v2.pdf')
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])
    writeFileSync(path, bytes)
    const out = await read.invoke({ path }, ctx())
    expect(out).toBeInstanceOf(DocumentBlock)
    const document = out as DocumentBlock
    expect(document.format).toBe('pdf')
    expect(document.name).toBe('my report v2 pdf')
    const documentSource = document.source as { type: string; bytes: Uint8Array }
    expect(documentSource.type).toBe('documentSourceBytes')
    expect(new Uint8Array(documentSource.bytes)).toEqual(bytes)
  })

  it('keeps text document formats on the numbered-lines path', async () => {
    const path = join(dir, 'data.csv')
    await write.invoke({ path, content: 'a,b\n1,2\n' }, ctx())
    const out = (await read.invoke({ path }, ctx())) as string
    expect(out).toContain('     1\ta,b')
  })

  it('rejects a relative path', async () => {
    await expect(read.invoke({ path: 'relative/path' }, ctx())).rejects.toThrow('not absolute')
  })

  it('rejects path traversal', async () => {
    await expect(read.invoke({ path: '/tmp/../etc/passwd' }, ctx())).rejects.toThrow('path traversal')
  })

  it('accepts Windows drive-letter paths as absolute', async () => {
    const written: string[] = []
    const sandbox = { writeText: async (path: string) => void written.push(path) }
    const winCtx = { agent: { sandbox } } as unknown as ToolContext
    await write.invoke({ path: 'C:\\Users\\me\\novel.json', content: '{}' }, winCtx)
    await write.invoke({ path: 'C:/Users/me/novel.json', content: '{}' }, winCtx)
    await write.invoke({ path: '\\\\server\\share\\novel.json', content: '{}' }, winCtx)
    expect(written).toEqual(['C:\\Users\\me\\novel.json', 'C:/Users/me/novel.json', '\\\\server\\share\\novel.json'])
    // Drive-relative (`C:foo`) is not absolute on either platform.
    await expect(write.invoke({ path: 'C:novel.json', content: '' }, winCtx)).rejects.toThrow('not absolute')
    await expect(write.invoke({ path: 'C:\\Users\\..\\secret', content: '' }, winCtx)).rejects.toThrow('path traversal')
  })
})

describe('read media capability', () => {
  it('returns media for a capable model', async () => {
    const path = join(dir, 'shot.png')
    writeFileSync(path, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    const out = await read.invoke({ path }, ctx())
    expect(out).toBeInstanceOf(ImageBlock)
  })

  it('describes an image in text when media is off', async () => {
    const path = join(dir, 'shot.png')
    writeFileSync(path, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    const out = await makeRead({ media: false }).invoke({ path }, ctx())
    expect(typeof out).toBe('string')
    expect(out).toContain(path)
    expect(out).toContain('png')
    expect(out).toContain('cannot view')
  })

  // https://github.com/strands-agents/harness-sdk/issues/5556
  it('defaults to a text placeholder for Bedrock Grok', async () => {
    agent = await createHarness({ model: 'bedrock/global.xai.grok-4.7', skills: false })
    const path = join(dir, 'shot.png')
    writeFileSync(path, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    const readTool = agent.tools.find((tool) => tool.name === 'read') as Tool
    expect(await readTool.invoke({ path }, ctx())).toContain('cannot view')
  })

  it('describes a document in text when media is off', async () => {
    const path = join(dir, 'spec.pdf')
    writeFileSync(path, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]))
    const out = await makeRead({ media: false }).invoke({ path }, ctx())
    expect(typeof out).toBe('string')
    expect(out).toContain('pdf')
  })

  it('leaves text reads untouched when media is off', async () => {
    const path = join(dir, 'f.txt')
    await write.invoke({ path, content: 'alpha\nbeta\n' }, ctx())
    const out = await makeRead({ media: false }).invoke({ path }, ctx())
    expect(out).toContain('     1\talpha')
  })
})
