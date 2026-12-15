import { useState, useEffect, useCallback } from 'react'

// The backend runs on Render's free tier, which sleeps when idle and can take
// up to a minute to wake. Be honest about that instead of spinning forever.
const SLOW_AFTER_MS = 3000      // show the "waking up" message after this long
const GIVE_UP_AFTER_MS = 90000  // treat as logged out after this long
const RETRY_DELAY_MS = 3000     // while waking, proxies may answer 502/503/504

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    }, { once: true })
  })
}

async function fetchCurrentUser(signal) {
  for (;;) {
    let r = null
    try {
      r = await fetch('/api/auth/me', { credentials: 'include', signal })
    } catch (err) {
      if (signal.aborted) throw err
      // Network error while the server boots — retry below
    }
    if (r) {
      if (r.ok) return r.json()
      if (r.status === 401) return null
      if (![502, 503, 504].includes(r.status)) {
        throw new Error(`The server answered with an error (${r.status}).`)
      }
    }
    await sleep(RETRY_DELAY_MS, signal)
  }
}

/**
 * Checks /api/auth/me on mount to determine if the user has an active session.
 * The backend sets an HttpOnly session_id cookie after the OAuth callback,
 * so we can't read it from JS — we just ping /me and see if it succeeds.
 *
 * Returns:
 *   user    — Spotify profile ({ id, display_name }) or null
 *   loading — true until /me answers (or we give up)
 *   slow    — true once the check has taken longer than SLOW_AFTER_MS
 *   error   — message if the server couldn't be reached (user is then null)
 *   retry   — run the check again
 *   logout  — end the session
 */
export function useAuth() {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)
  const [slow, setSlow] = useState(false)
  const [error, setError] = useState(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let timedOut = false
    let active = true

    const slowTimer = setTimeout(() => setSlow(true), SLOW_AFTER_MS)
    const giveUpTimer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, GIVE_UP_AFTER_MS)

    fetchCurrentUser(controller.signal)
      .then(data => {
        if (active) setUser(data)
      })
      .catch(err => {
        if (!active) return
        setUser(null)
        setError(
          timedOut
            ? "The server didn't wake up within 90 seconds."
            : err.message || "Couldn't reach the server."
        )
      })
      .finally(() => {
        clearTimeout(slowTimer)
        clearTimeout(giveUpTimer)
        if (active) setLoading(false)
      })

    return () => {
      active = false
      clearTimeout(slowTimer)
      clearTimeout(giveUpTimer)
      controller.abort()
    }
  }, [attempt])

  const retry = useCallback(() => {
    setLoading(true)
    setSlow(false)
    setError(null)
    setAttempt(a => a + 1)
  }, [])

  const logout = useCallback(async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' })
    } finally {
      setUser(null)
    }
  }, [])

  return { user, loading, slow, error, retry, logout }
}
