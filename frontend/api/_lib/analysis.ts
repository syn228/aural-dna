/**
 * Saved analyses: the payload format, its validation and the owner check.
 *
 * A payload is compact: each track once (names, genres, map position) plus
 * one cluster assignment per track for every archetype count. The browser
 * rebuilds the per-k dashboard data from it (src/live/payload.ts) without
 * re-running the engine, so a returning visitor sees the same map: maps are
 * not reproducible across JS engines, so they are stored, not recomputed.
 *
 * Validation rebuilds every object from known fields, so nothing else is
 * stored, and bounds every string and array.
 */
import { HttpError } from './http.js'
import type { AnalysisRecord } from './repo/types.js'

export const K_RANGE = [3, 4, 5, 6, 7, 8]
export const MAX_TRACKS = 300
export const MAX_GENRES = 12
/**
 * Most JSON bytes a validated payload may take. jsonb stores 300 tracks in
 * up to ~35 KiB more than their JSON, so this keeps every payload the API
 * accepts under the database's 512 KiB cap (analyses_payload_size).
 */
export const MAX_PAYLOAD_JSON_BYTES = 448 * 1024
const MAX_TEXT = 300
const MAX_GENRE = 80
const MAX_LABEL = 80
const MAX_DESCRIPTION = 600
const TIME_RANGES = new Set(['short_term', 'medium_term', 'long_term'])
const TRACK_ID = /^[A-Za-z0-9_-]{1,64}$/
const ART_URL = /^https:\/\/(?:i\.scdn\.co|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.spotifycdn\.com)\/[^\s"'<>]{1,400}$/
const SPOTIFY_URL = /^https:\/\/open\.spotify\.com\/[^\s"'<>]{1,200}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface StoredTrack {
  track_id: string
  track_name: string
  artist_name: string
  album_art_url: string | null
  spotify_url: string | null
  genres: string[]
  time_ranges: string[]
  x: number
  y: number
}

export interface AnalysisPayload {
  version: 1
  tracks: StoredTrack[]
  /** Per archetype count: the number of clusters the engine used and each track's cluster. */
  clusters_by_k: Record<string, { n_clusters: number; assignments: number[] }>
  explained_variance_pca: number
  ingest: { total_fetched: number; total_after_dedup: number; total_after_drop: number }
  meta: { n_dropped: number; projection: 'umap' | 'pca' }
}

export type LabelsByK = AnalysisRecord['labels']

const invalid = (what: string) => new HttpError(400, `Invalid analysis: ${what}.`)

/** 413 details: the payload, or the merged labels, are over the size caps (ours or the database's). */
export const ANALYSIS_TOO_LARGE = 'This analysis is too large to save.'
export const LABELS_TOO_LONG = 'These archetype names are too long to save.'

const isText = (v: unknown, max = MAX_TEXT): v is string => typeof v === 'string' && v.length <= max
const isCount = (v: unknown, max = 100_000): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max
const isCoord = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e6

/** s cut to at most max UTF-16 units, without splitting a surrogate pair. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s
  const cut = s.slice(0, max)
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}

/**
 * One track, rebuilt from known fields. Structural problems (ids, types,
 * coordinates) reject the save; cosmetic ones don't: over-long names and
 * genres are cut, surplus genres dropped, and album art or links that are not
 * on Spotify's hosts become null.
 */
function track(raw: unknown, i: number): StoredTrack {
  const t = raw as Record<string, unknown> | null
  const where = `tracks[${i}]`
  if (!t || typeof t !== 'object') throw invalid(where)
  if (typeof t.track_id !== 'string' || !TRACK_ID.test(t.track_id)) throw invalid(`${where}.track_id`)
  if (typeof t.track_name !== 'string' || typeof t.artist_name !== 'string') throw invalid(`${where} names`)
  const art = typeof t.album_art_url === 'string' && ART_URL.test(t.album_art_url) ? t.album_art_url : null
  const link = typeof t.spotify_url === 'string' && SPOTIFY_URL.test(t.spotify_url) ? t.spotify_url : null
  if (!Array.isArray(t.genres) || !t.genres.every(g => typeof g === 'string')) throw invalid(`${where}.genres`)
  const genres = [...new Set((t.genres as string[]).map(g => clip(g, MAX_GENRE)).filter(g => g.trim()))].slice(0, MAX_GENRES)
  if (genres.length === 0) throw invalid(`${where}.genres`)
  if (!Array.isArray(t.time_ranges) || t.time_ranges.length > 3 || !t.time_ranges.every(r => TIME_RANGES.has(r as string))) {
    throw invalid(`${where}.time_ranges`)
  }
  if (!isCoord(t.x) || !isCoord(t.y)) throw invalid(`${where} coordinates`)
  return {
    track_id: t.track_id,
    track_name: clip(t.track_name, MAX_TEXT),
    artist_name: clip(t.artist_name, MAX_TEXT),
    album_art_url: art,
    spotify_url: link,
    genres,
    time_ranges: [...new Set(t.time_ranges as string[])],
    x: t.x,
    y: t.y,
  }
}

export function validatePayload(raw: unknown): AnalysisPayload {
  const p = raw as Record<string, unknown> | null
  if (!p || typeof p !== 'object' || p.version !== 1) throw invalid('version must be 1')
  if (!Array.isArray(p.tracks) || p.tracks.length < 2 || p.tracks.length > MAX_TRACKS) {
    throw invalid(`between 2 and ${MAX_TRACKS} tracks`)
  }
  const tracks = p.tracks.map(track)
  if (new Set(tracks.map(t => t.track_id)).size !== tracks.length) throw invalid('duplicate track ids')

  const byK = p.clusters_by_k as Record<string, unknown> | null
  if (!byK || typeof byK !== 'object' || Array.isArray(byK)) throw invalid('clusters_by_k')
  const clusters_by_k: AnalysisPayload['clusters_by_k'] = {}
  for (const [k, value] of Object.entries(byK)) {
    if (!K_RANGE.includes(Number(k)) || String(Number(k)) !== k) throw invalid(`clusters_by_k key ${JSON.stringify(k).slice(0, 10)}`)
    const v = value as Record<string, unknown> | null
    const n = v?.n_clusters
    if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > Number(k)) throw invalid(`clusters_by_k[${k}].n_clusters`)
    const a = v?.assignments
    if (!Array.isArray(a) || a.length !== tracks.length || !a.every(c => Number.isInteger(c) && c >= 0 && c < (n as number))) {
      throw invalid(`clusters_by_k[${k}].assignments`)
    }
    clusters_by_k[k] = { n_clusters: n as number, assignments: [...(a as number[])] }
  }
  if (Object.keys(clusters_by_k).length === 0) throw invalid('clusters_by_k is empty')

  const ev = p.explained_variance_pca
  if (typeof ev !== 'number' || !(ev >= 0 && ev <= 1)) throw invalid('explained_variance_pca')
  const ingest = p.ingest as Record<string, unknown> | null
  if (!ingest || !isCount(ingest.total_fetched) || !isCount(ingest.total_after_dedup) || !isCount(ingest.total_after_drop)) {
    throw invalid('ingest')
  }
  const meta = p.meta as Record<string, unknown> | null
  if (!meta || !isCount(meta.n_dropped) || (meta.projection !== 'umap' && meta.projection !== 'pca')) throw invalid('meta')

  const payload: AnalysisPayload = {
    version: 1,
    tracks,
    clusters_by_k,
    explained_variance_pca: ev,
    ingest: {
      total_fetched: ingest.total_fetched as number,
      total_after_dedup: ingest.total_after_dedup as number,
      total_after_drop: ingest.total_after_drop as number,
    },
    meta: { n_dropped: meta.n_dropped as number, projection: meta.projection },
  }
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_PAYLOAD_JSON_BYTES) {
    throw new HttpError(413, ANALYSIS_TOO_LARGE)
  }
  return payload
}

