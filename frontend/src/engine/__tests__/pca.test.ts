import { describe, expect, it } from 'vitest'
import { pca } from '../pca.ts'

const rows = (m: number[][]) => m.map(r => Float64Array.from(r))

// Reference values from sklearn 1.8: PCA(n_components=3).fit(X)
const TALL = [
  [1, 0, 1, 0, 0], [1, 1, 0, 0, 0], [0, 1, 1, 0, 1], [0, 0, 0, 1, 1],
  [1, 0, 0, 1, 0], [0, 1, 0, 1, 1], [1, 1, 1, 0, 0], [0, 0, 1, 1, 0],
]
const TALL_SCORES = [
  [0.849087270709, -0.357402521001, 0.408248290464],
  [0.634766722882, 0.138882950763, -0.816496580928],
  [-0.077861786916, 1.092291587808, 0.408248290464],
  [-1.103685388396, -0.228677380027, 0.0],
  [-0.046715203577, -0.978010796487, -0.408248290464],
  [-0.973664261202, 0.471683312321, -0.408248290464],
  [0.979108397903, 0.342958171347, 0.0],
  [-0.261035751403, -0.481725324724, 0.816496580928],
]
const TALL_COMPONENTS = [
  [0.558662222848, 0.130021127194, 0.344341675021, -0.551460799264, -0.498307961971],
  [-0.292210251179, 0.700360692348, 0.204075220584, -0.416533054902, 0.457123165282],
  [-0.408248290464, -0.408248290464, 0.816496580928, 0, 0],
]
const TALL_RATIO = [0.43798067871600527, 0.29580649659789415, 0.2025316455696206]

// More columns than rows (exercises the XXᵀ path)
const WIDE = [
  [1, 0, 1, 0, 0, 1, 0], [1, 1, 0, 0, 0, 0, 1], [0, 1, 1, 0, 1, 0, 0],
  [0, 0, 0, 1, 1, 1, 0], [1, 0, 0, 1, 0, 0, 1],
]
const WIDE_SCORES = [
  [-0.228322543468, 0, 1.211556361109],
  [0.987873094806, 0.601500955008, -0.210016067381],
  [-0.873711823072, 0.973248989468, -0.395762113174],
  [-0.873711823072, -0.973248989468, -0.395762113174],
  [0.987873094806, -0.601500955008, -0.210016067381],
]
const WIDE_RATIO = [0.4203169507490247, 0.3116707129464161, 0.22254019210811818]

function expectClose(actual: ArrayLike<number>[], expected: number[][], digits = 9) {
  expect(actual.length).toBe(expected.length)
  actual.forEach((row, i) => expected[i].forEach((v, j) => expect(row[j]).toBeCloseTo(v, digits)))
}

describe('pca', () => {
  it('matches sklearn (scores, components incl. svd_flip signs, variance ratio)', () => {
    const r = pca(rows(TALL), 3)
    expectClose(r.scores, TALL_SCORES)
    expectClose(r.components, TALL_COMPONENTS)
    expectClose([r.explainedVarianceRatio], [TALL_RATIO], 12)
    expect(r.explainedVariance[0]).toBeCloseTo(0.617865600331508, 12)
  })

  it('matches sklearn when there are more features than samples', () => {
    const r = pca(rows(WIDE), 3)
    expectClose(r.scores, WIDE_SCORES)
    expectClose([r.explainedVarianceRatio], [WIDE_RATIO], 12)
  })

  it('has the expected shapes and is deterministic', () => {
    const a = pca(rows(TALL), 2)
    expect(a.scores).toHaveLength(8)
    expect(a.scores[0]).toHaveLength(2)
    expect(a.components).toHaveLength(2)
    expect(a.components[0]).toHaveLength(5)
    const b = pca(rows(TALL), 2)
    expect(b.scores).toEqual(a.scores)
  })

  it('gives zero scores for components beyond the rank (duplicate rows)', () => {
    const r = pca(rows([[1, 0, 0, 0], [1, 0, 0, 0], [0, 1, 0, 0], [0, 1, 0, 0]]), 3)
    expect(r.explainedVarianceRatio[0]).toBeCloseTo(1, 12)
    for (const row of r.scores) {
      expect(Math.abs(row[1])).toBeLessThan(1e-6)
      expect(Math.abs(row[2])).toBeLessThan(1e-6)
    }
  })

  it('rejects impossible component counts', () => {
    expect(() => pca(rows(TALL), 6)).toThrow()
    expect(() => pca(rows([[1, 0]]), 1)).toThrow()
  })
})
