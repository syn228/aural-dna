/**
 * Server configuration from environment variables (see frontend/.env.example).
 *
 * Read on every call rather than once at import, so tests (and the dev
 * server, which loads .env files after start-up) can change process.env.
 */

export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini'
export const DEFAULT_LLM_DAILY_CAP = 500
export const DEFAULT_LLM_USER_DAILY_CAP = 60
/** SESSION_SECRET must be at least this long (it is the root of every key). */
export const MIN_SESSION_SECRET_LENGTH = 32

export interface Config {
  spotifyClientId: string
  spotifyClientSecret: string
  /** Exact redirect URI registered with Spotify; derived from the request when unset. */
  spotifyRedirectUri: string | null
  sessionSecret: string
  openaiApiKey: string | null
  openaiModel: string
  lastfmApiKey: string | null
  supabaseUrl: string | null
  supabaseSecretKey: string | null
  /** Global cap on LLM calls per UTC day (tag chunks + label requests). */
  llmDailyCap: number
  /** Cap on LLM calls per Spotify user per UTC day, within the global one. */
  llmUserDailyCap: number
  /** Public origin for redirects (e.g. https://aural-dna.vercel.app); relative redirects when unset. */
  appUrl: string | null
  /** Running on Vercel (production or preview): never fall back to the in-memory store. */
  onVercel: boolean
}

/** A missing or invalid server setting: logged, and answered with a generic 500. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

const str = (value: string | undefined): string | null => {
  const v = value?.trim()
  return v ? v : null
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? '', 10)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function getConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    spotifyClientId: str(env.SPOTIFY_CLIENT_ID) ?? '',
    spotifyClientSecret: str(env.SPOTIFY_CLIENT_SECRET) ?? '',
    spotifyRedirectUri: str(env.SPOTIFY_REDIRECT_URI),
    sessionSecret: env.SESSION_SECRET ?? '',
    openaiApiKey: str(env.OPENAI_API_KEY),
    openaiModel: str(env.OPENAI_MODEL) ?? DEFAULT_OPENAI_MODEL,
    lastfmApiKey: str(env.LASTFM_API_KEY),
    supabaseUrl: str(env.SUPABASE_URL),
    // SUPABASE_SERVICE_ROLE_KEY is the legacy name of the same server-only key
    supabaseSecretKey: str(env.SUPABASE_SECRET_KEY) ?? str(env.SUPABASE_SERVICE_ROLE_KEY),
    llmDailyCap: positiveInt(env.LLM_DAILY_CAP, DEFAULT_LLM_DAILY_CAP),
    llmUserDailyCap: positiveInt(env.LLM_USER_DAILY_CAP, DEFAULT_LLM_USER_DAILY_CAP),
    appUrl: str(env.APP_URL)?.replace(/\/+$/, '') ?? null,
    onVercel: Boolean(env.VERCEL),
  }
}

export function sessionSecret(config: Config): string {
  if (config.sessionSecret.length < MIN_SESSION_SECRET_LENGTH) {
    throw new ConfigError(`SESSION_SECRET must be set to at least ${MIN_SESSION_SECRET_LENGTH} characters`)
  }
  return config.sessionSecret
}

export function spotifyCredentials(config: Config): { clientId: string; clientSecret: string } {
  if (!config.spotifyClientId || !config.spotifyClientSecret) {
    throw new ConfigError('SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET must be set')
  }
  return { clientId: config.spotifyClientId, clientSecret: config.spotifyClientSecret }
}
