/**
 * K-Means following scikit-learn's KMeans(n_clusters=k, random_state=42,
 * n_init=10) with the default "lloyd" algorithm:
 *
 * - k-means++ seeding with 2 + floor(ln k) local trials, drawing from a
 *   numpy-compatible MT19937 stream seeded like RandomState(42), so it uses the
 *   same random numbers as sklearn;
 * - Lloyd iterations until the labels stop changing or the squared centre
 *   shift drops below tol * mean feature variance (max 300 iterations);
 *   empty clusters are relocated to the points farthest from their centre;
 * - the run with the lowest inertia wins (ties and relabelled duplicates keep
 *   the earlier run).
 *
 * Same RNG stream and same algorithm, so it matches sklearn up to
 * floating-point tie-breaking. sklearn computes distances with BLAS, this
 * file with plain loops, so the last bits differ. Where two choices are tied
 * in exact arithmetic (two k-means++ candidates with the same potential, a
 * point equidistant from two centres in a Lloyd step), the rounding decides
 * the winner, and it can decide differently here. That is common on small or
 * tie-heavy data (few distinct multi-hot rows, binary-like PCA scores):
 * labels can then differ from sklearn's while the clustering is as good
 * (similar inertia). On realistic libraries the labels come out identical
 * (scripts/phase0/results). k-means++ candidates whose potentials agree to
 * ~1e-12 (relative) are treated as tied and the first one wins, as numpy's
 * argmin does for exact ties.
 */
import { zeros, type Matrix } from './linalg.ts'
import { MT19937 } from './random.ts'

export interface KMeansOptions {
  nInit?: number
  maxIter?: number
  tol?: number
  /** Seed of the numpy-compatible stream (sklearn's random_state). */
  seed?: number
}

export interface KMeansResult {
  labels: Int32Array
  inertia: number
  centers: Matrix
  nIter: number
}

export function kmeans(data: Matrix, k: number, options: KMeansOptions = {}): KMeansResult {
  const { nInit = 10, maxIter = 300, tol = 1e-4, seed = 42 } = options
  const n = data.length
  if (n === 0) throw new Error('KMeans needs at least one sample')
  if (!(k >= 1 && k <= n)) throw new Error(`n_clusters=${k} must be between 1 and n_samples=${n}`)
  const d = data[0].length
  const rng = new MT19937(seed)

  // Centre the data, as sklearn does for more accurate distances
  const mean = new Float64Array(d)
  for (const row of data) for (let j = 0; j < d; j++) mean[j] += row[j]
  for (let j = 0; j < d; j++) mean[j] /= n
  const X = data.map(row => {
    const out = new Float64Array(d)
    for (let j = 0; j < d; j++) out[j] = row[j] - mean[j]
    return out
  })
  const xSq = X.map(sqNorm)

  // tol is relative to the mean per-feature (population) variance
  let meanVar = 0
  for (let j = 0; j < d; j++) {
    let s = 0
    for (let i = 0; i < n; i++) s += X[i][j] * X[i][j]
    meanVar += s / n
  }
  const absTol = (d > 0 ? meanVar / d : 0) * tol

  let best: KMeansResult | null = null
  for (let run = 0; run < nInit; run++) {
    const init = kmeansPlusPlus(X, xSq, k, rng)
    const result = lloyd(X, init, maxIter, absTol)
    if (best === null || (result.inertia < best.inertia && !sameClustering(result.labels, best.labels, k))) {
      best = result
    }
  }
  const out = best!
  for (const c of out.centers) for (let j = 0; j < d; j++) c[j] += mean[j]
  return out
}

function sqNorm(v: Float64Array): number {
  let s = 0
  for (let j = 0; j < v.length; j++) s += v[j] * v[j]
  return s
}

function dot(a: Float64Array, b: Float64Array): number {
  let s = 0
  for (let j = 0; j < a.length; j++) s += a[j] * b[j]
  return s
}

/** Squared distances from X[c] to every point, via sklearn's ‖x‖² − 2x·y + ‖y‖² (clipped at 0). */
function sqDistancesFrom(X: Matrix, xSq: Float64Array | number[], c: number): Float64Array {
  const out = new Float64Array(X.length)
  const xc = X[c]
  const cc = xSq[c]
  for (let i = 0; i < X.length; i++) {
    const v = -2 * dot(xc, X[i]) + cc + xSq[i]
    out[i] = v > 0 ? v : 0
  }
  return out
}

