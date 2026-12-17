/**
 * POST   /api/analyses  <AnalysisPayload>  → 201 { id, created_at, expires_at }
 *   Saves an analysis computed in the browser (see _lib/analysis.ts), for 30
 *   days, linked to the session's Spotify user by an HMAC of their id. Each
 *   user keeps one: their older analyses are deleted. Needs a session;
 *   rate-limited per user and IP.
 *
 * DELETE /api/analyses  → { deleted: n }
 *   "Delete my data": removes every analysis of the session's user.
 */
import { validatePayload } from '../_lib/analysis.js'
import { getConfig } from '../_lib/config.js'
import { deps } from '../_lib/deps.js'
import { assertSameSite, json, readJson, route } from '../_lib/http.js'
import { enforceLimit } from '../_lib/limits.js'
import { ownerKey, requireSession } from '../_lib/session.js'

const MAX_BODY_BYTES = 512 * 1024

export const POST = route(async ctx => {
  assertSameSite(ctx.request)
  const config = getConfig()
  const owner = ownerKey(config, requireSession(ctx, config))
  const payload = validatePayload(await readJson(ctx.request, MAX_BODY_BYTES))
  await enforceLimit('analyses', ctx.request, config, owner)

  const repo = deps().repo()
  const record = await repo.createAnalysis({ source: 'spotify', owner_hmac: owner, payload })
  await repo.deleteOwnerAnalyses(owner, record.id)
  return json({ id: record.id, created_at: record.created_at, expires_at: record.expires_at }, { status: 201 })
})

export const DELETE = route(async ctx => {
  assertSameSite(ctx.request)
  const config = getConfig()
  const owner = ownerKey(config, requireSession(ctx, config))
  const deleted = await deps().repo().deleteOwnerAnalyses(owner)
  return json({ deleted })
})
