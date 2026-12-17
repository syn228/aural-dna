/**
 * Genre tags per artist for /api/tags.
 *
 * Lookup order, per artist:
 *   1. the shared artist_tags cache (fresh for 90 days; 7 for "unknown");
 *   2. Last.fm artist.getTopTags, when LASTFM_API_KEY is set, keeping
 *      genre-like tags only (no "seen live", years, nationalities…). Last.fm
 *      allows about 5 requests a second per IP, so calls are paced for the
 *      whole instance (4 a second, 4 at a time, first come first served);
 *      its "rate limit exceeded" stops all calls for a minute. A request
 *      spends at most LASTFM_BUDGET_MS on it: as many artists as fit in that
 *      time, after what other requests on the instance have already planned,
 *      go to Last.fm, the rest straight to the LLM;
 *   3. the LLM (today's enrichment prompt), ten artists per call, several
 *      calls in parallel, each taken from the daily LLM budget. Last.fm's
 *      misses wait for a full chunk only while Last.fm calls of the request
 *      are still waiting for their turn: once all have started, the misses
 *      so far go at once, and the last few calls' misses when they are done.
 * Everything happens within TAGS_DEADLINE_MS (no LLM call is started, or
 * taken from the budgets, with less than LLM_MIN_TIME_MS of it left);
 * results are written back to the cache as each part completes, and those
 * writes are kept alive past the response (waitUntil).
 *
 * Every tag, whatever its source, goes through normaliseTag so Last.fm's
 * "Hip-Hop" and the LLM's "hip hop" end up as one genre column.
 */
import type OpenAI from 'openai'
import { finishInBackground } from './background.js'
import { deadline, settleWithin, untilAborted } from './deadline.js'
import { deps } from './deps.js'
import { Pacer, type Plan } from './pace.js'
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
/** Last.fm calls per second and in flight, for the whole instance (its terms: at most ~5/s per IP). */
export const LASTFM_RATE_PER_S = 4
export const LASTFM_CONCURRENCY = 4
/** How long Last.fm is left alone after it says we are too fast (error 29 or HTTP 429). */
export const LASTFM_BREAKER_MS = 60_000
/** Time a request spends on Last.fm lookups. */
export const LASTFM_BUDGET_MS = 3_000
/** Part of that budget kept for the last calls to answer (so they start in time). */
export const LASTFM_ANSWER_ALLOWANCE_MS = 750
export const LASTFM_TIMEOUT_MS = 4_000
export const LASTFM_API = 'https://ws.audioscrobbler.com/2.0/'
export const LASTFM_USER_AGENT = 'AuralDNA/1.0 (+https://aural-dna.vercel.app)'
const LASTFM_RATE_LIMIT_ERROR = 29
const LASTFM_NOT_FOUND_ERROR = 6

/** Shared by every request this instance serves. */
export const lastfmPacer = new Pacer(LASTFM_RATE_PER_S, LASTFM_RATE_PER_S, LASTFM_CONCURRENCY)

/**
 * Every lookup of a request is done or abandoned this long after it starts;
 * cache writes then get up to CACHE_WRITE_GRACE_MS. With the route's own work
 * that stays under ~50 s (the function's maxDuration is 120 s).
 */
export const TAGS_DEADLINE_MS = 45_000
/**
 * How long the response waits for cache writes still under way; they carry
 * on after it (finishInBackground), so the next request usually finds them.
 */
export const CACHE_WRITE_GRACE_MS = 3_000
/** An LLM chunk is not started (nor its call taken from the budgets) with less time than this left. */
export const LLM_MIN_TIME_MS = 5_000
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
export type LastfmResult =
  | { status: 'tags'; tags: string[] }
  /** Last.fm answered, but without enough genre-like tags. */
  | { status: 'none' }
  /** Not asked or no usable answer: rate-limited, out of time, an error. */
  | { status: 'unavailable' }

/**
 * Genre-like top tags for an artist, paced by lastfmPacer. Last.fm's "rate
 * limit exceeded" (error 29, or HTTP 429) opens the breaker for every request
 * of this instance for LASTFM_BREAKER_MS. Gives up when `signal` aborts.
 * The call is one of `plan`'s (lastfmPacer.reserve), if given.
 */
