/**
 * 2D map with umap-js, configured to behave like umap-learn as called by the
 * backend (n_neighbors=min(15, n-1), min_dist=0.1), but with 200 SGD epochs
 * instead of umap-learn's 500 (in the Phase 0 harness, map quality within
 * the spread between two umap-learn seeds, for 40% of the SGD time):
 *
 * - knn 'exact' (default): exact Euclidean nearest neighbours, which is what
 *   umap-learn uses below 4096 points (umap-js would otherwise use NN-descent);
 * - init 'spectral' (default): umap-learn's spectral initialisation (bottom
 *   eigenvectors of the normalised Laplacian of the fuzzy graph; for a
 *   disconnected graph, its multi-component layout), scaled to [0, 10] with a
 *   little noise. umap-js only does random initialisation, so we overwrite
 *   its starting embedding before the SGD epochs.
 *
 * The SGD itself (and umap-js's a/b curve fit) is umap-js's, driven by a
 * seeded random function so the output is deterministic within one JS engine.
 * Math.exp/pow differ in the last bits between engines and the SGD amplifies
 * that, so the same library can come out rotated or rearranged in another
 * browser: store the coordinates, do not expect to recompute them identically.
 *
 * umap-js internals: this relies on umap-js's `graph` property (the fuzzy
 * simplicial set) and on getEmbedding() returning the very array the SGD
 * optimises in place (optimizationState.headEmbedding). umap-js is pinned to
 * exactly 1.4.0 in package.json for that reason. Before bumping it, run the
 * guard tests in __tests__/umap.test.ts and re-run the comparison harness
 * (scripts/phase0/compare.py) to check the maps.
 */
import { UMAP } from 'umap-js'
import { symmetricEigen, zeros, type Matrix } from './linalg.ts'
import { gaussian } from './random.ts'

/** SGD epochs when none are given (umap-learn uses 500 below 10k points). */
export const DEFAULT_EPOCHS = 200

export interface UmapEmbedOptions {
  nNeighbors: number
  minDist: number
  random: () => number
  init?: 'spectral' | 'random'
  knn?: 'exact' | 'nndescent'
  /** SGD epochs (default DEFAULT_EPOCHS). */
  nEpochs?: number
  /** n × ≥2 coordinates used as the initialisation when spectral is too costly. */
  fallbackInit?: Matrix
}

export interface UmapEmbedding {
  coords: number[][]
  init: 'spectral' | 'random' | 'pca'
}

/**
 * The spectral initialisation uses a dense O(n³) eigen-solve of an n × n
 * Laplacian. Measured in Node 22 on a 2.3 GHz Xeon: ~18 ms at 150 points,
 * ~175 ms at 300, ~2 s at 600. Larger libraries start from the PCA layout
 * instead (umap-learn's init="pca"); a sparse solver would lift this limit.
 */
export const MAX_DENSE_SPECTRAL = 300

/** The umap-js 1.4.0 members used here (see the note at the top). */
interface UmapInternals {
  graph: { getAll(): { row: number; col: number; value: number }[] }
  makeSearchGraph?: unknown
}

export function umapEmbed(X: Matrix, options: UmapEmbedOptions): UmapEmbedding {
  const { nNeighbors, minDist, random, init = 'spectral', knn = 'exact', nEpochs = DEFAULT_EPOCHS } = options
  const data = X.map(row => Array.from(row))
  const umap = new UMAP({ nComponents: 2, nNeighbors, minDist, random, nEpochs })
  const internals = umap as unknown as UmapInternals
  // fit builds a search graph that only transform() (not used here) needs:
  // skip it (~10% of initializeFit). Harmless if a later version renames it.
  if (typeof internals.makeSearchGraph === 'function') internals.makeSearchGraph = () => null

  if (knn === 'exact') {
    const { indices, distances } = exactKnn(X, nNeighbors)
    umap.setPrecomputedKNN(indices, distances)
  }
  const epochs = umap.initializeFit(data)

  let used: UmapEmbedding['init'] = 'random'
  let start: Matrix | null = null
  if (init === 'spectral' && X.length <= MAX_DENSE_SPECTRAL) {
    const graph = internals.graph.getAll()
    start = spectralLayout(graph, X.length, epochs, X, random)
    used = 'spectral'
  } else if (init === 'spectral' && options.fallbackInit) {
    start = options.fallbackInit.map(r => Float64Array.of(r[0] ?? 0, r[1] ?? 0))
    used = 'pca'
  }
  if (start) {
    // The array umap-js optimises in place (optimizationState.headEmbedding;
    // asserted by the guard tests)
    const embedding = umap.getEmbedding()
    const scaled = scaleInit(start, random)
    for (let i = 0; i < embedding.length; i++) {
      embedding[i][0] = scaled[i][0]
      embedding[i][1] = scaled[i][1]
    }
  }

  for (let e = 0; e < epochs; e++) umap.step()
  return { coords: umap.getEmbedding().map(p => [p[0], p[1]]), init: used }
}

