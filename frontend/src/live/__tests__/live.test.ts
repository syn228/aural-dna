import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, apiFetch, apiJson, errorMessage, NETWORK_MESSAGE } from '../api.ts'
import { streamLabels, type StreamedLabel } from '../labelsStream.ts'
import { computeAnalysis, type Step } from '../pipeline.ts'
import { forgetAllAnalyses, forgetAnalysis, rememberAnalysis, savedAnalysisFor } from '../storage.ts'
import { runEngine } from '../../engine/engine.ts'
import type { EngineTrack } from '../../engine/types.ts'

vi.mock('../../engine/client.ts', () => ({
  analyseTracks: vi.fn(async (tracks: EngineTrack[]) => runEngine(tracks)),
}))

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

class MemoryStorage {
  map = new Map<string, string>()
  getItem(k: string) {
    return this.map.get(k) ?? null
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v))
  }
  removeItem(k: string) {
    this.map.delete(k)
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('api errors', () => {
  it('prefers the server’s detail, but always friendly text for 401', () => {
    expect(errorMessage(400, 'Invalid analysis: tracks.', null)).toBe('Invalid analysis: tracks.')
    expect(errorMessage(401, 'Not authenticated', null)).toMatch(/session has expired/)
    expect(errorMessage(502, null, null)).toMatch(/server is busy/)
    expect(errorMessage(418, null, null)).toMatch(/error 418/)
  })

  it('says when to retry after a 429', () => {
    expect(errorMessage(429, 'Slow down.', '30')).toBe('Slow down. You can try again in about 30 seconds.')
    expect(errorMessage(429, 'Slow down.', '600')).toMatch(/about 10 minutes\.$/)
    expect(errorMessage(429, 'Slow down.', '36000')).toMatch(/about 10 hours\.$/)
  })

  it('throws ApiError with status and Retry-After; network failures get a generic message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'Too many.' }, 429, { 'retry-after': '5' })))
    const err = await apiFetch('/api/x').catch(e => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).toMatchObject({ status: 429, retryAfter: 5, message: 'Too many. You can try again in about 5 seconds.' })

    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>Bad gateway</html>', { status: 504 })))
    await expect(apiFetch('/api/x')).rejects.toMatchObject({ status: 504, message: expect.stringMatching(/busy/) })

    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))
    await expect(apiFetch('/api/x')).rejects.toMatchObject({ status: undefined, message: NETWORK_MESSAGE })
  })

  it('sends JSON bodies same-origin and rejects non-JSON success bodies', async () => {
    const fetchMock = vi.fn(async () => new Response('not json'))
    vi.stubGlobal('fetch', fetchMock)
    await expect(apiJson('/api/x', { method: 'POST', json: { a: 1 } })).rejects.toThrow(/unexpected response/)
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{"a":1}' })
    expect(init.headers).toEqual({ 'content-type': 'application/json' })
  })

  it('times out with a friendly message, but passes the caller’s own abort through', async () => {
    const hang = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))),
    )
    vi.stubGlobal('fetch', hang)
    await expect(apiFetch('/api/x', { timeoutMs: 10 })).rejects.toThrow(/took too long/)

    const controller = new AbortController()
    const pending = apiFetch('/api/x', { signal: controller.signal })
    controller.abort(new DOMException('stop', 'AbortError'))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('saved analysis ids in localStorage', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', new MemoryStorage())
  })

  const future = new Date(Date.now() + 86_400_000).toISOString()
  const past = new Date(Date.now() - 1000).toISOString()

  it('keeps one per user, newest first, and ignores expired ones', () => {
    rememberAnalysis({ id: 'a1', user: 'alice', expires_at: future })
    rememberAnalysis({ id: 'b1', user: 'bob', expires_at: future })
    rememberAnalysis({ id: 'a2', user: 'alice', expires_at: future })
    expect(savedAnalysisFor('alice')?.id).toBe('a2')
    expect(savedAnalysisFor('bob')?.id).toBe('b1')
    expect(savedAnalysisFor('carol')).toBeNull()
    expect(JSON.parse(localStorage.getItem('aural-dna:analyses')!).map((r: { id: string }) => r.id)).toEqual(['a2', 'b1'])

    rememberAnalysis({ id: 'c1', user: 'carol', expires_at: past })
    expect(savedAnalysisFor('carol')).toBeNull()
  })

  it('forgets one id, or all of them', () => {
    rememberAnalysis({ id: 'a1', user: 'alice', expires_at: future })
    rememberAnalysis({ id: 'b1', user: 'bob', expires_at: future })
    forgetAnalysis('a1')
    expect(savedAnalysisFor('alice')).toBeNull()
    expect(savedAnalysisFor('bob')?.id).toBe('b1')
    forgetAllAnalyses()
    expect(localStorage.getItem('aural-dna:analyses')).toBeNull()
  })

  it('survives garbage and unavailable storage', () => {
    localStorage.setItem('aural-dna:analyses', '{not json')
    expect(savedAnalysisFor('alice')).toBeNull()
    localStorage.setItem('aural-dna:analyses', JSON.stringify([null, { id: 1 }, { id: 'x', user: 'alice', expires_at: future }]))
    expect(savedAnalysisFor('alice')?.id).toBe('x')

    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {
        throw new Error('QuotaExceeded')
      },
      removeItem: () => {},
    })
    expect(savedAnalysisFor('alice')).toBeNull()
    expect(() => rememberAnalysis({ id: 'a', user: 'alice', expires_at: future })).not.toThrow()
  })
})

