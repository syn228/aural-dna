/**
 * POST /api/tags  { artists: string[] }  (at most 200 distinct names)
 *   → { tags: { <artist>: string[] }, stats, partial?, detail? }
 *
 * Genre tags per artist: shared cache → Last.fm (if LASTFM_API_KEY is set)
 * → LLM in parallel chunks; see _lib/tags.ts. Needs a session. Only the LLM
 * part is rate-limited and taken from the daily LLM budget; when either
 * stops it, the answer is partial (`partial: true`, with a `detail` to show)
 * or, if nothing at all could be tagged, 429 with Retry-After.
 */
import { getConfig } from './_lib/config.js'
import { deps } from './_lib/deps.js'
import { HttpError, assertSameSite, json, readJson, route } from './_lib/http.js'
import { LIMITS, LLM_CAP_MESSAGE, checkLimit, secondsUntilUtcMidnight, takeLlmBudget, tooManyRequests } from './_lib/limits.js'
import { openaiClient } from './_lib/llm.js'
import { ownerKey, requireSession } from './_lib/session.js'
import { MAX_ARTISTS, MAX_ARTIST_NAME_LENGTH, artistKey, lookupTags } from './_lib/tags.js'

const MAX_BODY_BYTES = 64 * 1024

function parseArtists(body: unknown): string[] {
  const artists = (body as { artists?: unknown } | null)?.artists
  if (!Array.isArray(artists) || artists.length === 0) {
    throw new HttpError(400, 'Send { "artists": [...] } with at least one artist name.')
  }
  const out: string[] = []
  const keys = new Set<string>()
  for (const a of artists) {
    if (typeof a !== 'string' || !a.trim() || a.length > MAX_ARTIST_NAME_LENGTH) {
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
  const session = requireSession(ctx, config)
  const owner = ownerKey(config, session)
  const artists = parseArtists(await readJson(ctx.request, MAX_BODY_BYTES))

  const result = await lookupTags(artists, {
    lastfmApiKey: config.lastfmApiKey,
    openai: openaiClient(config),
    model: config.openaiModel,
    allowLlmRequest: () => checkLimit('tags', ctx.request, config, owner),
    takeLlmCall: () => takeLlmBudget(config),
    budgetRetryAfter: () => secondsUntilUtcMidnight(deps().now()),
  })

  if (result.denied > 0) {
    const detail = result.denyReason === 'budget' ? LLM_CAP_MESSAGE : LIMITS.tags.message
    const tagged = result.stats.requested - result.stats.untagged
    if (tagged === 0) throw tooManyRequests(detail, result.retryAfter)
    return json({ tags: result.tags, stats: result.stats, partial: true, detail })
  }
  return json({ tags: result.tags, stats: result.stats })
})
