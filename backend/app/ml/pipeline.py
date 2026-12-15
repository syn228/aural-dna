"""ML pipeline: PCA → KMeans → UMAP.

Takes the genre feature matrix from the ingest service and produces:
  - Cluster assignments  (sonic archetypes)
  - Dominant genre tags  per cluster
  - 2D UMAP coordinates  for the visualisation layer
  - Drift metadata       (which time ranges each track appears in)

Design notes
------------
* PCA reduces the sparse binary genre matrix to a dense lower-dimensional
  space before clustering.  This improves KMeans performance on sparse data.
* KMeans runs on the PCA-reduced space; UMAP is applied separately for 2D
  visualisation only (not as input to clustering).  UMAP therefore does not
  depend on the number of clusters, so PCA + UMAP run once per library and
  KMeans runs once per archetype count (cheap: ~100 points × 15 dims).
* n_neighbors for UMAP is capped at n_samples - 1 to handle small datasets.
* scikit-learn and umap-learn are imported lazily: importing them (numba /
  llvmlite) takes several seconds and ~300MB, which must not delay /health or
  the auth routes.  ``warm_up()`` is run in a background thread at startup.
* UMAP's first run is slow (~5-10s) because numba JIT-compiles the kernels;
  subsequent calls in the same process are fast.  ``warm_up()`` pays that cost
  on a tiny dataset before the first real request.
"""

import logging
from collections.abc import Iterable
from dataclasses import dataclass, field

import numpy as np

logger = logging.getLogger(__name__)

# How many PCA components to target before clustering
_PCA_COMPONENTS = 15

# Default number of sonic archetypes
_DEFAULT_N_CLUSTERS = 5

# Archetype counts offered by the UI; all are computed up front
K_VALUES = range(3, 9)

_UMAP_PARAMS = {"n_components": 2, "min_dist": 0.1, "random_state": 42, "n_jobs": 1}


def warm_up() -> None:
    """Import the ML stack and trigger numba JIT with a tiny PCA → KMeans → UMAP run."""
    rng = np.random.default_rng(0)
    # Same dtype / code path as a real library (< 4096 rows → exact k-NN)
    features = (rng.random((40, 12)) > 0.7).astype(float).tolist()
    tracks = [{"track_id": str(i), "genres": [], "time_ranges": []} for i in range(40)]
    run_pipeline_all_k(features, [], tracks, k_values=[3])