export async function lastfmTopTags(name: string, apiKey: string, signal?: AbortSignal, plan?: Plan): Promise<LastfmResult> {
  if (!(await lastfmPacer.acquire(signal, plan))) return { status: 'unavailable' }
  const call = deadline(LASTFM_TIMEOUT_MS, signal)
  const params = new URLSearchParams({ method: 'artist.gettoptags', artist: name, autocorrect: '1', api_key: apiKey, format: 'json' })
  try {
    const response = await untilAborted(
      deps().fetch(`${LASTFM_API}?${params}`, {
        headers: { 'user-agent': LASTFM_USER_AGENT, accept: 'application/json' },
        signal: call.signal,
      }),
      call.signal,
    )
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 429) tripLastfmBreaker()
      return { status: 'unavailable' }
    }
    const data = (await untilAborted(response.json(), call.signal)) as { error?: unknown; toptags?: { tag?: unknown } }
    if (data?.error === LASTFM_RATE_LIMIT_ERROR) {
      tripLastfmBreaker()
      return { status: 'unavailable' }
    }
    if (data?.error || !data?.toptags) return { status: data?.error === LASTFM_NOT_FOUND_ERROR ? 'none' : 'unavailable' }
    const raw = data.toptags.tag
    const tags = Array.isArray(raw) ? raw : raw ? [raw] : [] // a single tag comes as an object
    const filtered = filterLastfmTags(tags as LastfmTag[], name)
    return filtered.length >= LASTFM_MIN_TAGS ? { status: 'tags', tags: filtered } : { status: 'none' }
  } catch {
    return { status: 'unavailable' }
  } finally {
    call.clear()
    lastfmPacer.release()
  }
}

function tripLastfmBreaker(): void {
  if (!lastfmPacer.isOpen()) console.warn(`[api] Last.fm rate limit hit: not calling it for ${LASTFM_BREAKER_MS / 1000} s`)
  lastfmPacer.trip(LASTFM_BREAKER_MS)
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
      const value = Object.hasOwn(parsed, name) ? parsed[name] : byKey.get(artistKey(name))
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
  /** Artists that were not looked up (rate limit) or not sent to the LLM (a daily budget). */
  denied: number
  denyReason: 'rate_limit' | 'budget' | null
  /** What to tell the user about a spent budget. */
  budgetMessage: string | null
  retryAfter: number
  /** Artists left untagged because the request ran out of time. */
  timedOut: number
}

export interface TagLookupOptions {
  lastfmApiKey: string | null
  openai: OpenAI | null
  model: string
  /**
   * Called once, before any lookup, with the number of names not in the
   * cache: the per-user and per-IP rate limits (cache hits are free).
   */
  chargeUncached: (count: number) => Promise<{ allowed: boolean; retryAfter: number }>
  /** Called before each LLM call: the daily budgets. */
  takeLlmCall: () => Promise<{ allowed: true } | { allowed: false; message: string }>
  /** Retry-After for a spent daily budget. */
  budgetRetryAfter: () => number
  /** Give up on every lookup still running this long after the start (TAGS_DEADLINE_MS). */
  deadlineMs?: number
  /** Time for Last.fm lookups (LASTFM_BUDGET_MS); artists that don't fit go straight to the LLM. */
  lastfmBudgetMs?: number
  /**
   * The client went away (request.signal): stop every lookup at once. Nothing
   * more is charged or taken from the LLM budgets after it aborts.
   */
  signal?: AbortSignal
}

function isFresh(row: ArtistTagRow, now: number): boolean {
  const ttl = (row.tags.length > 0 ? CACHE_TTL_DAYS : EMPTY_CACHE_TTL_DAYS) * DAY_MS
  return now - Date.parse(row.updated_at) < ttl
}

/** artist_tags.artist_key holds at most this many characters (code points). */
export const MAX_ARTIST_KEY_LENGTH = 200

/** Rows whose key fits the database (NFKC can lengthen a name); the rest are not cached. */
export function storableRows<T extends { artist_key: string }>(rows: T[]): T[] {
  return rows.filter(r => Array.from(r.artist_key).length <= MAX_ARTIST_KEY_LENGTH)
}

/**
 * Tags for these artists: cache, then Last.fm (paced, within its budget),
 * then the LLM, all within the request's deadline. Results are written to the
 * cache as each Last.fm round or LLM chunk completes, so work done before a
 * deadline is kept.
 */
