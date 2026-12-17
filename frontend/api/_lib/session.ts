/**
 * The login session lives only in the browser: an encrypted, HttpOnly cookie
 * holding the Spotify tokens and the user's id and display name (crypto.ts,
 * AES-256-GCM under a key derived from SESSION_SECRET). Nothing about it is
 * stored on the server, so logout is deleting the cookie.
 *
 * Access tokens are refreshed transparently when they are within a minute of
 * expiry, and the cookie is re-set with the new tokens. A session lasts
 * SESSION_MAX_AGE_S (7 days) from login, however often it is used; then the
 * user logs in again. At most once every SESSION_VERIFY_INTERVAL_MS (24 h),
 * a route that needs the session asks Spotify (/me) whether the account
 * still has access, giving it SESSION_VERIFY_TIMEOUT_MS per call: a 401 or
 * 403 (access revoked, or no longer on the app's allowlist), or another
 * account, ends the session; a temporary failure (timeout, network, 429,
 * 5xx) keeps it and postpones the check by SESSION_VERIFY_RETRY_MS (stored
 * in the cookie), so requests don't each wait for a Spotify that is down.
 *
 * "Delete my data" only needs the cookie (readSession), so it still works
 * for an account Spotify no longer accepts.
 */
import { type Config, sessionSecret, spotifyCredentials } from './config.js'
import { PURPOSE, keyedHash, seal, unseal } from './crypto.js'
import { deps } from './deps.js'
import { type Ctx, HttpError, NOT_AUTHENTICATED, serializeCookie } from './http.js'
import { type CallOptions, UpstreamError, getProfile, refreshAccessToken } from './spotify.js'

export const SESSION_COOKIE = 'session'
/** Absolute session lifetime, from login. */
export const SESSION_MAX_AGE_S = 7 * 24 * 3600
/** How often Spotify is asked whether the account still has access. */
export const SESSION_VERIFY_INTERVAL_MS = 24 * 3600 * 1000
/** After a check that failed for a temporary reason, the next one is this much later. */
export const SESSION_VERIFY_RETRY_MS = 15 * 60 * 1000
/** Time each Spotify call of the check (token refresh, /me) may take. */
export const SESSION_VERIFY_TIMEOUT_MS = 2_500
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
  /** Login time (ms since epoch): the session ends SESSION_MAX_AGE_S after it. */
  lt: number
  /** When Spotify last confirmed the account (ms since epoch). */
  vt: number
  /** After a check that could not reach Spotify: no new check before this (ms since epoch). */
  nv?: number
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
    Number.isFinite(s.iat) &&
    Number.isFinite(s.lt) &&
    Number.isFinite(s.vt) &&
    (s.nv === undefined || Number.isFinite(s.nv))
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
    lt: now,
    // the login itself just read the profile
    vt: now,
  }
}

/** Milliseconds the session has left. */
function remainingMs(session: Session, now: number): number {
  return session.lt + SESSION_MAX_AGE_S * 1000 - now
}

export function writeSession(ctx: Ctx, config: Config, session: Session): void {
  const now = deps().now()
  const value = seal({ ...session, iat: now }, sessionSecret(config), PURPOSE.session)
  // The cookie expires with the session (never later than 7 days after login)
  const maxAge = Math.max(0, Math.floor(remainingMs(session, now) / 1000))
  ctx.setCookie(serializeCookie(SESSION_COOKIE, value, { maxAge, secure: ctx.secureCookies }))
}

export function clearSession(ctx: Ctx): void {
  ctx.setCookie(serializeCookie(SESSION_COOKIE, '', { maxAge: 0, secure: ctx.secureCookies }))
}

/**
 * The session in this request's cookie, or null; an invalid cookie, or one
 * past the session's 7 days, is also cleared. Cookie only: no Spotify check.
 */
export function readSession(ctx: Ctx, config: Config): Session | null {
  const raw = ctx.cookies.get(SESSION_COOKIE)
  if (!raw) return null
  const session = unseal(raw, sessionSecret(config), PURPOSE.session)
  if (!isSession(session) || remainingMs(session, deps().now()) <= 0) {
    clearSession(ctx)
    return null
  }
  return session
}

