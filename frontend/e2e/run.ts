/**
 * End-to-end run: the production build (`vite build`) served as on Vercel —
 * vercel.json's headers, the SPA rewrite and the API functions (through
 * `vite preview` and dev/vitePluginApi.ts) with the in-memory store — driven
 * by headless Chromium, with Spotify, Last.fm and OpenAI faked in the server
 * process (e2e/upstream.ts) at realistic latencies.
 *
 *   npm run e2e        (vite build && node e2e/run.ts)
 *
 * CHROME_PATH picks the browser (default /usr/bin/google-chrome if present,
 * else Playwright's own Chromium). Prints a check list and the simulated
 * timings; exits non-zero if any check fails. E2E_RESULTS=<file> also writes
 * them as JSON.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { type BrowserContext, chromium, type Page } from 'playwright-core'
import { preview } from 'vite'
import { FakeUpstreams, LATENCY, makeArtists, makeUser } from './upstream.ts'

declare global {
  interface Window {
    __marks: Record<string, number>
    __csp: string[]
  }
}

const root = fileURLToPath(new URL('..', import.meta.url))
const PORT = Number(process.env.E2E_PORT ?? 4317)
const ORIGIN = `http://127.0.0.1:${PORT}`
const CSP = (JSON.parse(readFileSync(`${root}/vercel.json`, 'utf8')).headers[0].headers as { key: string; value: string }[]).find(
  h => h.key === 'Content-Security-Policy',
)!.value

// ── checks and timings ─────────────────────────────────────────────────────

const checks: { name: string; ok: boolean; detail?: string }[] = []
const timings: { name: string; ms: number; note?: string }[] = []

function check(name: string, ok: boolean, detail?: unknown) {
  checks.push({ name, ok, detail: ok || detail === undefined ? undefined : JSON.stringify(detail) })
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
}

function time(name: string, ms: number | undefined, note?: string) {
  if (ms === undefined) return check(`timing recorded: ${name}`, false)
  timings.push({ name, ms: Math.round(ms), note })
  console.log(`  time ${name}: ${Math.round(ms)} ms${note ? ` (${note})` : ''}`)
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

// ── server ─────────────────────────────────────────────────────────────────

if (!existsSync(`${root}/dist/index.html`)) {
  console.error('dist/ is missing: run `npm run build` first (npm run e2e does both).')
  process.exit(1)
}

// Fixed, fake settings; empty strings stop .env files from filling them in
Object.assign(process.env, {
  SPOTIFY_CLIENT_ID: 'e2e-client-id',
  SPOTIFY_CLIENT_SECRET: 'e2e-client-secret',
  SPOTIFY_REDIRECT_URI: '',
  SESSION_SECRET: randomBytes(32).toString('base64url'),
  OPENAI_API_KEY: 'sk-e2e-fake',
  OPENAI_MODEL: '',
  LASTFM_API_KEY: 'e2e-lastfm-fake',
  SUPABASE_URL: '',
  SUPABASE_SECRET_KEY: '',
  SUPABASE_SERVICE_ROLE_KEY: '',
  LLM_DAILY_CAP: '',
  APP_URL: '',
  VERCEL: '',
})

const upstream = new FakeUpstreams()
const popArtists = makeArtists(0)
const users = {
  alice: makeUser('alice', 'Alice', popArtists),
  bob: makeUser('bob', 'Bob', popArtists), // same artists as alice: warm tag cache
  carol: makeUser('carol', 'Carol', makeArtists(1)), // new artists, tagged without Last.fm
  dave: makeUser('dave', 'Dave', makeArtists(2), true), // not on the app's allowlist
}
for (const u of Object.values(users)) upstream.addUser(u)
upstream.install()

const server = await preview({
  root,
  logLevel: 'warn',
  preview: { host: '127.0.0.1', port: PORT, strictPort: true, open: false },
})

// ── browser ────────────────────────────────────────────────────────────────

const chromePath = process.env.CHROME_PATH ?? (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined)
const browser = await chromium.launch({
  executablePath: chromePath,
  headless: true,
  // Requests to other hosts are answered by the routes below; stop Chrome from
  // opening connections of its own (preconnects) to them as well
  args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
})
let spotifyUser = 'alice' // who "logs in" at the fake Spotify authorize page

// Runs in every document before the app: CSP violations, and when the map,
// its names and each progress step first appear (performance.now()).
const INIT_SCRIPT = `(() => {
  window.__csp = []
  window.__marks = {}
  document.addEventListener('securitypolicyviolation', e => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI))
  const marks = window.__marks
  const seen = (key, test) => { if (marks[key] === undefined && test()) marks[key] = performance.now() }
  const check = () => {
    const text = document.body ? document.body.textContent : ''
    const points = document.querySelectorAll('circle.tp').length
    seen('fetchStep', () => text.includes('Fetching your top tracks'))
    seen('tagStep', () => text.includes('with genres…'))
    seen('mapStep', () => text.includes('Mapping your taste'))
    seen('map', () => points > 0)
    seen('labels', () => points > 0 && !text.includes('Naming'))
    seen('loginButton', () => text.includes('Continue with Spotify'))
  }
  new MutationObserver(check).observe(document, { childList: true, subtree: true, characterData: true })
})()`

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

interface Session {
  context: BrowserContext
  page: Page
  api: string[]
  external: string[]
  problems: string[]
}

async function openBrowser(): Promise<Session> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const session: Session = { context, page: null as unknown as Page, api: [], external: [], problems: [] }
  await context.addInitScript(INIT_SCRIPT)
  await context.route(
    url => !url.href.startsWith(ORIGIN),
    async route => {
      const url = new URL(route.request().url())
      if (url.href.startsWith('https://accounts.spotify.com/authorize')) {
        // The user approves at Spotify, which redirects back with a code
        const back = new URL(url.searchParams.get('redirect_uri')!)
        back.searchParams.set('code', `code-${spotifyUser}`)
        back.searchParams.set('state', url.searchParams.get('state')!)
        return route.fulfill({ status: 302, headers: { location: back.href } })
      }
      if (url.host === 'i.scdn.co') return route.fulfill({ status: 200, contentType: 'image/png', body: PNG })
      session.external.push(url.href)
      return route.abort()
    },
  )
  context.on('request', r => {
    const url = new URL(r.url())
    if (url.origin === ORIGIN && url.pathname.startsWith('/api/')) session.api.push(`${r.method()} ${url.pathname}`)
  })
  context.on('console', msg => {
    if (/Content.Security.Policy|Refused to/i.test(msg.text())) session.problems.push(`csp: ${msg.text()}`)
  })
  context.on('weberror', err => session.problems.push(`page error: ${err.error().message}`))
  session.page = await context.newPage()
  return session
}

async function closeBrowser(s: Session, name: string) {
  for (const page of s.context.pages()) {
    const csp = await page.evaluate(() => window.__csp).catch(() => [])
    s.problems.push(...csp.map(v => `csp: ${v}`))
  }
  check(`${name}: no CSP violations or page errors`, s.problems.length === 0, s.problems)
  check(`${name}: no requests to other hosts (bar Spotify's login page and album art)`, s.external.length === 0, s.external)
  await s.context.close()
}

const marks = (page: Page) => page.evaluate(() => ({ ...window.__marks }))
const waitMark = (page: Page, key: string, timeout = 30_000) =>
  page.waitForFunction(k => window.__marks[k] !== undefined, key, { timeout })
const count = (list: string[], pattern: RegExp) => list.filter(x => pattern.test(x)).length
const until = async (test: () => boolean, timeout = 10_000) => {
  const end = Date.now() + timeout
  while (!test() && Date.now() < end) await new Promise(r => setTimeout(r, 25))
  return test()
}
const isNaming = (page: Page) => page.evaluate(() => document.body.textContent!.includes('Naming'))
const LABEL = /Night Owls|Dreamers|Pilgrims|Architects|Drifters|Loyalists|Explorers|Romantics/

async function login(s: Session, user: string) {
  spotifyUser = user
  await s.page.goto(`${ORIGIN}/`)
  await s.page.getByRole('button', { name: 'Continue with Spotify' }).click()
}

/** New-user flow from the click on "Continue with Spotify" to the named map. */
async function newUserFlow(s: Session, user: string, label: string, expectLlmTagCalls: number) {
  const lastfmBefore = upstream.count('ws.audioscrobbler.com')
  const tagCallsBefore = upstream.tagCalls
  await login(s, user)
  await s.page.waitForURL(`${ORIGIN}/dashboard`)
  await waitMark(s.page, 'map')
  const atMap = await marks(s.page)
  await waitMark(s.page, 'labels')
  const m = await marks(s.page)
  time(`${label}: map shown`, m.map, 'from the click on "Continue with Spotify", incl. the OAuth round trip')
  time(`${label}: archetype names shown`, m.labels)
  check(`${label}: progress steps shown in order`, atMap.fetchStep < atMap.tagStep && atMap.tagStep < atMap.mapStep, atMap)
  check(`${label}: every track on the map`, (await s.page.locator('circle.tp').count()) === 120)
  check(`${label}: names streamed in`, (await s.page.getByText(LABEL).count()) > 0)
  const llmTagCalls = upstream.tagCalls - tagCallsBefore
  const lastfmCalls = upstream.count('ws.audioscrobbler.com') - lastfmBefore
  console.log(`       (${lastfmCalls} Last.fm calls, ${llmTagCalls} LLM tag calls)`)
  check(`${label}: tagged with ${expectLlmTagCalls} LLM call(s)`, llmTagCalls === expectLlmTagCalls, { llmTagCalls, lastfmCalls })
  return m
}

