"""OpenAI-backed services: client configuration and caching (no network)."""

from app.services import openai_client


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
