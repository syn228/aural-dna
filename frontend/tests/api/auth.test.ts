import { describe, expect, it } from 'vitest'
import { GET as callback } from '../../api/auth/callback.ts'
import { GET as login } from '../../api/auth/login.ts'
import { POST as logout } from '../../api/auth/logout.ts'
import { GET as me } from '../../api/auth/me.ts'
import { PURPOSE, seal, unseal } from '../../api/_lib/crypto.ts'
import { SESSION_MAX_AGE_S, type Session } from '../../api/_lib/session.ts'
import { SECRET, jsonResponse, req, sessionCookie, setCookies, useApiTestContext } from './helpers.ts'

const ctx = useApiTestContext()

const TOKEN_URL = 'https://accounts.spotify.com/api/token'
const ME_URL = 'https://api.spotify.com/v1/me'

function spotifyOk() {
  ctx.upstream
    .on('POST', TOKEN_URL, () => jsonResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, token_type: 'Bearer' }))
    .on('GET', ME_URL, () => jsonResponse({ id: 'spotify-user', display_name: 'Ada', email: 'never@stored.example' }))
}

const callbackReq = (query: string, state = 'state-abc') =>
  req('GET', `/api/auth/callback?${query}`, { cookie: state ? `oauth_state=${state}` : undefined })

function location(res: Response): URL {
  return new URL(res.headers.get('location')!, 'https://aural.test')
}

describe('GET /api/auth/login', () => {
  it('redirects to Spotify with a fresh state, and sets the same state in a short-lived HttpOnly cookie', async () => {
    const res = await login(req('GET', '/api/auth/login'))
    expect(res.status).toBe(302)
    const url = location(res)
    expect(url.origin + url.pathname).toBe('https://accounts.spotify.com/authorize')
    expect(url.searchParams.get('client_id')).toBe('client-id')
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('scope')).toBe('user-top-read')
    expect(url.searchParams.get('redirect_uri')).toBe('https://aural.test/api/auth/callback')
    const state = url.searchParams.get('state')!
    expect(state).toMatch(/^[\w-]{20,}$/)

    const cookie = setCookies(res).oauth_state
    expect(cookie.value).toBe(state)
    expect(cookie.attrs).toEqual(expect.arrayContaining(['Max-Age=600', 'Path=/api/auth', 'HttpOnly', 'Secure', 'SameSite=Lax']))

    const again = location(await login(req('GET', '/api/auth/login'))).searchParams.get('state')
    expect(again).not.toBe(state)
  })

  it('uses SPOTIFY_REDIRECT_URI when set', async () => {
    process.env.SPOTIFY_REDIRECT_URI = 'https://aural-dna.vercel.app/api/auth/callback'
    const url = location(await login(req('GET', '/api/auth/login')))
    expect(url.searchParams.get('redirect_uri')).toBe('https://aural-dna.vercel.app/api/auth/callback')
  })

  it('drops Secure only for plain-HTTP local development', async () => {
    const res = await login(new Request('http://127.0.0.1:5173/api/auth/login'))
    expect(setCookies(res).oauth_state.attrs).not.toContain('Secure')
  })

  it('answers 500 without leaking details when Spotify is not configured', async () => {
    delete process.env.SPOTIFY_CLIENT_ID
    const res = await login(req('GET', '/api/auth/login'))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ detail: expect.stringMatching(/not configured/) })
  })
})

