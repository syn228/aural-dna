/**
 * Vite plugin: serves the Vercel Functions (frontend/api) from the Vite dev
 * server and from `vite preview`, so `npm run dev` works end to end without
 * the Vercel CLI.
 *
 * - Server-side env vars come from frontend/.env.local (and the other .env
 *   files Vite reads) into process.env; only VITE_* ones ever reach the
 *   browser bundle, as usual.
 * - Without SUPABASE_URL/SUPABASE_SECRET_KEY the API uses its in-memory
 *   store (data lasts until the dev server restarts or the API code changes).
 * - In dev, route modules are loaded with Vite's SSR loader, so edits apply
 *   on the next request. `vite preview` also applies vercel.json's headers
 *   (CSP etc.), to check the production build as Vercel serves it.
 */
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { type Plugin, createServer, loadEnv } from 'vite'
import { createApiMiddleware } from './apiRouter.ts'

interface VercelHeaderRule {
  source: string
  headers: { key: string; value: string }[]
}

/** vercel.json `source` patterns as used here ("/(.*)", "/((?!api/).*)", "/:path*"). */
export function sourceToRegExp(source: string): RegExp {
  return new RegExp(`^${source.replace(/:\w+\*/g, '.*').replace(/:\w+/g, '[^/]+')}$`)
}

/** Middleware applying vercel.json's `headers` rules. */
export function vercelHeaders(vercelJsonPath: string) {
  const rules = ((JSON.parse(readFileSync(vercelJsonPath, 'utf8')).headers ?? []) as VercelHeaderRule[]).map(r => ({
    pattern: sourceToRegExp(r.source),
    headers: r.headers,
  }))
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const pathname = (req.url ?? '/').split('?')[0]
    for (const rule of rules) {
      if (rule.pattern.test(pathname)) for (const h of rule.headers) res.setHeader(h.key, h.value)
    }
    next()
  }
}

function loadServerEnv(mode: string, envDir: string): void {
  for (const [key, value] of Object.entries(loadEnv(mode, envDir, ''))) {
    if (process.env[key] === undefined) process.env[key] = value
  }
}

export function apiPlugin(): Plugin {
  let root = process.cwd()
  const underVitest = Boolean(process.env.VITEST)
  return {
    name: 'aural-dna-api',
    configResolved(config) {
      root = config.root
      if (!underVitest) loadServerEnv(config.mode, config.envDir || root)
    },
    configureServer(server) {
      if (underVitest) return
      server.middlewares.use(createApiMiddleware({ apiDir: join(root, 'api'), load: file => server.ssrLoadModule(file) }))
    },
    async configurePreviewServer(server) {
      // A second, middleware-only Vite instance just to load the TypeScript routes
      const loader = await createServer({
        root,
        configFile: false,
        logLevel: 'error',
        appType: 'custom',
        server: { middlewareMode: true, hmr: false, ws: false },
        optimizeDeps: { noDiscovery: true, include: [] },
      })
      server.httpServer.once('close', () => void loader.close())
      server.middlewares.use(vercelHeaders(join(root, 'vercel.json')))
      server.middlewares.use(createApiMiddleware({ apiDir: join(root, 'api'), load: file => loader.ssrLoadModule(file) }))
    },
  }
}
