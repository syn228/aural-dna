import { describe, expect, it, vi } from 'vitest'
import { PURPOSE, deriveKey, keyedHash, seal, unseal } from '../../api/_lib/crypto.ts'
import { getConfig } from '../../api/_lib/config.ts'
import {
  SESSION_MAX_AGE_S,
  SESSION_VERIFY_RETRY_MS,
  SESSION_VERIFY_TIMEOUT_MS,
  ownerKey,
  type Session,
} from '../../api/_lib/session.ts'
import { GET as library } from '../../api/library/spotify.ts'
import { GET as me } from '../../api/auth/me.ts'
import { SECRET, jsonResponse, makeSession, req, sessionCookie, setCookies, useApiTestContext } from './helpers.ts'

const ctx = useApiTestContext()
const TOKEN_URL = 'https://accounts.spotify.com/api/token'
const TOP = 'https://api.spotify.com/v1/me/top/tracks'

describe('sealed values', () => {
  it('round-trips and is not readable', () => {
    const value = { a: 'secret-token', n: 1, nested: { ok: true } }
    const token = seal(value, SECRET, PURPOSE.session)
    expect(token).toMatch(/^v1\.[\w-]+$/)
    expect(token).not.toContain('secret-token')
    expect(unseal(token, SECRET, PURPOSE.session)).toEqual(value)
    // a fresh IV every time
    expect(seal(value, SECRET, PURPOSE.session)).not.toBe(token)
  })

  it('rejects any change, another key and another purpose', () => {
    const token = seal({ a: 1 }, SECRET, PURPOSE.session)
    const raw = Buffer.from(token.slice(3), 'base64url')
    for (let i = 0; i < raw.length; i++) {
      const copy = Buffer.from(raw)
      copy[i] ^= 0x01
      expect(unseal(`v1.${copy.toString('base64url')}`, SECRET, PURPOSE.session)).toBeNull()
    }
    expect(unseal(token, `${SECRET}x`, PURPOSE.session)).toBeNull()
    expect(unseal(token, SECRET, PURPOSE.owner)).toBeNull()
    expect(unseal(`v2.${token.slice(3)}`, SECRET, PURPOSE.session)).toBeNull()
    expect(unseal(token.slice(0, 20), SECRET, PURPOSE.session)).toBeNull()
  })

  it('derives a different key per purpose', () => {
    expect(deriveKey(SECRET, PURPOSE.session).equals(deriveKey(SECRET, PURPOSE.owner))).toBe(false)
    expect(keyedHash(SECRET, PURPOSE.owner, 'x')).not.toBe(keyedHash(SECRET, PURPOSE.rateLimit, 'x'))
  })

  it('refuses to run with a short SESSION_SECRET', async () => {
    process.env.SESSION_SECRET = 'too-short'
    const res = await me(req('GET', '/api/auth/me', { cookie: sessionCookie(ctx) }))
    expect(res.status).toBe(500)
  })
})

describe('owner key', () => {
  it('is stable per Spotify user, differs between users and does not contain the id', () => {
    const config = getConfig()
    const a = ownerKey(config, makeSession(ctx, { uid: 'alice' }))
    expect(ownerKey(config, makeSession(ctx, { uid: 'alice', at: 'other' }))).toBe(a)
    expect(ownerKey(config, makeSession(ctx, { uid: 'bob' }))).not.toBe(a)
    expect(a).not.toContain('alice')
    expect(a).toHaveLength(43)
  })
})

