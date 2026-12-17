import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiFetch, apiJson } from '../live/api'
import { byKFromPayload, fallbackLabels, hasAllLabels, labelRequest, withLabels } from '../live/payload'
import { computeAnalysis } from '../live/pipeline'
import { streamLabels } from '../live/labelsStream'
import { forgetAllAnalyses, forgetAnalysis, rememberAnalysis, savedAnalysisFor } from '../live/storage'

let nextKey = 1
let warmUp = null

/** Load the engine's worker and compile its code once, ahead of the first analysis. */
function warmUpEngine() {
  warmUp ??= import('../engine/client').then(m => m.warmUpEngine()).catch(() => {})
}

/**
 * The logged-in user's analysis, for DashboardPage (same contract as
 * useDemoAnalysis: { data, loading, error, refetch }, plus the live extras).
 *
 * 1. A saved analysis (id in localStorage, else GET /api/analyses/latest)
 *    renders at once, from the stored map: no Spotify, tagging or engine.
 * 2. Otherwise: Spotify → tags → engine in a Web Worker (started early, to
 *    hide its start-up) → render → save (POST /api/analyses).
 * 3. Archetype names stream in from /api/labels for the archetype count on
 *    screen, and are saved onto the analysis (PATCH) so they are fetched
 *    once per count. Changing the count re-renders from the computed
 *    clusters at once and asks for that count's names if needed.
 */