// ── scenarios ──────────────────────────────────────────────────────────────

try {
  console.log(`\nE2E against ${ORIGIN} (production build, simulated upstream latencies: ` +
    `Spotify ${LATENCY.spotify} ms/call, Last.fm ${LATENCY.lastfm} ms/call, OpenAI ${LATENCY.openaiTags} ms per 10-artist tag chunk, ` +
    `labels streamed over ${LATENCY.openaiLabels} ms)\n`)

  // 1. Login page
  console.log('Login page')
  const a = await openBrowser()
  const home = await a.page.goto(`${ORIGIN}/`)
  check('CSP header from vercel.json on the page', home?.headers()['content-security-policy'] === CSP)
  check('security headers from vercel.json', home?.headers()['x-frame-options'] === 'DENY' && home?.headers()['x-content-type-options'] === 'nosniff')
  await waitMark(a.page, 'loginButton')
  const fcp = await a.page.evaluate(() => performance.getEntriesByName('first-contentful-paint')[0]?.startTime)
  time('login page: first contentful paint', fcp)
  time('login page: "Continue with Spotify" shown', (await marks(a.page)).loginButton, 'after the /api/auth/me check')
  const dashboardHtml = await a.page.request.get(`${ORIGIN}/dashboard`)
  check('SPA rewrite: /dashboard serves index.html with the CSP', dashboardHtml.ok() && dashboardHtml.headers()['content-security-policy'] === CSP)
  const unknownApi = await a.page.request.get(`${ORIGIN}/api/nope`)
  check('/api/* is not rewritten to the SPA', unknownApi.status() === 404 && (await unknownApi.json()).detail === 'Not found')

  // 2. New user, cold tag cache, Last.fm on
  console.log('\nNew user (cold tag cache, Last.fm + LLM)')
  // Last.fm gets what fits in its 3 s budget at 4 calls a second (13 of 70
  // artists); the other 57 go straight to the LLM (6 calls), and Last.fm's 3
  // misses in one more call as soon as the last Last.fm call has started
  await newUserFlow(a, 'alice', 'new user, cold tag cache', 7)
  const lastfmAt = upstream.log.filter(l => l.host === 'ws.audioscrobbler.com').map(l => l.at).sort((x, y) => x - y)
  check(
    'Last.fm paced: at most 4 calls up front, then 4 a second',
    lastfmAt.length > 0 && lastfmAt.every((at, i) => i + 1 <= 4 + Math.floor(((at - lastfmAt[0] + 50) * 4) / 1000)),
    lastfmAt.map(at => at - lastfmAt[0]),
  )
  check('new user: library → tags → save → labels', ['GET /api/library/spotify', 'POST /api/tags', 'POST /api/analyses', 'POST /api/labels'].every(c => a.api.includes(c)), a.api)
  check('new user: names saved onto the analysis', await until(() => count(a.api, /^PATCH \/api\/analyses\/[0-9a-f-]{36}$/) === 1), a.api)
  const savedId = await a.page.evaluate(() => JSON.parse(localStorage.getItem('aural-dna:analyses') ?? '[]')[0]?.id)
  check('new user: analysis id kept in this browser', /^[0-9a-f-]{36}$/.test(savedId ?? ''))

  // 3. Archetype count switching
  console.log('\nSwitching the archetype count')
  let t0 = Date.now()
  await a.page.locator('select').selectOption('3')
  await a.page.waitForFunction(() => document.querySelectorAll('g.centroid-labels text').length === 3)
  time('k 5 → 3: map redrawn', Date.now() - t0, 'no engine run; names for k=3 then stream in')
  t0 = Date.now()
  await a.page.waitForFunction(() => !document.body.textContent!.includes('Naming'), null, { timeout: 15_000 })
  time('k 5 → 3: names streamed', Date.now() - t0)
  check('k=3 names saved', await until(() => count(a.api, /^PATCH \/api\/analyses\//) === 2), a.api)
  const labelCalls = count(a.api, /^POST \/api\/labels$/)
  t0 = Date.now()
  await a.page.locator('select').selectOption('5')
  await a.page.waitForFunction(() => document.querySelectorAll('g.centroid-labels text').length === 5)
  time('k 3 → 5: map redrawn', Date.now() - t0, 'names already known')
  check('k 3 → 5: names shown at once, not fetched again', !(await isNaming(a.page)) && count(a.api, /^POST \/api\/labels$/) === labelCalls)
  const announced = await a.page.locator('[aria-live="polite"] p').allTextContents()
  check('names announced in an aria-live region', announced.length === 5 && announced.every(t => LABEL.test(t)), announced)
  await a.page.setViewportSize({ width: 390, height: 844 })
  check('phone width: "Refresh from Spotify" still reachable', await a.page.getByRole('button', { name: 'Refresh from Spotify' }).isVisible())
  await a.page.setViewportSize({ width: 1280, height: 800 })

  // 4. Returning user, same browser
  console.log('\nReturning user (same browser)')
  const returning: number[] = []
  for (let i = 0; i < 3; i++) {
    a.api.length = 0
    await a.page.reload()
    await waitMark(a.page, 'labels')
    const m = await marks(a.page)
    returning.push(m.map)
    check(`returning #${i + 1}: names shown with the map`, Math.abs(m.labels - m.map) < 50, m)
    check(`returning #${i + 1}: no Spotify, tagging or labelling calls`, a.api.every(c => !/library|tags|labels/.test(c)) && a.api.includes(`GET /api/analyses/${savedId}`), a.api)
  }
  time('returning user: map shown (median of 3 reloads)', median(returning), `max ${Math.round(Math.max(...returning))} ms`)
  check('returning user: map in under 2 s', Math.max(...returning) < 2000, returning)
  a.api.length = 0
  await a.page.locator('select').selectOption('3')
  await a.page.waitForFunction(() => document.querySelectorAll('g.centroid-labels text').length === 3)
  check('returning user: saved k=3 names shown without a labels call', !(await isNaming(a.page)) && !a.api.some(c => c.includes('labels')), a.api)

  // 5. Returning user on another browser: GET /api/analyses/latest
  console.log('\nReturning user (another browser)')
  const b = await openBrowser()
  await login(b, 'alice')
  await waitMark(b.page, 'labels')
  const mb = await marks(b.page)
  time('returning user, new browser: map shown', mb.map, 'from the login click, incl. the OAuth round trip')
  check('new browser: restored from /api/analyses/latest, nothing recomputed', b.api.includes('GET /api/analyses/latest') && b.api.every(c => !/library|tags|labels/.test(c)), b.api)

  // 6. Delete my data
  console.log('\nDelete my data')
  b.page.once('dialog', d => void d.accept())
  await b.page.getByRole('button', { name: 'Delete my data' }).click()
  await b.page.getByText('Your data has been deleted').waitFor()
  check('deleted: confirmation shown, this browser’s ids cleared', (await b.page.evaluate(() => localStorage.getItem('aural-dna:analyses'))) === null)
  check('deleted: GET /api/analyses/latest → 404', (await b.page.request.get(`${ORIGIN}/api/analyses/latest`)).status() === 404)
  check('deleted: GET /api/analyses/<id> → 404', (await b.page.request.get(`${ORIGIN}/api/analyses/${savedId}`)).status() === 404)
  await closeBrowser(b, 'second browser')

  // The first browser's saved id is gone: it recomputes (tags and names now cached)
  console.log('\nAfter deletion, the first browser recomputes')
  const tagsBefore = upstream.tagCalls
  const labelsBefore = upstream.labelCalls
  const lastfmBefore = upstream.count('ws.audioscrobbler.com')
  a.api.length = 0
  await a.page.reload()
  await waitMark(a.page, 'labels')
  const ma = await marks(a.page)
  time('recompute after deletion (warm tag + label caches): map shown', ma.map, 'from page load')
  check('recompute: stale id dropped, then library → tags', a.api.includes(`GET /api/analyses/${savedId}`) && a.api.includes('GET /api/analyses/latest') && a.api.includes('POST /api/tags'), a.api)
  check('recompute: tags and names from the caches (no Last.fm or OpenAI calls)',
    upstream.tagCalls === tagsBefore && upstream.labelCalls === labelsBefore && upstream.count('ws.audioscrobbler.com') === lastfmBefore)
  await closeBrowser(a, 'first browser')

  // 7. New user, warm tag cache (same artists as alice)
  console.log('\nNew user (warm tag cache)')
  const c = await openBrowser()
  await newUserFlow(c, 'bob', 'new user, warm tag cache', 0)
  await closeBrowser(c, 'warm-cache browser')

  // 8. New user, cold tag cache, no Last.fm: every artist goes to the LLM
  console.log('\nNew user (cold tag cache, LLM only)')
  process.env.LASTFM_API_KEY = ''
  const d = await openBrowser()
  await newUserFlow(d, 'carol', 'new user, cold tag cache, no Last.fm', 7)
  process.env.LASTFM_API_KEY = 'e2e-lastfm-fake'
  await closeBrowser(d, 'LLM-only browser')

  // 9. An account Spotify refuses (not on the app's allowlist)
  console.log('\nNot allowlisted')
  const e = await openBrowser()
  await login(e, 'dave')
  await e.page.waitForURL(`${ORIGIN}/?auth_error=not_allowlisted`)
  check('Spotify 403 → login page explains the allowlist', await e.page.getByText(/limited to a few invited Spotify accounts/).first().isVisible())
  check('not logged in afterwards', (await e.page.request.get(`${ORIGIN}/api/auth/me`)).status() === 401)
  await e.page.goto(`${ORIGIN}/?auth_error=invalid_state`)
  check('invalid_state: explains that only the most recent sign-in works', await e.page.getByText(/Only your most recent Spotify sign-in works/).isVisible())
  await closeBrowser(e, 'refused browser')

  // 10. Demo: static, no API
  console.log('\nDemo')
  const f = await openBrowser()
  await f.page.goto(`${ORIGIN}/demo`)
  await waitMark(f.page, 'labels')
  const md = await marks(f.page)
  time('/demo: first contentful paint', await f.page.evaluate(() => performance.getEntriesByName('first-contentful-paint')[0]?.startTime))
  time('/demo: map shown', md.map)
  check('/demo: the sample profile’s 92 tracks', (await f.page.locator('circle.tp').count()) === 92)
  check('/demo: says it is synthetic', await f.page.getByText(/not a real listener's history/).first().isVisible())
  await f.page.goto(`${ORIGIN}/demo?engine=browser`)
  await waitMark(f.page, 'labels', 60_000)
  time('/demo?engine=browser: map shown (engine in a Web Worker)', (await marks(f.page)).map)
  check('/demo?engine=browser: 92 tracks recomputed', (await f.page.locator('circle.tp').count()) === 92)
  check('/demo and /demo?engine=browser: no /api calls at all', f.api.length === 0, f.api)
  await closeBrowser(f, 'demo browser')

  check('no unexpected outbound requests from the API', upstream.unexpected.length === 0, upstream.unexpected)
} catch (err) {
  check('run completed', false, err instanceof Error ? err.stack : String(err))
} finally {
  await browser.close()
  await new Promise<void>(resolve => server.httpServer.close(() => resolve()))
  upstream.uninstall()
}

const failed = checks.filter(c => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
console.log('\nSimulated timings (local loopback; upstream latencies simulated as above):')
for (const t of timings) console.log(`  ${String(t.ms).padStart(6)} ms  ${t.name}${t.note ? ` — ${t.note}` : ''}`)
if (process.env.E2E_RESULTS) writeFileSync(process.env.E2E_RESULTS, JSON.stringify({ latency: LATENCY, checks, timings }, null, 2))
process.exit(failed.length ? 1 : 0)
