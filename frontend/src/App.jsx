import { lazy, Suspense } from 'react'
import { Routes, Route, Navigate, Link } from 'react-router'
import { useAuth } from './hooks/useAuth'
import LoginPage from './pages/LoginPage'

// The dashboard (D3 and the archetype UI) loads on demand, so the login page
// stays light. On /dashboard and /demo it starts loading right away, in
// parallel with the session check.
const loadDashboard = () => import('./pages/DashboardPage')
const loadDemo = () => import('./pages/DemoPage')
if (/^\/(dashboard|demo)\b/.test(window.location.pathname)) {
  loadDashboard()
  if (window.location.pathname.startsWith('/demo')) loadDemo()
}
const DashboardPage = lazy(loadDashboard)
const DemoPage = lazy(loadDemo)

export default function App() {
  return (
    <Routes>
      {/* The sample profile is static: it never waits on (or calls) the backend */}
      <Route path="/demo" element={<Suspense fallback={<Splash />}><DemoPage /></Suspense>} />
      <Route path="*" element={<LiveApp />} />
    </Routes>
  )
}

function LiveApp() {
  const { user, loading, slow, error, retry, logout } = useAuth()

  if (loading) return <Splash slow={slow} />

  return (
    <Routes>
      <Route
        path="/"
        element={
          user
            ? <Navigate to="/dashboard" replace />
            : <LoginPage serverError={error} onRetry={retry} />
        }
      />
      <Route
        path="/dashboard"
        element={
          user
            ? <Suspense fallback={<Splash />}><DashboardPage user={user} onLogout={logout} /></Suspense>
            : <Navigate to="/" replace />
        }
      />
      {/* Catch-all */}
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}

function Splash({ slow }) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-6 bg-surface px-4 text-center">
      <div className="text-slate-500 text-sm animate-pulse tracking-widest">AURAL DNA</div>
      {slow && (
        <div className="max-w-xs flex flex-col items-center gap-3">
          <p className="text-slate-300 text-sm">
            Still connecting to the server…
          </p>
          <p className="text-slate-600 text-xs leading-relaxed">
            This is taking longer than usual.
          </p>
          <Link
            to="/demo"
            className="mt-1 text-xs text-violet-300 hover:text-violet-200 underline underline-offset-4"
          >
            View the sample profile instead
          </Link>
        </div>
      )}
    </div>
  )
}
