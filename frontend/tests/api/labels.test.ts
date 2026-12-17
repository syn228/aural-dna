import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LABEL_SYSTEM_PROMPT, type LabelCluster, TopLevelEntryScanner, clearLabelCache } from '../../api/_lib/labels.ts'
import { LIMITS } from '../../api/_lib/limits.ts'
import { POST as labels } from '../../api/labels.ts'
import {
  OPENAI_CHAT,
  chatCompletionStream,
  deferred,
  jsonResponse,
  ndjsonLines,
  openaiBody,
  req,
  sessionCookie,
  useApiTestContext,
} from './helpers.ts'

const ctx = useApiTestContext()
beforeEach(() => clearLabelCache())
afterEach(() => vi.restoreAllMocks())

function cluster(id: number, genres: string[], trackIds: string[]): LabelCluster {
  return {
    cluster_id: id,
    top_genres: genres,
    track_count: trackIds.length,
    tracks: trackIds.map(t => ({ track_id: t, track_name: `Song ${t}`, artist_name: `Artist ${t}` })),
  }
}

const CLUSTERS = [
  cluster(0, ['jazz', 'bebop'], ['a1', 'a2', 'a3']),
  cluster(1, ['techno', 'house'], ['b1', 'b2']),
  cluster(2, ['folk'], Array.from({ length: 12 }, (_, i) => `c${i}`)),
]

const MODEL_JSON = {
  0: { label: 'Blue Hour Regulars', description: 'You like it smoky. Late sets suit you.' },
  1: { label: 'Strobe Light Pilgrims', description: 'You chase the drop. Then you chase the next one.' },
  2: { label: 'Campfire Chroniclers', description: 'You love a story. Acoustic ones best.' },
}

const post = (clusters: unknown, cookie = sessionCookie(ctx)) => labels(req('POST', '/api/labels', { cookie, json: { clusters } }))

async function readAll(res: Response) {
  const out = []
  for await (const line of ndjsonLines(res)) out.push(line)
  return out
}

/** Stream the model's JSON in small pieces. */
function serveStream(json: object = MODEL_JSON, pieceSize = 7, gate?: (i: number) => Promise<void>) {
  const text = JSON.stringify(json)
  const parts = text.match(new RegExp(`[\\s\\S]{1,${pieceSize}}`, 'g'))!
  ctx.upstream.on('POST', OPENAI_CHAT, () => chatCompletionStream(parts, gate))
  return parts
}

describe('TopLevelEntryScanner', () => {
  it('emits each top-level object value once it is complete, whatever the chunking', () => {
    const text = '{"0": {"label": "A {tricky} \\"one\\"", "description": "x"}, "skip": "str", "1": {"label":"B","n":[1,{"d":2}]}, "2": {}}'
    for (const size of [1, 2, 3, 5, 8, 13, text.length]) {
      const scanner = new TopLevelEntryScanner()
      const seen: [string, unknown][] = []
      for (let i = 0; i < text.length; i += size) seen.push(...scanner.push(text.slice(i, i + size)))
      expect(seen, `size ${size}`).toEqual([
        ['0', { label: 'A {tricky} "one"', description: 'x' }],
        ['1', { label: 'B', n: [1, { d: 2 }] }],
        ['2', {}],
      ])
    }
  })

  it('emits the first entry before the rest has arrived', () => {
    const scanner = new TopLevelEntryScanner()
    expect(scanner.push('{"0": {"label": "A"')).toEqual([])
    expect(scanner.push('}, "1": {"lab')).toEqual([['0', { label: 'A' }]])
  })
})

