import { Routes, Route, Navigate, Link } from 'react-router-dom'
import { useAuth } from './hooks/useAuth'
import LoginPage from './pages/LoginPage'
import DashboardPage from './pages/DashboardPage'
import DemoPage from './pages/DemoPage'

export default function App() {
  return (
    <Routes>
      {/* The sample profile is static: it never waits on (or calls) the backend */}
      <Route path="/demo" element={<DemoPage />} />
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
            ? <DashboardPage user={user} onLogout={logout} />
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
            Waking up the server — this can take up to a minute.
          </p>
          <p className="text-slate-600 text-xs leading-relaxed">
            The backend runs on a free instance that goes to sleep when nobody is using it.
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
