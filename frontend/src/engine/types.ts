/**
 * Shared types for the in-browser taste engine.
 *
 * The output shapes mirror the backend's /api/analysis/clusters response
 * (backend/app/ml/pipeline.py, PipelineResult.for_k) so the existing
 * dashboard can render engine output unchanged.
 */

/** One analysed track, as produced by the backend's ingest step. */
export interface EngineTrack {
  track_id: string
  track_name: string
  artist_name: string
  album_art_url?: string | null
  spotify_url?: string | null
  genres: string[]
  time_ranges: string[]
}

/** Track metadata as it appears inside a cluster and on a map point. */
export interface TrackInfo {
  track_id: string
  track_name: string
  artist_name: string
  album_art_url: string | null
  spotify_url: string | null
  genres: string[]
  time_ranges: string[]
}

export interface ClusterSummary {
  cluster_id: number
  top_genres: string[]
  track_count: number
  range_counts: Record<string, number>
  tracks: TrackInfo[]
}

export interface MapPoint extends TrackInfo {
  cluster: number
  x: number
  y: number
}

/** The per-archetype-count response body (same keys as the API). */
export interface KResult {
  clusters: ClusterSummary[]
  points: MapPoint[]
  n_clusters: number
  n_tracks: number
  explained_variance_pca: number
}

/** How the 2D map is produced. */
export type Projection = 'umap' | 'pca'

export interface UmapSettings {
  /** 'spectral' mirrors umap-learn's default; 'random' is umap-js's own. */
  init?: 'spectral' | 'random'
  /** 'exact' mirrors umap-learn for < 4096 points; 'nndescent' is umap-js's own. */
  knn?: 'exact' | 'nndescent'
  /**
   * SGD epochs. Defaults to 200. umap-learn (and umap-js's own heuristic) use
   * 500 for libraries of this size; in the Phase 0 harness that improved
   * trustworthiness by less than two umap-learn seeds differ, while the whole
   * analysis took about 1.4–2.5 times as long (warm, Node and throttled Chrome).
   */
  nEpochs?: number
}

export interface EngineOptions {
  /** Archetype counts to compute (default 3..8, as the API). */
  kValues?: number[]
  projection?: Projection
  umap?: UmapSettings
  /** Seed for the UMAP random stream (KMeans always mirrors random_state=42). */
  seed?: number
  /** Also return PCA scores, raw map coordinates and labels (for comparisons). */
  includeInternals?: boolean
}

/** Milliseconds spent in each stage (measured inside the engine). */
export interface EngineTimings {
  encode: number
  pca: number
  projection: number
  kmeans: number
  summarise: number
  total: number
}

export interface EngineMeta {
  /** Tracks analysed (those with genre data). */
  n_tracks: number
  /** Input tracks left out because they have no genre data (as ingest drops them). */
  n_dropped: number
  n_features: number
  n_components: number
  /** The projection actually used (UMAP falls back to PCA for tiny libraries). */
  projection: Projection
  /** UMAP initialisation actually used, when projection is 'umap'. */
  umap_init?: 'spectral' | 'random' | 'pca'
}

export interface EngineInternals {
  vocab: string[]
  pca: number[][]
  coords: number[][]
  labels_by_k: Record<string, number[]>
}

export interface EngineResult {
  by_k: Record<string, KResult>
  timings: EngineTimings
  meta: EngineMeta
  internals?: EngineInternals
}

// ---------------------------------------------------------------------------
// Worker message protocol
// ---------------------------------------------------------------------------

export interface AnalyseRequest {
  id: number
  type: 'analyse'
  tracks: EngineTrack[]
  options?: EngineOptions
}

export type EngineRequest = AnalyseRequest

/** Sent when the worker begins a request (it runs them one at a time, in order). */
export interface StartedResponse {
  id: number
  type: 'started'
}

export interface AnalyseResponse {
  id: number
  type: 'result'
  result: EngineResult
}

export interface ErrorResponse {
  id: number
  type: 'error'
  message: string
}

export type EngineResponse = StartedResponse | AnalyseResponse | ErrorResponse
