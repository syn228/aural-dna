/**
 * Runs the TypeScript taste engine in Node on one library and writes its
 * output (labels per k, map, PCA scores, timings) as JSON.
 *
 *   node scripts/phase0/run_engine.ts <library.json> <out.json> [--reps N]
 *        [--projection umap|pca] [--init spectral|random] [--knn exact|nndescent]
 *        [--epochs N]   (default: the engine's, 200)
 *
 * Needs Node >= 22.18 (runs .ts directly) and `npm ci` in frontend/ (umap-js).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { runEngine } from '../../frontend/src/engine/engine.ts'
import type { EngineOptions, EngineTrack } from '../../frontend/src/engine/types.ts'

const [input, output, ...rest] = process.argv.slice(2)
if (!input || !output) {
  console.error('usage: node run_engine.ts <library.json> <out.json> [--reps N] [--projection P] [--init I] [--knn K] [--epochs N]')
  process.exit(2)
}
const flag = (name: string, fallback: string) => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : fallback
}

const tracks = JSON.parse(readFileSync(input, 'utf8')) as EngineTrack[]
const reps = Number(flag('reps', '5'))
const options: EngineOptions = {
  projection: flag('projection', 'umap') as EngineOptions['projection'],
  umap: {
    init: flag('init', 'spectral') as 'spectral' | 'random',
    knn: flag('knn', 'exact') as 'exact' | 'nndescent',
    nEpochs: Number(flag('epochs', '0')) || undefined,
  },
  includeInternals: true,
}

const runs = []
let last = null
for (let r = 0; r < reps; r++) {
  const t0 = performance.now()
  last = runEngine(tracks, options)
  runs.push({ wall_ms: performance.now() - t0, ...last.timings })
}

writeFileSync(
  output,
  JSON.stringify({
    options,
    meta: last!.meta,
    runs,
    internals: last!.internals,
    by_k: last!.by_k,
  }),
)
