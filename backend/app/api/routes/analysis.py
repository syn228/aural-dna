"""Analysis endpoints — runs the ML pipeline on the user's Spotify data.

Routes
------
GET /api/analysis/clusters              → run ingest + ML + LLM labels, return archetypes
GET /api/analysis/clusters?n_clusters=  → override the number of clusters
GET /api/analysis/clusters?label=false  → skip LLM labelling (faster, no OpenAI cost)

Caching
-------
The first request for a session fetches the user's Spotify data, enriches it
with genres and runs PCA + UMAP once plus KMeans for every archetype count in
3..8 (UMAP does not depend on k).  That result is cached per session for
``ANALYSIS_TTL``; later requests — including archetype-count changes — are
served from memory without touching Spotify or re-running UMAP.  LLM labels are
fetched lazily for the requested k only, outside the per-session lock (and are
also cached per set of tracks in ``labelling``).
"""

import asyncio
import logging
import time
import weakref
from dataclasses import dataclass, field

import httpx
from fastapi import APIRouter, Cookie, HTTPException, Query
from starlette.concurrency import run_in_threadpool

from app.api.routes import auth
from app.api.routes.auth import _get_session, get_valid_token
from app.core.ttl_store import TTLStore
from app.ml import pipeline
from app.services.ingest import ingest
from app.services.labelling import label_clusters

logger = logging.getLogger(__name__)

router = APIRouter()

ANALYSIS_TTL = 30 * 60          # cached analysis per session lives 30 minutes
MAX_CACHED_ANALYSES = 20
RATE_LIMIT_COMPUTES = 3         # fresh (uncached) analyses per session…
RATE_LIMIT_WINDOW = 60          # …per this many seconds; cache hits are free

_clock = time.monotonic


@dataclass
class _Analysis:
    result: pipeline.PipelineResult
    ingest_stats: dict
    # k → {cluster_id: {"label", "description"}} for successfully labelled k's
    labels: dict[int, dict[int, dict]] = field(default_factory=dict)


_cache = TTLStore(ttl=ANALYSIS_TTL, max_items=MAX_CACHED_ANALYSES)
_compute_log = TTLStore(ttl=RATE_LIMIT_WINDOW, max_items=auth.MAX_SESSIONS)
_session_locks: "weakref.WeakValueDictionary[str, asyncio.Lock]" = weakref.WeakValueDictionary()
# One CPU-bound pipeline run at a time: the free instance has 0.1 CPU / 512MB
_pipeline_slot = asyncio.Semaphore(1)


def _forget_session(session_id: str) -> None:
    _cache.pop(session_id)
    _compute_log.pop(session_id)


auth._logout_hooks.append(_forget_session)


def _session_lock(session_id: str) -> asyncio.Lock:
    lock = _session_locks.get(session_id)
    if lock is None:
        lock = asyncio.Lock()
        _session_locks[session_id] = lock
    return lock


def _check_rate_limit(session_id: str) -> None:
    """Allow RATE_LIMIT_COMPUTES fresh analyses per RATE_LIMIT_WINDOW seconds."""
    now = _clock()
    recent = [t for t in _compute_log.get(session_id, []) if now - t < RATE_LIMIT_WINDOW]
    if len(recent) >= RATE_LIMIT_COMPUTES:
        retry_after = int(RATE_LIMIT_WINDOW - (now - recent[0])) + 1
        raise HTTPException(
            status_code=429,
            detail="Too many fresh analyses — please wait a minute and try again.",
            headers={"Retry-After": str(retry_after)},
        )
    recent.append(now)
    _compute_log.set(session_id, recent)


def _spotify_error(exc: httpx.HTTPStatusError, session_id: str) -> HTTPException:
    status = exc.response.status_code
    logger.warning("Spotify request failed during ingest: HTTP %s", status)
    if status == 401:
        auth._end_session(session_id)
        return HTTPException(401, "Your Spotify session expired — please log in again.")
    if status == 403:
        return HTTPException(
            403,
            "Spotify refused access to this account's listening data. This live demo "
            "only works for Spotify accounts the owner has allowlisted — try the "
            "sample profile instead.",
        )
    if status == 429:
        return HTTPException(503, "Spotify is rate-limiting requests — please try again in a minute.")
    return HTTPException(502, "Couldn't fetch your Spotify data — please try again shortly.")


