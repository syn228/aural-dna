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
 *
 * "Delete my data" wins over everything in flight: it cancels the running
 * load and the name streams, waits for saves already on their way (so the
 * DELETE reaches the server after them, and removes them too), and nothing
 * started before it may show, save or remember an analysis afterwards; no
 * name stream starts while it runs. If the DELETE fails, the map stays:
 * its name streams start again, and a first save that reached the server
 * meanwhile is remembered after all, so names can still be saved onto it.
 * Name streams are also cancelled on logout, unmount and when another
 * analysis replaces the one they were for.
 */
export function useLiveAnalysis(nClusters, user) {
  const userId = user?.id
  const [analysis, setAnalysis] = useState(null)
  const [status, setStatus] = useState('loading') // loading | ready | error | deleted
  const [steps, setSteps] = useState([])
  const [error, setError] = useState(null)
  const [refreshing, setRefreshing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [notice, setNotice] = useState(null)
  const [run, setRun] = useState({ mode: 'restore', n: 0 })
  /** Bumped to start the name streams again (after a failed delete). */
  const [labelsRetry, setLabelsRetry] = useState(0)
  const analysisRef = useRef(null)
  analysisRef.current = analysis
  /** Bumped by "Delete my data", logout and unmount: work started before may no longer change anything. */
  const epoch = useRef(0)
  /** The running load's AbortController. */
  const runController = useRef(null)
  /** Name streams in flight: `${analysis key}:${k}` → { key, controller } */
  const labelStreams = useRef(new Map())
  /** Saves (POST and PATCH) on their way to the server. */
  const pendingSaves = useRef(new Set())
  /** The last save (POST) the server confirmed, even one made moot by "Delete my data": { key, id, expires_at } */
  const lastSave = useRef(null)
  const deletingRef = useRef(false)

  const stopLabelStreams = useCallback((keep = () => false) => {
    for (const [flight, stream] of labelStreams.current) {
      if (keep(stream.key)) continue
      stream.controller.abort()
      labelStreams.current.delete(flight)
    }
  }, [])

  const trackSave = useCallback(promise => {
    pendingSaves.current.add(promise)
    const done = () => pendingSaves.current.delete(promise)
    promise.then(done, done)
    return promise
  }, [])

  // Logout or unmount: stop everything that would still write into this hook
  useEffect(
    () => () => {
      epoch.current += 1
      stopLabelStreams()
    },
    [userId, stopLabelStreams],
  )

  const show = useCallback(
    (record, extra = {}) => {
      const next = {
        key: nextKey++,
        id: record.id ?? null,
        byK: byKFromPayload(record.payload),
        labels: record.labels ?? {},
        fallback: {},
        idPromise: Promise.resolve(record.id ?? null),
        ...extra,
      }
      stopLabelStreams() // names for the analysis being replaced are no longer needed
      setAnalysis(next)
      setStatus('ready')
      return next
    },
    [stopLabelStreams],
  )

  const save = useCallback(
    async (payload, key, alive) => {
      setSaving(true)
      try {
        const saved = await trackSave(apiJson('/api/analyses', { method: 'POST', json: payload }))
        lastSave.current = { key, id: saved.id, expires_at: saved.expires_at }
        if (!alive()) return null
        rememberAnalysis({ id: saved.id, user: userId, expires_at: saved.expires_at })
        setAnalysis(prev => (prev?.key === key ? { ...prev, id: saved.id } : prev))
        return saved.id
      } catch (err) {
        if (alive()) {
          setNotice(`This map couldn't be saved (${err.message.replace(/\.$/, '')}), so it will be computed again on your next visit.`)
        }
        return null
      } finally {
        if (alive()) setSaving(false)
      }
    },
    [userId, trackSave],
  )

  // Load: restore a saved analysis, or compute a new one
  useEffect(() => {
    if (!userId) return undefined
    const controller = new AbortController()
    const { signal } = controller
    runController.current = controller
    const startedIn = epoch.current
    let active = true
    const alive = () => active && epoch.current === startedIn && !signal.aborted
    const { mode } = run

    ;(async () => {
      setError(null)
      setSteps([])
      if (mode === 'refresh') setRefreshing(true)
      else setStatus('loading')
      try {
        if (mode === 'restore') {
          const record = await restore(userId, signal, alive)
          if (!alive()) return
          if (record) {
            show(record)
            return
          }
        }
        warmUpEngine()
        const computed = await computeAnalysis(s => alive() && setSteps(s), signal)
        if (!alive()) return
        let resolveId
        const shown = show({ id: null, payload: computed.payload, labels: {} }, { idPromise: new Promise(r => (resolveId = r)) })
        setNotice(computed.notice)
        resolveId(await save(computed.payload, shown.key, () => epoch.current === startedIn))
      } catch (err) {
        if (!alive()) return
        if (mode === 'refresh' && analysisRef.current) {
          setNotice(`Couldn't refresh from Spotify: ${err.message}`)
        } else {
          setError({ message: err.message, status: err.status })
          setStatus('error')
        }
      } finally {
        if (active && epoch.current === startedIn) {
          setRefreshing(false)
          setSteps([])
        }
      }
    })()

    return () => {
      active = false
      controller.abort()
      if (runController.current === controller) runController.current = null
    }
  }, [run, userId, show, save])

  // Archetype names for the count on screen
  const fetchLabels = useCallback(
    async k => {
      if (deletingRef.current) return // "Delete my data" is under way: no new names
      const current = analysisRef.current
      const data = current?.byK[k]
      if (!data) return
      const flight = `${current.key}:${k}`
      if (labelStreams.current.has(flight)) return
      const controller = new AbortController()
      labelStreams.current.set(flight, { key: current.key, controller })
      const startedIn = epoch.current
      const alive = () => epoch.current === startedIn && !controller.signal.aborted
      const key = current.key
      const update = fn => alive() && setAnalysis(prev => (prev?.key === key ? fn(prev) : prev))
      const toSave = {}
      try {
        await streamLabels(
          labelRequest(data),
          line => {
            const entry = { label: line.label, description: line.description }
            if (line.source !== 'fallback') toSave[line.cluster_id] = entry
            update(prev => ({ ...prev, labels: { ...prev.labels, [k]: { ...prev.labels[k], [line.cluster_id]: entry } } }))
          },
          controller.signal,
        )
        // A cut-short stream: generic names for the rest (not saved, so asked for again next visit)
        update(prev =>
          hasAllLabels(data, prev.labels[k]) ? prev : { ...prev, labels: { ...prev.labels, [k]: { ...fallbackLabels(data), ...prev.labels[k] } } },
        )
        if (Object.keys(toSave).length) {
          const id = await current.idPromise
          // Names that arrived in full are still worth keeping after a logout
          // or a newer analysis, but never after "Delete my data"
          if (id && epoch.current === startedIn) {
            await trackSave(apiFetch(`/api/analyses/${id}`, { method: 'PATCH', json: { labels: { [k]: toSave } } })).catch(() => {})
          }
        }
      } catch (err) {
        if (!alive()) return
        // e.g. today's AI budget is used up: show generic names, don't save them
        setNotice(err.message)
        update(prev => ({
          ...prev,
          labels: { ...prev.labels, [k]: { ...fallbackLabels(data), ...prev.labels[k] } },
          fallback: { ...prev.fallback, [k]: true },
        }))
      } finally {
        if (labelStreams.current.get(flight)?.controller === controller) labelStreams.current.delete(flight)
      }
    },
    [trackSave],
  )

  const k = String(nClusters)
  useEffect(() => {
    const data = analysis?.byK[k]
    if (!data || analysis.fallback[k] || hasAllLabels(data, analysis.labels[k])) return
    fetchLabels(k)
  }, [analysis, k, fetchLabels, labelsRetry])

  const data = useMemo(() => {
    const body = analysis?.byK[k]
    return body ? withLabels(body, analysis.labels[k], !analysis.fallback[k]) : null
  }, [analysis, k])

  const deleteData = useCallback(async () => {
    if (deletingRef.current) return false
    deletingRef.current = true
    setDeleting(true)
    // Nothing started before this may show, save or remember an analysis
    epoch.current += 1
    runController.current?.abort()
    stopLabelStreams()
    setRefreshing(false)
    setSaving(false)
    setSteps([])
    try {
      // A save already sent must reach the server first, or it would outlive the DELETE
      await Promise.allSettled([...pendingSaves.current])
      await apiFetch('/api/analyses', { method: 'DELETE' })
    } catch (err) {
      const message = `Couldn't delete your data: ${err.message}`
      const current = analysisRef.current
      if (current) {
        // The first save landed while we waited for it (and its result was set
        // aside for the delete): the analysis is on the server, so keep its id
        const saved = lastSave.current
        if (!current.id && saved?.key === current.key) {
          rememberAnalysis({ id: saved.id, user: userId, expires_at: saved.expires_at })
          setAnalysis(prev => (prev?.key === saved.key ? { ...prev, id: saved.id, idPromise: Promise.resolve(saved.id) } : prev))
        }
        setNotice(message)
        setStatus('ready')
        setLabelsRetry(n => n + 1) // the name streams the delete stopped start again
      } else {
        // The load that was running is gone: say so rather than spin forever
        setError({ message, status: err.status })
        setStatus('error')
      }
      return false
    } finally {
      deletingRef.current = false
      setDeleting(false)
    }
    forgetAllAnalyses()
    setAnalysis(null)
    setNotice(null)
    setError(null)
    setStatus('deleted')
    return true
  }, [stopLabelStreams, userId])

  const loading = status === 'loading'
  return {
    data,
    loading,
    error,
    refetch: () => setRun(r => ({ mode: 'compute', n: r.n + 1 })),
    progress: steps,
    refreshing,
    onRefresh: () => setRun(r => ({ mode: 'refresh', n: r.n + 1 })),
    onDeleteData: deleteData,
    deleted: status === 'deleted',
    deleting,
    /** A load, save or delete is under way: "Delete my data" waits until it is done. */
    busy: loading || refreshing || saving || deleting,
    notice,
    onDismissNotice: () => setNotice(null),
  }
}

/** The saved analysis to show: this browser's id first, then the account's latest. */
async function restore(userId, signal, alive) {
  const saved = savedAnalysisFor(userId)
  if (saved) {
    try {
      return usable(await apiJson(`/api/analyses/${saved.id}`, { signal }))
    } catch (err) {
      if (err.status === 401) throw err
      if (err.status === 404 && alive()) forgetAnalysis(saved.id)
    }
  } else {
    warmUpEngine() // likely a new analysis: start the worker while we ask
  }
  try {
    const record = usable(await apiJson('/api/analyses/latest', { signal }))
    if (record && alive()) rememberAnalysis({ id: record.id, user: userId, expires_at: record.expires_at })
    return record
  } catch (err) {
    if (err.status === 401) throw err
    return null // none, or the store is unavailable: compute afresh
  }
}

function usable(record) {
  return record?.payload?.version === 1 && record.payload.tracks?.length ? record : null
}
