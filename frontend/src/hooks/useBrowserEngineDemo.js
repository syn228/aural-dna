import { useState, useEffect } from 'react'
import { loadDemo } from './useDemoAnalysis'

// Taste-engine preview (/demo?engine=browser): the sample profile's clusters
// and map are recomputed in a Web Worker instead of read from the JSON. The
// engine code (and its worker) is only downloaded on this path.

let computePromise = null

function computeInBrowser() {
  if (!computePromise) {
    computePromise = Promise.all([loadDemo(), import('../engine/sampleProfile')])
      .then(([demo, { computeSampleProfile }]) => computeSampleProfile(demo))
    computePromise.catch(() => {
      computePromise = null // allow a retry
    })
  }
  return computePromise
}

/** Same contract as useDemoAnalysis. */
export function useBrowserEngineDemo(nClusters = 5) {
  const [demo, setDemo] = useState(null)
  const [error, setError] = useState(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let active = true
    setError(null)
    computeInBrowser()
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
    sample: {
      description: demo
        ? `${demo.meta?.description ?? ''} Map and archetypes computed in your browser ` +
          `(${Math.round(demo.wallMs)} ms).`
        : null,
    },
  }
}
