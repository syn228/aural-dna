// @vitest-environment happy-dom
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch, apiJson } from '../../live/api'
import { streamLabels } from '../../live/labelsStream'
import { computeAnalysis } from '../../live/pipeline'
import { rememberAnalysis, savedAnalysisFor } from '../../live/storage'
import { useLiveAnalysis } from '../useLiveAnalysis'

vi.mock('../../live/api', () => ({ apiFetch: vi.fn(), apiJson: vi.fn() }))
vi.mock('../../live/pipeline', () => ({ computeAnalysis: vi.fn() }))
vi.mock('../../live/labelsStream', () => ({ streamLabels: vi.fn() }))
vi.mock('../../engine/client', () => ({ warmUpEngine: vi.fn(async () => {}) }))

const USER = { id: 'listener-1' }
const FUTURE = '2099-01-01T00:00:00Z'

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function payload(tag) {
  return {
    version: 1,
    tracks: Array.from({ length: 6 }, (_, i) => ({
      track_id: `${tag}${i}`,
      track_name: `Song ${tag}${i}`,
      artist_name: `Artist ${i}`,
      album_art_url: null,
      spotify_url: null,
      genres: [i % 2 ? 'jazz' : 'techno'],
      time_ranges: ['short_term'],
      x: i,
      y: -i,
    })),
    clusters_by_k: {
      3: { n_clusters: 3, assignments: [0, 1, 2, 0, 1, 2] },
      5: { n_clusters: 5, assignments: [0, 1, 2, 3, 4, 0] },
    },
    explained_variance_pca: 0.5,
    ingest: { total_fetched: 6, total_after_dedup: 6, total_after_drop: 6 },
    meta: { n_dropped: 0, projection: 'pca' },
  }
}

const notFound = () => Object.assign(new Error('Not found.'), { status: 404 })

/** The fake server: `${method} ${path}` → handler; every request is logged in order. */
let routes
let requests
/** Every name stream the hook opened: its AbortSignal, and a way to finish it. */
let streams

beforeEach(() => {
  localStorage.clear()
  routes = new Map()
  requests = []
  streams = []
  const answer = (path, options = {}) => {
    const method = options.method ?? 'GET'
    requests.push(`${method} ${path}`)
    const handler = routes.get(`${method} ${path}`)
    return handler ? handler(options) : Promise.reject(notFound())
  }
  apiJson.mockImplementation(answer)
  apiFetch.mockImplementation(answer)
  streamLabels.mockImplementation((body, onLabel, signal) => {
    const done = deferred()
    streams.push({ signal, onLabel, body, finish: () => done.resolve({ fallback: false }) })
    signal?.addEventListener('abort', () => done.reject(new DOMException('The operation was aborted.', 'AbortError')))
    return done.promise
  })
  computeAnalysis.mockReset()
})

afterEach(() => vi.clearAllMocks())

const render = () => renderHook(({ n, user }) => useLiveAnalysis(n, user), { initialProps: { n: 5, user: USER } })

/** Let pending promises and React updates run. */
const settle = () => act(async () => {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0))
})