/** The request's session, checked with Spotify if it is due (see verified); 401 without one. */
export async function requireSession(ctx: Ctx, config: Config): Promise<Session> {
  const session = readSession(ctx, config)
  if (!session) throw new HttpError(401, NOT_AUTHENTICATED)
  return verified(ctx, config, session)
}

/** requireSession for routes that also serve visitors without a session: null instead of 401. */
export async function optionalSession(ctx: Ctx, config: Config): Promise<Session | null> {
  const session = readSession(ctx, config)
  if (!session) return null
  try {
    return await verified(ctx, config, session)
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) return null
    throw err
  }
}

/** When the session is next due for a Spotify check. */
export function nextVerification(session: Session): number {
  return session.nv ?? session.vt + SESSION_VERIFY_INTERVAL_MS
}

/**
 * The session, re-checked with Spotify when it is due (nextVerification):
 * /me with a fresh access token, each call within SESSION_VERIFY_TIMEOUT_MS.
 * 401 or 403 from /me, another account, or a refresh token Spotify refuses
 * ends the session (401, cookie cleared). Success stores the check time
 * (and the current display name) in the cookie. Any other failure keeps the
 * session and stores when to try again (SESSION_VERIFY_RETRY_MS from now).
 */
async function verified(ctx: Ctx, config: Config, session: Session): Promise<Session> {
  const now = deps().now()
  if (now < nextVerification(session)) return session
  const timeout = { timeoutMs: SESSION_VERIFY_TIMEOUT_MS }
  const retryLater = (s: Session, why: unknown): Session => {
    console.warn(
      `[api] Spotify session check failed (trying again in ${SESSION_VERIFY_RETRY_MS / 60_000} min): ${why instanceof Error ? why.message : why}`,
    )
    const postponed: Session = { ...s, nv: now + SESSION_VERIFY_RETRY_MS }
    writeSession(ctx, config, postponed)
    return postponed
  }
  let current: Session
  let profile
  try {
    current = await freshSession(ctx, config, session, timeout)
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) throw err // the refresh token was refused: already ended
    return retryLater(session, err)
  }
  try {
    profile = await getProfile(current.at, timeout)
  } catch (err) {
    const status = err instanceof UpstreamError ? err.status : 0
    if (status === 401 || status === 403) {
      console.warn(`[api] Spotify no longer accepts this session (${status}): ending it`)
      clearSession(ctx)
      throw new HttpError(401, SESSION_EXPIRED)
    }
    return retryLater(current, err)
  }
  if (profile.id !== session.uid) {
    clearSession(ctx)
    throw new HttpError(401, SESSION_EXPIRED)
  }
  const { nv: _postponed, ...rest } = current
  const checked: Session = {
    ...rest,
    name: profile.display_name ? profile.display_name.slice(0, MAX_NAME_LENGTH) : null,
    vt: now,
  }
  writeSession(ctx, config, checked)
  return checked
}

/**
 * A valid access token for the session, refreshing it first if it expires
 * within REFRESH_MARGIN_MS (and re-setting the cookie). A refresh token that
 * Spotify rejects ends the session (401, cookie cleared).
 */
export async function freshAccessToken(ctx: Ctx, config: Config, session: Session): Promise<string> {
  return (await freshSession(ctx, config, session)).at
}

/** The session with an access token valid for at least REFRESH_MARGIN_MS (see freshAccessToken). */
async function freshSession(ctx: Ctx, config: Config, session: Session, options: CallOptions = {}): Promise<Session> {
  const now = deps().now()
  if (now < session.exp - REFRESH_MARGIN_MS) return session
  if (!session.rt) {
    clearSession(ctx)
    throw new HttpError(401, SESSION_EXPIRED)
  }
  const { clientId, clientSecret } = spotifyCredentials(config)
  let tokens
  try {
    tokens = await refreshAccessToken(session.rt, clientId, clientSecret, options)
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
  return refreshed
}

/** Stable, non-reversible id for the session's Spotify user (stored with their analyses). */
export function ownerKey(config: Config, session: Session): string {
  return keyedHash(sessionSecret(config), PURPOSE.owner, `spotify:${session.uid}`)
}
