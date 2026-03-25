"""Spotify Web API client.

Covers the full auth + data-fetch surface:
- OAuth URL builder
- Token exchange and refresh
- User profile
- Top tracks (short / medium / long term)
- Artist genre data (replaces deprecated /audio-features for new apps)
- Recently played tracks
"""

from urllib.parse import urlencode

import httpx

from app.core.config import settings

SPOTIFY_AUTH_URL = "https://accounts.spotify.com/authorize"
SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token"
SPOTIFY_API_BASE = "https://api.spotify.com/v1"

# Scopes needed for listening history + audio features
SCOPES = " ".join([
    "user-read-recently-played",
    "user-top-read",
    "user-read-private",
    "user-read-email",
])


# ---------------------------------------------------------------------------
# Auth helpers
# ---------------------------------------------------------------------------

def get_authorize_url(state: str) -> str:
    """Build the Spotify authorization redirect URL."""
    params = urlencode({
        "client_id": settings.spotify_client_id,
        "response_type": "code",
        "redirect_uri": settings.spotify_redirect_uri,
        "scope": SCOPES,
        "state": state,
    })
    return f"{SPOTIFY_AUTH_URL}?{params}"


async def exchange_code(code: str) -> dict:
    """Exchange an authorization code for access + refresh tokens."""
    async with httpx.AsyncClient() as client:
        resp = await client.post(
            SPOTIFY_TOKEN_URL,
            data={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": settings.spotify_redirect_uri,
            },
            auth=(settings.spotify_client_id, settings.spotify_client_secret),
        )
        resp.raise_for_status()
        return resp.json()


async def refresh_token(refresh_tok: str) -> dict:
    """Use a refresh token to obtain a new access token."""
    async with httpx.AsyncClient() as client:
        resp = await client.post(
            SPOTIFY_TOKEN_URL,
            data={
                "grant_type": "refresh_token",
                "refresh_token": refresh_tok,
            },
            auth=(settings.spotify_client_id, settings.spotify_client_secret),
        )
        resp.raise_for_status()
        return resp.json()


# ---------------------------------------------------------------------------
# API helpers (all require a valid access_token)
# ---------------------------------------------------------------------------

def _auth_headers(access_token: str) -> dict:
    return {"Authorization": f"Bearer {access_token}"}


async def get_current_user(access_token: str) -> dict:
    """Fetch the authenticated user's Spotify profile."""
    async with httpx.AsyncClient() as client:
        resp = await client.get(
            f"{SPOTIFY_API_BASE}/me",
            headers=_auth_headers(access_token),
        )
        resp.raise_for_status()
        return resp.json()


async def get_top_tracks(
    access_token: str,
    time_range: str = "medium_term",  # short_term | medium_term | long_term
    limit: int = 50,
) -> list[dict]:
    """Fetch the user's top tracks for a given time range.

    time_range values:
        short_term  ≈ last 4 weeks
        medium_term ≈ last 6 months  (default)
        long_term   ≈ all time
    """
    async with httpx.AsyncClient() as client:
        resp = await client.get(
            f"{SPOTIFY_API_BASE}/me/top/tracks",
            headers=_auth_headers(access_token),
            params={"time_range": time_range, "limit": limit},
        )
        resp.raise_for_status()
        return resp.json().get("items", [])


async def get_top_tracks_all_ranges(access_token: str) -> dict[str, list[dict]]:
    """Fetch top tracks across all three time ranges in parallel."""
    import asyncio

    short, medium, long_ = await asyncio.gather(
        get_top_tracks(access_token, "short_term"),
        get_top_tracks(access_token, "medium_term"),
        get_top_tracks(access_token, "long_term"),
    )
    return {"short_term": short, "medium_term": medium, "long_term": long_}


async def get_top_artists(
    access_token: str,
    time_range: str = "medium_term",
    limit: int = 50,
) -> list[dict]:
    """Fetch the user's top artists for a given time range.

    Returns full artist objects including genres — this is a personal data
    endpoint (/me/top/artists) and is not subject to the Nov 2024 restrictions
    that blocked the batch /v1/artists endpoint for new apps.

    time_range values:
        short_term  ≈ last 4 weeks
        medium_term ≈ last 6 months  (default)
        long_term   ≈ all time
    """
    async with httpx.AsyncClient() as client:
        resp = await client.get(
            f"{SPOTIFY_API_BASE}/me/top/artists",
            headers=_auth_headers(access_token),
            params={"time_range": time_range, "limit": limit},
        )
        resp.raise_for_status()
        return resp.json().get("items", [])


async def get_top_artists_all_ranges(access_token: str) -> dict[str, list[dict]]:
    """Fetch top artists across all three time ranges in parallel."""
    import asyncio

    short, medium, long_ = await asyncio.gather(
        get_top_artists(access_token, "short_term"),
        get_top_artists(access_token, "medium_term"),
        get_top_artists(access_token, "long_term"),
    )
    return {"short_term": short, "medium_term": medium, "long_term": long_}


async def get_recently_played(
    access_token: str,
    limit: int = 50,
) -> list[dict]:
    """Fetch the user's 50 most recently played tracks."""
    async with httpx.AsyncClient() as client:
        resp = await client.get(
            f"{SPOTIFY_API_BASE}/me/player/recently-played",
            headers=_auth_headers(access_token),
            params={"limit": limit},
        )
        resp.raise_for_status()
        return resp.json().get("items", [])
