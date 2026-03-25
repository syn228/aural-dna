import { useState, useEffect, useCallback } from 'react'

/**
 * Checks /api/auth/me on mount to determine if the user has an active session.
 * The backend sets an HttpOnly session_id cookie after the OAuth callback,
 * so we can't read it from JS — we just ping /me and see if it succeeds.
 */
export function useAuth() {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    fetch('/api/auth/me', { credentials: 'include' })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        setUser(data)
        setLoading(false)
      })
      .catch(() => {
        setUser(null)
        setLoading(false)
      })
  }, [])

  const logout = useCallback(async () => {
    await fetch('/api/auth/logout', { credentials: 'include' })
    setUser(null)
  }, [])

  return { user, loading, logout }
}
