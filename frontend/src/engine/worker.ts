/**
 * Web Worker entry for the taste engine. Loaded lazily by client.ts.
 *
 * Protocol: one request in ({ id, type: 'analyse', tracks, options }), one
 * response out ({ id, type: 'result', result } or { id, type: 'error', message }).
 */
import { runEngine } from './engine.ts'
import type { EngineRequest, EngineResponse } from './types.ts'

// Minimal typing for the dedicated-worker global (the project's lib is DOM)
interface WorkerScope {
  onmessage: ((event: MessageEvent<EngineRequest>) => void) | null
  postMessage(message: EngineResponse): void
}
const scope = self as unknown as WorkerScope

scope.onmessage = event => {
  const request = event.data
  if (request?.type !== 'analyse') return
  try {
    const result = runEngine(request.tracks, request.options)
    scope.postMessage({ id: request.id, type: 'result', result })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    scope.postMessage({ id: request.id, type: 'error', message })
  }
}
