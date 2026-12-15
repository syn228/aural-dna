import asyncio
from collections import Counter

import httpx
import pytest

from app.api.routes import analysis
from app.core.ttl_store import TTLStore
from app.main import app
from app.ml import pipeline
from tests.helpers import login, make_library

LIBRARY = make_library(60)


@pytest.fixture
def calls(monkeypatch):
    """Fake ingest + labelling (no network) and count how often each runs."""
    counter: Counter = Counter()

    async def fake_ingest(access_token):
        counter["ingest"] += 1
        await asyncio.sleep(0.05)
        return LIBRARY

    async def fake_label_clusters(clusters):
        counter["label"] += 1
        counter[f"label_k{len(clusters)}"] += 1
        return {
            c["cluster_id"]: {"label": f"Label {c['cluster_id']}", "description": "desc"}
            for c in clusters
        }

    real_run = pipeline.run_pipeline_all_k

    def counting_run(*args, **kwargs):
        counter["pipeline"] += 1
        return real_run(*args, **kwargs)

    monkeypatch.setattr(analysis, "ingest", fake_ingest)
    monkeypatch.setattr(analysis, "label_clusters", fake_label_clusters)
    monkeypatch.setattr(pipeline, "run_pipeline_all_k", counting_run)
    return counter


def test_requires_auth(client, calls):
    assert client.get("/api/analysis/clusters").status_code == 401
    assert calls["ingest"] == 0


def test_first_call_computes_then_k_changes_are_cached(client, calls):
    login(client)
    first = client.get("/api/analysis/clusters", params={"n_clusters": 5})
    assert first.status_code == 200
    body = first.json()
    assert body["n_clusters"] == 5
    assert len(body["clusters"]) == 5
    assert all(c["label"].startswith("Label") for c in body["clusters"])
    assert body["ingest"] == {"total_fetched": 70, "total_after_dedup": 62, "total_after_drop": 60}

    for k in (3, 4, 6, 7, 8, 5, 3):
        response = client.get("/api/analysis/clusters", params={"n_clusters": k})
        assert response.status_code == 200
        assert response.json()["n_clusters"] == k

    # Spotify/OpenAI ingest and UMAP ran exactly once
    assert calls["ingest"] == 1
    assert calls["pipeline"] == 1
    # Labels are fetched lazily, once per k actually requested
    assert calls["label"] == 6
    assert all(calls[f"label_k{k}"] == 1 for k in range(3, 9))


def test_response_matches_pipeline_shape(client, calls):
    login(client)
    body = client.get("/api/analysis/clusters").json()
    assert set(body) == {
        "clusters", "points", "n_clusters", "n_tracks", "explained_variance_pca", "ingest",
    }
    assert set(body["clusters"][0]) == {
        "cluster_id", "top_genres", "track_count", "range_counts", "tracks", "label", "description",
    }


def test_label_false_skips_llm(client, calls):
    login(client)
    body = client.get("/api/analysis/clusters", params={"label": "false"}).json()
    assert "label" not in body["clusters"][0]
    assert calls["label"] == 0


def test_k_outside_precomputed_range(client, calls):
    login(client)
    assert client.get("/api/analysis/clusters", params={"n_clusters": 10}).json()["n_clusters"] == 10
    assert client.get("/api/analysis/clusters", params={"n_clusters": 2}).json()["n_clusters"] == 2
    assert calls["pipeline"] == 1
    assert client.get("/api/analysis/clusters", params={"n_clusters": 13}).status_code == 422


def test_labelling_failure_is_not_cached(client, calls, monkeypatch):
    async def failing_labels(clusters):
        raise RuntimeError("openai down")

    login(client)
    monkeypatch.setattr(analysis, "label_clusters", failing_labels)
    body = client.get("/api/analysis/clusters").json()
    assert body["clusters"][0]["label"].startswith("Sonic Archetype")

    async def ok_labels(clusters):
        return {c["cluster_id"]: {"label": "Recovered", "description": "d"} for c in clusters}

    monkeypatch.setattr(analysis, "label_clusters", ok_labels)
    body = client.get("/api/analysis/clusters").json()
    assert body["clusters"][0]["label"] == "Recovered"
    assert calls["ingest"] == 1


