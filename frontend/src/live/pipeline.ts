/**
 * A fresh analysis of the logged-in user's Spotify library, in the browser:
 *
 *   GET /api/library/spotify → POST /api/tags → taste engine (Web Worker)
 *
 * reporting honest progress steps on the way. Saving the result and
 * fetching archetype names are separate (useLiveAnalysis), so the map can be
 * shown as soon as the engine is done.
 */
import { ApiError, apiJson } from './api.ts'
import { type AnalysisPayload, toPayload } from './payload.ts'
import type { EngineTrack } from '../engine/types.ts'

export interface Step {
  key: 'fetch' | 'tag' | 'map'
  text: string
  done: boolean
}

interface LibraryTrack {
  track_id: string
  track_name: string
  artist_name: string
  album_art_url: string | null
  spotify_url: string | null
  time_ranges: string[]
}

interface LibraryResponse {
  tracks: LibraryTrack[]
  stats: { total_fetched: number; total_after_dedup: number }
  /** The distinct artist names to tag, and the server's signature over them (for /api/tags). */
  artists: string[]
  artists_token: string
}

interface TagsResponse {
  tags: Record<string, string[]>
  stats: { requested: number; untagged: number }
  partial?: boolean
  detail?: string
}

export interface ComputedAnalysis {
  payload: AnalysisPayload
  /** Something the user should know (e.g. some artists could not be tagged today). */
  notice: string | null
}

const NO_GENRES =
  "None of your top tracks could be tagged with genres, so there's nothing to map yet — please try again later."

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export async function computeAnalysis(onSteps: (steps: Step[]) => void, signal?: AbortSignal): Promise<ComputedAnalysis> {
  const steps: Step[] = []
  const begin = (key: Step['key'], text: string) => {
    steps.push({ key, text, done: false })
    onSteps(steps.map(s => ({ ...s })))
  }
  const end = (key: Step['key'], text: string) => {
    Object.assign(steps.find(s => s.key === key)!, { text, done: true })
    onSteps(steps.map(s => ({ ...s })))
  }

  begin('fetch', 'Fetching your top tracks…')
  const library = await apiJson<LibraryResponse>('/api/library/spotify', { signal })
  end('fetch', `Fetched your top ${plural(library.tracks.length, 'track')}`)

  const artists = library.artists
  begin('tag', `Tagging ${plural(artists.length, 'artist')} with genres…`)
  const tagged = await apiJson<TagsResponse>('/api/tags', {
    method: 'POST',
    json: { artists, artists_token: library.artists_token },
    signal,
    timeoutMs: 90_000,
  })
  const untagged = tagged.stats?.untagged ?? 0
  end('tag', untagged ? `Tagged ${artists.length - untagged} of ${plural(artists.length, 'artist')}` : `Tagged ${plural(artists.length, 'artist')}`)

  const tracks: EngineTrack[] = library.tracks.map(t => ({
    track_id: t.track_id,
    track_name: t.track_name,
    artist_name: t.artist_name,
    album_art_url: t.album_art_url,
    spotify_url: t.spotify_url,
    genres: tagged.tags[t.artist_name] ?? [],
    time_ranges: t.time_ranges,
  }))
  if (tracks.filter(t => t.genres.length).length < 2) throw new ApiError(NO_GENRES, 422)

  begin('map', 'Mapping your taste…')
  const { analyseTracks } = await import('../engine/client.ts')
  const result = await analyseTracks(tracks)
  end('map', `Mapped ${plural(result.meta.n_tracks, 'track')}`)

  const notes: string[] = []
  if (tagged.partial && tagged.detail) notes.push(tagged.detail)
  if (result.meta.n_dropped) {
    notes.push(`${plural(result.meta.n_dropped, 'track')} without genre tags ${result.meta.n_dropped === 1 ? 'was' : 'were'} left out.`)
  }
  return { payload: toPayload(result, library.stats), notice: notes.join(' ') || null }
}
