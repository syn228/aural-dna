"""FastAPI application factory for Aural DNA."""

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.core.config import settings


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup / shutdown lifecycle hook."""
    # -- startup --
    print(f"🚀 {settings.app_name} starting up (debug={settings.debug})")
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
    from app.api.routes import auth, data, analysis
    app.include_router(auth.router,     prefix="/api/auth",     tags=["auth"])
    app.include_router(data.router,     prefix="/api/data",     tags=["data"])
    app.include_router(analysis.router, prefix="/api/analysis", tags=["analysis"])

    @app.get("/health")
    async def health_check():
        return {"status": "ok", "app": settings.app_name}

    return app


app = create_app()
