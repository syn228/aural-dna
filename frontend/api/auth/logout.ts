/**
 * POST /api/auth/logout → deletes the session cookie. The session exists
 * nowhere else, so this ends it. Saved analyses stay until they expire or
 * the user deletes them (DELETE /api/analyses).
 */
import { assertSameSite, json, route } from '../_lib/http.js'
import { clearSession } from '../_lib/session.js'

export const POST = route(async ctx => {
  assertSameSite(ctx.request)
  clearSession(ctx)
  return json({ detail: 'Logged out' })
})
