/**
 * GET /api/library/spotify → the user's top tracks (short, medium and long
 * term, 50 each, fetched in parallel), deduplicated and tagged with their
 * time ranges: { tracks: LibraryTrack[], stats, artists, artists_token }.
 * No genres: the browser asks /api/tags for those, sending `artists` (the
 * distinct artist names) and `artists_token`, which signs exactly that set
 * for this user for an hour (_lib/artistSet.ts), so /api/tags only tags
 * artists Spotify returned.
 *
 * Spotify failures become friendly errors: 401 ends the session, 403 means
 * the account is not on the app's allowlist, 429 and 5xx ask to retry.
 */
import { signArtistSet } from '../_lib/artistSet.js'
import { getConfig, sessionSecret } from '../_lib/config.js'
import { deps } from '../_lib/deps.js'
import { HttpError, json, route } from '../_lib/http.js'
import { ALLOWLIST_MESSAGE, normaliseTracks } from '../_lib/library.js'
import { enforceLimit } from '../_lib/limits.js'
import { SESSION_EXPIRED, clearSession, freshAccessToken, ownerKey, requireSession } from '../_lib/session.js'
import { TIME_RANGES, UpstreamError, getTopTracks } from '../_lib/spotify.js'
import { artistKey, isTaggableName } from '../_lib/tags.js'

export const GET = route(async ctx => {
  const config = getConfig()
  const session = await requireSession(ctx, config)
  const owner = ownerKey(config, session)
  await enforceLimit('library', ctx.request, config, owner)
  const accessToken = await freshAccessToken(ctx, config, session)

  let results
  try {
    results = await Promise.all(TIME_RANGES.map(async range => [range, await getTopTracks(accessToken, range)] as const))
  } catch (err) {
    if (!(err instanceof UpstreamError)) throw err
    console.warn(`[api] Spotify request failed: ${err.message}`)
    if (err.status === 401) {
      clearSession(ctx)
      throw new HttpError(401, SESSION_EXPIRED)
    }
    if (err.status === 403) throw new HttpError(403, ALLOWLIST_MESSAGE)
    if (err.status === 429) {
      throw new HttpError(503, 'Spotify is rate-limiting requests — please try again in a minute.', {
        'retry-after': err.retryAfter && /^\d+$/.test(err.retryAfter) ? err.retryAfter : '60',
      })
    }
    if (err.status === 0) throw new HttpError(502, "Couldn't reach Spotify — please try again shortly.")
    throw new HttpError(502, "Couldn't fetch your Spotify data — please try again shortly.")
  }

  const { tracks, stats } = normaliseTracks(results.map(([range, items]) => [range, items]))
  if (tracks.length === 0) {
    throw new HttpError(422, "Spotify has no top tracks for this account yet — listen to some music and try again later.")
  }
  const artists = [...new Set(tracks.map(t => t.artist_name))].filter(isTaggableName)
  const artists_token = signArtistSet(sessionSecret(config), owner, artists.map(artistKey), deps().now())
  return json({ tracks, stats, artists, artists_token })
})
