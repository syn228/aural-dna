import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getRepository } from '../../api/_lib/repo/index.ts'
import { MemoryRepository } from '../../api/_lib/repo/memory.ts'
import { RepositoryError, SupabaseRepository } from '../../api/_lib/repo/supabase.ts'
import { FakeUpstream, jsonResponse } from './helpers.ts'

const DAY = 24 * 3600 * 1000

describe('MemoryRepository', () => {
  let now: number
  let repo: MemoryRepository
  beforeEach(() => {
    now = Date.parse('2026-12-17T12:00:00Z')
    repo = new MemoryRepository(() => now)
  })

  it('expires analyses after 30 days, on read', async () => {
    const a = await repo.createAnalysis({ source: 'spotify', owner_hmac: 'o'.repeat(43), payload: { x: 1 } })
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(Date.parse(a.expires_at) - Date.parse(a.created_at)).toBe(30 * DAY)
    now += 30 * DAY - 1
    expect(await repo.getAnalysis(a.id)).not.toBeNull()
    now += 1
    expect(await repo.getAnalysis(a.id)).toBeNull()
    expect(await repo.latestAnalysis('o'.repeat(43))).toBeNull()
    expect(await repo.mergeAnalysisLabels(a.id, '5', { 0: { label: 'L', description: 'D' } })).toBe(false)
  })

  it('finds the latest analysis per owner and merges labels per cluster', async () => {
    const a = await repo.createAnalysis({ source: 'spotify', owner_hmac: 'alice', payload: {} })
    now += 1000
    const b = await repo.createAnalysis({ source: 'spotify', owner_hmac: 'alice', payload: {} })
    await repo.createAnalysis({ source: 'spotify', owner_hmac: 'bob', payload: {} })
    expect((await repo.latestAnalysis('alice'))?.id).toBe(b.id)
    await repo.mergeAnalysisLabels(b.id, '5', { 0: { label: 'A', description: '' } })
    await repo.mergeAnalysisLabels(b.id, '5', { 1: { label: 'B', description: '' } })
    expect((await repo.getAnalysis(b.id))?.labels).toEqual({ 5: { 0: { label: 'A', description: '' }, 1: { label: 'B', description: '' } } })
    expect(await repo.deleteOwnerAnalyses('alice', { createdBefore: b.created_at })).toBe(1)
    expect(await repo.getAnalysis(a.id)).toBeNull()
    expect(await repo.deleteOwnerAnalyses('alice')).toBe(1)
    expect(repo.analyses.size).toBe(1)
  })

  it('returns copies, not live objects', async () => {
    const a = await repo.createAnalysis({ source: 'spotify', owner_hmac: null, payload: { list: [1] } })
    ;((await repo.getAnalysis(a.id))!.payload as { list: number[] }).list.push(2)
    expect((await repo.getAnalysis(a.id))!.payload).toEqual({ list: [1] })
  })

  const hit = (key: string, windowSeconds: number, limit: number, cost?: number) => repo.hitRateLimits([{ key, limit }], windowSeconds, cost)

  it('counts rate-limit hits in fixed windows', async () => {
    now = Date.parse('2026-12-17T12:00:10Z')
    expect(await hit('k', 60, 2)).toEqual({ allowed: true, hits: [1], retryAfter: 50 })
    expect((await hit('k', 60, 2)).allowed).toBe(true)
    // refused hits are not counted
    expect(await hit('k', 60, 2)).toEqual({ allowed: false, hits: [2], retryAfter: 50 })
    expect((await hit('other', 60, 2)).allowed).toBe(true)
    now += 50_000
    expect((await hit('k', 60, 2)).hits).toEqual([1])
  })

  it('counts weighted rate-limit hits all or nothing', async () => {
    expect(await hit('w', 600, 10, 6)).toMatchObject({ allowed: true, hits: [6] })
    expect(await hit('w', 600, 10, 5)).toMatchObject({ allowed: false, hits: [6] })
    expect(await hit('w', 600, 10, 4)).toMatchObject({ allowed: true, hits: [10] })
    expect(await hit('w2', 600, 10, 11)).toMatchObject({ allowed: false, hits: [0] })
  })

  it('counts several counters together: all of them, or none', async () => {
    const both = () => repo.hitRateLimits([{ key: 'ip', limit: 5 }, { key: 'owner', limit: 2 }], 600)
    expect(await both()).toMatchObject({ allowed: true, hits: [1, 1] })
    expect(await both()).toMatchObject({ allowed: true, hits: [2, 2] })
    // the owner is at their limit: the IP is not counted either
    expect(await both()).toMatchObject({ allowed: false, hits: [2, 2] })
    expect(await hit('ip', 600, 5)).toMatchObject({ allowed: true, hits: [3] })
    await expect(repo.hitRateLimits([{ key: 'a', limit: 1 }, { key: 'a', limit: 1 }], 60)).rejects.toThrow(/invalid/)
    await expect(repo.hitRateLimits([], 60)).rejects.toThrow(/invalid/)
  })

  it('takes LLM calls from a daily budget, all or nothing', async () => {
    expect(await repo.consumeLlmCalls(3, 4)).toEqual({ allowed: true, used: 3 })
    expect(await repo.consumeLlmCalls(2, 4)).toEqual({ allowed: false, used: 3, deniedBy: 'global' })
    expect(await repo.consumeLlmCalls(1, 4)).toEqual({ allowed: true, used: 4 })
    now += DAY
    expect(await repo.consumeLlmCalls(4, 4)).toEqual({ allowed: true, used: 4 })
  })

  it('takes LLM calls from an owner’s daily budget too, both or neither', async () => {
    const alice = { key: 'alice', cap: 3 }
    expect(await repo.consumeLlmCalls(2, 10, alice)).toEqual({ allowed: true, used: 2, ownerUsed: 2 })
    expect(await repo.consumeLlmCalls(2, 10, alice)).toEqual({ allowed: false, used: 2, ownerUsed: 2, deniedBy: 'owner' })
    expect(await repo.consumeLlmCalls(1, 10, alice)).toEqual({ allowed: true, used: 3, ownerUsed: 3 })
    expect(await repo.consumeLlmCalls(1, 3, { key: 'bob', cap: 3 })).toEqual({ allowed: false, used: 3, ownerUsed: 0, deniedBy: 'global' })
    now += DAY
    expect(await repo.consumeLlmCalls(3, 10, alice)).toEqual({ allowed: true, used: 3, ownerUsed: 3 })
  })
})

