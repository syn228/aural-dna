/**
 * Genre tags per artist for /api/tags.
 *
 * Lookup order, per artist:
 *   1. the shared artist_tags cache (fresh for 90 days; 7 for "unknown");
 *   2. Last.fm artist.getTopTags, when LASTFM_API_KEY is set, keeping
 *      genre-like tags only (no "seen live", years, nationalities…);
 *   3. the LLM (today's enrichment prompt), ten artists per call, several
 *      calls in parallel, each taken from the daily LLM budget.
 * New results are written back to the cache.
 *
 * Every tag, whatever its source, goes through normaliseTag so Last.fm's
 * "Hip-Hop" and the LLM's "hip hop" end up as one genre column.
 */
import type OpenAI from 'openai'
import { deps } from './deps.js'
import { mapLimit } from './pool.js'
import type { ArtistTagRow } from './repo/types.js'

export const MAX_ARTISTS = 200
export const MAX_ARTIST_NAME_LENGTH = 200
export const CACHE_TTL_DAYS = 90
/** An artist nobody could tag is asked about again after this many days. */
export const EMPTY_CACHE_TTL_DAYS = 7
export const MAX_TAGS_PER_ARTIST = 6
export const LASTFM_MAX_TAGS = 5
/** Fewer genre-like Last.fm tags than this: ask the LLM instead. */
export const LASTFM_MIN_TAGS = 2
/** Last.fm weights tags 0..100 relative to the artist's top tag. */
export const LASTFM_MIN_COUNT = 10
export const LASTFM_CONCURRENCY = 10
export const LASTFM_TIMEOUT_MS = 4_000
export const LASTFM_API = 'https://ws.audioscrobbler.com/2.0/'
export const LLM_CHUNK_SIZE = 10
/**
 * LLM calls in flight per request. 8 rather than 6 so a typical library
 * (~70 artists = 7 chunks) is tagged in one round of calls, not two.
 */
export const LLM_CONCURRENCY = 8

const DAY_MS = 24 * 3600 * 1000

// Same wording as backend/app/services/enrichment.py
export const ENRICHMENT_SYSTEM_PROMPT =
  'You are a music genre expert. Given a list of music artist names, return a ' +
  'JSON object mapping each artist name exactly as given to an array of 3-5 ' +
  'concise genre and style descriptors (e.g. "indie rock", "synth pop", ' +
  '"jazz fusion"). Use lowercase, specific genre names. If an artist is ' +
  'completely unknown to you, return an empty array for them.'

export function enrichmentUserMessage(names: string[]): string {
  return `Return genres for these artists as a JSON object:\n${JSON.stringify(names)}`
}

/** Cache key: Unicode-normalised, trimmed, single-spaced, lowercase. */
export function artistKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

/** A name /api/tags accepts: a non-blank string of at most MAX_ARTIST_NAME_LENGTH characters. */
export function isTaggableName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && name.length <= MAX_ARTIST_NAME_LENGTH
}

// ---------------------------------------------------------------------------
// Tag normalisation and Last.fm filtering
// ---------------------------------------------------------------------------

const ALIASES: Record<string, string> = {
  'hip-hop': 'hip hop',
  hiphop: 'hip hop',
  rnb: 'r&b',
  "r'n'b": 'r&b',
  'r n b': 'r&b',
  'r and b': 'r&b',
  synthpop: 'synth pop',
  'synth-pop': 'synth pop',
  'trip-hop': 'trip hop',
  'electro pop': 'electropop',
  'post punk': 'post-punk',
  'k pop': 'k-pop',
  kpop: 'k-pop',
}

export const MAX_TAG_LENGTH = 40
/**
 * What a stored tag may contain: lowercase letters (accented ones too),
 * digits, spaces and & ' . / + -. Tags are shared by every user for 90 days
 * and partly written by an LLM, so anything else (markup, URLs, quotes,
 * emoji, other scripts) is dropped rather than stored.
 */
