import { describe, expect, it } from 'vitest'
import { firstNearMin, kmeans, sameClustering } from '../kmeans.ts'

const rows = (m: number[][]) => m.map(r => Float64Array.from(r))

const POINTS = [
  [0, 0], [0.5, 0.2], [0.1, 0.6], [5, 5], [5.5, 4.8], [4.9, 5.3],
  [10, 0], [9.6, 0.4], [10.2, -0.3], [2.5, 2.5], [7, 2], [3, 8],
]

describe('kmeans', () => {
  it('separates obvious blobs (hand-checkable)', () => {
    const { labels, centers } = kmeans(rows([[0, 0], [0, 1], [10, 10], [10, 11]]), 2)
    expect(labels[0]).toBe(labels[1])
    expect(labels[2]).toBe(labels[3])
    expect(labels[0]).not.toBe(labels[2])
    const c = centers[labels[0]]
    expect(c[0]).toBeCloseTo(0, 12)
    expect(c[1]).toBeCloseTo(0.5, 12)
  })

  it('matches sklearn KMeans(random_state=42, n_init=10) labels and inertia exactly', () => {
    // sklearn 1.8 reference output for POINTS
    const expected: Record<number, [number[], number]> = {
      2: [[0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 1, 0], 106.43624999999999],
      3: [[2, 2, 2, 0, 0, 0, 1, 1, 1, 2, 1, 0], 28.169999999999998],
      4: [[1, 1, 1, 2, 2, 2, 0, 0, 0, 1, 0, 3], 18.155833333333334],
    }
    for (const [k, [labels, inertia]] of Object.entries(expected)) {
      const r = kmeans(rows(POINTS), Number(k))
      expect(Array.from(r.labels)).toEqual(labels)
      expect(r.inertia).toBeCloseTo(inertia, 9)
    }
  })

  it('is deterministic for a given seed', () => {
    const a = kmeans(rows(POINTS), 3)
    const b = kmeans(rows(POINTS), 3)
    expect(Array.from(a.labels)).toEqual(Array.from(b.labels))
    expect(a.inertia).toBe(b.inertia)
  })

  it('copes with more clusters than distinct points', () => {
    const r = kmeans(rows([[1, 1], [1, 1], [2, 2], [2, 2]]), 3)
    expect(r.labels).toHaveLength(4)
    expect(r.inertia).toBeCloseTo(0, 12)
  })

  it('treats k-means++ candidate potentials that differ only by rounding as tied (first wins)', () => {
    expect(firstNearMin([3, 1 + 1e-15, 1, 2])).toBe(1)
    expect(firstNearMin([3, 1 + 1e-9, 1, 2])).toBe(2)
    expect(firstNearMin([1e6, 1e6 * (1 - 1e-14)])).toBe(0)
    expect(firstNearMin([0, 0])).toBe(0)
    expect(firstNearMin([5])).toBe(0)
  })

  it('compares labelings up to permutation', () => {
    expect(sameClustering(Int32Array.of(0, 0, 1), Int32Array.of(1, 1, 0), 2)).toBe(true)
    expect(sameClustering(Int32Array.of(0, 0, 1), Int32Array.of(1, 0, 0), 2)).toBe(false)
  })
})
