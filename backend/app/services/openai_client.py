"""Shared OpenAI client for genre enrichment and archetype labelling.

The SDK defaults (600 s timeout, 2 retries) would let one hung request hold an
analysis for many minutes, so calls fail fast instead: 30 s per attempt and a
single retry.  The client is created on first use (the SDK refuses to build one
without an API key) and then reused, so its HTTP connection pool is shared.
"""

from functools import cache

from openai import AsyncOpenAI

from app.core.config import settings

OPENAI_TIMEOUT = 30      # seconds per attempt
OPENAI_MAX_RETRIES = 1


@cache
def get_client() -> AsyncOpenAI:
    return AsyncOpenAI(
        api_key=settings.openai_api_key,
        timeout=OPENAI_TIMEOUT,
        max_retries=OPENAI_MAX_RETRIES,
    )
