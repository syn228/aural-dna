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


def _set_cookie(response, name: str) -> str | None:
    """The Set-Cookie header for ``name``, if the response sets one."""
    for header in response.headers.get_list("set-cookie"):
        if header.startswith(f"{name}="):
            return header
    return None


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
    session_cookie = _set_cookie(response, "session_id")
    assert session_cookie is not None
    assert "HttpOnly" in session_cookie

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
    assert _set_cookie(response, "session_id") is None
    assert len(auth._sessions) == 0


def test_callback_maps_network_errors(client, spotify_ok, monkeypatch):
    async def boom(*args):
        raise httpx.ConnectTimeout("timed out")

    monkeypatch.setattr(spotify, "exchange_code", boom)
    state = _start_login(client)
    response = client.get("/api/auth/callback", params={"state": state, "code": "abc"})
    assert _auth_error(response) == "spotify_unavailable"


def test_state_is_validated_before_error_param(client):
    # No state cookie / unknown state: the ?error= value must not be reflected
    response = client.get(
        "/api/auth/callback", params={"state": "forged", "error": "access_denied"}
    )
    assert _auth_error(response) == "invalid_state"
    response = client.get("/api/auth/callback", params={"error": "access_denied"})
    assert _auth_error(response) == "invalid_state"

    # A login in progress doesn't make a different state acceptable
    _start_login(client)
    response = client.get(
        "/api/auth/callback", params={"state": "forged", "error": "access_denied"}
    )
    assert _auth_error(response) == "invalid_state"


def test_spotify_error_passed_through_with_valid_state(client):
    state = _start_login(client)
    response = client.get("/api/auth/callback", params={"state": state, "error": "access_denied"})
    assert _auth_error(response) == "access_denied"


@pytest.mark.parametrize("error", ["<script>alert(1)</script>", "access_denied\n", "x" * 41])
def test_unexpected_error_values_are_not_reflected(client, error):
    state = _start_login(client)
    response = client.get("/api/auth/callback", params={"state": state, "error": error})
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


def test_login_sets_short_lived_state_cookie(client):
    response = client.get("/api/auth/login")
    state = parse_qs(urlparse(response.headers["location"]).query)["state"][0]
    cookie = _set_cookie(response, auth.OAUTH_STATE_COOKIE)
    assert cookie.startswith(f"{auth.OAUTH_STATE_COOKIE}={state};")
    assert f"Max-Age={auth.OAUTH_STATE_TTL}" in cookie
    assert auth.OAUTH_STATE_TTL == 600
    assert "HttpOnly" in cookie
    assert "SameSite=lax" in cookie
    assert "Path=/api/auth" in cookie


def test_callback_requires_the_browsers_state_cookie(client, spotify_ok):
    # e.g. the login was started in another browser, or the cookie expired
    state = _start_login(client)
    client.cookies.clear()
    response = client.get("/api/auth/callback", params={"state": state, "code": "abc"})
    assert _auth_error(response) == "invalid_state"
    assert len(auth._sessions) == 0


@pytest.mark.parametrize("params", [{"code": "abc"}, {"error": "access_denied"}, {}])
def test_callback_always_clears_state_cookie(client, spotify_ok, params):
    state = _start_login(client)
    response = client.get("/api/auth/callback", params={"state": state, **params})
    cleared = _set_cookie(response, auth.OAUTH_STATE_COOKIE)
    assert cleared is not None
    assert "Max-Age=0" in cleared
    assert "Path=/api/auth" in cleared
    assert auth.OAUTH_STATE_COOKIE not in client.cookies


def test_production_cookies_are_secure(spotify_ok, monkeypatch):
    from fastapi.testclient import TestClient

    from app.main import app

    monkeypatch.setattr(settings, "debug", False)
    client = TestClient(app, base_url="https://testserver", follow_redirects=False)

    login = client.get("/api/auth/login")
    state_cookie = _set_cookie(login, auth.OAUTH_STATE_COOKIE)
    for flag in ("Secure", "HttpOnly", "SameSite=lax"):
        assert flag in state_cookie

    state = parse_qs(urlparse(login.headers["location"]).query)["state"][0]
    response = client.get("/api/auth/callback", params={"state": state, "code": "abc"})
    assert response.headers["location"].endswith("/dashboard")
    session_cookie = _set_cookie(response, "session_id")
    for flag in ("Secure", "HttpOnly", "SameSite=lax"):
        assert flag in session_cookie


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