describe('streamLabels', () => {
  function ndjsonResponse(chunks: string[]) {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c))
        controller.close()
      },
    })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } })
  }

  it('calls back per label, across chunk boundaries and multi-byte characters', async () => {
    const line1 = JSON.stringify({ type: 'label', cluster_id: 0, label: 'Café Nights ☕', description: 'd0', source: 'llm' }) + '\n'
    const line2 = JSON.stringify({ type: 'label', cluster_id: 1, label: 'B', description: 'd1', source: 'cache' }) + '\n'
    const done = JSON.stringify({ type: 'done', fallback: false })
    // Split inside the multi-byte "é" and mid-line; no trailing newline on the last line
    const bytes = new TextEncoder().encode(line1 + line2 + done)
    const cut1 = new TextEncoder().encode(line1.slice(0, line1.indexOf('é'))).length + 1
    const chunks = [bytes.slice(0, cut1), bytes.slice(cut1, cut1 + 40), bytes.slice(cut1 + 40)]
    const fetchMock = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) controller.enqueue(c)
          controller.close()
        },
      })
      return new Response(body)
    })
    vi.stubGlobal('fetch', fetchMock)

    const got: StreamedLabel[] = []
    const result = await streamLabels({ clusters: [] }, l => got.push(l))
    expect(got.map(l => [l.cluster_id, l.label, l.source])).toEqual([
      [0, 'Café Nights ☕', 'llm'],
      [1, 'B', 'cache'],
    ])
    expect(result).toEqual({ fallback: false })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/labels')
    expect(init.method).toBe('POST')
  })

  it('reports fallback names', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      ndjsonResponse([
        '{"type":"label","cluster_id":0,"label":"Sonic Archetype 0","description":"x","source":"fallback"}\n',
        '{"type":"done","fallback":true}\n',
      ]),
    ))
    const got: StreamedLabel[] = []
    expect(await streamLabels({}, l => got.push(l))).toEqual({ fallback: true })
    expect(got).toHaveLength(1)
  })

  it('throws the friendly error when the server refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'Today’s budget is used up.' }, 429, { 'retry-after': '60' })))
    await expect(streamLabels({}, () => {})).rejects.toMatchObject({ status: 429, message: /budget/ })
  })
})