describe('SupabaseRepository (against a fake PostgREST)', () => {
  const URL_ = 'https://project.supabase.co'
  let upstream: FakeUpstream
  let repo: SupabaseRepository
  beforeEach(() => {
    upstream = new FakeUpstream()
    repo = new SupabaseRepository(URL_, 'sb_secret_test', { fetch: upstream.fetch, now: () => Date.parse('2026-12-17T12:00:00Z') })
  })

  it('sends the secret key in the apikey header', async () => {
    upstream.on('POST', `${URL_}/rest/v1/rpc/get_artist_tags`, () => jsonResponse([]))
    await repo.getArtistTags(['a'])
    expect(upstream.calls[0].headers.get('apikey')).toBe('sb_secret_test')
  })

  it('reads artist tags with an RPC (JSON body, any characters)', async () => {
    upstream.on('POST', `${URL_}/rest/v1/rpc/get_artist_tags`, () =>
      jsonResponse([{ artist_key: 'a, "b"', tags: ['x'], source: 'llm', updated_at: '2026-01-01T00:00:00Z' }]),
    )
    expect(await repo.getArtistTags(['a, "b"', 'c'])).toEqual([
      { artist_key: 'a, "b"', tags: ['x'], source: 'llm', updated_at: '2026-01-01T00:00:00Z' },
    ])
    expect(JSON.parse(upstream.calls[0].body!)).toEqual({ p_keys: ['a, "b"', 'c'] })
    expect(await repo.getArtistTags([])).toEqual([])
    expect(upstream.calls).toHaveLength(1)
  })

  it('upserts artist tags on artist_key with updated_at', async () => {
    upstream.on('POST', `${URL_}/rest/v1/artist_tags`, () => new Response(null, { status: 201 }))
    await repo.upsertArtistTags([{ artist_key: 'a', tags: ['x'], source: 'lastfm' }])
    const call = upstream.calls[0]
    expect(new URL(call.url).searchParams.get('on_conflict')).toBe('artist_key')
    expect(call.headers.get('prefer')).toContain('resolution=merge-duplicates')
    expect(JSON.parse(call.body!)).toEqual([{ artist_key: 'a', tags: ['x'], source: 'lastfm', updated_at: '2026-12-17T12:00:00.000Z' }])
  })

  it('filters expired analyses on read', async () => {
    upstream.on('GET', `${URL_}/rest/v1/analyses`, () => jsonResponse([]))
    expect(await repo.getAnalysis('00000000-0000-4000-8000-000000000000')).toBeNull()
    const url = new URL(upstream.calls[0].url)
    expect(url.searchParams.get('id')).toBe('eq.00000000-0000-4000-8000-000000000000')
    expect(url.searchParams.get('expires_at')).toBe('gt.2026-12-17T12:00:00.000Z')
  })

  it('finds the latest analysis of an owner', async () => {
    upstream.on('GET', `${URL_}/rest/v1/analyses`, () => jsonResponse([]))
    await repo.latestAnalysis('owner')
    const url = new URL(upstream.calls[0].url)
    expect(url.searchParams.get('owner_hmac')).toBe('eq.owner')
    expect(url.searchParams.get('expires_at')).toBe('gt.2026-12-17T12:00:00.000Z')
    expect(url.searchParams.get('order')).toBe('created_at.desc')
    expect(url.searchParams.get('limit')).toBe('1')
  })

  it('deletes an owner’s analyses created before a time', async () => {
    upstream.on('DELETE', `${URL_}/rest/v1/analyses`, () => jsonResponse([{ id: 'a' }, { id: 'b' }]))
    expect(await repo.deleteOwnerAnalyses('owner', { createdBefore: '2026-12-17T12:00:00.123456+00:00' })).toBe(2)
    expect(await repo.deleteOwnerAnalyses('owner')).toBe(2)
    const [before, all] = upstream.calls.map(c => new URL(c.url).searchParams)
    expect(before.get('owner_hmac')).toBe('eq.owner')
    expect(before.get('created_at')).toBe('lt.2026-12-17T12:00:00.123456+00:00')
    expect(all.get('owner_hmac')).toBe('eq.owner')
    expect(all.has('created_at')).toBe(false)
  })

  it('calls the SQL functions with the migration’s parameter names', async () => {
    upstream
      .on('POST', `${URL_}/rest/v1/rpc/rate_limit_hit`, () => jsonResponse([{ allowed: false, hit_counts: [7, 2], retry_after_s: 12 }]))
      .on('POST', `${URL_}/rest/v1/rpc/llm_consume`, () => jsonResponse([{ allowed: false, used_calls: 3, owner_calls: 60, denied_by: 'owner' }]))
      .on('POST', `${URL_}/rest/v1/rpc/merge_analysis_labels`, () => jsonResponse(true))
    expect(await repo.hitRateLimits([{ key: 'ip', limit: 9 }, { key: 'o', limit: 5 }], 60, 3)).toEqual({ allowed: false, hits: [7, 2], retryAfter: 12 })
    expect(await repo.consumeLlmCalls(1, 500, { key: 'owner', cap: 60 })).toEqual({ allowed: false, used: 3, ownerUsed: 60, deniedBy: 'owner' })
    expect(await repo.mergeAnalysisLabels('id', '5', { 0: { label: 'L', description: 'D' } })).toBe(true)
    expect(upstream.calls.map(c => JSON.parse(c.body!))).toEqual([
      { p_keys: ['ip', 'o'], p_limits: [9, 5], p_window_seconds: 60, p_cost: 3 },
      { p_calls: 1, p_cap: 500, p_owner: 'owner', p_owner_cap: 60 },
      { p_id: 'id', p_k: '5', p_labels: { 0: { label: 'L', description: 'D' } } },
    ])
  })

  it('answers 413 when the schema’s size caps refuse a write (check_violation), 500 for other checks', async () => {
    const violation = (constraint: string) =>
      jsonResponse(
        { code: '23514', details: 'Failing row contains (…)', hint: null, message: `new row for relation "analyses" violates check constraint "${constraint}"` },
        400,
      )
    upstream.on('POST', `${URL_}/rest/v1/analyses`, () => violation('analyses_payload_size'))
    upstream.on('POST', `${URL_}/rest/v1/rpc/merge_analysis_labels`, () => violation('analyses_labels_size'))
    await expect(repo.createAnalysis({ source: 'spotify', owner_hmac: null, payload: {} })).rejects.toMatchObject({
      name: 'HttpError',
      status: 413,
      detail: 'This analysis is too large to save.',
    })
    await expect(repo.mergeAnalysisLabels('id', '5', {})).rejects.toMatchObject({
      status: 413,
      detail: 'These archetype names are too long to save.',
    })
    // another check constraint is a server error, not the user's
    upstream.on('POST', `${URL_}/rest/v1/analyses`, () => violation('analyses_source_check'))
    await expect(repo.createAnalysis({ source: 'spotify', owner_hmac: null, payload: {} })).rejects.toThrow(RepositoryError)
  })

  it('throws on database errors', async () => {
    upstream.on('POST', `${URL_}/rest/v1/rpc/llm_consume`, () => jsonResponse({ code: 'PGRST202', message: 'not found' }, 404))
    await expect(repo.consumeLlmCalls(1, 5)).rejects.toThrow(/llm_consume failed/)
  })
})

describe('getRepository', () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'VERCEL'] as const
  const saved: Partial<Record<(typeof keys)[number], string>> = {}
  beforeEach(() => keys.forEach(k => ((saved[k] = process.env[k]), delete process.env[k])))
  afterEach(() => keys.forEach(k => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))))

  it('uses memory without Supabase settings, Supabase with them (legacy key name too)', () => {
    expect(getRepository().kind).toBe('memory')
    process.env.SUPABASE_URL = 'https://p.supabase.co'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'legacy-key'
    expect(getRepository().kind).toBe('supabase')
  })

  it('refuses the in-memory store on Vercel', () => {
    process.env.VERCEL = '1'
    expect(() => getRepository()).toThrow(/SUPABASE_URL/)
  })
})
