"""LLM-based sonic archetype labelling.

Takes the cluster summaries produced by the ML pipeline and asks OpenAI to
assign each cluster a creative, evocative name (the "sonic archetype") plus a
two-sentence description that captures its musical personality.

Caching
-------
Labels are cached in a bounded in-memory LRU keyed by the cluster's genre
fingerprint *and* a hash of its track ids.  Descriptions are written from the
cluster's sample track names, i.e. from one user's library, so a cached label
is only reused for the same set of tracks (in practice the same library, e.g.
after the per-session analysis cache expires) and never shown to another user
whose cluster merely shares its top genres.

Cost estimate (gpt-4o-mini)
---------------------------
~5 clusters × ~50 tokens each ≈ 250 input + 600 output tokens ≈ $0.0003 per
labelling call — essentially free.
"""

import hashlib
import json
import logging

from app.core.config import settings
from app.core.lru_cache import LRUCache
from app.services import openai_client

logger = logging.getLogger(__name__)

MAX_CACHED_LABELS = 2000

# In-memory cache: _cache_key(cluster) → {"label": str, "description": str}
_label_cache = LRUCache(max_items=MAX_CACHED_LABELS)

_SYSTEM_PROMPT = """\
You are a music critic and cultural analyst with a gift for evocative language.
Given a list of sonic clusters — each described by its dominant genres and a
sample of artist/track names — return a JSON object where each key is the
cluster_id (as a string) and the value is an object with two fields:

  "label"       : a short, punchy archetype name (3-5 words, title case).
                  Be creative — avoid generic terms like "Alternative" or
                  "Hip-Hop Fan".  Examples: "Neon Underground Rebel",
                  "Velvet Introspection Hour", "Concrete Poet", "Voltage Dreamer".
  "description" : exactly two sentences describing the musical personality and
                  emotional world of this cluster.  Write in second person
                  ("You gravitate toward...").

Return ONLY the JSON object — no markdown, no extra keys.\
"""


def _fingerprint(genres: list[str]) -> str:
    """Stable key from a list of genre strings."""
    return "|".join(sorted(g.lower() for g in genres))


def _cache_key(cluster: dict) -> str:
    """Genre fingerprint + hash of the cluster's track ids (order-independent)."""
    track_ids = sorted(str(t.get("track_id")) for t in cluster.get("tracks", []))
    digest = hashlib.sha256("\n".join(track_ids).encode()).hexdigest()[:32]
    return f"{_fingerprint(cluster.get('top_genres', []))}#{digest}"


async def label_clusters(clusters: list[dict]) -> dict[int, dict]:
    """
    Return a mapping of cluster_id → {"label": str, "description": str}.

    Clusters already in the cache are returned without an API call.
    Remaining clusters are batched into a single OpenAI request.

    Parameters
    ----------
    clusters : list of cluster dicts as returned by run_pipeline, each with
               at least ``cluster_id``, ``top_genres``, and ``tracks``.
    """
    if not clusters:
        return {}

    result: dict[int, dict] = {}
    uncached_clusters: list[dict] = []

    for cluster in clusters:
        cached = _label_cache.get(_cache_key(cluster))
        if cached is not None:
            result[cluster["cluster_id"]] = cached
            logger.debug("Cluster %d label served from cache", cluster["cluster_id"])
        else:
            uncached_clusters.append(cluster)

    if not uncached_clusters:
        logger.info("All %d cluster labels served from cache", len(result))
        return result

    logger.info(
        "Fetching archetype labels for %d clusters via OpenAI (%d cached)",
        len(uncached_clusters),
        len(result),
    )

    # Build a compact, token-efficient representation for each cluster
    cluster_summaries = {}
    for c in uncached_clusters:
        # Sample up to 8 track names to give the model flavour without blowing tokens
        sample_tracks = [
            f"{t['track_name']} — {t['artist_name']}"
            for t in c.get("tracks", [])[:8]
        ]
        cluster_summaries[str(c["cluster_id"])] = {
            "top_genres": c.get("top_genres", []),
            "sample_tracks": sample_tracks,
            "track_count": c.get("track_count", 0),
        }

    user_message = (
        "Label the following sonic clusters:\n"
        + json.dumps(cluster_summaries, indent=2)
    )

    response = await openai_client.get_client().chat.completions.create(
        model=settings.openai_model,
        response_format={"type": "json_object"},
        messages=[
            {"role": "system", "content": _SYSTEM_PROMPT},
            {"role": "user", "content": user_message},
        ],
        temperature=0.7,  # higher temp for more creative labels
    )

    raw = response.choices[0].message.content or "{}"

    try:
        parsed: dict = json.loads(raw)
    except json.JSONDecodeError:
        logger.warning("OpenAI returned invalid JSON for cluster labels; using defaults")
        parsed = {}

    logger.info(
        "OpenAI archetype labelling complete — usage: %s",
        response.usage,
    )

    # Merge into result and populate cache
    for c in uncached_clusters:
        cid = c["cluster_id"]
        label_data = parsed.get(str(cid), {})

        # Validate / provide safe defaults
        label = label_data.get("label") if isinstance(label_data, dict) else None
        description = label_data.get("description") if isinstance(label_data, dict) else None

        if not isinstance(label, str) or not label.strip():
            label = f"Sonic Archetype {cid}"
        if not isinstance(description, str) or not description.strip():
            description = (
                f"A distinctive cluster built around {', '.join(c.get('top_genres', [])[:3])}. "
                "This archetype reflects a consistent and recognisable corner of your musical taste."
            )

        entry = {"label": label.strip(), "description": description.strip()}
        result[cid] = entry
        _label_cache.set(_cache_key(c), entry)

    return result
