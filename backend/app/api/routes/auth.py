"""Spotify OAuth2 authorization code flow.

Routes
------
GET  /api/auth/login      → sets a short-lived state cookie, redirects to Spotify
GET  /api/auth/callback   → checks state, exchanges code for tokens, sets cookie
GET  /api/auth/me         → returns the logged-in user's Spotify profile
POST /api/auth/logout     → clears the session cookie
"""

import hmac
import logging
import re
import secrets
import time
from collections.abc import Callable

import httpx
from fastapi import APIRouter, Cookie, HTTPException, Response
from fastapi.responses import RedirectResponse

from app.core.config import settings
from app.core.ttl_store import TTLStore
from app.services import spotify

logger = logging.getLogger(__name__)

router = APIRouter()

# ---------------------------------------------------------------------------
# In-memory stores (single Render instance — swap for Redis if this ever scales)
# ---------------------------------------------------------------------------
SESSION_IDLE_TTL = 7 * 24 * 3600  # sessions expire after 7 days without use
MAX_SESSIONS = 1000

# The OAuth state lives in a cookie of the browser that started the login (no
# server-side store), so a callback only succeeds in that same browser.
OAUTH_STATE_COOKIE = "oauth_state"
OAUTH_STATE_COOKIE_PATH = "/api/auth"
OAUTH_STATE_TTL = 10 * 60         # a login must complete within 10 minutes

# Called with the session_id whenever a session ends — logout, a dead Spotify
# token, idle expiry or eviction to make room — so other modules (e.g. the
# analysis cache) can drop per-session state.
_logout_hooks: list[Callable[[str], None]] = []


def _run_logout_hooks(session_id: str, _session: object = None) -> None:
    for hook in _logout_hooks:
        hook(session_id)


# session_id → {
#   "access_token": str,
#   "refresh_token": str,
#   "expires_at": float,   ← unix timestamp when the Spotify token expires
#   "user": {"id": str, "display_name": str | None},
# }
_sessions = TTLStore(
    ttl=SESSION_IDLE_TTL, max_items=MAX_SESSIONS, sliding=True, on_evict=_run_logout_hooks,
)

# Spotify's own ?error= values are short snake_case strings (access_denied…)
_SAFE_ERROR = re.compile(r"[a-z_]{1,40}")


def _cookie_flags() -> dict:
    # Secure (HTTPS only) everywhere but local development
    return {"httponly": True, "samesite": "lax", "secure": not settings.debug}


def _frontend_redirect(path: str = "/", auth_error: str | None = None) -> RedirectResponse:
    url = f"{settings.frontend_url}{path}"
    if auth_error:
        url += f"?auth_error={auth_error}"
    return RedirectResponse(url=url)


def _get_session(session_id: str | None) -> dict:
    """Look up a session or raise 401."""
    session = _sessions.get(session_id)
    if session is None:
        raise HTTPException(status_code=401, detail="Not authenticated")
    return session


def _end_session(session_id: str | None) -> None:
    if not session_id:
        return
    _sessions.pop(session_id)
    _run_logout_hooks(session_id)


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
            _end_session(session_id)
            raise HTTPException(
                status_code=401,
                detail="Session expired and no refresh token available — please log in again",
            )
        try:
            token_data = await spotify.refresh_token(refresh_tok)
        except httpx.HTTPStatusError as exc:
            logger.warning("Spotify token refresh failed: HTTP %s", exc.response.status_code)
            if exc.response.status_code in (400, 401):
                # Refresh token revoked / invalid — the session is dead
                _end_session(session_id)
                raise HTTPException(
                    status_code=401,
                    detail="Your Spotify session expired — please log in again",
                ) from exc
            raise HTTPException(
                status_code=502, detail="Spotify is unavailable right now — please try again shortly"
            ) from exc
        except httpx.HTTPError as exc:
            logger.warning("Spotify token refresh failed: %r", exc)
            raise HTTPException(
                status_code=502, detail="Spotify is unavailable right now — please try again shortly"
            ) from exc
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
    """Redirect user to Spotify's authorization consent page.

    The random ``state`` goes both into the Spotify URL and into a short-lived
    HttpOnly cookie; the callback only accepts a state matching that cookie.
    """
    state = secrets.token_urlsafe(16)
    response = RedirectResponse(spotify.get_authorize_url(state))
    response.set_cookie(
        key=OAUTH_STATE_COOKIE,
        value=state,
        max_age=OAUTH_STATE_TTL,
        path=OAUTH_STATE_COOKIE_PATH,
        **_cookie_flags(),
    )
    return response