describe('useLiveAnalysis: "Delete my data" while work is in flight', () => {
  it('during a refresh: cancels it, and nothing from it is shown, saved or remembered afterwards', async () => {
    rememberAnalysis({ id: 'saved-1', user: USER.id, expires_at: FUTURE })
    routes.set('GET /api/analyses/saved-1', async () => ({ id: 'saved-1', payload: payload('a'), labels: {}, expires_at: FUTURE }))
    routes.set('DELETE /api/analyses', async () => new Response(null, { status: 204 }))
    const computing = deferred()
    let computeSignal
    computeAnalysis.mockImplementation((onSteps, signal) => {
      computeSignal = signal
      onSteps([{ text: 'Fetching your Spotify library…', done: false }])
      return computing.promise // like a pipeline that does not notice the abort
    })

    const { result } = render()
    await waitFor(() => expect(result.current.data?.clusters[0].track_count).toBeGreaterThan(0))
    expect(streams).toHaveLength(1) // names for the restored map are on their way

    act(() => result.current.onRefresh())
    await waitFor(() => expect(result.current.refreshing).toBe(true))
    expect(result.current.busy).toBe(true)

    let deleted
    await act(async () => {
      deleted = await result.current.onDeleteData()
    })
    expect(deleted).toBe(true)
    expect(computeSignal.aborted).toBe(true)
    expect(streams[0].signal.aborted).toBe(true)
    expect(result.current).toMatchObject({ deleted: true, data: null, refreshing: false, busy: false, progress: [] })
    expect(savedAnalysisFor(USER.id)).toBeNull()

    // The refresh "finishes" after the delete: it must change nothing
    await act(async () => computing.resolve({ payload: payload('b'), notice: 'Late notice' }))
    await settle()
    expect(result.current).toMatchObject({ deleted: true, data: null, notice: null })
    expect(requests).not.toContain('POST /api/analyses')
    expect(savedAnalysisFor(USER.id)).toBeNull()
    expect(streams).toHaveLength(1)
  })

  it('right after the first map appears: waits for its save, deletes after it, and forgets it', async () => {
    routes.set('GET /api/analyses/latest', async () => Promise.reject(notFound()))
    const posting = deferred()
    routes.set('POST /api/analyses', () => posting.promise)
    routes.set('DELETE /api/analyses', async () => new Response(null, { status: 204 }))
    computeAnalysis.mockResolvedValue({ payload: payload('a'), notice: null })

    const { result } = render()
    await waitFor(() => expect(result.current.data).not.toBeNull())
    await waitFor(() => expect(requests).toContain('POST /api/analyses'))
    expect(result.current.busy).toBe(true) // the save is in flight: the button waits
    expect(streams).toHaveLength(1)

    let deletion
    act(() => {
      deletion = result.current.onDeleteData()
    })
    await settle()
    expect(streams[0].signal.aborted).toBe(true)
    expect(requests).not.toContain('DELETE /api/analyses') // not before the save has landed
    expect(result.current.deleting).toBe(true)

    await act(async () => {
      posting.resolve({ id: 'new-1', expires_at: FUTURE })
      expect(await deletion).toBe(true)
    })
    await settle()
    expect(requests.indexOf('DELETE /api/analyses')).toBeGreaterThan(requests.indexOf('POST /api/analyses'))
    expect(savedAnalysisFor(USER.id)).toBeNull() // the late save is not remembered
    expect(requests.filter(r => r.startsWith('PATCH'))).toEqual([]) // nor are names saved onto it
    expect(result.current).toMatchObject({ deleted: true, data: null, deleting: false, busy: false })
  })

  it('keeps the map and says so when the delete fails', async () => {
    rememberAnalysis({ id: 'saved-1', user: USER.id, expires_at: FUTURE })
    routes.set('GET /api/analyses/saved-1', async () => ({ id: 'saved-1', payload: payload('a'), labels: {}, expires_at: FUTURE }))
    routes.set('DELETE /api/analyses', async () => Promise.reject(Object.assign(new Error('The server is busy.'), { status: 503 })))

    const { result } = render()
    await waitFor(() => expect(result.current.data).not.toBeNull())
    let deleted
    await act(async () => {
      deleted = await result.current.onDeleteData()
    })
    expect(deleted).toBe(false)
    expect(result.current.data).not.toBeNull()
    expect(result.current.notice).toBe("Couldn't delete your data: The server is busy.")
    expect(result.current).toMatchObject({ deleted: false, deleting: false, busy: false })
  })

  it('starts no name stream while the delete runs; after a failed delete the names for the count on screen are fetched again', async () => {
    rememberAnalysis({ id: 'saved-1', user: USER.id, expires_at: FUTURE })
    routes.set('GET /api/analyses/saved-1', async () => ({ id: 'saved-1', payload: payload('a'), labels: {}, expires_at: FUTURE }))
    const deleting = deferred()
    routes.set('DELETE /api/analyses', () => deleting.promise)
    routes.set('PATCH /api/analyses/saved-1', async () => ({ ok: true }))

    const { result, rerender } = render()
    await waitFor(() => expect(streams).toHaveLength(1))
    let deletion
    act(() => {
      deletion = result.current.onDeleteData()
    })
    await settle()
    expect(result.current.deleting).toBe(true)
    expect(streams[0].signal.aborted).toBe(true)

    // Another archetype count while the delete is under way: no stream for it
    rerender({ n: 3, user: USER })
    await settle()
    expect(streams).toHaveLength(1)

    await act(async () => {
      deleting.reject(Object.assign(new Error('The server is busy.'), { status: 503 }))
      expect(await deletion).toBe(false)
    })
    await settle()
    expect(streams).toHaveLength(2)
    expect(streams[1].signal.aborted).toBe(false)
    expect(streams[1].body.clusters).toHaveLength(3) // for k=3, the count on screen
    await act(async () => {
      for (const c of streams[1].body.clusters) {
        streams[1].onLabel({ cluster_id: c.cluster_id, label: `Name ${c.cluster_id}`, description: 'D.', source: 'llm' })
      }
      streams[1].finish()
    })
    await settle()
    expect(result.current.data.clusters.map(c => c.label)).toEqual(['Name 0', 'Name 1', 'Name 2'])
    expect(requests).toContain('PATCH /api/analyses/saved-1')
  })

  it('after a failed delete, keeps the id of a first save that landed meanwhile, so names are saved onto it', async () => {
    routes.set('GET /api/analyses/latest', async () => Promise.reject(notFound()))
    const posting = deferred()
    routes.set('POST /api/analyses', () => posting.promise)
    routes.set('DELETE /api/analyses', async () => Promise.reject(Object.assign(new Error('The server is busy.'), { status: 503 })))
    routes.set('PATCH /api/analyses/new-1', async () => ({ ok: true }))
    computeAnalysis.mockResolvedValue({ payload: payload('a'), notice: null })

    const { result } = render()
    await waitFor(() => expect(requests).toContain('POST /api/analyses'))
    expect(streams).toHaveLength(1)
    let deletion
    act(() => {
      deletion = result.current.onDeleteData()
    })
    await settle()
    await act(async () => {
      posting.resolve({ id: 'new-1', expires_at: FUTURE })
      expect(await deletion).toBe(false)
    })
    await settle()
    expect(result.current.notice).toBe("Couldn't delete your data: The server is busy.")
    expect(result.current.data).not.toBeNull()
    expect(savedAnalysisFor(USER.id)?.id).toBe('new-1')

    // The names stream again, and are saved onto the analysis that exists
    expect(streams).toHaveLength(2)
    await act(async () => {
      for (const c of streams[1].body.clusters) {
        streams[1].onLabel({ cluster_id: c.cluster_id, label: `Name ${c.cluster_id}`, description: 'D.', source: 'llm' })
      }
      streams[1].finish()
    })
    await settle()
    expect(requests.filter(r => r.startsWith('PATCH'))).toEqual(['PATCH /api/analyses/new-1'])
    expect(result.current).toMatchObject({ deleted: false, deleting: false, busy: false })
  })

  it('a failed delete during the first load ends in an error, not an endless spinner', async () => {
    routes.set('GET /api/analyses/latest', async () => Promise.reject(notFound()))
    routes.set('DELETE /api/analyses', async () => Promise.reject(Object.assign(new Error('Offline.'), { status: undefined })))
    computeAnalysis.mockImplementation(() => new Promise(() => {}))

    const { result } = render()
    await waitFor(() => expect(computeAnalysis).toHaveBeenCalled())
    expect(result.current.loading).toBe(true)
    await act(async () => {
      await result.current.onDeleteData()
    })
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toMatchObject({ message: "Couldn't delete your data: Offline." })
  })
})

