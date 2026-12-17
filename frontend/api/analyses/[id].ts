/**
 * GET         /api/analyses/<id> → { id, created_at, updated_at, expires_at, source, payload, labels }
 * PATCH | PUT /api/analyses/<id>  { labels: { "<k>": { "<cluster_id>": { label, description } } } }
 *                                → { ok: true }   (merged per cluster into the stored labels)
 * DELETE      /api/analyses/<id> → { deleted: 1 }
 *
 * Ids are random UUIDs. An analysis saved from a Spotify session is only
 * visible to that user's session; anyone else (or an expired or unknown id)
 * gets 404.
 */
import { type AnalysisPayload, analysisIdFrom, mayAccess, publicRecord, validateLabels } from '../_lib/analysis.js'
import { type Config, getConfig } from '../_lib/config.js'
import { deps } from '../_lib/deps.js'
import { type Ctx, HttpError, assertSameSite, json, readJson, route } from '../_lib/http.js'
import { ownerKey, readSession } from '../_lib/session.js'

const MAX_LABELS_BYTES = 64 * 1024
const NOT_FOUND = 'This analysis does not exist or has expired.'

async function findAccessible(ctx: Ctx, config: Config) {
  const id = analysisIdFrom(ctx.url)
  if (!id) throw new HttpError(404, NOT_FOUND)
  const session = readSession(ctx, config)
  const record = await deps().repo().getAnalysis(id)
  if (!record || !mayAccess(record, session ? ownerKey(config, session) : null)) throw new HttpError(404, NOT_FOUND)
  return record
}

export const GET = route(async ctx => {
  const record = await findAccessible(ctx, getConfig())
  return json(publicRecord(record))
})

const updateLabels = route(async ctx => {
  assertSameSite(ctx.request)
  const config = getConfig()
  const body = await readJson(ctx.request, MAX_LABELS_BYTES)
  const record = await findAccessible(ctx, config)
  const labels = validateLabels(body, record.payload as AnalysisPayload)
  const repo = deps().repo()
  for (const [k, perCluster] of Object.entries(labels)) {
    if (!(await repo.mergeAnalysisLabels(record.id, k, perCluster))) throw new HttpError(404, NOT_FOUND)
  }
  return json({ ok: true })
})

export const PATCH = updateLabels
export const PUT = updateLabels

export const DELETE = route(async ctx => {
  assertSameSite(ctx.request)
  const record = await findAccessible(ctx, getConfig())
  await deps().repo().deleteAnalysis(record.id)
  return json({ deleted: 1 })
})
