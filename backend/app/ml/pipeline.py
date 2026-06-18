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
  visualisation only (not as input to clustering).
* n_neighbors for UMAP is capped at n_samples - 1 to handle small datasets.
* UMAP's first run is slow (~5-10s) because numba JIT-compiles the kernels;
  subsequent calls in the same process are fast.
"""

import logging

import numpy as np
from sklearn.cluster import KMeans
from sklearn.decomposition import PCA

import umap as umap_lib

logger = logging.getLogger(__name__)

# How many PCA components to target before clustering
_PCA_COMPONENTS = 15

# Default number of sonic archetypes
_DEFAULT_N_CLUSTERS = 5


def run_pipeline(
    features: list[list[float]],
    feature_cols: list[str],
    tracks: list[dict],
    n_clusters: int = _DEFAULT_N_CLUSTERS,
) -> dict:
    """
    Run the full ML pipeline on a pre-built feature matrix.

    Parameters
    ----------
    features      : aligned with tracks, shape (n_tracks, n_genres)
    feature_cols  : genre label for each column
    tracks        : track metadata dicts (from ingest)
    n_clusters    : number of KMeans clusters (sonic archetypes)

    Returns
    -------
    {
        "clusters": [ { cluster_id, top_genres, track_count, tracks }, ... ],
        "points":   [ { track_id, track_name, artist_name, cluster, x, y }, ... ],
        "n_clusters": int,
        "n_tracks": int,
        "explained_variance_pca": float,
    }
    """
    X = np.array(features, dtype=float)
    n_samples, n_features = X.shape
    logger.info("Running ML pipeline on %d tracks × %d features", n_samples, n_features)

    # --- 1. PCA ---
    n_components = min(_PCA_COMPONENTS, n_samples - 1, n_features)
    pca = PCA(n_components=n_components, random_state=42)
    X_pca = pca.fit_transform(X)
    explained = float(pca.explained_variance_ratio_.sum())
    logger.info("PCA: %d components, %.1f%% variance explained", n_components, explained * 100)

    # --- 2. KMeans clustering ---
    # Guard: never request more clusters than we have tracks
    k = min(n_clusters, n_samples // 2)
    kmeans = KMeans(n_clusters=k, random_state=42, n_init=10)
    labels = kmeans.fit_predict(X_pca)
    logger.info("KMeans: %d clusters", k)

    # --- 3. UMAP → 2D for visualisation ---
    n_neighbors = min(15, n_samples - 1)
    reducer = umap_lib.UMAP(
        n_components=2,
        n_neighbors=n_neighbors,
        min_dist=0.1,
        random_state=42,
    )
    logger.info("Running UMAP (may take a few seconds on first run)...")
    X_2d = reducer.fit_transform(X_pca)
    logger.info("UMAP complete")

    # --- 4. Build cluster summaries ---
    genre_cols = [c.replace("genre:", "") for c in feature_cols]

    clusters = []
    for c in range(k):
        mask = labels == c
        cluster_tracks = [t for t, m in zip(tracks, mask) if m]

        # Aggregate genre counts across tracks in this cluster
        genre_counts: dict[str, int] = {}
        for track in cluster_tracks:
            for g in track.get("genres", []):
                genre_counts[g] = genre_counts.get(g, 0) + 1

        top_genres = sorted(genre_counts, key=genre_counts.__getitem__, reverse=True)[:5]

        # Time-range presence: what fraction of cluster tracks appear in each range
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

    # --- 5. Build scatter-plot points ---
    points = [
        {
            "track_id":      tracks[i]["track_id"],
            "track_name":    tracks[i]["track_name"],
            "artist_name":   tracks[i]["artist_name"],
            "album_art_url": tracks[i].get("album_art_url"),
            "spotify_url":   tracks[i].get("spotify_url"),
            "genres":        tracks[i]["genres"],
            "time_ranges":   tracks[i]["time_ranges"],
            "cluster":       int(labels[i]),
            "x":             round(float(X_2d[i, 0]), 4),
            "y":             round(float(X_2d[i, 1]), 4),
        }
        for i in range(n_samples)
    ]

    return {
        "clusters": clusters,
        "points":   points,
        "n_clusters": k,
        "n_tracks":   n_samples,
        "explained_variance_pca": round(explained, 3),
    }
