from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from app.api.routes import auth
from app.core.config import settings
from app.core.ttl_store import TTLStore
from app.services import spotify
from tests.helpers import login


def _status_error(status: int, url: str = "https://api.spotify.com/v1/me") -> httpx.HTTPStatusError:
    request = httpx.Request("GET", url)
    response = httpx.Response(status, request=request, text="raw upstream body")
    return httpx.HTTPStatusError(f"HTTP {status}", request=request, response=response)


def _auth_error(response) -> str | None:
    assert response.status_code == 307
    location = response.headers["location"]
    assert location.startswith(settings.frontend_url)
    return parse_qs(urlparse(location).query).get("auth_error", [None])[0]


def _start_login(client) -> str:
    response = client.get("/api/auth/login")
    assert response.status_code == 307
    query = parse_qs(urlparse(response.headers["location"]).query)
    assert query["scope"] == ["user-top-read"]
    return query["state"][0]


@pytest.fixture
def spotify_ok(monkeypatch):
    async def exchange_code(code):
        return {"access_token": "access", "refresh_token": "refresh", "expires_in": 3600}

    async def get_current_user(token):
        return {"id": "user-1", "display_name": "Test User", "email": "x@example.com"}

    monkeypatch.setattr(spotify, "exchange_code", exchange_code)
    monkeypatch.setattr(spotify, "get_current_user", get_current_user)


def test_successful_callback_creates_session(client, spotify_ok):
    state = _start_login(client)
    response = client.get("/api/auth/callback", params={"state": state, "code": "abc"})
    assert response.status_code == 307
    assert response.headers["location"] == f"{settings.frontend_url}/dashboard"
    assert "session_id=" in response.headers["set-cookie"]
    assert "HttpOnly" in response.headers["set-cookie"]

    me = client.get("/api/auth/me")
    assert me.status_code == 200
    # Only the fields the UI needs are kept
    assert me.json() == {"id": "user-1", "display_name": "Test User"}


@pytest.mark.parametrize(
    ("failing", "status", "expected"),
    [
        ("get_current_user", 403, "not_allowlisted"),   # user not on the dev-mode allowlist
        ("exchange_code", 403, "not_allowlisted"),
        ("get_current_user", 500, "spotify_unavailable"),
        ("exchange_code", 400, "spotify_unavailable"),
        ("get_current_user", 429, "spotify_unavailable"),
    ],
)
def test_callback_maps_spotify_errors(client, spotify_ok, monkeypatch, failing, status, expected):
    async def boom(*args):
        raise _status_error(status)

    monkeypatch.setattr(spotify, failing, boom)
    state = _start_login(client)
    response = client.get("/api/auth/callback", params={"state": state, "code": "abc"})
    assert _auth_error(response) == expected
    assert "set-cookie" not in response.headers
    assert len(auth._sessions) == 0


def test_callback_maps_network_errors(client, spotify_ok, monkeypatch):
    async def boom(*args):
        raise httpx.ConnectTimeout("timed out")

    monkeypatch.setattr(spotify, "exchange_code", boom)
    state = _start_login(client)
    response = client.get("/api/auth/callback", params={"state": state, "code": "abc"})
    assert _auth_error(response) == "spotify_unavailable"


def test_state_is_validated_before_error_param(client):
    # Unknown state: the ?error= value must not be reflected
    response = client.get(
        "/api/auth/callback", params={"state": "forged", "error": "access_denied"}
    )
    assert _auth_error(response) == "invalid_state"
    response = client.get("/api/auth/callback", params={"error": "access_denied"})
    assert _auth_error(response) == "invalid_state"


def test_spotify_error_passed_through_with_valid_state(client):
    state = _start_login(client)
    response = client.get("/api/auth/callback", params={"state": state, "error": "access_denied"})
    assert _auth_error(response) == "access_denied"


def test_unexpected_error_values_are_not_reflected(client):
    state = _start_login(client)
    response = client.get(
        "/api/auth/callback", params={"state": state, "error": "<script>alert(1)</script>"}
    )
    assert _auth_error(response) == "spotify_error"


