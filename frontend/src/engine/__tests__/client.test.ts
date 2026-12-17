import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { analyseTracks, createEngineClient, DEFAULT_IDLE_TIMEOUT_MS, MAX_RESENDS, SHARED_TIMEOUT_MS, WARM_UP_TRACKS, warmUpEngine } from '../client.ts'
import type { EngineRequest, EngineResponse, EngineResult, EngineTrack } from '../types.ts'

/** Stand-in for a dedicated Worker: records messages, replies on demand. */
class MockWorker {
  static instances: MockWorker[] = []
  onmessage: ((event: { data: EngineResponse }) => void) | null = null
  onmessageerror: ((event: unknown) => void) | null = null
  onerror: ((event: { message: string; preventDefault(): void }) => void) | null = null
  posted: EngineRequest[] = []
  terminated = false
  url: URL

  constructor(url: URL) {
    this.url = url
    MockWorker.instances.push(this)
  }

  postMessage(message: EngineRequest) {
    if (this.terminated) throw new Error('posted to a terminated worker')
    this.posted.push(message)
  }

  terminate() {
    this.terminated = true
  }

  /** Report that the worker has begun the request with the given id (or the latest one). */
  start(id = this.posted.at(-1)!.id) {
    this.onmessage?.({ data: { id, type: 'started' } })
  }

  /** Answer the request with the given id (or the latest one). */
  reply(id = this.posted.at(-1)!.id, result: EngineResult = fakeResult(id)) {
    this.onmessage?.({ data: { id, type: 'result', result } })
  }

  fail(id: number, message: string) {
    this.onmessage?.({ data: { id, type: 'error', message } })
  }
}

function fakeResult(id: number): EngineResult {
  return {
    by_k: {},
    timings: { encode: 0, pca: 0, projection: 0, kmeans: 0, summarise: 0, total: id },
    meta: { n_tracks: id, n_dropped: 0, n_features: 1, n_components: 1, projection: 'pca' },
  }
}

const TRACKS: EngineTrack[] = [
  { track_id: 'a', track_name: 'A', artist_name: 'X', genres: ['rock'], time_ranges: ['short_term'] },
]

const workers = () => MockWorker.instances

