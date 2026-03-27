# Aural DNA

Aural DNA analyses your Spotify listening history and clusters your top tracks into distinct **sonic archetypes** — recurring patterns in your musical taste that you might not have noticed yourself.

![Aural DNA dashboard](https://github.com/user-attachments/assets/placeholder)

## What it does

Connect your Spotify account and Aural DNA will:

1. Fetch your top tracks across three time windows (recent, 6 months, all-time)
2. Enrich each track with genre data via OpenAI
3. Run a **PCA → K-Means → UMAP** pipeline to find clusters of tracks with similar genre fingerprints
4. Ask an LLM to name each cluster with a creative archetype label (*"Metallic Emotional Architects"*, *"Conscious Lyricists Collective"*, etc.)
5. Plot everything on an interactive 2D taste map you can zoom, pan, and explore

The result is a surprisingly honest mirror of how your taste actually breaks down — including outliers you didn't know were outliers.

## Tech stack

**Backend** — Python / FastAPI
- Spotify OAuth2 authorization code flow
- OpenAI `gpt-4o-mini` for genre enrichment and archetype labelling
- scikit-learn (PCA + K-Means), umap-learn, numpy

**Frontend** — React + Vite + Tailwind CSS
- D3.js for the interactive UMAP scatter plot (zoom, pan, hover tooltips)
- Fully dark UI

## Why this approach

Spotify deprecated audio feature access (danceability, energy, tempo, etc.) for new apps in late 2024. Rather than abandon the project, Aural DNA pivots to **genre-based clustering** enriched by an LLM — which turns out to produce clusters that are semantically meaningful and human-readable in a way raw audio features aren't.

## Running locally

### Prerequisites
- Python 3.12+
- Node.js 18+
- A [Spotify Developer app](https://developer.spotify.com/dashboard) with `http://127.0.0.1:5173/api/auth/callback` as a redirect URI
- An [OpenAI API key](https://platform.openai.com/api-keys)

### Backend

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

cp .env.example .env
# Fill in SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, OPENAI_API_KEY, SECRET_KEY

uvicorn app.main:app --reload
```

### Frontend

```bash
cd frontend
npm install
npm run dev
```

Open **http://127.0.0.1:5173**, connect your Spotify account, and wait ~15 seconds for the first analysis to run. Subsequent runs are faster thanks to in-memory caching.

## Cost

The OpenAI calls are minimal — roughly **$0.001–0.003 per analysis** (genre enrichment for ~100 tracks + archetype labelling for 5 clusters using `gpt-4o-mini`).

## Notes

- Sessions are stored in memory and reset when the backend restarts. Re-authentication is quick.
- The number of archetypes (3–8) can be changed from the navbar dropdown without re-authenticating.
- Genre and archetype label results are cached in memory, so changing the cluster count re-runs only the ML step, not the OpenAI calls.
