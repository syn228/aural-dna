/**
 * GET /api/analyses/latest → the session user's most recent unexpired
 * analysis (same shape as GET /api/analyses/<id>), or 404. Lets a returning
 * user on another browser, with no saved id, skip recomputing.
 */
import { publicRecord } from '../_lib/analysis.js'
import { getConfig } from '../_lib/config.js'
import { deps } from '../_lib/deps.js'
import { HttpError, json, route } from '../_lib/http.js'
import { ownerKey, requireSession } from '../_lib/session.js'

export const GET = route(async ctx => {
  const config = getConfig()
  const owner = ownerKey(config, await requireSession(ctx, config))
  const record = await deps().repo().latestAnalysis(owner)
  if (!record) throw new HttpError(404, 'No saved analysis.')
  return json(publicRecord(record))
})