def test_cache_expires_after_ttl(client, calls, monkeypatch):
    now = [0.0]
    monkeypatch.setattr(
        analysis, "_cache",
        TTLStore(ttl=analysis.ANALYSIS_TTL, max_items=5, clock=lambda: now[0]),
    )
    login(client)
    client.get("/api/analysis/clusters")
    now[0] += analysis.ANALYSIS_TTL - 1
    client.get("/api/analysis/clusters", params={"n_clusters": 4})
    assert calls["ingest"] == 1
    now[0] += 2
    client.get("/api/analysis/clusters")
    assert calls["ingest"] == 2


def test_cache_is_per_session_and_dropped_on_logout(client, calls):
    login(client, "sess-a")
    client.get("/api/analysis/clusters")
    login(client, "sess-b")
    client.get("/api/analysis/clusters")
    assert calls["ingest"] == 2
    assert analysis._cache.get("sess-b") is not None
    client.post("/api/auth/logout")
    assert analysis._cache.get("sess-b") is None
    assert analysis._cache.get("sess-a") is not None


def test_concurrent_requests_compute_once(calls):
    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
            ac.cookies.set("session_id", "sess-1")
            return await asyncio.gather(*[
                ac.get("/api/analysis/clusters", params={"n_clusters": k})
                for k in (3, 4, 5, 6, 7, 8, 5, 5)
            ])

    from fastapi.testclient import TestClient

    login(TestClient(app), "sess-1")
    responses = asyncio.run(run())
    assert [r.status_code for r in responses] == [200] * 8
    assert calls["ingest"] == 1
    assert calls["pipeline"] == 1


def test_rate_limit_applies_to_fresh_computes_only(client, calls, monkeypatch):
    now = [0.0]
    monkeypatch.setattr(analysis, "_clock", lambda: now[0])
    login(client)

    # Cached responses are free
    for _ in range(10):
        assert client.get("/api/analysis/clusters").status_code == 200
    assert calls["ingest"] == 1

    # Force fresh computes by dropping the cache each time
    for _ in range(analysis.RATE_LIMIT_COMPUTES - 1):
        analysis._cache.clear()
        assert client.get("/api/analysis/clusters").status_code == 200
    analysis._cache.clear()
    limited = client.get("/api/analysis/clusters")
    assert limited.status_code == 429
    assert int(limited.headers["retry-after"]) > 0
    assert calls["ingest"] == analysis.RATE_LIMIT_COMPUTES

    # Other sessions are unaffected
    login(client, "other")
    assert client.get("/api/analysis/clusters").status_code == 200

    # The window slides
    login(client, "sess-1")
    now[0] += analysis.RATE_LIMIT_WINDOW + 1
    assert client.get("/api/analysis/clusters").status_code == 200


@pytest.mark.parametrize(
    ("status", "expected_status", "expected_text"),
    [
        (403, 403, "allowlisted"),
        (401, 401, "log in again"),
        (429, 503, "rate-limiting"),
        (500, 502, "Couldn't fetch your Spotify data"),
    ],
)
def test_spotify_errors_are_mapped(client, calls, monkeypatch, status, expected_status, expected_text):
    async def failing_ingest(token):
        request = httpx.Request("GET", "https://api.spotify.com/v1/me/top/tracks")
        response = httpx.Response(status, request=request, text="secret upstream detail")
        raise httpx.HTTPStatusError("boom", request=request, response=response)

    monkeypatch.setattr(analysis, "ingest", failing_ingest)
    login(client)
    response = client.get("/api/analysis/clusters")
    assert response.status_code == expected_status
    assert expected_text in response.json()["detail"]
    assert "secret upstream detail" not in response.text
    assert "boom" not in response.text


def test_unexpected_errors_are_generic(client, calls, monkeypatch):
    async def failing_ingest(token):
        raise RuntimeError("sk-live-secret-key leaked in message")

    monkeypatch.setattr(analysis, "ingest", failing_ingest)
    login(client)
    response = client.get("/api/analysis/clusters")
    assert response.status_code == 502
    assert "secret" not in response.text

    def failing_pipeline(*args, **kwargs):
        raise ValueError("internal numpy detail")

    monkeypatch.setattr(analysis, "ingest", lambda token: _async(LIBRARY))
    monkeypatch.setattr(pipeline, "run_pipeline_all_k", failing_pipeline)
    analysis._compute_log.clear()
    response = client.get("/api/analysis/clusters")
    assert response.status_code == 500
    assert "numpy" not in response.text


async def _async(value):
    return value


