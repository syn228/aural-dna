/**
 * Test helpers for the API routes: a fake upstream (fetch) with a router,
 * an in-memory repository, a settable clock, session cookies and requests.
 * Handlers are called directly with Web Request objects.
 */
import { afterEach, beforeEach } from 'vitest'
import { PURPOSE, seal } from '../../api/_lib/crypto.ts'
import { setDeps } from '../../api/_lib/deps.ts'
import { MemoryRepository } from '../../api/_lib/repo/memory.ts'
import { lastfmPacer } from '../../api/_lib/tags.ts'
import type { Session } from '../../api/_lib/session.ts'

export const BASE = 'https://aural.test'
export const SECRET = 'test-session-secret-0123456789-abcdefghijklmnop'

export const TEST_ENV: Record<string, string> = {
  SESSION_SECRET: SECRET,
  SPOTIFY_CLIENT_ID: 'client-id',
  SPOTIFY_CLIENT_SECRET: 'client-secret',
  OPENAI_API_KEY: 'sk-test',
  LLM_DAILY_CAP: '500',
}
const ENV_KEYS = [
  ...Object.keys(TEST_ENV),
  'SPOTIFY_REDIRECT_URI', 'OPENAI_MODEL', 'LASTFM_API_KEY', 'SUPABASE_URL', 'SUPABASE_SECRET_KEY',
  'SUPABASE_SERVICE_ROLE_KEY', 'APP_URL', 'VERCEL', 'LLM_USER_DAILY_CAP',
]

export type Route = (request: Request, url: URL) => Response | Promise<Response>

/** fetch replacement: the first route whose (method, URL prefix or regexp) matches answers. */
export class FakeUpstream {
  calls: { method: string; url: string; body: string | null; headers: Headers }[] = []
  private routes: { method: string; match: string | RegExp; handler: Route }[] = []

  on(method: string, match: string | RegExp, handler: Route): this {
    this.routes.unshift({ method, match, handler })
    return this
  }

  callsTo(match: string | RegExp): FakeUpstream['calls'] {
    return this.calls.filter(c => (typeof match === 'string' ? c.url.startsWith(match) : match.test(c.url)))
  }

  fetch: typeof fetch = async (input, init) => {
    const request = new Request(input instanceof Request ? input : String(input), init)
    const url = new URL(request.url)
    const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.clone().text()
    this.calls.push({ method: request.method, url: request.url, body, headers: request.headers })
    for (const r of this.routes) {
      const hit = typeof r.match === 'string' ? request.url.startsWith(r.match) : r.match.test(request.url)
      if (hit && r.method === request.method) return r.handler(request, url)
    }
    throw new TypeError(`fetch failed: no fake for ${request.method} ${request.url}`)
  }
}

export interface TestContext {
  upstream: FakeUpstream
  repo: MemoryRepository
  clock: { now: number }
}

/** Fresh env, fake upstream, memory repository and clock for every test. */
export function useApiTestContext(): TestContext {
  const ctx = {} as TestContext
  const saved: Record<string, string | undefined> = {}
  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
    Object.assign(process.env, TEST_ENV)
    ctx.clock = { now: Date.parse('2026-12-17T12:00:00Z') }
    ctx.upstream = new FakeUpstream()
    ctx.repo = new MemoryRepository(() => ctx.clock.now)
    setDeps({ fetch: ctx.upstream.fetch, now: () => ctx.clock.now, repo: () => ctx.repo })
    lastfmPacer.reset() // module state shared by requests: a fresh bucket, breaker closed
  })
  afterEach(() => {
    setDeps()
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })
  return ctx
}

export function makeSession(ctx: TestContext, overrides: Partial<Session> = {}): Session {
  return {
    v: 1,
    uid: 'user-1',
    name: 'Test User',
    at: 'access-1',
    rt: 'refresh-1',
    exp: ctx.clock.now + 3600_000,
    iat: ctx.clock.now,
    lt: ctx.clock.now,
    vt: ctx.clock.now,
    ...overrides,
  }
}

export function sessionCookie(ctx: TestContext, overrides: Partial<Session> = {}): string {
  return `session=${seal(makeSession(ctx, overrides), SECRET, PURPOSE.session)}`
}

export function req(
  method: string,
  path: string,
  options: { cookie?: string; json?: unknown; body?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Request {
  const headers = new Headers(options.headers)
  if (options.cookie) headers.set('cookie', options.cookie)
  let body: string | undefined = options.body
  if (options.json !== undefined) {
    body = JSON.stringify(options.json)
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  }
  if (!headers.has('x-forwarded-for')) headers.set('x-forwarded-for', '203.0.113.7')
  return new Request(`${BASE}${path}`, { method, headers, body, signal: options.signal })
}

/** Set-Cookie headers of a response as { name: { value, attributes } }. */
export function setCookies(response: Response): Record<string, { value: string; attrs: string[] }> {
  const out: Record<string, { value: string; attrs: string[] }> = {}
  for (const c of response.headers.getSetCookie()) {
    const [pair, ...attrs] = c.split('; ')
    const eq = pair.indexOf('=')
    out[pair.slice(0, eq)] = { value: decodeURIComponent(pair.slice(eq + 1)), attrs }
  }
  return out
}

export const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

// ---------------------------------------------------------------------------
// OpenAI chat completions, plain and streamed (SSE)
// ---------------------------------------------------------------------------

export function chatCompletion(content: string): Response {
  return jsonResponse({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 0,
    model: 'gpt-4o-mini',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })
}

/**
 * A streamed chat completion: one SSE event per part. `gate(i)` (optional)
 * is awaited before part i is sent, so a test can hold the stream mid-way.
 */
export function chatCompletionStream(parts: string[], gate?: (i: number) => Promise<void>): Response {
  const encoder = new TextEncoder()
  const event = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 0, model: 'gpt-4o-mini', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(event({ role: 'assistant', content: '' })))
      for (let i = 0; i < parts.length; i++) {
        if (gate) await gate(i)
        controller.enqueue(encoder.encode(event({ content: parts[i] })))
      }
      controller.enqueue(encoder.encode(event({}, 'stop')))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

export const OPENAI_CHAT = 'https://api.openai.com/v1/chat/completions'

/** The parsed JSON body of an OpenAI request. */
export function openaiBody(call: { body: string | null }): { messages: { role: string; content: string }[]; [k: string]: unknown } {
  return JSON.parse(call.body ?? '{}')
}

export function deferred<T = void>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(r => (resolve = r))
  return { promise, resolve }
}

/** Read an NDJSON response line by line, as the browser does. */
export async function* ndjsonLines(response: Response): AsyncGenerator<Record<string, unknown>> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (value) buffer += decoder.decode(value, { stream: true })
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line) yield JSON.parse(line)
    }
    if (done) return
  }
}
