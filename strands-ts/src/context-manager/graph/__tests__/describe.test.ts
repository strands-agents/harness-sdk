import { describe, expect, it } from 'vitest'
import {
  artifactTitle,
  composeDescription,
  formatSize,
  numericLines,
  rarity,
  selectTags,
  subjectTitle,
  tagCandidates,
} from '../describe.js'
import { containsSecret, isHighEntropy, redact, REDACTED } from '../redact.js'

// Ported from #4276 strands-py tests/strands/vended_plugins/context_graph/test_describe.py.
const NUMERIC_LINES = [
  'R$ 1.200,00',
  '1.200,00',
  '1200',
  'total: 3.451,90 BRL',
  '| ativo | 12,50 | 3.400 |',
  'saldo\u00a0em\u00a02024: 98,7%',
  '-0.5e3',
]
const PROSE_LINES = [
  'please review the connector integration',
  'abc123 is an opaque identifier',
  'bumped to version v1.2 yesterday',
  '',
  '   ',
]

describe('numericLines', () => {
  it.each(NUMERIC_LINES)('selects %j literally', (line) => {
    expect(numericLines([line])).toStrictEqual([line])
  })

  it.each(['R$ 1.200,00', 'BRL1.2mi em caixa', 'USD 4,50', 'total 12 EUR', '\u20ac 99,90'])(
    'selects the monetary line %j',
    (line) => {
      expect(numericLines([line])).toStrictEqual([line])
    }
  )

  it.each(['| ativo | 12,50 | 3.400 |', '| sku | ABC123 | X9 |', 'ativo\t12,50\t3.400'])(
    'selects the table row %j',
    (line) => {
      expect(numericLines([line])).toStrictEqual([line])
    }
  )

  it.each(PROSE_LINES)('leaves out the prose line %j', (line) => {
    expect(numericLines([line])).toStrictEqual([])
  })

  it('keeps indentation, so a table still lines up', () => {
    expect(numericLines(['resumo:\n    | ativo | 12,50 |\n    | passivo | 3.400 |\n'])).toStrictEqual([
      '    | ativo | 12,50 |',
      '    | passivo | 3.400 |',
    ])
  })

  it('keeps text order, then line order, and drops exact duplicates', () => {
    expect(numericLines(['saldo: 1.200,00\nnota de rodape\ntotal: 3.451,90 BRL', '| ativo | 12,50 |'])).toStrictEqual([
      'saldo: 1.200,00',
      'total: 3.451,90 BRL',
      '| ativo | 12,50 |',
    ])
    expect(numericLines(['saldo: 1.200,00', 'saldo: 1.200,00', ' saldo: 1.200,00'])).toStrictEqual([
      'saldo: 1.200,00',
      ' saldo: 1.200,00',
    ])
  })

  it('selects only exact substrings of its input', () => {
    const text = [...NUMERIC_LINES, ...PROSE_LINES].join('\n')
    for (const line of numericLines([text])) expect(text).toContain(line)
  })

  it('selects nothing from empty input', () => {
    expect(numericLines([])).toStrictEqual([])
    expect(numericLines(['', '\n\n'])).toStrictEqual([])
  })
})

describe('titles', () => {
  it('templates a subject title from the prompt, the tools and the size', () => {
    expect(subjectTitle('Invoices over $1,000 show the wrong total', ['read', 'grep', 'read'], 1400)).toBe(
      'user: "Invoices over $1,000 show the wrong total" · read ×2, grep (1.4k tok)'
    )
    expect(subjectTitle(undefined, [], 300)).toBe('agent turn (300 tok)')
  })

  it('templates an artifact title from the tool, its path or command, and the size', () => {
    expect(artifactTitle('read', { path: 'src/billing/invoice.ts' }, 11_800)).toBe(
      'read src/billing/invoice.ts (11.8k tok)'
    )
    expect(artifactTitle('bash', { command: 'npm test' }, 8_200)).toBe('bash "npm test" (8.2k tok)')
    expect(artifactTitle('calculator', 42, 10)).toBe('calculator (10 tok)')
  })

  it('caps a quoted prompt and keeps it on one line', () => {
    const title = subjectTitle(`${'word '.repeat(40)}\nsecond line`, [], 10)
    expect(title).toMatch(/^user: "(word ){11}word…" \(10 tok\)$/)
  })

  it('redacts a secret in a quoted command', () => {
    expect(artifactTitle('bash', { command: 'export AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE' }, 10)).toBe(
      `bash "export AWS_ACCESS_KEY_ID=${REDACTED}" (10 tok)`
    )
  })

  it('formats sizes', () => {
    expect(formatSize(999)).toBe('999 tok')
    expect(formatSize(1000)).toBe('1.0k tok')
  })
})

