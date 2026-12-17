/**
 * Archetype names for clusters (/api/labels), as
 * backend/app/services/labelling.py: one LLM call per request for the
 * clusters not in the cache, today's prompt, a fallback when the model
 * gives nothing usable.
 *
 * The call is streamed and parsed as it arrives (TopLevelEntryScanner), so
 * each cluster's name is sent to the browser as soon as the model has
 * finished writing it.
 *
 * Cache: per function instance, keyed by the cluster's genre fingerprint
 * *and* a hash of its track ids. Descriptions are written from one user's
 * track names, so a cached label is only reused for the same set of tracks
 * and never shown for another library whose cluster merely shares its top
 * genres. (Each saved analysis also keeps its labels; this cache only saves
 * LLM calls when a library is analysed again.)
 */
import { createHash } from 'node:crypto'
import type OpenAI from 'openai'

export interface LabelTrack {
  track_id: string
  track_name: string
  artist_name: string
}

export interface LabelCluster {
  cluster_id: number
  top_genres: string[]
  track_count: number
  tracks: LabelTrack[]
}

export interface Label {
  label: string
  description: string
}

export const MAX_LABEL_LENGTH = 80
export const MAX_DESCRIPTION_LENGTH = 600
const SAMPLE_TRACKS = 8
const MAX_CACHED_LABELS = 2000

// Same wording as backend/app/services/labelling.py
export const LABEL_SYSTEM_PROMPT = `You are a music critic and cultural analyst with a gift for evocative language.
Given a list of sonic clusters — each described by its dominant genres and a
sample of artist/track names — return a JSON object where each key is the
cluster_id (as a string) and the value is an object with two fields:

  "label"       : a short, punchy archetype name (3-5 words, title case).
                  Be creative — avoid generic terms like "Alternative" or
                  "Hip-Hop Fan".  Examples: "Neon Underground Rebel",
                  "Velvet Introspection Hour", "Concrete Poet", "Voltage Dreamer".
  "description" : exactly two sentences describing the musical personality and
                  emotional world of this cluster.  Write in second person
                  ("You gravitate toward...").

Return ONLY the JSON object — no markdown, no extra keys.`

