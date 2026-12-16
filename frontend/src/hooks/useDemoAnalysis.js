import { useState, useEffect } from 'react'

// Not under /demo/: that path is the SPA route that renders this data
const DEMO_URL = '/sample-data/analysis.json'

// Fetched once per page load; contains a precomputed response per archetype
// count ({ meta, by_k: { "3": {...}, ..., "8": {...} } }).
let demoPromise = null

export function loadDemo() {
  if (!demoPromise) {
    demoPromise = fetch(DEMO_URL).then(r => {
      if (!r.ok) throw new Error(`Couldn't load the sample profile (${r.status})`)
      return r.json()
    })
    demoPromise.catch(() => {
      demoPromise = null // allow a retry
    })
  }
  return demoPromise
}

/**
 * Same contract as useAnalysis, backed by the static sample profile instead
 * of the API — no backend calls. Also returns `sample` ({ description }) so
 * the dashboard can label the data as a sample profile.
 */
export function useDemoAnalysis(nClusters = 5) {
  const [demo, setDemo] = useState(null)
  const [error, setError] = useState(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let active = true
    setError(null)
    loadDemo()
      .then(d => active && setDemo(d))
      .catch(err => active && setError({ message: err.message }))
    return () => {
      active = false
    }
  }, [tick])

  return {
    data: demo?.by_k?.[String(nClusters)] ?? null,
    loading: !demo && !error,
    error,
    refetch: () => setTick(t => t + 1),
    sample: demo ? { description: demo.meta?.description } : { description: null },
  }
}