/** Most JSON bytes the stored labels of one analysis may take (the database caps them at 64 KiB). */
export const MAX_LABELS_JSON_BYTES = 48 * 1024

/**
 * `{ labels: { "<k>": { "<cluster_id>": { label, description } } } }`, checked against the payload.
 *
 * Keys are looked up as own properties only: "constructor", "__proto__" and
 * friends must not reach Object.prototype (where `n_clusters` would be
 * undefined and every cluster id would pass). The result has no prototype.
 */
export function validateLabels(raw: unknown, payload: AnalysisPayload): LabelsByK {
  const labels = (raw as { labels?: unknown } | null)?.labels as Record<string, unknown> | undefined
  const bad = (what: string) => new HttpError(400, `Invalid labels: ${what}.`)
  if (!labels || typeof labels !== 'object' || Array.isArray(labels) || Object.keys(labels).length === 0) throw bad('send { labels: { k: { cluster_id: { label, description } } } }')
  const byK = payload?.clusters_by_k
  const out: LabelsByK = Object.create(null)
  for (const [k, perCluster] of Object.entries(labels)) {
    const known = K_RANGE.includes(Number(k)) && String(Number(k)) === k && !!byK && typeof byK === 'object' && Object.hasOwn(byK, k)
    const n = known ? (byK[k] as { n_clusters?: unknown } | null)?.n_clusters : undefined
    if (!known || !Number.isInteger(n) || (n as number) < 1 || (n as number) > Number(k)) throw bad(`k=${k.slice(0, 4)}`)
    if (!perCluster || typeof perCluster !== 'object' || Array.isArray(perCluster)) throw bad(`k=${k}`)
    const entries: Record<string, { label: string; description: string }> = Object.create(null)
    for (const [cid, entry] of Object.entries(perCluster as Record<string, unknown>)) {
      const id = Number(cid)
      if (!Number.isInteger(id) || String(id) !== cid || id < 0 || id >= (n as number)) throw bad(`cluster ${cid.slice(0, 4)}`)
      const e = entry as Record<string, unknown> | null
      if (!e || typeof e !== 'object' || typeof e.label !== 'string' || !e.label.trim() || e.label.length > MAX_LABEL || !isText(e.description, MAX_DESCRIPTION)) {
        throw bad(`entry for cluster ${cid}`)
      }
      entries[cid] = { label: e.label.trim(), description: (e.description as string).trim() }
    }
    out[k] = entries
  }
  return out
}