/** Python's json.dumps(obj, indent=2) for the plain values used here (ASCII-escaped). */
function pyJsonIndent2(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/[\u0080-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

export function labelUserMessage(clusters: LabelCluster[]): string {
  const summaries: Record<string, unknown> = {}
  for (const c of clusters) {
    // Up to 8 track names give the model flavour without blowing tokens
    summaries[String(c.cluster_id)] = {
      top_genres: c.top_genres,
      sample_tracks: c.tracks.slice(0, SAMPLE_TRACKS).map(t => `${t.track_name} — ${t.artist_name}`),
      track_count: c.track_count,
    }
  }
  return `Label the following sonic clusters:\n${pyJsonIndent2(summaries)}`
}

export function fingerprint(genres: string[]): string {
  return genres.map(g => g.toLowerCase()).sort().join('|')
}

/** Genre fingerprint + hash of the cluster's track ids (order-independent). */
export function labelCacheKey(cluster: LabelCluster): string {
  const ids = cluster.tracks.map(t => String(t.track_id)).sort()
  const digest = createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 32)
  return `${fingerprint(cluster.top_genres)}#${digest}`
}

export function fallbackDescription(cluster: LabelCluster): string {
  return (
    `A distinctive cluster built around ${cluster.top_genres.slice(0, 3).join(', ')}. ` +
    'This archetype reflects a consistent and recognisable corner of your musical taste.'
  )
}

export function fallbackLabel(cluster: LabelCluster): Label {
  return { label: `Sonic Archetype ${cluster.cluster_id}`, description: fallbackDescription(cluster) }
}

/** The model's entry for a cluster, with today's defaults for a missing name or description. */
export function labelFromModel(value: unknown, cluster: LabelCluster): Label {
  const entry = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : null
  const description = typeof entry.description === 'string' && entry.description.trim() ? entry.description.trim() : null
  return {
    label: (label ?? `Sonic Archetype ${cluster.cluster_id}`).slice(0, MAX_LABEL_LENGTH),
    description: (description ?? fallbackDescription(cluster)).slice(0, MAX_DESCRIPTION_LENGTH),
  }
}

// ---------------------------------------------------------------------------
// Cache (bounded LRU, per instance)
// ---------------------------------------------------------------------------

const cache = new Map<string, Label>()

export function cachedLabel(cluster: LabelCluster): Label | null {
  const key = labelCacheKey(cluster)
  const hit = cache.get(key)
  if (!hit) return null
  cache.delete(key) // move to the most recently used end
  cache.set(key, hit)
  return { ...hit }
}

export function cacheLabel(cluster: LabelCluster, label: Label): void {
  const key = labelCacheKey(cluster)
  cache.delete(key)
  cache.set(key, { ...label })
  while (cache.size > MAX_CACHED_LABELS) cache.delete(cache.keys().next().value!)
}

export function clearLabelCache(): void {
  cache.clear()
}

// ---------------------------------------------------------------------------
// Incremental parsing of the streamed JSON object
// ---------------------------------------------------------------------------

/**
 * Feeds on the text of a JSON object as it streams in and returns each
 * top-level entry whose value is an object, as soon as that value is
 * complete: `{"0": {...}, "1": {...}}` yields ["0", {...}] once the first
 * inner object closes. Other values are skipped; malformed text yields
 * nothing more (the caller parses the whole text at the end).
 */
export class TopLevelEntryScanner {
  private text = ''
  private pos = 0
  private depth = 0
  private inString = false
  private escaped = false
  private stringStart = -1
  private key: string | null = null
  private expectValue = false
  private valueStart = -1
  private broken = false

  push(chunk: string): [string, unknown][] {
    this.text += chunk
    const out: [string, unknown][] = []
    if (this.broken) return out
    for (; this.pos < this.text.length; this.pos++) {
      const ch = this.text[this.pos]
      if (this.inString) {
        if (this.escaped) this.escaped = false
        else if (ch === '\\') this.escaped = true
        else if (ch === '"') {
          this.inString = false
          if (this.depth === 1 && this.key === null && !this.expectValue) {
            try {
              this.key = JSON.parse(this.text.slice(this.stringStart, this.pos + 1))
            } catch {
              this.broken = true
              return out
            }
          }
        }
        continue
      }
      if (ch === '"') {
        this.inString = true
        this.stringStart = this.pos
      } else if (ch === ':' && this.depth === 1 && this.key !== null) {
        this.expectValue = true
      } else if (ch === '{' || ch === '[') {
        if (this.depth === 1 && this.expectValue && this.valueStart < 0) this.valueStart = this.pos
        this.depth++
      } else if (ch === '}' || ch === ']') {
        this.depth--
        if (this.depth === 1 && this.valueStart >= 0) {
          try {
            out.push([this.key!, JSON.parse(this.text.slice(this.valueStart, this.pos + 1))])
          } catch {
            // not valid JSON after all; the final full parse decides
          }
          this.valueStart = -1
        }
      } else if (ch === ',' && this.depth === 1) {
        this.key = null
        this.expectValue = false
        this.valueStart = -1
      }
    }
    return out
  }

  get fullText(): string {
    return this.text
  }
}

/**
 * Ask the model to name these clusters, calling onLabel for each one as soon
 * as it is complete in the stream. Returns the ids the model labelled (with
 * a usable or defaulted entry); throws if the call fails before finishing.
 */
export async function streamModelLabels(
  client: OpenAI,
  model: string,
  clusters: LabelCluster[],
  onLabel: (cluster: LabelCluster, label: Label) => void,
  signal?: AbortSignal,
): Promise<Set<number>> {
  const byId = new Map(clusters.map(c => [String(c.cluster_id), c]))
  const done = new Set<number>()
  const emit = (key: string, value: unknown) => {
    const cluster = byId.get(key)
    if (!cluster || done.has(cluster.cluster_id)) return
    done.add(cluster.cluster_id)
    onLabel(cluster, labelFromModel(value, cluster))
  }

  const stream = await client.chat.completions.create(
    {
      model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: LABEL_SYSTEM_PROMPT },
        { role: 'user', content: labelUserMessage(clusters) },
      ],
      temperature: 0.7, // higher temperature for more creative labels
      stream: true,
    },
    { signal },
  )
  const scanner = new TopLevelEntryScanner()
  for await (const chunk of stream) {
    const delta = chunk.choices?.[0]?.delta?.content
    if (delta) for (const [key, value] of scanner.push(delta)) emit(key, value)
  }

  // Whatever the scanner could not attribute (e.g. a wrapper object)
  try {
    const parsed = JSON.parse(scanner.fullText || '{}') as Record<string, unknown>
    const inner = Object.keys(parsed).some(k => byId.has(k)) ? parsed : Object.values(parsed).find(v => v && typeof v === 'object')
    for (const [key, value] of Object.entries((inner ?? {}) as Record<string, unknown>)) emit(key, value)
  } catch {
    console.warn('[api] OpenAI returned invalid JSON for cluster labels; using defaults')
  }
  // The model answered but skipped some clusters: today's per-cluster defaults
  for (const cluster of clusters) if (!done.has(cluster.cluster_id)) emit(String(cluster.cluster_id), {})
  return done
}
