/**
 * Multi-hot genre encoding, as backend/app/services/ingest.py build_features:
 * one column per genre in the library, sorted (Python string order, i.e. by
 * Unicode code point), 1 if the track's artist has that genre.
 */
import type { Matrix } from './linalg.ts'
import type { EngineTrack } from './types.ts'

/** Python's default str ordering: by code point (JS `<` compares UTF-16 units). */
export function compareCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const ca = a.codePointAt(i)!
    const cb = b.codePointAt(i)!
    if (ca !== cb) return ca < cb ? -1 : 1
    if (ca > 0xffff) i++ // both strings had the same surrogate pair
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1
}

export interface Encoded {
  /** Row i is track i's multi-hot vector over `vocab`. */
  matrix: Matrix
  /** Sorted genre vocabulary (column labels, without the "genre:" prefix). */
  vocab: string[]
}

export function encodeGenres(tracks: readonly Pick<EngineTrack, 'genres'>[]): Encoded {
  const all = new Set<string>()
  for (const t of tracks) for (const g of t.genres ?? []) all.add(g)
  const vocab = [...all].sort(compareCodePoints)
  const index = new Map(vocab.map((g, i) => [g, i]))

  const matrix: Matrix = tracks.map(t => {
    const row = new Float64Array(vocab.length)
    for (const g of t.genres ?? []) row[index.get(g)!] = 1
    return row
  })
  return { matrix, vocab }
}
