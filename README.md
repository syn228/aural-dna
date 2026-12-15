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

## Try it

- **Sample profile — [aural-dna.vercel.app/demo](https://aural-dna.vercel.app/demo).** Works for everyone, no login. It's the real dashboard running on a synthetic library (92 real songs by 46 well-known artists) that went through the same ML pipeline; it is not anyone's actual listening history.
- **Your own Spotify.** Spotify now limits apps in development mode to a handful of allowlisted users, so live analysis only works for accounts the owner has invited. Anyone else is sent back to the login page with an explanation and a link to the sample profile.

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
pip install -r requirements-dev.txt   # runtime deps + pytest/ruff (Render installs requirements.txt only)

cp .env.example .env
# Fill in SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, OPENAI_API_KEY

uvicorn app.main:app --reload
```

The server answers immediately; scikit-learn/umap-learn are imported and UMAP is JIT-compiled in a background thread at startup (set `WARM_ML_ON_STARTUP=false` to skip). Compiled kernels are cached in `NUMBA_CACHE_DIR` (default: `$TMPDIR/numba_cache`).

### Tests and lint

```bash
cd backend
python -m pytest        # no network: Spotify/OpenAI are mocked
ruff check .
```

### Frontend

```bash
cd frontend
npm install
npm run dev
```

Open **http://127.0.0.1:5173**, connect your Spotify account, and wait ~15 seconds for the first analysis to run. After that, results are cached for 30 minutes per session, so changing the number of archetypes is instant. The sample profile is at **http://127.0.0.1:5173/demo** and needs no backend.

### Regenerating the sample profile

`frontend/public/sample-data/analysis.json` (served at `/sample-data/analysis.json`, separate from the `/demo` page route) holds the exact `/api/analysis/clusters` response for every archetype count (3–8) under `by_k`. It is generated with the real pipeline:

```bash
cd backend
python scripts/build_demo.py        # synthetic library, hardcoded archetype labels, no OpenAI calls
```

To build it from a real analysis instead, save the JSON response of `/api/analysis/clusters` (e.g. from the browser's network tab while logged in) — ideally once per archetype count so every cluster keeps its AI label — and run:

```bash
python scripts/build_demo.py --from-dump k5.json k3.json k4.json k6.json k7.json k8.json \
    --description "a real listening history, shared with permission."
```

Tracks come from the first file and the pipeline is re-run, so the clusters and map match what the API returns. Clusters without a matching label in any dump get a generic one. The banner always reads "Sample profile — <description>", so `--description` is required with `--from-dump` — only say "shared with permission" if it was. The dumps contain track names and links, so keep them out of git.

## Deployment

- **Frontend:** Vercel, with `frontend/vercel.json` proxying `/api/*` to the Render backend and setting security headers (CSP etc.).
- **Backend:** Render free tier (`backend/render.yaml`), 512 MB RAM. Free instances sleep after 15 minutes without traffic, and a cold start takes minutes.
- **Keep-alive:** `.github/workflows/keepalive.yml` pings `/health` every 10 minutes (it can also be run by hand from the Actions tab). Keeping one instance awake all month uses ~730 of the 750 free instance hours Render gives a workspace, so other free services in the same workspace would run out of hours. It is best-effort:
  - GitHub only runs scheduled workflows from the default branch, so it starts once this file is on `main`.
  - GitHub delays scheduled runs (often by several minutes, more at busy times) and sometimes drops them, so a gap can exceed Render's 15-minute idle limit and the backend may still sometimes be asleep.
  - In a public repository, GitHub disables scheduled workflows after 60 days without repository activity. Re-enable it from the Actions tab (or push a commit) when that happens.
  - While Render is down or redeploying, the ping fails and GitHub sends a failure email (to whoever last changed the workflow's schedule). That is expected during Render outages; the emails can be turned off in GitHub's notification settings.

## Cost

The OpenAI calls are minimal — roughly **$0.001–0.003 per analysis** (genre enrichment for ~100 tracks + archetype labelling for 5 clusters using `gpt-4o-mini`).

## Notes

- Sessions are stored in memory and reset when the backend restarts. They expire after 7 days without use. A Spotify login must be finished within 10 minutes in the browser that started it (the OAuth state is kept in a short-lived cookie). Only the most recent login attempt in a browser is valid, and it must start on the same host as `SPOTIFY_REDIRECT_URI` (so not from a Vercel preview URL).
- The first analysis for a session runs PCA + UMAP once and K-Means for every archetype count (3–8). The result is cached for 30 minutes, so the navbar dropdown never re-fetches Spotify or re-runs UMAP. Archetype names are requested from OpenAI only for the counts you actually look at, and cached per set of tracks, so one user's archetype text is never shown to another. OpenAI calls time out after 30 seconds (one retry).
- Fresh analyses are rate-limited to 3 per minute per session; cached responses don't count.
