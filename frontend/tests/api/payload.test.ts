/**
 * The browser's saved-analysis format against the server's validator, with
 * the real engine: what the dashboard computes is accepted by POST
 * /api/analyses, and what it later reads back renders exactly the map and
 * archetypes the engine produced.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { validateLabels, validatePayload } from '../../api/_lib/analysis.ts'
import { runEngine } from '../../src/engine/engine.ts'
import type { EngineTrack } from '../../src/engine/types.ts'
import { byKFromPayload, fallbackLabels, hasAllLabels, K_VALUES, labelRequest, toPayload, withLabels } from '../../src/live/payload.ts'

const sample = JSON.parse(readFileSync(new URL('../../scripts/sample-library.json', import.meta.url), 'utf8')) as {
  tracks: (EngineTrack & { family: string })[]
}

// As /api/library/spotify returns them: Spotify art and links
const library: EngineTrack[] = sample.tracks.slice(0, 60).map(({ family: _family, ...t }, i) => ({
  ...t,
  track_id: `track${String(i).padStart(3, '0')}`,
  album_art_url: `https://i.scdn.co/image/ab67616d00001e02${i}`,
  spotify_url: `https://open.spotify.com/track/track${i}`,
}))
// Two tracks whose artists got no tags: the engine drops them
const withUntagged = [
  ...library,
  { ...library[0], track_id: 'untagged1', genres: [] },
  { ...library[1], track_id: 'untagged2', genres: [] },
]

const result = runEngine(withUntagged)
const ingest = { total_fetched: 70, total_after_dedup: withUntagged.length }
const payload = toPayload(result, ingest)
const roundTripped = JSON.parse(JSON.stringify(validatePayload(JSON.parse(JSON.stringify(payload)))))

describe('saved analysis payload', () => {
  it('is accepted by the server as computed', () => {
    expect(result.meta.n_dropped).toBe(2)
    expect(payload.tracks).toHaveLength(library.length)
    expect(Object.keys(payload.clusters_by_k)).toEqual(K_VALUES.map(String))
    expect(payload.ingest).toEqual({ total_fetched: 70, total_after_dedup: 62, total_after_drop: 60 })
    expect(payload.meta).toEqual({ n_dropped: 2, projection: result.meta.projection })
    expect(roundTripped).toEqual(JSON.parse(JSON.stringify(payload)))
  })

  it('rebuilds exactly the engine’s per-k data', () => {
    const rebuilt = byKFromPayload(roundTripped)
    expect(Object.keys(rebuilt)).toEqual(Object.keys(result.by_k))
    for (const [k, body] of Object.entries(result.by_k)) {
      const { ingest: rebuiltIngest, ...rest } = rebuilt[k]
      expect(rebuiltIngest).toEqual(payload.ingest)
      // JSON round trip on both sides: -0 and 0 are the same once stored
      expect(rest).toEqual(JSON.parse(JSON.stringify(body)))
    }
  })

  it('builds label requests the labels route accepts and labels the server accepts', () => {
    const data = byKFromPayload(roundTripped)['5']
    const request = labelRequest(data)
    expect(request.clusters).toHaveLength(data.n_clusters)
    expect(request.clusters[0]).toEqual({
      cluster_id: 0,
      top_genres: data.clusters[0].top_genres,
      track_count: data.clusters[0].track_count,
      tracks: data.clusters[0].tracks.map(t => ({ track_id: t.track_id, track_name: t.track_name, artist_name: t.artist_name })),
    })

    const names = fallbackLabels(data)
    expect(hasAllLabels(data, names)).toBe(true)
    expect(hasAllLabels(data, { '0': names['0'] })).toBe(false)
    expect(validateLabels({ labels: { '5': names } }, roundTripped)).toEqual({ '5': names })
  })

  it('marks clusters pending until their names arrive', () => {
    const data = byKFromPayload(roundTripped)['3']
    const one = { '1': { label: 'Night Drive', description: 'Late.' } }
    const pending = withLabels(data, one, true)
    expect(pending.clusters.map(c => c.label_pending ?? false)).toEqual([true, false, true])
    expect(pending.clusters[1]).toMatchObject({ label: 'Night Drive', description: 'Late.' })
    const settled = withLabels(data, one, false)
    expect(settled.clusters.some(c => c.label_pending)).toBe(false)
    expect(settled.clusters[0].label).toBeUndefined()
  })
})
