/**
 * POST   /api/analyses  <AnalysisPayload>  → 201 { id, created_at, expires_at }
 *   Saves an analysis computed in the browser (see _lib/analysis.ts), for 30
 *   days, linked to the session's Spotify user by an HMAC of their id. Each
 *   user keeps one: their analyses created before this one are deleted (so
 *   two saves at once never delete each other; the later one wins). A failed
 *   clean-up doesn't fail the save. Needs a session; rate-limited per user
 *   and IP.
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
  const owner = ownerKey(config, await requireSession(ctx, config))
  const payload = validatePayload(await readJson(ctx.request, MAX_BODY_BYTES))
  await enforceLimit('analyses', ctx.request, config, owner)

  const repo = deps().repo()
  const record = await repo.createAnalysis({ source: 'spotify', owner_hmac: owner, payload })
  try {
    await repo.deleteOwnerAnalyses(owner, { createdBefore: record.created_at })
  } catch (err) {
    // The new analysis is saved; older ones expire on their own
    console.error(`[api] deleting older analyses failed: ${err instanceof Error ? err.message : err}`)
  }
  return json({ id: record.id, created_at: record.created_at, expires_at: record.expires_at }, { status: 201 })
})

export const DELETE = route(async ctx => {
  assertSameSite(ctx.request)
  const config = getConfig()
  const owner = ownerKey(config, await requireSession(ctx, config))
  const deleted = await deps().repo().deleteOwnerAnalyses(owner)
  return json({ deleted })
})
