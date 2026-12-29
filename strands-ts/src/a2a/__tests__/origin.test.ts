import { describe, expect, it } from 'vitest'
import { cardOrigin, isOnOrigin } from '../origin.js'

describe('cardOrigin', () => {
  it.each([
    ['http://127.0.0.1:9000', undefined, 'http://127.0.0.1:9000'],
    ['http://127.0.0.1:9000/agent/', '/.well-known/agent-card.json', 'http://127.0.0.1:9000'],
    ['HTTPS://Agent.Example.COM:443/a', undefined, 'https://agent.example.com'],
    ['http://127.0.0.1:9000', 'https://cards.example.com/card.json', 'https://cards.example.com'],
    ['http://[0:0:0:0:0:0:0:1]:9000', undefined, 'http://[::1]:9000'],
  ])('reads the origin of %s with card path %s', (url, cardPath, origin) => {
    expect(cardOrigin(url, cardPath)).toBe(origin)
  })

  // `URL.origin` of these differs by runtime (`null` in Node, `file://` in Chromium), so none may become an origin.
  it.each([
    ['file:///tmp/card.json', undefined],
    ['data:application/json,{}', undefined],
    ['javascript:alert(1)', undefined],
    ['ws://127.0.0.1:9000', undefined],
    ['ftp://127.0.0.1:9000', undefined],
    ['http://user:secret@127.0.0.1:9000', undefined],
    ['http://user@127.0.0.1:9000', undefined],
    ['http://127.0.0.1:9000', 'file:///tmp/card.json'],
  ])('refuses the card URL %s with card path %s', (url, cardPath) => {
    expect(() => cardOrigin(url, cardPath)).toThrow('must be an HTTP or HTTPS URL without credentials')
  })

  it.each(['not a url', '', 'http://', 'http://[not-a-host'])('refuses the malformed URL %j', (url) => {
    expect(() => cardOrigin(url)).toThrow(TypeError)
  })
})

describe('isOnOrigin', () => {
  it.each([
    ['http://127.0.0.1:9000/rpc/v2', 'http://127.0.0.1:9000'],
    ['HTTP://127.0.0.1:80/', 'http://127.0.0.1'],
    ['https://Agent.Example.com:443/a', 'https://agent.example.com'],
    ['http://[0:0:0:0:0:0:0:1]:9000/', 'http://[::1]:9000'],
    ['http://2130706433:9000/', 'http://127.0.0.1:9000'],
    ['http://0x7f.0.0.1:9000/', 'http://127.0.0.1:9000'],
    [new URL('http://127.0.0.1:9000/x'), 'http://127.0.0.1:9000'],
  ])('accepts %s on %s', (url, origin) => {
    expect(isOnOrigin(url, origin)).toBe(true)
  })

  it.each([
    ['http://127.0.0.1:9001/', 'http://127.0.0.1:9000'],
    ['https://127.0.0.1:9000/', 'http://127.0.0.1:9000'],
    ['https://agent.example.com:8443/', 'https://agent.example.com'],
    ['http://localhost:9000/', 'http://127.0.0.1:9000'],
    ['http://[::1]:9000/', 'http://127.0.0.1:9000'],
    ['http://user:secret@127.0.0.1:9000/', 'http://127.0.0.1:9000'],
    ['http://user@127.0.0.1:9000/', 'http://127.0.0.1:9000'],
    ['ftp://127.0.0.1:9000/', 'ftp://127.0.0.1:9000'],
    ['ws://127.0.0.1:9000/', 'http://127.0.0.1:9000'],
    ['data:text/plain,x', 'null'],
    ['javascript:alert(1)', 'null'],
    ['file:///tmp/card.json', 'file://'],
    ['file:///tmp/card.json', 'null'],
    ['/relative', 'http://127.0.0.1:9000'],
    ['', 'http://127.0.0.1:9000'],
    ['http://', 'http://127.0.0.1:9000'],
    [42, 'http://127.0.0.1:9000'],
    [undefined, 'http://127.0.0.1:9000'],
  ])('refuses %s on %s', (url, origin) => {
    expect(isOnOrigin(url, origin)).toBe(false)
  })
})
