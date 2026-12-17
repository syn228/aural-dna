/**
 * Rate limits and the global LLM spend cap, kept in the database (functions
 * have no long-lived memory): fixed windows per session owner and per IP,
 * plus a daily (UTC) budget of LLM calls shared by everyone (LLM_DAILY_CAP).
 *
 * Keys never hold raw ids: the session part is the owner HMAC, the IP part
 * an HMAC of the address under its own key.
 */
import { isIP } from 'node:net'
import { type Config, sessionSecret } from './config.js'
import { PURPOSE, keyedHash } from './crypto.js'
import { deps } from './deps.js'
import { HttpError, clientIp } from './http.js'

export interface Limit {
  windowSeconds: number
  perOwner: number
  perIp: number
  message: string
}

export const LIMITS = {
  /** Spotify fetches (each is three API calls). */
  library: {
    windowSeconds: 60,
    perOwner: 6,
    perIp: 30,
    message: 'Too many Spotify refreshes — please wait a minute and try again.',
  },
  /** Artist names looked up for tags (each name not in the cache counts one; cache hits are free). */
  tags: {
    windowSeconds: 10 * 60,
    perOwner: 500,
    perIp: 1500,
    message: 'Too many genre-tagging requests — please wait a few minutes and try again.',
  },
  labels: {
    windowSeconds: 10 * 60,
    perOwner: 40,
    perIp: 120,
    message: 'Too many archetype-naming requests — please wait a few minutes and try again.',
  },
  /** Saving archetype names onto an analysis (PATCH /api/analyses/<id>). */
  labelSaves: {
    windowSeconds: 10 * 60,
    perOwner: 60,
    perIp: 180,
    message: 'Too many updates to this analysis — please wait a few minutes and try again.',
  },
  /** Saving analyses (POST /api/analyses). */
  analyses: {
    windowSeconds: 60 * 60,
    perOwner: 20,
    perIp: 60,
    message: 'Too many saved analyses — please wait a while and try again.',
  },
} satisfies Record<string, Limit>

export type LimitName = keyof typeof LIMITS

/**
 * The address a rate limit counts: an IPv4 address as is (IPv4-mapped IPv6
 * too), an IPv6 address by its /64 (one subscriber usually gets a whole /64,
 * so counting single addresses would let them rotate freely).
 */
export function rateLimitAddress(ip: string): string {
  const v = ip.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  if (isIP(v) !== 6) return v
  // Expand to eight 16-bit groups (an embedded IPv4 tail is two of them)
  const groups = (part: string) =>
    (part ? part.split(':') : []).flatMap(g => {
      if (!g.includes('.')) return [parseInt(g, 16)]
      const [a, b, c, d] = g.split('.').map(Number)
      return [(a << 8) | b, (c << 8) | d]
    })
  const [head, tail] = v.includes('::') ? v.split('::') : [v, '']
  const left = groups(head)
  const right = groups(tail)
  const all = [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right]
  if (all.slice(0, 5).every(g => g === 0) && all[5] === 0xffff) {
    return [all[6] >> 8, all[6] & 0xff, all[7] >> 8, all[7] & 0xff].join('.') // IPv4-mapped
  }
  return `${all.slice(0, 4).map(g => g.toString(16)).join(':')}::/64`
}

export interface LimitDecision {
  allowed: boolean
  retryAfter: number
}

/**
 * Count this request (as `cost` hits, default one) against the named limit,
 * for the client IP and the session owner (if any), all or nothing: a
 * request that would take either over its limit is refused and counted for
 * neither (so a user over their own limit does not use up the budget of
 * everyone behind the same IP). Fails open (allows) if the store is
 * unavailable: these limits pace honest users; the LLM budget below is the
 * hard stop.
 */
export async function checkLimit(
  name: LimitName,
  request: Request,
  config: Config,
  ownerHmac: string | null,
  cost = 1,
): Promise<LimitDecision> {
  const limit: Limit = LIMITS[name]
  if (cost <= 0) return { allowed: true, retryAfter: 0 }
  const ipKey = keyedHash(sessionSecret(config), PURPOSE.rateLimit, rateLimitAddress(clientIp(request))).slice(0, 22)
  const counters = [{ key: `${name}:ip:${ipKey}`, limit: limit.perIp }]
  if (ownerHmac) counters.push({ key: `${name}:o:${ownerHmac.slice(0, 22)}`, limit: limit.perOwner })
  try {
    const result = await deps().repo().hitRateLimits(counters, limit.windowSeconds, cost)
    return result.allowed ? { allowed: true, retryAfter: 0 } : { allowed: false, retryAfter: result.retryAfter }
  } catch (err) {
    console.error(`[api] rate limit check failed (allowing the request): ${err instanceof Error ? err.message : err}`)
    return { allowed: true, retryAfter: 0 }
  }
}

/** checkLimit, throwing a 429 with Retry-After when the limit is reached. */
export async function enforceLimit(name: LimitName, request: Request, config: Config, ownerHmac: string | null): Promise<void> {
  const decision = await checkLimit(name, request, config, ownerHmac)
  if (!decision.allowed) throw tooManyRequests(LIMITS[name].message, decision.retryAfter)
}

export function tooManyRequests(message: string, retryAfter: number): HttpError {
  return new HttpError(429, message, { 'retry-after': String(Math.max(1, Math.ceil(retryAfter))) })
}

export const LLM_CAP_MESSAGE =
  "Today's budget for AI genre tagging and archetype names is used up — please try again tomorrow."
export const LLM_USER_CAP_MESSAGE =
  "You've used your share of today's AI genre tagging and archetype names — please try again tomorrow."

export type LlmBudgetDecision = { allowed: true } | { allowed: false; reason: 'global' | 'owner'; message: string }

/** Seconds until the daily LLM budget resets (midnight UTC). */
export function secondsUntilUtcMidnight(now: number): number {
  const d = new Date(now)
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
  return Math.max(1, Math.ceil((next - now) / 1000))
}

/**
 * Take `calls` LLM calls from today's global budget (LLM_DAILY_CAP) and, for
 * a session owner, from their own daily budget (LLM_USER_DAILY_CAP), both
 * at once or neither. Fails closed: if the store is unavailable no LLM call
 * is made.
 */
export async function takeLlmBudget(config: Config, ownerHmac: string | null, calls = 1): Promise<LlmBudgetDecision> {
  try {
    const owner = ownerHmac ? { key: ownerHmac.slice(0, 22), cap: config.llmUserDailyCap } : undefined
    const result = await deps().repo().consumeLlmCalls(calls, config.llmDailyCap, owner)
    if (result.allowed) return { allowed: true }
    if (result.deniedBy === 'owner') return { allowed: false, reason: 'owner', message: LLM_USER_CAP_MESSAGE }
    console.warn(`[api] LLM daily cap reached (${result.used}/${config.llmDailyCap})`)
    return { allowed: false, reason: 'global', message: LLM_CAP_MESSAGE }
  } catch (err) {
    console.error(`[api] LLM budget check failed (denying the call): ${err instanceof Error ? err.message : err}`)
    return { allowed: false, reason: 'global', message: LLM_CAP_MESSAGE }
  }
}
