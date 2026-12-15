"""OpenAI-backed services: client configuration and caching (no network)."""

import asyncio
import json
from types import SimpleNamespace

import pytest

from app.core.lru_cache import LRUCache
from app.services import enrichment, labelling, openai_client


class FakeCompletions:
    """Stands in for ``client.chat.completions``; replies are queued JSON objects."""

    def __init__(self) -> None:
        self.replies: list[dict] = []
        self.calls: list[dict] = []

    async def create(self, **kwargs):
        self.calls.append(kwargs)
        content = json.dumps(self.replies.pop(0))
        message = SimpleNamespace(content=content)
        return SimpleNamespace(choices=[SimpleNamespace(message=message)], usage=None)


@pytest.fixture
def fake_openai(monkeypatch):
    completions = FakeCompletions()
    client = SimpleNamespace(chat=SimpleNamespace(completions=completions))
    monkeypatch.setattr(openai_client, "get_client", lambda: client)
    return completions


def _user_message(call: dict) -> str:
    return next(m["content"] for m in call["messages"] if m["role"] == "user")


def test_openai_client_fails_fast_and_is_shared(monkeypatch):
    monkeypatch.setattr(openai_client.settings, "openai_api_key", "sk-test")
    openai_client.get_client.cache_clear()
    try:
        client = openai_client.get_client()
        assert client.timeout == 30
        assert client.max_retries == 1
        assert openai_client.get_client() is client
    finally:
        openai_client.get_client.cache_clear()


def _cluster(track_ids: list[str], genres=("jazz", "bebop")) -> dict:
    return {
        "cluster_id": 0,
        "top_genres": list(genres),
        "track_count": len(track_ids),
        "tracks": [
            {"track_id": tid, "track_name": f"Song {tid}", "artist_name": "Someone"}
            for tid in track_ids
        ],
    }


def test_labels_are_not_shared_between_libraries(fake_openai):
    """Same genres but different tracks (another user) → no reuse of LLM text."""
    fake_openai.replies.append({"0": {"label": "Alice Label", "description": "About Song a1."}})
    alice = asyncio.run(labelling.label_clusters([_cluster(["a1", "a2", "a3"])]))
    assert alice[0]["label"] == "Alice Label"

    fake_openai.replies.append({"0": {"label": "Bob Label", "description": "About Song b1."}})
    bob = asyncio.run(labelling.label_clusters([_cluster(["b1", "b2", "b3"])]))
    assert bob[0] == {"label": "Bob Label", "description": "About Song b1."}
    assert "Song b1" in _user_message(fake_openai.calls[1])
    assert len(fake_openai.calls) == 2

    # The same set of tracks (any order) is served from the cache
    again = asyncio.run(labelling.label_clusters([_cluster(["a3", "a1", "a2"])]))
    assert again[0]["label"] == "Alice Label"
    assert len(fake_openai.calls) == 2


def test_genre_cache_is_shared_across_users(fake_openai):
    fake_openai.replies.append({"Miles Davis": ["Jazz", "cool jazz"]})
    first = asyncio.run(enrichment.enrich_artists(["Miles Davis"]))
    assert first == {"Miles Davis": ["jazz", "cool jazz"]}

    fake_openai.replies.append({"Nas": ["hip hop"]})
    second = asyncio.run(enrichment.enrich_artists(["miles davis", "Nas"]))
    assert second == {"miles davis": ["jazz", "cool jazz"], "Nas": ["hip hop"]}
    assert json.loads(_user_message(fake_openai.calls[1]).split("\n", 1)[1]) == ["Nas"]


def test_llm_caches_are_bounded():
    for cache, cap in (
        (labelling._label_cache, labelling.MAX_CACHED_LABELS),
        (enrichment._genre_cache, enrichment.MAX_CACHED_ARTISTS),
    ):
        assert isinstance(cache, LRUCache)
        assert cache.max_items == cap
        assert 1000 <= cap <= 10_000


def test_lru_cache_evicts_least_recently_used():
    cache = LRUCache(max_items=2)
    cache.set("a", 1)
    cache.set("b", 2)
    assert cache.get("a") == 1      # "b" is now the least recently used
    cache.set("c", 3)
    assert "b" not in cache
    assert cache.get("a") == 1 and cache.get("c") == 3
    assert len(cache) == 2
    cache.set("a", 10)              # overwriting refreshes, doesn't grow
    cache.set("d", 4)
    assert "c" not in cache and cache.get("a") == 10
    assert cache.get("missing", "default") == "default"
