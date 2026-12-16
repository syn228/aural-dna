/**
 * Builds the per-k response body exactly as PipelineResult.for_k does in
 * backend/app/ml/pipeline.py: cluster summaries (top 5 genres by count, ties
 * in first-seen order; time-range counts; member tracks) and map points.
 */
import type { ClusterSummary, EngineTrack, KResult, MapPoint, TrackInfo } from './types.ts'

/**
 * Python's round(x, digits): correctly rounded, exact ties to even.
 * An exact decimal tie at `digits` places is only possible when
 * x · 2^(digits+1) is an odd integer.
 */
export function pyRound(x: number, digits: number): number {
  if (!Number.isFinite(x)) return x
  const scaledByTwo = x * 2 ** (digits + 1)
  if (Number.isInteger(scaledByTwo) && scaledByTwo % 2 !== 0) {
    const q = Math.floor(x * 10 ** digits) // exact here
    return (q % 2 === 0 ? q : q + 1) / 10 ** digits
  }
  return Number(x.toFixed(digits))
}

function trackInfo(t: EngineTrack): TrackInfo {
  return {
    track_id: t.track_id,
    track_name: t.track_name,
    artist_name: t.artist_name,
    album_art_url: t.album_art_url ?? null,
    spotify_url: t.spotify_url ?? null,
    genres: t.genres,
    time_ranges: t.time_ranges,
  }
}

export function summarise(
  tracks: readonly EngineTrack[],
  labels: ArrayLike<number>,
  k: number,
  coords: ArrayLike<ArrayLike<number>>,
  explainedVariance: number,
): KResult {
  const clusters: ClusterSummary[] = []
  for (let c = 0; c < k; c++) {
    const members = tracks.filter((_, i) => labels[i] === c)

    const genreCounts = new Map<string, number>()
    for (const t of members) {
      for (const g of t.genres ?? []) genreCounts.set(g, (genreCounts.get(g) ?? 0) + 1)
    }
    // Stable sort, like Python's sorted(..., reverse=True)
    const topGenres = [...genreCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([g]) => g)

    const rangeCounts: Record<string, number> = { short_term: 0, medium_term: 0, long_term: 0 }
    for (const t of members) {
      for (const r of t.time_ranges ?? []) rangeCounts[r] = (rangeCounts[r] ?? 0) + 1
    }

    clusters.push({
      cluster_id: c,
      top_genres: topGenres,
      track_count: members.length,
      range_counts: rangeCounts,
      tracks: members.map(trackInfo),
    })
  }

  const points: MapPoint[] = tracks.map((t, i) => ({
    ...trackInfo(t),
    cluster: labels[i],
    x: pyRound(coords[i][0], 4),
    y: pyRound(coords[i][1], 4),
  }))

  return {
    clusters,
    points,
    n_clusters: k,
    n_tracks: tracks.length,
    explained_variance_pca: pyRound(explainedVariance, 3),
  }
}
