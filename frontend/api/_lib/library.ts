/**
 * Turns Spotify's top tracks for the three time ranges into the taste
 * engine's track shape (as backend/app/services/ingest.py did, minus genres,
 * which come from /api/tags): one row per track, tagged with every time
 * range it appeared in, in first-seen order (short → medium → long term).
 */
import type { SpotifyTrack, TimeRange } from './spotify.js'

export const ALLOWLIST_MESSAGE =
  "Spotify refused access to this account's listening data. This live demo only works for " +
  'Spotify accounts the owner has allowlisted — try the sample profile instead.'

export interface LibraryTrack {
  track_id: string
  track_name: string
  artist_name: string
  artist_id: string
  album_art_url: string | null
  spotify_url: string | null
  time_ranges: TimeRange[]
}

export interface LibraryStats {
  total_fetched: number
  total_after_dedup: number
}

export function normaliseTracks(byRange: [TimeRange, SpotifyTrack[]][]): { tracks: LibraryTrack[]; stats: LibraryStats } {
  const seen = new Map<string, LibraryTrack>()
  let fetched = 0
  for (const [range, items] of byRange) {
    for (const item of items) {
      fetched++
      const id = typeof item?.id === 'string' ? item.id : null
      if (!id) continue // local files and unavailable tracks have no id
      const existing = seen.get(id)
      if (existing) {
        if (!existing.time_ranges.includes(range)) existing.time_ranges.push(range)
        continue
      }
      const artist = item.artists?.[0] ?? {}
      // Spotify lists images largest first; index 1 is the ~300 px one
      const images = item.album?.images ?? []
      const art = (images.length > 1 ? images[1] : images[0])?.url ?? null
      seen.set(id, {
        track_id: id,
        track_name: item.name ?? 'Unknown',
        artist_name: artist.name ?? 'Unknown',
        artist_id: artist.id ?? '',
        album_art_url: typeof art === 'string' ? art : null,
        spotify_url: item.external_urls?.spotify ?? null,
        time_ranges: [range],
      })
    }
  }
  const tracks = [...seen.values()]
  return { tracks, stats: { total_fetched: fetched, total_after_dedup: tracks.length } }
}
