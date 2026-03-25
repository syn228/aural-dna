export default function LoginPage() {
  // Navigating directly to /api/auth/login triggers the backend redirect
  // to Spotify, which is the simplest approach — no fetch needed.
  const handleLogin = () => {
    window.location.href = '/api/auth/login'
  }

  // Pick up any auth error the backend bounced back (e.g. redirect URI mismatch)
  const authError = new URLSearchParams(window.location.search).get('auth_error')

  return (
    <div className="min-h-screen bg-surface flex flex-col items-center justify-center gap-10 px-4">
      {/* Decorative glow */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          background:
            'radial-gradient(ellipse 60% 40% at 50% 40%, rgba(139,92,246,0.08) 0%, transparent 70%)',
        }}
      />

      {/* Wordmark */}
      <div className="relative text-center">
        <h1
          className="text-6xl font-black tracking-[0.15em] uppercase"
          style={{
            background: 'linear-gradient(135deg, #a78bfa 0%, #38bdf8 100%)',
            WebkitBackgroundClip: 'text',
            WebkitTextFillColor: 'transparent',
          }}
        >
          Aural DNA
        </h1>
        <p className="mt-3 text-slate-400 text-base max-w-xs mx-auto leading-relaxed">
          Discover the sonic archetypes hidden in your Spotify history.
        </p>
      </div>

      {/* Auth error banner */}
      {authError && (
        <div className="w-full max-w-sm bg-red-950/60 border border-red-800/50 rounded-xl px-4 py-3 text-sm text-red-300">
          <span className="font-medium">Spotify error: </span>
          <code className="font-mono text-xs">{authError}</code>
          {authError === 'server_error' && (
            <p className="mt-1 text-xs text-red-400/80">
              This usually means the redirect URI isn't registered in your Spotify app settings, or the backend .env hasn't been restarted yet.
            </p>
          )}
        </div>
      )}

      {/* Card */}
      <div className="relative bg-card border border-border rounded-2xl p-8 flex flex-col items-center gap-6 w-full max-w-sm shadow-2xl shadow-black/60">
        {/* Feature list */}
        <ul className="w-full space-y-2 text-sm text-slate-400">
          {[
            '📊  Clusters your top tracks by genre DNA',
            '🤖  AI-generated sonic archetype names',
            '🗺️  Interactive UMAP taste map',
            '📅  Short, medium & all-time taste evolution',
          ].map(item => (
            <li key={item} className="flex items-start gap-2">
              <span>{item}</span>
            </li>
          ))}
        </ul>

        <div className="w-full h-px bg-border" />

        {/* CTA */}
        <button
          onClick={handleLogin}
          className="w-full flex items-center justify-center gap-3 font-semibold py-3 px-6 rounded-xl transition-all duration-150 text-black"
          style={{ backgroundColor: '#1DB954' }}
          onMouseEnter={e => (e.currentTarget.style.backgroundColor = '#1ed760')}
          onMouseLeave={e => (e.currentTarget.style.backgroundColor = '#1DB954')}
        >
          <SpotifyIcon />
          Continue with Spotify
        </button>

        <p className="text-slate-600 text-xs text-center leading-relaxed">
          Read-only access to your listening history.
          <br />
          Nothing is stored beyond your session.
        </p>
      </div>
    </div>
  )
}

function SpotifyIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z" />
    </svg>
  )
}
