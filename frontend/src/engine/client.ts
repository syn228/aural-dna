/**
 * Promise-based client for the taste-engine worker.
 *
 *   const { analyseTracks } = await import('./engine/client')
 *   const result = await analyseTracks(tracks)   // { by_k, timings, meta }
 *
 * The worker script is only fetched when the first analysis is requested.
 * Failure handling:
 * - a worker error or an undeliverable reply (messageerror) fails every
 *   request in flight and drops the worker; the next request starts a new one;
 * - a request can have a timeout. The worker runs requests one at a time and
 *   reports when it starts each one; the timeout counts from then, so time
 *   spent queued behind other requests (or waiting for the worker to load)
 *   does not count, and a timeout always refers to the request that is
 *   running. When it expires, that request fails with a TimeoutError, the
 *   worker is terminated (a running analysis cannot be interrupted otherwise)
 *   and the requests queued behind it are re-sent to a new worker. Each
 *   request is re-sent at most once: if another timeout restarts the worker
 *   while it waits again, it fails (InterruptedError) instead. A request
 *   without a timeout that never finishes holds up the requests behind it,
 *   whose timeouts have not started;
 * - the worker is terminated after a while without requests (default 60 s)
 *   to give its memory back, and started again on demand.
 */
import type { EngineOptions, EngineRequest, EngineResponse, EngineResult, EngineTrack } from './types.ts'

export type { EngineOptions, EngineResult, EngineTrack } from './types.ts'

export interface TimedEngineResult extends EngineResult {
  /** Main-thread wall time for the request (includes queueing, worker start-up and messaging). */
  wallMs: number
}

export interface EngineClientOptions {
  /** Terminate the worker after this many ms with no request in flight (default 60 000; 0 = never). */
  idleTimeoutMs?: number
  /** Default per-request timeout in ms, counted from when the worker starts the request (default: none). */
  timeoutMs?: number
}

export interface AnalyseRequestOptions {
  /**
   * Fail the request, and restart the worker, if no answer comes within this
   * many ms of the worker starting it (queueing behind other requests does not count).
   */
  timeoutMs?: number
}

export interface EngineClient {
  analyse(tracks: EngineTrack[], options?: EngineOptions, request?: AnalyseRequestOptions): Promise<TimedEngineResult>
  terminate(): void
}

export const DEFAULT_IDLE_TIMEOUT_MS = 60_000
/** How often one request may be re-sent to a new worker after another request timed out. */
export const MAX_RESENDS = 1

interface Pending {
  request: EngineRequest
  resolve: (result: TimedEngineResult) => void
  reject: (error: Error) => void
  start: number
  timeoutMs: number | undefined
  /** Runs from the worker's 'started' message for this request. */
  timer: ReturnType<typeof setTimeout> | null
  /** Times this request was re-sent to a new worker because another one timed out. */
  resends: number
}

function timeoutError(ms: number): Error {
  const error = new Error(`The analysis did not finish within ${Math.round(ms / 1000)} s and was stopped.`)
  error.name = 'TimeoutError'
  return error
}

function interruptedError(): Error {
  const error = new Error(
    `The analysis was not run: the worker was restarted ${MAX_RESENDS + 1} times while it waited, ` +
      'because analyses ahead of it took too long.',
  )
  error.name = 'InterruptedError'
  return error
}