describe('token refresh', () => {
  const answerTopTracks = () => ctx.upstream.on('GET', TOP, () => jsonResponse({ items: [] }))

  it('uses the current token while it is valid', async () => {
    answerTopTracks()
    await library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx, { exp: ctx.clock.now + 120_000 }) }))
    expect(ctx.upstream.callsTo(TOKEN_URL)).toHaveLength(0)
    expect(ctx.upstream.callsTo(TOP)[0].headers.get('authorization')).toBe('Bearer access-1')
  })

  it('refreshes a token that expires within a minute, uses it, and re-sets the cookie', async () => {
    answerTopTracks()
    ctx.upstream.on('POST', TOKEN_URL, () => jsonResponse({ access_token: 'access-2', expires_in: 3600 }))
    const res = await library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx, { exp: ctx.clock.now + 30_000 }) }))

    expect(Object.fromEntries(new URLSearchParams(ctx.upstream.callsTo(TOKEN_URL)[0].body!))).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
    })
    expect(ctx.upstream.callsTo(TOP).every(c => c.headers.get('authorization') === 'Bearer access-2')).toBe(true)
    const session = unseal<Session>(setCookies(res).session.value, SECRET, PURPOSE.session)!
    // Spotify did not send a new refresh token: keep the old one
    expect(session).toMatchObject({ at: 'access-2', rt: 'refresh-1', exp: ctx.clock.now + 3600_000, uid: 'user-1' })
  })

  it('keeps a new refresh token when Spotify rotates it, even if the request then fails', async () => {
    ctx.upstream
      .on('POST', TOKEN_URL, () => jsonResponse({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))
      .on('GET', TOP, () => new Response('', { status: 500 }))
    const res = await library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx, { exp: ctx.clock.now - 1 }) }))
    expect(res.status).toBe(502)
    expect(unseal<Session>(setCookies(res).session.value, SECRET, PURPOSE.session)).toMatchObject({ rt: 'refresh-2' })
  })

  it.each([400, 401])('ends the session when Spotify rejects the refresh token (%i)', async status => {
    ctx.upstream.on('POST', TOKEN_URL, () => jsonResponse({ error: 'invalid_grant' }, status))
    const res = await library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx, { exp: ctx.clock.now - 1 }) }))
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ detail: 'Your Spotify session expired — please log in again.' })
    expect(setCookies(res).session.attrs).toContain('Max-Age=0')
  })

  it('answers 502 and keeps the session when Spotify is down', async () => {
    ctx.upstream.on('POST', TOKEN_URL, () => new Response('', { status: 503 }))
    const res = await library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx, { exp: ctx.clock.now - 1 }) }))
    expect(res.status).toBe(502)
    expect(setCookies(res).session).toBeUndefined()
  })

  it('needs a refresh token', async () => {
    const res = await library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx, { exp: ctx.clock.now - 1, rt: '' }) }))
    expect(res.status).toBe(401)
  })
})

