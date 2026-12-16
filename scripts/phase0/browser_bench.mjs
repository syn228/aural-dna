/**
 * Times the taste engine in headless Chrome (Phase 0 exit check b).
 *
 * Builds scripts/phase0/bench with the frontend's Vite (same worker bundling
 * as the app), serves it, and for each library in scripts/phase0/libraries/
 * runs the engine N times in the Web Worker, unthrottled and with
 * Emulation.setCPUThrottlingRate (default 4x, a stand-in for a mid-range
 * laptop). DevTools CPU throttling does not reach dedicated workers, so the
 * throttled figures come from running the same engine on the page's main
 * thread (unthrottled main-thread runs show the throttle's actual factor).
 * The engine runs with its defaults (200 UMAP epochs); the throttled run is
 * repeated with 500 epochs (umap-learn's count) for comparison.
 *
 *   node scripts/phase0/browser_bench.mjs [--reps 7] [--throttle 4]
 *
 * Needs: `npm ci` in frontend/, playwright-core (PLAYWRIGHT_CORE, default
 * /tmp/phase0-tools/node_modules/playwright-core) and a Chrome/Chromium
 * binary (CHROME_PATH, default /usr/bin/google-chrome).
 * Writes scripts/phase0/results/browser_timings.json.
 */
import { createRequire } from 'node:module'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const FRONTEND = join(ROOT, 'frontend')
const OUT_DIR = join(tmpdir(), 'phase0-bench-dist')
const RESULTS = join(HERE, 'results', 'browser_timings.json')

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? Number(args[i + 1]) : fallback
}
const reps = flag('reps', 7)
const throttle = flag('throttle', 4)

const requireFromFrontend = createRequire(join(FRONTEND, 'package.json'))
const vite = await import(pathToFileURL(requireFromFrontend.resolve('vite')).href)
const pwPath = process.env.PLAYWRIGHT_CORE || '/tmp/phase0-tools/node_modules/playwright-core'
const { chromium } = createRequire(import.meta.url)(pwPath)

await vite.build({
  root: join(HERE, 'bench'),
  configFile: false,
  logLevel: 'warn',
  build: { outDir: OUT_DIR, emptyOutDir: true },
})
const server = await vite.preview({
  root: join(HERE, 'bench'),
  configFile: false,
  logLevel: 'warn',
  build: { outDir: OUT_DIR },
  preview: { host: '127.0.0.1', port: 4319, strictPort: false },
})
const url = server.resolvedUrls.local[0]

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  headless: true,
})
const libraries = readdirSync(join(HERE, 'libraries')).filter(f => f.endsWith('.json')).sort()

async function measure(tracks, mode, rate, options) {
  const page = await browser.newPage() // fresh page => fresh worker, cold first run
  await page.goto(url)
  await page.waitForFunction(() => document.title === 'bench ready')
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate })
  const out = await page.evaluate(([t, n, m, o]) => window.bench[m](t, n, o), [tracks, reps, mode, options])
  await page.close()
  return out
}

const median = xs => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}
const summary = runs => ({
  cold_ms: runs[0].wall_ms,
  warm_median_ms: median(runs.slice(1).map(r => r.wall_ms)),
  warm_engine_median_ms: median(runs.slice(1).map(r => r.total)),
  warm_projection_median_ms: median(runs.slice(1).map(r => r.projection)),
  runs,
})

const results = {
  browser: browser.version(),
  user_agent: null,
  reps,
  throttle_rate: throttle,
  libraries: {},
}
for (const file of libraries) {
  const name = file.replace(/\.json$/, '')
  const tracks = JSON.parse(readFileSync(join(HERE, 'libraries', file), 'utf8'))
  console.log(`  ${name} (${tracks.length} tracks)…`)
  const worker = await measure(tracks, 'worker', 1)
  const workerThrottled = await measure(tracks, 'worker', throttle)
  const main = await measure(tracks, 'mainThread', 1)
  const mainThrottled = await measure(tracks, 'mainThread', throttle)
  const mainThrottled500 = await measure(tracks, 'mainThread', throttle, { umap: { nEpochs: 500 } })
  results.libraries[name] = {
    n_tracks: tracks.length,
    worker: summary(worker.runs),
    worker_throttled: summary(workerThrottled.runs),
    main_thread: summary(main.runs),
    main_thread_throttled: summary(mainThrottled.runs),
    main_thread_throttled_500_epochs: summary(mainThrottled500.runs),
    labels: worker.labels,
    coords_k5: worker.coords,
  }
  const r = results.libraries[name]
  const ms = s => `${s.cold_ms.toFixed(0)}/${s.warm_median_ms.toFixed(0)} ms`
  console.log(
    `    cold/warm — worker ${ms(r.worker)}, worker@${throttle}x ${ms(r.worker_throttled)}, ` +
    `main ${ms(r.main_thread)}, main@${throttle}x ${ms(r.main_thread_throttled)}, ` +
    `main@${throttle}x 500 epochs ${ms(r.main_thread_throttled_500_epochs)}`,
  )
}
const page = await browser.newPage()
results.user_agent = await page.evaluate(() => navigator.userAgent)
await browser.close()
await new Promise(res => server.httpServer.close(res))

mkdirSync(dirname(RESULTS), { recursive: true })
writeFileSync(RESULTS, JSON.stringify(results, null, 1) + '\n')
console.log(`Wrote ${RESULTS}`)
