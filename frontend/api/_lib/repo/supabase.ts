/**
 * Repository on Supabase Postgres (via PostgREST, @supabase/supabase-js),
 * using the server-only secret key. The tables have RLS on and no policies,
 * so only this key can use them; see supabase/migrations/.
 *
 * Expiry is filtered on every read, so retention holds even if the daily
 * pg_cron purge is not running. A write the schema's size caps refuse
 * (check_violation on analyses_payload_size / analyses_labels_size) is a 413,
 * like the API's own caps; any other database error is a RepositoryError (500).
 */
import { type SupabaseClient, createClient } from '@supabase/supabase-js'
import { ANALYSIS_TOO_LARGE, LABELS_TOO_LONG } from '../analysis.js'
import { HttpError } from '../http.js'
import type {
  AnalysisRecord,
  ArtistTagRow,
  LlmBudgetResult,
  LlmOwnerCap,
  NewAnalysis,
  RateLimitCounter,
  RateLimitResult,
  Repository,
} from './types.js'

const ANALYSIS_COLUMNS = 'id, created_at, updated_at, expires_at, source, owner_hmac, payload, labels'

/** A failed database call (logged by the route wrapper as a 500). */
export class RepositoryError extends Error {
  constructor(operation: string, cause: { message?: string; code?: string } | null) {
    super(`${operation} failed: ${cause?.code ?? ''} ${cause?.message ?? 'unknown error'}`.trim())
    this.name = 'RepositoryError'
  }
}

/** Postgres check_violation */
const CHECK_VIOLATION = '23514'
/** The migration's size caps, and what to tell the user (413) when one refuses a write. */
const SIZE_CONSTRAINTS: Record<string, string> = {
  analyses_payload_size: ANALYSIS_TOO_LARGE,
  analyses_labels_size: LABELS_TOO_LONG,
}

function check<T>(operation: string, result: { data: T; error: { message?: string; code?: string } | null }): T {
  const { error } = result
  if (!error) return result.data
  if (error.code === CHECK_VIOLATION) {
    // "new row for relation \"analyses\" violates check constraint \"analyses_labels_size\""
    const constraint = Object.keys(SIZE_CONSTRAINTS).find(name => error.message?.includes(`"${name}"`))
    if (constraint) throw new HttpError(413, SIZE_CONSTRAINTS[constraint])
  }
  throw new RepositoryError(operation, error)
}

export class SupabaseRepository implements Repository {
  readonly kind = 'supabase' as const
  private readonly db: SupabaseClient
  private readonly now: () => number

  constructor(url: string, secretKey: string, options: { fetch?: typeof fetch; now?: () => number } = {}) {
    const customFetch = options.fetch
    this.db = createClient(url, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: customFetch ? { fetch: (input, init) => customFetch(input, init) } : {},
    })
    this.now = options.now ?? Date.now
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }

  async getArtistTags(keys: string[]): Promise<ArtistTagRow[]> {
    if (keys.length === 0) return []
    // An RPC with a JSON body: names can contain any character, and 200 of them
    // would make a long ?artist_key=in.(...) URL.
    const data = check('get_artist_tags', await this.db.rpc('get_artist_tags', { p_keys: keys }))
    return (data ?? []) as ArtistTagRow[]
  }

  async upsertArtistTags(rows: Omit<ArtistTagRow, 'updated_at'>[]): Promise<void> {
    if (rows.length === 0) return
    const updated_at = this.nowIso()
    check(
      'upsert artist_tags',
      await this.db.from('artist_tags').upsert(rows.map(r => ({ ...r, updated_at })), { onConflict: 'artist_key' }),
    )
  }

  async createAnalysis(input: NewAnalysis): Promise<AnalysisRecord> {
    const data = check(
      'insert analysis',
      await this.db
        .from('analyses')
        .insert({ source: input.source, owner_hmac: input.owner_hmac, payload: input.payload })
        .select(ANALYSIS_COLUMNS)
        .single(),
    )
    return data as AnalysisRecord
  }

  async getAnalysis(id: string): Promise<AnalysisRecord | null> {
    const data = check(
      'select analysis',
      await this.db.from('analyses').select(ANALYSIS_COLUMNS).eq('id', id).gt('expires_at', this.nowIso()).maybeSingle(),
    )
    return (data as AnalysisRecord | null) ?? null
  }

  async latestAnalysis(ownerHmac: string): Promise<AnalysisRecord | null> {
    const data = check(
      'select latest analysis',
      await this.db
        .from('analyses')
        .select(ANALYSIS_COLUMNS)
        .eq('owner_hmac', ownerHmac)
        .gt('expires_at', this.nowIso())
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    )
    return (data as AnalysisRecord | null) ?? null
  }

  async mergeAnalysisLabels(id: string, k: string, labels: AnalysisRecord['labels'][string]): Promise<boolean> {
    const data = check(
      'merge_analysis_labels',
      await this.db.rpc('merge_analysis_labels', { p_id: id, p_k: k, p_labels: labels }),
    )
    return data === true
  }

  async deleteAnalysis(id: string): Promise<boolean> {
    const data = check('delete analysis', await this.db.from('analyses').delete().eq('id', id).select('id'))
    return (data?.length ?? 0) > 0
  }

  async deleteOwnerAnalyses(ownerHmac: string, options: { createdBefore?: string } = {}): Promise<number> {
    let query = this.db.from('analyses').delete().eq('owner_hmac', ownerHmac)
    if (options.createdBefore) query = query.lt('created_at', options.createdBefore)
    const data = check('delete owner analyses', await query.select('id'))
    return data?.length ?? 0
  }

  async hitRateLimits(counters: RateLimitCounter[], windowSeconds: number, cost = 1): Promise<RateLimitResult> {
    const data = check(
      'rate_limit_hit',
      await this.db.rpc('rate_limit_hit', {
        p_keys: counters.map(c => c.key),
        p_limits: counters.map(c => c.limit),
        p_window_seconds: windowSeconds,
        p_cost: cost,
      }),
    ) as { allowed: boolean; hit_counts: number[]; retry_after_s: number }[] | null
    const row = data?.[0]
    if (!row) throw new RepositoryError('rate_limit_hit', { message: 'no row returned' })
    return { allowed: row.allowed, hits: row.hit_counts, retryAfter: row.retry_after_s }
  }

  async consumeLlmCalls(calls: number, cap: number, owner?: LlmOwnerCap): Promise<LlmBudgetResult> {
    const data = check(
      'llm_consume',
      await this.db.rpc('llm_consume', {
        p_calls: calls,
        p_cap: cap,
        p_owner: owner?.key ?? null,
        p_owner_cap: owner?.cap ?? null,
      }),
    ) as { allowed: boolean; used_calls: number; owner_calls: number | null; denied_by: 'global' | 'owner' | null }[] | null
    const row = data?.[0]
    if (!row) throw new RepositoryError('llm_consume', { message: 'no row returned' })
    return {
      allowed: row.allowed,
      used: row.used_calls,
      ...(row.owner_calls !== null && row.owner_calls !== undefined ? { ownerUsed: row.owner_calls } : {}),
      ...(row.denied_by ? { deniedBy: row.denied_by } : {}),
    }
  }
}