describe('POST /api/labels', () => {
  it('streams one NDJSON line per cluster as the model writes them, then done', async () => {
    const parts = serveStream()
    // Hold the model's stream after the first cluster's entry is complete
    const firstEntryEnd = JSON.stringify(MODEL_JSON).indexOf('}') + 1
    const holdAt = Math.ceil(firstEntryEnd / 7) + 1
    const release = deferred()
    ctx.upstream.on('POST', OPENAI_CHAT, () => chatCompletionStream(parts, i => (i === holdAt ? release.promise : Promise.resolve())))

    const res = await post(CLUSTERS)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-store')

    const lines = ndjsonLines(res)
    const first = await lines.next()
    // cluster 0's name arrived while the model was still writing
    expect(first.value).toEqual({ type: 'label', cluster_id: 0, ...MODEL_JSON[0], source: 'llm' })
    release.resolve()
    const rest = []
    for await (const line of lines) rest.push(line)
    expect(rest).toEqual([
      { type: 'label', cluster_id: 1, ...MODEL_JSON[1], source: 'llm' },
      { type: 'label', cluster_id: 2, ...MODEL_JSON[2], source: 'llm' },
      { type: 'done', fallback: false },
    ])
  })

  it('aborts the model call when the browser cancels the response, and writes nothing after', async () => {
    const text = JSON.stringify(MODEL_JSON)
    const parts = text.match(/[\s\S]{1,7}/g)!
    const holdAt = Math.ceil((text.indexOf('}') + 1) / 7) + 1
    const hold = deferred()
    let upstream: AbortSignal | undefined
    ctx.upstream.on('POST', OPENAI_CHAT, request => {
      upstream = request.signal
      const res = chatCompletionStream(parts, i => (i === holdAt ? hold.promise : Promise.resolve()))
      // Like a real fetch: aborting the request errors the body being read
      const reader = res.body!.getReader()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          request.signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
        },
        async pull(controller) {
          const { done, value } = await reader.read()
          if (done) controller.close()
          else controller.enqueue(value)
        },
      })
      return new Response(body, { headers: res.headers })
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const enqueue = vi.spyOn(ReadableStreamDefaultController.prototype, 'enqueue')
    const ours = () => enqueue.mock.calls.filter(([chunk]) => new TextDecoder().decode(chunk as Uint8Array).startsWith('{"type"')).length

    const res = await post(CLUSTERS)
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain('Blue Hour Regulars')
    expect(upstream?.aborted).toBe(false)
    const written = ours()

    await reader.cancel()
    await vi.waitFor(() => expect(upstream?.aborted).toBe(true))
    hold.resolve()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(ours()).toBe(written) // no fallback names, no "done" line
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('labelling failed'))
    expect(ctx.upstream.callsTo(OPENAI_CHAT)).toHaveLength(1) // not retried
  })

  it('aborts the model call when the request is aborted (Vercel: the browser disconnected), and ends the stream', async () => {
    const text = JSON.stringify(MODEL_JSON)
    const parts = text.match(/[\s\S]{1,7}/g)!
    const holdAt = Math.ceil((text.indexOf('}') + 1) / 7) + 1
    const hold = deferred()
    let upstream: AbortSignal | undefined
    ctx.upstream.on('POST', OPENAI_CHAT, request => {
      upstream = request.signal
      return chatCompletionStream(parts, i => (i === holdAt ? hold.promise : Promise.resolve()))
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const client = new AbortController()
    const res = await labels(req('POST', '/api/labels', { cookie: sessionCookie(ctx), json: { clusters: CLUSTERS }, signal: client.signal }))
    const lines = ndjsonLines(res)
    expect((await lines.next()).value).toMatchObject({ cluster_id: 0, source: 'llm' })

    client.abort()
    await vi.waitFor(() => expect(upstream?.aborted).toBe(true))
    hold.resolve()
    const rest = []
    for await (const line of lines) rest.push(line) // the stream ends: no fallbacks, no "done"
    expect(rest).toEqual([])
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('labelling failed'))
  })

  it('asks nothing, and takes nothing from the LLM budget, for a request already aborted', async () => {
    serveStream()
    process.env.LLM_USER_DAILY_CAP = '1'
    const client = new AbortController()
    client.abort()
    const res = await labels(req('POST', '/api/labels', { cookie: sessionCookie(ctx), json: { clusters: CLUSTERS }, signal: client.signal }))
    expect(await readAll(res)).toEqual([])
    expect(ctx.upstream.callsTo(OPENAI_CHAT)).toHaveLength(0)
    // the user's single LLM call for today is still there
    const next = await readAll(await post(CLUSTERS))
    expect(next.at(-1)).toEqual({ type: 'done', fallback: false })
    expect(ctx.upstream.callsTo(OPENAI_CHAT)).toHaveLength(1)
  })

  it('uses the Python backend’s prompt: genres, up to 8 sample tracks, track count', async () => {
    serveStream()
    await readAll(await post(CLUSTERS))
    const body = openaiBody(ctx.upstream.callsTo(OPENAI_CHAT)[0])
    expect(body).toMatchObject({ model: 'gpt-4o-mini', temperature: 0.7, stream: true, response_format: { type: 'json_object' } })
    expect(body.messages[0]).toEqual({ role: 'system', content: LABEL_SYSTEM_PROMPT })
    const [intro, ...json] = body.messages[1].content.split('\n')
    expect(intro).toBe('Label the following sonic clusters:')
    const summaries = JSON.parse(json.join('\n'))
    expect(summaries['2']).toEqual({
      top_genres: ['folk'],
      sample_tracks: Array.from({ length: 8 }, (_, i) => `Song c${i} — Artist c${i}`),
      track_count: 12,
    })
    expect(json[1]).toBe('  "0": {') // json.dumps(..., indent=2)
  })

  it('serves repeat requests for the same tracks from the cache', async () => {
    serveStream()
    await readAll(await post(CLUSTERS))
    const again = await readAll(await post([CLUSTERS[1], CLUSTERS[0]]))
    expect(again).toEqual([
      { type: 'label', cluster_id: 1, ...MODEL_JSON[1], source: 'cache' },
      { type: 'label', cluster_id: 0, ...MODEL_JSON[0], source: 'cache' },
      { type: 'done', fallback: false },
    ])
    expect(ctx.upstream.callsTo(OPENAI_CHAT)).toHaveLength(1)
  })

  it('never reuses a label for another library whose cluster only shares the genres', async () => {
    serveStream()
    await readAll(await post([CLUSTERS[0]]))
    // Same genres and size, different tracks: another user's library
    const other = cluster(0, ['jazz', 'bebop'], ['z1', 'z2', 'z3'])
    serveStream({ 0: { label: 'Someone Else', description: 'Not yours.' } })
    const lines = await readAll(await post([other]))
    expect(lines[0]).toMatchObject({ label: 'Someone Else', source: 'llm' })
    expect(ctx.upstream.callsTo(OPENAI_CHAT)).toHaveLength(2)
    // Track order does not matter for the key
    const reordered = { ...CLUSTERS[0], tracks: [...CLUSTERS[0].tracks].reverse() }
    expect((await readAll(await post([reordered])))[0]).toMatchObject({ label: 'Blue Hour Regulars', source: 'cache' })
  })

  it('mixes cached and new clusters: cached first, one model call for the rest', async () => {
    serveStream({ 0: MODEL_JSON[0] })
    await readAll(await post([CLUSTERS[0]]))
    serveStream({ 1: MODEL_JSON[1] })
    const lines = await readAll(await post([CLUSTERS[0], CLUSTERS[1]]))
    expect(lines.map(l => [l.cluster_id, l.source])).toEqual([[0, 'cache'], [1, 'llm'], [undefined, undefined]])
    expect(Object.keys(JSON.parse(openaiBody(ctx.upstream.callsTo(OPENAI_CHAT)[1]).messages[1].content.split('\n').slice(1).join('\n')))).toEqual(['1'])
  })

  it('fills in defaults for clusters the model skipped or left without a name', async () => {
    serveStream({ 0: { label: '  Spaced Out  ' }, 2: { description: 'Only a description.' } })
    const lines = await readAll(await post(CLUSTERS))
    expect(lines).toEqual([
      {
        type: 'label', cluster_id: 0, label: 'Spaced Out', source: 'llm',
        description: 'A distinctive cluster built around jazz, bebop. This archetype reflects a consistent and recognisable corner of your musical taste.',
      },
      { type: 'label', cluster_id: 2, label: 'Sonic Archetype 2', description: 'Only a description.', source: 'llm' },
      {
        type: 'label', cluster_id: 1, label: 'Sonic Archetype 1', source: 'llm',
        description: 'A distinctive cluster built around techno, house. This archetype reflects a consistent and recognisable corner of your musical taste.',
      },
      { type: 'done', fallback: false },
    ])
  })

  it('accepts a model answer wrapped in another object', async () => {
    ctx.upstream.on('POST', OPENAI_CHAT, () => chatCompletionStream([JSON.stringify({ clusters: { 1: MODEL_JSON[1] } })]))
    const lines = await readAll(await post([CLUSTERS[1]]))
    expect(lines[0]).toMatchObject({ cluster_id: 1, label: 'Strobe Light Pilgrims', source: 'llm' })
  })

  it('falls back to generic names when the model call fails, and does not cache them', async () => {
    ctx.upstream.on('POST', OPENAI_CHAT, () => jsonResponse({ error: { message: 'nope' } }, 400))
    const lines = await readAll(await post(CLUSTERS.slice(0, 2)))
    expect(lines).toEqual([
      expect.objectContaining({ cluster_id: 0, label: 'Sonic Archetype 0', source: 'fallback' }),
      expect.objectContaining({ cluster_id: 1, label: 'Sonic Archetype 1', source: 'fallback' }),
      { type: 'done', fallback: true },
    ])
    serveStream()
    const retry = await readAll(await post(CLUSTERS.slice(0, 2)))
    expect(retry[0]).toMatchObject({ label: 'Blue Hour Regulars', source: 'llm' })
  })

  it('falls back when the stream breaks off, keeping what already arrived', async () => {
    const text = JSON.stringify(MODEL_JSON)
    const cut = text.indexOf('"1"')
    ctx.upstream.on('POST', OPENAI_CHAT, () => {
      const encoder = new TextEncoder()
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: { content: text.slice(0, cut) }, finish_reason: null }] })}\n\n`))
          setTimeout(() => controller.error(new Error('connection reset')), 20)
        },
      })
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    })
    const lines = await readAll(await post(CLUSTERS))
    expect(lines.map(l => [l.cluster_id, l.source])).toEqual([[0, 'llm'], [1, 'fallback'], [2, 'fallback'], [undefined, undefined]])
    expect(lines.at(-1)).toEqual({ type: 'done', fallback: true })
  })

  it('uses fallbacks without OPENAI_API_KEY', async () => {
    delete process.env.OPENAI_API_KEY
    const lines = await readAll(await post([CLUSTERS[0]]))
    expect(lines).toEqual([expect.objectContaining({ source: 'fallback' }), { type: 'done', fallback: true }])
    expect(ctx.upstream.calls).toHaveLength(0)
  })

  it('answers 429 when the daily LLM budget is spent, unless everything is cached', async () => {
    serveStream()
    await readAll(await post([CLUSTERS[0]]))
    process.env.LLM_DAILY_CAP = '1'
    const res = await post([CLUSTERS[1]])
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe(String(12 * 3600))
    expect((await res.json()).detail).toMatch(/budget/)
    expect((await post([CLUSTERS[0]])).status).toBe(200)
  })

  it('answers 429 once the user’s own daily LLM quota is spent; others still get names', async () => {
    process.env.LLM_USER_DAILY_CAP = '1'
    serveStream()
    await readAll(await post([CLUSTERS[0]]))
    const res = await post([CLUSTERS[1]])
    expect(res.status).toBe(429)
    expect((await res.json()).detail).toMatch(/your share of today/)
    expect(res.headers.get('retry-after')).toBe(String(12 * 3600))
    const other = await post([CLUSTERS[1]], sessionCookie(ctx, { uid: 'user-2' }))
    expect(other.status).toBe(200)
    await readAll(other)
  })

  it('is rate-limited per user', async () => {
    serveStream()
    for (let i = 0; i < LIMITS.labels.perOwner; i++) await readAll(await post([CLUSTERS[0]]))
    const res = await post([CLUSTERS[0]])
    expect(res.status).toBe(429)
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  it('validates input and needs a session', async () => {
    const bad: unknown[] = [
      undefined,
      [],
      Array.from({ length: 9 }, (_, i) => cluster(i, ['x'], ['t'])),
      [{ ...CLUSTERS[0], cluster_id: -1 }],
      [{ ...CLUSTERS[0], cluster_id: 1.5 }],
      [CLUSTERS[0], CLUSTERS[0]],
      [{ ...CLUSTERS[0], top_genres: 'jazz' }],
      [{ ...CLUSTERS[0], tracks: [] }],
      [{ ...CLUSTERS[0], tracks: [{ track_id: 'x'.repeat(65), track_name: 'a', artist_name: 'b' }] }],
      [{ ...CLUSTERS[0], tracks: [{ track_id: 't', track_name: 7, artist_name: 'b' }] }],
      [cluster(0, ['x'], Array.from({ length: 1001 }, (_, i) => `t${i}`))],
    ]
    for (const clusters of bad) expect((await post(clusters)).status, JSON.stringify(clusters)?.slice(0, 60)).toBe(400)
    expect((await labels(req('POST', '/api/labels', { json: { clusters: CLUSTERS } }))).status).toBe(401)
    expect(ctx.upstream.calls).toHaveLength(0)
  })
})
