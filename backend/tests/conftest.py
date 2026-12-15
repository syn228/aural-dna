"""Shared fixtures.  Nothing here touches the network: Spotify / OpenAI calls
are monkeypatched in each test."""

import asyncio
import os

os.environ["WARM_ML_ON_STARTUP"] = "false"
os.environ["DEBUG"] = "true"  # non-secure cookies so TestClient keeps them

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.api.routes import analysis, auth  # noqa: E402
from app.main import app  # noqa: E402
from app.services import enrichment, labelling, openai_client  # noqa: E402


@pytest.fixture(autouse=True)
def _reset_state():
    auth._sessions.clear()
    analysis._cache.clear()
    analysis._compute_log.clear()
    labelling._label_cache.clear()
    enrichment._genre_cache.clear()
    # asyncio primitives bind to the first event loop that waits on them;
    # each TestClient request may run on a fresh loop.
    analysis._pipeline_slot = asyncio.Semaphore(1)
    # The shared OpenAI client binds connections to an event loop; never reuse
    # one across tests.
    openai_client.get_client.cache_clear()
    yield


@pytest.fixture
def client():
    return TestClient(app, follow_redirects=False)
