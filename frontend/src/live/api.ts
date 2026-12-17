/**
 * Calls to the app's own API (/api/*) with friendly, user-facing errors.
 * Error bodies are { detail } (see api/_lib/http.ts); gateway errors and
 * network failures get generic messages.
 */

const SERVER_BUSY = 'The server is busy right now — please try again in a minute.'
export const NETWORK_MESSAGE = "Couldn't reach the server — check your connection and try again."
const BAD_RESPONSE_MESSAGE = 'The server sent an unexpected response — please try again in a moment.'
const TIMEOUT_MESSAGE = 'The server took too long to answer — please try again in a minute.'

// Used when the response has no JSON `detail` (e.g. a gateway error page)
const FALLBACK_MESSAGES: Record<number, string> = {
  401: 'Your Spotify session has expired — please log in again.',
  403:
    "Spotify refused access to this account's listening data. The live demo only works " +
    'for Spotify accounts the owner has allowlisted — try the sample profile instead.',
  429: 'Too many requests — please wait a minute and try again.',
  500: 'Something went wrong on the server — please try again.',
  502: SERVER_BUSY,
  503: SERVER_BUSY,
  504: SERVER_BUSY,
}

export class ApiError extends Error {
  /** HTTP status; undefined for network failures and timeouts. */
  readonly status: number | undefined
  readonly retryAfter: number | undefined

  constructor(message: string, status?: number, retryAfter?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.retryAfter = retryAfter
  }
}

export function errorMessage(status: number, detail: string | null, retryAfter: string | null): string {
  // "Not authenticated" isn't user-facing; prefer the friendly text for 401s
  let message =
    (status === 401 ? FALLBACK_MESSAGES[401] : null) ||
    detail ||
    FALLBACK_MESSAGES[status] ||
    (status >= 500 ? SERVER_BUSY : `Something went wrong (error ${status}) — please try again.`)
  const seconds = Number.parseInt(retryAfter ?? '', 10)
  if (status === 429 && seconds > 0) {
    message += ` You can try again in about ${formatWait(seconds)}.`
  }
  return message
}

function formatWait(seconds: number): string {
  if (seconds < 120) return `${seconds} second${seconds === 1 ? '' : 's'}`
  const minutes = Math.round(seconds / 60)
  if (minutes < 120) return `${minutes} minutes`
  return `${Math.round(minutes / 60)} hours`
}

/** AbortSignal.any, for browsers that lack it. */
function anySignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals)
  const controller = new AbortController()
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason)
      break
    }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true })
  }
  return controller.signal
}

export interface ApiOptions {
  method?: string
  json?: unknown
  signal?: AbortSignal
  timeoutMs?: number
}

/** fetch an /api path; resolves with an ok Response or throws an ApiError with a friendly message. */
export async function apiFetch(path: string, options: ApiOptions = {}): Promise<Response> {
  const { method = 'GET', json, signal, timeoutMs = 60_000 } = options
  const timeout = AbortSignal.timeout(timeoutMs)
  const signals = signal ? anySignal([signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: json === undefined ? undefined : { 'content-type': 'application/json' },
      body: json === undefined ? undefined : JSON.stringify(json),
      signal: signals,
    })
  } catch (err) {
    if (signal?.aborted) throw err // the caller cancelled
    if (timeout.aborted) throw new ApiError(TIMEOUT_MESSAGE)
    throw new ApiError(NETWORK_MESSAGE)
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const detail = typeof body?.detail === 'string' ? body.detail : null
    const retryAfter = response.headers.get('retry-after')
    throw new ApiError(errorMessage(response.status, detail, retryAfter), response.status, Number(retryAfter) || undefined)
  }
  return response
}

export async function apiJson<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const response = await apiFetch(path, options)
  try {
    return (await response.json()) as T
  } catch {
    throw new ApiError(BAD_RESPONSE_MESSAGE, response.status)
  }
}
