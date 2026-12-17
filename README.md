# Aural DNA

Aural DNA analyses your Spotify listening history and clusters your top tracks into distinct **sonic archetypes** — recurring patterns in your musical taste that you might not have noticed yourself.

![Aural DNA dashboard](https://github.com/user-attachments/assets/placeholder)

## What it does

Connect your Spotify account and Aural DNA will:

1. Fetch your top tracks across three time windows (recent, 6 months, all-time)
2. Tag each artist with genres — from a shared cache, then Last.fm (paced to its rate limit, at most ~3 s a request), then OpenAI for the rest
3. Run a **PCA → K-Means → UMAP** pipeline, in your browser, to find clusters of tracks with similar genre fingerprints
4. Ask an LLM to name each cluster with a creative archetype label (*"Metallic Emotional Architects"*, *"Conscious Lyricists Collective"*, etc.), streamed in as they are written
5. Plot everything on an interactive 2D taste map you can zoom, pan, and explore

The result is a surprisingly honest mirror of how your taste actually breaks down — including outliers you didn't know were outliers. It is saved for 30 days, so coming back shows your map at once; "Delete my data" removes it.

## Try it

- **Sample profile — [aural-dna.vercel.app/demo](https://aural-dna.vercel.app/demo).** Works for everyone, no login. It's the real dashboard running on a synthetic library (92 real songs by 46 well-known artists) that went through the same ML pipeline; it is not anyone's actual listening history.
- **Your own Spotify.** Spotify now limits apps in development mode to a handful of allowlisted users, so live analysis only works for accounts the owner has invited. Anyone else is sent back to the login page with an explanation and a link to the sample profile.

## Tech stack

**Frontend** — React 19 + React Router 7 + Vite + Tailwind CSS
- The taste engine (`frontend/src/engine`, TypeScript: PCA, K-Means, umap-js) runs in a Web Worker
- D3.js for the interactive UMAP scatter plot (zoom, pan, hover tooltips)

**API** — Vercel Functions in TypeScript (`frontend/api`, Node.js runtime)
- Spotify OAuth2 authorization code flow; the session is an encrypted cookie (AES-256-GCM), no server-side session store
- OpenAI `gpt-4o-mini` for genre tags and archetype names, Last.fm for genre tags
- Supabase Postgres (`supabase/migrations`) for the artist-tag cache, saved analyses, rate limits and the daily AI budget

The Python/FastAPI backend in `backend/` is the previous architecture; it stays deployed on Render until the cutover.

## Why this approach

Spotify deprecated audio feature access (danceability, energy, tempo, etc.) for new apps in late 2024. Rather than abandon the project, Aural DNA pivots to **genre-based clustering** enriched by an LLM — which turns out to produce clusters that are semantically meaningful and human-readable in a way raw audio features aren't.

## Running locally

### Prerequisites
- Node.js 22.18+ (the scripts run TypeScript directly)
- A [Spotify Developer app](https://developer.spotify.com/dashboard) with `http://127.0.0.1:5173/api/auth/callback` as a redirect URI
- Optional: an [OpenAI API key](https://platform.openai.com/api-keys) (without one, archetypes get generic names and only Last.fm tags genres) and a [Last.fm API key](https://www.last.fm/api/account/create)

### App and API

```bash
cd frontend
npm install
cp .env.example .env.local   # fill in SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SESSION_SECRET, …
npm run dev
```

Open **http://127.0.0.1:5173**. `npm run dev` serves the API functions too (`dev/vitePluginApi.ts`), so the Vercel CLI isn't needed. Without `SUPABASE_URL`/`SUPABASE_SECRET_KEY` the API keeps everything in memory until the dev server restarts. `frontend/.env.example` lists every variable and what it is for. The sample profile is at **http://127.0.0.1:5173/demo** and needs no API at all.

### Tests

```bash
cd frontend
npm test              # engine, API routes and browser modules; no network (Spotify, Last.fm, OpenAI are faked)
npm run typecheck
npm run e2e           # production build in headless Chromium, upstreams faked at realistic latencies
```

The migration test starts a throwaway Postgres from `PG_BIN` or `/usr/lib/postgresql/<version>/bin` and is skipped when there is none. `npm run e2e` uses `/usr/bin/google-chrome` or `CHROME_PATH`.

The legacy backend's tests: `cd backend && python -m pytest`.

### Regenerating the sample profile

`frontend/public/sample-data/analysis.json` (served at `/sample-data/analysis.json`, separate from the `/demo` page route) holds the dashboard data for every archetype count (3–8) under `by_k`. It is built with the same taste engine as live analyses, from the synthetic library and hand-written archetype names in `frontend/scripts/sample-library.json` (no OpenAI calls):

```bash
cd frontend
npm run build:sample
```

`/demo?engine=browser` recomputes the sample in the Web Worker instead of loading it — a quick, no-login check that the engine runs in a browser.

## Deployment

- **Vercel** builds `frontend/` and serves `frontend/api/*` as functions (`frontend/vercel.json`: security headers incl. CSP, the SPA rewrite, Fluid compute with up to 120 s for `/api/tags` and `/api/labels` (tagging gives up on lookups after 45 s), and request cancellation for those two so a closed tab stops their Last.fm and OpenAI calls, region `iad1`). Set the variables from `frontend/.env.example` for Production and Preview; `SESSION_SECRET` must be at least 32 random characters, and the Supabase secret key must never get a `VITE_` prefix.
- **Spotify** must list the exact redirect URI of each deployment that people log in on (`https://<host>/api/auth/callback`); set `SPOTIFY_REDIRECT_URI` to it if the host differs from the one the login starts on.
- **Supabase:** apply `supabase/migrations/*.sql` (e.g. `supabase db push`, or paste into the SQL editor). Row-level security is on with no policies and the `anon`/`authenticated` roles have no access: only the server's secret key can read or write. If `pg_cron` is enabled the migration schedules a daily purge of expired analyses; reads skip expired rows either way.
- **Legacy backend (until the cutover):** Render free tier (`backend/render.yaml`), kept awake by `.github/workflows/keepalive.yml`, which pings `/health` every 10 minutes (best-effort: GitHub delays or drops scheduled runs and disables them after 60 days without activity in a public repository).

## Cost

The OpenAI calls are minimal — roughly **$0.001–0.003 per analysis** (genre tags for the artists Last.fm and the cache don't cover, ten per call, plus archetype names for the counts you look at, using `gpt-4o-mini`). `LLM_DAILY_CAP` (default 500 calls a day) bounds the total, and `LLM_USER_DAILY_CAP` (default 60) each Spotify user's share.

## Notes

- **What is kept:** a saved analysis holds your top tracks' names, artists, genres, map positions and archetype names, and expires after 30 days; it is linked to your Spotify account only through a keyed hash of your user id. Spotify tokens live only in your encrypted session cookie, and your email is never requested. "Delete my data" removes the saved analysis from the server and its id from the browser. Artist genre tags are cached for everyone (90 days). Rate limits and each account's daily AI usage are counted under a keyed hash of the Spotify user id or IP address (never the id or address itself); those counters hold only numbers and are deleted after 2 days by the daily purge (the global daily AI total, which names nobody, after 90).
- **Login:** a Spotify login must be finished within 10 minutes in the browser that started it, and start on the same host as the redirect URI (the OAuth state is kept in a short-lived cookie). Sessions last at most 7 days from login (they do not slide); about once a day the server re-checks the account with Spotify and ends the session if Spotify no longer accepts it (if Spotify can't be reached, it tries again 15 minutes later). Access tokens are refreshed transparently.
- **Speed:** a returning visitor's map is read back as saved (no Spotify, tagging or engine work). A new analysis fetches the three time windows in parallel, tags artists in parallel batches and runs the engine in a Web Worker that is warmed up while the requests are in flight. Changing the archetype count is instant; names are fetched once per count and saved.
- **Limits:** per-account and per-IP rate limits (IPv6 counted per /64, and a request one of them refuses counts against neither) on the library, tagging, labelling and saving routes, and daily budgets of LLM calls, global and per account; when one is hit the API answers 429 with `Retry-After` and the dashboard says when to try again.
