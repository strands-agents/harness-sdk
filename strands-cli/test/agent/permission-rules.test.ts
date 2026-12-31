import { mkdir, realpath, symlink } from 'node:fs/promises'
import { dirname, join, parse, relative, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { permissionRuleDecision, permissionScopes } from '../../src/agent/permission-rules.js'

import { temporaryDirectory } from '../fixtures/tempdir.js'

describe('permission scopes', () => {
  it('offers shell word prefixes only for a single plain command', () => {
    expect(permissionScopes('shell', { command: 'npm run test -- --watch' }, '/w')).toEqual([
      { rule: 'shell(npm run test -- --watch)', label: 'npm run test -- --watch' },
      { rule: 'shell(npm run test *)', label: 'npm run test *' },
      { rule: 'shell(npm run *)', label: 'npm run *' },
      { rule: 'shell(npm *)', label: 'npm *' },
      { rule: 'shell', label: '* any command' },
    ])
    for (const command of ['git status && rm -rf build', 'echo $(whoami)', 'echo hi > ~/.bashrc']) {
      expect(permissionScopes('shell', { command }, '/w').map((scope) => scope.rule)).toEqual([
        `shell(${command})`,
        'shell',
      ])
    }
  })

  it('offers parent directories up to the workspace, saved as absolute paths', async () => {
    const workspace = await temporaryWorkspace()
    const path = join(workspace, 'src', 'tui', 'view', 'app.tsx')
    expect(permissionScopes('write', { path }, workspace)).toEqual([
      { rule: `write(${path})`, label: join('src', 'tui', 'view', 'app.tsx') },
      { rule: `write(${join(workspace, 'src', 'tui', 'view', '*')})`, label: join('src', 'tui', 'view', '*') },
      { rule: `write(${join(workspace, 'src', 'tui', '*')})`, label: join('src', 'tui', '*') },
      { rule: `write(${join(workspace, 'src', '*')})`, label: join('src', '*') },
      { rule: `write(${join(workspace, '*')})`, label: `.${sep}* this project` },
      { rule: 'write', label: '* any file' },
    ])
  })

  it('offers URL path prefixes down to the host', () => {
    expect(permissionScopes('web_fetch', { url: 'https://docs.example.com/a/b' }, '/w')).toEqual([
      { rule: 'web_fetch(https://docs.example.com/a/b)', label: 'https://docs.example.com/a/b' },
      { rule: 'web_fetch(docs.example.com/a/*)', label: 'docs.example.com/a/*' },
      { rule: 'web_fetch(docs.example.com/*)', label: 'docs.example.com/*' },
      { rule: 'web_fetch', label: '* any URL' },
    ])
  })

  it('offers only the whole tool when it has no specific action', () => {
    expect(permissionScopes('mcp_search', { query: 'x' }, '/w')).toEqual([{ rule: 'mcp_search', label: '* any call' }])
  })
})

describe('permission rule decisions', () => {
  const decide = (toolName: string, input: Record<string, string>, allow: string[], deny: string[] = []) =>
    permissionRuleDecision(toolName, input, { allow, deny }, '/w')

  it('allows a compound command only when every part is covered', () => {
    expect(decide('shell', { command: 'git status && npm test' }, ['shell(git *)', 'shell(npm test)'])).toBe('allow')
    expect(decide('shell', { command: 'git status && rm -rf /' }, ['shell(git *)'])).toBeUndefined()
    expect(decide('shell', { command: 'git log $(rm -rf /)' }, ['shell(git *)'])).toBeUndefined()
    expect(decide('shell', { command: 'git log > out.txt' }, ['shell(git *)'])).toBeUndefined()
  })

  it('denies a command when any part matches a deny rule, ahead of allow rules', () => {
    expect(decide('shell', { command: 'ls; rm -rf build' }, ['shell'], ['shell(rm *)'])).toBe('deny')
    expect(decide('shell', { command: 'echo "rm -rf build"' }, ['shell'], ['shell(rm *)'])).toBe('allow')
  })

  it('denies a program by its path too, but allows it only as the rule names it', () => {
    for (const command of ['/bin/rm -rf x', 'ls && ./tools/rm x', '"/usr/bin/rm" x']) {
      expect(decide('shell', { command }, ['shell'], ['shell(rm *)']), command).toBe('deny')
      expect(decide('shell', { command }, ['shell(rm *)']), command).toBeUndefined()
    }
    expect(decide('shell', { command: 'rm x' }, ['shell'], ['shell(/bin/rm *)'])).toBe('allow')
    expect(decide('shell', { command: 'cat /bin/rm' }, ['shell'], ['shell(rm *)'])).toBe('allow')
  })

  it('denies quoted, escaped, prefixed and grouped forms of a denied command', () => {
    const commands = [
      'rm -rf x',
      'ls && rm -rf x',
      "'rm' -rf x",
      'FOO=1 rm -rf x',
      'FOO+=1 a[0]=1 rm -rf x',
      '(rm -rf x)',
      '(cd build && rm)',
      '{ rm -rf x; }',
      '! rm -rf x',
      'if true; then rm -rf x; fi',
      'time rm -rf x',
      '>/dev/null rm -rf x',
      '2> /dev/null rm -rf x',
    ]
    // PowerShell reads `\rm` as a path and has no line continuation by backslash.
    if (process.platform !== 'win32') commands.push('\\rm -rf x', 'cd build && \\\n  rm -rf x', 'r\\\nm -rf x')
    for (const command of commands) {
      expect(decide('shell', { command }, ['shell'], ['shell(rm *)']), command).toBe('deny')
    }
    expect(decide('shell', { command: 'rm "-rf" x' }, ['shell'], ['shell("rm" -rf x)'])).toBe('deny')
    for (const command of ['( rm -rf x )', '(rm -rf x) >out', '(cd build && rm -rf x)', 'rm -rf x 2> /dev/null']) {
      expect(decide('shell', { command }, ['shell'], ['shell(rm -rf x)']), command).toBe('deny')
    }
    expect(decide('shell', { command: 'FOO=1 ls' }, ['shell'], ['shell(rm *)'])).toBe('allow')
  })

  it('still matches deny rules that start with an assignment, keyword or parenthesis', () => {
    const deny = ['shell(AWS_PROFILE=prod aws *)', 'shell(! grep *)', 'shell(git log --format=(%h) *)']
    for (const command of ['AWS_PROFILE=prod aws s3 rb s3://b', '! grep -q foo f', 'git log --format=(%h) x']) {
      expect(decide('shell', { command }, ['shell'], deny), command).toBe('deny')
    }
  })

  it('does not let allow rules cover a command a deny rule cannot inspect', () => {
    const commands = ['$(echo rm) -rf x', 'echo "$(rm -rf x)"']
    // PowerShell does not substitute backticks and runs a variable's value only through `&`.
    if (process.platform !== 'win32') commands.push('`echo rm` -rf x', '$CMD -rf x')
    for (const command of commands) {
      expect(decide('shell', { command }, ['shell'], ['shell(rm *)']), command).toBeUndefined()
      expect(decide('shell', { command }, ['shell'])).toBe('allow')
      expect(decide('shell', { command }, [`shell(${command})`], ['shell(rm *)'])).toBe('allow')
    }
    expect(decide('shell', { command: "echo '$(x)' && npm test 2>&1" }, ['shell'], ['shell(rm *)'])).toBe('allow')
    expect(
      decide('shell', { command: '"$VENV/bin/python" -m pytest' }, ['shell("$VENV/bin/python" *)'], ['shell(rm *)'])
    ).toBe('allow')
  })

  it('treats a backslash before a PowerShell separator as a literal character', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      expect(decide('shell', { command: 'git status \\; Remove-Item example.txt' }, ['shell(git *)'])).toBeUndefined()
      expect(
        decide('shell', { command: 'git status \\; Remove-Item example.txt' }, ['shell'], ['shell(Remove-Item *)'])
      ).toBe('deny')
      for (const command of ['$env:CI = "1"; npm test', 'Write-Host "a`nb"']) {
        expect(decide('shell', { command }, ['shell'], ['shell(Remove-Item *)']), command).toBe('allow')
      }
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  it('ends a comment at the end of its line', () => {
    const command = "git status # it's fine\nnpm test"
    expect(decide('shell', { command }, ['shell(git *)'])).toBeUndefined()
    expect(decide('shell', { command }, ['shell'], ['shell(npm *)'])).toBe('deny')
  })

  it('takes a rule without any word for no rule', () => {
    expect(decide('shell', { command: 'git status' }, ['shell( *)', 'shell(git # *)'])).toBeUndefined()
  })

  describe('a command that shells may read in another way than the rules', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    afterEach(() => Object.defineProperty(process, 'platform', platform))

    it.each<[NodeJS.Platform, string]>([
      ['linux', "echo $'a'"],
      ['linux', 'echo $[ 1 ]'],
      ['linux', 'echo "${a:-"b"}"'],
      ['linux', 'echo <(date)'],
      ['linux', 'echo a\\\n#b'],
      ['linux', 'echo (( 1 # 2 ))'],
      ['linux', 'echo {#a}'],
      ['linux', "cat <<E\nit's\nE\nnpm test # it's"],
      ['linux', "echo 'a"],
      ['win32', 'echo \u201ca\u201d'],
      ['win32', 'echo "a`"b`"c"'],
      ['win32', "echo @'\na\n'@"],
      ['win32', 'echo --% a'],
      ['win32', 'echo a#b'],
    ])('is left to the user on %s: %j', (value, command) => {
      Object.defineProperty(process, 'platform', { value })
      expect(decide('shell', { command }, ['shell(echo *)', 'shell(cat *)'])).toBeUndefined()
      expect(decide('shell', { command }, ['shell'], ['shell(npm *)'])).toBeUndefined()
      expect(decide('shell', { command }, ['shell'])).toBe('allow')
    })

    it('ends its line at a lone carriage return in PowerShell', () => {
      Object.defineProperty(process, 'platform', { value: 'win32' })
      const command = 'git status # a\rnpm test'
      expect(decide('shell', { command }, ['shell(git *)'])).toBeUndefined()
      expect(decide('shell', { command }, ['shell'], ['shell(npm *)'])).toBe('deny')
    })
  })

  it('matches path and URL prefixes on segment boundaries', async () => {
    const workspace = await temporaryWorkspace()
    const rules = { allow: [`write(${join(workspace, 'src', '*')})`], deny: [] }
    expect(permissionRuleDecision('write', { path: join(workspace, 'src', 'a.ts') }, rules, workspace)).toBe('allow')
    expect(
      permissionRuleDecision('write', { path: join(workspace, 'src-other', 'a.ts') }, rules, workspace)
    ).toBeUndefined()
    expect(decide('web_fetch', { url: 'https://docs.example.com/a/b' }, ['web_fetch(docs.example.com/*)'])).toBe(
      'allow'
    )
    expect(decide('web_fetch', { url: 'https://docs.example.com.evil.io/' }, ['web_fetch(docs.example.com/*)'])).toBe(
      undefined
    )
  })

  it('matches an exact URL rule against any spelling of the same URL', () => {
    const rule = 'web_fetch(https://example.com/a)'
    for (const url of [
      'https://EXAMPLE.com/a',
      'https://example.com:443/a',
      'https://example.com/a#section',
      'https://example.com/%61',
      'https://example.com./a',
    ]) {
      expect(decide('web_fetch', { url }, [], [rule])).toBe('deny')
      expect(decide('web_fetch', { url }, [rule])).toBe('allow')
    }
    for (const url of [
      'https://example.com/a?',
      'https://example.com/a?x=1',
      'https://u@example.com/a',
      'http://example.com/a',
    ]) {
      expect(decide('web_fetch', { url }, [], [rule])).toBe('deny')
      expect(decide('web_fetch', { url }, [rule])).toBeUndefined()
    }
    expect(decide('web_fetch', { url: 'https://example.com/a/b' }, [], [rule])).toBeUndefined()
    expect(decide('web_fetch', { url: 'https://example.com/a/b' }, [rule])).toBeUndefined()
    expect(decide('web_fetch', { url: 'https://example.com/a' }, ['web_fetch(https://[bad)'])).toBeUndefined()
    expect(decide('web_fetch', { url: 'https://example.com/a' }, [], ['web_fetch(https://example.com/a?x=1)'])).toBe(
      'deny'
    )
    expect(
      decide('web_fetch', { url: 'https://example.com/a' }, ['web_fetch(https://example.com/a?x=1)'])
    ).toBeUndefined()
  })

  it('matches a URL prefix rule against another spelling of the same path', () => {
    const url = 'https://example.com//%61dmin/x'
    expect(decide('web_fetch', { url }, ['web_fetch(example.com/admin/*)'])).toBe('allow')
    expect(decide('web_fetch', { url }, [], ['web_fetch(example.com/admin/*)'])).toBe('deny')
  })

  it.each([
    ['https://example.com/admin/x', 'example.com/admin%2Fx/*'],
    ['https://example.com/@scope%2Fx', 'https://example.com/%40scope/x'],
  ])('covers %s with a deny rule for %s, but not with an allow rule', (url, pattern) => {
    expect(decide('web_fetch', { url }, ['web_fetch'], [`web_fetch(${pattern})`])).toBe('deny')
    expect(decide('web_fetch', { url }, [`web_fetch(${pattern})`])).toBeUndefined()
  })

  it('does not allow a URL whose broken escapes would decode to the path of an allow rule', () => {
    const url = 'https://example.com/u/%2%65%2%65/b'
    expect(decide('web_fetch', { url }, ['web_fetch(https://example.com/b)'])).toBeUndefined()
  })

  it('resolves relative path patterns, and follows symlinks only for deny', async () => {
    const workspace = await temporaryWorkspace()
    const outside = await realpath(await temporaryDirectory('strands-permission-outside-'))
    await symlink(join(workspace, 'src'), join(workspace, 'alias'), 'dir')
    await symlink(outside, join(workspace, 'out'), 'dir')
    const write = (patterns: string[]) => patterns.map((pattern) => `write(${pattern})`)
    const decideWrite = (path: string, allow: string[], deny: string[] = []) =>
      permissionRuleDecision('write', { path }, { allow: write(allow), deny: write(deny) }, workspace)
    const file = join(workspace, 'src', 'a.ts')
    expect(decideWrite(file, [join('src', '*')])).toBe('allow')
    expect(decideWrite(file, [], [join('src', 'a.ts')])).toBe('deny')
    expect(decideWrite(join(workspace, 'src-other', 'a.ts'), [join('src', '*')])).toBeUndefined()
    expect(decideWrite(file, [], [join(workspace, 'alias', '*')])).toBe('deny')
    expect(decideWrite(file, [], [join('alias', 'a.ts')])).toBe('deny')
    expect(decideWrite(join(workspace, 'out', 'x.txt'), [join('out', '*')])).toBeUndefined()
    expect(decideWrite(join(outside, 'x.txt'), [], [`${parse(outside).root}*`])).toBe('deny')
    expect(decideWrite(join(workspace, 'src'), [], [join('src', '*')])).toBe('deny')
    await symlink('loop', join(workspace, 'loop'))
    expect(decideWrite(file, [], [join('loop', '*')])).toBeUndefined()
    if (process.platform !== 'win32') {
      await symlink(outside, join(workspace, 'src', '*'), 'dir')
      expect(decideWrite(file, [], [join('src', '*')])).toBe('deny')
    }
  })

  it('follows a dangling symlink to the file a write through it would create', async () => {
    const workspace = await temporaryWorkspace()
    const outside = await realpath(await temporaryDirectory('strands-permission-outside-'))
    const exact = (path: string) => permissionScopes('write', { path }, workspace)[0]
    const link = join(workspace, 'src', 'notes.txt')
    await symlink(relative(dirname(link), join(outside, 'notes.txt')), link)
    expect(exact(link)).toEqual({ rule: `write(${join(outside, 'notes.txt')})`, label: join(outside, 'notes.txt') })
    await mkdir(join(workspace, 'src', 'deep'))
    await symlink(join('..', '..'), join(workspace, 'src', 'deep', 'up'), 'dir')
    await symlink(relative(workspace, join(outside, 'root.txt')), join(workspace, 'root.txt'))
    expect(exact(join(workspace, 'src', 'deep', 'up', 'root.txt'))?.rule).toBe(`write(${join(outside, 'root.txt')})`)
    if (process.platform !== 'win32') {
      await mkdir(join(outside, 'sub'))
      await symlink(join(outside, 'sub'), join(workspace, 'vendor'))
      await symlink('vendor/../build.log', join(workspace, 'build.log'))
      expect(exact(join(workspace, 'build.log'))?.rule).toBe(`write(${join(outside, 'build.log')})`)
    }
    await symlink('loop-b', join(workspace, 'loop-a'))
    await symlink('loop-a', join(workspace, 'loop-b'))
    expect(() => exact(join(workspace, 'loop-a'))).toThrow(expect.objectContaining({ code: 'ELOOP' }))
  })

  it('treats a bare tool name as every call of that tool', () => {
    expect(decide('strands_config', { action: 'apply' }, ['strands_config'])).toBe('allow')
    expect(decide('strands_config', { action: 'apply' }, [], ['strands_config(apply)'])).toBe('deny')
    expect(decide('strands_config', { action: 'inspect' }, [], ['strands_config(apply)'])).toBeUndefined()
  })
})

async function temporaryWorkspace(): Promise<string> {
  const directory = await realpath(await temporaryDirectory('strands-permission-rules-'))
  await mkdir(join(directory, 'src'), { recursive: true })
  return directory
}
