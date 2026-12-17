/**
 * /api/tags under time: Last.fm pacing (shared token bucket, concurrency,
 * circuit breaker, per-request budget), the request's overall deadline and
 * per-chunk cache writes. Driven by fake timers: the pacer, the deadlines and
 * the fake upstreams' latencies all run on setTimeout / Date.now.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signArtistSet } from '../../api/_lib/artistSet.ts'
import { getConfig } from '../../api/_lib/config.ts'
import { ownerKey } from '../../api/_lib/session.ts'
import {
  CACHE_WRITE_GRACE_MS,
  LASTFM_ANSWER_ALLOWANCE_MS,
  LASTFM_BREAKER_MS,
  LASTFM_BUDGET_MS,
  LASTFM_CONCURRENCY,
  LASTFM_RATE_PER_S,
  LASTFM_USER_AGENT,
  LLM_CONCURRENCY,
  LLM_MIN_TIME_MS,
  TAGS_DEADLINE_MS,
  artistKey,
  lastfmPacer,
} from '../../api/_lib/tags.ts'
import { POST as tags } from '../../api/tags.ts'
import { OPENAI_CHAT, SECRET, chatCompletion, jsonResponse, makeSession, openaiBody, req, sessionCookie, useApiTestContext } from './helpers.ts'

const ctx = useApiTestContext()
const LASTFM = 'https://ws.audioscrobbler.com/2.0/'

const signed = (artists: string[]) =>
  signArtistSet(SECRET, ownerKey(getConfig(), makeSession(ctx)), artists.map(artistKey), ctx.clock.now)
const post = (artists: string[]) =>
  tags(req('POST', '/api/tags', { cookie: sessionCookie(ctx), json: { artists, artists_token: signed(artists) } }))
const names = (n: number, prefix = 'Artist') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`)

let t0 = 0
const elapsed = () => Date.now() - t0

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  lastfmPacer.reset()
  t0 = Date.now()
  process.env.LASTFM_API_KEY = 'lastfm-key'
})
afterEach(() => {
  vi.useRealTimers()
})

/** Run the requests to completion, moving the fake clock along in small steps. */
async function settle<T>(work: Promise<T>, stepMs = 50, maxMs = 120_000): Promise<T> {
  let done = false
  work.then(
    () => (done = true),
    () => (done = true),
  )
  for (let t = 0; !done && t < maxMs; t += stepMs) await vi.advanceTimersByTimeAsync(stepMs)
  if (!done) throw new Error('requests did not finish')
  return work
}

/** A request's abort (as the fetch it was given would): reject with its reason. */
const aborted = (request: Request) =>
  new Promise<never>((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }))

interface LastfmLog {
  starts: number[]
  peak: number
  agents: (string | null)[]
}

/** Last.fm answering every artist with two genre tags after latencyMs (or as `answer` says). */
function serveLastfm(latencyMs = 200, answer?: (artist: string, call: number) => Response | 'hang') {
  const log: LastfmLog = { starts: [], peak: 0, agents: [] }
  let inFlight = 0
  ctx.upstream.on('GET', LASTFM, async (request, url) => {
    const artist = url.searchParams.get('artist')!
    log.starts.push(elapsed())
    log.agents.push(request.headers.get('user-agent'))
    log.peak = Math.max(log.peak, ++inFlight)
    try {
      const planned = answer?.(artist, log.starts.length)
      if (planned === 'hang') return await aborted(request)
      await Promise.race([new Promise(r => setTimeout(r, latencyMs)), aborted(request)])
      return planned ?? jsonResponse({ toptags: { tag: [{ name: 'dream pop', count: 100 }, { name: 'shoegaze', count: 80 }], '@attr': { artist } } })
    } finally {
      inFlight--
    }
  })
  return log
}

