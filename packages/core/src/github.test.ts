import { describe, expect, it } from 'bun:test'
import {
  type Clock,
  GitHubClient,
  type RateLimitWait,
  RateLimitExhaustedError,
  RequestTimeoutError,
  withTimeout,
} from './github'

describe('withTimeout', () => {
  it('returns the resolved value when work finishes before the timeout', async () => {
    const result = await withTimeout(async () => 42, 1000)
    expect(result).toBe(42)
  })

  it('rejects with RequestTimeoutError when work never settles', async () => {
    // A connected-but-silent socket never settles; the hard timeout must still fire.
    const promise = withTimeout<never>(() => new Promise<never>(() => {}), 20)
    await expect(promise).rejects.toBeInstanceOf(RequestTimeoutError)
  })

  it('aborts the supplied signal when the timeout fires', async () => {
    let capturedSignal: AbortSignal | undefined
    const promise = withTimeout<never>((signal) => {
      capturedSignal = signal
      return new Promise<never>(() => {})
    }, 20)
    await expect(promise).rejects.toBeInstanceOf(RequestTimeoutError)
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('propagates the underlying error instead of a timeout when work rejects first', async () => {
    const promise = withTimeout(async () => {
      throw new Error('boom')
    }, 1000)
    await expect(promise).rejects.toThrow('boom')
  })

  it('does not reject with a timeout after work already rejected', async () => {
    // A late rejection from the abandoned work must not surface as an unhandled rejection.
    const promise = withTimeout<never>(
      () =>
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('late')), 5)
        }),
      1000,
    )
    await expect(promise).rejects.toThrow('late')
  })
})

const MINUTE_MS = 60_000
const START = Date.parse('2026-11-30T20:00:00Z')

/** A clock whose sleeps advance time instantly. */
function fakeClock(): Clock & { slept: number[] } {
  let now = START
  const slept: number[] = []
  return {
    slept,
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms)
      now += ms
    },
  }
}

/** Answers 403 with an exhausted quota until `resetAt`, then the repository. */
function quotaFetch(clock: Clock, resetAt: number): typeof fetch & { calls: number[] } {
  const calls: number[] = []
  const transport = async (): Promise<Response> => {
    calls.push(clock.now())
    if (clock.now() < resetAt) {
      return Response.json(
        { message: 'API rate limit exceeded for user.' },
        {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(resetAt / 1000),
          },
        },
      )
    }
    return Response.json({ full_name: 'acme-co/webapp' })
  }
  return Object.assign(transport, { calls }) as unknown as typeof fetch & { calls: number[] }
}

function client(clock: Clock, transport: typeof fetch, waits: RateLimitWait[]): GitHubClient {
  return new GitHubClient({
    token: 'token',
    clock,
    fetch: transport,
    onRateLimitWait: (wait) => waits.push(wait),
  })
}

describe('GitHubClient quota exhaustion', () => {
  it('waits for the reset, reporting progress, and then completes the request', async () => {
    const clock = fakeClock()
    const resetAt = START + 12 * MINUTE_MS
    const transport = quotaFetch(clock, resetAt)
    const waits: RateLimitWait[] = []

    const repo = await client(clock, transport, waits).getRepo('acme-co/webapp')

    expect(repo.full_name).toBe('acme-co/webapp')
    expect(waits.map((wait) => wait.remainingMs)).toEqual([
      12 * MINUTE_MS + 2_000,
      7 * MINUTE_MS + 2_000,
      2 * MINUTE_MS + 2_000,
    ])
    expect(waits.every((wait) => wait.resetAt === resetAt)).toBe(true)
    expect(transport.calls.at(-1)).toBeGreaterThan(resetAt)
  })

  it('shares one wait among requests that meet the same exhausted quota', async () => {
    const clock = fakeClock()
    const resetAt = START + 3 * MINUTE_MS
    const waits: RateLimitWait[] = []
    const github = client(clock, quotaFetch(clock, resetAt), waits)

    const repos = await Promise.all([
      github.getRepo('acme-co/webapp'),
      github.getRepo('acme-co/webapp'),
      github.getRepo('acme-co/webapp'),
    ])

    expect(repos).toHaveLength(3)
    expect(waits).toEqual([{ resetAt, remainingMs: 3 * MINUTE_MS + 2_000 }])
  })

  it('fails at once when the reset is beyond the wait limit', async () => {
    const clock = fakeClock()
    const resetAt = START + 3 * 60 * MINUTE_MS
    const waits: RateLimitWait[] = []

    const request = client(clock, quotaFetch(clock, resetAt), waits).getRepo('acme-co/webapp')

    await expect(request).rejects.toBeInstanceOf(RateLimitExhaustedError)
    await expect(request).rejects.toThrow('2026-11-30T23:00:00.000Z')
    expect(waits).toEqual([])
    expect(clock.slept).toEqual([])
  })
})
