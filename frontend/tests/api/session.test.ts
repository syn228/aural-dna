import { describe, expect, it } from 'vitest'
import { PURPOSE, deriveKey, keyedHash, seal, unseal } from '../../api/_lib/crypto.ts'
import { getConfig } from '../../api/_lib/config.ts'
import { ownerKey, type Session } from '../../api/_lib/session.ts'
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