describe('useLiveAnalysis: name streams', () => {
  it('are cancelled on unmount (and so on logout)', async () => {
    rememberAnalysis({ id: 'saved-1', user: USER.id, expires_at: FUTURE })
    routes.set('GET /api/analyses/saved-1', async () => ({ id: 'saved-1', payload: payload('a'), labels: {}, expires_at: FUTURE }))
    const { result, unmount } = render()
    await waitFor(() => expect(result.current.data).not.toBeNull())
    expect(streams[0].signal.aborted).toBe(false)
    unmount()
    expect(streams[0].signal.aborted).toBe(true)
  })

  it('for a map that a refresh replaced are cancelled; the new map gets its own', async () => {
    rememberAnalysis({ id: 'saved-1', user: USER.id, expires_at: FUTURE })
    routes.set('GET /api/analyses/saved-1', async () => ({ id: 'saved-1', payload: payload('a'), labels: {}, expires_at: FUTURE }))
    routes.set('POST /api/analyses', async () => ({ id: 'new-1', expires_at: FUTURE }))
    computeAnalysis.mockResolvedValue({ payload: payload('b'), notice: null })

    const { result } = render()
    await waitFor(() => expect(streams).toHaveLength(1))
    act(() => result.current.onRefresh())
    await waitFor(() => expect(streams).toHaveLength(2))
    expect(streams[0].signal.aborted).toBe(true)
    expect(streams[1].signal.aborted).toBe(false)
    expect(streams[1].body.clusters[0].tracks[0].track_id).toMatch(/^b/)

    // Names for the new map arrive and are saved onto it
    await act(async () => {
      for (const c of streams[1].body.clusters) {
        streams[1].onLabel({ cluster_id: c.cluster_id, label: `Name ${c.cluster_id}`, description: 'D.', source: 'llm' })
      }
      streams[1].finish()
    })
    await settle()
    expect(result.current.data.clusters.map(c => c.label)).toEqual(result.current.data.clusters.map(c => `Name ${c.cluster_id}`))
    expect(requests).toContain('PATCH /api/analyses/new-1')
    expect(savedAnalysisFor(USER.id)?.id).toBe('new-1')
    expect(result.current.busy).toBe(false)
  })
})
