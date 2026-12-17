/**
 * Small helpers shared by the route handlers: JSON responses, errors with a
 * user-facing `detail` (the shape FastAPI used, which the frontend reads),
 * cookies, request bodies and the route wrapper.
 */
import { ConfigError } from './config.js'

/** An error answered as `{ detail }` with this status (and headers). */
export class HttpError extends Error {
  readonly status: number
  readonly detail: string
  readonly headers: Record<string, string>

  constructor(status: number, detail: string, headers: Record<string, string> = {}) {
    super(detail)
    this.name = 'HttpError'
    this.status = status
    this.detail = detail
    this.headers = headers
  }
}

export const NOT_AUTHENTICATED = 'Not authenticated'
const SERVER_ERROR = 'Something went wrong on the server — please try again.'
const CONFIG_ERROR = 'The server is not configured correctly — please try again later.'

export function json(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers)
  headers.set('content-type', 'application/json; charset=utf-8')
  return new Response(JSON.stringify(body), { ...init, headers })
}

export function errorResponse(status: number, detail: string, headers: Record<string, string> = {}): Response {
  return json({ detail }, { status, headers })
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------

export function parseCookies(header: string | null): Map<string, string> {
  const out = new Map<string, string>()
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const name = part.slice(0, eq).trim()
    if (!name || out.has(name)) continue // the first (most specific path) wins, as in browsers
    let value = part.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    try {
      out.set(name, decodeURIComponent(value))
    } catch {
      out.set(name, value)
    }
  }
  return out
}

export interface CookieOptions {
  maxAge?: number
  path?: string
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Lax' | 'Strict' | 'None'
}

export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
  const parts = [`${name}=${encodeURIComponent(value)}`]
  if (options.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`)
    if (options.maxAge <= 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT')
  }
  parts.push(`Path=${options.path ?? '/'}`)
  if (options.httpOnly !== false) parts.push('HttpOnly')
  if (options.secure) parts.push('Secure')
  parts.push(`SameSite=${options.sameSite ?? 'Lax'}`)
  return parts.join('; ')
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/** Plain-HTTP local development (the only place cookies may lack Secure). */
export function isLocalHttp(url: URL): boolean {
  return url.protocol === 'http:' && (LOOPBACK.has(url.hostname) || url.hostname.endsWith('.localhost'))
}

// ---------------------------------------------------------------------------
// Request context and the route wrapper
// ---------------------------------------------------------------------------

export interface Ctx {
  request: Request
  url: URL
  cookies: Map<string, string>
  /**
   * Queue a Set-Cookie header for whatever response this request ends with.
   * A later cookie with the same name and path replaces an earlier one.
   */
  setCookie(cookie: string): void
  /** Secure cookie attribute for this request (off only for local plain HTTP). */
  secureCookies: boolean
}

export type Handler = (request: Request) => Promise<Response>

/**
 * Wraps a handler: builds the context, turns thrown HttpErrors into JSON
 * errors, logs anything else as a 500 without leaking it, adds queued
 * cookies and `Cache-Control: no-store` to every response.
 */
export function route(fn: (ctx: Ctx) => Promise<Response>): Handler {
  return async (request: Request) => {
    const url = new URL(request.url)
    const queued = new Map<string, string>()
    const ctx: Ctx = {
      request,
      url,
      cookies: parseCookies(request.headers.get('cookie')),
      setCookie: c => {
        const id = `${c.slice(0, c.indexOf('='))}; ${/;\s*Path=([^;]*)/i.exec(c)?.[1] ?? '/'}`
        queued.delete(id) // keep the order of the latest writes
        queued.set(id, c)
      },
      secureCookies: !isLocalHttp(url),
    }
    let response: Response
    try {
      response = await fn(ctx)
    } catch (err) {
      if (err instanceof HttpError) {
        response = errorResponse(err.status, err.detail, err.headers)
      } else if (err instanceof ConfigError) {
        console.error(`[api] configuration error on ${url.pathname}: ${err.message}`)
        response = errorResponse(500, CONFIG_ERROR)
      } else {
        console.error(`[api] unexpected error on ${request.method} ${url.pathname}:`, err)
        response = errorResponse(500, SERVER_ERROR)
      }
    }
    const cookies = [...queued.values()]
    if (cookies.length === 0 && response.headers.has('cache-control')) return response
    // Responses we build ourselves have mutable headers; copy one that doesn't.
    let out = response
    try {
      for (const c of cookies) out.headers.append('set-cookie', c)
    } catch {
      out = new Response(response.body, response)
      for (const c of cookies) out.headers.append('set-cookie', c)
    }
    if (!out.headers.has('cache-control')) out.headers.set('cache-control', 'no-store')
    return out
  }
}

// ---------------------------------------------------------------------------
// Request guards
// ---------------------------------------------------------------------------

/**
 * State-changing requests must come from this site. Browsers send
 * Sec-Fetch-Site on every request; a cross-site value means another page
 * submitted it. (SameSite=Lax already keeps the session cookie off such
 * requests, and JSON bodies need a CORS preflight; this is a third layer.)
 */
export function assertSameSite(request: Request): void {
  const site = request.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin' && site !== 'none') {
    throw new HttpError(403, 'Cross-site requests are not allowed.')
  }
}

/** Parse a JSON request body of at most maxBytes. */
export async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const type = request.headers.get('content-type') ?? ''
  if (!/^application\/json\b/i.test(type)) {
    throw new HttpError(415, 'Send the request body as JSON (Content-Type: application/json).')
  }
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (declared > maxBytes) throw new HttpError(413, 'The request body is too large.')
  const text = await request.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new HttpError(413, 'The request body is too large.')
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON.')
  }
}

/** The client's IP as Vercel reports it (it overwrites these headers at its edge). */
export function clientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return forwarded || request.headers.get('x-real-ip')?.trim() || 'unknown'
}

/** Absolute URL for a path on this app: APP_URL when set, else the request's origin. */
export function appUrl(appUrlSetting: string | null, requestUrl: URL, path: string): string {
  return `${appUrlSetting ?? requestUrl.origin}${path}`
}