/**
 * Exact k nearest neighbours (self first), as umap-learn's small-data path:
 * Euclidean distances from coordinate differences, so duplicates are at 0.
 */
export function exactKnn(X: Matrix, k: number): { indices: number[][]; distances: number[][] } {
  const n = X.length
  const d = X[0]?.length ?? 0
  const dist = zeros(n, n)
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      let s = 0
      for (let m = 0; m < d; m++) s += (X[i][m] - X[j][m]) ** 2
      dist[i][j] = dist[j][i] = Math.sqrt(s)
    }
  }
  const indices: number[][] = []
  const distances: number[][] = []
  const order = Array.from({ length: n }, (_, j) => j)
  for (let i = 0; i < n; i++) {
    const row = dist[i]
    const nearest = order
      .slice()
      .sort((a, b) => row[a] - row[b] || (a === i ? -1 : b === i ? 1 : a - b))
      .slice(0, k)
    indices.push(nearest)
    distances.push(nearest.map(j => row[j]))
  }
  return { indices, distances }
}

/**
 * umap-learn's spectral_layout on the fuzzy graph, after dropping edges below
 * max/nEpochs as umap-learn does before initialising. A connected graph gets
 * the 2nd and 3rd smallest eigenvectors of L = I − D^-½ W D^-½; a disconnected
 * one gets multi_component_layout (components placed by a meta-embedding,
 * each laid out spectrally within its own patch).
 */
export function spectralLayout(
  entries: { row: number; col: number; value: number }[],
  n: number,
  nEpochs: number,
  data: Matrix,
  random: () => number,
): Matrix {
  let max = 0
  for (const e of entries) if (e.value > max) max = e.value
  const W = zeros(n, n)
  for (const e of entries) {
    if (e.value >= max / nEpochs && e.value > 0) W[e.row][e.col] += e.value
  }
  const labels = componentLabels(W)
  const nComponents = Math.max(...labels) + 1
  return nComponents === 1 ? connectedLayout(W) : multiComponentLayout(W, labels, nComponents, data, random)
}

function connectedLayout(W: Matrix): Matrix {
  const n = W.length
  const invSqrtDeg = W.map(row => {
    let s = 0
    for (let j = 0; j < n; j++) s += row[j]
    return 1 / Math.sqrt(s)
  })
  const L = zeros(n, n)
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      L[i][j] = (i === j ? 1 : 0) - invSqrtDeg[i] * W[i][j] * invSqrtDeg[j]
    }
  }
  const { vectors } = symmetricEigen(L)
  return vectors.map(v => Float64Array.of(v[1], v[2]))
}

function multiComponentLayout(
  W: Matrix,
  labels: Int32Array,
  nComponents: number,
  data: Matrix,
  random: () => number,
): Matrix {
  const n = W.length
  const dim = 2
  let meta: Matrix
  if (nComponents > 2 * dim) {
    meta = componentMetaLayout(data, labels, nComponents)
  } else {
    // ±unit vectors: (1,0), (0,1), (-1,0), (0,-1)
    const k = Math.ceil(nComponents / 2)
    const base = Array.from({ length: k }, (_, i) => Float64Array.from({ length: dim }, (_, j) => (i === j ? 1 : 0)))
    meta = [...base, ...base.map(r => r.map(v => -v))].slice(0, nComponents)
  }

  const result = zeros(n, dim)
  for (let c = 0; c < nComponents; c++) {
    const members: number[] = []
    for (let i = 0; i < n; i++) if (labels[i] === c) members.push(i)
    let dataRange = Infinity
    for (const other of meta) {
      const d = Math.hypot(other[0] - meta[c][0], other[1] - meta[c][1])
      if (d > 0 && d < dataRange) dataRange = d
    }
    dataRange /= 2

    if (members.length < 2 * dim || members.length <= dim + 1) {
      for (const i of members) {
        for (let j = 0; j < dim; j++) result[i][j] = meta[c][j] + (random() * 2 - 1) * dataRange
      }
      continue
    }
    const sub = members.map(i => Float64Array.from(members, j => W[i][j]))
    const layout = connectedLayout(sub)
    let maxAbs = 0
    for (const r of layout) for (const v of r) maxAbs = Math.max(maxAbs, Math.abs(v))
    const expansion = maxAbs > 0 ? dataRange / maxAbs : 0
    members.forEach((i, m) => {
      for (let j = 0; j < dim; j++) result[i][j] = layout[m][j] * expansion + meta[c][j]
    })
  }
  return result
}

