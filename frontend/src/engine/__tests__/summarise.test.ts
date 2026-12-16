import { describe, expect, it } from 'vitest'
import { pyRound, summarise } from '../summarise.ts'
import type { EngineTrack } from '../types.ts'

const track = (id: string, genres: string[], ranges: string[]): EngineTrack => ({
  track_id: id, track_name: `Song ${id}`, artist_name: `Artist ${id}`, genres, time_ranges: ranges,
})

describe('pyRound', () => {
  it('rounds like Python round()', () => {
    expect(pyRound(13.44126, 4)).toBe(13.4413)
    expect(pyRound(-1.23456, 4)).toBe(-1.2346)
    expect(pyRound(0.70946, 3)).toBe(0.709)
    // exact binary ties go to even, as in Python
    expect(pyRound(0.03125, 4)).toBe(0.0312)
    expect(pyRound(0.09375, 4)).toBe(0.0938)
    expect(pyRound(-0.03125, 4)).toBe(-0.0312)
    expect(pyRound(2.5, 0)).toBe(2)
    // 0.0005 is not exactly representable: it is just above the tie
    expect(pyRound(1.0005, 3)).toBe(1)
  })
})

describe('summarise', () => {
  const tracks = [
    track('a', ['rock', 'indie'], ['short_term']),
    track('b', ['indie', 'rock', 'pop'], ['short_term', 'long_term']),
    track('c', ['jazz'], ['medium_term', 'custom_range']),
    track('d', ['pop', 'rock'], []),
  ]
  const labels = [1, 1, 0, 1]
  const coords = [[0.123456, -1.5], [2, 3], [4.99999, 5], [0, 0]]
  const body = summarise(tracks, labels, 2, coords, 0.70946)

  it('has the API response shape', () => {
    expect(Object.keys(body)).toEqual(['clusters', 'points', 'n_clusters', 'n_tracks', 'explained_variance_pca'])
    expect(body.n_clusters).toBe(2)
    expect(body.n_tracks).toBe(4)
    expect(body.explained_variance_pca).toBe(0.709)
    expect(Object.keys(body.clusters[0])).toEqual(['cluster_id', 'top_genres', 'track_count', 'range_counts', 'tracks'])
    expect(Object.keys(body.points[0])).toEqual([
      'track_id', 'track_name', 'artist_name', 'album_art_url', 'spotify_url', 'genres', 'time_ranges', 'cluster', 'x', 'y',
    ])
  })

  it('counts genres with first-seen tie-breaking and counts time ranges', () => {
    const [c0, c1] = body.clusters
    expect(c0.cluster_id).toBe(0)
    expect(c0.track_count).toBe(1)
    expect(c0.range_counts).toEqual({ short_term: 0, medium_term: 1, long_term: 0, custom_range: 1 })
    // rock 3, indie 2, pop 2 (indie seen first)
    expect(c1.top_genres).toEqual(['rock', 'indie', 'pop'])
    expect(c1.range_counts).toEqual({ short_term: 2, medium_term: 0, long_term: 1 })
    expect(c1.tracks.map(t => t.track_id)).toEqual(['a', 'b', 'd'])
    expect(c1.tracks[0].album_art_url).toBeNull()
  })

  it('rounds map coordinates to 4 decimals', () => {
    expect(body.points.map(p => [p.x, p.y, p.cluster])).toEqual([
      [0.1235, -1.5, 1], [2, 3, 1], [5, 5, 0], [0, 0, 1],
    ])
  })

  it('keeps only the top 5 genres', () => {
    const many = [track('x', ['a', 'b', 'c', 'd', 'e', 'f', 'g'], [])]
    expect(summarise(many, [0], 1, [[0, 0]], 1).clusters[0].top_genres).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
})
