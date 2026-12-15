import { useState, useEffect } from 'react'

/**
 * Fetches /api/analysis/clusters and manages loading / error state.
 *
 * Returns:
 *   data    — the full JSON response (clusters, points, n_tracks, etc.).
 *             The previous result is kept while a new archetype count loads.
 *   loading — true while the request is in-flight
 *   error   — { message, status } if the request failed
 *   refetch — call this to re-run the analysis
 */
export function useAnalysis(nClusters = 5) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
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
          throw Object.assign(new Error(detail || `Server returned ${r.status}`), {
            status: r.status,
          })
        }
        return r.json()
      })
      .then(json => {
        setData(json)
        setLoading(false)
      })
      .catch(err => {
        if (controller.signal.aborted) return
        setError({ message: err.message, status: err.status })
        setLoading(false)
      })

    return () => controller.abort()
  }, [nClusters, tick])

  const refetch = () => setTick(t => t + 1)

  return { data, loading, error, refetch }
}
