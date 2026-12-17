/**
 * In-memory Repository for tests and local development (`npm run dev`
 * without SUPABASE_* variables). Same semantics as the Supabase schema:
 * expiry filtered on read, fixed-window rate limits, a daily LLM budget.
 * Per process, so nothing survives a restart.
 */
import {
  ANALYSIS_TTL_DAYS,
  type AnalysisRecord,
  type ArtistTagRow,
  type LlmBudgetResult,
  type LlmOwnerCap,
  type NewAnalysis,
  type RateLimitResult,
  type Repository,
} from './types.js'
import { randomUUID } from 'node:crypto'

const DAY_MS = 24 * 3600 * 1000

const clone = <T>(value: T): T => structuredClone(value)

export class MemoryRepository implements Repository {
  readonly kind = 'memory' as const
  readonly artistTags = new Map<string, ArtistTagRow>()
  readonly analyses = new Map<string, AnalysisRecord>()
  readonly rateLimits = new Map<string, number>()
  readonly llmUsage = new Map<string, number>()
  readonly llmOwnerUsage = new Map<string, number>()
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  private iso(ms = this.now()): string {
    return new Date(ms).toISOString()
  }

  private live(record: AnalysisRecord | undefined): record is AnalysisRecord {
    return !!record && Date.parse(record.expires_at) > this.now()
  }

  async getArtistTags(keys: string[]): Promise<ArtistTagRow[]> {
    return keys.flatMap(k => {
      const row = this.artistTags.get(k)
      return row ? [clone(row)] : []
    })
  }

  async upsertArtistTags(rows: Omit<ArtistTagRow, 'updated_at'>[]): Promise<void> {
    // As the table's check: one bad key fails the whole statement
    const bad = rows.find(r => Array.from(r.artist_key).length < 1 || Array.from(r.artist_key).length > 200)
    if (bad) throw new Error('artist_tags_artist_key_check: artist_key must be 1 to 200 characters')
    const updated_at = this.iso()
    for (const row of rows) this.artistTags.set(row.artist_key, { ...clone(row), updated_at })
  }

  async createAnalysis(input: NewAnalysis): Promise<AnalysisRecord> {
    const now = this.now()
    const record: AnalysisRecord = {
      id: randomUUID(),
      created_at: this.iso(now),
      updated_at: this.iso(now),
      expires_at: this.iso(now + ANALYSIS_TTL_DAYS * DAY_MS),
      source: input.source,
      owner_hmac: input.owner_hmac,
      payload: clone(input.payload),
      labels: {},
    }
    this.analyses.set(record.id, record)
    return clone(record)
  }

  async getAnalysis(id: string): Promise<AnalysisRecord | null> {
    const record = this.analyses.get(id)
    return this.live(record) ? clone(record) : null
  }

  async latestAnalysis(ownerHmac: string): Promise<AnalysisRecord | null> {
    let best: AnalysisRecord | null = null
    for (const record of this.analyses.values()) {
      if (record.owner_hmac !== ownerHmac || !this.live(record)) continue
      if (!best || record.created_at > best.created_at) best = record
    }
    return best ? clone(best) : null
  }

  async mergeAnalysisLabels(id: string, k: string, labels: AnalysisRecord['labels'][string]): Promise<boolean> {
    const record = this.analyses.get(id)
    if (!this.live(record)) return false
    record.labels = { ...record.labels, [k]: { ...(record.labels[k] ?? {}), ...clone(labels) } }
    record.updated_at = this.iso()
    return true
  }

  async deleteAnalysis(id: string): Promise<boolean> {
    return this.analyses.delete(id)
  }

  async deleteOwnerAnalyses(ownerHmac: string, options: { createdBefore?: string } = {}): Promise<number> {
    const before = options.createdBefore ? Date.parse(options.createdBefore) : Infinity
    let n = 0
    for (const [id, record] of this.analyses) {
      if (record.owner_hmac === ownerHmac && Date.parse(record.created_at) < before) {
        this.analyses.delete(id)
        n++
      }
    }
    return n
  }

  async hitRateLimit(key: string, windowSeconds: number, limit: number, cost = 1): Promise<RateLimitResult> {
    const now = this.now()
    const windowMs = windowSeconds * 1000
    const start = Math.floor(now / windowMs) * windowMs
    const id = `${key}@${start}`
    const before = this.rateLimits.get(id) ?? 0
    const allowed = before + cost <= limit
    const hits = allowed ? before + cost : before
    this.rateLimits.set(id, hits)
    // Forget past windows now and then
    if (this.rateLimits.size > 10_000) {
      for (const k of this.rateLimits.keys()) if (Number(k.slice(k.lastIndexOf('@') + 1)) < start) this.rateLimits.delete(k)
    }
    return { allowed, hits, retryAfter: Math.max(1, Math.ceil((start + windowMs - now) / 1000)) }
  }

  async consumeLlmCalls(calls: number, cap: number, owner?: LlmOwnerCap): Promise<LlmBudgetResult> {
    const day = this.iso().slice(0, 10)
    const used = this.llmUsage.get(day) ?? 0
    const ownerId = owner ? `${day}:${owner.key}` : ''
    const ownerUsed = owner ? (this.llmOwnerUsage.get(ownerId) ?? 0) : undefined
    if (owner && ownerUsed! + calls > owner.cap) return { allowed: false, used, ownerUsed, deniedBy: 'owner' }
    if (used + calls > cap) return { allowed: false, used, ownerUsed, deniedBy: 'global' }
    this.llmUsage.set(day, used + calls)
    if (owner) this.llmOwnerUsage.set(ownerId, ownerUsed! + calls)
    return { allowed: true, used: used + calls, ownerUsed: owner ? ownerUsed! + calls : undefined }
  }
}
