/**
 * Keys derived from SESSION_SECRET, sealed (encrypted + authenticated)
 * values and keyed hashes.
 *
 * Every use gets its own 256-bit key, HKDF-SHA256(SESSION_SECRET, purpose),
 * so the cookie key, the owner-id HMAC key, the rate-limit key and the
 * artist-set signing key never coincide. Sealing is AES-256-GCM with a random 96-bit IV and the purpose as
 * additional authenticated data: a token sealed for one purpose does not open
 * for another, and any change to it is rejected.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto'

export const PURPOSE = {
  session: 'aural-dna session cookie v1',
  owner: 'aural-dna analysis owner v1',
  rateLimit: 'aural-dna rate limit v1',
  artistSet: 'aural-dna artist set v1',
} as const

const SALT = 'aural-dna'
const VERSION = 'v1'
const IV_BYTES = 12
const TAG_BYTES = 16

const keyCache = new Map<string, Buffer>()

export function deriveKey(secret: string, purpose: string): Buffer {
  const id = `${purpose}\u0000${secret}`
  let key = keyCache.get(id)
  if (!key) {
    key = Buffer.from(hkdfSync('sha256', secret, SALT, purpose, 32))
    if (keyCache.size > 32) keyCache.clear()
    keyCache.set(id, key)
  }
  return key
}

/** Encrypt and authenticate a JSON value: "v1.<base64url(iv | ciphertext | tag)>". */
export function seal(value: unknown, secret: string, purpose: string): string {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret, purpose), iv)
  cipher.setAAD(Buffer.from(purpose))
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return `${VERSION}.${Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url')}`
}

/** The sealed value, or null if the token is malformed, tampered with or sealed with another key/purpose. */
export function unseal<T = unknown>(token: string | undefined | null, secret: string, purpose: string): T | null {
  if (!token || !token.startsWith(`${VERSION}.`)) return null
  const raw = Buffer.from(token.slice(VERSION.length + 1), 'base64url')
  if (raw.length < IV_BYTES + TAG_BYTES + 1) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret, purpose), raw.subarray(0, IV_BYTES))
    decipher.setAAD(Buffer.from(purpose))
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES))
    const text = Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()])
    return JSON.parse(text.toString('utf8')) as T
  } catch {
    return null
  }
}

/** HMAC-SHA256 of message under the purpose's key, base64url (43 chars). */
export function keyedHash(secret: string, purpose: string, message: string): string {
  return createHmac('sha256', deriveKey(secret, purpose)).update(message, 'utf8').digest('base64url')
}

export function randomToken(bytes = 16): string {
  return randomBytes(bytes).toString('base64url')
}