def test_state_is_single_use(client, spotify_ok):
    state = _start_login(client)
    assert client.get("/api/auth/callback", params={"state": state, "code": "a"}).headers[
        "location"
    ].endswith("/dashboard")
    response = client.get("/api/auth/callback", params={"state": state, "code": "a"})
    assert _auth_error(response) == "invalid_state"


def test_missing_code(client):
    state = _start_login(client)
    assert _auth_error(client.get("/api/auth/callback", params={"state": state})) == "missing_code"


def test_pending_state_expires(client, spotify_ok, monkeypatch):
    now = [0.0]
    monkeypatch.setattr(
        auth, "_pending_states",
        TTLStore(ttl=auth.OAUTH_STATE_TTL, max_items=10, clock=lambda: now[0]),
    )
    state = _start_login(client)
    now[0] += auth.OAUTH_STATE_TTL + 1
    response = client.get("/api/auth/callback", params={"state": state, "code": "abc"})
    assert _auth_error(response) == "invalid_state"


def test_session_expires_after_idle_ttl(client, monkeypatch):
    now = [0.0]
    monkeypatch.setattr(
        auth, "_sessions",
        TTLStore(ttl=auth.SESSION_IDLE_TTL, max_items=10, sliding=True, clock=lambda: now[0]),
    )
    login(client)
    now[0] += auth.SESSION_IDLE_TTL - 60
    assert client.get("/api/auth/me").status_code == 200   # activity slides the expiry
    now[0] += auth.SESSION_IDLE_TTL - 60
    assert client.get("/api/auth/me").status_code == 200
    now[0] += auth.SESSION_IDLE_TTL + 1
    assert client.get("/api/auth/me").status_code == 401


def test_session_store_is_capped():
    assert auth._sessions.max_items == auth.MAX_SESSIONS
    assert auth._pending_states.max_items == auth.MAX_PENDING_STATES


def test_logout_is_post_only(client):
    login(client)
    assert client.get("/api/auth/logout").status_code == 405
    response = client.post("/api/auth/logout")
    assert response.status_code == 200
    assert client.get("/api/auth/me").status_code == 401


def test_refresh_failure_ends_session(client, monkeypatch):
    async def refresh(tok):
        raise _status_error(400, "https://accounts.spotify.com/api/token")

    monkeypatch.setattr(spotify, "refresh_token", refresh)
    login(client, expires_in=-10)  # access token already expired
    response = client.get("/api/analysis/clusters")
    assert response.status_code == 401
    assert "raw upstream body" not in response.text
    assert client.get("/api/auth/me").status_code == 401


def test_unused_routes_removed(client):
    login(client)
    assert client.get("/api/data/ingest").status_code == 404
    assert client.get("/api/data/status").status_code == 404


def test_session_expiry_and_eviction_drop_the_analysis_cache(monkeypatch):
    from app.api.routes import analysis

    now = [0.0]
    monkeypatch.setattr(
        auth, "_sessions",
        TTLStore(
            ttl=auth.SESSION_IDLE_TTL, max_items=2, sliding=True, clock=lambda: now[0],
            on_evict=auth._run_logout_hooks,
        ),
    )
    for sid in ("expired", "evicted", "kept"):
        analysis._cache.set(sid, object())

    auth._sessions.set("expired", {})
    now[0] += 10
    auth._sessions.set("evicted", {})
    now[0] += auth.SESSION_IDLE_TTL - 5           # "expired" is now past its idle TTL
    auth._sessions.get("evicted")                 # ...and "evicted" was used recently
    assert auth._sessions.get("expired") is None
    assert analysis._cache.get("expired") is None

    now[0] += 1
    auth._sessions.set("other", {})
    auth._sessions.set("kept", {})                # cap of 2: evicts the idlest ("evicted")
    assert auth._sessions.get("evicted") is None
    assert analysis._cache.get("evicted") is None
    assert analysis._cache.get("kept") is not None


def test_real_session_store_fires_logout_hooks_on_eviction():
    assert auth._sessions._on_evict is auth._run_logout_hooks
