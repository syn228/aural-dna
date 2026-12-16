import { describe, expect, it } from 'vitest'
import { attachLabels } from '../sampleProfile.ts'
import type { ClusterSummary } from '../types.ts'

const cluster = (id: number, trackIds: string[], genres = ['rock', 'pop', 'jazz']): ClusterSummary => ({
  cluster_id: id,
  top_genres: genres,
  track_count: trackIds.length,
  range_counts: { short_term: 0, medium_term: 0, long_term: 0 },
  tracks: trackIds.map(track_id => ({
    track_id, track_name: '', artist_name: '', album_art_url: null, spotify_url: null, genres: [], time_ranges: [],
  })),
})

describe('attachLabels', () => {
  it('reuses names of clusters with the same tracks, whatever their ids', () => {
    const labelled = [
      { ...cluster(0, ['a', 'b']), label: 'First', description: 'one' },
      { ...cluster(1, ['c', 'd', 'e']), label: 'Second', description: 'two' },
    ]
    const out = attachLabels([cluster(0, ['c', 'd', 'e']), cluster(1, ['a', 'b'])], labelled)
    expect(out.map(c => c.label)).toEqual(['Second', 'First'])
    expect(out[0].description).toBe('two')
  })

  it('falls back to a generic name when no cluster overlaps enough', () => {
    const labelled = [{ ...cluster(0, ['a', 'b', 'c', 'd']), label: 'First', description: 'one' }]
    const [c] = attachLabels([cluster(0, ['a', 'x', 'y', 'z'])], labelled)
    expect(c.label).toBe('Sonic Archetype 0')
    expect(c.description).toContain('rock, pop, jazz')
  })
})
