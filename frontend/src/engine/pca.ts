/**
 * Deterministic PCA matching scikit-learn's PCA(n_components) with the
 * "full" solver (what sklearn picks for a library-sized matrix):
 *
 *   X_centered = X - mean;  U, S, Vt = svd(X_centered)
 *   svd_flip(U, Vt, u_based_decision=False)   (largest |loading| positive)
 *   scores = U[:, :c] * S[:c]
 *   explained_variance_ratio = S² / sum(S²)
 *
 * The SVD comes from the eigen-decomposition of the smaller of XᵀX (p×p) and
 * XXᵀ (n×n), which is exact for the leading components used here. (sklearn
 * switches to a randomized SVD above 500 tracks or genres and to an
 * eigen-solve of the covariance when tracks ≥ 10 × genres; both give the
 * same components up to rounding, so this stays comparable.)
 */
import { symmetricEigen, zeros, type Matrix } from './linalg.ts'

export interface PcaResult {
  /** n × c projected data (sklearn's fit_transform output). */
  scores: Matrix
  /** c × p principal axes (sklearn's components_). */
  components: Matrix
  /** Per-component variance, S² / (n - 1). */
  explainedVariance: Float64Array
  /** Per-component share of the total variance. */
  explainedVarianceRatio: Float64Array
  mean: Float64Array
}

export function pca(X: Matrix, nComponents: number): PcaResult {
  const n = X.length
  const p = n > 0 ? X[0].length : 0
  if (n < 2) throw new Error('PCA needs at least 2 samples')
  if (!(nComponents >= 1 && nComponents <= Math.min(n, p))) {
    throw new Error(`n_components=${nComponents} must be between 1 and min(n_samples, n_features)=${Math.min(n, p)}`)
  }
  const c = nComponents

  // Centre the data
  const mean = new Float64Array(p)
  for (const row of X) for (let j = 0; j < p; j++) mean[j] += row[j]
  for (let j = 0; j < p; j++) mean[j] /= n
  const Xc = X.map(row => {
    const out = new Float64Array(p)
    for (let j = 0; j < p; j++) out[j] = row[j] - mean[j]
    return out
  })
  let totalSS = 0 // = sum of all S²
  for (const row of Xc) for (let j = 0; j < p; j++) totalSS += row[j] * row[j]

  const scores = zeros(n, c)
  const components = zeros(c, p)
  const sq = new Float64Array(c) // S² per kept component

  if (p <= n) {
    // XᵀX = V S² Vᵀ; scores = X V
    const C = zeros(p, p)
    for (const row of Xc) {
      for (let a = 0; a < p; a++) {
        const ra = row[a]
        if (ra === 0) continue
        const Ca = C[a]
        for (let b = a; b < p; b++) Ca[b] += ra * row[b]
      }
    }
    for (let a = 0; a < p; a++) for (let b = 0; b < a; b++) C[a][b] = C[b][a]
    const { values, vectors } = symmetricEigen(C)
    for (let j = 0; j < c; j++) {
      const col = p - 1 - j // descending order
      sq[j] = Math.max(values[col], 0)
      for (let k = 0; k < p; k++) components[j][k] = vectors[k][col]
      for (let i = 0; i < n; i++) {
        let s = 0
        const row = Xc[i]
        for (let k = 0; k < p; k++) s += row[k] * vectors[k][col]
        scores[i][j] = s
      }
    }
  } else {
    // XXᵀ = U S² Uᵀ; scores = U S, Vt rows = Xᵀ u / s
    const G = zeros(n, n)
    for (let a = 0; a < n; a++) {
      const ra = Xc[a]
      for (let b = a; b < n; b++) {
        const rb = Xc[b]
        let s = 0
        for (let k = 0; k < p; k++) s += ra[k] * rb[k]
        G[a][b] = s
        G[b][a] = s
      }
    }
    const { values, vectors } = symmetricEigen(G)
    const lambdaMax = Math.max(values[n - 1], 0)
    const tiny = lambdaMax * n * 1e-14
    for (let j = 0; j < c; j++) {
      const col = n - 1 - j
      const lambda = values[col]
      if (!(lambda > tiny)) continue // (numerically) zero singular value: zero scores
      sq[j] = lambda
      const s = Math.sqrt(lambda)
      for (let i = 0; i < n; i++) scores[i][j] = vectors[i][col] * s
      const v = components[j]
      for (let i = 0; i < n; i++) {
        const u = vectors[i][col] / s
        if (u === 0) continue
        const row = Xc[i]
        for (let k = 0; k < p; k++) v[k] += row[k] * u
      }
    }
  }

  // svd_flip(u_based_decision=False): make each axis's largest |loading|
  // positive. Loadings tied up to rounding (common with multi-hot data) count
  // as tied, and the first one wins, as numpy's argmax does for exact ties.
  for (let j = 0; j < c; j++) {
    const v = components[j]
    let maxAbs = 0
    for (let k = 0; k < p; k++) maxAbs = Math.max(maxAbs, Math.abs(v[k]))
    let best = 0
    while (best < p - 1 && Math.abs(v[best]) < maxAbs * (1 - 1e-9)) best++
    if (v[best] < 0) {
      for (let k = 0; k < p; k++) v[k] = -v[k]
      for (let i = 0; i < n; i++) scores[i][j] = -scores[i][j]
    }
  }

  const explainedVariance = new Float64Array(c)
  const explainedVarianceRatio = new Float64Array(c)
  for (let j = 0; j < c; j++) {
    explainedVariance[j] = sq[j] / (n - 1)
    explainedVarianceRatio[j] = totalSS > 0 ? sq[j] / totalSS : 0
  }
  return { scores, components, explainedVariance, explainedVarianceRatio, mean }
}
