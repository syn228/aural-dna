/**
 * GET         /api/analyses/<id> → { id, created_at, updated_at, expires_at, source, payload, labels }
 * PATCH | PUT /api/analyses/<id>  { labels: { "<k>": { "<cluster_id>": { label, description } } } }
 *                                → { ok: true }   (merged per cluster into the stored labels)
 * DELETE      /api/analyses/<id> → { deleted: 1 }
 *
 * Ids are random UUIDs. An analysis saved from a Spotify session is only
 * visible to that user's session; anyone else (or an expired or unknown id)
 * gets 404. DELETE needs only the session cookie, not Spotify's say-so (see
 * DELETE /api/analyses). Label updates are rate-limited per user and IP, and the merged
 * labels of one analysis are capped (MAX_LABELS_JSON_BYTES → 413; the
 * database enforces its own cap too, also answered 413).
 */
import {
  type AnalysisPayload,
  LABELS_TOO_LONG,
  MAX_LABELS_JSON_BYTES,
  analysisIdFrom,
  mayAccess,
  mergedLabels,
  publicRecord,
  validateLabels,
} from '../_lib/analysis.js'
import { type Config, getConfig } from '../_lib/config.js'
import { deps } from '../_lib/deps.js'
import { type Ctx, HttpError, assertSameSite, json, readJson, route } from '../_lib/http.js'
import { enforceLimit } from '../_lib/limits.js'
import { type Session, optionalSession, ownerKey, readSession } from '../_lib/session.js'

const MAX_LABELS_BYTES = 64 * 1024
const NOT_FOUND = 'This analysis does not exist or has expired.'

/**
 * The analysis this request may see, and the owner key of its session.
 * `session` picks how the session is read: checked with Spotify when due
 * (optionalSession, the default) or from the cookie alone (readSession).
 */
async function findAccessible(
  ctx: Ctx,
  config: Config,
  session: (ctx: Ctx, config: Config) => Promise<Session | null> | Session | null = optionalSession,
) {
  const id = analysisIdFrom(ctx.url)
  if (!id) throw new HttpError(404, NOT_FOUND)
  const current = await session(ctx, config)
  const owner = current ? ownerKey(config, current) : null
  const record = await deps().repo().getAnalysis(id)
  if (!record || !mayAccess(record, owner)) throw new HttpError(404, NOT_FOUND)
  return { record, owner }
}

export const GET = route(async ctx => {
  const { record } = await findAccessible(ctx, getConfig())
  return json(publicRecord(record))
})

const updateLabels = route(async ctx => {
  assertSameSite(ctx.request)
  const config = getConfig()
  const body = await readJson(ctx.request, MAX_LABELS_BYTES)
  const { record, owner } = await findAccessible(ctx, config)
  await enforceLimit('labelSaves', ctx.request, config, owner)
  const labels = validateLabels(body, record.payload as AnalysisPayload)
  if (Buffer.byteLength(JSON.stringify(mergedLabels(record.labels, labels)), 'utf8') > MAX_LABELS_JSON_BYTES) {
    throw new HttpError(413, LABELS_TOO_LONG)
  }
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
  const { record } = await findAccessible(ctx, getConfig(), readSession)
  await deps().repo().deleteAnalysis(record.id)
  return json({ deleted: 1 })
})