beforeEach(() => {
  MockWorker.instances = []
  vi.stubGlobal('Worker', MockWorker)
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('createEngineClient', () => {
  it('starts the worker on first use and resolves each request with its own result', async () => {
    const client = createEngineClient()
    expect(workers()).toHaveLength(0)

    const first = client.analyse(TRACKS, { kValues: [3] })
    const second = client.analyse(TRACKS)
    expect(workers()).toHaveLength(1)
    const [w] = workers()
    expect(w.url.pathname).toMatch(/worker\.ts$/)
    expect(w.posted.map(m => [m.type, m.options])).toEqual([['analyse', { kValues: [3] }], ['analyse', undefined]])

    const [id1, id2] = w.posted.map(m => m.id)
    w.reply(id2) // out of order
    w.reply(id1)
    const [r1, r2] = await Promise.all([first, second])
    expect(r1.timings.total).toBe(id1)
    expect(r2.timings.total).toBe(id2)
    expect(typeof r1.wallMs).toBe('number')
    expect(workers()).toHaveLength(1) // reused
  })

  it('rejects a request the engine reports as failed, and only that one', async () => {
    const client = createEngineClient()
    const bad = client.analyse(TRACKS)
    const good = client.analyse(TRACKS)
    const [w] = workers()
    w.fail(w.posted[0].id, 'None of the tracks has genre data.')
    await expect(bad).rejects.toThrow('None of the tracks has genre data.')
    w.reply(w.posted[1].id)
    await expect(good).resolves.toMatchObject({ meta: { n_tracks: w.posted[1].id } })
  })

  it('fails every request in flight when the worker crashes, then starts a new worker', async () => {
    const client = createEngineClient()
    const a = client.analyse(TRACKS)
    const b = client.analyse(TRACKS)
    const preventDefault = vi.fn()
    workers()[0].onerror!({ message: 'boom', preventDefault })
    await expect(a).rejects.toThrow('boom')
    await expect(b).rejects.toThrow('boom')
    expect(preventDefault).toHaveBeenCalled()
    expect(workers()[0].terminated).toBe(true)

    const c = client.analyse(TRACKS)
    expect(workers()).toHaveLength(2)
    workers()[1].reply()
    await expect(c).resolves.toBeDefined()
  })

  it('fails every request in flight on a messageerror', async () => {
    const client = createEngineClient()
    const a = client.analyse(TRACKS)
    const b = client.analyse(TRACKS)
    workers()[0].onmessageerror!({})
    await expect(a).rejects.toThrow('could not be read')
    await expect(b).rejects.toThrow('could not be read')
    expect(workers()[0].terminated).toBe(true)

    const c = client.analyse(TRACKS)
    expect(workers()).toHaveLength(2)
    workers()[1].reply()
    await expect(c).resolves.toBeDefined()
  })

  it('times a request out, terminates the busy worker and re-sends the others to a new one', async () => {
    const client = createEngineClient()
    const slow = client.analyse(TRACKS, undefined, { timeoutMs: 5_000 })
    const queued = client.analyse(TRACKS)
    const [old] = workers()
    const queuedId = old.posted[1].id
    old.start(old.posted[0].id)

    vi.advanceTimersByTime(4_999)
    expect(old.terminated).toBe(false)
    vi.advanceTimersByTime(1)
    await expect(slow).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(old.terminated).toBe(true)

    expect(workers()).toHaveLength(2)
    const fresh = workers()[1]
    expect(fresh.posted.map(m => m.id)).toEqual([queuedId])
    old.reply(queuedId) // a late answer from the terminated worker is ignored
    fresh.reply(queuedId)
    await expect(queued).resolves.toMatchObject({ meta: { n_tracks: queuedId } })
  })

  it('applies the client-wide default timeout and clears it when the answer comes', async () => {
    const client = createEngineClient({ timeoutMs: 1_000 })
    const fast = client.analyse(TRACKS)
    workers()[0].start()
    workers()[0].reply()
    await expect(fast).resolves.toBeDefined()
    vi.advanceTimersByTime(10_000)
    expect(workers()[0].terminated).toBe(false)

    const slow = client.analyse(TRACKS)
    workers()[0].start()
    vi.advanceTimersByTime(1_000)
    await expect(slow).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(workers()[0].terminated).toBe(true)
    expect(workers()).toHaveLength(1) // nothing else in flight: the next request starts one
  })

  it('counts a timeout from when the worker starts the request, not while it is queued', async () => {
    const client = createEngineClient()
    const first = client.analyse(TRACKS, undefined, { timeoutMs: 10_000 })
    const second = client.analyse(TRACKS, undefined, { timeoutMs: 3_000 })
    const [w] = workers()
    const [id1, id2] = w.posted.map(m => m.id)
    let secondSettled = false
    second.then(() => (secondSettled = true), () => (secondSettled = true))

    vi.advanceTimersByTime(60_000) // queued (worker still loading): no timeout runs
    w.start(id1)
    vi.advanceTimersByTime(6_000) // the first runs past the second's timeout
    await Promise.resolve()
    expect(secondSettled).toBe(false)
    expect(w.terminated).toBe(false)
    w.reply(id1)
    await expect(first).resolves.toMatchObject({ meta: { n_tracks: id1 } })

    w.start(id2) // the second's 3 s start now
    vi.advanceTimersByTime(2_999)
    expect(w.terminated).toBe(false)
    w.reply(id2)
    await expect(second).resolves.toMatchObject({ meta: { n_tracks: id2 } })
    vi.advanceTimersByTime(10_000)
    expect(w.terminated).toBe(false)
  })

  it("lets the running request's own timeout govern, and spares the one queued behind it", async () => {
    const client = createEngineClient()
    const first = client.analyse(TRACKS, undefined, { timeoutMs: 10_000 })
    const second = client.analyse(TRACKS, undefined, { timeoutMs: 3_000 })
    const [old] = workers()
    const [id1, id2] = old.posted.map(m => m.id)
    let secondSettled = false
    second.then(() => (secondSettled = true), () => (secondSettled = true))

    old.start(id1)
    vi.advanceTimersByTime(9_999) // well past the second's 3 s
    await Promise.resolve()
    expect(secondSettled).toBe(false)
    expect(old.terminated).toBe(false)
    vi.advanceTimersByTime(1) // the first's own 10 s
    await expect(first).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(old.terminated).toBe(true)

    const fresh = workers()[1]
    expect(fresh.posted.map(m => m.id)).toEqual([id2])
    vi.advanceTimersByTime(5_000) // re-sent, not started yet: still no timeout
    await Promise.resolve()
    expect(secondSettled).toBe(false)
    fresh.start(id2)
    vi.advanceTimersByTime(2_999)
    fresh.reply(id2)
    await expect(second).resolves.toMatchObject({ meta: { n_tracks: id2 } })
  })

  it('re-sends a waiting request once; interrupted again, it fails instead', async () => {
    expect(MAX_RESENDS).toBe(1)
    const client = createEngineClient()
    const a = client.analyse(TRACKS, undefined, { timeoutMs: 1_000 })
    const b = client.analyse(TRACKS, undefined, { timeoutMs: 1_000 })
    const c = client.analyse(TRACKS) // no timeout of its own
    const [w0] = workers()
    const [idA, idB, idC] = w0.posted.map(m => m.id)

    w0.start(idA)
    vi.advanceTimersByTime(1_000)
    await expect(a).rejects.toMatchObject({ name: 'TimeoutError' })
    const w1 = workers()[1]
    expect(w1.posted.map(m => m.id)).toEqual([idB, idC]) // first re-send
    const d = client.analyse(TRACKS) // arrives after that restart
    const idD = w1.posted.at(-1)!.id

    w1.start(idB)
    vi.advanceTimersByTime(1_000)
    await expect(b).rejects.toMatchObject({ name: 'TimeoutError' })
    await expect(c).rejects.toMatchObject({ name: 'InterruptedError' }) // second interruption
    const w2 = workers()[2]
    expect(w2.posted.map(m => m.id)).toEqual([idD]) // its first re-send
    w2.start(idD)
    w2.reply(idD)
    await expect(d).resolves.toMatchObject({ meta: { n_tracks: idD } })
    expect(workers()).toHaveLength(3)
  })

  it('does not start a new worker when every waiting request has used up its re-send', async () => {
    const client = createEngineClient()
    const a = client.analyse(TRACKS, undefined, { timeoutMs: 1_000 })
    const b = client.analyse(TRACKS, undefined, { timeoutMs: 1_000 })
    const c = client.analyse(TRACKS, undefined, { timeoutMs: 1_000 })
    workers()[0].start(workers()[0].posted[0].id)
    vi.advanceTimersByTime(1_000)
    await expect(a).rejects.toMatchObject({ name: 'TimeoutError' })
    workers()[1].start(workers()[1].posted[0].id)
    vi.advanceTimersByTime(1_000)
    await expect(b).rejects.toMatchObject({ name: 'TimeoutError' })
    await expect(c).rejects.toMatchObject({ name: 'InterruptedError' })
    expect(workers()).toHaveLength(2)
    expect(workers()[1].terminated).toBe(true)
  })

  it('stops the worker after the idle period and starts a new one on demand', async () => {
    const client = createEngineClient()
    const a = client.analyse(TRACKS)
    vi.advanceTimersByTime(DEFAULT_IDLE_TIMEOUT_MS * 2) // busy, not idle
    expect(workers()[0].terminated).toBe(false)
    workers()[0].reply()
    await a

    vi.advanceTimersByTime(DEFAULT_IDLE_TIMEOUT_MS - 1)
    expect(workers()[0].terminated).toBe(false)
    const b = client.analyse(TRACKS) // a new request cancels the idle stop
    workers()[0].reply()
    await b
    vi.advanceTimersByTime(DEFAULT_IDLE_TIMEOUT_MS - 1)
    expect(workers()[0].terminated).toBe(false)
    vi.advanceTimersByTime(1)
    expect(workers()[0].terminated).toBe(true)

    const c = client.analyse(TRACKS)
    expect(workers()).toHaveLength(2)
    workers()[1].reply()
    await expect(c).resolves.toBeDefined()
  })

  it('rejects requests in flight when terminated', async () => {
    const client = createEngineClient()
    const a = client.analyse(TRACKS)
    client.terminate()
    await expect(a).rejects.toThrow('stopped')
    expect(workers()[0].terminated).toBe(true)
  })
})

describe('analyseTracks', () => {
  it('shares one lazily started worker between calls', async () => {
    const a = analyseTracks(TRACKS)
    const b = analyseTracks(TRACKS)
    expect(workers()).toHaveLength(1)
    workers()[0].reply(workers()[0].posted[0].id)
    workers()[0].reply(workers()[0].posted[1].id)
    await Promise.all([a, b])
    vi.advanceTimersByTime(DEFAULT_IDLE_TIMEOUT_MS)
    expect(workers()[0].terminated).toBe(true)
  })

  it('times a request out 120 s after the worker starts it, unless told otherwise', async () => {
    expect(SHARED_TIMEOUT_MS).toBe(120_000)
    const a = analyseTracks(TRACKS)
    const [w] = workers()
    w.start()
    vi.advanceTimersByTime(SHARED_TIMEOUT_MS - 1)
    expect(w.terminated).toBe(false)
    vi.advanceTimersByTime(1)
    await expect(a).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(w.terminated).toBe(true)

    const b = analyseTracks(TRACKS, undefined, { timeoutMs: 1_000 })
    const w2 = workers()[1]
    w2.start()
    vi.advanceTimersByTime(1_000)
    await expect(b).rejects.toMatchObject({ name: 'TimeoutError' })
  })

  it('warms up the shared worker with a small analysis that never fails', async () => {
    const warm = warmUpEngine()
    const [w] = workers()
    expect(w.posted[0]).toMatchObject({ type: 'analyse', tracks: WARM_UP_TRACKS, options: { kValues: [3] } })
    w.fail(w.posted[0].id, 'boom')
    await expect(warm).resolves.toBeUndefined()
    // the real analysis then goes to the same worker
    void analyseTracks(TRACKS)
    expect(workers()).toHaveLength(1)
  })
})