const TAG_CHARS = /^[\p{Ll}0-9 &'./+-]+$/u

/**
 * Lowercase, trimmed, single-spaced, common spellings unified; null if
 * empty, longer than MAX_TAG_LENGTH or outside the TAG_CHARS allowlist.
 */
export function normaliseTag(tag: unknown): string | null {
  if (typeof tag !== 'string') return null
  const t = tag.normalize('NFKC').replace(/[\u2018\u2019\u02bc]/g, "'").trim().replace(/\s+/g, ' ').toLowerCase()
  if (!t || t.length > MAX_TAG_LENGTH || !TAG_CHARS.test(t)) return null
  return ALIASES[t] ?? t
}

function uniqueTags(tags: Iterable<unknown>, max: number): string[] {
  const out: string[] = []
  for (const raw of tags) {
    const t = normaliseTag(raw)
    if (t && !out.includes(t)) out.push(t)
    if (out.length >= max) break
  }
  return out
}

/** Last.fm tags that say nothing about genre. */
const JUNK_TAGS = new Set([
  'seen live', 'live', 'favorites', 'favourites', 'favorite', 'favourite', 'my favorites', 'my favourites',
  'favorite artists', 'favourite artists', 'favorite bands', 'favourite bands', 'love', 'loved', 'love it',
  'awesome', 'amazing', 'beautiful', 'cool', 'best', 'good', 'great', 'genius', 'legend', 'legends',
  'albums i own', 'under 2000 listeners', 'spotify', 'check out', 'vinyl', 'all', 'music', 'other', 'misc',
  'unknown', 'various artists', 'cover', 'covers', 'male vocalists', 'female vocalists', 'male vocalist',
  'female vocalist', 'male vocals', 'female vocals', 'singer', 'band', 'bands', 'artist', 'artists',
  'wishlist', 'to listen', 'radio', 'mellow', 'sad', 'happy', 'sexy', 'party', 'relax', 'relaxing',
  'romantic', 'emotional', 'melancholic', 'melancholy', 'energetic', 'epic', 'fun', 'catchy', 'chill',
  'guitar', 'piano', 'oldies', 'classic', 'classics', 'hot', 'new', 'old', 'top', 'hits', 'soundcloud',
  'youtube', 'tiktok', 'viral',
])

/** Nationalities, countries and cities: where an artist is from, not what they play. */
const PLACE_TAGS = new Set([
  'american', 'usa', 'us', 'america', 'british', 'uk', 'english', 'england', 'scottish', 'scotland', 'welsh',
  'wales', 'irish', 'ireland', 'canadian', 'canada', 'australian', 'australia', 'new zealand', 'nz',
  'swedish', 'sweden', 'norwegian', 'norway', 'finnish', 'finland', 'danish', 'denmark', 'icelandic',
  'iceland', 'german', 'germany', 'deutsch', 'french', 'france', 'italian', 'italy', 'spanish', 'spain',
  'portuguese', 'portugal', 'dutch', 'netherlands', 'belgian', 'belgium', 'swiss', 'austrian', 'polish',
  'poland', 'russian', 'russia', 'ukrainian', 'greek', 'turkish', 'japanese', 'japan', 'korean', 'korea',
  'south korea', 'chinese', 'china', 'taiwanese', 'indian', 'india', 'brazilian', 'brazil', 'mexican',
  'mexico', 'argentinian', 'argentina', 'chilean', 'colombian', 'colombia', 'cuban', 'puerto rico',
  'puerto rican', 'jamaican', 'jamaica', 'african', 'nigerian', 'nigeria', 'south african', 'ghanaian',
  'european', 'scandinavian', 'nordic', 'new york', 'nyc', 'london', 'los angeles', 'la', 'atlanta',
  'chicago', 'detroit', 'seattle', 'manchester', 'bristol', 'berlin', 'paris', 'montreal', 'toronto',
  'melbourne', 'sydney', 'tokyo', 'seoul', 'stockholm', 'oslo', 'brooklyn', 'california', 'texas',
])

const YEAR_LIKE = /^(?:\d{2}|\d{4})'?s?$|^(?:19|20)\d{2}s?$|^\d{2}'s$/

export function isGenreLike(tag: string, artistName: string): boolean {
  if (JUNK_TAGS.has(tag) || PLACE_TAGS.has(tag) || YEAR_LIKE.test(tag)) return false
  if (tag.split(' ').length > 5) return false
  const artist = artistKey(artistName)
  if (artist && (tag === artist || tag.includes(artist))) return false
  return /[a-z]/.test(tag)
}

export interface LastfmTag {
  name?: unknown
  count?: unknown
}

/** Genre-like Last.fm tags, by weight, at most LASTFM_MAX_TAGS. */
export function filterLastfmTags(tags: LastfmTag[], artistName: string): string[] {
  const weighted = tags
    .map((t, i) => ({ tag: normaliseTag(t?.name), count: Number(t?.count ?? 0), i }))
    .filter((t): t is { tag: string; count: number; i: number } => !!t.tag && t.count >= LASTFM_MIN_COUNT)
    .sort((a, b) => b.count - a.count || a.i - b.i)
  const out: string[] = []
  for (const { tag } of weighted) {
    if (!out.includes(tag) && isGenreLike(tag, artistName)) out.push(tag)
    if (out.length >= LASTFM_MAX_TAGS) break
  }
  return out
}

/** Genre-like top tags for an artist, or null if Last.fm has none (or can't be reached). */
export async function lastfmTopTags(name: string, apiKey: string): Promise<string[] | null> {
  const params = new URLSearchParams({ method: 'artist.gettoptags', artist: name, autocorrect: '1', api_key: apiKey, format: 'json' })
  try {
    const response = await deps().fetch(`${LASTFM_API}?${params}`, { signal: AbortSignal.timeout(LASTFM_TIMEOUT_MS) })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return null
    }
    const data = (await response.json()) as { error?: unknown; toptags?: { tag?: unknown } }
    if (data?.error || !data?.toptags) return null
    const raw = data.toptags.tag
    const tags = Array.isArray(raw) ? raw : raw ? [raw] : [] // a single tag comes as an object
    const filtered = filterLastfmTags(tags as LastfmTag[], name)
    return filtered.length >= LASTFM_MIN_TAGS ? filtered : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// LLM
// ---------------------------------------------------------------------------

/** One enrichment call: genres for up to LLM_CHUNK_SIZE artists (missing ones get []). */
export async function llmTagChunk(
  client: OpenAI,
  model: string,
  names: string[],
  signal?: AbortSignal,
): Promise<Map<string, string[]>> {
  const completion = await client.chat.completions.create(
    {
      model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: ENRICHMENT_SYSTEM_PROMPT },
        { role: 'user', content: enrichmentUserMessage(names) },
      ],
      temperature: 0.2, // low temperature for consistent, factual genre labels
    },
    { signal },
  )
  let parsed: Record<string, unknown> = {}
  try {
    const value = JSON.parse(completion.choices[0]?.message?.content || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
  } catch {
    console.warn('[api] OpenAI returned invalid JSON for genre tags; treating the chunk as unknown artists')
  }
  // Match names exactly as given, then by normalised name (models sometimes change case)
  const byKey = new Map(Object.entries(parsed).map(([k, v]) => [artistKey(k), v]))
  return new Map(
    names.map(name => {
      const value = name in parsed ? parsed[name] : byKey.get(artistKey(name))
      return [name, Array.isArray(value) ? uniqueTags(value, MAX_TAGS_PER_ARTIST) : []]
    }),
  )
}

// ---------------------------------------------------------------------------
// The lookup
// ---------------------------------------------------------------------------

export interface TagStats {
  requested: number
  cache: number
  lastfm: number
  llm: number
  untagged: number
}

export interface TagLookupResult {
  /** Keyed by artist name as requested. */
  tags: Record<string, string[]>
  stats: TagStats
  /** Artists that needed the LLM but were not sent (limit or budget). */
  denied: number
  denyReason: 'rate_limit' | 'budget' | null
  retryAfter: number
}

export interface TagLookupOptions {
  lastfmApiKey: string | null
  openai: OpenAI | null
  model: string
  /** Called once, before the first LLM call: the per-user rate limit. */
  allowLlmRequest: () => Promise<{ allowed: boolean; retryAfter: number }>
  /** Called before each LLM call: the daily budget. */
  takeLlmCall: () => Promise<boolean>
  /** Retry-After for a spent daily budget. */
  budgetRetryAfter: () => number
  /** Stop waiting for LLM calls after this (whole-request deadline). */
  llmDeadlineMs?: number
}

function isFresh(row: ArtistTagRow, now: number): boolean {
  const ttl = (row.tags.length > 0 ? CACHE_TTL_DAYS : EMPTY_CACHE_TTL_DAYS) * DAY_MS
  return now - Date.parse(row.updated_at) < ttl
}

export async function lookupTags(artists: string[], options: TagLookupOptions): Promise<TagLookupResult> {
  const { now, repo } = { now: deps().now(), repo: deps().repo() }
  // One entry per normalised name; the response repeats it for every spelling asked
  const names = new Map<string, string>()
  for (const a of artists) if (!names.has(artistKey(a))) names.set(artistKey(a), a)
  const keys = [...names.keys()]

  const found = new Map<string, { tags: string[]; source: 'cache' | 'lastfm' | 'llm' }>()
  const stale = new Map<string, string[]>()
  try {
    for (const row of await repo.getArtistTags(keys)) {
      if (isFresh(row, now)) found.set(row.artist_key, { tags: row.tags, source: 'cache' })
      else stale.set(row.artist_key, row.tags)
    }
  } catch (err) {
    console.error(`[api] artist_tags read failed: ${err instanceof Error ? err.message : err}`)
  }

  const toWrite: Omit<ArtistTagRow, 'updated_at'>[] = []
  const missing = keys.filter(k => !found.has(k))

  // Last.fm and the LLM overlap: misses are batched into LLM chunks as they come
  const llmQueue: string[] = []
  const llmCalls: Promise<void>[] = []
  let llmGate: Promise<boolean> | null = null
  let denied = 0
  let denyReason: TagLookupResult['denyReason'] = null
  let retryAfter = 0
  let inFlight = 0
  const waiting: (() => void)[] = []
  const deadline = AbortSignal.timeout(options.llmDeadlineMs ?? 45_000)

  const runChunk = async (batch: string[]) => {
    if (!(await (llmGate ??= options.allowLlmRequest().then(r => {
      if (!r.allowed) {
        denyReason = 'rate_limit'
        retryAfter = r.retryAfter
      }
      return r.allowed
    })))) {
      denied += batch.length
      return
    }
    while (inFlight >= LLM_CONCURRENCY) await new Promise<void>(r => waiting.push(r))
    inFlight++
    try {
      if (!(await options.takeLlmCall())) {
        denied += batch.length
        denyReason ??= 'budget'
        retryAfter = Math.max(retryAfter, options.budgetRetryAfter())
        return
      }
      const names_ = batch.map(k => names.get(k)!)
      const result = await llmTagChunk(options.openai!, options.model, names_, deadline)
      for (const key of batch) {
        const tags = result.get(names.get(key)!) ?? []
        found.set(key, { tags, source: 'llm' })
        toWrite.push({ artist_key: key, tags, source: 'llm' })
      }
    } catch (err) {
      console.warn(`[api] LLM tagging failed for ${batch.length} artists: ${err instanceof Error ? err.message : err}`)
    } finally {
      inFlight--
      waiting.shift()?.()
    }
  }
  const flush = (all: boolean) => {
    while (llmQueue.length >= LLM_CHUNK_SIZE || (all && llmQueue.length > 0)) {
      llmCalls.push(runChunk(llmQueue.splice(0, LLM_CHUNK_SIZE)))
    }
  }
  const needsLlm = (key: string) => {
    if (!options.openai) return
    llmQueue.push(key)
    flush(false)
  }

  if (options.lastfmApiKey) {
    const apiKey = options.lastfmApiKey
    await mapLimit(missing, LASTFM_CONCURRENCY, async key => {
      const tags = await lastfmTopTags(names.get(key)!, apiKey)
      if (tags) {
        found.set(key, { tags, source: 'lastfm' })
        toWrite.push({ artist_key: key, tags, source: 'lastfm' })
      } else {
        needsLlm(key)
      }
    })
  } else {
    for (const key of missing) needsLlm(key)
  }
  flush(true)
  await Promise.all(llmCalls)

  // Last resort for anything still missing: tags that are past their refresh date
  for (const [key, tags] of stale) if (!found.has(key) && tags.length) found.set(key, { tags, source: 'cache' })

  if (toWrite.length) {
    try {
      await repo.upsertArtistTags(toWrite)
    } catch (err) {
      console.error(`[api] artist_tags write failed: ${err instanceof Error ? err.message : err}`)
    }
  }

  const stats: TagStats = { requested: keys.length, cache: 0, lastfm: 0, llm: 0, untagged: 0 }
  const tags: Record<string, string[]> = {}
  for (const artist of artists) {
    const hit = found.get(artistKey(artist))
    tags[artist] = hit?.tags ?? []
  }
  for (const key of keys) {
    const hit = found.get(key)
    if (!hit || hit.tags.length === 0) stats.untagged++
    else stats[hit.source]++
  }
  return { tags, stats, denied, denyReason, retryAfter }
}
