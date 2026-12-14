import { describe, it, expect } from 'vitest'
import {
  ModelError,
  ContextWindowOverflowError,
  MaxTokensError,
  ModelThrottledError,
  ModelNetworkError,
  isFetchNetworkError,
  normalizeError,
} from '../errors.js'
import { Message, TextBlock } from '../types/messages.js'

describe.each([
  { ErrorClass: ModelError, name: 'ModelError' },
  { ErrorClass: ContextWindowOverflowError, name: 'ContextWindowOverflowError' },
  { ErrorClass: ModelThrottledError, name: 'ModelThrottledError' },
])('$name', ({ ErrorClass, name }) => {
  it('is a ModelError with its own name and message', () => {
    const error = new ErrorClass('test message')

    expect(error).toBeInstanceOf(Error)
    expect(error).toBeInstanceOf(ModelError)
    expect(error).toMatchObject({ name, message: 'test message' })
    expect(error.cause).toBeUndefined()
  })

  it('preserves the cause', () => {
    const cause = new Error('original error')
    const error = new ErrorClass('wrapped error', { cause })

    expect(error.message).toBe('wrapped error')
    expect(error.cause).toBe(cause)
  })
})

describe('MaxTokensError', () => {
  it('is a ModelError with its own name, message and partial message', () => {
    const partialMessage = new Message({
      role: 'assistant',
      content: [new TextBlock('partial response')],
    })
    const error = new MaxTokensError('Max tokens reached', partialMessage)

    expect(error).toBeInstanceOf(Error)
    expect(error).toBeInstanceOf(ModelError)
    expect(error).toMatchObject({ name: 'MaxTokensError', message: 'Max tokens reached' })
    expect(error.partialMessage).toBe(partialMessage)
  })
})

describe('ModelNetworkError', () => {
  it('is a ModelError with its own name that preserves the cause', () => {
    const cause = new TypeError('Failed to fetch')
    const error = new ModelNetworkError('Language model stream error: Failed to fetch', { cause })

    expect(error).toBeInstanceOf(ModelError)
    expect(error).toMatchObject({
      name: 'ModelNetworkError',
      message: 'Language model stream error: Failed to fetch',
      cause,
    })
  })
})

describe('isFetchNetworkError', () => {
  it.each([
    'Failed to fetch',
    'network error',
    'fetch failed',
    'NetworkError when attempting to fetch resource.',
    'Load failed',
    'Network request failed',
    'The Internet connection appears to be offline.',
  ])('returns true for a TypeError with message %j', (message) => {
    expect(isFetchNetworkError(new TypeError(message))).toBe(true)
  })

  it('returns false for a TypeError with another message', () => {
    expect(isFetchNetworkError(new TypeError("Cannot read properties of undefined (reading 'body')"))).toBe(false)
  })

  it('returns false for a non-TypeError with a network failure message', () => {
    expect(isFetchNetworkError(new Error('Failed to fetch'))).toBe(false)
  })
})

describe('normalizeError', () => {
  describe('when given an Error instance', () => {
    it('returns the same Error instance', () => {
      const error = new Error('test error')
      const result = normalizeError(error)

      expect(result).toBe(error)
    })
  })

  describe('when given a string', () => {
    it('wraps it in an Error', () => {
      const result = normalizeError('test error')

      expect(result).toBeInstanceOf(Error)
      expect(result.message).toBe('test error')
    })
  })

  describe('when given a number', () => {
    it('converts it to string and wraps in Error', () => {
      const result = normalizeError(42)

      expect(result).toBeInstanceOf(Error)
      expect(result.message).toBe('42')
    })
  })

  describe('when given an object', () => {
    it('converts it to string and wraps in Error', () => {
      const result = normalizeError({ code: 'ERR_TEST' })

      expect(result).toBeInstanceOf(Error)
      expect(result.message).toBe('[object Object]')
    })
  })

  describe('when given null', () => {
    it('converts it to string and wraps in Error', () => {
      const result = normalizeError(null)

      expect(result).toBeInstanceOf(Error)
      expect(result.message).toBe('null')
    })
  })

  describe('when given undefined', () => {
    it('converts it to string and wraps in Error', () => {
      const result = normalizeError(undefined)

      expect(result).toBeInstanceOf(Error)
      expect(result.message).toBe('undefined')
    })
  })
})