/** sklearn's _kmeans_plusplus with unit sample weights. */
export function kmeansPlusPlus(X: Matrix, xSq: Float64Array | number[], k: number, rng: MT19937): Matrix {
  const n = X.length
  const nLocalTrials = 2 + Math.floor(Math.log(k))
  const centers: Matrix = []

  // First centre: random_state.choice(n, p=uniform) — cdf search, side='right'
  const cdf = new Float64Array(n)
  let acc = 0
  for (let i = 0; i < n; i++) {
    acc += 1 / n
    cdf[i] = acc
  }
  const last = cdf[n - 1]
  for (let i = 0; i < n; i++) cdf[i] /= last
  const u = rng.random()
  let first = 0
  while (first < n && cdf[first] <= u) first++
  first = Math.min(first, n - 1)
  centers.push(Float64Array.from(X[first]))

  let closest = sqDistancesFrom(X, xSq, first)
  let pot = 0
  for (let i = 0; i < n; i++) pot += closest[i]

  const cumsum = new Float64Array(n)
  for (let c = 1; c < k; c++) {
    const randVals = new Array<number>(nLocalTrials)
    for (let t = 0; t < nLocalTrials; t++) randVals[t] = rng.random() * pot
    acc = 0
    for (let i = 0; i < n; i++) {
      acc += closest[i]
      cumsum[i] = acc
    }

    const ids: number[] = []
    const dists: Float64Array[] = []
    const pots: number[] = []
    for (const r of randVals) {
      const id = Math.min(searchSortedLeft(cumsum, r), n - 1)
      const dist = sqDistancesFrom(X, xSq, id)
      let candPot = 0
      for (let i = 0; i < n; i++) {
        if (closest[i] < dist[i]) dist[i] = closest[i]
        candPot += dist[i]
      }
      ids.push(id)
      dists.push(dist)
      pots.push(candPot)
    }
    // argmin, with near-equal potentials (rounding noise) counted as tied
    const best = firstNearMin(pots)
    pot = pots[best]
    closest = dists[best]
    centers.push(Float64Array.from(X[ids[best]]))
  }
  return centers
}

/** Relative tolerance under which two k-means++ candidate potentials count as tied. */
export const POTENTIAL_TIE_RTOL = 1e-12

/** Index of the first value within POTENTIAL_TIE_RTOL (relative) of the minimum. */
export function firstNearMin(values: readonly number[]): number {
  let min = Infinity
  for (const v of values) if (v < min) min = v
  const limit = min + Math.abs(min) * POTENTIAL_TIE_RTOL
  for (let i = 0; i < values.length; i++) if (values[i] <= limit) return i
  return 0
}

/** numpy searchsorted(side='left'): first index i with a[i] >= v. */
function searchSortedLeft(a: Float64Array, v: number): number {
  let lo = 0
  let hi = a.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (a[mid] < v) lo = mid + 1
    else hi = mid
  }
  return lo
}

function lloyd(X: Matrix, init: Matrix, maxIter: number, tol: number): KMeansResult {
  const n = X.length
  const k = init.length
  const d = X[0].length
  let centers: Matrix = init.map(c => Float64Array.from(c))
  let centersNew: Matrix = zeros(k, d)
  const labels = new Int32Array(n).fill(-1)
  const labelsOld = new Int32Array(n).fill(-1)
  const weightIn = new Float64Array(k)
  const shift = new Float64Array(k)

  let strict = false
  let iter = 0
  for (; iter < maxIter; iter++) {
    lloydIter(X, centers, centersNew, weightIn, labels, shift, true)
    ;[centers, centersNew] = [centersNew, centers]
    if (equalLabels(labels, labelsOld)) {
      strict = true
      break
    }
    let shiftTot = 0
    for (let j = 0; j < k; j++) shiftTot += shift[j] * shift[j]
    if (shiftTot <= tol) break
    labelsOld.set(labels)
  }
  if (!strict) {
    // Re-run the E-step so the labels match the final centres
    lloydIter(X, centers, centers, weightIn, labels, shift, false)
  }

  let inertia = 0
  for (let i = 0; i < n; i++) {
    const c = centers[labels[i]]
    const x = X[i]
    for (let j = 0; j < d; j++) inertia += (x[j] - c[j]) ** 2
  }
  return { labels, inertia, centers, nIter: Math.min(iter + 1, maxIter) }
}

