/**
 * Shared bits of the Spotify OAuth routes (auth/login, auth/callback).
 *
 * The random `state` goes both into the Spotify URL and into a short-lived
 * HttpOnly cookie of the browser that started the login (no server-side
 * store), so a callback only succeeds in that same browser, within
 * OAUTH_STATE_TTL_S, and only for its most recent login attempt.
 */
import type { Config } from './config.js'
import { type Ctx, appUrl, serializeCookie } from './http.js'

export const OAUTH_STATE_COOKIE = 'oauth_state'
export const OAUTH_STATE_COOKIE_PATH = '/api/auth'
export const OAUTH_STATE_TTL_S = 10 * 60

/** SPOTIFY_REDIRECT_URI, or this deployment's own callback URL. */
export function redirectUri(config: Config, requestUrl: URL): string {
  return config.spotifyRedirectUri ?? `${requestUrl.origin}/api/auth/callback`
}

export function stateCookie(ctx: Ctx, state: string, maxAge = OAUTH_STATE_TTL_S): string {
  return serializeCookie(OAUTH_STATE_COOKIE, state, {
    maxAge,
    path: OAUTH_STATE_COOKIE_PATH,
    secure: ctx.secureCookies,
  })
}

/** 302 to a page of the app, optionally with ?auth_error=<code> for the login page. */
export function redirectToApp(config: Config, ctx: Ctx, path: string, authError?: string): Response {
  let location = appUrl(config.appUrl, ctx.url, path)
  if (authError) location += `?auth_error=${encodeURIComponent(authError)}`
  return redirect(location)
}

/** A redirect with mutable headers (Response.redirect's are immutable). */
export function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } })
}