describe('computeAnalysis', () => {
  const genres = [['indie rock', 'rock'], ['hip hop', 'rap'], ['jazz', 'soul'], ['techno', 'house']]
  const libraryTracks = Array.from({ length: 24 }, (_, i) => ({
    track_id: `t${i}`,
    track_name: `Song ${i}`,
    artist_name: `Artist ${i % 8}`,
    album_art_url: null,
    spotify_url: `https://open.spotify.com/track/t${i}`,
    time_ranges: ['short_term'],
  }))
  const tags = Object.fromEntries(Array.from({ length: 8 }, (_, a) => [`Artist ${a}`, genres[a % 4]]))

  function routes(overrides: { tags?: unknown; library?: unknown } = {}) {
    const calls: { url: string; body?: unknown }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
        if (url === '/api/library/spotify') {
          return json(
            overrides.library ?? {
              tracks: libraryTracks,
              stats: { total_fetched: 40, total_after_dedup: 24 },
              artists: Array.from({ length: 8 }, (_, a) => `Artist ${a}`),
              artists_token: 'a1.signed.set',
            },
          )
        }
        if (url === '/api/tags') return json(overrides.tags ?? { tags, stats: { requested: 8, untagged: 0 } })
        return json({ detail: 'nope' }, 404)
      }),
    )
    return calls
  }

  it('fetches, tags, maps — reporting each step — and returns a saveable payload', async () => {
    const calls = routes()
    const seen: Step[][] = []
    const { payload, notice } = await computeAnalysis(steps => seen.push(steps))

    expect(calls.map(c => c.url)).toEqual(['/api/library/spotify', '/api/tags'])
    // the artists and the signature over them, exactly as the library route sent them
    expect(calls[1].body).toEqual({ artists: Array.from({ length: 8 }, (_, a) => `Artist ${a}`), artists_token: 'a1.signed.set' })
    expect(seen.map(s => s.map(x => `${x.key}:${x.done ? 'done' : 'busy'}`).join(' '))).toEqual([
      'fetch:busy',
      'fetch:done',
      'fetch:done tag:busy',
      'fetch:done tag:done',
      'fetch:done tag:done map:busy',
      'fetch:done tag:done map:done',
    ])
    expect(seen.at(-1)!.map(s => s.text)).toEqual(['Fetched your top 24 tracks', 'Tagged 8 artists', 'Mapped 24 tracks'])
    expect(seen[2][1].text).toBe('Tagging 8 artists with genres…')

    expect(payload.tracks).toHaveLength(24)
    expect(payload.ingest).toEqual({ total_fetched: 40, total_after_dedup: 24, total_after_drop: 24 })
    expect(payload.tracks[0].genres).toEqual(genres[0])
    expect(notice).toBeNull()
  })

  it('leaves out untagged tracks and says so, with the server’s partial-tagging note', async () => {
    const partialTags = { ...tags }
    delete partialTags['Artist 7']
    routes({ tags: { tags: partialTags, stats: { requested: 8, untagged: 1 }, partial: true, detail: 'Some artists could not be tagged today.' } })
    const seen: Step[][] = []
    const { payload, notice } = await computeAnalysis(steps => seen.push(steps))
    expect(seen.at(-1)![1].text).toBe('Tagged 7 of 8 artists')
    expect(payload.tracks).toHaveLength(21)
    expect(payload.meta.n_dropped).toBe(3)
    expect(notice).toBe('Some artists could not be tagged today. 3 tracks without genre tags were left out.')
  })

  it('refuses to map a library with no genres', async () => {
    routes({ tags: { tags: {}, stats: { requested: 8, untagged: 8 } } })
    await expect(computeAnalysis(() => {})).rejects.toMatchObject({ status: 422, message: /nothing to map/ })
  })

  it('passes API errors through', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'Spotify is rate limiting us.' }, 429)))
    await expect(computeAnalysis(() => {})).rejects.toMatchObject({ status: 429, message: 'Spotify is rate limiting us.' })
  })
})
