import numpy as np
import pytest

from app.ml import pipeline
from tests.helpers import make_library

N_TRACKS = 60


@pytest.fixture(scope="module")
def library():
    return make_library(N_TRACKS)


@pytest.fixture(scope="module")
def result(library):
    return pipeline.run_pipeline_all_k(
        library["features"], library["feature_cols"], library["tracks"]
    )


def test_all_k_precomputed(result):
    assert sorted(result.labels_by_k) == list(range(3, 9))
    for k, labels in result.labels_by_k.items():
        assert labels.shape == (N_TRACKS,)
        assert set(labels.tolist()) <= set(range(k))


def test_umap_computed_once_and_shared(result):
    assert result.coords.shape == (N_TRACKS, 2)
    assert np.isfinite(result.coords).all()
    a, b = result.for_k(3), result.for_k(8)
    assert [(p["x"], p["y"]) for p in a["points"]] == [(p["x"], p["y"]) for p in b["points"]]


@pytest.mark.parametrize("k", range(3, 9))
def test_response_shape(result, library, k):
    body = result.for_k(k)
    assert set(body) == {"clusters", "points", "n_clusters", "n_tracks", "explained_variance_pca"}
    assert body["n_clusters"] == k
    assert body["n_tracks"] == N_TRACKS
    assert 0 < body["explained_variance_pca"] <= 1
    assert len(body["clusters"]) == k
    assert sum(c["track_count"] for c in body["clusters"]) == N_TRACKS
    for c in body["clusters"]:
        assert set(c) == {"cluster_id", "top_genres", "track_count", "range_counts", "tracks"}
        assert len(c["tracks"]) == c["track_count"]
        assert len(c["top_genres"]) <= 5
        assert set(c["range_counts"]) == {"short_term", "medium_term", "long_term"}
    assert len(body["points"]) == N_TRACKS
    point_keys = {"track_id", "track_name", "artist_name", "album_art_url", "spotify_url",
                  "genres", "time_ranges", "cluster", "x", "y"}
    for p in body["points"]:
        assert set(p) == point_keys
        assert 0 <= p["cluster"] < k
    assert [p["track_id"] for p in body["points"]] == [t["track_id"] for t in library["tracks"]]


def test_k_outside_precomputed_range_is_computed_on_demand(result):
    body = result.for_k(10)
    assert body["n_clusters"] == 10
    assert 10 in result.labels_by_k


def test_k_capped_at_half_the_tracks():
    lib = make_library(8)
    res = pipeline.run_pipeline_all_k(lib["features"], lib["feature_cols"], lib["tracks"])
    assert res.for_k(8)["n_clusters"] == 4


def test_single_k_wrapper_matches_all_k(result, library):
    single = pipeline.run_pipeline(
        library["features"], library["feature_cols"], library["tracks"], n_clusters=5
    )
    assert single == result.for_k(5)


def test_warm_up_runs():
    pipeline.warm_up()
