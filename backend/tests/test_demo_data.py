"""The committed demo profile must match the live API's response shape."""

import json
import subprocess
import sys
from pathlib import Path

import pytest

DEMO = Path(__file__).resolve().parents[2] / "frontend" / "public" / "sample-data" / "analysis.json"


@pytest.fixture(scope="module")
def demo():
    return json.loads(DEMO.read_text(encoding="utf-8"))


def test_meta(demo):
    assert demo["meta"]["source"] in {"synthetic", "dump"}
    assert demo["meta"]["description"]
    assert demo["meta"]["default_k"] == 5
    assert sorted(demo["by_k"], key=int) == [str(k) for k in range(3, 9)]


@pytest.mark.parametrize("k", range(3, 9))
def test_each_k_has_api_shape(demo, k):
    body = demo["by_k"][str(k)]
    assert set(body) == {
        "clusters", "points", "n_clusters", "n_tracks", "explained_variance_pca", "ingest",
    }
    assert body["n_clusters"] == k == len(body["clusters"])
    assert len(body["points"]) == body["n_tracks"]
    labels = [c["label"] for c in body["clusters"]]
    assert len(set(labels)) == len(labels)
    for c in body["clusters"]:
        assert set(c) == {
            "cluster_id", "top_genres", "track_count", "range_counts", "tracks",
            "label", "description",
        }
    for p in body["points"]:
        assert set(p) == {
            "track_id", "track_name", "artist_name", "album_art_url", "spotify_url",
            "genres", "time_ranges", "cluster", "x", "y",
        }


def test_committed_profile_is_the_synthetic_one(demo):
    # The public demo must not be (or claim to be) a real person's history
    assert demo["meta"]["source"] == "synthetic"
    assert "not a real" in demo["meta"]["description"]


def test_build_demo_requires_description_with_dump(tmp_path):
    script = Path(__file__).resolve().parents[1] / "scripts" / "build_demo.py"
    result = subprocess.run(
        [sys.executable, str(script), "--from-dump", str(tmp_path / "k5.json"),
         "-o", str(tmp_path / "out.json")],
        capture_output=True, text=True,
    )
    assert result.returncode == 2
    assert "--description is required with --from-dump" in result.stderr
    assert not (tmp_path / "out.json").exists()


def test_sample_data_does_not_shadow_the_demo_route():
    # /demo is the SPA page; a public/demo/ folder would make /demo ambiguous
    assert not (DEMO.parents[1] / "demo").exists()
