/**
 * The artist names /api/tags may look up: only those Spotify returned to
 * this user (GET /api/library/spotify). Tags are cached for everyone for 90
 * days, so names a client made up (say, a prompt aimed at the LLM) must not
 * reach the tagging at all.
 *
 * The library route signs the set of normalised names (tags.ts artistKey) it
 * returned, as "a1.<body>.<mac>":
 *   body = base64url(JSON { exp, h }), h = each name's keyed hash (96 bits);
 *   mac  = HMAC-SHA256 over the owner HMAC and the body.
 * Both use a key derived from SESSION_SECRET for this purpose alone. The
 * owner is not in the token (owner HMACs are never sent to clients): the MAC
 * is checked with the caller's own owner, so a token only works for the
 * Spotify user it was issued to, and only until exp (an hour).
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { PURPOSE, deriveKey } from './crypto.js'

export const ARTIST_SET_TTL_MS = 3600_000
const PREFIX = 'a1'
const HASH_CHARS = 16
const MAC_BYTES = 32
const MAX_TOKEN_LENGTH = 16 * 1024

function mac(secret: string, message: string): Buffer {
  return createHmac('sha256', deriveKey(secret, PURPOSE.artistSet)).update(message, 'utf8').digest()
}

/** Keyed hash of one normalised artist name, as listed in a token. */
export function artistHash(secret: string, key: string): string {
  return mac(secret, `name\n${key}`).toString('base64url').slice(0, HASH_CHARS)
}

/** A token for exactly these normalised names, for this owner, valid for ARTIST_SET_TTL_MS. */
export function signArtistSet(secret: string, owner: string, keys: Iterable<string>, now: number): string {
  const h = [...new Set([...keys].map(k => artistHash(secret, k)))].sort()
  const body = Buffer.from(JSON.stringify({ exp: now + ARTIST_SET_TTL_MS, h })).toString('base64url')
  return `${PREFIX}.${body}.${mac(secret, `token\n${owner}\n${body}`).toString('base64url')}`
}

export type ArtistSetCheck =
  | { ok: true; has: (key: string) => boolean }
  | { ok: false; reason: 'missing' | 'invalid' | 'expired' }

/** Check a token for this owner; on success, `has(key)` says whether a normalised name is covered. */
export function verifyArtistSet(secret: string, owner: string, token: unknown, now: number): ArtistSetCheck {
  if (token === undefined || token === null || token === '') return { ok: false, reason: 'missing' }
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: 'invalid' }
  const [prefix, body, sig, ...rest] = token.split('.')
  if (prefix !== PREFIX || !body || !sig || rest.length) return { ok: false, reason: 'invalid' }
  const given = Buffer.from(sig, 'base64url')
  const expected = mac(secret, `token\n${owner}\n${body}`)
  if (given.length !== MAC_BYTES || !timingSafeEqual(given, expected)) return { ok: false, reason: 'invalid' }
  let parsed: { exp?: unknown; h?: unknown }
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    return { ok: false, reason: 'invalid' }
  }
  if (typeof parsed?.exp !== 'number' || !Array.isArray(parsed.h)) return { ok: false, reason: 'invalid' }
  if (now >= parsed.exp) return { ok: false, reason: 'expired' }
  const hashes = new Set(parsed.h.filter((x): x is string => typeof x === 'string'))
  return { ok: true, has: key => hashes.has(artistHash(secret, key)) }
}