export async function lookupTags(artists: string[], options: TagLookupOptions): Promise<TagLookupResult> {
  const { now, repo } = { now: deps().now(), repo: deps().repo() }
  const started = Date.now()
  const overall = deadline(options.deadlineMs ?? TAGS_DEADLINE_MS, options.signal)
  const stopped = () => (options.signal?.aborted ? 'was cancelled' : 'ran out of time')
  // One entry per normalised name; the response repeats it for every spelling asked
  const names = new Map<string, string>()
  for (const a of artists) if (!names.has(artistKey(a))) names.set(artistKey(a), a)
  const keys = [...names.keys()]

  const found = new Map<string, { tags: string[]; source: 'cache' | 'lastfm' | 'llm' }>()
  const stale = new Map<string, string[]>()
  let denied = 0
  let denyReason: TagLookupResult['denyReason'] = null
  let budgetMessage: string | null = null
  let retryAfter = 0
  let timedOut = 0
  const writes: Promise<void>[] = []
  const write = (rows: Omit<ArtistTagRow, 'updated_at'>[]) => {
    const storable = storableRows(rows)
    if (storable.length === 0) return
    const written = repo.upsertArtistTags(storable).catch(err => {
      console.error(`[api] artist_tags write failed: ${err instanceof Error ? err.message : err}`)
    })
    writes.push(written)
    finishInBackground(written) // even if the response goes first, or the client leaves
  }

  try {
    if (overall.signal.aborted) throw overall.signal.reason // gone before we started: no reads, no charges
    try {
      for (const row of await untilAborted(repo.getArtistTags(keys), overall.signal)) {
        if (isFresh(row, now)) found.set(row.artist_key, { tags: row.tags, source: 'cache' })
        else stale.set(row.artist_key, row.tags)
      }
    } catch (err) {
      console.error(`[api] artist_tags read failed: ${err instanceof Error ? err.message : err}`)
    }

    const missing = keys.filter(k => !found.has(k))
    let charge = { allowed: true, retryAfter: 0 }
    if (missing.length && !overall.signal.aborted) {
      try {
        charge = await untilAborted(options.chargeUncached(missing.length), overall.signal)
      } catch {
        // out of time already: nothing below runs
      }
    }
    if (!charge.allowed) {
      denied = missing.length
      denyReason = 'rate_limit'
      retryAfter = charge.retryAfter
    } else if (missing.length && !overall.signal.aborted) {
      // LLM chunks start as soon as they are full; at most LLM_CONCURRENCY at a time
      const llmQueue: string[] = []
      const llmCalls: Promise<void>[] = []
      let inFlight = 0
      const waiting: (() => void)[] = []

      const runChunk = async (batch: string[]) => {
        while (inFlight >= LLM_CONCURRENCY) await new Promise<void>(r => waiting.push(r))
        inFlight++
        try {
          // Out of time, or too little left for an answer: don't pay for one
          const left = (options.deadlineMs ?? TAGS_DEADLINE_MS) - (Date.now() - started)
          if (overall.signal.aborted || left < LLM_MIN_TIME_MS) {
            timedOut += batch.length
            return
          }
          const budget = await options.takeLlmCall()
          if (!budget.allowed) {
            denied += batch.length
            denyReason ??= 'budget'
            budgetMessage ??= budget.message
            retryAfter = Math.max(retryAfter, options.budgetRetryAfter())
            return
          }
          const asked = batch.map(k => names.get(k)!)
          const result = await untilAborted(llmTagChunk(options.openai!, options.model, asked, overall.signal), overall.signal)
          const rows = batch.map(key => ({ artist_key: key, tags: result.get(names.get(key)!) ?? [], source: 'llm' as const }))
          for (const row of rows) found.set(row.artist_key, { tags: row.tags, source: 'llm' })
          write(rows)
        } catch (err) {
          if (overall.signal.aborted) timedOut += batch.length
          console.warn(`[api] LLM tagging ${overall.signal.aborted ? stopped() : 'failed'} for ${batch.length} artists: ${err instanceof Error ? err.message : err}`)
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

      // As many artists as Last.fm can answer within its budget, at its pace
      // and after what other requests have planned; the rest go straight to
      // the LLM, in parallel
      const budget = Math.min(options.lastfmBudgetMs ?? LASTFM_BUDGET_MS, Math.max(0, (options.deadlineMs ?? TAGS_DEADLINE_MS) - (Date.now() - started)))
      const viaLastfm = options.lastfmApiKey ? missing.slice(0, lastfmPacer.capacityWithin(budget - LASTFM_ANSWER_ALLOWANCE_MS)) : []
      const plan = lastfmPacer.reserve(viaLastfm.length)
      const toLlm = (key: string) => {
        if (!options.openai) return
        llmQueue.push(key)
        flush(false)
      }
      for (const key of missing.slice(viaLastfm.length)) toLlm(key)
      flush(true)

      if (viaLastfm.length) {
        const apiKey = options.lastfmApiKey!
        const phase = deadline(budget, overall.signal)
        // Last.fm's misses go in full chunks; the partial chunk as soon as
        // every Last.fm call of this request has started (or won't), and what
        // the last calls in flight miss when they are done (below)
        plan.whenDrained(() => flush(true))
        const hits: Omit<ArtistTagRow, 'updated_at'>[] = []
        try {
          await mapLimit(viaLastfm, LASTFM_CONCURRENCY, async key => {
            const result = await lastfmTopTags(names.get(key)!, apiKey, phase.signal, plan)
            if (result.status === 'tags') {
              found.set(key, { tags: result.tags, source: 'lastfm' })
              hits.push({ artist_key: key, tags: result.tags, source: 'lastfm' })
            } else {
              toLlm(key) // not on Last.fm, or Last.fm couldn't be asked in time
            }
          })
        } finally {
          plan.release()
          phase.clear()
        }
        write(hits)
        flush(true)
      } else {
        plan.release()
      }
      await Promise.all(llmCalls)
    }
  } catch (err) {
    if (!overall.signal.aborted) throw err
  } finally {
    overall.clear()
  }
  // What was found is cached by now, unless the database is slow (then the
  // writes finish after the response)
  await settleWithin(writes, CACHE_WRITE_GRACE_MS)

  // Last resort for anything still missing: tags that are past their refresh date
  for (const [key, tags] of stale) if (!found.has(key) && tags.length) found.set(key, { tags, source: 'cache' })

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
  return { tags, stats, denied, denyReason, budgetMessage, retryAfter, timedOut }
}
