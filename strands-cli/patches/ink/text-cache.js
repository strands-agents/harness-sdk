import { Buffer } from 'node:buffer'

const MAX_ENTRIES = 1_000
const MAX_CHARACTERS = 1_048_576

// A short substring can retain a large parent allocation. UTF-16 copies preserve even unpaired surrogates.
const copyString = (value) => Buffer.from(value, 'utf16le').toString('utf16le')

// Ink's layout caches see every streaming revision, so entry count alone cannot bound retained text.
export default class TextCache {
  #entries = new Map()
  #characters = 0

  get(key) {
    return this.#entries.get(key)
  }

  set(key, value) {
    const characters = key.length + (typeof value === 'string' ? value.length : 0)
    if (characters > MAX_CHARACTERS) {
      return
    }
    if (this.#entries.has(key)) {
      const previous = this.#entries.get(key)
      this.#characters -= key.length + (typeof previous === 'string' ? previous.length : 0)
      this.#entries.delete(key)
    }
    if (this.#entries.size >= MAX_ENTRIES || this.#characters + characters > MAX_CHARACTERS) {
      this.#entries.clear()
      this.#characters = 0
    }
    this.#entries.set(copyString(key), typeof value === 'string' ? copyString(value) : value)
    this.#characters += characters
  }
}
