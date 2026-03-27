"""Data ingestion endpoints.

Routes
------
GET /api/data/ingest   → run full ingest pipeline for the logged-in user
GET /api/data/status   → lightweight check: are we authenticated + have data?
"""

from fastapi import APIRouter, Cookie, HTTPException

from app.api.routes.auth import _get_session, get_valid_token
from app.services.ingest import ingest

router = APIRouter()


@router.get("/ingest")
async def ingest_data(session_id: str | None = Cookie(default=None)):
    """
    Fetch and preprocess the logged-in user's Spotify listening data.

    Automatically refreshes the access token if it has expired.
    Returns the full track list, genre feature matrix, and ingestion stats.
    """
    # get_valid_token handles expiry + refresh transparently
    access_token = await get_valid_token(session_id)

    try:
        result = await ingest(access_token)
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Spotify data fetch failed: {exc}",
        ) from exc

    return result


@router.get("/status")
async def data_status(session_id: str | None = Cookie(default=None)):
    """Quick check: is the user authenticated?"""
    session = _get_session(session_id)
    user = session.get("user", {})
    return {
        "authenticated": True,
        "spotify_id": user.get("id"),
        "display_name": user.get("display_name"),
    }


