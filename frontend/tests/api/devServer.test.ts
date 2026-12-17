/** The local stand-in for Vercel's routing (dev/apiRouter.ts) and vercel.json itself. */
import { readFileSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createApiMiddleware, matchRoute, scanRoutes } from '../../dev/apiRouter.ts'
import { sourceToRegExp } from '../../dev/vitePluginApi.ts'

const FRONTEND = join(import.meta.dirname, '../..')
const API = join(FRONTEND, 'api')

describe('scanRoutes / matchRoute', () => {
  const routes = scanRoutes(API)
  const path = (p: string) => {
    const m = matchRoute(routes, p)
    return m && { file: m.route.file.slice(API.length + 1), params: m.params }
  }

  it('finds every route file and nothing under _lib', () => {
    expect(routes.map(r => r.file.slice(API.length + 1)).sort()).toEqual([
      'analyses/[id].ts',
      'analyses/index.ts',
      'analyses/latest.ts',
      'auth/callback.ts',
      'auth/login.ts',
      'auth/logout.ts',
      'auth/me.ts',
      'labels.ts',
      'library/spotify.ts',
      'tags.ts',
    ])
  })

  it('routes like Vercel: index files, static before dynamic segments', () => {
    expect(path('/api/analyses')).toEqual({ file: 'analyses/index.ts', params: {} })
    expect(path('/api/analyses/latest')).toEqual({ file: 'analyses/latest.ts', params: {} })
    expect(path('/api/analyses/0b8f')).toEqual({ file: 'analyses/[id].ts', params: { id: '0b8f' } })
    expect(path('/api/auth/me/')).toEqual({ file: 'auth/me.ts', params: {} })
    expect(path('/api/_lib/http')).toBeNull()
    expect(path('/api/nope')).toBeNull()
  })
})

