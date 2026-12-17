/**
 * POST /api/tags  { artists: string[], artists_token: string }  (at most 200 distinct names)
 *   → { tags: { <artist>: string[] }, stats, partial?, detail? }
 *
 * `artists_token` comes from GET /api/library/spotify and signs the artist
 * names Spotify returned to this user (_lib/artistSet.ts). Every name sent
 * must be in that set: anything else, or a missing, altered, expired or
 * someone else's token, is a 400 before any lookup.
 *
 * Genre tags per artist: shared cache → Last.fm (if LASTFM_API_KEY is set)
 * → LLM in parallel chunks, within a deadline; see _lib/tags.ts. Needs a
 * session. Every name not in the cache counts against the per-user and
 * per-IP rate limits (cache hits are free); each LLM call is taken from the
 * daily LLM budgets (global, and the user's own). When a limit or the deadline stops part of the work,
 * the answer is partial (`partial: true`, with a `detail` to show) or, if a
 * limit left nothing at all tagged, 429 with Retry-After.
 *
 * When the browser goes away (request.signal, which Vercel aborts on a
 * disconnect: vercel.json "supportsCancellation"), every lookup stops and no
 * more LLM calls are taken from the budgets.
 */
import { verifyArtistSet } from './_lib/artistSet.js'
import { getConfig, sessionSecret } from './_lib/config.js'
import { deps } from './_lib/deps.js'
import { HttpError, assertSameSite, json, readJson, route } from './_lib/http.js'
import { LIMITS, LLM_CAP_MESSAGE, checkLimit, secondsUntilUtcMidnight, takeLlmBudget, tooManyRequests } from './_lib/limits.js'
import { openaiClient } from './_lib/llm.js'
import { ownerKey, requireSession } from './_lib/session.js'
import { MAX_ARTISTS, MAX_ARTIST_NAME_LENGTH, artistKey, isTaggableName, lookupTags } from './_lib/tags.js'

const TIMED_OUT = 'Some artists took too long to tag, so their tracks are left out this time.'
// 200 names of up to 200 characters, plus the token
const MAX_BODY_BYTES = 160 * 1024

function parseArtists(body: unknown): string[] {
  const artists = (body as { artists?: unknown } | null)?.artists
  if (!Array.isArray(artists) || artists.length === 0) {
    throw new HttpError(400, 'Send { "artists": [...] } with at least one artist name.')
  }
  const out: string[] = []
  const keys = new Set<string>()
  for (const a of artists) {
    if (!isTaggableName(a)) {
      throw new HttpError(400, `Artist names must be non-empty strings of at most ${MAX_ARTIST_NAME_LENGTH} characters.`)
    }
    out.push(a)
    keys.add(artistKey(a))
  }
  if (keys.size > MAX_ARTISTS || out.length > MAX_ARTISTS * 2) {
    throw new HttpError(400, `Too many artists: at most ${MAX_ARTISTS} per request.`)
  }
  return out
}

export const POST = route(async ctx => {
  assertSameSite(ctx.request)
  const config = getConfig()
  const session = await requireSession(ctx, config)
  const owner = ownerKey(config, session)
  const body = await readJson(ctx.request, MAX_BODY_BYTES)
  const artists = parseArtists(body)
  const signed = verifyArtistSet(sessionSecret(config), owner, (body as { artists_token?: unknown }).artists_token, deps().now())
  if (!signed.ok) {
    throw new HttpError(
      400,
      signed.reason === 'expired'
        ? 'This list of artists has expired — please refresh from Spotify.'
        : 'Send the artists_token from /api/library/spotify with the artists.',
    )
  }
  if (!artists.every(a => signed.has(artistKey(a)))) {
    throw new HttpError(400, 'Only artists from your Spotify library can be tagged.')
  }

  const result = await lookupTags(artists, {
    lastfmApiKey: config.lastfmApiKey,
    openai: openaiClient(config),
    model: config.openaiModel,
    chargeUncached: count => checkLimit('tags', ctx.request, config, owner, count),
    takeLlmCall: () => takeLlmBudget(config, owner),
    budgetRetryAfter: () => secondsUntilUtcMidnight(deps().now()),
    signal: ctx.request.signal,
  })

  if (result.denied > 0) {
    const detail = result.denyReason === 'budget' ? (result.budgetMessage ?? LLM_CAP_MESSAGE) : LIMITS.tags.message
    const tagged = result.stats.requested - result.stats.untagged
    if (tagged === 0) throw tooManyRequests(detail, result.retryAfter)
    return json({ tags: result.tags, stats: result.stats, partial: true, detail })
  }
  if (result.timedOut > 0) return json({ tags: result.tags, stats: result.stats, partial: true, detail: TIMED_OUT })
  return json({ tags: result.tags, stats: result.stats })
})
