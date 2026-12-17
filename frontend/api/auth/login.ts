/**
 * GET /api/auth/login → sets a short-lived OAuth state cookie and redirects
 * to Spotify's consent page (scope user-top-read only).
 */
import { getConfig, spotifyCredentials } from '../_lib/config.js'
import { randomToken } from '../_lib/crypto.js'
import { route } from '../_lib/http.js'
import { redirect, redirectUri, stateCookie } from '../_lib/oauth.js'
import { authorizeUrl } from '../_lib/spotify.js'

export const GET = route(async ctx => {
  const config = getConfig()
  const { clientId } = spotifyCredentials(config)
  const state = randomToken(16)
  ctx.setCookie(stateCookie(ctx, state))
  return redirect(authorizeUrl(clientId, redirectUri(config, ctx.url), state))
})
