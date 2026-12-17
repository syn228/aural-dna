/**
 * The /demo profile (public/sample-data/analysis.json) is what
 * scripts/build_sample.ts makes from scripts/sample-library.json: rebuilt
 * after an engine or library change (npm run build:sample), not edited.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { buildSample, syntheticLabeller } from '../../scripts/build_sample.ts'
import type { ClusterSummary } from '../../src/engine/types.ts'

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
const library = read('../../scripts/sample-library.json')
const committed = read('../../public/sample-data/analysis.json')

describe('sample profile', () => {
  const built = buildSample(library)

  it('is synthetic, and says so', () => {
    expect(committed.meta).toEqual({
      source: 'synthetic',
      description: "a synthetic library of 92 tracks by 46 well-known artists, not a real listener's history.",
      default_k: 5,
      k_values: [3, 4, 5, 6, 7, 8],
    })
    expect(built.meta).toEqual(committed.meta)
  })

  it('matches a fresh build of the sample library', () => {
    for (const k of committed.meta.k_values) {
      const fresh = built.by_k[k]
      const saved = committed.by_k[k]
      expect(fresh.clusters).toEqual(saved.clusters)
      expect(fresh.ingest).toEqual({ total_fetched: 162, total_after_dedup: 92, total_after_drop: 92 })
      expect(fresh.points.map(p => [p.track_id, p.cluster])).toEqual(saved.points.map((p: { track_id: string; cluster: number }) => [p.track_id, p.cluster]))
      fresh.points.forEach((p, i) => {
        expect(p.x).toBeCloseTo(saved.points[i].x, 6)
        expect(p.y).toBeCloseTo(saved.points[i].y, 6)
      })
    }
  })

  it('names every cluster from the hand-written archetypes', () => {
    const names = new Set(library.archetypes.map((a: { label: string }) => a.label))
    for (const body of Object.values(built.by_k)) {
      for (const c of body.clusters) expect(names).toContain(c.label)
    }
  })

  it('labels by genre family: one family, a pair, broad, or uncharted', () => {
    const label = syntheticLabeller(library)
    const byFamily = (family: string) => library.tracks.filter((t: { family: string }) => t.family === family)
    const cluster = (tracks: { track_id: string }[]) =>
      ({ cluster_id: 7, top_genres: ['a', 'b', 'c', 'd'], track_count: tracks.length, range_counts: {}, tracks }) as unknown as ClusterSummary

    expect(label(cluster(byFamily('rap'))).label).toBe('Concrete Verse Architects')
    const indieMetal = [...byFamily('indie').slice(0, 5), ...byFamily('metal').slice(0, 5)]
    expect(label(cluster(indieMetal)).label).toBe(library.archetypes.find((a: { families: string[] }) => String(a.families) === 'indie,metal').label)
    const broad = ['rap', 'soul', 'indie', 'jazz'].flatMap(f => byFamily(f).slice(0, 3))
    expect(label(cluster(broad)).label).toBe('Genre-Hopping Omnivore')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const odd = [...byFamily('rap').slice(0, 5), ...byFamily('jazz').slice(0, 5)]
    expect(label(cluster(odd))).toEqual({
      label: 'Uncharted Crossroads',
      description: 'A distinctive cluster built around a, b, c. This archetype reflects a consistent and recognisable corner of your musical taste.',
    })
  })
})