export function createEngineClient(clientOptions: EngineClientOptions = {}): EngineClient {
  const { idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, timeoutMs: defaultTimeoutMs } = clientOptions
  let worker: Worker | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let nextId = 1
  const pending = new Map<number, Pending>()

  const clearIdle = () => {
    if (idleTimer !== null) clearTimeout(idleTimer)
    idleTimer = null
  }

  const stopWorker = () => {
    clearIdle()
    worker?.terminate()
    worker = null
  }

  /** Once nothing is in flight, stop the worker after the idle period. */
  const scheduleIdle = () => {
    clearIdle()
    if (pending.size > 0 || !worker || !(idleTimeoutMs > 0)) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (pending.size === 0) stopWorker()
    }, idleTimeoutMs)
  }

  const settle = (id: number): Pending | undefined => {
    const p = pending.get(id)
    if (!p) return undefined
    pending.delete(id)
    if (p.timer !== null) clearTimeout(p.timer)
    scheduleIdle()
    return p
  }

  const failAll = (error: Error) => {
    const all = [...pending.values()]
    pending.clear()
    for (const p of all) {
      if (p.timer !== null) clearTimeout(p.timer)
      p.reject(error)
    }
  }

  /** The worker has begun this request: start its timeout, if it has one. */
  const startTimer = (id: number) => {
    const p = pending.get(id)
    if (!p || p.timeoutMs === undefined || !(p.timeoutMs > 0)) return
    if (p.timer !== null) clearTimeout(p.timer)
    const ms = p.timeoutMs
    p.timer = setTimeout(() => {
      if (pending.get(id) !== p) return
      pending.delete(id)
      p.timer = null
      p.reject(timeoutError(ms))
      restart()
      scheduleIdle()
    }, ms)
  }

  const ensureWorker = (): Worker => {
    clearIdle()
    if (worker) return worker
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (event: MessageEvent<EngineResponse>) => {
      if (w !== worker) return // a reply from a worker we already replaced
      const msg = event.data
      if (msg.type === 'started') {
        startTimer(msg.id)
        return
      }
      const p = settle(msg.id)
      if (!p) return
      if (msg.type === 'result') p.resolve({ ...msg.result, wallMs: performance.now() - p.start })
      else p.reject(new Error(msg.message))
    }
    w.onmessageerror = () => {
      if (w !== worker) return
      // The reply could not be deserialised, so we cannot tell which request
      // it answered: fail them all and start afresh next time.
      stopWorker()
      failAll(new Error('The analysis result could not be read.'))
    }
    w.onerror = event => {
      event.preventDefault()
      if (w !== worker) return
      stopWorker()
      failAll(new Error(event.message || 'The analysis worker failed.'))
    }
    worker = w
    return w
  }

  /**
   * Terminate the (busy) worker and re-send the requests still in flight to a
   * new one; a request already re-sent MAX_RESENDS times fails instead.
   */
  const restart = () => {
    stopWorker()
    for (const [id, p] of [...pending]) {
      // Its timeout (if any) starts again when the new worker begins it
      if (p.timer !== null) clearTimeout(p.timer)
      p.timer = null
      if (p.resends >= MAX_RESENDS) {
        pending.delete(id)
        p.reject(interruptedError())
      } else {
        p.resends++
      }
    }
    if (pending.size === 0) return
    try {
      const w = ensureWorker()
      for (const p of pending.values()) w.postMessage(p.request)
    } catch (err) {
      failAll(err instanceof Error ? err : new Error(String(err)))
    }
  }

  return {
    analyse(tracks, options, requestOptions = {}) {
      const timeoutMs = requestOptions.timeoutMs ?? defaultTimeoutMs
      return new Promise<TimedEngineResult>((resolve, reject) => {
        const id = nextId++
        const request: EngineRequest = { id, type: 'analyse', tracks, options }
        const p: Pending = { request, resolve, reject, start: performance.now(), timeoutMs, timer: null, resends: 0 }
        pending.set(id, p)
        try {
          ensureWorker().postMessage(request)
        } catch (err) {
          settle(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    },
    terminate() {
      stopWorker()
      failAll(new Error('The analysis worker was stopped.'))
    },
  }
}

/**
 * The shared client's per-request timeout: far above the times measured in
 * scripts/phase0/results even on a 4x-throttled CPU, so it only stops an
 * analysis that is stuck. Counted from when the worker starts the request.
 */
export const SHARED_TIMEOUT_MS = 120_000

let shared: EngineClient | null = null

/**
 * Analyse with a shared worker, started on first use and stopped after 60 s
 * idle. Each request times out after SHARED_TIMEOUT_MS unless `request` says otherwise.
 */
export function analyseTracks(
  tracks: EngineTrack[],
  options?: EngineOptions,
  request?: AnalyseRequestOptions,
): Promise<TimedEngineResult> {
  shared ??= createEngineClient({ timeoutMs: SHARED_TIMEOUT_MS })
  return shared.analyse(tracks, options, request)
}

/**
 * A small library that exercises every stage (PCA, the UMAP path, KMeans):
 * analysing it once compiles the engine's hot code in the worker.
 */
export const WARM_UP_TRACKS: EngineTrack[] = Array.from({ length: 12 }, (_, i) => ({
  track_id: `warm-up-${i}`,
  track_name: `Warm-up ${i}`,
  artist_name: `Warm-up ${i % 4}`,
  genres: [['rock', 'indie rock'], ['jazz', 'bebop'], ['house', 'techno'], ['folk', 'rock']][i % 4],
  time_ranges: ['short_term'],
}))

/**
 * Start the shared worker now and run a tiny analysis in it, so the worker
 * script is loaded and its code compiled by the time a real analysis
 * arrives (e.g. while the page waits for Spotify and the tags). Never fails.
 */
export function warmUpEngine(): Promise<void> {
  return analyseTracks(WARM_UP_TRACKS, { kValues: [3] }).then(
    () => undefined,
    () => undefined,
  )
}
