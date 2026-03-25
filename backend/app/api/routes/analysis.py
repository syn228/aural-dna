"""Analysis endpoints — runs the ML pipeline on the user's Spotify data.

Routes
------
GET /api/analysis/clusters              → run ingest + ML + LLM labels, return archetypes
GET /api/analysis/clusters?n_clusters=  → override the number of clusters
GET /api/analysis/clusters?label=false  → skip LLM labelling (faster, no OpenAI cost)
"""

from fastapi import APIRouter, Cookie, HTTPException, Query

from app.api.routes.auth import get_valid_token
from app.ml.pipeline import run_pipeline
from app.services.ingest import ingest
from app.services.labelling import label_clusters

router = APIRouter()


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

    The first call takes ~10-15s (UMAP JIT + OpenAI genre enrichment + labelling);
    subsequent calls within the same server session are fast thanks to the genre
    and label caches.
    """
    access_token = await get_valid_token(session_id)

    # --- Ingest ---
    try:
        data = await ingest(access_token)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Ingest failed: {exc}") from exc

    if not data["tracks"]:
        raise HTTPException(
            status_code=422,
            detail="No tracks with genre data found — try re-authenticating with Spotify.",
        )

    # --- ML pipeline ---
    try:
        result = run_pipeline(
            features=data["features"],
            feature_cols=data["feature_cols"],
            tracks=data["tracks"],
            n_clusters=n_clusters,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"ML pipeline failed: {exc}") from exc

    # --- LLM archetype labelling ---
    if label:
        try:
            labels = await label_clusters(result["clusters"])
            # Merge label + description into each cluster dict
            for cluster in result["clusters"]:
                cid = cluster["cluster_id"]
                cluster["label"]       = labels[cid]["label"]
                cluster["description"] = labels[cid]["description"]
        except Exception as exc:
            # Labelling failure is non-fatal — degrade gracefully
            import logging
            logging.getLogger(__name__).warning("Archetype labelling failed: %s", exc)
            for cluster in result["clusters"]:
                cluster["label"]       = f"Sonic Archetype {cluster['cluster_id']}"
                cluster["description"] = ""

    # Surface ingest stats alongside the ML output
    result["ingest"] = {
        "total_fetched":     data["total_fetched"],
        "total_after_dedup": data["total_after_dedup"],
        "total_after_drop":  data["total_after_drop"],
    }

    return result