describe('tags', () => {
  it('takes identifier-shaped tokens, not plain words', () => {
    expect([
      ...tagCandidates('the applyDiscount call in Invoice.total uses round_cents and v2 here').keys(),
    ]).toStrictEqual(['applyDiscount', 'Invoice.total', 'round_cents'])
  })

  it('never takes a secret as a tag', () => {
    expect([...tagCandidates('key ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 for repoAccess').keys()]).toStrictEqual([
      'repoAccess',
    ])
  })

  it('ranks rarer tags first, then by count, then by first appearance', () => {
    const candidates = new Map([
      ['commonTag', 3],
      ['rareTag', 1],
      ['rareTwice', 2],
    ])
    const frequency = new Map([
      ['commonTag', 5],
      ['rareTag', 1],
      ['rareTwice', 1],
    ])
    expect(selectTags(candidates, frequency, 5, 2)).toStrictEqual(['rareTwice', 'rareTag'])
  })

  it('scores rarity strictly decreasing in document frequency', () => {
    const scores = [1, 2, 3, 5, 10].map((frequency) => rarity(frequency, 10))
    for (let index = 1; index < scores.length; index++) expect(scores[index]!).toBeLessThan(scores[index - 1]!)
    expect(rarity(1, 10)).toBe(1)
    expect(rarity(3, 1)).toBe(1)
  })
})

describe('composeDescription', () => {
  const card = { kind: 'artifact' as const, turn: 3, toolNames: ['bash'], refs: ['tu-3'], paths: [] }

  it('lists tags, then numeric lines verbatim', () => {
    expect(composeDescription(card, ['rounds_half_cent'], ['2 failing', 'expected 1050.01, received 1050.00'])).toBe(
      'tags: rounds_half_cent\n2 failing\nexpected 1050.01, received 1050.00'
    )
  })

  it('names the tools and paths of a subject', () => {
    expect(
      composeDescription({ ...card, kind: 'subject', toolNames: ['read', 'grep'], paths: ['src/a.ts'] }, [], [])
    ).toBe('tools: read, grep; paths: src/a.ts')
  })

  it('stays within budget, counting the lines it left out', () => {
    const lines = Array.from({ length: 50 }, (_, index) => `row ${index}: ${index * 3}`)
    const description = composeDescription(card, [], lines, 20)

    expect(description.length).toBeLessThanOrEqual(80)
    expect(description).toMatch(/\(\+\d+ numeric lines omitted\)$/)
    for (const line of description.split('\n').slice(0, -1)) expect(lines).toContain(line)
  })

  it('redacts a secret in a numeric line', () => {
    expect(composeDescription(card, [], ['password=hunter22 at line 4'])).toBe(`password=${REDACTED} at line 4`)
  })

  it('is deterministic', () => {
    const lines = ['a 1', 'b 2']
    expect(composeDescription(card, ['x_y'], lines)).toBe(composeDescription(card, ['x_y'], lines))
  })
})

