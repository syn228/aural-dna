/**
 * GET /api/auth/me → the logged-in user's { id, display_name } (from the
 * session cookie), or 401. Like every route that needs the session, it asks
 * Spotify at most once a day whether the account still has access.
 */
import { getConfig } from '../_lib/config.js'
import { json, route } from '../_lib/http.js'
import { requireSession } from '../_lib/session.js'

export const GET = route(async ctx => {
  const session = await requireSession(ctx, getConfig())
  return json({ id: session.uid, display_name: session.name })
})
