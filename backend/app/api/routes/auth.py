"""Spotify OAuth2 authorization code flow.

Routes
------
GET /api/auth/login      → redirects to Spotify's consent screen
GET /api/auth/callback   → receives code, exchanges for tokens, sets cookie
GET /api/auth/me         → returns the logged-in user's Spotify profile
GET /api/auth/logout     → clears the session cookie
"""

import secrets
import time

from fastapi import APIRouter, Cookie, HTTPException, Response
from fastapi.responses import RedirectResponse

from app.core.config import settings
from app.services import spotify

router = APIRouter()

# ---------------------------------------------------------------------------
# In-memory session store (Phase 2 dev only — swap for Redis in production)
# ---------------------------------------------------------------------------
_pending_states: set[str] = set()

# sessions: session_id → {
#   "access_token": str,
#   "refresh_token": str,
#   "expires_at": float,   ← unix timestamp when token expires
#   "user": dict,
# }
_sessions: dict[str, dict] = {}


def _get_session(session_id: str | None) -> dict:
    """Look up a session or raise 401."""
    if not session_id or session_id not in _sessions:
        raise HTTPException(status_code=401, detail="Not authenticated")
    return _sessions[session_id]


async def get_valid_token(session_id: str | None) -> str:
    """
    Return a valid access token for the session, refreshing it first if it
    has expired or is within 60 seconds of expiry.
    """
    session = _get_session(session_id)

    # Refresh if expired or expiring soon
    if time.time() >= session.get("expires_at", 0) - 60:
        refresh_tok = session.get("refresh_token", "")
        if not refresh_tok:
            raise HTTPException(
                status_code=401,
                detail="Session expired and no refresh token available — please log in again",
            )
        token_data = await spotify.refresh_token(refresh_tok)
        session["access_token"] = token_data["access_token"]
        session["expires_at"] = time.time() + token_data.get("expires_in", 3600)
        # Spotify may issue a new refresh token
        if "refresh_token" in token_data:
            session["refresh_token"] = token_data["refresh_token"]

    return session["access_token"]


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@router.get("/login")
async def login():
    """Redirect user to Spotify's authorization consent page."""
    state = secrets.token_urlsafe(16)
    _pending_states.add(state)
    url = spotify.get_authorize_url(state)
    return RedirectResponse(url)


@router.get("/callback")
async def callback(
    state: str,
    response: Response,
    code: str | None = None,
    error: str | None = None,
):
    """
    Spotify redirects here with either:
      ?code=...&state=...          (success)
      ?error=...&state=...         (user denied / Spotify error)

    1. Verify state (CSRF guard)
    2. Exchange code for access + refresh tokens
    3. Fetch user profile
    4. Create a session and set an HttpOnly cookie
    """
    # Handle Spotify-side errors (e.g. user denied access, redirect URI mismatch)
    if error:
        return RedirectResponse(
            url=f"{settings.frontend_url}/?auth_error={error}"
        )

    if not code:
        return RedirectResponse(
            url=f"{settings.frontend_url}/?auth_error=missing_code"
        )

    # 1. CSRF check
    if state not in _pending_states:
        raise HTTPException(status_code=400, detail="Invalid OAuth state")
    _pending_states.discard(state)

    # 2. Exchange code for tokens
    token_data = await spotify.exchange_code(code)
    access_token = token_data["access_token"]
    refresh_token = token_data.get("refresh_token", "")
    expires_in = token_data.get("expires_in", 3600)

    # 3. Fetch Spotify profile
    user = await spotify.get_current_user(access_token)

    # 4. Store session with expiry timestamp
    session_id = secrets.token_urlsafe(32)
    _sessions[session_id] = {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "expires_at": time.time() + expires_in,
        "user": user,
    }

    # Set HttpOnly cookie and redirect to the frontend
    response = RedirectResponse(url=f"{settings.frontend_url}/dashboard")
    response.set_cookie(
        key="session_id",
        value=session_id,
        httponly=True,
        samesite="lax",
        secure=not settings.debug,  # HTTPS only in production
    )
    return response


@router.get("/me")
async def me(session_id: str | None = Cookie(default=None)):
    """Return the authenticated user's Spotify profile."""
    session = _get_session(session_id)
    return session["user"]


@router.get("/logout")
async def logout(
    response: Response,
    session_id: str | None = Cookie(default=None),
):
    """Clear session data and delete the session cookie."""
    if session_id and session_id in _sessions:
        del _sessions[session_id]
    response.delete_cookie("session_id")
    return {"detail": "Logged out"}