async def _compute(session_id: str) -> _Analysis:
    """Fetch + enrich the user's tracks, then run PCA/UMAP once and KMeans for all k."""
    _check_rate_limit(session_id)
    access_token = await get_valid_token(session_id)

    # --- Ingest (3 Spotify calls in parallel, then one OpenAI call) ---
    try:
        data = await ingest(access_token)
    except httpx.HTTPStatusError as exc:
        raise _spotify_error(exc, session_id) from exc
    except httpx.HTTPError as exc:
        logger.warning("Spotify request failed during ingest: %r", exc)
        raise HTTPException(502, "Couldn't reach Spotify — please try again shortly.") from exc
    except Exception as exc:
        logger.exception("Ingest failed")
        raise HTTPException(502, "Genre tagging failed — please try again shortly.") from exc

    if not data["tracks"]:
        raise HTTPException(
            status_code=422,
            detail="No tracks with genre data found — try re-authenticating with Spotify.",
        )

    # --- ML pipeline (CPU-bound → worker thread, one at a time) ---
    try:
        async with _pipeline_slot:
            result = await run_in_threadpool(
                pipeline.run_pipeline_all_k,
                data["features"],
                data["feature_cols"],
                data["tracks"],
            )
    except Exception as exc:
        logger.exception("ML pipeline failed")
        raise HTTPException(500, "Analysis failed — please try again.") from exc

    return _Analysis(
        result=result,
        ingest_stats={
            "total_fetched":     data["total_fetched"],
            "total_after_dedup": data["total_after_dedup"],
            "total_after_drop":  data["total_after_drop"],
        },
    )


async def _labels_for(analysis: _Analysis, k: int, clusters: list[dict]) -> dict[int, dict]:
    """LLM labels for one k; cached on success, generic fallback on failure."""
    if k in analysis.labels:
        return analysis.labels[k]
    try:
        labels = await label_clusters(clusters)
    except Exception:
        # Labelling failure is non-fatal — degrade gracefully, retry next time
        logger.warning("Archetype labelling failed", exc_info=True)
        return {
            c["cluster_id"]: {"label": f"Sonic Archetype {c['cluster_id']}", "description": ""}
            for c in clusters
        }
    analysis.labels[k] = labels
    return labels


@router.get("/clusters")
async def get_clusters(
    session_id: str | None = Cookie(default=None),
    n_clusters: int = Query(default=5, ge=2, le=12, description="Number of sonic archetypes"),
    label: bool = Query(default=True, description="Generate LLM archetype names and descriptions"),
):
    """
    Full pipeline: ingest → PCA → KMeans → UMAP → LLM labelling.

    Returns cluster assignments, dominant genres per cluster, 2D scatter-plot
    coordinates, per-cluster track lists, and (by default) a creative archetype
    name + description for each cluster.

    The first call per session does all the work (Spotify + OpenAI + ML) for
    every archetype count; later calls within ANALYSIS_TTL are served from the
    per-session cache.
    """
    _get_session(session_id)  # 401 before doing anything else

    # Serialise requests per session so concurrent calls never duplicate work
    async with _session_lock(session_id):
        analysis = _cache.get(session_id)
        if analysis is None:
            analysis = await _compute(session_id)
            # The user may have logged out (or the session expired) while we
            # were computing: don't resurrect per-session data for a dead session.
            _get_session(session_id)
            _cache.set(session_id, analysis)

        result = analysis.result
        k = result.effective_k(n_clusters)
        if k not in result.labels_by_k:
            # Outside the precomputed 3..8 range: KMeans only, no UMAP
            await run_in_threadpool(result.ensure_k, k)

        body = result.for_k(k)

    # LLM labelling runs outside the session lock: an OpenAI call can take up to
    # a minute, and other requests for this session (e.g. another archetype
    # count) shouldn't queue behind it.  ``body`` is a fresh copy; concurrent
    # requests for the same k may both call the LLM, which is harmless.
    if label:
        labels = await _labels_for(analysis, k, body["clusters"])
        for cluster in body["clusters"]:
            cid = cluster["cluster_id"]
            cluster["label"]       = labels[cid]["label"]
            cluster["description"] = labels[cid]["description"]

    # Still logged in after any await above (pipeline, KMeans or LLM call)?
    _get_session(session_id)

    # Surface ingest stats alongside the ML output
    body["ingest"] = dict(analysis.ingest_stats)
    return body
