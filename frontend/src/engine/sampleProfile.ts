/**
 * /demo?engine=browser: recompute the static sample profile with the taste
 * engine in a Web Worker — a no-login check that the engine runs in this
 * browser (the live dashboard uses the same worker). Loaded lazily, together
 * with client.ts.
 */
import { analyseTracks } from './client.ts'
import type { ClusterSummary, EngineTrack, KResult } from './types.ts'

interface Labelled {
  label: string
  description: string
}

type LabelledCluster = ClusterSummary & Partial<Labelled>

export interface SampleProfile {
  meta: { description?: string; default_k?: number; [key: string]: unknown }
  by_k: Record<string, KResult & { clusters: LabelledCluster[]; ingest?: unknown }>
}

const TRACK_KEYS = [
  'track_id', 'track_name', 'artist_name', 'album_art_url', 'spotify_url', 'genres', 'time_ranges',
] as const

function tracksFrom(profile: SampleProfile): EngineTrack[] {
  const body = profile.by_k[String(profile.meta?.default_k ?? 5)] ?? Object.values(profile.by_k)[0]
  return body.points.map(p => Object.fromEntries(TRACK_KEYS.map(k => [k, p[k]])) as unknown as EngineTrack)
}

function genericLabel(cluster: ClusterSummary): Labelled {
  // Same wording as backend/scripts/build_demo.py's fallback
  return {
    label: `Sonic Archetype ${cluster.cluster_id}`,
    description:
      `A distinctive cluster built around ${cluster.top_genres.slice(0, 3).join(', ')}. ` +
      'This archetype reflects a consistent and recognisable corner of your musical taste.',
  }
}

/**
 * Reuse the precomputed archetype names for recomputed clusters that hold
 * (mostly) the same tracks: one-to-one, best track-set overlap (Jaccard ≥ 0.5)
 * first. Other clusters get a generic name.
 */
export function attachLabels(
  clusters: ClusterSummary[],
  labelled: LabelledCluster[],
): (ClusterSummary & Labelled)[] {
  const ids = (c: ClusterSummary) => new Set(c.tracks.map(t => t.track_id))
  const pairs: [number, number, number][] = []
  clusters.forEach((c, i) => {
    const a = ids(c)
    labelled.forEach((l, j) => {
      const b = ids(l)
      let shared = 0
      for (const id of a) if (b.has(id)) shared++
      pairs.push([shared / (a.size + b.size - shared || 1), i, j])
    })
  })
  pairs.sort((x, y) => y[0] - x[0])

  const match = new Map<number, number>()
  const taken = new Set<number>()
  for (const [overlap, i, j] of pairs) {
    if (overlap < 0.5) break
    if (match.has(i) || taken.has(j)) continue
    match.set(i, j)
    taken.add(j)
  }
  return clusters.map((c, i) => {
    const l = match.has(i) ? labelled[match.get(i)!] : undefined
    return { ...c, ...(l?.label ? { label: l.label, description: l.description ?? '' } : genericLabel(c)) }
  })
}

/** Recompute every archetype count in the worker, keeping names and ingest stats. */
export async function computeSampleProfile(profile: SampleProfile): Promise<SampleProfile & { wallMs: number }> {
  const result = await analyseTracks(tracksFrom(profile))
  const byK: SampleProfile['by_k'] = {}
  for (const [k, body] of Object.entries(result.by_k)) {
    const precomputed = profile.by_k[k]
    byK[k] = {
      ...body,
      clusters: attachLabels(body.clusters, precomputed?.clusters ?? []),
      ingest: precomputed?.ingest,
    }
  }
  return { meta: profile.meta, by_k: byK, wallMs: result.wallMs }
}
