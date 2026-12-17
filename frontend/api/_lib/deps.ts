/**
 * The few things a handler takes from its environment, swappable in tests:
 * the outbound fetch (Spotify, Last.fm, OpenAI, Supabase), the clock and the
 * repository. Defaults: the global fetch (looked up per call, so a stubbed
 * global also works), Date.now and repo/index.ts' choice of store.
 */
import { getRepository } from './repo/index.js'
import type { Repository } from './repo/types.js'

export interface Deps {
  fetch: typeof fetch
  now: () => number
  repo: () => Repository
}

const defaults: Deps = {
  fetch: (input, init) => globalThis.fetch(input, init),
  now: () => Date.now(),
  repo: () => getRepository(),
}

let overrides: Partial<Deps> = {}

export function deps(): Deps {
  return { ...defaults, ...overrides }
}

/** Tests only: replace some dependencies (call with no argument to reset). */
export function setDeps(next: Partial<Deps> = {}): void {
  overrides = next
}
