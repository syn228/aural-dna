/**
 * Shared OpenAI client for genre tagging and archetype labelling.
 *
 * The SDK defaults (600 s timeout, 2 retries) would let one hung request
 * hold a function for many minutes, so calls fail fast instead: 30 s per
 * attempt and a single retry (as the Python backend did). Outbound requests
 * go through deps().fetch so tests can answer them.
 */
import OpenAI from 'openai'
import type { Config } from './config.js'
import { deps } from './deps.js'

export const OPENAI_TIMEOUT_MS = 30_000
export const OPENAI_MAX_RETRIES = 1

let cached: { key: string; client: OpenAI } | null = null

/** The client, or null when OPENAI_API_KEY is not set. */
export function openaiClient(config: Config): OpenAI | null {
  if (!config.openaiApiKey) return null
  if (cached?.key !== config.openaiApiKey) {
    cached = {
      key: config.openaiApiKey,
      client: new OpenAI({
        apiKey: config.openaiApiKey,
        timeout: OPENAI_TIMEOUT_MS,
        maxRetries: OPENAI_MAX_RETRIES,
        fetch: (url, init) => deps().fetch(url, init),
      }),
    }
  }
  return cached.client
}