/** The LLM answering each chunk after latencyMs (or hanging when `hang` says so), honouring aborts. */
function serveLlm(latencyMs = 1000, hang?: (asked: string[]) => boolean) {
  const chunks: { at: number; asked: string[] }[] = []
  ctx.upstream.on('POST', OPENAI_CHAT, async request => {
    const asked = JSON.parse(openaiBody({ body: await request.clone().text() }).messages[1].content.split('\n')[1]) as string[]
    chunks.push({ at: elapsed(), asked })
    if (hang?.(asked)) return aborted(request)
    await Promise.race([new Promise(r => setTimeout(r, latencyMs)), aborted(request)])
    return chatCompletion(JSON.stringify(Object.fromEntries(asked.map(a => [a, ['indie rock', 'dream pop']]))))
  })
  return chunks
}

describe('Last.fm pacing', () => {
  /** Last.fm calls that fit in a request's budget with the bucket full: burst + rate × (budget − answer allowance). */
  const FULL_PLAN = LASTFM_RATE_PER_S + Math.floor((LASTFM_RATE_PER_S * (LASTFM_BUDGET_MS - LASTFM_ANSWER_ALLOWANCE_MS)) / 1000)

  it(`keeps to ${LASTFM_RATE_PER_S} calls a second and ${LASTFM_CONCURRENCY} at a time across requests, with an identifying User-Agent`, async () => {
    const log = serveLastfm(300)
    serveLlm()
    const [a, b] = await settle(Promise.all([post(names(10, 'A')), post(names(10, 'B'))]))
    expect([a.status, b.status]).toEqual([200, 200])
    // the second request plans with what the first left: FULL_PLAN in all
    expect(log.starts).toHaveLength(FULL_PLAN)
    expect(log.peak).toBeLessThanOrEqual(LASTFM_CONCURRENCY)
    // a full bucket at first, then the steady rate: by time t at most burst + rate * t calls
    for (const [i, at] of log.starts.entries()) expect(i + 1, `call ${i + 1} at ${at} ms`).toBeLessThanOrEqual(LASTFM_RATE_PER_S + Math.floor((LASTFM_RATE_PER_S * at) / 1000))
    expect(log.agents.every(ua => ua === LASTFM_USER_AGENT)).toBe(true)
    expect(LASTFM_USER_AGENT).toBe('AuralDNA/1.0 (+https://aural-dna.vercel.app)')
    expect((await a.json()).stats).toMatchObject({ requested: 10, lastfm: 10, llm: 0 })
    expect((await b.json()).stats).toMatchObject({ requested: 10, lastfm: FULL_PLAN - 10, llm: 10 - (FULL_PLAN - 10), untagged: 0 })
  })

  it('lets a request that starts later plan with what earlier ones left, so every planned call fits its budget', async () => {
    const log = serveLastfm(200)
    const llm = serveLlm(1000)
    const a = post(names(20, 'A'))
    await vi.advanceTimersByTimeAsync(1000)
    const b = post(names(20, 'B'))
    const [ra, rb] = await settle(Promise.all([a, b]))
    const [sa, sb] = [(await ra.json()).stats, (await rb.json()).stats]
    // A: a full plan. B, 1 s later: the bucket's refill over its window, less A's calls still to come
    expect(sa).toMatchObject({ lastfm: FULL_PLAN, untagged: 0 })
    const bWindow = LASTFM_BUDGET_MS - LASTFM_ANSWER_ALLOWANCE_MS
    const aLeft = FULL_PLAN - (LASTFM_RATE_PER_S + Math.floor((LASTFM_RATE_PER_S * 1000) / 1000))
    expect(sb).toMatchObject({ lastfm: Math.floor((LASTFM_RATE_PER_S * bWindow) / 1000) - aLeft, untagged: 0 })
    // every planned call was made, none given up at the end of a budget
    expect(log.starts).toHaveLength(sa.lastfm + sb.lastfm)
    expect(Math.max(...log.starts)).toBeLessThan(1000 + LASTFM_BUDGET_MS - LASTFM_ANSWER_ALLOWANCE_MS + 1)
    // the LLM was only asked about what Last.fm was not planned for
    expect(llm.flatMap(c => c.asked)).toHaveLength(40 - sa.lastfm - sb.lastfm)
  })

  it('sends Last.fm’s misses to the LLM as soon as all of the request’s Last.fm calls have started, not in a full chunk at the end', async () => {
    const misses = new Set(['Artist 2', 'Artist 3', `Artist ${FULL_PLAN}`])
    const log = serveLastfm(200, artist => (misses.has(artist) ? jsonResponse({ error: 6, message: 'not found' }) : undefined!))
    const llm = serveLlm(1000)
    const res = await settle(post(names(20)))
    expect((await res.json()).stats).toMatchObject({ requested: 20, lastfm: FULL_PLAN - 3, llm: 20 - FULL_PLAN + 3, untagged: 0 })
    const lastStart = Math.max(...log.starts)
    expect(llm.map(c => ({ at: c.at, asked: c.asked }))).toEqual([
      { at: 0, asked: names(20).slice(FULL_PLAN) }, // what Last.fm has no time for, at once
      { at: lastStart, asked: ['Artist 2', 'Artist 3'] }, // when the last Last.fm call starts
      { at: lastStart + 200, asked: [`Artist ${FULL_PLAN}`] }, // the last call's miss, when it is done
    ])
  })

  it.each([
    ['error 29', () => jsonResponse({ error: 29, message: 'Rate Limit Exceeded' })],
    ['HTTP 429', () => new Response('slow down', { status: 429 })],
  ])('stops calling Last.fm for a minute after %s; those artists go to the LLM', async (_name, tooFast) => {
    const log = serveLastfm(100, () => tooFast())
    const llm = serveLlm(500)
    const res = await settle(post(names(6)))
    const body = await res.json()
    // the calls already under way when the first answer came, no more
    expect(log.starts.length).toBeLessThanOrEqual(LASTFM_CONCURRENCY)
    // every artist tagged by the LLM, none counted as untagged
    expect(body.stats).toMatchObject({ requested: 6, lastfm: 0, llm: 6, untagged: 0 })
    expect(llm.flatMap(c => c.asked).sort()).toEqual(names(6).sort())

    // another request within the minute: straight to the LLM
    const calls = log.starts.length
    expect((await settle(post(names(3, 'Later')))).status).toBe(200)
    expect(log.starts).toHaveLength(calls)

    // after the minute, Last.fm is asked again
    await vi.advanceTimersByTimeAsync(LASTFM_BREAKER_MS)
    serveLastfm(100)
    await settle(post(names(2, 'Much later')))
    expect(ctx.upstream.callsTo(LASTFM).length).toBeGreaterThan(calls)
  })

  it(`spends at most ${LASTFM_BUDGET_MS / 1000} s on Last.fm: what doesn't fit goes straight to the LLM, at once`, async () => {
    const log = serveLastfm(200)
    const llm = serveLlm(1000)
    const artists = names(60)
    const res = await settle(post(artists))
    const body = await res.json()
    expect(body.stats).toMatchObject({ requested: 60, untagged: 0 })
    // about burst + rate * budget calls, all started within the budget
    expect(log.starts.length).toBeGreaterThanOrEqual(LASTFM_RATE_PER_S * (LASTFM_BUDGET_MS / 1000 - 1))
    expect(log.starts.length).toBeLessThanOrEqual(LASTFM_RATE_PER_S * (LASTFM_BUDGET_MS / 1000 + 1))
    expect(Math.max(...log.starts)).toBeLessThan(LASTFM_BUDGET_MS)
    expect(body.stats.lastfm).toBe(log.starts.length)
    // the rest were sent to the LLM right away, not after the Last.fm phase
    const rest = artists.slice(log.starts.length)
    expect(llm.filter(c => c.at === 0).flatMap(c => c.asked).sort()).toEqual(rest.sort())
    expect(elapsed()).toBeLessThan(LASTFM_BUDGET_MS + 500)
  })

  it('gives up on Last.fm calls that hang when the budget is spent; those artists go to the LLM', async () => {
    const log = serveLastfm(0, () => 'hang')
    const llm = serveLlm(1000)
    const res = await settle(post(names(8)))
    expect((await res.json()).stats).toMatchObject({ requested: 8, lastfm: 0, llm: 8, untagged: 0 })
    // each call gives up after LASTFM_TIMEOUT_MS, the phase after its budget
    expect(log.starts.length).toBeLessThanOrEqual(2 * LASTFM_CONCURRENCY)
    expect(Math.max(...log.starts)).toBeLessThan(LASTFM_BUDGET_MS)
    expect(Math.min(...llm.map(c => c.at))).toBeGreaterThanOrEqual(LASTFM_BUDGET_MS - 100)
    expect(elapsed()).toBeLessThan(LASTFM_BUDGET_MS + 1500)
  })
})

