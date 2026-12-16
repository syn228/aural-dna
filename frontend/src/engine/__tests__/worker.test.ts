import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EngineRequest, EngineResponse, EngineTrack } from '../types.ts'

const TRACKS: EngineTrack[] = ['rock', 'rock', 'jazz', 'jazz'].map((genre, i) => ({
  track_id: `t${i}`,
  track_name: `T${i}`,
  artist_name: 'X',
  genres: [genre],
  time_ranges: ['short_term'],
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('worker', () => {
  it("reports 'started' before it answers each request", async () => {
    const posted: EngineResponse[] = []
    const scope: { onmessage: ((event: { data: EngineRequest }) => void) | null; postMessage(m: EngineResponse): void } = {
      onmessage: null,
      postMessage: m => posted.push(m),
    }
    vi.stubGlobal('self', scope)
    await import('../worker.ts')

    scope.onmessage!({ data: { id: 7, type: 'analyse', tracks: TRACKS, options: { kValues: [2], projection: 'pca' } } })
    scope.onmessage!({ data: { id: 8, type: 'analyse', tracks: [] } })
    expect(posted.map(m => [m.id, m.type])).toEqual([[7, 'started'], [7, 'result'], [8, 'started'], [8, 'error']])
  })
})