/** The stored labels after merging `update` in per k and cluster, as the database does. */
export function mergedLabels(current: LabelsByK | null | undefined, update: LabelsByK): LabelsByK {
  const out: LabelsByK = { ...(current ?? {}) }
  for (const [k, perCluster] of Object.entries(update)) out[k] = { ...(out[k] ?? {}), ...perCluster }
  return out
}

/** What clients see of a record: never owner_hmac. */
export function publicRecord(record: AnalysisRecord) {
  return {
    id: record.id,
    created_at: record.created_at,
    updated_at: record.updated_at,
    expires_at: record.expires_at,
    source: record.source,
    payload: record.payload,
    labels: record.labels ?? {},
  }
}

/** The analysis id from /api/analyses/<id> (or ?id=, as Vercel passes dynamic segments). */
export function analysisIdFrom(url: URL): string | null {
  const segment = url.pathname.match(/\/api\/analyses\/([^/]+)\/?$/)?.[1]
  for (const id of [segment, url.searchParams.get('id')]) {
    if (id && UUID.test(id)) return id.toLowerCase()
  }
  return null
}

/**
 * Whether this caller may see or change the record: the owner's session for
 * analyses saved from a Spotify session (all of them, today); anyone with
 * the id for an analysis without an owner.
 */
export function mayAccess(record: AnalysisRecord, ownerHmac: string | null): boolean {
  return record.owner_hmac === null || (ownerHmac !== null && record.owner_hmac === ownerHmac)
}