def test_labelling_does_not_hold_the_session_lock(calls, monkeypatch):
    """A slow OpenAI labelling call must not block other requests of the session."""
    from fastapi.testclient import TestClient

    login(TestClient(app), "sess-1")

    async def run():
        labelling_started = asyncio.Event()
        release_labels = asyncio.Event()

        async def slow_labels(clusters):
            labelling_started.set()
            await release_labels.wait()
            return {c["cluster_id"]: {"label": "Slow", "description": "d"} for c in clusters}

        monkeypatch.setattr(analysis, "label_clusters", slow_labels)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
            ac.cookies.set("session_id", "sess-1")
            labelled = asyncio.create_task(ac.get("/api/analysis/clusters"))
            await asyncio.wait_for(labelling_started.wait(), timeout=10)
            # Labelling is in flight; the same session can still get k=4
            other = await asyncio.wait_for(
                ac.get("/api/analysis/clusters", params={"n_clusters": 4, "label": "false"}),
                timeout=5,
            )
            assert not labelled.done()
            release_labels.set()
            return other, await labelled

    other, labelled = asyncio.run(run())
    assert other.status_code == 200
    assert other.json()["n_clusters"] == 4
    assert labelled.status_code == 200
    assert labelled.json()["clusters"][0]["label"] == "Slow"
    assert calls["ingest"] == 1


def _login_for_async_client(session_id: str = "sess-1") -> None:
    from fastapi.testclient import TestClient

    login(TestClient(app), session_id)


def test_logout_during_compute_returns_401_and_caches_nothing(calls, monkeypatch):
    _login_for_async_client()

    async def run():
        ingest_started = asyncio.Event()
        release_ingest = asyncio.Event()

        async def slow_ingest(token):
            ingest_started.set()
            await release_ingest.wait()
            return LIBRARY

        monkeypatch.setattr(analysis, "ingest", slow_ingest)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
            ac.cookies.set("session_id", "sess-1")
            pending = asyncio.create_task(ac.get("/api/analysis/clusters"))
            await asyncio.wait_for(ingest_started.wait(), timeout=10)
            assert (await ac.post("/api/auth/logout")).status_code == 200
            release_ingest.set()
            return await pending

    response = asyncio.run(run())
    assert response.status_code == 401
    assert "clusters" not in response.json()
    assert analysis._cache.get("sess-1") is None
    assert len(analysis._cache) == 0


def test_logout_during_labelling_returns_401(calls, monkeypatch):
    _login_for_async_client()

    async def run():
        labelling_started = asyncio.Event()
        release_labels = asyncio.Event()

        async def slow_labels(clusters):
            labelling_started.set()
            await release_labels.wait()
            return {c["cluster_id"]: {"label": "L", "description": "d"} for c in clusters}

        monkeypatch.setattr(analysis, "label_clusters", slow_labels)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
            ac.cookies.set("session_id", "sess-1")
            pending = asyncio.create_task(ac.get("/api/analysis/clusters"))
            await asyncio.wait_for(labelling_started.wait(), timeout=10)
            assert (await ac.post("/api/auth/logout")).status_code == 200
            release_labels.set()
            return await pending

    response = asyncio.run(run())
    assert response.status_code == 401
    assert analysis._cache.get("sess-1") is None


def test_health_answers_while_the_pipeline_runs(calls, monkeypatch):
    """The CPU-bound pipeline runs in a worker thread, off the event loop."""
    import threading
    import time

    started, release, finished = threading.Event(), threading.Event(), threading.Event()
    real_run = pipeline.run_pipeline_all_k

    def slow_pipeline(*args, **kwargs):
        started.set()
        deadline = time.monotonic() + 10
        while not release.is_set() and time.monotonic() < deadline:
            time.sleep(0.01)  # blocking, like real numpy/numba work
        finished.set()
        return real_run(*args, **kwargs)

    monkeypatch.setattr(pipeline, "run_pipeline_all_k", slow_pipeline)
    _login_for_async_client()

    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
            ac.cookies.set("session_id", "sess-1")
            pending = asyncio.create_task(ac.get("/api/analysis/clusters"))
            assert await asyncio.to_thread(started.wait, 10)
            health = await asyncio.wait_for(ac.get("/health"), timeout=5)
            pipeline_still_running = not finished.is_set()
            release.set()
            return health, pipeline_still_running, await pending

    health, pipeline_still_running, clusters = asyncio.run(run())
    assert health.status_code == 200
    assert pipeline_still_running
    assert clusters.status_code == 200
