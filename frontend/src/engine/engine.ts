/**
 * The taste engine: a TypeScript port of backend/app/ml/pipeline.py
 * (run_pipeline_all_k + PipelineResult.for_k).
 *
 *   multi-hot genres → PCA (≤15 components) → 2D map (UMAP, once)
 *                    → KMeans in PCA space for every archetype count
 *                    → per-k response bodies, same shape as the API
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

/** Never more clusters than half the number of tracks (pipeline._effective_k). */
export function effectiveK(k: number, nSamples: number): number {
  return Math.max(1, Math.min(k, Math.floor(nSamples / 2)))
}

const now = () => performance.now()

export function runEngine(tracks: readonly EngineTrack[], options: EngineOptions = {}): EngineResult {
  const { kValues = K_VALUES, projection = 'umap', seed = 42, umap = {}, includeInternals = false } = options
  const t0 = now()

  const n = tracks.length
  if (n < 2) throw new Error('At least 2 tracks are needed for an analysis.')
  const { matrix, vocab } = encodeGenres(tracks)
  if (vocab.length === 0) throw new Error('None of the tracks has genre data.')
  const t1 = now()

  // --- 1. PCA ---
  const nComponents = Math.min(PCA_COMPONENTS, n - 1, vocab.length)
  const reduced = pca(matrix, nComponents)
  let explained = 0
  for (const r of reduced.explainedVarianceRatio) explained += r
  const t2 = now()

  // --- 2. 2D map (independent of k) ---
  const pca2d = reduced.scores.map(r => [r[0] ?? 0, r[1] ?? 0])
  const meta: EngineMeta = { n_tracks: n, n_features: vocab.length, n_components: nComponents, projection: 'pca' }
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
    const ek = effectiveK(k, n)
    if (!labelsByK.has(ek)) labelsByK.set(ek, kmeans(reduced.scores, ek, { nInit: 10, seed: 42 }).labels)
  }
  const t4 = now()

  // --- 4. Response bodies ---
  const byK: Record<string, KResult> = {}
  for (const k of kValues) {
    const ek = effectiveK(k, n)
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
        kValues.map(k => [String(k), Array.from(labelsByK.get(effectiveK(k, n))!)]),
      ),
    }
  }
  return result
}
