import { useState, useEffect } from 'react'

/**
 * Fetches /api/analysis/clusters and manages loading / error state.
 *
 * Returns:
 *   data    — the full JSON response (clusters, points, n_tracks, etc.)
 *   loading — true while the request is in-flight
 *   error   — error message string if the request failed
 *   refetch — call this to re-run the analysis
 */
export function useAnalysis(nClusters = 5) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)

    fetch(`/api/analysis/clusters?n_clusters=${nClusters}`, {
      credentials: 'include',
    })
      .then(r => {
        if (!r.ok) throw new Error(`Server returned ${r.status}`)
        return r.json()
      })
      .then(json => {
        if (!cancelled) {
          setData(json)
          setLoading(false)
        }
      })
      .catch(err => {
        if (!cancelled) {
          setError(err.message)
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [nClusters, tick])

  const refetch = () => setTick(t => t + 1)

  return { data, loading, error, refetch }
}
