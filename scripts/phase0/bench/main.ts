/**
 * Bench page for scripts/phase0/browser_bench.mjs (not part of the app).
 * Uses the same worker + client as the app, built by Vite the same way.
 */
import { createEngineClient } from '../../../frontend/src/engine/client.ts'
import { runEngine } from '../../../frontend/src/engine/engine.ts'
import type { EngineOptions, EngineResult, EngineTrack } from '../../../frontend/src/engine/types.ts'

function digest(result: EngineResult) {
  return {
    labels: Object.fromEntries(Object.entries(result.by_k).map(([k, b]) => [k, b.points.map(p => p.cluster)])),
    coords: result.by_k['5'].points.map(p => [p.x, p.y]),
  }
}

const bench = {
  /** Runs in the Web Worker (as the app does); wall time includes messaging. */
  async worker(tracks: EngineTrack[], reps: number, options?: EngineOptions) {
    const client = createEngineClient()
    const runs = []
    let last: EngineResult | null = null
    for (let r = 0; r < reps; r++) {
      const result = await client.analyse(tracks, options)
      runs.push({ wall_ms: result.wallMs, ...result.timings })
      last = result
    }
    client.terminate()
    return { runs, ...digest(last!) }
  },
  /** Runs on the page's main thread (for throttling, which targets the page). */
  mainThread(tracks: EngineTrack[], reps: number, options?: EngineOptions) {
    const runs = []
    let last: EngineResult | null = null
    for (let r = 0; r < reps; r++) {
      const t0 = performance.now()
      last = runEngine(tracks, options)
      runs.push({ wall_ms: performance.now() - t0, ...last.timings })
    }
    return { runs, ...digest(last!) }
  },
}

;(window as unknown as { bench: typeof bench }).bench = bench
document.title = 'bench ready'
