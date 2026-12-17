/**
 * This browser's saved analysis ids (localStorage), so a returning visitor
 * gets their map from GET /api/analyses/<id> without recomputing. Only ids,
 * their expiry and which Spotify user they belong to are kept here; the
 * analysis itself stays on the server (for 30 days) until deleted.
 */

const KEY = 'aural-dna:analyses'
const MAX_ENTRIES = 5

export interface SavedRef {
  id: string
  /** Spotify user id the analysis belongs to (the server checks it too). */
  user: string
  expires_at: string
}

function read(): SavedRef[] {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(value) ? value.filter(r => r && typeof r.id === 'string' && typeof r.user === 'string') : []
  } catch {
    return []
  }
}

function write(refs: SavedRef[]): void {
  try {
    if (refs.length) localStorage.setItem(KEY, JSON.stringify(refs.slice(0, MAX_ENTRIES)))
    else localStorage.removeItem(KEY)
  } catch {
    // storage full or disabled: the server's /latest still works
  }
}

/** The newest unexpired saved analysis of this user, if any. */
export function savedAnalysisFor(user: string, now = Date.now()): SavedRef | null {
  const live = read().filter(r => Date.parse(r.expires_at) > now)
  return live.find(r => r.user === user) ?? null
}

export function rememberAnalysis(ref: SavedRef): void {
  // One per user, newest first; drop expired entries on the way
  const now = Date.now()
  write([ref, ...read().filter(r => r.user !== ref.user && Date.parse(r.expires_at) > now)])
}

export function forgetAnalysis(id: string): void {
  write(read().filter(r => r.id !== id))
}

/** "Delete my data": every saved id in this browser. */
export function forgetAllAnalyses(): void {
  write([])
}
