/**
 * POST /api/labels  { clusters: LabelCluster[] }   (1–8 clusters of one k)
 *   → 200, Content-Type: application/x-ndjson — one JSON object per line:
 *       {"type":"label","cluster_id":2,"label":"…","description":"…","source":"cache"|"llm"|"fallback"}
 *       … one line per cluster, in the order they are ready (cached first) …
 *       {"type":"done","fallback":false}
 *
 * The browser renders the map first and fills in archetype names as lines
 * arrive. If the model call fails, the remaining clusters get fallback
 * names ("Sonic Archetype N", source "fallback") and the final line says
 * {"fallback": true}; fallbacks are not cached, so asking again retries.
 *
 * Needs a session. Rate-limited per user and IP; a request that needs the
 * model takes one call from the daily LLM budgets (global and per user).
 * Any of these → 429 with Retry-After before anything is streamed.
 *
 * The browser going away aborts the model call, and nothing more is written
 * after that: it cancels the response stream and, on Vercel (vercel.json:
 * "supportsCancellation"), aborts request.signal. A request already gone
 * before the model is asked takes nothing from the daily LLM budgets.
 */
import { getConfig } from './_lib/config.js'
import { deadline } from './_lib/deadline.js'
import { deps } from './_lib/deps.js'
import { HttpError, assertSameSite, readJson, route } from './_lib/http.js'
import {
  type Label,
  type LabelCluster,
  cacheLabel,
  cachedLabel,
  fallbackLabel,
  streamModelLabels,
} from './_lib/labels.js'
import { enforceLimit, secondsUntilUtcMidnight, takeLlmBudget, tooManyRequests } from './_lib/limits.js'
import { openaiClient } from './_lib/llm.js'
import { ownerKey, requireSession } from './_lib/session.js'

const MAX_BODY_BYTES = 256 * 1024
const MAX_CLUSTERS = 8
const MAX_TRACKS = 1000
const MODEL_DEADLINE_MS = 50_000

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max

function parseClusters(body: unknown): LabelCluster[] {
  const bad = (what: string) => new HttpError(400, `Invalid clusters: ${what}.`)
  const clusters = (body as { clusters?: unknown } | null)?.clusters
  if (!Array.isArray(clusters) || clusters.length === 0 || clusters.length > MAX_CLUSTERS) {
    throw bad(`send 1 to ${MAX_CLUSTERS} clusters`)
  }
  let totalTracks = 0
  const ids = new Set<number>()
  const out = clusters.map((raw): LabelCluster => {
    const c = raw as Record<string, unknown>
    const id = c?.cluster_id
    if (!Number.isInteger(id) || (id as number) < 0 || (id as number) >= MAX_CLUSTERS || ids.has(id as number)) throw bad('cluster_id')
    ids.add(id as number)
    if (!Array.isArray(c.top_genres) || c.top_genres.length > 10 || !c.top_genres.every(g => isStr(g, 80))) throw bad('top_genres')
    if (!Number.isInteger(c.track_count) || (c.track_count as number) < 0 || (c.track_count as number) > MAX_TRACKS) throw bad('track_count')
    if (!Array.isArray(c.tracks) || c.tracks.length === 0) throw bad('tracks')
    totalTracks += c.tracks.length
    if (totalTracks > MAX_TRACKS) throw bad('too many tracks')
    const tracks = c.tracks.map(t => {
      const tr = t as Record<string, unknown>
      if (!isStr(tr?.track_id, 64) || !isStr(tr.track_name, 300) || !isStr(tr.artist_name, 300)) throw bad('tracks')
      return { track_id: tr.track_id, track_name: tr.track_name, artist_name: tr.artist_name }
    })
    return { cluster_id: id as number, top_genres: c.top_genres as string[], track_count: c.track_count as number, tracks }
  })
  return out
}

export const POST = route(async ctx => {
  assertSameSite(ctx.request)
  const config = getConfig()
  const session = await requireSession(ctx, config)
  const clusters = parseClusters(await readJson(ctx.request, MAX_BODY_BYTES))
  const owner = ownerKey(config, session)
  await enforceLimit('labels', ctx.request, config, owner)

  const ready: [LabelCluster, Label][] = []
  const pending: LabelCluster[] = []
  for (const cluster of clusters) {
    const hit = cachedLabel(cluster)
    if (hit) ready.push([cluster, hit])
    else pending.push(cluster)
  }

  // The browser cancels the response when the labels stop mattering to it
  // (the page closed, the user logged out or started another run), and on
  // Vercel a disconnect aborts request.signal: either way, stop the model
  // call instead of paying for an answer nobody reads.
  const request = ctx.request
  const clientGone = new AbortController()
  let closed = false
  const goneAway = (reason?: unknown) => {
    closed = true
    clientGone.abort(reason ?? new DOMException('The client went away', 'AbortError'))
  }
  const onRequestAbort = () => goneAway(request.signal.reason)

  const client = pending.length && !request.signal.aborted ? openaiClient(config) : null
  if (client) {
    const budget = await takeLlmBudget(config, owner)
    if (!budget.allowed) throw tooManyRequests(budget.message, secondsUntilUtcMidnight(deps().now()))
  }

  const encoder = new TextEncoder()
  if (request.signal.aborted) onRequestAbort()
  else request.signal.addEventListener('abort', onRequestAbort, { once: true })
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        await write(controller)
      } finally {
        request.signal.removeEventListener('abort', onRequestAbort)
        // Ends the stream also when the request was aborted mid-way (no-op if cancelled)
        try {
          controller.close()
        } catch {
          // already closed or cancelled
        }
      }
    },
    cancel(reason) {
      goneAway(reason)
    },
  })

  async function write(controller: ReadableStreamDefaultController<Uint8Array>) {
    const send = (line: object) => {
      if (closed) return
      try {
        controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`))
      } catch {
        closed = true // cancelled between the check and the enqueue
      }
    }
    const sendLabel = (cluster: LabelCluster, label: Label, source: 'cache' | 'llm' | 'fallback') =>
      send({ type: 'label', cluster_id: cluster.cluster_id, label: label.label, description: label.description, source })

    for (const [cluster, label] of ready) sendLabel(cluster, label, 'cache')
    let fallback = false
    if (pending.length) {
      const labelled = new Set<number>()
      if (client && !closed) {
        const limit = deadline(MODEL_DEADLINE_MS, clientGone.signal)
        try {
          await streamModelLabels(
            client,
            config.openaiModel,
            pending,
            (cluster, label) => {
              labelled.add(cluster.cluster_id)
              cacheLabel(cluster, label)
              sendLabel(cluster, label, 'llm')
            },
            limit.signal,
          )
        } catch (err) {
          // Labelling failure is non-fatal: degrade to generic names, retry next time
          if (!closed) console.warn(`[api] archetype labelling failed: ${err instanceof Error ? err.message : err}`)
        } finally {
          limit.clear()
        }
      }
      if (closed) return
      for (const cluster of pending) {
        if (labelled.has(cluster.cluster_id)) continue
        fallback = true
        sendLabel(cluster, fallbackLabel(cluster), 'fallback')
      }
    }
    send({ type: 'done', fallback })
  }

  return new Response(body, {
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'x-content-type-options': 'nosniff',
    },
  })
})
