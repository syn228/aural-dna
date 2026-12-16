/**
 * Promise-based client for the taste-engine worker.
 *
 *   const { analyseTracks } = await import('./engine/client')
 *   const result = await analyseTracks(tracks)   // { by_k, timings, meta }
 *
 * The worker script is only fetched when the first analysis is requested.
 */
import type { EngineOptions, EngineRequest, EngineResponse, EngineResult, EngineTrack } from './types.ts'

export type { EngineOptions, EngineResult, EngineTrack } from './types.ts'

export interface TimedEngineResult extends EngineResult {
  /** Main-thread wall time for the request (includes worker start-up and messaging). */
  wallMs: number
}

export interface EngineClient {
  analyse(tracks: EngineTrack[], options?: EngineOptions): Promise<TimedEngineResult>
  terminate(): void
}

interface Pending {
  resolve: (result: TimedEngineResult) => void
  reject: (error: Error) => void
  start: number
}

export function createEngineClient(): EngineClient {
  let worker: Worker | null = null
  let nextId = 1
  const pending = new Map<number, Pending>()

  const failAll = (error: Error) => {
    for (const p of pending.values()) p.reject(error)
    pending.clear()
  }

  const ensureWorker = (): Worker => {
    if (worker) return worker
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (event: MessageEvent<EngineResponse>) => {
      const msg = event.data
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      if (msg.type === 'result') p.resolve({ ...msg.result, wallMs: performance.now() - p.start })
      else p.reject(new Error(msg.message))
    }
    w.onerror = event => {
      event.preventDefault()
      failAll(new Error(event.message || 'The analysis worker failed to start.'))
      w.terminate()
      worker = null
    }
    worker = w
    return w
  }

  return {
    analyse(tracks, options) {
      return new Promise<TimedEngineResult>((resolve, reject) => {
        const id = nextId++
        pending.set(id, { resolve, reject, start: performance.now() })
        const request: EngineRequest = { id, type: 'analyse', tracks, options }
        try {
          ensureWorker().postMessage(request)
        } catch (err) {
          pending.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    },
    terminate() {
      failAll(new Error('The analysis worker was stopped.'))
      worker?.terminate()
      worker = null
    },
  }
}

let shared: EngineClient | null = null

/** Analyse with a shared, lazily started worker. */
export function analyseTracks(tracks: EngineTrack[], options?: EngineOptions): Promise<TimedEngineResult> {
  shared ??= createEngineClient()
  return shared.analyse(tracks, options)
}