def _state_matches(state: str | None, expected: str | None) -> bool:
    if not state or not expected:
        return False
    return hmac.compare_digest(state.encode(), expected.encode())


@router.get("/callback")
async def callback(
    state: str | None = None,
    code: str | None = None,
    error: str | None = None,
    oauth_state: str | None = Cookie(default=None),
):
    """
    Spotify redirects here with either:
      ?code=...&state=...          (success)
      ?error=...&state=...         (user denied / Spotify error)

    1. Verify state against this browser's state cookie (CSRF guard) —
       before trusting anything else in the URL
    2. Exchange code for access + refresh tokens
    3. Fetch user profile
    4. Create a session and set an HttpOnly cookie

    Failures bounce back to the frontend as ``/?auth_error=<code>``.  The
    state cookie is single use and is cleared whatever the outcome.
    """
    response = await _complete_login(state, code, error, oauth_state)
    response.delete_cookie(OAUTH_STATE_COOKIE, path=OAUTH_STATE_COOKIE_PATH, **_cookie_flags())
    return response


async def _complete_login(
    state: str | None, code: str | None, error: str | None, expected_state: str | None,
) -> RedirectResponse:
    # 1. CSRF check: the state cookie expires after OAUTH_STATE_TTL
    if not _state_matches(state, expected_state):
        return _frontend_redirect(auth_error="invalid_state")

    # Spotify-side errors (e.g. user denied access)
    if error:
        return _frontend_redirect(
            auth_error=error if _SAFE_ERROR.fullmatch(error) else "spotify_error"
        )

    if not code:
        return _frontend_redirect(auth_error="missing_code")

    try:
        # 2. Exchange code for tokens
        token_data = await spotify.exchange_code(code)
        access_token = token_data["access_token"]

        # 3. Fetch Spotify profile.  For apps in Spotify's development mode this
        #    returns 403 unless the user is on the app's allowlist.
        profile = await spotify.get_current_user(access_token)
    except httpx.HTTPStatusError as exc:
        status = exc.response.status_code
        logger.warning("Spotify OAuth callback failed: HTTP %s from %s", status, exc.request.url)
        return _frontend_redirect(
            auth_error="not_allowlisted" if status == 403 else "spotify_unavailable"
        )
    except (httpx.HTTPError, KeyError, ValueError) as exc:
        logger.warning("Spotify OAuth callback failed: %r", exc)
        return _frontend_redirect(auth_error="spotify_unavailable")

    # 4. Store session (only the profile fields the UI uses)
    session_id = secrets.token_urlsafe(32)
    _sessions.set(session_id, {
        "access_token": access_token,
        "refresh_token": token_data.get("refresh_token", ""),
        "expires_at": time.time() + token_data.get("expires_in", 3600),
        "user": {"id": profile.get("id"), "display_name": profile.get("display_name")},
    })

    # Set HttpOnly cookie and redirect to the frontend
    response = _frontend_redirect("/dashboard")
    response.set_cookie(key="session_id", value=session_id, **_cookie_flags())
    return response


@router.get("/me")
async def me(session_id: str | None = Cookie(default=None)):
    """Return the authenticated user's Spotify profile."""
    session = _get_session(session_id)
    return session["user"]


@router.post("/logout")
async def logout(
    response: Response,
    session_id: str | None = Cookie(default=None),
):
    """Clear session data and delete the session cookie."""
    _end_session(session_id)
    response.delete_cookie("session_id")
    return {"detail": "Logged out"}
