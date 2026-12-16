import { UMAP } from 'umap-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mulberry32 } from '../random.ts'
import { DEFAULT_EPOCHS, exactKnn, spectralLayout, umapEmbed } from '../umap.ts'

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

// Two separate groups of 12 points
const GROUPS = rows([
  ...Array.from({ length: 12 }, (_, i) => [i % 3, i % 4, 0]),
  ...Array.from({ length: 12 }, (_, i) => [20 + (i % 3), 20, i % 4]),
])

const span = (coords: ArrayLike<ArrayLike<number>>, dim: number) => {
  let lo = Infinity
  let hi = -Infinity
  for (let i = 0; i < coords.length; i++) {
    lo = Math.min(lo, coords[i][dim])
    hi = Math.max(hi, coords[i][dim])
  }
  return [lo, hi]
}

/**
 * Guards for the umap-js internals umapEmbed relies on (umap-js is pinned to
 * 1.4.0). If one of these fails after a version bump, umapEmbed's spectral
 * initialisation is probably being ignored: fix umap.ts, then re-run
 * scripts/phase0/compare.py before accepting the new version.
 */
describe('umap-js internals (version guard)', () => {
  afterEach(() => vi.restoreAllMocks())

  it('optimises the array returned by getEmbedding() in place and exposes the fuzzy graph', () => {
    const umap = new UMAP({ nComponents: 2, nNeighbors: 5, minDist: 0.1, random: mulberry32(1), nEpochs: 20 })
    umap.initializeFit(Array.from(GROUPS, r => Array.from(r)))
    const internals = umap as unknown as {
      graph: { getAll(): { row: number; col: number; value: number }[] }
      optimizationState: { headEmbedding: number[][]; tailEmbedding: number[][] }
    }
    const embedding = umap.getEmbedding()
    expect(embedding).toBe(internals.optimizationState.headEmbedding)
    expect(embedding).toBe(internals.optimizationState.tailEmbedding)
    expect(umap.getEmbedding()).toBe(embedding)
    expect(internals.graph.getAll().length).toBeGreaterThan(0)
  })

  it('starts the SGD from the scaled spectral layout and returns what it optimised', () => {
    let start: number[][] | null = null
    const step = UMAP.prototype.step
    vi.spyOn(UMAP.prototype, 'step').mockImplementation(function (this: UMAP) {
      const state = (this as unknown as { optimizationState: { headEmbedding: number[][] } }).optimizationState
      start ??= state.headEmbedding.map(p => [...p])
      return step.call(this)
    })
    const { coords, init } = umapEmbed(GROUPS, { nNeighbors: 8, minDist: 0.1, random: mulberry32(42), nEpochs: 30 })
    expect(init).toBe('spectral')
    // The scaled init spans exactly [0, 10] in each dimension; umap-js's own
    // random init would span about [-10, 10]
    expect(start).not.toBeNull()
    for (const dim of [0, 1]) expect(span(start!, dim)).toEqual([0, 10])
    // ...and the SGD moved it: the result is the optimised array, not a copy of the init
    expect(coords).not.toEqual(start)
    const moved = Math.max(...coords.map((p, i) => Math.hypot(p[0] - start![i][0], p[1] - start![i][1])))
    expect(moved).toBeGreaterThan(0)
  })

  it('returns the scaled initialisation unchanged after a single epoch', () => {
    // In umap-js 1.4.0 no edge is due for a sample in epoch 0, so one epoch
    // leaves the starting layout as it is
    const { coords } = umapEmbed(GROUPS, { nNeighbors: 8, minDist: 0.1, random: mulberry32(42), nEpochs: 1 })
    for (const dim of [0, 1]) expect(span(coords, dim)).toEqual([0, 10])
  })

  it('defaults to 200 epochs', () => {
    expect(DEFAULT_EPOCHS).toBe(200)
    const spy = vi.spyOn(UMAP.prototype, 'step')
    umapEmbed(GROUPS, { nNeighbors: 8, minDist: 0.1, random: mulberry32(42) })
    expect(spy).toHaveBeenCalledTimes(200)
  })
})
