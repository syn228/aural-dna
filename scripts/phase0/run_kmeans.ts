/**
 * Runs only the TS KMeans (as the engine calls it: n_init=10, seed 42) on
 * given matrices, e.g. the Python pipeline's PCA scores, to tell KMeans
 * tie-breaking apart from PCA differences in scripts/phase0/compare.py.
 *
 *   node scripts/phase0/run_kmeans.ts <in.json> <out.json>
 *
 * in.json: [{ "X": number[][], "k": number }, ...]; out.json: [{ labels, inertia }, ...]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { kmeans } from '../../frontend/src/engine/kmeans.ts'

const [input, output] = process.argv.slice(2)
if (!input || !output) {
  console.error('usage: node run_kmeans.ts <in.json> <out.json>')
  process.exit(2)
}
const cases = JSON.parse(readFileSync(input, 'utf8')) as { X: number[][]; k: number }[]
const results = cases.map(({ X, k }) => {
  const r = kmeans(X.map(row => Float64Array.from(row)), k, { nInit: 10, seed: 42 })
  return { labels: Array.from(r.labels), inertia: r.inertia }
})
writeFileSync(output, JSON.stringify(results))
