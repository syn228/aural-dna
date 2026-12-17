import { describe, expect, it } from 'vitest'
import { MAX_LABELS_JSON_BYTES, MAX_PAYLOAD_JSON_BYTES, validateLabels } from '../../api/_lib/analysis.ts'
import { getConfig } from '../../api/_lib/config.ts'
import { LIMITS } from '../../api/_lib/limits.ts'
import { SESSION_MAX_AGE_S, ownerKey } from '../../api/_lib/session.ts'
import { DELETE as removeOne, GET as getOne, PATCH as patchOne, PUT as putOne } from '../../api/analyses/[id].ts'
import { DELETE as removeMine, POST as create } from '../../api/analyses/index.ts'
import { GET as latest } from '../../api/analyses/latest.ts'
import { setDeps } from '../../api/_lib/deps.ts'
import { SupabaseRepository } from '../../api/_lib/repo/supabase.ts'
import { jsonResponse, makeSession, req, sessionCookie, useApiTestContext } from './helpers.ts'

const ctx = useApiTestContext()
const DAY = 24 * 3600 * 1000

function makePayload(n = 6, clustersFor = (k: number) => Math.min(k, 3)) {
  const tracks = Array.from({ length: n }, (_, i) => ({
    track_id: `track${i}`,
    track_name: `Song ${i}`,
    artist_name: `Artist ${i % 3}`,
    album_art_url: `https://i.scdn.co/image/ab67616d00001e02${i}`,
    spotify_url: `https://open.spotify.com/track/track${i}`,
    genres: i % 2 ? ['jazz', 'bebop'] : ['techno'],
    time_ranges: ['short_term', 'long_term'],
    x: i * 1.5,
    y: -i,
  }))
  const assign = (k: number) => tracks.map((_, i) => i % clustersFor(k))
  return {
    version: 1,
    tracks,
    clusters_by_k: Object.fromEntries([3, 4, 5, 6, 7, 8].map(k => [String(k), { n_clusters: clustersFor(k), assignments: assign(k) }])),
    explained_variance_pca: 0.873,
    ingest: { total_fetched: 9, total_after_dedup: n + 1, total_after_drop: n },
    meta: { n_dropped: 1, projection: 'umap' },
  }
}

const alice = () => sessionCookie(ctx, { uid: 'alice' })
const bob = () => sessionCookie(ctx, { uid: 'bob' })

async function save(cookie = alice(), payload: unknown = makePayload()) {
  const res = await create(req('POST', '/api/analyses', { cookie, json: payload }))
  return { res, body: await res.json() }
}

const get = (id: string, cookie?: string) => getOne(req('GET', `/api/analyses/${id}`, { cookie }))
const patch = (id: string, labels: unknown, cookie = alice(), handler = patchOne) =>
  handler(req('PATCH', `/api/analyses/${id}`, { cookie, json: { labels } }))

