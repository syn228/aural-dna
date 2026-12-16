/**
 * The taste engine: a TypeScript port of backend/app/ml/pipeline.py
 * (run_pipeline_all_k + PipelineResult.for_k).
 *
 *   multi-hot genres → PCA (≤15 components) → 2D map (UMAP, once)
 *                    → KMeans in PCA space for every archetype count
 *                    → per-k response bodies, same shape as the API
 *
 * Tracks without genres are left out first (as ingest does before the
 * pipeline) and counted in meta.n_dropped.
 *
 * Pure and synchronous; worker.ts runs it off the main thread.
 */
import { encodeGenres } from './encode.ts'
import { kmeans } from './kmeans.ts'
import { pca } from './pca.ts'
import { mulberry32 } from './random.ts'
import { summarise } from './summarise.ts'
import type { EngineMeta, EngineOptions, EngineResult, EngineTrack, KResult } from './types.ts'
import { umapEmbed } from './umap.ts'

/** Archetype counts offered by the UI (pipeline.K_VALUES). */
export const K_VALUES = [3, 4, 5, 6, 7, 8]
const PCA_COMPONENTS = 15
const UMAP_MIN_DIST = 0.1
/** Below this many tracks UMAP is meaningless; the map uses PCA instead. */
const MIN_TRACKS_FOR_UMAP = 4

/**
 * Never more clusters than half the number of tracks (pipeline._effective_k),
 * nor than the number of distinct points KMeans clusters (the PCA scores):
 * KMeans cannot fill more clusters than there are distinct points, and the UI
 * must not show empty archetypes, or archetypes split by rounding noise.
 * (The backend only applies the first cap.)
 */
export function effectiveK(k: number, nSamples: number, nDistinct: number = nSamples): number {
  return Math.max(1, Math.min(k, Math.floor(nSamples / 2), nDistinct))
}

/** Grid that PCA scores are rounded to before they are compared in countDistinctPoints. */
export const DISTINCT_POINT_TOL = 1e-9

/**
 * Number of distinct points (rows), comparing coordinates rounded to
 * DISTINCT_POINT_TOL. Counted on the PCA scores, not on the genre rows:
 * distinct genre profiles that differ only along discarded components
 * coincide there (up to rounding noise), and KMeans only sees the scores.
 */
export function countDistinctPoints(points: readonly ArrayLike<number>[], tol: number = DISTINCT_POINT_TOL): number {
  const seen = new Set<string>()
  for (const row of points) {
    let key = ''
    for (let j = 0; j < row.length; j++) key += `${Math.round(row[j] / tol)},` // -0 prints as 0
    seen.add(key)
  }
  return seen.size
}

const now = () => performance.now()

export function runEngine(allTracks: readonly EngineTrack[], options: EngineOptions = {}): EngineResult {
  const { kValues = K_VALUES, projection = 'umap', seed = 42, umap = {}, includeInternals = false } = options
  const t0 = now()

  // Tracks without genre data carry no signal: leave them out, as ingest does
  const tracks = allTracks.filter(t => (t.genres?.length ?? 0) > 0)
  const nDropped = allTracks.length - tracks.length
  const n = tracks.length
  if (n === 0) throw new Error('None of the tracks has genre data.')
  if (n < 2) throw new Error('At least 2 tracks with genre data are needed for an analysis.')
  const { matrix, vocab } = encodeGenres(tracks)
  const t1 = now()

  // --- 1. PCA ---
  const nComponents = Math.min(PCA_COMPONENTS, n - 1, vocab.length)
  const reduced = pca(matrix, nComponents)
  const nDistinct = countDistinctPoints(reduced.scores)
  let explained = 0
  for (const r of reduced.explainedVarianceRatio) explained += r
  const t2 = now()

  // --- 2. 2D map (independent of k) ---
  const pca2d = reduced.scores.map(r => [r[0] ?? 0, r[1] ?? 0])
  const meta: EngineMeta = {
    n_tracks: n,
    n_dropped: nDropped,
    n_features: vocab.length,
    n_components: nComponents,
    projection: 'pca',
  }
  let coords = pca2d
  if (projection === 'umap' && n >= MIN_TRACKS_FOR_UMAP) {
    const embedded = umapEmbed(reduced.scores, {
      nNeighbors: Math.min(15, n - 1),
      minDist: UMAP_MIN_DIST,
      random: mulberry32(seed),
      init: umap.init,
      knn: umap.knn,
      nEpochs: umap.nEpochs,
      fallbackInit: reduced.scores,
    })
    coords = embedded.coords
    meta.projection = 'umap'
    meta.umap_init = embedded.init
  }
  const t3 = now()

  // --- 3. KMeans for every requested k (cached by effective k) ---
  const labelsByK = new Map<number, Int32Array>()
  for (const k of kValues) {
    const ek = effectiveK(k, n, nDistinct)
    if (!labelsByK.has(ek)) labelsByK.set(ek, kmeans(reduced.scores, ek, { nInit: 10, seed: 42 }).labels)
  }
  const t4 = now()

  // --- 4. Response bodies ---
  const byK: Record<string, KResult> = {}
  for (const k of kValues) {
    const ek = effectiveK(k, n, nDistinct)
    byK[String(k)] = summarise(tracks, labelsByK.get(ek)!, ek, coords, explained)
  }
  const t5 = now()

  const result: EngineResult = {
    by_k: byK,
    timings: {
      encode: t1 - t0,
      pca: t2 - t1,
      projection: t3 - t2,
      kmeans: t4 - t3,
      summarise: t5 - t4,
      total: t5 - t0,
    },
    meta,
  }
  if (includeInternals) {
    result.internals = {
      vocab,
      pca: reduced.scores.map(r => Array.from(r)),
      coords,
      labels_by_k: Object.fromEntries(
        kValues.map(k => [String(k), Array.from(labelsByK.get(effectiveK(k, n, nDistinct))!)]),
      ),
    }
  }
  return result
}
