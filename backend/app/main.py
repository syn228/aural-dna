"""FastAPI application factory for Aural DNA."""

import contextlib
import logging
import os
import tempfile
import threading
import time
from contextlib import asynccontextmanager

# numba (used by umap-learn) reads this at import time; caching compiled
# kernels on disk lets a restarted process skip part of the JIT work.
os.environ.setdefault("NUMBA_CACHE_DIR", os.path.join(tempfile.gettempdir(), "numba_cache"))

from fastapi import FastAPI  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402

from app.core.config import settings  # noqa: E402

# Show the app's own INFO logs (warm-up timing, pipeline steps) next to uvicorn's
logging.basicConfig(level=logging.INFO, format="%(levelname)s:     %(name)s: %(message)s")
logger = logging.getLogger(__name__)


def _warm_ml() -> None:
    """Import umap/sklearn and JIT-compile UMAP off the request path."""
    # Lower this thread's CPU priority (Linux: per-thread) so /health and the
    # auth routes stay responsive while numba compiles.
    with contextlib.suppress(AttributeError, OSError):
        os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), 10)
    started = time.perf_counter()
    try:
        from app.ml.pipeline import warm_up

        warm_up()
        logger.info("ML warm-up complete in %.1fs", time.perf_counter() - started)
    except Exception:
        logger.exception("ML warm-up failed (first analysis will be slower)")


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup / shutdown lifecycle hook."""
    # -- startup --
    print(f"🚀 {settings.app_name} starting up (debug={settings.debug})")
    if settings.warm_ml_on_startup:
        # Don't block startup / health checks on the 10s+ import + JIT
        threading.Thread(target=_warm_ml, name="ml-warm-up", daemon=True).start()
    yield
    # -- shutdown --
    print(f"👋 {settings.app_name} shutting down")


def create_app() -> FastAPI:
    """Build and return the configured FastAPI instance."""
    app = FastAPI(
        title=settings.app_name,
        lifespan=lifespan,
    )

    # CORS — allow the frontend dev server through
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[settings.frontend_url],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # --- routers ---
    from app.api.routes import analysis, auth
    app.include_router(auth.router,     prefix="/api/auth",     tags=["auth"])
    app.include_router(analysis.router, prefix="/api/analysis", tags=["analysis"])

    @app.get("/health")
    async def health_check():
        return {"status": "ok", "app": settings.app_name}

    return app


app = create_app()
