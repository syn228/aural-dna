/**
 * Serves the Vercel Functions in frontend/api from a Node HTTP server, the
 * way Vercel routes them, for local development and tests (no Vercel CLI):
 *
 *   api/tags.ts            → /api/tags
 *   api/analyses/index.ts  → /api/analyses
 *   api/analyses/latest.ts → /api/analyses/latest   (static segments win)
 *   api/analyses/[id].ts   → /api/analyses/<id>     (also passed as ?id=)
 *
 * Files and directories starting with _ or . are not routes (api/_lib).
 * A route module exports one Web-standard handler per method
 * (`export async function GET(request: Request): Promise<Response>`);
 * other methods get 405, unknown /api paths 404. Responses are streamed.
 */
import { readdirSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, relative, sep } from 'node:path'
import { Readable } from 'node:stream'

export interface ApiRoute {
  /** Path segments; a dynamic one is { param }. */
  segments: (string | { param: string })[]
  file: string
}

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

export function scanRoutes(apiDir: string): ApiRoute[] {
  const routes: ApiRoute[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('_') || name.startsWith('.')) continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) {
        walk(path)
        continue
      }
      if (!/\.(ts|js|mjs)$/.test(name) || name.endsWith('.d.ts')) continue
      const parts = relative(apiDir, path).split(sep)
      const base = parts.pop()!.replace(/\.(ts|js|mjs)$/, '')
      if (base !== 'index') parts.push(base)
      routes.push({
        file: path,
        segments: ['api', ...parts].map(p => {
          const m = p.match(/^\[(\w+)\]$/)
          return m ? { param: m[1] } : p
        }),
      })
    }
  }
  walk(apiDir)
  // Static routes before dynamic ones
  return routes.sort((a, b) => dynamicCount(a) - dynamicCount(b))
}

const dynamicCount = (r: ApiRoute) => r.segments.filter(s => typeof s !== 'string').length

export function matchRoute(routes: ApiRoute[], pathname: string): { route: ApiRoute; params: Record<string, string> } | null {
  const parts = pathname.replace(/^\/+|\/+$/g, '').split('/')
  for (const route of routes) {
    if (route.segments.length !== parts.length) continue
    const params: Record<string, string> = {}
    const ok = route.segments.every((seg, i) => {
      if (typeof seg === 'string') return seg === parts[i]
      try {
        params[seg.param] = decodeURIComponent(parts[i])
      } catch {
        return false
      }
      return parts[i].length > 0
    })
    if (ok) return { route, params }
  }
  return null
}

export function toWebRequest(
  req: IncomingMessage,
  origin: string,
  params: Record<string, string> = {},
  signal?: AbortSignal,
): Request {
  const url = new URL(req.url ?? '/', origin)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v)
  }
  if (!headers.has('x-forwarded-for') && req.socket.remoteAddress) headers.set('x-forwarded-for', req.socket.remoteAddress)
  const method = req.method ?? 'GET'
  const hasBody = method !== 'GET' && method !== 'HEAD'
  return new Request(url, {
    method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined,
    // @ts-expect-error Node's fetch needs this for a streamed body
    duplex: hasBody ? 'half' : undefined,
    signal,
  })
}

export async function sendWebResponse(res: ServerResponse, response: Response, method = 'GET'): Promise<void> {
  res.statusCode = response.status
  for (const [name, value] of response.headers) {
    if (name === 'set-cookie') continue
    res.setHeader(name, value)
  }
  const cookies = response.headers.getSetCookie()
  if (cookies.length) res.setHeader('set-cookie', cookies)
  if (!response.body || method === 'HEAD') {
    res.end()
    return
  }
  res.flushHeaders()
  const reader = response.body.getReader()
  // The client went away: cancel the stream, as a browser's disconnect does on Vercel
  const onClose = () => {
    if (!res.writableFinished) reader.cancel(new DOMException('The client went away', 'AbortError')).catch(() => {})
  }
  res.once('close', onClose)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done || res.destroyed) break
      res.write(value)
    }
  } finally {
    res.off('close', onClose)
  }
  res.end()
}

export type ModuleLoader = (file: string) => Promise<Record<string, unknown>>

/** Connect-style middleware serving /api/* from the route modules. */
export function createApiMiddleware(options: { apiDir: string; load: ModuleLoader; origin?: (req: IncomingMessage) => string }) {
  let routes = scanRoutes(options.apiDir)
  const originOf = options.origin ?? ((req: IncomingMessage) => `http://${req.headers.host ?? '127.0.0.1'}`)

  return async (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => {
    const pathname = (req.url ?? '/').split('?')[0]
    if (pathname !== '/api' && !pathname.startsWith('/api/')) return next()
    try {
      let match = matchRoute(routes, pathname)
      if (!match) {
        routes = scanRoutes(options.apiDir) // a route file may have been added
        match = matchRoute(routes, pathname)
      }
      if (!match) return sendWebResponse(res, Response.json({ detail: 'Not found' }, { status: 404 }))
      const mod = await options.load(match.route.file)
      const method = (req.method ?? 'GET').toUpperCase()
      let handler = mod[method] as ((r: Request) => Promise<Response>) | undefined
      if (!handler && method === 'HEAD') handler = mod.GET as typeof handler
      if (typeof handler !== 'function') {
        const allowed = METHODS.filter(m => typeof mod[m] === 'function')
        return sendWebResponse(
          res,
          Response.json({ detail: 'Method not allowed' }, { status: 405, headers: { allow: allowed.join(', ') } }),
        )
      }
      // request.signal aborts when the client disconnects before the response is
      // done, as on Vercel with "supportsCancellation" (vercel.json)
      const gone = new AbortController()
      res.once('close', () => {
        if (!res.writableFinished) gone.abort(new DOMException('The client went away', 'AbortError'))
      })
      const response = await handler(toWebRequest(req, originOf(req), match.params, gone.signal))
      await sendWebResponse(res, response, method)
    } catch (err) {
      next(err)
    }
  }
}
