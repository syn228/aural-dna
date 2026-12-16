import { describe, expect, it } from 'vitest'
import { symmetricEigen } from '../linalg.ts'
import { mulberry32 } from '../random.ts'

const rows = (m: number[][]) => m.map(r => Float64Array.from(r))

describe('symmetricEigen', () => {
  it('solves a hand-checkable 2x2 case', () => {
    const { values, vectors } = symmetricEigen(rows([[2, 1], [1, 2]]))
    expect(values[0]).toBeCloseTo(1, 12)
    expect(values[1]).toBeCloseTo(3, 12)
    // eigenvector of 3 is ±(1, 1)/√2
    expect(Math.abs(vectors[0][1])).toBeCloseTo(Math.SQRT1_2, 12)
    expect(vectors[0][1] * vectors[1][1]).toBeGreaterThan(0)
  })

  it('returns an orthonormal basis with A v = λ v', () => {
    const rand = mulberry32(3)
    const n = 12
    const A = Array.from({ length: n }, () => new Array<number>(n).fill(0))
    for (let i = 0; i < n; i++) for (let j = i; j < n; j++) A[i][j] = A[j][i] = rand() - 0.5
    const { values, vectors } = symmetricEigen(rows(A))
    for (let j = 1; j < n; j++) expect(values[j]).toBeGreaterThanOrEqual(values[j - 1])
    for (let a = 0; a < n; a++) {
      for (let b = 0; b < n; b++) {
        let dot = 0
        for (let i = 0; i < n; i++) dot += vectors[i][a] * vectors[i][b]
        expect(dot).toBeCloseTo(a === b ? 1 : 0, 10)
      }
      for (let i = 0; i < n; i++) {
        let av = 0
        for (let m = 0; m < n; m++) av += A[i][m] * vectors[m][a]
        expect(av).toBeCloseTo(values[a] * vectors[i][a], 10)
      }
    }
  })
})