describe('redact', () => {
  it.each([
    ['AWS access key', 'key AKIAIOSFODNN7EXAMPLE end'],
    ['GitHub token', 'token ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 end'],
    ['Slack token', 'xoxb-123456789012-abcdefghijkl end'],
    ['OpenAI key', 'sk-proj-abcdefghijklmnopqrstuvwx end'],
    ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U end'],
    ['URL credentials', 'postgres://admin:s3cretpw@db.internal:5432/app end'],
    ['bearer token', 'Authorization: Bearer abcdef0123456789abcdef end'],
    ['high-entropy token', 'value Zx9Qr2Lm8Kp4Wv7Ny3Tb6Hd1Fg5Js0 end'],
  ])('redacts a %s', (_kind, text) => {
    const result = redact(text)
    expect(result).toContain(REDACTED)
    expect(result).toMatch(/ end$/)
    expect(containsSecret(text)).toBe(true)
  })

  it('redacts a private key block', () => {
    expect(redact('-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----')).toBe(REDACTED)
  })

  it('keeps the name of an assigned secret', () => {
    expect(redact('DB_PASSWORD="correct-horse"')).toBe(`DB_PASSWORD="${REDACTED}"`)
  })

  it.each([
    'applyDiscountToInvoiceTotal',
    'src/billing/invoice.test.ts',
    'expected 1050.01, received 1050.00',
    'node_modules/@strands-agents/sdk',
    '2026-12-11T22:30:48.000Z',
  ])('leaves %j alone', (text) => {
    expect(redact(text)).toBe(text)
  })

  it.each([
    'read /tmp/cg-eval/tasks/4-bedrock-blank-keys/strands-py/src/strands/models/bedrock.py',
    'open /home/user1/workplace/proj-2/src/models/bedrock.ts',
    'edit strands-ts/src/context-manager/graph/redact2/handlers-v3.ts',
    'read /Users/jdoe/Documents/GitHub/MyProject2/src/Main.java',
    'read src/main/java/com/example/MyHTTPClient.java',
    'read strands-ts/src/context-manager/strategies/offload/getUserById.ts',
    'read packages/web/src/components/XMLParser.tsx',
    'read src/ios/Views/UIViewController.swift',
  ])('keeps the path in %j', (text) => {
    expect(redact(text)).toBe(text)
    expect(containsSecret(text)).toBe(false)
  })

  it.each([
    ['an AWS secret key', 'aws_secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'aws_secret [redacted]'],
    ['an AWS secret key with one slash', 'aws_secret wJalrXUtnFEMIK7MDENGbPxRf/iCYq9ZtLmW3hT', 'aws_secret [redacted]'],
    [
      'an AWS secret key with a short uppercase tail',
      'aws_secret wJalrXUtnFEMIK7MDENGbPxRfiCY/EXAMPLEKEY',
      'aws_secret [redacted]',
    ],
    ['a base64 token', 'key Zx9Qr2Lm8Kp4Wv7Ny3Tb6Hd1Fg5Js0/Ab+Cd2Ef end', 'key [redacted] end'],
    [
      'an AWS secret key with a random tail',
      'aws_secret wJalrXUtnFEMIK7MDENGbPxRfiCY/q9ztk3hw2mx',
      'aws_secret [redacted]',
    ],
    ['an AWS secret key with a numeric tail', 'aws_secret wJalrXUtnFEMIK7MDENGbPxRfiCY/40712', 'aws_secret [redacted]'],
    [
      'a random segment of a path',
      'read /tmp/Zx9Qr2Lm8Kp4Wv7Ny3Tb6Hd1Fg5Js0Ab4Cd2Ef/file.ts',
      'read /tmp/[redacted]/file.ts',
    ],
    [
      'a random segment of a path with a readable file name',
      'read /tmp/Zx9Qr2Lm8Kp4Wv7Ny3Tb6Hd1Fg5Js0Ab4Cd2Ef/README.md',
      'read /tmp/[redacted]/README.md',
    ],
  ])('redacts %s', (_kind, text, expected) => {
    expect(redact(text)).toBe(expected)
  })

  it('redacts every random 40-character key containing a slash', () => {
    let state = 12345
    const next = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state / 2 ** 32
    }
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/'
    const leaked: string[] = []
    for (let i = 0; i < 10_000; i++) {
      let key = ''
      for (let j = 0; j < 40; j++) key += alphabet[Math.floor(next() * alphabet.length)]
      if (!key.includes('/')) {
        i--
        continue
      }
      if (redact(`aws_secret ${key}`) !== 'aws_secret [redacted]') leaked.push(key)
    }
    expect(leaked).toEqual([])
  })

  it('treats a long hex digest as high entropy and a plain identifier as not', () => {
    expect(isHighEntropy('9f86d081884c7d659a2feaa0c55ad015a3bf4f1b')).toBe(true)
    expect(isHighEntropy('applyDiscountToInvoiceTotal')).toBe(false)
  })
})
