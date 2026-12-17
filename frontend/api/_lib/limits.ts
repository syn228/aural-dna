/**
 * Rate limits and the global LLM spend cap, kept in the database (functions
 * have no long-lived memory): fixed windows per session owner and per IP,
 * plus a daily (UTC) budget of LLM calls shared by everyone (LLM_DAILY_CAP).
 *
 * Keys never hold raw ids: the session part is the owner HMAC, the IP part
 * an HMAC of the address under its own key.
 */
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

export interface LimitDecision {
  allowed: boolean
  retryAfter: number
}

/**
 * Count this request (as `cost` hits, default one) against the named limit,
 * for the session owner (if any) and the client IP. A request that would
 * go over is refused and not counted. Fails open (allows) if the store is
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
  const repo = deps().repo()
  const ipKey = keyedHash(sessionSecret(config), PURPOSE.rateLimit, clientIp(request)).slice(0, 22)
  const checks = [repo.hitRateLimit(`${name}:ip:${ipKey}`, limit.windowSeconds, limit.perIp, cost)]
  if (ownerHmac) checks.push(repo.hitRateLimit(`${name}:o:${ownerHmac.slice(0, 22)}`, limit.windowSeconds, limit.perOwner, cost))
  try {
    const results = await Promise.all(checks)
    const denied = results.filter(r => !r.allowed)
    if (denied.length === 0) return { allowed: true, retryAfter: 0 }
    return { allowed: false, retryAfter: Math.max(...denied.map(r => r.retryAfter)) }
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

/** Seconds until the daily LLM budget resets (midnight UTC). */
export function secondsUntilUtcMidnight(now: number): number {
  const d = new Date(now)
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
  return Math.max(1, Math.ceil((next - now) / 1000))
}

/**
 * Take `calls` LLM calls from today's budget. Fails closed: if the store is
 * unavailable no LLM call is made.
 */
export async function takeLlmBudget(config: Config, calls = 1): Promise<boolean> {
  try {
    const result = await deps().repo().consumeLlmCalls(calls, config.llmDailyCap)
    if (!result.allowed) console.warn(`[api] LLM daily cap reached (${result.used}/${config.llmDailyCap})`)
    return result.allowed
  } catch (err) {
    console.error(`[api] LLM budget check failed (denying the call): ${err instanceof Error ? err.message : err}`)
    return false
  }
}
