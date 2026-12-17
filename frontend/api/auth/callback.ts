/**
 * GET /api/auth/callback — Spotify redirects here with either
 *   ?code=...&state=...    (success)
 *   ?error=...&state=...   (user denied / Spotify error)
 *
 * 1. Check the state against this browser's state cookie (CSRF guard),
 *    before trusting anything else in the URL.
 * 2. Exchange the code for tokens and fetch the profile. For apps in
 *    Spotify's development mode, /me answers 403 unless the user is on the
 *    app's allowlist → ?auth_error=not_allowlisted.
 * 3. Seal tokens + id + display name into the session cookie and go to
 *    /dashboard.
 *
 * Failures go back to the login page as /?auth_error=<code>. The state
 * cookie is single use and cleared whatever the outcome.
 */
import { timingSafeEqual } from 'node:crypto'
import { type Config, getConfig, spotifyCredentials } from '../_lib/config.js'
import { deps } from '../_lib/deps.js'
import { type Ctx, route } from '../_lib/http.js'
import { OAUTH_STATE_COOKIE, redirectToApp, redirectUri, stateCookie } from '../_lib/oauth.js'
import { newSession, writeSession } from '../_lib/session.js'
import { UpstreamError, exchangeCode, getProfile } from '../_lib/spotify.js'

// Spotify's own ?error= values are short snake_case strings (access_denied…)
const SAFE_ERROR = /^[a-z_]{1,40}$/

function stateMatches(state: string | null, expected: string | undefined): boolean {
  if (!state || !expected) return false
  const a = Buffer.from(state)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

async function completeLogin(ctx: Ctx, config: Config): Promise<Response> {
  const params = ctx.url.searchParams
  if (!stateMatches(params.get('state'), ctx.cookies.get(OAUTH_STATE_COOKIE))) {
    return redirectToApp(config, ctx, '/', 'invalid_state')
  }
  const error = params.get('error')
  if (error) return redirectToApp(config, ctx, '/', SAFE_ERROR.test(error) ? error : 'spotify_error')
  const code = params.get('code')
  if (!code) return redirectToApp(config, ctx, '/', 'missing_code')

  const { clientId, clientSecret } = spotifyCredentials(config)
  let session
  try {
    const tokens = await exchangeCode(code, redirectUri(config, ctx.url), clientId, clientSecret)
    const profile = await getProfile(tokens.access_token)
    session = newSession(profile, tokens, deps().now())
  } catch (err) {
    if (!(err instanceof UpstreamError)) throw err
    console.warn(`[api] Spotify OAuth callback failed: ${err.message}`)
    return redirectToApp(config, ctx, '/', err.status === 403 ? 'not_allowlisted' : 'spotify_unavailable')
  }
  writeSession(ctx, config, session)
  return redirectToApp(config, ctx, '/dashboard')
}

export const GET = route(async ctx => {
  const config = getConfig()
  const response = await completeLogin(ctx, config)
  ctx.setCookie(stateCookie(ctx, '', 0))
  return response
})