describe('the request deadline', () => {
  it(`abandons LLM calls still running after ${TAGS_DEADLINE_MS / 1000} s, keeping (and caching) what finished`, async () => {
    delete process.env.LASTFM_API_KEY
    serveLlm(2000, asked => asked.includes('Artist 11'))
    const res = await settle(post(names(15)))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ partial: true, stats: { requested: 15, llm: 10, untagged: 5 } })
    expect(body.detail).toMatch(/took too long/)
    expect(elapsed()).toBeGreaterThanOrEqual(TAGS_DEADLINE_MS)
    expect(elapsed()).toBeLessThan(TAGS_DEADLINE_MS + CACHE_WRITE_GRACE_MS)
    expect(ctx.repo.artistTags.has('artist 1')).toBe(true)
    expect(ctx.repo.artistTags.has('artist 11')).toBe(false)
  })

  it('stays under ~50 s even when the cache and every upstream hang', async () => {
    serveLastfm(0, () => 'hang')
    serveLlm(0, () => true)
    ctx.repo.getArtistTags = () => new Promise(() => {})
    ctx.repo.upsertArtistTags = () => new Promise(() => {})
    const res = await settle(post(names(30)))
    expect(res.status).toBe(200)
    expect((await res.json()).stats).toMatchObject({ requested: 30, untagged: 30 })
    expect(elapsed()).toBeLessThanOrEqual(TAGS_DEADLINE_MS + CACHE_WRITE_GRACE_MS + 100)
    expect(elapsed()).toBeLessThan(50_000)
  })

  it(`starts no LLM chunk, and takes no LLM call from the budgets, with less than ${LLM_MIN_TIME_MS / 1000} s left`, async () => {
    delete process.env.LASTFM_API_KEY
    // 18 chunks, 8 at a time, 20.5 s each: the last two would get a slot at
    // 41 s, 4 s before the deadline
    const llm = serveLlm(20_500)
    const res = await settle(post(names(180)))
    const body = await res.json()
    expect(llm).toHaveLength(2 * LLM_CONCURRENCY)
    expect(Math.max(...llm.map(c => c.at))).toBeLessThan(TAGS_DEADLINE_MS - LLM_MIN_TIME_MS)
    expect([...ctx.repo.llmUsage.values()]).toEqual([2 * LLM_CONCURRENCY])
    expect(body).toMatchObject({ partial: true, stats: { requested: 180, llm: 160, untagged: 20 } })
    expect(body.detail).toMatch(/took too long/)
  })

  it('keeps cache writes still running when the response goes alive past it (waitUntil)', async () => {
    // As on Vercel: the request context that @vercel/functions' waitUntil uses
    const kept: Promise<unknown>[] = []
    const CONTEXT = Symbol.for('@vercel/request-context')
    const g = globalThis as Record<symbol, unknown>
    g[CONTEXT] = { get: () => ({ waitUntil: (p: Promise<unknown>) => kept.push(p) }) }
    try {
      delete process.env.LASTFM_API_KEY
      serveLlm(100)
      let finish!: () => void
      const upsert = ctx.repo.upsertArtistTags.bind(ctx.repo)
      ctx.repo.upsertArtistTags = rows => new Promise<void>(resolve => (finish = () => resolve(upsert(rows))))
      const res = await settle(post(names(5)))
      expect(res.status).toBe(200)
      expect(elapsed()).toBeGreaterThanOrEqual(CACHE_WRITE_GRACE_MS) // waited the grace period, then answered
      expect(kept).toHaveLength(1)
      expect(ctx.repo.artistTags.size).toBe(0)
      let settled = false
      void kept[0].then(() => (settled = true))
      finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(true)
      expect(ctx.repo.artistTags.size).toBe(5)
    } finally {
      delete g[CONTEXT]
    }
  })

  it('writes each finished LLM chunk to the cache at once, not at the end', async () => {
    delete process.env.LASTFM_API_KEY
    serveLlm(1000, asked => asked.includes('Artist 11'))
    const pending = post(names(15))
    await vi.advanceTimersByTimeAsync(1500)
    // the first chunk is cached while the second is still running
    expect(ctx.repo.artistTags.has('artist 1')).toBe(true)
    expect(ctx.repo.artistTags.has('artist 10')).toBe(true)
    expect(ctx.repo.artistTags.has('artist 11')).toBe(false)
    await settle(pending)
  })

  it('writes Last.fm results as soon as the Last.fm phase ends', async () => {
    serveLastfm(100)
    serveLlm(0, () => true) // the LLM never answers
    const pending = post(names(30))
    await vi.advanceTimersByTimeAsync(LASTFM_BUDGET_MS + 100)
    expect(ctx.repo.artistTags.has('artist 1')).toBe(true)
    await settle(pending)
  })
})

