import { describe, it, expect, vi } from 'vitest'

const listPullRequestsAssociatedWithCommit = vi.fn()
const compareIterator = vi.fn()
const getPull = vi.fn()

vi.mock('@octokit/rest', () => ({
  Octokit: class {
    rest = {
      repos: { listPullRequestsAssociatedWithCommit, compareCommitsWithBasehead: {} },
      pulls: { get: getPull, listFiles: {} },
    }
    paginate = Object.assign(vi.fn(), { iterator: compareIterator })
  },
}))

const { makeClient, throwIfRateLimited } = await import('../../scripts/changelog/github-client')

const rateLimited = Object.assign(new Error('API rate limit exceeded'), { status: 403 })

describe('throwIfRateLimited', () => {
  it('throws on a 429 and on a 403 that GitHub marks as a rate limit', () => {
    expect(() => throwIfRateLimited({ status: 429 }, 'x')).toThrow(/rate limited x/)
    expect(() => throwIfRateLimited(rateLimited, 'x')).toThrow(/rate limited x/)
    const byHeader = { status: 403, message: 'Forbidden', response: { headers: { 'x-ratelimit-remaining': '0' } } }
    expect(() => throwIfRateLimited(byHeader, 'x')).toThrow(/rate limited x/)
    const secondary = { status: 403, message: 'Forbidden', response: { headers: { 'retry-after': '60' } } }
    expect(() => throwIfRateLimited(secondary, 'x')).toThrow(/rate limited x/)
  })

  it('keeps the original error as the cause', () => {
    expect(() => throwIfRateLimited(rateLimited, 'x')).toThrow(expect.objectContaining({ cause: rateLimited }))
  })

  it('ignores permission 403s and other errors, which do not clear on their own', () => {
    const forbidden = { status: 403, message: 'Resource not accessible by integration', response: { headers: {} } }
    expect(() => throwIfRateLimited(forbidden, 'x')).not.toThrow()
    expect(() => throwIfRateLimited({ status: 404 }, 'x')).not.toThrow()
    expect(() => throwIfRateLimited(new Error('network'), 'x')).not.toThrow()
  })
})

describe('makeClient rate limiting', () => {
  it('fails a commit-to-PR lookup instead of returning no PRs', async () => {
    listPullRequestsAssociatedWithCommit.mockRejectedValueOnce(rateLimited)
    const client = makeClient('token')
    await expect(client.commitPulls('strands-agents/harness-sdk', 'abc')).rejects.toThrow(/rate limited/)
  })

  it('still skips a commit on a permission 403', async () => {
    listPullRequestsAssociatedWithCommit.mockRejectedValueOnce(
      Object.assign(new Error('Resource not accessible by integration'), { status: 403 })
    )
    const client = makeClient('token')
    await expect(client.commitPulls('strands-agents/harness-sdk', 'abc')).resolves.toEqual([])
  })

  it('still skips a commit whose PRs are not found', async () => {
    listPullRequestsAssociatedWithCommit.mockRejectedValueOnce(Object.assign(new Error('nf'), { status: 404 }))
    const client = makeClient('token')
    await expect(client.commitPulls('strands-agents/harness-sdk', 'abc')).resolves.toEqual([])
  })

  it('fails a compare instead of returning no commits', async () => {
    compareIterator.mockImplementationOnce(() => {
      throw rateLimited
    })
    const client = makeClient('token')
    await expect(client.compareCommits('strands-agents/harness-sdk', 'v1', 'v2')).rejects.toThrow(/rate limited/)
  })
})

describe('getPr', () => {
  it('fails on a rate-limited PR lookup, keeping the original error', async () => {
    getPull.mockRejectedValueOnce(rateLimited)
    const client = makeClient('token')
    await expect(client.getPr('strands-agents/harness-sdk', 1)).rejects.toThrow(
      expect.objectContaining({ message: expect.stringMatching(/rate limited fetching PR/), cause: rateLimited })
    )
  })

  it('degrades a permission 403 to an unenriched entry with a warning', async () => {
    getPull.mockRejectedValueOnce(Object.assign(new Error('Resource not accessible by integration'), { status: 403 }))
    const warn = vi.fn()
    const client = makeClient('token', warn)
    await expect(client.getPr('strands-agents/harness-sdk', 1)).resolves.toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/PR strands-agents\/harness-sdk#1: 403/))
  })
})