def _effective_k(n_clusters: int, n_samples: int) -> int:
    # Guard: never request more clusters than half the number of tracks
    return max(1, min(n_clusters, n_samples // 2))


@dataclass
class PipelineResult:
    """Everything that does not depend on k, plus KMeans labels per k."""

    tracks: list[dict]
    x_pca: np.ndarray
    coords: np.ndarray            # (n_samples, 2) UMAP embedding
    explained_variance: float
    labels_by_k: dict[int, np.ndarray] = field(default_factory=dict)

    @property
    def n_samples(self) -> int:
        return len(self.tracks)

    def effective_k(self, n_clusters: int) -> int:
        return _effective_k(n_clusters, self.n_samples)

    def ensure_k(self, n_clusters: int) -> int:
        """Run KMeans for ``n_clusters`` if not done yet; return the effective k."""
        from sklearn.cluster import KMeans

        k = self.effective_k(n_clusters)
        if k not in self.labels_by_k:
            kmeans = KMeans(n_clusters=k, random_state=42, n_init=10)
            self.labels_by_k[k] = kmeans.fit_predict(self.x_pca)
            logger.info("KMeans: %d clusters", k)
        return k

    def for_k(self, n_clusters: int) -> dict:
        """Build the API response body for one archetype count.

        Returns
        -------
        {
            "clusters": [ { cluster_id, top_genres, track_count, range_counts, tracks }, ... ],
            "points":   [ { track_id, track_name, artist_name, cluster, x, y, ... }, ... ],
            "n_clusters": int,
            "n_tracks": int,
            "explained_variance_pca": float,
        }
        """
        k = self.ensure_k(n_clusters)
        labels = self.labels_by_k[k]
        tracks = self.tracks

        # --- Cluster summaries ---
        clusters = []
        for c in range(k):
            mask = labels == c
            cluster_tracks = [t for t, m in zip(tracks, mask, strict=True) if m]

            # Aggregate genre counts across tracks in this cluster
            genre_counts: dict[str, int] = {}
            for track in cluster_tracks:
                for g in track.get("genres", []):
                    genre_counts[g] = genre_counts.get(g, 0) + 1

            top_genres = sorted(genre_counts, key=genre_counts.__getitem__, reverse=True)[:5]

            # Time-range presence: how many cluster tracks appear in each range
            range_counts: dict[str, int] = {"short_term": 0, "medium_term": 0, "long_term": 0}
            for track in cluster_tracks:
                for r in track.get("time_ranges", []):
                    range_counts[r] = range_counts.get(r, 0) + 1

            clusters.append({
                "cluster_id":   c,
                "top_genres":   top_genres,
                "track_count":  int(mask.sum()),
                "range_counts": range_counts,
                "tracks": [
                    {
                        "track_id":      t["track_id"],
                        "track_name":    t["track_name"],
                        "artist_name":   t["artist_name"],
                        "album_art_url": t.get("album_art_url"),
                        "spotify_url":   t.get("spotify_url"),
                        "genres":        t["genres"],
                        "time_ranges":   t["time_ranges"],
                    }
                    for t in cluster_tracks
                ],
            })

        # --- Scatter-plot points ---
        points = [
            {
                "track_id":      t["track_id"],
                "track_name":    t["track_name"],
                "artist_name":   t["artist_name"],
                "album_art_url": t.get("album_art_url"),
                "spotify_url":   t.get("spotify_url"),
                "genres":        t["genres"],
                "time_ranges":   t["time_ranges"],
                "cluster":       int(labels[i]),
                "x":             round(float(self.coords[i, 0]), 4),
                "y":             round(float(self.coords[i, 1]), 4),
            }
            for i, t in enumerate(tracks)
        ]

        return {
            "clusters": clusters,
            "points":   points,
            "n_clusters": k,
            "n_tracks":   self.n_samples,
            "explained_variance_pca": round(self.explained_variance, 3),
        }


def run_pipeline_all_k(
    features: list[list[float]],
    feature_cols: list[str],
    tracks: list[dict],
    k_values: Iterable[int] = K_VALUES,
) -> PipelineResult:
    """
    Run PCA + UMAP once, then KMeans for every archetype count in ``k_values``.

    Parameters
    ----------
    features      : aligned with tracks, shape (n_tracks, n_genres)
    feature_cols  : genre label for each column
    tracks        : track metadata dicts (from ingest)
    k_values      : archetype counts to precompute (others are computed on
                    demand by ``PipelineResult.for_k``)
    """
    import umap
    from sklearn.decomposition import PCA

    x = np.array(features, dtype=float)
    n_samples, n_features = x.shape
    logger.info("Running ML pipeline on %d tracks × %d features", n_samples, n_features)

    # --- 1. PCA ---
    n_components = min(_PCA_COMPONENTS, n_samples - 1, n_features)
    pca = PCA(n_components=n_components, random_state=42)
    x_pca = pca.fit_transform(x)
    explained = float(pca.explained_variance_ratio_.sum())
    logger.info("PCA: %d components, %.1f%% variance explained", n_components, explained * 100)

    # --- 2. UMAP → 2D for visualisation (independent of k) ---
    n_neighbors = min(15, n_samples - 1)
    reducer = umap.UMAP(n_neighbors=n_neighbors, **_UMAP_PARAMS)
    logger.info("Running UMAP (may take a few seconds on first run)...")
    coords = reducer.fit_transform(x_pca)
    logger.info("UMAP complete")

    result = PipelineResult(
        tracks=tracks,
        x_pca=x_pca,
        coords=coords,
        explained_variance=explained,
    )

    # --- 3. KMeans clustering for every requested k ---
    for k in k_values:
        result.ensure_k(k)

    return result


def run_pipeline(
    features: list[list[float]],
    feature_cols: list[str],
    tracks: list[dict],
    n_clusters: int = _DEFAULT_N_CLUSTERS,
) -> dict:
    """Single-k convenience wrapper; returns the API response body for ``n_clusters``."""
    return run_pipeline_all_k(features, feature_cols, tracks, [n_clusters]).for_k(n_clusters)
