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
 * - a request can have a timeout: when it expires, that request fails with a
 *   TimeoutError, the busy worker is terminated (a running analysis cannot be
 *   interrupted otherwise) and the other requests in flight are re-sent to a
 *   new worker;
 * - the worker is terminated after a while without requests (default 60 s)
 *   to give its memory back, and started again on demand.
 */
import type { EngineOptions, EngineRequest, EngineResponse, EngineResult, EngineTrack } from './types.ts'

export type { EngineOptions, EngineResult, EngineTrack } from './types.ts'

export interface TimedEngineResult extends EngineResult {
  /** Main-thread wall time for the request (includes worker start-up and messaging). */
  wallMs: number
}

export interface EngineClientOptions {
  /** Terminate the worker after this many ms with no request in flight (default 60 000; 0 = never). */
  idleTimeoutMs?: number
  /** Default per-request timeout in ms (default: none). */
  timeoutMs?: number
}

export interface AnalyseRequestOptions {
  /** Fail the request, and restart the worker, if no answer comes within this many ms. */
  timeoutMs?: number
}

export interface EngineClient {
  analyse(tracks: EngineTrack[], options?: EngineOptions, request?: AnalyseRequestOptions): Promise<TimedEngineResult>
  terminate(): void
}

export const DEFAULT_IDLE_TIMEOUT_MS = 60_000

interface Pending {
  request: EngineRequest
  resolve: (result: TimedEngineResult) => void
  reject: (error: Error) => void
  start: number
  timer: ReturnType<typeof setTimeout> | null
}

function timeoutError(ms: number): Error {
  const error = new Error(`The analysis did not finish within ${Math.round(ms / 1000)} s and was stopped.`)
  error.name = 'TimeoutError'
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

  const ensureWorker = (): Worker => {
    clearIdle()
    if (worker) return worker
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (event: MessageEvent<EngineResponse>) => {
      if (w !== worker) return // a reply from a worker we already replaced
      const msg = event.data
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

  /** Terminate the (busy) worker and re-send the requests still in flight to a new one. */
  const restart = () => {
    stopWorker()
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
        const p: Pending = { request, resolve, reject, start: performance.now(), timer: null }
        pending.set(id, p)
        try {
          ensureWorker().postMessage(request)
        } catch (err) {
          settle(id)
          reject(err instanceof Error ? err : new Error(String(err)))
          return
        }
        if (timeoutMs !== undefined && timeoutMs > 0) {
          p.timer = setTimeout(() => {
            if (pending.get(id) !== p) return
            pending.delete(id)
            p.timer = null
            reject(timeoutError(timeoutMs))
            restart()
            scheduleIdle()
          }, timeoutMs)
        }
      })
    },
    terminate() {
      stopWorker()
      failAll(new Error('The analysis worker was stopped.'))
    },
  }
}

let shared: EngineClient | null = null

/** Analyse with a shared worker, started on first use and stopped after 60 s idle. */
export function analyseTracks(
  tracks: EngineTrack[],
  options?: EngineOptions,
  request?: AnalyseRequestOptions,
): Promise<TimedEngineResult> {
  shared ??= createEngineClient()
  return shared.analyse(tracks, options, request)
}
