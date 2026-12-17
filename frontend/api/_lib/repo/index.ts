/**
 * Picks the store: Supabase when SUPABASE_URL and SUPABASE_SECRET_KEY (or the
 * legacy SUPABASE_SERVICE_ROLE_KEY) are set, otherwise an in-memory store for
 * tests and local development. On Vercel the in-memory store is never used:
 * missing Supabase settings there are a configuration error.
 */
import { ConfigError, getConfig } from '../config.js'
import { MemoryRepository } from './memory.js'
import { SupabaseRepository } from './supabase.js'
import type { Repository } from './types.js'

let cached: { id: string; repo: Repository } | null = null
let memory: MemoryRepository | null = null

export function getRepository(): Repository {
  const config = getConfig()
  if (config.supabaseUrl && config.supabaseSecretKey) {
    const id = `${config.supabaseUrl}\u0000${config.supabaseSecretKey}`
    if (cached?.id !== id) cached = { id, repo: new SupabaseRepository(config.supabaseUrl, config.supabaseSecretKey) }
    return cached.repo
  }
  if (config.onVercel) throw new ConfigError('SUPABASE_URL and SUPABASE_SECRET_KEY must be set on Vercel')
  if (!memory) {
    memory = new MemoryRepository()
    console.info('[api] SUPABASE_URL/SUPABASE_SECRET_KEY not set: using the in-memory store (data is lost on restart)')
  }
  return memory
}
