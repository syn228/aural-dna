/**
 * Between the engine's output and a saved analysis (api/_lib/analysis.ts).
 *
 * toPayload keeps each track once, with its map position, plus each track's
 * cluster for every archetype count. byKFromPayload rebuilds the dashboard's
 * per-k data (the /api/analysis/clusters shape) with the engine's own
 * summarise(), so a saved analysis renders exactly as it did when computed,
 * without the engine (or its worker) and on any browser.
 */
import { summarise } from '../engine/summarise.ts'
import type { ClusterSummary, EngineResult, KResult } from '../engine/types.ts'

export const K_VALUES = [3, 4, 5, 6, 7, 8]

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

export interface IngestStats {
  total_fetched: number
  total_after_dedup: number
  total_after_drop: number
}

export interface AnalysisPayload {
  version: 1
  tracks: StoredTrack[]
  clusters_by_k: Record<string, { n_clusters: number; assignments: number[] }>
  explained_variance_pca: number
  ingest: IngestStats
  meta: { n_dropped: number; projection: 'umap' | 'pca' }
}

export interface Label {
  label: string
  description: string
}

/** k → cluster id → label */
export type LabelsByK = Record<string, Record<string, Label>>

export interface DashboardData extends KResult {
  ingest: IngestStats
  clusters: (ClusterSummary & { label?: string; description?: string; label_pending?: boolean })[]
}

export function toPayload(result: EngineResult, ingest: { total_fetched: number; total_after_dedup: number }): AnalysisPayload {
  const ks = K_VALUES.filter(k => result.by_k[String(k)])
  const first = result.by_k[String(ks[0])]
  return {
    version: 1,
    tracks: first.points.map(p => ({
      track_id: p.track_id,
      track_name: p.track_name,
      artist_name: p.artist_name,
      album_art_url: p.album_art_url,
      spotify_url: p.spotify_url,
      genres: p.genres,
      time_ranges: p.time_ranges,
      x: p.x,
      y: p.y,
    })),
    clusters_by_k: Object.fromEntries(
      ks.map(k => {
        const body = result.by_k[String(k)]
        return [String(k), { n_clusters: body.n_clusters, assignments: body.points.map(p => p.cluster) }]
      }),
    ),
    explained_variance_pca: first.explained_variance_pca,
    ingest: { ...ingest, total_after_drop: result.meta.n_tracks },
    meta: { n_dropped: result.meta.n_dropped, projection: result.meta.projection },
  }
}

export function byKFromPayload(payload: AnalysisPayload): Record<string, DashboardData> {
  const coords = payload.tracks.map(t => [t.x, t.y])
  const out: Record<string, DashboardData> = {}
  for (const [k, { n_clusters, assignments }] of Object.entries(payload.clusters_by_k)) {
    const body = summarise(payload.tracks, assignments, n_clusters, coords, payload.explained_variance_pca)
    out[k] = { ...body, ingest: payload.ingest }
  }
  return out
}

/** The k's clusters with their names (or a pending flag while names are on their way). */
export function withLabels(data: DashboardData, labels: Record<string, Label> | undefined, pending: boolean): DashboardData {
  return {
    ...data,
    clusters: data.clusters.map(c => {
      const l = labels?.[String(c.cluster_id)]
      if (l) return { ...c, label: l.label, description: l.description }
      return pending ? { ...c, label_pending: true } : c
    }),
  }
}

export function hasAllLabels(data: DashboardData, labels: Record<string, Label> | undefined): boolean {
  return data.clusters.every(c => labels?.[String(c.cluster_id)])
}

/** The /api/labels request body for one k. */
export function labelRequest(data: DashboardData) {
  return {
    clusters: data.clusters.map(c => ({
      cluster_id: c.cluster_id,
      top_genres: c.top_genres,
      track_count: c.track_count,
      tracks: c.tracks.map(t => ({ track_id: t.track_id, track_name: t.track_name, artist_name: t.artist_name })),
    })),
  }
}

/** Generic names, as the server's fallback, for when no names could be fetched. */
export function fallbackLabels(data: DashboardData): Record<string, Label> {
  return Object.fromEntries(
    data.clusters.map(c => [
      String(c.cluster_id),
      {
        label: `Sonic Archetype ${c.cluster_id}`,
        description:
          `A distinctive cluster built around ${c.top_genres.slice(0, 3).join(', ')}. ` +
          'This archetype reflects a consistent and recognisable corner of your musical taste.',
      },
    ]),
  )
}
