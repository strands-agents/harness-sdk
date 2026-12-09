import { describe, it, expect, vi } from 'vitest'

const listPullRequestsAssociatedWithCommit = vi.fn()
const compareIterator = vi.fn()

vi.mock('@octokit/rest', () => ({
  Octokit: class {
    rest = { repos: { listPullRequestsAssociatedWithCommit, compareCommitsWithBasehead: {} } }
    paginate = Object.assign(vi.fn(), { iterator: compareIterator })
  },
}))

const { makeClient, throwIfRateLimited } = await import('../../scripts/changelog/github-client')

const rateLimited = Object.assign(new Error('API rate limit exceeded'), { status: 403 })

describe('throwIfRateLimited', () => {
  it('throws on 403 and 429 and ignores other errors', () => {
    expect(() => throwIfRateLimited({ status: 403 }, 'x')).toThrow(/rate limited x/)
    expect(() => throwIfRateLimited({ status: 429 }, 'x')).toThrow(/rate limited x/)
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
