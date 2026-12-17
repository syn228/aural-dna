import { describe, expect, it } from 'vitest'
import { LIMITS } from '../../api/_lib/limits.ts'
import { GET as library } from '../../api/library/spotify.ts'
import { POST as tagsRoute } from '../../api/tags.ts'
import { OPENAI_CHAT, chatCompletion, jsonResponse, req, sessionCookie, setCookies, useApiTestContext } from './helpers.ts'

const ctx = useApiTestContext()
const TOP = 'https://api.spotify.com/v1/me/top/tracks'

function track(id: string, name: string, artist: string, extra: object = {}) {
  return {
    id,
    name,
    popularity: 0,
    artists: [{ id: `a-${artist}`, name: artist }, { id: 'feat', name: 'Featured' }],
    album: {
      name: 'Album',
      images: [
        { url: `https://i.scdn.co/image/${id}-640`, width: 640 },
        { url: `https://i.scdn.co/image/${id}-300`, width: 300 },
        { url: `https://i.scdn.co/image/${id}-64`, width: 64 },
      ],
    },
    external_urls: { spotify: `https://open.spotify.com/track/${id}` },
    ...extra,
  }
}

function serveTopTracks(byRange: Record<string, object[]>) {
  ctx.upstream.on('GET', TOP, (_r, url) => jsonResponse({ items: byRange[url.searchParams.get('time_range')!] ?? [] }))
}

const get = () => library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx) }))

describe('GET /api/library/spotify', () => {
  it('fetches three time ranges (50 each) in parallel and normalises to the engine track shape', async () => {
    serveTopTracks({
      short_term: [track('t1', 'One', 'Ann'), track('t2', 'Two', 'Bob')],
      medium_term: [track('t2', 'Two', 'Bob'), track('t3', 'Three', 'Cid', { album: { images: [{ url: 'https://i.scdn.co/image/only' }] } })],
      long_term: [track('t1', 'One', 'Ann'), track('t4', 'Four', 'Dee', { album: { images: [] } }), { id: null, name: 'local file' }],
    })
    const res = await get()
    expect(res.status).toBe(200)
    const body = await res.json()

    const calls = ctx.upstream.callsTo(TOP)
    expect(calls.map(c => new URL(c.url).searchParams.get('time_range')).sort()).toEqual(['long_term', 'medium_term', 'short_term'])
    expect(calls.every(c => new URL(c.url).searchParams.get('limit') === '50')).toBe(true)

    expect(body.stats).toEqual({ total_fetched: 7, total_after_dedup: 4 })
    expect(body.tracks).toEqual([
      {
        track_id: 't1',
        track_name: 'One',
        artist_name: 'Ann',
        artist_id: 'a-Ann',
        album_art_url: 'https://i.scdn.co/image/t1-300',
        spotify_url: 'https://open.spotify.com/track/t1',
        time_ranges: ['short_term', 'long_term'],
      },
      expect.objectContaining({ track_id: 't2', time_ranges: ['short_term', 'medium_term'] }),
      expect.objectContaining({ track_id: 't3', album_art_url: 'https://i.scdn.co/image/only', time_ranges: ['medium_term'] }),
      expect.objectContaining({ track_id: 't4', album_art_url: null, time_ranges: ['long_term'] }),
    ])
    // No genres here: the browser asks /api/tags
    expect(body.tracks[0]).not.toHaveProperty('genres')
  })

  it('lists the distinct artists and signs that set for /api/tags, for this user only', async () => {
    serveTopTracks({
      short_term: [track('t1', 'One', 'Ann'), track('t2', 'Two', 'Bob'), track('t3', 'Three', 'Ann')],
      medium_term: [track('t4', 'Four', 'x'.repeat(201)), track('t5', 'Five', 'Cid')],
    })
    const body = await (await get()).json()
    // a name /api/tags would refuse (over 200 characters) is left out
    expect(body.artists).toEqual(['Ann', 'Bob', 'Cid'])
    expect(body.artists_token).toMatch(/^a1\.[\w-]+\.[\w-]+$/)
    // nothing readable about the user or the names in it
    expect(body.artists_token).not.toMatch(/Ann|user-1/)

    ctx.upstream.on('POST', OPENAI_CHAT, () => chatCompletion(JSON.stringify({ Ann: ['folk'], Bob: ['jazz'], Cid: ['house'] })))
    const tag = (artists: string[], cookie = sessionCookie(ctx)) =>
      tagsRoute(req('POST', '/api/tags', { cookie, json: { artists, artists_token: body.artists_token } }))
    const ok = await tag(body.artists)
    expect(ok.status).toBe(200)
    expect((await ok.json()).tags).toEqual({ Ann: ['folk'], Bob: ['jazz'], Cid: ['house'] })
    expect((await tag(['Ann', 'Dee'])).status).toBe(400)
    expect((await tag(['Ann'], sessionCookie(ctx, { uid: 'user-2' }))).status).toBe(400)
  })

  it('runs the three requests concurrently', async () => {
    let inFlight = 0
    let peak = 0
    ctx.upstream.on('GET', TOP, async () => {
      peak = Math.max(peak, ++inFlight)
      await new Promise(r => setTimeout(r, 20))
      inFlight--
      return jsonResponse({ items: [track('t1', 'One', 'Ann')] })
    })
    expect((await get()).status).toBe(200)
    expect(peak).toBe(3)
  })

  it('needs a session', async () => {
    const res = await library(req('GET', '/api/library/spotify'))
    expect(res.status).toBe(401)
    expect(ctx.upstream.calls).toHaveLength(0)
  })

  it.each([
    [401, 401, 'Your Spotify session expired — please log in again.'],
    [403, 403, /allowlisted — try the sample profile instead/],
    [429, 503, 'Spotify is rate-limiting requests — please try again in a minute.'],
    [500, 502, "Couldn't fetch your Spotify data — please try again shortly."],
    [503, 502, "Couldn't fetch your Spotify data — please try again shortly."],
  ])('maps Spotify %i to %i with a friendly message', async (upstream, status, detail) => {
    ctx.upstream.on('GET', TOP, () => new Response('{}', { status: upstream, headers: upstream === 429 ? { 'retry-after': '17' } : {} }))
    const res = await get()
    expect(res.status).toBe(status)
    const body = await res.json()
    if (typeof detail === 'string') expect(body.detail).toBe(detail)
    else expect(body.detail).toMatch(detail)
    if (upstream === 401) expect(setCookies(res).session.attrs).toContain('Max-Age=0')
    if (upstream === 429) expect(res.headers.get('retry-after')).toBe('17')
  })

  it('maps a network failure to 502', async () => {
    ctx.upstream.on('GET', TOP, () => Promise.reject(new TypeError('fetch failed')))
    const res = await get()
    expect(res.status).toBe(502)
    expect((await res.json()).detail).toBe("Couldn't reach Spotify — please try again shortly.")
  })

  it('says so when the account has no top tracks', async () => {
    serveTopTracks({})
    const res = await get()
    expect(res.status).toBe(422)
  })

  it('is rate-limited per user (429 with Retry-After)', async () => {
    serveTopTracks({ short_term: [track('t1', 'One', 'Ann')] })
    for (let i = 0; i < LIMITS.library.perOwner; i++) expect((await get()).status).toBe(200)
    const res = await get()
    expect(res.status).toBe(429)
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(Number(res.headers.get('retry-after'))).toBeLessThanOrEqual(60)
    // Another user is not affected
    const other = await library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx, { uid: 'user-2' }) }))
    expect(other.status).toBe(200)
    // The window passes
    ctx.clock.now += 60_000
    expect((await get()).status).toBe(200)
  })
})
