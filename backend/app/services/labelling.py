"""LLM-based sonic archetype labelling.

Takes the cluster summaries produced by the ML pipeline and asks OpenAI to
assign each cluster a creative, evocative name (the "sonic archetype") plus a
two-sentence description that captures its musical personality.

Caching
-------
Labels are cached in memory keyed by a frozenset of the cluster's top genres
(joined as a string).  Genre sets rarely change between analysis runs for the
same user, so the LLM is typically called once per unique genre fingerprint.

Cost estimate (gpt-4o-mini)
---------------------------
~5 clusters × ~50 tokens each ≈ 250 input + 600 output tokens ≈ $0.0003 per
labelling call — essentially free.
"""

import json
import logging

from openai import AsyncOpenAI

from app.core.config import settings

logger = logging.getLogger(__name__)

# In-memory cache: genre_fingerprint → {"label": str, "description": str}
_label_cache: dict[str, dict] = {}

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
    """Stable cache key from a list of genre strings."""
    return "|".join(sorted(g.lower() for g in genres))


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
        fp = _fingerprint(cluster.get("top_genres", []))
        if fp in _label_cache:
            result[cluster["cluster_id"]] = _label_cache[fp]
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

    client = AsyncOpenAI(api_key=settings.openai_api_key)

    response = await client.chat.completions.create(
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
        _label_cache[_fingerprint(c.get("top_genres", []))] = entry

    return result
