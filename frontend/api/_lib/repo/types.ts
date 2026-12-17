/**
 * Storage used by the API. Two implementations: supabase.ts (Postgres via
 * PostgREST, production) and memory.ts (tests and local development).
 * Schema: supabase/migrations/ at the repository root.
 */

export type TagSource = 'lastfm' | 'llm' | 'manual'

export interface ArtistTagRow {
  /** Normalised artist name (tags.ts artistKey). */
  artist_key: string
  tags: string[]
  source: TagSource
  /** ISO timestamp of the last write. */
  updated_at: string
}

export interface AnalysisRecord {
  id: string
  created_at: string
  updated_at: string
  expires_at: string
  source: string
  /** HMAC of the owner's Spotify user id; never sent to clients. */
  owner_hmac: string | null
  payload: unknown
  /** { "<k>": { "<cluster_id>": { label, description } } } */
  labels: Record<string, Record<string, { label: string; description: string }>>
}

export interface NewAnalysis {
  source: string
  owner_hmac: string | null
  payload: unknown
}

export interface RateLimitCounter {
  /** Counter key (an HMAC-derived id, never a raw id or address). */
  key: string
  limit: number
}

export interface RateLimitResult {
  allowed: boolean
  /** Per counter, in the order given: hits counted in this window so far (including these if allowed). */
  hits: number[]
  /** Seconds until the window resets. */
  retryAfter: number
}

export interface LlmBudgetResult {
  allowed: boolean
  /** LLM calls used today (UTC), including these if allowed. */
  used: number
  /** The owner's calls today, when an owner was given. */
  ownerUsed?: number
  /** Which cap refused the calls. */
  deniedBy?: 'global' | 'owner'
}

export interface LlmOwnerCap {
  /** Owner HMAC (or a prefix of it). */
  key: string
  cap: number
}

export interface Repository {
  readonly kind: 'memory' | 'supabase'

  getArtistTags(keys: string[]): Promise<ArtistTagRow[]>
  /** Insert or replace; updated_at is set to now. */
  upsertArtistTags(rows: Omit<ArtistTagRow, 'updated_at'>[]): Promise<void>

  /** Expires ANALYSIS_TTL_DAYS after creation. */
  createAnalysis(input: NewAnalysis): Promise<AnalysisRecord>
  /** Unexpired analyses only. */
  getAnalysis(id: string): Promise<AnalysisRecord | null>
  /** The owner's most recent unexpired analysis. */
  latestAnalysis(ownerHmac: string): Promise<AnalysisRecord | null>
  /** Merge labels for one k into an unexpired analysis (per cluster); false if there is none. */
  mergeAnalysisLabels(id: string, k: string, labels: Record<string, { label: string; description: string }>): Promise<boolean>
  deleteAnalysis(id: string): Promise<boolean>
  /**
   * Delete the owner's analyses — only those created before `createdBefore`
   * (an ISO timestamp), if given; returns how many.
   */
  deleteOwnerAnalyses(ownerHmac: string, options?: { createdBefore?: string }): Promise<number>

  /**
   * Count `cost` hits (default 1) on every counter (at most 8, distinct
   * keys) in the current fixed window of windowSeconds, atomically and all
   * or nothing: unless every counter stays within its limit, none is counted.
   */
  hitRateLimits(counters: RateLimitCounter[], windowSeconds: number, cost?: number): Promise<RateLimitResult>
  /**
   * Atomically take `calls` LLM calls from today's (UTC) budget of `cap` and,
   * if given, from the owner's own daily budget too; all or nothing.
   */
  consumeLlmCalls(calls: number, cap: number, owner?: LlmOwnerCap): Promise<LlmBudgetResult>
}

export const ANALYSIS_TTL_DAYS = 30