export function useLiveAnalysis(nClusters, user) {
  const userId = user?.id
  const [analysis, setAnalysis] = useState(null)
  const [status, setStatus] = useState('loading') // loading | ready | error | deleted
  const [steps, setSteps] = useState([])
  const [error, setError] = useState(null)
  const [refreshing, setRefreshing] = useState(false)
  const [notice, setNotice] = useState(null)
  const [run, setRun] = useState({ mode: 'restore', n: 0 })
  const analysisRef = useRef(null)
  const inflight = useRef(new Set())
  analysisRef.current = analysis

  const show = useCallback((record, extra = {}) => {
    const next = {
      key: nextKey++,
      id: record.id ?? null,
      byK: byKFromPayload(record.payload),
      labels: record.labels ?? {},
      fallback: {},
      idPromise: Promise.resolve(record.id ?? null),
      ...extra,
    }
    setAnalysis(next)
    setStatus('ready')
    return next
  }, [])

  const save = useCallback(async (payload, key) => {
    try {
      const saved = await apiJson('/api/analyses', { method: 'POST', json: payload })
      rememberAnalysis({ id: saved.id, user: userId, expires_at: saved.expires_at })
      setAnalysis(prev => (prev?.key === key ? { ...prev, id: saved.id } : prev))
      return saved.id
    } catch (err) {
      setNotice(`This map couldn't be saved (${err.message.replace(/\.$/, '')}), so it will be computed again on your next visit.`)
      return null
    }
  }, [userId])

  // Load: restore a saved analysis, or compute a new one
  useEffect(() => {
    if (!userId) return undefined
    const controller = new AbortController()
    const { signal } = controller
    let active = true
    const { mode } = run

    ;(async () => {
      setError(null)
      setSteps([])
      if (mode === 'refresh') setRefreshing(true)
      else setStatus('loading')
      try {
        if (mode === 'restore') {
          const record = await restore(userId, signal)
          if (!active) return
          if (record) {
            show(record)
            return
          }
        }
        warmUpEngine()
        const computed = await computeAnalysis(s => active && setSteps(s), signal)
        if (!active) return
        let resolveId
        const shown = show({ id: null, payload: computed.payload, labels: {} }, { idPromise: new Promise(r => (resolveId = r)) })
        setNotice(computed.notice)
        resolveId(await save(computed.payload, shown.key))
      } catch (err) {
        if (!active || signal.aborted) return
        if (mode === 'refresh' && analysisRef.current) {
          setNotice(`Couldn't refresh from Spotify: ${err.message}`)
        } else {
          setError({ message: err.message, status: err.status })
          setStatus('error')
        }
      } finally {
        if (active) {
          setRefreshing(false)
          setSteps([])
        }
      }
    })()

    return () => {
      active = false
      controller.abort()
    }
  }, [run, userId, show, save])

  // Archetype names for the count on screen
  const fetchLabels = useCallback(async k => {
    const current = analysisRef.current
    const data = current?.byK[k]
    if (!data) return
    const flight = `${current.key}:${k}`
    if (inflight.current.has(flight)) return
    inflight.current.add(flight)
    const key = current.key
    const update = fn => setAnalysis(prev => (prev?.key === key ? fn(prev) : prev))
    const toSave = {}
    try {
      await streamLabels(labelRequest(data), line => {
        const entry = { label: line.label, description: line.description }
        if (line.source !== 'fallback') toSave[line.cluster_id] = entry
        update(prev => ({ ...prev, labels: { ...prev.labels, [k]: { ...prev.labels[k], [line.cluster_id]: entry } } }))
      })
      // A cut-short stream: generic names for the rest (not saved, so asked for again next visit)
      update(prev =>
        hasAllLabels(data, prev.labels[k]) ? prev : { ...prev, labels: { ...prev.labels, [k]: { ...fallbackLabels(data), ...prev.labels[k] } } },
      )
      if (Object.keys(toSave).length) {
        const id = await current.idPromise
        if (id) await apiFetch(`/api/analyses/${id}`, { method: 'PATCH', json: { labels: { [k]: toSave } } }).catch(() => {})
      }
    } catch (err) {
      // e.g. today's AI budget is used up: show generic names, don't save them
      setNotice(err.message)
      update(prev => ({
        ...prev,
        labels: { ...prev.labels, [k]: { ...fallbackLabels(data), ...prev.labels[k] } },
        fallback: { ...prev.fallback, [k]: true },
      }))
    } finally {
      inflight.current.delete(flight)
    }
  }, [])

  const k = String(nClusters)
  useEffect(() => {
    const data = analysis?.byK[k]
    if (!data || analysis.fallback[k] || hasAllLabels(data, analysis.labels[k])) return
    fetchLabels(k)
  }, [analysis, k, fetchLabels])

  const data = useMemo(() => {
    const body = analysis?.byK[k]
    return body ? withLabels(body, analysis.labels[k], !analysis.fallback[k]) : null
  }, [analysis, k])

  const deleteData = useCallback(async () => {
    try {
      await apiFetch('/api/analyses', { method: 'DELETE' })
    } catch (err) {
      setNotice(`Couldn't delete your data: ${err.message}`)
      return false
    }
    forgetAllAnalyses()
    setAnalysis(null)
    setNotice(null)
    setStatus('deleted')
    return true
  }, [])

  return {
    data,
    loading: status === 'loading',
    error,
    refetch: () => setRun(r => ({ mode: 'compute', n: r.n + 1 })),
    progress: steps,
    refreshing,
    onRefresh: () => setRun(r => ({ mode: 'refresh', n: r.n + 1 })),
    onDeleteData: deleteData,
    deleted: status === 'deleted',
    notice,
    onDismissNotice: () => setNotice(null),
  }
}

/** The saved analysis to show: this browser's id first, then the account's latest. */
async function restore(userId, signal) {
  const saved = savedAnalysisFor(userId)
  if (saved) {
    try {
      return usable(await apiJson(`/api/analyses/${saved.id}`, { signal }))
    } catch (err) {
      if (err.status === 401) throw err
      if (err.status === 404) forgetAnalysis(saved.id)
    }
  } else {
    warmUpEngine() // likely a new analysis: start the worker while we ask
  }
  try {
    const record = usable(await apiJson('/api/analyses/latest', { signal }))
    if (record) rememberAnalysis({ id: record.id, user: userId, expires_at: record.expires_at })
    return record
  } catch (err) {
    if (err.status === 401) throw err
    return null // none, or the store is unavailable: compute afresh
  }
}

function usable(record) {
  return record?.payload?.version === 1 && record.payload.tracks?.length ? record : null
}
