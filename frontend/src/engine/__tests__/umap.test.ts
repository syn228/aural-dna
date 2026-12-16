import { describe, expect, it } from 'vitest'
import { mulberry32 } from '../random.ts'
import { exactKnn, spectralLayout, umapEmbed } from '../umap.ts'

const rows = (m: number[][]) => m.map(r => Float64Array.from(r))

describe('exactKnn', () => {
  it('lists each point first, then its nearest neighbours (duplicates at distance 0)', () => {
    const { indices, distances } = exactKnn(rows([[0, 0], [0, 0], [3, 4], [10, 0]]), 3)
    expect(indices[0]).toEqual([0, 1, 2])
    expect(indices[1]).toEqual([1, 0, 2])
    expect(distances[0]).toEqual([0, 0, 5])
    expect(indices[3][0]).toBe(3)
  })
})

describe('spectralLayout', () => {
  // Two cliques with no edges between them
  const entries: { row: number; col: number; value: number }[] = []
  const clique = (ids: number[]) => {
    for (const i of ids) for (const j of ids) if (i !== j) entries.push({ row: i, col: j, value: 1 })
  }
  clique([0, 1, 2, 3, 4])
  clique([5, 6, 7, 8, 9])
  const data = rows([...Array(5)].map(() => [0, 0]).concat([...Array(5)].map(() => [5, 5])))

  it('lays out a disconnected graph component by component', () => {
    const layout = spectralLayout(entries, 10, 500, data, mulberry32(1))
    expect(layout).toHaveLength(10)
    for (const p of layout) expect(Number.isFinite(p[0]) && Number.isFinite(p[1])).toBe(true)
    const centre = (ids: number[]) => ids.map(i => layout[i][0]).reduce((a, b) => a + b) / ids.length
    expect(Math.abs(centre([0, 1, 2, 3, 4]) - centre([5, 6, 7, 8, 9]))).toBeGreaterThan(1)
  })
})

describe('umapEmbed', () => {
  it('is deterministic for a seed and keeps separate groups apart', () => {
    const X = rows([
      ...Array.from({ length: 12 }, (_, i) => [i % 3, 0, 0]),
      ...Array.from({ length: 12 }, (_, i) => [20 + (i % 3), 20, 0]),
    ])
    const run = () => umapEmbed(X, { nNeighbors: 8, minDist: 0.1, random: mulberry32(42) })
    const a = run()
    expect(a.init).toBe('spectral')
    expect(run().coords).toEqual(a.coords)
    const meanX = (from: number) => a.coords.slice(from, from + 12).reduce((s, p) => s + p[0], 0) / 12
    const meanY = (from: number) => a.coords.slice(from, from + 12).reduce((s, p) => s + p[1], 0) / 12
    expect(Math.hypot(meanX(0) - meanX(12), meanY(0) - meanY(12))).toBeGreaterThan(2)
  })
})