describe('session lifetime and the daily Spotify check', () => {
  const ME_URL = 'https://api.spotify.com/v1/me'
  const DAY = 24 * 3600 * 1000
  const meReq = (cookie: string) => me(req('GET', '/api/auth/me', { cookie }))
  const sessionOf = (res: Response) => unseal<Session>(setCookies(res).session.value, SECRET, PURPOSE.session)!

  it(`lasts ${SESSION_MAX_AGE_S / 86400} days from login, however recently it was used`, async () => {
    const cookie = sessionCookie(ctx, { lt: ctx.clock.now - SESSION_MAX_AGE_S * 1000 + 1000, iat: ctx.clock.now })
    expect((await meReq(cookie)).status).toBe(200)
    ctx.clock.now += 1000
    const res = await meReq(cookie)
    expect(res.status).toBe(401)
    expect(setCookies(res).session.attrs).toContain('Max-Age=0')
  })

  it('sets the cookie to expire with the session, not later', async () => {
    ctx.upstream
      .on('POST', TOKEN_URL, () => jsonResponse({ access_token: 'access-2', expires_in: 3600 }))
      .on('GET', TOP, () => jsonResponse({ items: [] }))
    const res = await library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx, { lt: ctx.clock.now - 6 * DAY, exp: ctx.clock.now - 1 }) }))
    expect(setCookies(res).session.attrs).toContain('Max-Age=86400')
    expect(sessionOf(res)).toMatchObject({ at: 'access-2', lt: ctx.clock.now - 6 * DAY })
  })

  it('asks Spotify (/me) at most once a day, and stores when it did', async () => {
    ctx.upstream.on('GET', ME_URL, () => jsonResponse({ id: 'user-1', display_name: 'New Name' }))
    const res = await meReq(sessionCookie(ctx, { vt: ctx.clock.now - DAY - 1 }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 'user-1', display_name: 'New Name' })
    expect(ctx.upstream.callsTo(ME_URL)).toHaveLength(1)
    expect(ctx.upstream.callsTo(ME_URL)[0].headers.get('authorization')).toBe('Bearer access-1')
    const checked = sessionOf(res)
    expect(checked).toMatchObject({ vt: ctx.clock.now, name: 'New Name', uid: 'user-1' })

    // with the re-set cookie, no more checks for a day
    ctx.upstream.on('POST', TOKEN_URL, () => jsonResponse({ access_token: 'access-2', expires_in: 3600 }))
    const next = `session=${setCookies(res).session.value}`
    ctx.clock.now += DAY - 1000
    expect((await meReq(next)).status).toBe(200)
    expect(ctx.upstream.callsTo(ME_URL)).toHaveLength(1)
    ctx.clock.now += 1000
    await meReq(next)
    expect(ctx.upstream.callsTo(ME_URL)).toHaveLength(2)
  })

  it.each([
    [401, 'access revoked'],
    [403, 'no longer on the allowlist'],
  ])('ends the session when Spotify answers %i (%s), on any session route', async status => {
    ctx.upstream.on('GET', ME_URL, () => jsonResponse({ error: { status } }, status))
    const stale = { vt: ctx.clock.now - DAY - 1 }
    for (const res of [await meReq(sessionCookie(ctx, stale)), await library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx, stale) }))]) {
      expect(res.status).toBe(401)
      expect((await res.json()).detail).toBe('Your Spotify session expired — please log in again.')
      expect(setCookies(res).session.attrs).toContain('Max-Age=0')
    }
    expect(ctx.upstream.callsTo(TOP)).toHaveLength(0)
  })

  it('ends the session when /me names another account', async () => {
    ctx.upstream.on('GET', ME_URL, () => jsonResponse({ id: 'someone-else', display_name: null }))
    const res = await meReq(sessionCookie(ctx, { vt: ctx.clock.now - DAY - 1 }))
    expect(res.status).toBe(401)
    expect(setCookies(res).session.attrs).toContain('Max-Age=0')
  })

  it.each([
    ['a 5xx', () => new Response('', { status: 503 })],
    ['a 429', () => jsonResponse({ error: { status: 429 } }, 429, { 'retry-after': '30' })],
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
  ])('keeps the session on %s, and asks again in 15 minutes, not on every request', async (_what, answer) => {
    ctx.upstream.on('GET', ME_URL, answer)
    const res = await meReq(sessionCookie(ctx, { vt: ctx.clock.now - DAY - 1 }))
    expect(res.status).toBe(200)
    const postponed = sessionOf(res)
    expect(postponed).toMatchObject({ vt: ctx.clock.now - DAY - 1, nv: ctx.clock.now + SESSION_VERIFY_RETRY_MS, uid: 'user-1' })
    expect(ctx.upstream.callsTo(ME_URL)).toHaveLength(1)

    // With the re-set cookie: no check until the 15 minutes are up
    const next = `session=${setCookies(res).session.value}`
    ctx.clock.now += SESSION_VERIFY_RETRY_MS - 1000
    const quiet = await meReq(next)
    expect(quiet.status).toBe(200)
    expect(setCookies(quiet).session).toBeUndefined()
    expect(ctx.upstream.callsTo(ME_URL)).toHaveLength(1)

    // Then it is asked again; success clears the back-off and stores the check
    ctx.clock.now += 1000
    ctx.upstream.on('GET', ME_URL, () => jsonResponse({ id: 'user-1', display_name: 'Test User' }))
    const checked = await meReq(next)
    expect(ctx.upstream.callsTo(ME_URL)).toHaveLength(2)
    expect(sessionOf(checked).vt).toBe(ctx.clock.now)
    expect(sessionOf(checked)).not.toHaveProperty('nv')
  })

  it(`gives each call of the check ${SESSION_VERIFY_TIMEOUT_MS / 1000} s, then uses the session as is and backs off`, async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let meSignal: AbortSignal | undefined
      // A Spotify that never answers, until the call is aborted
      ctx.upstream.on('GET', ME_URL, request => {
        meSignal = request.signal
        return new Promise<Response>((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason)))
      })
      const pending = meReq(sessionCookie(ctx, { vt: ctx.clock.now - DAY - 1 }))
      await vi.advanceTimersByTimeAsync(SESSION_VERIFY_TIMEOUT_MS - 1)
      expect(meSignal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const res = await pending
      expect(meSignal?.aborted).toBe(true)
      expect(res.status).toBe(200)
      expect(sessionOf(res).nv).toBe(ctx.clock.now + SESSION_VERIFY_RETRY_MS)
    } finally {
      vi.useRealTimers()
    }
  })

  it('backs off too when the token refresh for the check fails for a reason other than a refused token', async () => {
    ctx.upstream.on('POST', TOKEN_URL, () => new Response('', { status: 503 }))
    const res = await meReq(sessionCookie(ctx, { vt: ctx.clock.now - DAY - 1, exp: ctx.clock.now - 1 }))
    expect(res.status).toBe(200)
    expect(ctx.upstream.callsTo(ME_URL)).toHaveLength(0)
    expect(sessionOf(res)).toMatchObject({ at: 'access-1', nv: ctx.clock.now + SESSION_VERIFY_RETRY_MS })
    // a refused refresh token still ends it
    ctx.upstream.on('POST', TOKEN_URL, () => jsonResponse({ error: 'invalid_grant' }, 400))
    const ended = await meReq(sessionCookie(ctx, { vt: ctx.clock.now - DAY - 1, exp: ctx.clock.now - 1 }))
    expect(ended.status).toBe(401)
    expect(setCookies(ended).session.attrs).toContain('Max-Age=0')
  })

  it('still ends a postponed session when Spotify answers 403 at the next check', async () => {
    ctx.upstream.on('GET', ME_URL, () => jsonResponse({ error: { status: 403 } }, 403))
    const cookie = sessionCookie(ctx, { vt: ctx.clock.now - DAY - 1, nv: ctx.clock.now })
    const res = await meReq(cookie)
    expect(res.status).toBe(401)
    expect(setCookies(res).session.attrs).toContain('Max-Age=0')
  })

  it('refreshes an expired access token for the check and writes the cookie once', async () => {
    ctx.upstream
      .on('POST', TOKEN_URL, () => jsonResponse({ access_token: 'access-2', expires_in: 3600 }))
      .on('GET', ME_URL, () => jsonResponse({ id: 'user-1', display_name: 'Test User' }))
      .on('GET', TOP, () => jsonResponse({ items: [] }))
    const res = await library(req('GET', '/api/library/spotify', { cookie: sessionCookie(ctx, { vt: ctx.clock.now - DAY - 1, exp: ctx.clock.now - 1 }) }))
    expect(ctx.upstream.callsTo(TOKEN_URL)).toHaveLength(1)
    expect(ctx.upstream.callsTo(ME_URL)[0].headers.get('authorization')).toBe('Bearer access-2')
    expect(ctx.upstream.callsTo(TOP).every(c => c.headers.get('authorization') === 'Bearer access-2')).toBe(true)
    expect(res.headers.getSetCookie().filter(c => c.startsWith('session='))).toHaveLength(1)
    expect(sessionOf(res)).toMatchObject({ at: 'access-2', vt: ctx.clock.now })
  })

  it('treats a revoked session as none on routes that allow visitors (an owned analysis is then 404)', async () => {
    const { GET: getOne } = await import('../../api/analyses/[id].ts')
    const record = await ctx.repo.createAnalysis({ source: 'spotify', owner_hmac: ownerKey(getConfig(), makeSession(ctx)), payload: {} })
    ctx.upstream.on('GET', ME_URL, () => jsonResponse({ error: { status: 403 } }, 403))
    const res = await getOne(req('GET', `/api/analyses/${record.id}`, { cookie: sessionCookie(ctx, { vt: ctx.clock.now - DAY - 1 }) }))
    expect(res.status).toBe(404)
    expect(setCookies(res).session.attrs).toContain('Max-Age=0')
  })
})