describe('POST /api/analyses', () => {
  it('saves an analysis for 30 days under a random id', async () => {
    const { res, body } = await save()
    expect(res.status).toBe(201)
    expect(body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(Date.parse(body.expires_at) - Date.parse(body.created_at)).toBe(30 * DAY)
    expect(Object.keys(body).sort()).toEqual(['created_at', 'expires_at', 'id'])
    const stored = ctx.repo.analyses.get(body.id)!
    expect(stored.source).toBe('spotify')
    expect(stored.owner_hmac).toBe(ownerKey(getConfig(), makeSession(ctx, { uid: 'alice' })))
  })

  it('stores only known fields', async () => {
    const payload = makePayload() as Record<string, unknown>
    payload.evil = '<script>'
    ;(payload.tracks as Record<string, unknown>[])[0].email = 'x@example.com'
    ;(payload.meta as Record<string, unknown>).owner_hmac = 'forged'
    const { body } = await save(alice(), payload)
    const stored = JSON.stringify(ctx.repo.analyses.get(body.id)!.payload)
    expect(stored).not.toMatch(/evil|email|forged/)
  })

  it.each([
    ['no version', (p: any) => delete p.version],
    ['one track', (p: any) => (p.tracks = p.tracks.slice(0, 1))],
    ['too many tracks', (p: any) => (p.tracks = Array.from({ length: 301 }, (_, i) => ({ ...p.tracks[0], track_id: `t${i}` })))],
    ['a duplicate track id', (p: any) => (p.tracks[1].track_id = p.tracks[0].track_id)],
    ['an odd track id', (p: any) => (p.tracks[0].track_id = '../x')],
    ['a track without genres', (p: any) => (p.tracks[0].genres = [])],
    ['only blank genres', (p: any) => (p.tracks[0].genres = ['', ' '])],
    ['a genre that is not a string', (p: any) => (p.tracks[0].genres = ['jazz', 7])],
    ['a name that is not a string', (p: any) => (p.tracks[0].artist_name = 42)],
    ['an unknown time range', (p: any) => (p.tracks[0].time_ranges = ['forever'])],
    ['a non-numeric coordinate', (p: any) => (p.tracks[0].x = '1')],
    ['a huge coordinate', (p: any) => (p.tracks[0].y = 1e9)],
    ['k outside 3..8', (p: any) => (p.clusters_by_k['9'] = p.clusters_by_k['8'])],
    ['k written oddly', (p: any) => (p.clusters_by_k['05'] = p.clusters_by_k['5'])],
    ['more clusters than k', (p: any) => (p.clusters_by_k['3'].n_clusters = 4)],
    ['a cluster id out of range', (p: any) => (p.clusters_by_k['3'].assignments[0] = 3)],
    ['assignments of the wrong length', (p: any) => p.clusters_by_k['3'].assignments.pop()],
    ['no clusters', (p: any) => (p.clusters_by_k = {})],
    ['explained variance above 1', (p: any) => (p.explained_variance_pca = 1.2)],
    ['bad ingest stats', (p: any) => (p.ingest.total_fetched = -1)],
    ['an unknown projection', (p: any) => (p.meta.projection = 'tsne')],
  ])('rejects a payload with %s', async (_name, mutate) => {
    const payload = makePayload()
    mutate(payload)
    const { res, body } = await save(alice(), payload)
    expect(res.status).toBe(400)
    expect(body.detail).toMatch(/^Invalid analysis/)
    expect(ctx.repo.analyses.size).toBe(0)
  })

  it('trims cosmetic fields instead of rejecting the save', async () => {
    const payload = makePayload() as any
    Object.assign(payload.tracks[0], {
      track_name: 'x'.repeat(299) + '😀', // a cut must not split the surrogate pair
      artist_name: 'y'.repeat(400),
      album_art_url: 'https://evil.example/x.png',
      spotify_url: 'javascript:alert(1)',
      genres: ['jazz', 'jazz', '', 'g'.repeat(90), ...Array.from({ length: 13 }, (_, i) => `g${i}`)],
    })
    payload.tracks[1].album_art_url = 42
    const { res, body } = await save(alice(), payload)
    expect(res.status).toBe(201)
    const [first, second] = (ctx.repo.analyses.get(body.id)!.payload as any).tracks
    expect(first.track_name).toBe('x'.repeat(299))
    expect(first.artist_name).toBe('y'.repeat(300))
    expect(first).toMatchObject({ album_art_url: null, spotify_url: null })
    expect(first.genres).toEqual(['jazz', 'g'.repeat(80), ...Array.from({ length: 10 }, (_, i) => `g${i}`)])
    expect(second.album_art_url).toBeNull()
    expect(second.spotify_url).toBe('https://open.spotify.com/track/track1')
  })

  it('rejects oversized bodies, non-JSON, cross-site requests and requests without a session', async () => {
    const big = makePayload()
    ;(big as any).padding = 'x'.repeat(600 * 1024)
    expect((await save(alice(), big)).res.status).toBe(413)
    expect((await create(req('POST', '/api/analyses', { cookie: alice(), body: '{}', headers: { 'content-type': 'text/plain' } }))).status).toBe(415)
    expect((await create(req('POST', '/api/analyses', { cookie: alice(), json: makePayload(), headers: { 'sec-fetch-site': 'cross-site' } }))).status).toBe(403)
    expect((await create(req('POST', '/api/analyses', { json: makePayload() }))).status).toBe(401)
    expect(ctx.repo.analyses.size).toBe(0)
  })

  it('answers 413 for a payload that is too large to store, even under the body limit', async () => {
    const payload = makePayload(300) as any
    for (const t of payload.tracks) {
      Object.assign(t, { track_name: 'é'.repeat(300), artist_name: 'é'.repeat(300), genres: Array.from({ length: 12 }, (_, g) => `genre ${g}`.padEnd(15, 'x')) })
    }
    const size = Buffer.byteLength(JSON.stringify(payload))
    expect(size).toBeGreaterThan(MAX_PAYLOAD_JSON_BYTES)
    expect(size).toBeLessThan(512 * 1024)
    const { res, body } = await save(alice(), payload)
    expect(res.status).toBe(413)
    expect(body.detail).toMatch(/too large/)
    expect(ctx.repo.analyses.size).toBe(0)
  })

  it('answers 413 when the database’s own size caps refuse the analysis or its labels (Supabase)', async () => {
    const SUPABASE = 'https://project.supabase.co'
    const violation = (constraint: string) => () =>
      jsonResponse({ code: '23514', details: null, hint: null, message: `new row for relation "analyses" violates check constraint "${constraint}"` }, 400)
    const supabase = new SupabaseRepository(SUPABASE, 'sb_secret_test', { fetch: ctx.upstream.fetch, now: () => ctx.clock.now })
    setDeps({ fetch: ctx.upstream.fetch, now: () => ctx.clock.now, repo: () => supabase })
    ctx.upstream
      .on('POST', `${SUPABASE}/rest/v1/rpc/rate_limit_hit`, () => jsonResponse([{ allowed: true, hit_counts: [1, 1], retry_after_s: 60 }]))
      .on('POST', `${SUPABASE}/rest/v1/analyses`, violation('analyses_payload_size'))
    const { res, body } = await save()
    expect(res.status).toBe(413)
    expect(body.detail).toBe('This analysis is too large to save.')

    const id = '00000000-0000-4000-8000-000000000000'
    const record = { id, created_at: '', updated_at: '', expires_at: '', source: 'spotify', owner_hmac: ownerKey(getConfig(), makeSession(ctx, { uid: 'alice' })), payload: makePayload(), labels: {} }
    ctx.upstream
      .on('GET', `${SUPABASE}/rest/v1/analyses`, () => jsonResponse(record))
      .on('POST', `${SUPABASE}/rest/v1/rpc/merge_analysis_labels`, violation('analyses_labels_size'))
    const labelled = await patch(id, { 3: { 0: { label: 'A', description: 'B' } } })
    expect(labelled.status).toBe(413)
    expect((await labelled.json()).detail).toBe('These archetype names are too long to save.')
  })

  it('keeps one analysis per user: saving a new one deletes the older ones', async () => {
    const first = (await save()).body.id
    const bobs = (await save(bob())).body.id
    ctx.clock.now += 1000
    const second = (await save()).body.id
    expect([...ctx.repo.analyses.keys()].sort()).toEqual([bobs, second].sort())
    expect((await get(first, alice())).status).toBe(404)
  })

  it('never lets two saves at once delete each other: the later one wins', async () => {
    // Both are created before either cleans up
    const createAnalysis = ctx.repo.createAnalysis.bind(ctx.repo)
    const created: string[] = []
    let release!: () => void
    const bothCreated = new Promise<void>(r => (release = r))
    ctx.repo.createAnalysis = async input => {
      ctx.clock.now += 1 // the second one is a little later
      const record = await createAnalysis(input)
      created.push(record.id)
      if (created.length === 2) release()
      await bothCreated
      return record
    }
    const [a, b] = await Promise.all([save(), save()])
    expect([a.res.status, b.res.status]).toEqual([201, 201])
    expect([...ctx.repo.analyses.keys()]).toEqual([created[1]])
    // Bob's are never touched
    ctx.repo.createAnalysis = createAnalysis
    const bobs = (await save(bob())).body.id
    ctx.clock.now += 1000
    await save()
    expect(ctx.repo.analyses.has(bobs)).toBe(true)
  })

  it('still answers 201 when deleting the older analyses fails', async () => {
    await save()
    ctx.clock.now += 1000
    ctx.repo.deleteOwnerAnalyses = async () => {
      throw new Error('database unavailable')
    }
    const errors: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => void errors.push(args)
    try {
      const { res, body } = await save()
      expect(res.status).toBe(201)
      expect(ctx.repo.analyses.has(body.id)).toBe(true)
    } finally {
      console.error = original
    }
    expect(String(errors[0])).toMatch(/deleting older analyses failed/)
  })

  it('is rate-limited per user', async () => {
    for (let i = 0; i < LIMITS.analyses.perOwner; i++) expect((await save()).res.status).toBe(201)
    const { res } = await save()
    expect(res.status).toBe(429)
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
  })
})

describe('GET /api/analyses/<id> and /api/analyses/latest', () => {
  it('returns the analysis to its owner, never the owner HMAC', async () => {
    const { body } = await save()
    const res = await get(body.id, alice())
    expect(res.status).toBe(200)
    const record = await res.json()
    expect(Object.keys(record).sort()).toEqual(['created_at', 'expires_at', 'id', 'labels', 'payload', 'source', 'updated_at'])
    expect(record.payload).toEqual(JSON.parse(JSON.stringify(makePayload())))
    expect(record.labels).toEqual({})
    const hmac = ctx.repo.analyses.get(body.id)!.owner_hmac!
    expect(JSON.stringify(record)).not.toContain(hmac)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('is 404 for other users, for no session, and for unknown or malformed ids', async () => {
    const { body } = await save()
    for (const res of [
      await get(body.id, bob()),
      await get(body.id),
      await get('00000000-0000-4000-8000-000000000000', alice()),
      await get('not-a-uuid', alice()),
      await getOne(req('GET', `/api/analyses/x?id=${body.id}%27`, { cookie: alice() })),
    ]) {
      expect(res.status).toBe(404)
      expect(JSON.stringify(await res.json())).not.toContain('track')
    }
  })

  it('accepts the id as Vercel passes dynamic segments (?id=)', async () => {
    const { body } = await save()
    expect((await getOne(req('GET', `/api/analyses/[id]?id=${body.id}`, { cookie: alice() }))).status).toBe(200)
  })

  it('finds the latest analysis for the session user only', async () => {
    expect((await latest(req('GET', '/api/analyses/latest', { cookie: alice() }))).status).toBe(404)
    expect((await latest(req('GET', '/api/analyses/latest'))).status).toBe(401)
    const { body } = await save()
    await save(bob())
    const res = await latest(req('GET', '/api/analyses/latest', { cookie: alice() }))
    expect(res.status).toBe(200)
    const record = await res.json()
    expect(record.id).toBe(body.id)
    expect(JSON.stringify(record)).not.toContain(ctx.repo.analyses.get(body.id)!.owner_hmac!)
  })

  it('expires after 30 days, even before any purge', async () => {
    const { body } = await save()
    ctx.clock.now += 30 * DAY + 1
    expect((await get(body.id, alice())).status).toBe(404)
    expect((await latest(req('GET', '/api/analyses/latest', { cookie: alice() }))).status).toBe(404)
    expect((await patch(body.id, { 5: { 0: { label: 'L', description: 'D' } } })).status).toBe(404)
    expect(ctx.repo.analyses.has(body.id)).toBe(true) // still stored until purged, but invisible
  })
})

describe('PATCH/PUT /api/analyses/<id> (labels)', () => {
  it('merges labels per k and cluster as they arrive', async () => {
    const { body } = await save()
    expect((await patch(body.id, { 5: { 0: { label: ' Night Owls ', description: 'Two sentences. Here.' } } })).status).toBe(200)
    expect((await patch(body.id, { 5: { 1: { label: 'B', description: '' } }, 3: { 2: { label: 'C', description: 'c' } } }, alice(), putOne)).status).toBe(200)
    const record = await (await get(body.id, alice())).json()
    expect(record.labels).toEqual({
      5: { 0: { label: 'Night Owls', description: 'Two sentences. Here.' }, 1: { label: 'B', description: '' } },
      3: { 2: { label: 'C', description: 'c' } },
    })
  })

  it.each([
    ['no labels', {}],
    ['a k that was not computed', { 9: { 0: { label: 'L', description: '' } } }],
    ['a cluster beyond n_clusters', { 5: { 3: { label: 'L', description: '' } } }],
    ['an empty name', { 5: { 0: { label: '  ', description: '' } } }],
    ['a long name', { 5: { 0: { label: 'x'.repeat(81), description: '' } } }],
    ['a long description', { 5: { 0: { label: 'L', description: 'x'.repeat(601) } } }],
    ['a missing description', { 5: { 0: { label: 'L' } } }],
  ])('rejects %s', async (_name, labels) => {
    const { body } = await save()
    expect((await patch(body.id, labels)).status).toBe(400)
  })

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'length'])(
    'rejects the inherited name %j as an archetype count or a cluster id',
    async name => {
      const { body } = await save()
      // as k: Object.prototype has these; the payload's clusters_by_k must not lend them
      // (a computed key makes "__proto__" an own property, as JSON.parse does)
      const asK = { [name]: { 0: { label: 'L', description: '' }, 999999: { label: 'L', description: '' } } }
      expect(JSON.stringify(asK)).toContain(`"${name}"`)
      expect((await patch(body.id, asK)).status).toBe(400)
      // as a cluster id
      expect((await patch(body.id, { 5: { [name]: { label: 'L', description: '' } } })).status).toBe(400)
      expect(ctx.repo.analyses.get(body.id)!.labels).toEqual({})
    },
  )

  it('checks n_clusters as a number and returns objects without a prototype', () => {
    const payload = makePayload() as any
    const labels = { labels: { 5: { 0: { label: 'A', description: '' } } } }
    const out = validateLabels(labels, payload)
    expect(Object.getPrototypeOf(out)).toBeNull()
    expect(Object.getPrototypeOf(out['5'])).toBeNull()
    expect(JSON.parse(JSON.stringify(out))).toEqual({ 5: { 0: { label: 'A', description: '' } } })
    // A stored payload whose n_clusters is missing or not a number accepts nothing
    for (const n of [undefined, '3', null, 0, 1.5, 9]) {
      const odd = { ...payload, clusters_by_k: { ...payload.clusters_by_k, 5: { n_clusters: n, assignments: [] } } }
      expect(() => validateLabels(labels, odd), String(n)).toThrow(/Invalid labels/)
    }
    // An inherited clusters_by_k entry is not a k
    const inherited = { ...payload, clusters_by_k: Object.create({ 5: { n_clusters: 5, assignments: [] } }) }
    expect(() => validateLabels(labels, inherited)).toThrow(/Invalid labels/)
  })

  it('caps the stored labels: bounded per k and cluster, and 413 past the byte cap', async () => {
    const { body } = await save(alice(), makePayload(8, k => k))
    // Every count and cluster at the longest allowed name and description, in CJK (3 bytes a character)
    const long = (k: number) => Object.fromEntries(Array.from({ length: k }, (_, c) => [c, { label: '語'.repeat(80), description: '語'.repeat(600) }]))
    const statuses = []
    for (const k of [3, 4, 5, 6, 7, 8]) statuses.push((await patch(body.id, { [k]: long(k) })).status)
    expect(statuses).toContain(413)
    expect(statuses.slice(0, statuses.indexOf(413))).toEqual(statuses.slice(0, statuses.indexOf(413)).map(() => 200))
    const stored = ctx.repo.analyses.get(body.id)!.labels
    expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThanOrEqual(MAX_LABELS_JSON_BYTES)
    // Re-sending the same names does not grow anything
    const before = JSON.stringify(stored)
    expect((await patch(body.id, { 3: long(3) })).status).toBe(200)
    expect(JSON.stringify(ctx.repo.analyses.get(body.id)!.labels)).toBe(before)
  })

  it('is rate-limited per user', async () => {
    const { body } = await save()
    for (let i = 0; i < LIMITS.labelSaves.perOwner; i++) {
      expect((await patch(body.id, { 5: { 0: { label: `L${i}`, description: '' } } })).status).toBe(200)
    }
    const limited = await patch(body.id, { 5: { 0: { label: 'One more', description: '' } } })
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(ctx.repo.analyses.get(body.id)!.labels['5']['0'].label).toBe(`L${LIMITS.labelSaves.perOwner - 1}`)
  })

  it('only lets the owner change labels', async () => {
    const { body } = await save()
    expect((await patch(body.id, { 5: { 0: { label: 'Mine now', description: '' } } }, bob())).status).toBe(404)
    expect(ctx.repo.analyses.get(body.id)!.labels).toEqual({})
  })
})

describe('DELETE', () => {
  it('/api/analyses/<id> deletes one analysis, for its owner only', async () => {
    const { body } = await save()
    expect((await removeOne(req('DELETE', `/api/analyses/${body.id}`, { cookie: bob() }))).status).toBe(404)
    const res = await removeOne(req('DELETE', `/api/analyses/${body.id}`, { cookie: alice() }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ deleted: 1 })
    expect(ctx.repo.analyses.size).toBe(0)
  })

  it('/api/analyses deletes all of the session user’s analyses, and nobody else’s', async () => {
    await save()
    const bobs = (await save(bob())).body.id
    // an older analysis of alice that predates the one-per-user rule
    await ctx.repo.createAnalysis({ source: 'spotify', owner_hmac: ctx.repo.analyses.values().next().value!.owner_hmac, payload: {} })
    const res = await removeMine(req('DELETE', '/api/analyses', { cookie: alice() }))
    expect(await res.json()).toEqual({ deleted: 2 })
    expect([...ctx.repo.analyses.keys()]).toEqual([bobs])
    expect((await removeMine(req('DELETE', '/api/analyses'))).status).toBe(401)
  })

  describe('works for an account Spotify no longer accepts (revoked, or off the allowlist)', () => {
    const ME_URL = 'https://api.spotify.com/v1/me'
    // Due for the daily check, which Spotify would refuse (403)
    const refused = () => sessionCookie(ctx, { uid: 'alice', vt: ctx.clock.now - DAY - 1 })
    const refuseChecks = () => ctx.upstream.on('GET', ME_URL, () => new Response('{"error":{"status":403}}', { status: 403 }))

    it('DELETE /api/analyses deletes with the cookie alone, without asking Spotify', async () => {
      await save()
      refuseChecks()
      const res = await removeMine(req('DELETE', '/api/analyses', { cookie: refused() }))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ deleted: 1 })
      expect(ctx.repo.analyses.size).toBe(0)
      expect(ctx.upstream.callsTo(ME_URL)).toHaveLength(0)
      // other routes still end such a session
      expect((await latest(req('GET', '/api/analyses/latest', { cookie: refused() }))).status).toBe(401)
    })

    it('DELETE /api/analyses/<id> too, for its owner only', async () => {
      const { body } = await save()
      refuseChecks()
      expect((await removeOne(req('DELETE', `/api/analyses/${body.id}`, { cookie: sessionCookie(ctx, { uid: 'bob', vt: 0 }) }))).status).toBe(404)
      const res = await removeOne(req('DELETE', `/api/analyses/${body.id}`, { cookie: refused() }))
      expect(res.status).toBe(200)
      expect(ctx.repo.analyses.size).toBe(0)
      expect(ctx.upstream.callsTo(ME_URL)).toHaveLength(0)
    })

    it('but not with a session past its 7 days, or a forged cookie', async () => {
      await save()
      const expired = sessionCookie(ctx, { uid: 'alice', lt: ctx.clock.now - SESSION_MAX_AGE_S * 1000 })
      const res = await removeMine(req('DELETE', '/api/analyses', { cookie: expired }))
      expect(res.status).toBe(401)
      expect((await removeMine(req('DELETE', '/api/analyses', { cookie: 'session=v1.forged' }))).status).toBe(401)
      expect(ctx.repo.analyses.size).toBe(1)
    })
  })
})
