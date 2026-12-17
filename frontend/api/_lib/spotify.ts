/**
 * Spotify Web API client: the OAuth URLs and token calls, the profile and
 * top tracks. Every call throws UpstreamError on a non-2xx answer or a
 * network failure; callers map that to user-facing errors.
 */
import { deadline } from './deadline.js'
import { deps } from './deps.js'

export const SPOTIFY_AUTHORIZE_URL = 'https://accounts.spotify.com/authorize'
export const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token'
export const SPOTIFY_API_BASE = 'https://api.spotify.com/v1'

// Only /me/top/tracks needs a scope. /me returns id + display_name without
// any (user-read-private / user-read-email would add country, product and
// email, none of which the app uses).
export const SCOPES = 'user-top-read'
export const TIME_RANGES = ['short_term', 'medium_term', 'long_term'] as const
export type TimeRange = (typeof TIME_RANGES)[number]

/** Default time a Spotify call may take (the whole answer, body included). */
export const SPOTIFY_TIMEOUT_MS = 10_000

/** Per-call options: a shorter timeout (e.g. for the session check). */
export interface CallOptions {
  timeoutMs?: number
}

export class UpstreamError extends Error {
  /** HTTP status from Spotify, or 0 when it could not be reached. */
  readonly status: number
  readonly retryAfter: string | null

  constructor(status: number, message: string, retryAfter: string | null = null) {
    super(message)
    this.name = 'UpstreamError'
    this.status = status
    this.retryAfter = retryAfter
  }
}

export interface TokenResponse {
  access_token: string
  refresh_token?: string
  expires_in?: number
}

async function call(url: string, init: RequestInit, what: string, options: CallOptions = {}): Promise<unknown> {
  // setTimeout-based (deadline.ts), so fake timers drive it in tests
  const limit = deadline(options.timeoutMs ?? SPOTIFY_TIMEOUT_MS)
  try {
    let response: Response
    try {
      response = await deps().fetch(url, { ...init, signal: limit.signal })
    } catch (err) {
      throw new UpstreamError(0, `${what}: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new UpstreamError(response.status, `${what}: HTTP ${response.status}`, response.headers.get('retry-after'))
    }
    try {
      return await response.json()
    } catch {
      // Unreadable, or the time ran out while reading it
      throw new UpstreamError(limit.signal.aborted ? 0 : 502, `${what}: invalid JSON`)
    }
  } finally {
    limit.clear()
  }
}

export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: SCOPES,
    state,
  })
  return `${SPOTIFY_AUTHORIZE_URL}?${params}`
}

function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`
}

async function tokenCall(body: Record<string, string>, clientId: string, clientSecret: string, what: string, options: CallOptions = {}) {
  const data = (await call(
    SPOTIFY_TOKEN_URL,
    {
      method: 'POST',
      headers: {
        authorization: basicAuth(clientId, clientSecret),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(body).toString(),
    },
    what,
    options,
  )) as Partial<TokenResponse> | null
  if (!data || typeof data.access_token !== 'string' || !data.access_token) {
    throw new UpstreamError(502, `${what}: no access token in the answer`)
  }
  return data as TokenResponse
}

export function exchangeCode(code: string, redirectUri: string, clientId: string, clientSecret: string) {
  return tokenCall({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }, clientId, clientSecret, 'token exchange')
}

export function refreshAccessToken(refreshToken: string, clientId: string, clientSecret: string, options: CallOptions = {}) {
  return tokenCall({ grant_type: 'refresh_token', refresh_token: refreshToken }, clientId, clientSecret, 'token refresh', options)
}

const bearer = (accessToken: string) => ({ authorization: `Bearer ${accessToken}` })

export interface SpotifyProfile {
  id: string
  display_name: string | null
}

export async function getProfile(accessToken: string, options: CallOptions = {}): Promise<SpotifyProfile> {
  const data = (await call(`${SPOTIFY_API_BASE}/me`, { headers: bearer(accessToken) }, 'profile', options)) as {
    id?: unknown
    display_name?: unknown
  } | null
  if (!data || typeof data.id !== 'string' || !data.id) throw new UpstreamError(502, 'profile: no user id')
  return { id: data.id, display_name: typeof data.display_name === 'string' ? data.display_name : null }
}

/** Spotify's track object, as far as the app reads it. */
export interface SpotifyTrack {
  id?: string | null
  name?: string
  artists?: { id?: string; name?: string }[]
  album?: { name?: string; images?: { url?: string; width?: number | null }[] }
  external_urls?: { spotify?: string }
}

export async function getTopTracks(accessToken: string, timeRange: TimeRange, limit = 50): Promise<SpotifyTrack[]> {
  const params = new URLSearchParams({ time_range: timeRange, limit: String(limit) })
  const data = (await call(`${SPOTIFY_API_BASE}/me/top/tracks?${params}`, { headers: bearer(accessToken) }, `top tracks (${timeRange})`)) as {
    items?: unknown
  } | null
  return Array.isArray(data?.items) ? (data.items as SpotifyTrack[]) : []
}
