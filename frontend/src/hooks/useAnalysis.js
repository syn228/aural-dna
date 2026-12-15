import { useState, useEffect } from 'react'

// A cold start on Render's free tier plus the first analysis can take a while,
// but nothing legitimate should take longer than this.
const TIMEOUT_MS = 120_000

const SERVER_BUSY =
  'The server is busy or still waking up — please try again in a minute.'

const TIMEOUT_MESSAGE =
  'The analysis is taking longer than expected — the server may still be waking up. ' +
  'Please try again in a minute (it may finish in the background meanwhile).'

const NETWORK_MESSAGE =
  "Couldn't reach the server — check your connection and try again."

const BAD_RESPONSE_MESSAGE =
  'The server sent an unexpected response — please try again in a moment.'

// Used when the response has no JSON `detail` (e.g. a proxy or gateway error page)
const FALLBACK_MESSAGES = {
  401: 'Your Spotify session has expired — please log in again.',
  403:
    "Spotify refused access to this account's listening data. The live demo only works " +
    'for Spotify accounts the owner has allowlisted — try the sample profile instead.',
  429: 'Too many fresh analyses — please wait a minute and try again.',
  500: 'The analysis failed on the server — please try again.',
  502: SERVER_BUSY,
  503: SERVER_BUSY,
  504: SERVER_BUSY,
}

function errorMessage(status, detail, retryAfter) {
  // Gateway errors from Vercel/Render have no useful detail; the backend's own
  // 502/503 responses carry a specific, user-facing one.
  // Our own 401 detail ("Not authenticated") isn't user-facing; prefer the friendly text.
  let message =
    (status === 401 ? FALLBACK_MESSAGES[401] : null) ||
    detail ||
    FALLBACK_MESSAGES[status] ||
    (status >= 500 ? SERVER_BUSY : `Something went wrong (error ${status}) — please try again.`)
  const seconds = Number.parseInt(retryAfter, 10)
  if (status === 429 && seconds > 0) {
    message += ` You can try again in about ${seconds} second${seconds === 1 ? '' : 's'}.`
  }
  return message
}

/**
 * Fetches /api/analysis/clusters and manages loading / error state.
 *
 * Returns:
 *   data    — the full JSON response (clusters, points, n_tracks, etc.).
 *             The previous result is kept while a new archetype count loads.
 *   loading — true while the request is in-flight
 *   error   — { message, status } if the request failed (status is undefined
 *             for timeouts and network errors)
 *   refetch — call this to re-run the analysis
 */
export function useAnalysis(nClusters = 5) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, TIMEOUT_MS)

    setLoading(true)
    setError(null)

    fetch(`/api/analysis/clusters?n_clusters=${nClusters}`, {
      credentials: 'include',
      signal: controller.signal,
    })
      .then(async r => {
        if (!r.ok) {
          const body = await r.json().catch(() => null)
          const detail = typeof body?.detail === 'string' ? body.detail : null
          throw Object.assign(
            new Error(errorMessage(r.status, detail, r.headers.get('Retry-After'))),
            { status: r.status },
          )
        }
        return r.json()
      })
      .then(json => {
        setData(json)
        setLoading(false)
      })
      .catch(err => {
        if (controller.signal.aborted && !timedOut) return // unmounted / superseded
        let message = err.message
        if (timedOut) message = TIMEOUT_MESSAGE
        else if (err instanceof TypeError) message = NETWORK_MESSAGE // fetch() network failure
        else if (err.status === undefined) message = BAD_RESPONSE_MESSAGE // e.g. unparseable body
        setError({ message, status: err.status })
        setLoading(false)
      })
      .finally(() => clearTimeout(timer))

    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [nClusters, tick])

  const refetch = () => setTick(t => t + 1)

  return { data, loading, error, refetch }
}
