"""LLM-based artist genre enrichment.

Uses OpenAI to generate genre and style descriptors for a list of artist
names, working around Spotify's Nov 2024 API restrictions that stripped
genre data from artist objects for new apps.

Caching
-------
Results are cached in memory (artist_name → genres) in a bounded LRU shared by
all users — an artist's genres are not personal data. Since a user's top
artists barely change week to week, the LLM is typically called once per
unique artist.

Cost estimate (gpt-4o-mini)
----------------------------
~70 artists ≈ 400 input + 1,400 output tokens ≈ $0.001 per ingest call.
"""

import json
import logging

from app.core.config import settings
from app.core.lru_cache import LRUCache
from app.services import openai_client

logger = logging.getLogger(__name__)

MAX_CACHED_ARTISTS = 5000

# In-memory cache: artist_name (lowercased) → [genre strings]
_genre_cache = LRUCache(max_items=MAX_CACHED_ARTISTS)

_SYSTEM_PROMPT = """\
You are a music genre expert. Given a list of music artist names, return a \
JSON object mapping each artist name exactly as given to an array of 3-5 \
concise genre and style descriptors (e.g. "indie rock", "synth pop", \
"jazz fusion"). Use lowercase, specific genre names. If an artist is \
completely unknown to you, return an empty array for them.\
"""


async def enrich_artists(artist_names: list[str]) -> dict[str, list[str]]:
    """
    Return a mapping of artist_name → [genre strings] for every name given.

    Artists already in the cache are returned immediately without an API call.
    Uncached artists are batched into a single OpenAI request.
    """
    if not artist_names:
        return {}

    # Split into cached vs uncached
    result: dict[str, list[str]] = {}
    uncached: list[str] = []

    for name in artist_names:
        cached = _genre_cache.get(name.lower())
        if cached is not None:
            result[name] = cached
        else:
            uncached.append(name)

    if not uncached:
        logger.info("All %d artists served from genre cache", len(result))
        return result

    logger.info(
        "Fetching genres for %d artists via OpenAI (%d cached)",
        len(uncached), len(result),
    )

    user_message = (
        "Return genres for these artists as a JSON object:\n"
        + json.dumps(uncached)
    )

    response = await openai_client.get_client().chat.completions.create(
        model=settings.openai_model,
        response_format={"type": "json_object"},
        messages=[
            {"role": "system", "content": _SYSTEM_PROMPT},
            {"role": "user", "content": user_message},
        ],
        temperature=0.2,  # low temp for consistent, factual genre labels
    )

    raw = response.choices[0].message.content or "{}"

    try:
        parsed: dict = json.loads(raw)
    except json.JSONDecodeError:
        logger.warning("OpenAI returned invalid JSON; falling back to empty genres")
        parsed = {}

    # Merge into result and populate cache
    for name in uncached:
        genres = parsed.get(name, [])
        if not isinstance(genres, list):
            genres = []
        # Normalise to lowercase strings
        genres = [str(g).lower().strip() for g in genres if g]
        result[name] = genres
        _genre_cache.set(name.lower(), genres)

    logger.info(
        "OpenAI enrichment complete — usage: %s",
        response.usage,
    )

    return result