describe('createApiMiddleware over HTTP', () => {
  let server: Server | null = null
  afterEach(() => new Promise<void>(r => (server ? server.close(() => r()) : r())))

  async function serve(modules: Record<string, Record<string, unknown>>) {
    const middleware = createApiMiddleware({
      apiDir: API,
      load: async file => modules[file.slice(API.length + 1)] ?? {},
    })
    server = createServer((req, res) => middleware(req, res, () => res.writeHead(418).end('next')))
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
  }

  it('passes Web Requests in (method, headers, body, params) and streams Responses out, with every cookie', async () => {
    let seen: Request | null = null
    const base = await serve({
      'analyses/[id].ts': {
        PATCH: async (request: Request) => {
          seen = request
          const body = await request.json()
          const headers = new Headers({ 'content-type': 'application/x-ndjson' })
          headers.append('set-cookie', 'a=1; Path=/')
          headers.append('set-cookie', 'b=2; Path=/')
          const stream = new ReadableStream({
            async start(c) {
              c.enqueue(new TextEncoder().encode(`${JSON.stringify(body)}\n`))
              await new Promise(r => setTimeout(r, 10))
              c.enqueue(new TextEncoder().encode('{"done":true}\n'))
              c.close()
            },
          })
          return new Response(stream, { status: 207, headers })
        },
      },
    })
    const res = await fetch(`${base}/api/analyses/abc?x=1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: 'session=s' },
      body: JSON.stringify({ hello: 'world' }),
    })
    expect(res.status).toBe(207)
    expect(res.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])
    expect(await res.text()).toBe('{"hello":"world"}\n{"done":true}\n')
    const url = new URL(seen!.url)
    expect(url.pathname).toBe('/api/analyses/abc')
    expect(url.searchParams.get('x')).toBe('1')
    expect(url.searchParams.get('id')).toBe('abc')
    expect(seen!.headers.get('cookie')).toBe('session=s')
    expect(seen!.headers.get('x-forwarded-for')).toBe('127.0.0.1')
  })

  it('aborts request.signal and cancels the response stream when the client disconnects (as Vercel does)', async () => {
    let signal: AbortSignal | null = null
    let cancelled: unknown = null
    const base = await serve({
      'labels.ts': {
        POST: async (request: Request) => {
          signal = request.signal
          const stream = new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"first":true}\n'))
            },
            cancel(reason) {
              cancelled = reason ?? 'cancelled'
            },
          })
          return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } })
        },
      },
      'auth/me.ts': { GET: async (request: Request) => ((signal = request.signal), new Response('{}')) },
    })
    const client = new AbortController()
    const res = await fetch(`${base}/api/labels`, { method: 'POST', body: '{}', signal: client.signal })
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('{"first":true}\n')
    expect(signal!.aborted).toBe(false)
    client.abort()
    await expect.poll(() => signal!.aborted).toBe(true)
    await expect.poll(() => cancelled).not.toBeNull()

    // A response that was sent in full never aborts
    await (await fetch(`${base}/api/auth/me`)).text()
    await new Promise(r => setTimeout(r, 20))
    expect(signal!.aborted).toBe(false)
  })

  it('answers 405 with Allow for other methods, 404 for unknown API paths, and leaves other paths alone', async () => {
    const base = await serve({ 'auth/logout.ts': { POST: async () => new Response('ok') } })
    const wrong = await fetch(`${base}/api/auth/logout`)
    expect(wrong.status).toBe(405)
    expect(wrong.headers.get('allow')).toBe('POST')
    expect((await fetch(`${base}/api/missing`)).status).toBe(404)
    expect(await (await fetch(`${base}/dashboard`)).text()).toBe('next')
  })
})

describe('vercel.json', () => {
  const config = JSON.parse(readFileSync(join(FRONTEND, 'vercel.json'), 'utf8'))

  it('sends /api/* to the functions (no proxy to Render) and everything else to the SPA', () => {
    expect(JSON.stringify(config)).not.toMatch(/onrender\.com/)
    const spa = config.rewrites.find((r: { destination: string }) => r.destination === '/index.html')
    const pattern = sourceToRegExp(spa.source)
    for (const p of ['/', '/dashboard', '/demo', '/apis']) expect(pattern.test(p), p).toBe(true)
    for (const p of ['/api/tags', '/api/analyses/x']) expect(pattern.test(p), p).toBe(false)
  })

  it('keeps the security headers on every path, with a same-origin CSP', () => {
    const rule = config.headers.find((h: { source: string }) => h.source === '/(.*)')
    const headers = Object.fromEntries(rule.headers.map((h: { key: string; value: string }) => [h.key, h.value]))
    expect(headers['Content-Security-Policy']).toContain("connect-src 'self'")
    expect(headers['Content-Security-Policy']).toContain("worker-src 'self'")
    expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'none'")
    expect(headers['X-Frame-Options']).toBe('DENY')
    expect(headers['X-Content-Type-Options']).toBe('nosniff')
  })

  it('gives the LLM routes 120 s on Fluid compute, above their own deadlines, and runs in iad1 (near Supabase us-east-1)', async () => {
    const { TAGS_DEADLINE_MS, CACHE_WRITE_GRACE_MS } = await import('../../api/_lib/tags.ts')
    expect(config.regions).toEqual(['iad1'])
    expect(config.fluid).toBe(true) // 120 s is within Hobby's limit only with Fluid compute
    expect(config.functions['api/tags.ts'].maxDuration).toBe(120)
    expect(config.functions['api/labels.ts'].maxDuration).toBe(120)
    expect(TAGS_DEADLINE_MS + CACHE_WRITE_GRACE_MS).toBeLessThanOrEqual(50_000)
  })

  it('lets the LLM routes see the browser go away (request.signal), and only them', () => {
    // https://vercel.com/docs/functions/functions-api-reference#cancel-requests
    for (const [path, fn] of Object.entries(config.functions as Record<string, { supportsCancellation?: boolean }>)) {
      expect(fn.supportsCancellation ?? false, path).toBe(path === 'api/tags.ts' || path === 'api/labels.ts')
    }
  })
})