describe('the browser going away (request.signal)', () => {
  const postWith = (artists: string[], signal: AbortSignal) =>
    tags(req('POST', '/api/tags', { cookie: sessionCookie(ctx), json: { artists, artists_token: signed(artists) }, signal }))
  const llmCallsTaken = () => [...ctx.repo.llmUsage.values()].reduce((a, b) => a + b, 0)

  it('aborts the Last.fm and LLM calls under way, and starts and takes no more', async () => {
    const log = serveLastfm(200)
    // An LLM that answers only when aborted
    const signals: AbortSignal[] = []
    ctx.upstream.on('POST', OPENAI_CHAT, async request => {
      signals.push(request.signal)
      return aborted(request)
    })
    const client = new AbortController()
    const pending = postWith(names(60), client.signal)
    await vi.advanceTimersByTimeAsync(500)
    const started = { lastfm: log.starts.length, llm: signals.length }
    expect(started.lastfm).toBeGreaterThan(0)
    expect(started.llm).toBeGreaterThan(0)
    expect(llmCallsTaken()).toBe(started.llm)

    client.abort()
    const abortedAt = elapsed()
    const res = await settle(pending, 10)
    expect(elapsed() - abortedAt).toBeLessThan(100) // nothing waited for
    expect(signals.every(s => s.aborted)).toBe(true)
    expect(log.starts).toHaveLength(started.lastfm)
    expect(signals).toHaveLength(started.llm)
    expect(llmCallsTaken()).toBe(started.llm)
    expect(res.status).toBe(200) // nobody reads it
  })

  it('does nothing at all for a request that is already aborted: no lookups, no charges', async () => {
    const log = serveLastfm(200)
    const llm = serveLlm(100)
    const client = new AbortController()
    client.abort()
    await settle(postWith(names(30), client.signal))
    expect(log.starts).toHaveLength(0)
    expect(llm).toHaveLength(0)
    expect(llmCallsTaken()).toBe(0)
    expect([...ctx.repo.rateLimits.keys()].some(k => k.startsWith('tags:'))).toBe(false)
  })
})