function equalLabels(a: Int32Array, b: Int32Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** One Lloyd step (sklearn's lloyd_iter_chunked_dense). */
function lloydIter(
  X: Matrix,
  centersOld: Matrix,
  centersNew: Matrix,
  weightIn: Float64Array,
  labels: Int32Array,
  shift: Float64Array,
  updateCenters: boolean,
): void {
  const n = X.length
  const k = centersOld.length
  const d = X[0].length
  const cSq = centersOld.map(sqNorm)

  if (updateCenters) {
    for (const c of centersNew) c.fill(0)
    weightIn.fill(0)
  }

  for (let i = 0; i < n; i++) {
    const x = X[i]
    // argmin_j ‖c_j‖² − 2 x·c_j (first minimum wins, as in sklearn; exact-arithmetic
    // ties are decided by rounding, which can differ from sklearn's BLAS)
    let label = 0
    let minDist = cSq[0] - 2 * dot(x, centersOld[0])
    for (let j = 1; j < k; j++) {
      const dist = cSq[j] - 2 * dot(x, centersOld[j])
      if (dist < minDist) {
        minDist = dist
        label = j
      }
    }
    labels[i] = label
    if (updateCenters) {
      weightIn[label] += 1
      const c = centersNew[label]
      for (let j = 0; j < d; j++) c[j] += x[j]
    }
  }

  if (!updateCenters) return

  relocateEmptyClusters(X, centersOld, centersNew, weightIn, labels)

  // Average (empty clusters, if any remain, copy the heaviest cluster)
  let argmaxWeight = 0
  for (let j = 1; j < k; j++) if (weightIn[j] > weightIn[argmaxWeight]) argmaxWeight = j
  for (let j = 0; j < k; j++) {
    const c = centersNew[j]
    if (weightIn[j] > 0) {
      const alpha = 1 / weightIn[j]
      for (let m = 0; m < d; m++) c[m] *= alpha
    } else {
      c.set(centersNew[argmaxWeight])
    }
  }

  for (let j = 0; j < k; j++) {
    let s = 0
    for (let m = 0; m < d; m++) s += (centersNew[j][m] - centersOld[j][m]) ** 2
    shift[j] = Math.sqrt(s)
  }
}

/** Give each empty cluster the point farthest from its current centre. */
function relocateEmptyClusters(
  X: Matrix,
  centersOld: Matrix,
  centersNew: Matrix,
  weightIn: Float64Array,
  labels: Int32Array,
): void {
  const empty: number[] = []
  for (let j = 0; j < weightIn.length; j++) if (weightIn[j] === 0) empty.push(j)
  if (empty.length === 0) return

  const n = X.length
  const d = X[0].length
  const distances = new Float64Array(n)
  let maxDist = 0
  for (let i = 0; i < n; i++) {
    const c = centersOld[labels[i]]
    let s = 0
    for (let m = 0; m < d; m++) s += (X[i][m] - c[m]) ** 2
    distances[i] = s
    if (s > maxDist) maxDist = s
  }
  // More clusters than distinct points: nothing sensible to relocate
  if (maxDist === 0) return

  const far = Array.from({ length: n }, (_, i) => i)
    .sort((a, b) => distances[b] - distances[a] || a - b)
    .slice(0, empty.length)

  empty.forEach((newId, idx) => {
    const farIdx = far[idx]
    const oldId = labels[farIdx]
    for (let m = 0; m < d; m++) {
      centersNew[oldId][m] -= X[farIdx][m]
      centersNew[newId][m] = X[farIdx][m]
    }
    weightIn[newId] = 1
    weightIn[oldId] -= 1
  })
}

/** True if two labelings are identical up to a permutation of cluster ids. */
export function sameClustering(a: Int32Array, b: Int32Array, k: number): boolean {
  const mapping = new Int32Array(k).fill(-1)
  for (let i = 0; i < a.length; i++) {
    if (mapping[a[i]] === -1) mapping[a[i]] = b[i]
    else if (mapping[a[i]] !== b[i]) return false
  }
  return true
}