describe('GET /api/auth/callback', () => {
  it('logs in: exchanges the code, seals tokens + profile into the session cookie, clears the state cookie', async () => {
    spotifyOk()
    const res = await callback(callbackReq('code=the-code&state=state-abc'))
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('https://aural.test/dashboard')

    const exchange = ctx.upstream.callsTo(TOKEN_URL)[0]
    expect(Object.fromEntries(new URLSearchParams(exchange.body!))).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: 'https://aural.test/api/auth/callback',
    })
    expect(exchange.headers.get('authorization')).toBe(`Basic ${Buffer.from('client-id:client-secret').toString('base64')}`)
    expect(ctx.upstream.callsTo(ME_URL)[0].headers.get('authorization')).toBe('Bearer at-1')

    const cookies = setCookies(res)
    expect(cookies.oauth_state.attrs).toEqual(expect.arrayContaining(['Max-Age=0', 'Path=/api/auth']))
    expect(cookies.session.attrs).toEqual(expect.arrayContaining([`Max-Age=${SESSION_MAX_AGE_S}`, 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']))
    const session = unseal<Session>(cookies.session.value, SECRET, PURPOSE.session)!
    expect(session).toMatchObject({ uid: 'spotify-user', name: 'Ada', at: 'at-1', rt: 'rt-1', exp: ctx.clock.now + 3600_000 })
    // Only what the app needs: no email or other profile fields
    expect(Object.keys(session).sort()).toEqual(['at', 'exp', 'iat', 'lt', 'name', 'rt', 'uid', 'v', 'vt'])
    expect(session).toMatchObject({ lt: ctx.clock.now, vt: ctx.clock.now })
    expect(cookies.session.value).not.toContain('at-1')
  })

  it('redirects to APP_URL when set', async () => {
    spotifyOk()
    process.env.APP_URL = 'https://aural-dna.vercel.app/'
    const res = await callback(callbackReq('code=c&state=state-abc'))
    expect(res.headers.get('location')).toBe('https://aural-dna.vercel.app/dashboard')
  })

  it.each([
    ['no state cookie', 'code=c&state=state-abc', ''],
    ['a state that does not match the cookie', 'code=c&state=other', 'state-abc'],
    ['no state parameter', 'code=c', 'state-abc'],
  ])('rejects %s as invalid_state, before looking at the code', async (_name, query, cookie) => {
    spotifyOk()
    const res = await callback(callbackReq(query, cookie))
    expect(res.headers.get('location')).toBe('https://aural.test/?auth_error=invalid_state')
    expect(ctx.upstream.calls).toHaveLength(0)
    expect(setCookies(res).oauth_state.attrs).toContain('Max-Age=0')
    expect(setCookies(res).session).toBeUndefined()
  })

  it.each([
    ['access_denied', 'access_denied'],
    ['<script>', 'spotify_error'],
    ['Weird-Error', 'spotify_error'],
  ])('passes on Spotify error %j as %s', async (error, expected) => {
    const res = await callback(callbackReq(`error=${encodeURIComponent(error)}&state=state-abc`))
    expect(res.headers.get('location')).toBe(`https://aural.test/?auth_error=${expected}`)
  })

  it('needs a code', async () => {
    const res = await callback(callbackReq('state=state-abc'))
    expect(res.headers.get('location')).toBe('https://aural.test/?auth_error=missing_code')
  })

  it('maps a 403 from /me (account not on the allowlist) to not_allowlisted', async () => {
    spotifyOk()
    ctx.upstream.on('GET', ME_URL, () => jsonResponse({ error: { status: 403 } }, 403))
    const res = await callback(callbackReq('code=c&state=state-abc'))
    expect(res.headers.get('location')).toBe('https://aural.test/?auth_error=not_allowlisted')
    expect(setCookies(res).session).toBeUndefined()
  })

  it.each([
    ['a failed token exchange', () => ctx.upstream.on('POST', TOKEN_URL, () => jsonResponse({ error: 'invalid_grant' }, 400))],
    ['a Spotify outage', () => ctx.upstream.on('GET', ME_URL, () => new Response('', { status: 503 }))],
    ['a network error', () => ctx.upstream.on('GET', ME_URL, () => Promise.reject(new TypeError('fetch failed')))],
    ['a token answer without a token', () => ctx.upstream.on('POST', TOKEN_URL, () => jsonResponse({}))],
  ])('maps %s to spotify_unavailable', async (_name, breakIt) => {
    spotifyOk()
    breakIt()
    const res = await callback(callbackReq('code=c&state=state-abc'))
    expect(res.headers.get('location')).toBe('https://aural.test/?auth_error=spotify_unavailable')
  })
})

describe('GET /api/auth/me', () => {
  it('returns the user from the session cookie, without calling Spotify', async () => {
    const res = await me(req('GET', '/api/auth/me', { cookie: sessionCookie(ctx) }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 'user-1', display_name: 'Test User' })
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(ctx.upstream.calls).toHaveLength(0)
  })

  it('answers 401 without a cookie', async () => {
    const res = await me(req('GET', '/api/auth/me'))
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ detail: 'Not authenticated' })
  })

  it('rejects and clears a tampered, foreign or expired cookie', async () => {
    const good = sessionCookie(ctx).slice('session='.length)
    const flipped = good.slice(0, 20) + (good[20] === 'A' ? 'B' : 'A') + good.slice(21)
    const foreign = seal({ v: 1, uid: 'x' }, 'another-secret-that-is-long-enough-1234567', PURPOSE.session)
    const otherPurpose = seal({ v: 1 }, SECRET, PURPOSE.owner)
    const old = sessionCookie(ctx, { lt: ctx.clock.now - SESSION_MAX_AGE_S * 1000 }).slice('session='.length)
    const noLoginTime = seal({ v: 1, uid: 'x', name: null, at: 'a', rt: 'r', exp: 1, iat: 1, vt: 1 }, SECRET, PURPOSE.session)
    for (const value of [flipped, foreign, otherPurpose, old, noLoginTime, 'garbage', 'v1.']) {
      const res = await me(req('GET', '/api/auth/me', { cookie: `session=${value}` }))
      expect(res.status, value).toBe(401)
      expect(setCookies(res).session.attrs).toContain('Max-Age=0')
    }
  })
})

describe('POST /api/auth/logout', () => {
  it('clears the session cookie', async () => {
    const res = await logout(req('POST', '/api/auth/logout', { cookie: sessionCookie(ctx) }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ detail: 'Logged out' })
    expect(setCookies(res).session).toEqual({ value: '', attrs: expect.arrayContaining(['Max-Age=0', 'Path=/', 'HttpOnly']) })
  })

  it('refuses cross-site requests', async () => {
    const res = await logout(req('POST', '/api/auth/logout', { headers: { 'sec-fetch-site': 'cross-site' } }))
    expect(res.status).toBe(403)
  })
})
