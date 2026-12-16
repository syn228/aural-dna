import { describe, expect, it } from 'vitest'
import sampleJson from '../../../public/sample-data/analysis.json'
import { countDistinctRows, effectiveK, runEngine } from '../engine.ts'
import type { EngineTrack, KResult } from '../types.ts'

// The committed sample profile is the Python pipeline's output for this library
const sample = sampleJson as unknown as { by_k: Record<string, KResult & { ingest: unknown }> }

const tracks: EngineTrack[] = sample.by_k['5'].points.map(
  ({ track_id, track_name, artist_name, album_art_url, spotify_url, genres, time_ranges }) =>
    ({ track_id, track_name, artist_name, album_art_url, spotify_url, genres, time_ranges }),
)

describe('runEngine on the sample library', () => {
  const result = runEngine(tracks)

  it('returns a response per archetype count with the API shape', () => {
    expect(Object.keys(result.by_k)).toEqual(['3', '4', '5', '6', '7', '8'])
    for (const [k, body] of Object.entries(result.by_k)) {
      const { ingest, clusters: pyClusters, ...pyRest } = sample.by_k[k]
      expect(Object.keys(body)).toEqual(Object.keys({ clusters: pyClusters, ...pyRest }))
      expect(body.n_clusters).toBe(Number(k))
      expect(body.n_tracks).toBe(92)
      expect(body.points).toHaveLength(92)
      expect(ingest).toBeDefined()
    }
  })

  it('reproduces the Python clusters and summaries exactly', () => {
    for (const k of Object.keys(result.by_k)) {
      const ts = result.by_k[k]
      const py = sample.by_k[k]
      expect(ts.explained_variance_pca).toBe(py.explained_variance_pca)
      expect(ts.points.map(p => p.cluster)).toEqual(py.points.map(p => p.cluster))
      expect(ts.clusters.map(({ cluster_id, top_genres, track_count, range_counts, tracks }) =>
        ({ cluster_id, top_genres, track_count, range_counts, tracks }))).toEqual(
        py.clusters.map(({ cluster_id, top_genres, track_count, range_counts, tracks }) =>
          ({ cluster_id, top_genres, track_count, range_counts, tracks })),
      )
    }
  })

  it('is deterministic run to run', () => {
    const again = runEngine(tracks)
    expect(again.by_k).toEqual(result.by_k)
    expect(result.meta).toMatchObject({ projection: 'umap', umap_init: 'spectral', n_components: 15, n_dropped: 0 })
  })
})

describe('runEngine edge cases', () => {
  const small: EngineTrack[] = Array.from({ length: 7 }, (_, i) => ({
    track_id: `t${i}`, track_name: `T${i}`, artist_name: `A${i % 3}`,
    genres: [['rock', 'indie'], ['jazz'], ['pop', 'dance']][i % 3], time_ranges: ['short_term'],
  }))

  it('caps k at half the number of tracks, like the backend', () => {
    expect(effectiveK(8, 7)).toBe(3)
    expect(effectiveK(3, 2)).toBe(1)
    const r = runEngine(small)
    expect(r.by_k['8'].n_clusters).toBe(3)
    expect(r.by_k['3'].n_clusters).toBe(3)
  })

  it('caps k at the number of distinct genre profiles, so no archetype is empty', () => {
    // 12 tracks (k could be 6) but only 3 distinct genre profiles
    const repeated = Array.from({ length: 12 }, (_, i) => ({ ...small[i % 3], track_id: `r${i}` }))
    expect(countDistinctRows([Float64Array.of(1, 0), Float64Array.of(1, 0), Float64Array.of(0, 1)])).toBe(2)
    expect(effectiveK(5, 12, 3)).toBe(3)
    expect(effectiveK(5, 12)).toBe(5)
    const r = runEngine(repeated)
    for (const body of Object.values(r.by_k)) {
      expect(body.n_clusters).toBe(3)
      expect(body.clusters).toHaveLength(3)
      for (const c of body.clusters) expect(c.track_count).toBeGreaterThan(0)
      expect(new Set(body.points.map(p => p.cluster)).size).toBe(3)
    }
  })

  it('leaves out tracks without genres, as ingest does, and reports how many', () => {
    const withEmpty = [
      { ...small[0], track_id: 'no-genres-1', genres: [] },
      ...small,
      { ...small[1], track_id: 'no-genres-2', genres: [] },
    ]
    const r = runEngine(withEmpty, { kValues: [3] })
    expect(r.meta.n_dropped).toBe(2)
    expect(r.meta.n_tracks).toBe(small.length)
    expect(r.by_k['3'].n_tracks).toBe(small.length)
    expect(r.by_k['3'].points.map(p => p.track_id)).toEqual(small.map(t => t.track_id))
    expect(r.by_k).toEqual(runEngine(small, { kValues: [3] }).by_k)
  })

  it('supports a PCA map and rejects unusable input', () => {
    const r = runEngine(small, { projection: 'pca', kValues: [3] })
    expect(r.meta.projection).toBe('pca')
    expect(Object.keys(r.by_k)).toEqual(['3'])
    expect(() => runEngine(small.slice(0, 1))).toThrow(/At least 2/)
    expect(() => runEngine(small.map(t => ({ ...t, genres: [] })))).toThrow(/None of the tracks/)
    expect(() => runEngine([...small.slice(0, 1), { ...small[1], genres: [] }])).toThrow(/At least 2/)
  })
})