/**
 * umap-learn's component_layout: a 2D spectral embedding (sklearn
 * SpectralEmbedding on exp(−d²) affinities) of the components' centroids.
 */
function componentMetaLayout(data: Matrix, labels: Int32Array, nComponents: number): Matrix {
  const d = data[0].length
  const centroids = zeros(nComponents, d)
  const counts = new Float64Array(nComponents)
  data.forEach((row, i) => {
    counts[labels[i]]++
    for (let j = 0; j < d; j++) centroids[labels[i]][j] += row[j]
  })
  centroids.forEach((c, i) => c.forEach((_, j) => (c[j] /= counts[i])))

  // Normalised Laplacian of the affinity graph (diagonal ignored, as scipy)
  const A = zeros(nComponents, nComponents)
  for (let a = 0; a < nComponents; a++) {
    for (let b = 0; b < nComponents; b++) {
      if (a === b) continue
      let s = 0
      for (let j = 0; j < d; j++) s += (centroids[a][j] - centroids[b][j]) ** 2
      A[a][b] = Math.exp(-s)
    }
  }
  const dd = A.map(row => Math.sqrt(row.reduce((s, v) => s + v, 0)))
  const L = zeros(nComponents, nComponents)
  for (let a = 0; a < nComponents; a++) {
    for (let b = 0; b < nComponents; b++) {
      L[a][b] = a === b ? 1 : dd[a] > 0 && dd[b] > 0 ? -A[a][b] / (dd[a] * dd[b]) : 0
    }
  }
  const { vectors } = symmetricEigen(L)
  const embedding = zeros(nComponents, 2)
  for (let j = 0; j < 2; j++) {
    // diffusion-map scaling, then sklearn's deterministic sign flip
    const col = vectors.map((v, i) => v[j + 1] / (dd[i] || 1))
    let best = 0
    col.forEach((v, i) => {
      if (Math.abs(v) > Math.abs(col[best])) best = i
    })
    const sign = col[best] < 0 ? -1 : 1
    col.forEach((v, i) => (embedding[i][j] = v * sign))
  }
  let max = -Infinity
  for (const r of embedding) for (const v of r) max = Math.max(max, v)
  if (max > 0) for (const r of embedding) for (let j = 0; j < 2; j++) r[j] /= max
  return embedding
}

/** Connected-component label of each vertex (edges in either direction). */
function componentLabels(W: Matrix): Int32Array {
  const n = W.length
  const labels = new Int32Array(n).fill(-1)
  let next = 0
  for (let start = 0; start < n; start++) {
    if (labels[start] !== -1) continue
    labels[start] = next
    const stack = [start]
    while (stack.length) {
      const i = stack.pop()!
      for (let j = 0; j < n; j++) {
        if (labels[j] === -1 && (W[i][j] > 0 || W[j][i] > 0)) {
          labels[j] = next
          stack.push(j)
        }
      }
    }
    next++
  }
  return labels
}

/** umap-learn's noisy_scale_coords (max |coord| 10, noise 1e-4) then rescale to [0, 10]. */
function scaleInit(coords: Matrix, random: () => number): Matrix {
  let maxAbs = 0
  for (const r of coords) for (const v of r) maxAbs = Math.max(maxAbs, Math.abs(v))
  const expansion = maxAbs > 0 ? 10 / maxAbs : 1
  const out = coords.map(r => Float64Array.from(r, v => v * expansion + 0.0001 * gaussian(random)))
  for (let dim = 0; dim < 2; dim++) {
    let lo = Infinity
    let hi = -Infinity
    for (const r of out) {
      lo = Math.min(lo, r[dim])
      hi = Math.max(hi, r[dim])
    }
    const span = hi - lo || 1
    for (const r of out) r[dim] = (10 * (r[dim] - lo)) / span
  }
  return out
}
