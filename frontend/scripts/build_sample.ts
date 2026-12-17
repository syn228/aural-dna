/**
 * Builds public/sample-data/analysis.json, the /demo profile, with the
 * browser's taste engine (src/engine) — the same code that maps a real
 * user's library — from the synthetic library in sample-library.json.
 *
 *   npm run build:sample            (node scripts/build_sample.ts)
 *
 * Port of backend/scripts/build_demo.py's synthetic mode: each cluster is
 * named from the hand-written archetypes by the genre families of its
 * tracks, so the demo needs no LLM. The output has the same shape as
 * before ({ meta, by_k }); meta.source stays "synthetic" and the banner
 * still says it is not a real listener's history.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runEngine } from '../src/engine/engine.ts'
import type { ClusterSummary, EngineTrack } from '../src/engine/types.ts'

interface SampleTrack {
  track_id: string
  track_name: string
  artist_name: string
  genres: string[]
  time_ranges: string[]
  /** Genre family, used only to pick the hand-written archetype names. */
  family: string
}

interface Archetype {
  /** The families that make up a cluster with this name, or "broad" for 4+ significant families. */
  families: string[] | 'broad'
  label: string
  description: string
}

interface Library {
  tracks: SampleTrack[]
  archetypes: Archetype[]
  labelling: { significant_share: number; family_share: number; broad_min_families: number; uncharted_label: string }
}

const K_VALUES = [3, 4, 5, 6, 7, 8]
const DEFAULT_K = 5
const here = (path: string) => new URL(path, import.meta.url)
const OUTPUT = here('../public/sample-data/analysis.json')

/** Same wording as the server's fallback (api/_lib/labels.ts). */
function fallbackLabel(cluster: ClusterSummary, label?: string) {
  return {
    label: label ?? `Sonic Archetype ${cluster.cluster_id}`,
    description:
      `A distinctive cluster built around ${cluster.top_genres.slice(0, 3).join(', ')}. ` +
      'This archetype reflects a consistent and recognisable corner of your musical taste.',
  }
}

const familyKey = (families: Iterable<string>) => [...families].sort().join('|')

export function syntheticLabeller(library: Library) {
  const familyOf = new Map(library.tracks.map(t => [t.track_id, t.family]))
  const { significant_share, family_share, broad_min_families, uncharted_label } = library.labelling
  const broad = library.archetypes.find(a => a.families === 'broad')
  const byFamilies = new Map(
    library.archetypes.filter(a => a.families !== 'broad').map(a => [familyKey(a.families as string[]), a]),
  )

  return (cluster: ClusterSummary) => {
    const counts = new Map<string, number>()
    for (const t of cluster.tracks) {
      const family = familyOf.get(t.track_id)!
      counts.set(family, (counts.get(family) ?? 0) + 1)
    }
    const n = cluster.track_count
    const shares = [...counts].map(([family, count]) => [family, count / n] as const)
    const significant = shares.filter(([, share]) => share >= significant_share)
    const archetype =
      significant.length >= broad_min_families
        ? broad
        : byFamilies.get(familyKey(shares.filter(([, share]) => share >= family_share).map(([family]) => family)))
    if (archetype) return { label: archetype.label, description: archetype.description }
    console.warn(`  ! no hardcoded label for families ${familyKey(counts.keys())}; using fallback`)
    return fallbackLabel(cluster, uncharted_label)
  }
}

export function buildSample(library: Library) {
  const tracks: EngineTrack[] = library.tracks.map(t => ({
    track_id: t.track_id,
    track_name: t.track_name,
    artist_name: t.artist_name,
    album_art_url: null,
    spotify_url: null,
    genres: t.genres,
    time_ranges: t.time_ranges,
  }))
  const n = tracks.length
  const nArtists = new Set(tracks.map(t => t.artist_name)).size
  const ingest = {
    total_fetched: tracks.reduce((sum, t) => sum + t.time_ranges.length, 0),
    total_after_dedup: n,
    total_after_drop: n,
  }
  const label = syntheticLabeller(library)
  const result = runEngine(tracks, { kValues: K_VALUES })
  if (result.meta.n_dropped) throw new Error(`${result.meta.n_dropped} sample tracks have no genres`)

  const by_k = Object.fromEntries(
    K_VALUES.map(k => {
      const body = result.by_k[String(k)]
      return [
        String(k),
        {
          ...body,
          clusters: body.clusters.map(c => ({ ...c, ...label(c) })),
          ingest,
        },
      ]
    }),
  )
  return {
    meta: {
      source: 'synthetic',
      description: `a synthetic library of ${n} tracks by ${nArtists} well-known artists, not a real listener's history.`,
      default_k: DEFAULT_K,
      k_values: K_VALUES,
    },
    by_k,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const library = JSON.parse(readFileSync(here('./sample-library.json'), 'utf8')) as Library
  console.log(`Building the sample profile from ${library.tracks.length} synthetic tracks…`)
  const sample = buildSample(library)
  for (const [k, body] of Object.entries(sample.by_k)) {
    console.log(`  k=${k}: ` + body.clusters.map(c => `${c.label} (${c.track_count})`).join(' · '))
  }
  const text = JSON.stringify(sample) + '\n'
  writeFileSync(OUTPUT, text)
  console.log(`Wrote ${fileURLToPath(OUTPUT)} (${Math.round(text.length / 1024)} KB)`)
}
