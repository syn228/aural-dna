"""Test helpers: synthetic libraries and logged-in clients."""

import random
import time

from fastapi.testclient import TestClient

from app.api.routes import auth
from app.services.ingest import build_features

GENRE_FAMILIES = {
    "rock": ["indie rock", "alternative rock", "garage rock", "post-punk"],
    "rap": ["hip hop", "rap", "conscious hip hop", "trap"],
    "electronic": ["house", "techno", "electronica", "synthwave"],
    "jazz": ["jazz", "bebop", "hard bop", "cool jazz"],
}


def make_library(n_tracks: int = 60, seed: int = 0) -> dict:
    """A small synthetic library shaped like ``ingest()``'s return value."""
    rng = random.Random(seed)
    families = list(GENRE_FAMILIES.values())
    tracks = []
    for i in range(n_tracks):
        genres = rng.sample(families[i % len(families)], 3)
        tracks.append({
            "track_id": f"t{i}",
            "track_name": f"Track {i}",
            "artist_name": f"Artist {i % 20}",
            "album_art_url": None,
            "spotify_url": None,
            "genres": genres,
            "time_ranges": rng.sample(["short_term", "medium_term", "long_term"], rng.randint(1, 3)),
        })
    features, cols = build_features(tracks)
    return {
        "tracks": tracks,
        "features": features,
        "feature_cols": cols,
        "total_fetched": n_tracks + 10,
        "total_after_dedup": n_tracks + 2,
        "total_after_drop": n_tracks,
    }


def login(client: TestClient, session_id: str = "sess-1", *, expires_in: float = 3600) -> str:
    """Create a session directly in the store and attach its cookie."""
    auth._sessions.set(session_id, {
        "access_token": "access",
        "refresh_token": "refresh",
        "expires_at": time.time() + expires_in,
        "user": {"id": "user-1", "display_name": "Test User"},
    })
    client.cookies.set("session_id", session_id)
    return session_id
