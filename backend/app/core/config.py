"""Application configuration via environment variables."""

from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    """Central config loaded from environment / .env file."""

    # --- App ---
    app_name: str = "Aural DNA"
    debug: bool = False
    # Import umap/sklearn and JIT-compile UMAP in a background thread at startup
    warm_ml_on_startup: bool = True

    # --- Spotify OAuth ---
    spotify_client_id: str = ""
    spotify_client_secret: str = ""
    spotify_redirect_uri: str = "http://localhost:8000/api/auth/callback"

    # --- LLM (genre enrichment + archetype labelling) ---
    openai_api_key: str = ""
    openai_model: str = "gpt-4o-mini"  # cheap and fast; swap for gpt-4o if needed

    # --- CORS ---
    frontend_url: str = "http://localhost:5173"

    model_config = {
        "env_file": ".env",
        "env_file_encoding": "utf-8",
        # Tolerate stale keys in old .env files (e.g. the removed SECRET_KEY)
        "extra": "ignore",
    }


settings = Settings()
