/**
 * Small dense linear-algebra helpers (no dependencies).
 *
 * `symmetricEigen` is a port of the public-domain JAMA routines tred2/tql2
 * (Householder tridiagonalisation + implicit QL), the same EISPACK algorithms
 * behind many textbook implementations. It is exact to machine precision and
 * fast enough for the matrices the engine needs (a few hundred rows).
 */

export type Matrix = Float64Array[]

export function zeros(rows: number, cols: number): Matrix {
  const out: Matrix = new Array(rows)
  for (let i = 0; i < rows; i++) out[i] = new Float64Array(cols)
  return out
}

export interface SymmetricEigen {
  /** Eigenvalues in ascending order. */
  values: Float64Array
  /** vectors[i][j] is component i of the eigenvector for values[j]. */
  vectors: Matrix
}

/** Eigen-decomposition of a real symmetric matrix (the input is not modified). */
export function symmetricEigen(a: Matrix): SymmetricEigen {
  const n = a.length
  const V: Matrix = a.map(row => Float64Array.from(row))
  const d = new Float64Array(n)
  const e = new Float64Array(n)
  if (n === 0) return { values: d, vectors: V }
  tred2(V, d, e)
  tql2(V, d, e)
  return { values: d, vectors: V }
}

function tred2(V: Matrix, d: Float64Array, e: Float64Array): void {
  const n = V.length
  for (let j = 0; j < n; j++) d[j] = V[n - 1][j]

  // Householder reduction to tridiagonal form
  for (let i = n - 1; i > 0; i--) {
    let scale = 0
    let h = 0
    for (let k = 0; k < i; k++) scale += Math.abs(d[k])
    if (scale === 0) {
      e[i] = d[i - 1]
      for (let j = 0; j < i; j++) {
        d[j] = V[i - 1][j]
        V[i][j] = 0
        V[j][i] = 0
      }
    } else {
      for (let k = 0; k < i; k++) {
        d[k] /= scale
        h += d[k] * d[k]
      }
      let f = d[i - 1]
      let g = Math.sqrt(h)
      if (f > 0) g = -g
      e[i] = scale * g
      h -= f * g
      d[i - 1] = f - g
      for (let j = 0; j < i; j++) e[j] = 0

      for (let j = 0; j < i; j++) {
        f = d[j]
        V[j][i] = f
        g = e[j] + V[j][j] * f
        for (let k = j + 1; k <= i - 1; k++) {
          g += V[k][j] * d[k]
          e[k] += V[k][j] * f
        }
        e[j] = g
      }
      f = 0
      for (let j = 0; j < i; j++) {
        e[j] /= h
        f += e[j] * d[j]
      }
      const hh = f / (h + h)
      for (let j = 0; j < i; j++) e[j] -= hh * d[j]
      for (let j = 0; j < i; j++) {
        f = d[j]
        g = e[j]
        for (let k = j; k <= i - 1; k++) V[k][j] -= f * e[k] + g * d[k]
        d[j] = V[i - 1][j]
        V[i][j] = 0
      }
    }
    d[i] = h
  }

  // Accumulate transformations
  for (let i = 0; i < n - 1; i++) {
    V[n - 1][i] = V[i][i]
    V[i][i] = 1
    const h = d[i + 1]
    if (h !== 0) {
      for (let k = 0; k <= i; k++) d[k] = V[k][i + 1] / h
      for (let j = 0; j <= i; j++) {
        let g = 0
        for (let k = 0; k <= i; k++) g += V[k][i + 1] * V[k][j]
        for (let k = 0; k <= i; k++) V[k][j] -= g * d[k]
      }
    }
    for (let k = 0; k <= i; k++) V[k][i + 1] = 0
  }
  for (let j = 0; j < n; j++) {
    d[j] = V[n - 1][j]
    V[n - 1][j] = 0
  }
  V[n - 1][n - 1] = 1
  e[0] = 0
}

function tql2(V: Matrix, d: Float64Array, e: Float64Array): void {
  const n = V.length
  for (let i = 1; i < n; i++) e[i - 1] = e[i]
  e[n - 1] = 0

  let f = 0
  let tst1 = 0
  const eps = 2 ** -52
  for (let l = 0; l < n; l++) {
    // Find small subdiagonal element
    tst1 = Math.max(tst1, Math.abs(d[l]) + Math.abs(e[l]))
    let m = l
    while (m < n) {
      if (Math.abs(e[m]) <= eps * tst1) break
      m++
    }

    // If m === l, d[l] is an eigenvalue; otherwise iterate
    if (m > l) {
      let iter = 0
      do {
        if (++iter > 60) throw new Error('symmetricEigen: no convergence')
        // Compute implicit shift
        let g = d[l]
        let p = (d[l + 1] - g) / (2 * e[l])
        let r = Math.hypot(p, 1)
        if (p < 0) r = -r
        d[l] = e[l] / (p + r)
        d[l + 1] = e[l] * (p + r)
        const dl1 = d[l + 1]
        let h = g - d[l]
        for (let i = l + 2; i < n; i++) d[i] -= h
        f += h

        // Implicit QL transformation
        p = d[m]
        let c = 1
        let c2 = c
        let c3 = c
        const el1 = e[l + 1]
        let s = 0
        let s2 = 0
        for (let i = m - 1; i >= l; i--) {
          c3 = c2
          c2 = c
          s2 = s
          g = c * e[i]
          h = c * p
          r = Math.hypot(p, e[i])
          e[i + 1] = s * r
          s = e[i] / r
          c = p / r
          p = c * d[i] - s * g
          d[i + 1] = h + s * (c * g + s * d[i])
          // Accumulate transformation
          for (let k = 0; k < n; k++) {
            const row = V[k]
            h = row[i + 1]
            row[i + 1] = s * row[i] + c * h
            row[i] = c * row[i] - s * h
          }
        }
        p = (-s * s2 * c3 * el1 * e[l]) / dl1
        e[l] = s * p
        d[l] = c * p
      } while (Math.abs(e[l]) > eps * tst1)
    }
    d[l] += f
    e[l] = 0
  }

  // Sort eigenvalues (ascending) and corresponding vectors
  for (let i = 0; i < n - 1; i++) {
    let k = i
    let p = d[i]
    for (let j = i + 1; j < n; j++) {
      if (d[j] < p) {
        k = j
        p = d[j]
      }
    }
    if (k !== i) {
      d[k] = d[i]
      d[i] = p
      for (let j = 0; j < n; j++) {
        const row = V[j]
        p = row[i]
        row[i] = row[k]
        row[k] = p
      }
    }
  }
}
