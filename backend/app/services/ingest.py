"""Data ingestion and preprocessing service.

Pipeline
--------
1. Fetch top tracks across all three Spotify time ranges
2. Deduplicate — one row per track, tag which time ranges it appeared in
3. Collect unique artist names and enrich with LLM-generated genre tags
4. Multi-hot encode each track's artist genres → binary feature vector
5. Return a clean dict ready to serialize as JSON or hand off to the ML layer

Note: popularity is excluded from the feature matrix — Spotify returns 0
for all tracks on new apps, making it a useless constant column.
"""

import logging

from app.services.enrichment import enrich_artists
from app.services.spotify import get_top_tracks_all_ranges

logger = logging.getLogger(__name__)


async def ingest(access_token: str) -> dict:
    """
    Full ingest pipeline for one user session.

    Returns
    -------
    {
        "tracks":             [ { track metadata + genres }, ... ],
        "features":           [ [f1, f2, ...], ... ],  # aligned with tracks
        "feature_cols":       [ "genre:indie rock", ... ],
        "total_fetched":      int,
        "total_after_dedup":  int,
        "total_after_drop":   int,
    }
    """
    # 1. Fetch top tracks across all three time ranges
    logger.info("Fetching top tracks...")
    track_ranges = await get_top_tracks_all_ranges(access_token)

    # 2. Deduplicate, preserving time-range tags
    seen: dict[str, dict] = {}
    range_tags: dict[str, list[str]] = {}

    for time_range, tracks in track_ranges.items():
        for track in tracks:
            tid = track["id"]
            if tid not in seen:
                seen[tid] = track
                range_tags[tid] = []
            range_tags[tid].append(time_range)

    unique_tracks = list(seen.values())
    total_fetched = sum(len(v) for v in track_ranges.values())
    total_after_dedup = len(unique_tracks)
    logger.info("%d tracks fetched, %d unique", total_fetched, total_after_dedup)

    # 3. Collect unique artist names and enrich with LLM genres
    artist_names: list[str] = []
    seen_names: set[str] = set()
    for track in unique_tracks:
        name = track["artists"][0]["name"] if track.get("artists") else None
        if name and name not in seen_names:
            artist_names.append(name)
            seen_names.add(name)

    artist_genre_map = await enrich_artists(artist_names)
    logger.info("Genre enrichment complete for %d artists", len(artist_genre_map))

    # 4. Build rows — drop tracks with no genre data
    rows = []
    for track in unique_tracks:
        artist = track["artists"][0] if track.get("artists") else {}
        artist_name = artist.get("name", "Unknown")
        genres = artist_genre_map.get(artist_name, [])

        # Pick the medium-size album image (~300px) if available, fall back to any size
        images = track.get("album", {}).get("images", [])
        album_art_url = None
        if images:
            # Spotify images are ordered largest→smallest; index 1 is ~300px (medium)
            album_art_url = images[1]["url"] if len(images) > 1 else images[0]["url"]

        rows.append({
            "track_id":      track["id"],
            "track_name":    track["name"],
            "artist_name":   artist_name,
            "artist_id":     artist.get("id", ""),
            "album_name":    track.get("album", {}).get("name", "Unknown"),
            "album_art_url": album_art_url,
            "spotify_url":   track.get("external_urls", {}).get("spotify"),
            "popularity":    track.get("popularity", 0),
            "time_ranges":   range_tags[track["id"]],
            "genres":        genres,
        })

    rows_with_genres = [r for r in rows if r["genres"]]
    dropped = len(rows) - len(rows_with_genres)
    total_after_drop = len(rows_with_genres)

    if dropped:
        logger.warning("Dropped %d tracks with no genre data", dropped)

    # 5-6. Genre vocabulary + multi-hot feature matrix
    feature_matrix, feature_cols = build_features(rows_with_genres)

    return {
        "tracks": rows_with_genres,
        "features": feature_matrix,
        "feature_cols": feature_cols,
        "total_fetched": total_fetched,
        "total_after_dedup": total_after_dedup,
        "total_after_drop": total_after_drop,
    }


def build_features(rows: list[dict]) -> tuple[list[list[float]], list[str]]:
    """
    Multi-hot encode each row's ``genres`` against a sorted genre vocabulary.

    Returns ``(feature_matrix, feature_cols)`` where ``feature_cols`` are
    ``"genre:<name>"`` labels in stable (sorted) column order.
    """
    if not rows:
        return [], []

    # Build genre vocabulary (sorted for stable column ordering)
    all_genres: set[str] = set()
    for row in rows:
        all_genres.update(row["genres"])
    genre_vocab = sorted(all_genres)
    genre_index = {g: i for i, g in enumerate(genre_vocab)}
    logger.info("Genre vocabulary: %d unique genres", len(genre_vocab))

    # Binary multi-hot feature matrix
    feature_matrix: list[list[float]] = []
    for row in rows:
        vec = [0.0] * len(genre_vocab)
        for g in row["genres"]:
            if g in genre_index:
                vec[genre_index[g]] = 1.0
        feature_matrix.append(vec)

    return feature_matrix, [f"genre:{g}" for g in genre_vocab]
