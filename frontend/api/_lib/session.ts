/**
 * The login session lives only in the browser: an encrypted, HttpOnly cookie
 * holding the Spotify tokens and the user's id and display name (crypto.ts,
 * AES-256-GCM under a key derived from SESSION_SECRET). Nothing about it is
 * stored on the server, so logout is deleting the cookie.
 *
 * Access tokens are refreshed transparently when they are within a minute of
 * expiry, and the cookie is re-set with the new tokens. A session is valid
 * for SESSION_MAX_AGE_S after it was last written (login or token refresh).
 */
import { type Config, sessionSecret, spotifyCredentials } from './config.js'
import { PURPOSE, keyedHash, seal, unseal } from './crypto.js'
import { deps } from './deps.js'
import { type Ctx, HttpError, NOT_AUTHENTICATED, serializeCookie } from './http.js'
import { UpstreamError, refreshAccessToken } from './spotify.js'

export const SESSION_COOKIE = 'session'
export const SESSION_MAX_AGE_S = 30 * 24 * 3600
/** Refresh the access token when it expires within this many ms. */
export const REFRESH_MARGIN_MS = 60_000
const MAX_NAME_LENGTH = 100

export interface Session {
  v: 1
  /** Spotify user id. */
  uid: string
  name: string | null
  /** Spotify access token, refresh token and the access token's expiry (ms since epoch). */
  at: string
  rt: string
  exp: number
  /** When the cookie was written (ms since epoch). */
  iat: number
}

export const SESSION_EXPIRED = 'Your Spotify session expired — please log in again.'
const SPOTIFY_UNAVAILABLE = 'Spotify is unavailable right now — please try again shortly.'

function isSession(value: unknown): value is Session {
  const s = value as Session | null
  return (
    !!s &&
    s.v === 1 &&
    typeof s.uid === 'string' &&
    s.uid.length > 0 &&
    (s.name === null || typeof s.name === 'string') &&
    typeof s.at === 'string' &&
    typeof s.rt === 'string' &&
    Number.isFinite(s.exp) &&
    Number.isFinite(s.iat)
  )
}

export function newSession(
  profile: { id: string; display_name: string | null },
  tokens: { access_token: string; refresh_token?: string; expires_in?: number },
  now: number,
): Session {
  return {
    v: 1,
    uid: profile.id,
    name: profile.display_name ? profile.display_name.slice(0, MAX_NAME_LENGTH) : null,
    at: tokens.access_token,
    rt: tokens.refresh_token ?? '',
    exp: now + (tokens.expires_in ?? 3600) * 1000,
    iat: now,
  }
}

export function writeSession(ctx: Ctx, config: Config, session: Session): void {
  const value = seal({ ...session, iat: deps().now() }, sessionSecret(config), PURPOSE.session)
  ctx.setCookie(serializeCookie(SESSION_COOKIE, value, { maxAge: SESSION_MAX_AGE_S, secure: ctx.secureCookies }))
}

export function clearSession(ctx: Ctx): void {
  ctx.setCookie(serializeCookie(SESSION_COOKIE, '', { maxAge: 0, secure: ctx.secureCookies }))
}

/** The session in this request's cookie, or null (an invalid cookie is also cleared). */
export function readSession(ctx: Ctx, config: Config): Session | null {
  const raw = ctx.cookies.get(SESSION_COOKIE)
  if (!raw) return null
  const session = unseal(raw, sessionSecret(config), PURPOSE.session)
  if (!isSession(session) || deps().now() - session.iat > SESSION_MAX_AGE_S * 1000) {
    clearSession(ctx)
    return null
  }
  return session
}

export function requireSession(ctx: Ctx, config: Config): Session {
  const session = readSession(ctx, config)
  if (!session) throw new HttpError(401, NOT_AUTHENTICATED)
  return session
}

/**
 * A valid access token for the session, refreshing it first if it expires
 * within REFRESH_MARGIN_MS (and re-setting the cookie). A refresh token that
 * Spotify rejects ends the session (401, cookie cleared).
 */
export async function freshAccessToken(ctx: Ctx, config: Config, session: Session): Promise<string> {
  const now = deps().now()
  if (now < session.exp - REFRESH_MARGIN_MS) return session.at
  if (!session.rt) {
    clearSession(ctx)
    throw new HttpError(401, SESSION_EXPIRED)
  }
  const { clientId, clientSecret } = spotifyCredentials(config)
  let tokens
  try {
    tokens = await refreshAccessToken(session.rt, clientId, clientSecret)
  } catch (err) {
    const status = err instanceof UpstreamError ? err.status : 0
    console.warn(`[api] Spotify token refresh failed: ${err instanceof Error ? err.message : err}`)
    if (status === 400 || status === 401) {
      // Refresh token revoked or invalid: the session is dead
      clearSession(ctx)
      throw new HttpError(401, SESSION_EXPIRED)
    }
    throw new HttpError(502, SPOTIFY_UNAVAILABLE)
  }
  const refreshed: Session = {
    ...session,
    at: tokens.access_token,
    exp: now + (tokens.expires_in ?? 3600) * 1000,
    // Spotify may issue a new refresh token
    rt: tokens.refresh_token || session.rt,
  }
  writeSession(ctx, config, refreshed)
  return refreshed.at
}

/** Stable, non-reversible id for the session's Spotify user (stored with their analyses). */
export function ownerKey(config: Config, session: Session): string {
  return keyedHash(sessionSecret(config), PURPOSE.owner, `spotify:${session.uid}`)
}
