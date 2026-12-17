import { useState } from 'react'
import { Link } from 'react-router'
import { useLiveAnalysis } from '../hooks/useLiveAnalysis'
import UMAPScatterPlot from '../components/UMAPScatterPlot'
import ArchetypeCard from '../components/ArchetypeCard'
import TrackDetailPanel from '../components/TrackDetailPanel'

// Up to 12 visually distinct colours for clusters (dark-theme friendly)
const CLUSTER_COLORS = [
  '#f97316', // orange
  '#8b5cf6', // violet
  '#ef4444', // red
  '#22c55e', // green
  '#06b6d4', // cyan
  '#f59e0b', // amber
  '#ec4899', // pink
  '#a3e635', // lime
  '#38bdf8', // sky
  '#fb7185', // rose
  '#34d399', // emerald
  '#c084fc', // purple
]

function PCABadge({ variance }) {
  const [open, setOpen] = useState(false)
  const pct = (variance * 100).toFixed(1)

  return (
    <span className="relative">
      <button
        className="underline decoration-dotted underline-offset-2 text-slate-600 hover:text-slate-400 transition-colors cursor-help"
        onClick={() => setOpen(v => !v)}
        onBlur={() => setOpen(false)}
      >
        PCA {pct}% variance
      </button>

      {open && (
        <div
          className="absolute bottom-6 left-0 z-30 w-72 bg-card border border-border rounded-xl p-3.5 shadow-2xl shadow-black/80 text-left"
          onMouseDown={e => e.preventDefault()}
        >
          <p className="text-[11px] font-semibold text-slate-300 mb-1.5">How the plot was built</p>
          <ol className="text-[11px] text-slate-400 leading-relaxed space-y-1.5 list-decimal list-inside">
            <li>
              <span className="font-medium text-slate-300">Genre encoding</span> — each track was
              converted into a binary vector: one column per unique genre across your library
              (1 if the track's artist has that genre, 0 otherwise).
            </li>
            <li>
              <span className="font-medium text-slate-300">PCA</span> — Principal Component
              Analysis compressed those genre columns down to 15 dimensions, capturing{' '}
              <span className="text-violet-400 font-semibold">{pct}%</span> of the variance.
              Correlated genres (e.g. "hip hop" + "rap" + "conscious rap") collapse into
              shared axes.
            </li>
            <li>
              <span className="font-medium text-slate-300">K-Means</span> — clustering was
              run in the 15-D PCA space to group tracks with similar genre fingerprints.
            </li>
            <li>
              <span className="font-medium text-slate-300">UMAP</span> — the 15-D space was
              projected to 2D for this plot. Points close together share a similar genre
              profile; outliers (like a lone nu-metal cluster) sit far apart.
            </li>
          </ol>
          <p className="text-[10px] text-slate-600 mt-2">Click anywhere to close</p>
        </div>
      )}
    </span>
  )
}

function SampleProfileBanner({ description }) {
  return (
    <div className="shrink-0 border-b border-amber-500/20 bg-amber-500/[0.07] px-6 py-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs">
      <p className="text-amber-200/90">
        <span className="font-semibold text-amber-200">Sample profile</span>
        {' — '}
        {description || "synthetic listening data, not a real listener's history."}
      </p>
      <Link to="/" className="text-amber-300/80 hover:text-amber-200 underline underline-offset-2">
        Analyse your own Spotify instead
      </Link>
    </div>
  )
}

function ProgressSteps({ steps }) {
  return (
    <ol className="mt-3 inline-flex flex-col gap-1.5 text-xs text-left" aria-live="polite">
      {steps.map(step => (
        <li key={step.key} className={`flex items-center gap-2 ${step.done ? 'text-slate-500' : 'text-slate-300'}`}>
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${step.done ? 'bg-emerald-500' : 'bg-violet-400 animate-pulse'}`}
          />
          {step.text}
        </li>
      ))}
    </ol>
  )
}

const DELETE_CONFIRMATION =
  'Delete your saved analysis?\n\nThis removes your track and artist names, genres and taste map ' +
  "from Aural DNA's server and from this browser. It can't be undone."

/**
 * The dashboard UI. `useData` is the data-source hook — `useLiveAnalysis`
 * (the logged-in user's Spotify library, default) or `useDemoAnalysis`
 * (static sample profile). Both take the archetype count (and the user) and
 * return { data, loading, error, refetch } where `data` has the
 * /api/analysis/clusters shape; a `sample` field marks demo data. The live
 * hook adds progress steps, refresh, "delete my data" and notices.
 */
export default function DashboardPage({
  useData = useLiveAnalysis,
  user,
  onLogout,
  loadingTitle = 'Analysing your aural DNA…',
  loadingHint = 'Looking for your saved map…',
}) {
  const [nClusters, setNClusters] = useState(5)
  const {
    data, loading, error, refetch, sample,
    progress, refreshing, onRefresh, onDeleteData, deleted, deleting, busy, notice, onDismissNotice,
  } = useData(nClusters, user)
  const activeStep = progress?.find(s => !s.done)

  const handleDelete = () => {
    if (!busy && window.confirm(DELETE_CONFIRMATION)) onDeleteData()
  }

  const [activeCluster, setActiveCluster] = useState(null)
  const [selectedTrack, setSelectedTrack] = useState(null)

  const handleCardClick = clusterId => {
    setActiveCluster(prev => (prev === clusterId ? null : clusterId))
    setSelectedTrack(null)
  }

  const handleClickTrack = point => {
    setSelectedTrack(prev => prev?.track_id === point.track_id ? null : point)
  }

  return (
    <div className="min-h-screen bg-surface flex flex-col" style={{ height: '100vh' }}>
      {/* ── Navbar ── */}
      <header className="shrink-0 border-b border-border px-6 py-3 flex items-center justify-between">
        <span
          className="text-base font-black tracking-[0.2em] uppercase"
          style={{
            background: 'linear-gradient(135deg, #a78bfa, #38bdf8)',
            WebkitBackgroundClip: 'text',
            WebkitTextFillColor: 'transparent',
          }}
        >
          Aural DNA
        </span>

        <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1">
          {loading && data && (
            <span className="text-[11px] text-slate-500 animate-pulse">Re-clustering…</span>
          )}

          {refreshing && (
            <span className="text-[11px] text-slate-500 animate-pulse">
              {activeStep?.text ?? 'Refreshing from Spotify…'}
            </span>
          )}

          {onRefresh && data && !refreshing && (
            <button
              onClick={onRefresh}
              disabled={deleting}
              aria-label="Refresh from Spotify"
              className="text-xs text-slate-600 hover:text-slate-300 transition-colors disabled:opacity-50"
            >
              <span className="md:hidden">Refresh</span>
              <span className="hidden md:inline">Refresh from Spotify</span>
            </button>
          )}

          {onDeleteData && !deleted && !loading && (
            <button
              onClick={handleDelete}
              disabled={busy}
              title={busy && !deleting ? 'Available once the current update has finished' : undefined}
              className="text-xs text-slate-600 hover:text-red-300 transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:text-slate-600"
            >
              {deleting ? 'Deleting…' : 'Delete my data'}
            </button>
          )}

          {/* Cluster count selector */}
          <div className="hidden sm:flex items-center gap-2 text-xs text-slate-500">
            <span>Archetypes:</span>
            <select
              value={nClusters}
              disabled={deleting}
              onChange={e => {
                setNClusters(+e.target.value)
                setActiveCluster(null)
                setSelectedTrack(null)
              }}
              className="bg-card border border-border rounded px-2 py-1 text-slate-300 text-xs focus:outline-none focus:border-slate-500 disabled:opacity-50"
            >
              {[3, 4, 5, 6, 7, 8].map(n => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </div>

          {user && (
            <span className="text-xs text-slate-500 hidden sm:block">
              {user.display_name || user.id}
            </span>
          )}

          {onLogout ? (
            <button
              onClick={onLogout}
              className="text-xs text-slate-600 hover:text-slate-300 transition-colors"
            >
              Logout
            </button>
          ) : (
            <Link to="/" className="text-xs text-slate-600 hover:text-slate-300 transition-colors">
              Exit demo
            </Link>
          )}
        </div>
      </header>

      {sample && <SampleProfileBanner description={sample.description} />}

      {/* Screen readers hear each archetype's name as it arrives */}
      <div className="sr-only" aria-live="polite" aria-atomic="false">
        {data?.clusters
          ?.filter(c => c.label)
          .map(c => (
            <p key={`${nClusters}:${c.cluster_id}:${c.label}`}>Archetype: {c.label}</p>
          ))}
      </div>

      {notice && (
        <div className="shrink-0 border-b border-border bg-card/60 px-6 py-2 flex items-start justify-between gap-4 text-xs text-slate-400">
          <p role="status">{notice}</p>
          <button
            onClick={onDismissNotice}
            className="text-slate-600 hover:text-slate-300 leading-none text-sm"
            aria-label="Dismiss"
          >
            ×
          </button>
        </div>
      )}

      {/* ── Main content ── */}
      <div className="flex-1 flex overflow-hidden min-h-0">

        {/* Loading state (first load only — later loads keep showing the old data) */}
        {loading && !data && !error && (
          <div className="flex-1 flex flex-col items-center justify-center gap-5">
            <div
              className="w-12 h-12 rounded-full border-2 border-t-transparent animate-spin"
              style={{ borderColor: '#8b5cf6', borderTopColor: 'transparent' }}
            />
            <div className="text-center">
              <p className="text-slate-300 text-sm font-medium">{loadingTitle}</p>
              {progress?.length > 0 ? (
                <ProgressSteps steps={progress} />
              ) : (
                loadingHint && (
                  <p className="text-slate-600 text-xs mt-1 max-w-sm leading-relaxed">{loadingHint}</p>
                )
              )}
            </div>
          </div>
        )}

        {/* Deleted ("Delete my data") */}
        {deleted && (
          <div className="flex-1 flex items-center justify-center p-8">
            <div className="text-center max-w-sm">
              <p className="text-slate-200 font-semibold">Your data has been deleted</p>
              <p className="text-slate-500 text-sm mt-1 leading-relaxed">
                Your saved analysis is gone from Aural DNA's server and from this browser.
                You're still signed in with Spotify — log out to end the session.
              </p>
              <button
                onClick={refetch}
                className="mt-4 px-4 py-2 bg-card border border-border rounded-lg text-sm text-slate-300 hover:border-slate-500 transition-colors"
              >
                Analyse my Spotify again
              </button>
            </div>
          </div>
        )}

        {/* Error state */}
        {!loading && error && (
          <div className="flex-1 flex items-center justify-center p-8">
            <div className="text-center max-w-xs">
              <p className="text-red-400 font-semibold">Analysis failed</p>
              <p className="text-slate-500 text-sm mt-1 leading-relaxed">{error.message}</p>
              <div className="mt-4 flex flex-col items-center gap-3">
                {error.status === 401 && onLogout ? (
                  <button
                    onClick={onLogout}
                    className="px-4 py-2 bg-card border border-border rounded-lg text-sm text-slate-300 hover:border-slate-500 transition-colors"
                  >
                    Log in again
                  </button>
                ) : (
                  <button
                    onClick={refetch}
                    className="px-4 py-2 bg-card border border-border rounded-lg text-sm text-slate-300 hover:border-slate-500 transition-colors"
                  >
                    Try again
                  </button>
                )}
                {error.status === 403 && (
                  <Link to="/demo" className="text-xs text-violet-300 hover:text-violet-200 underline underline-offset-4">
                    View the sample profile
                  </Link>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Data loaded */}
        {!error && data && (
          <>
            {/* ── Scatter plot (left / main) ── */}
            <div className="flex-1 relative min-w-0 p-2">
              <UMAPScatterPlot
                points={data.points}
                clusters={data.clusters}
                clusterColors={CLUSTER_COLORS}
                activeCluster={activeCluster}
                onClickTrack={handleClickTrack}
              />

              {/* Track detail panel — appears when a dot is clicked */}
              {selectedTrack && (() => {
                const cluster = data.clusters.find(c => c.cluster_id === selectedTrack.cluster)
                const color = CLUSTER_COLORS[selectedTrack.cluster % CLUSTER_COLORS.length]
                return (
                  <TrackDetailPanel
                    track={selectedTrack}
                    clusterLabel={cluster?.label ?? (cluster?.label_pending ? 'Naming…' : `Archetype ${selectedTrack.cluster}`)}
                    color={color}
                    onClose={() => setSelectedTrack(null)}
                  />
                )
              })()}

              {/* Bottom-left stats */}
              <div className="absolute bottom-5 left-5 flex items-center gap-3 text-[11px] text-slate-600">
                <span>{data.n_tracks} tracks</span>
                <span>·</span>
                <span>{data.n_clusters} archetypes</span>
                <span>·</span>
                <PCABadge variance={data.explained_variance_pca} />
              </div>

              {/* Active cluster name overlay (top-left) */}
              {activeCluster !== null && (
                <div
                  className="absolute top-5 left-5 text-xs font-semibold px-3 py-1.5 rounded-full border pointer-events-none"
                  style={{
                    color: CLUSTER_COLORS[activeCluster % CLUSTER_COLORS.length],
                    borderColor: `${CLUSTER_COLORS[activeCluster % CLUSTER_COLORS.length]}44`,
                    backgroundColor: `${CLUSTER_COLORS[activeCluster % CLUSTER_COLORS.length]}11`,
                  }}
                >
                  {data.clusters.find(c => c.cluster_id === activeCluster)?.label}
                </div>
              )}
            </div>

            {/* ── Archetype sidebar (right) ── */}
            <aside className="w-80 xl:w-96 shrink-0 border-l border-border flex flex-col min-h-0">
              <div className="shrink-0 px-4 py-3 border-b border-border">
                <h2 className="text-xs font-semibold text-slate-300 tracking-wide uppercase">
                  Aural Archetypes
                </h2>
                <p className="text-[11px] text-slate-600 mt-0.5">
                  Click a card to highlight its tracks on the map
                </p>
              </div>

              <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-2.5">
                {data.clusters
                  .slice()
                  .sort((a, b) => b.track_count - a.track_count)
                  .map(cluster => (
                    <ArchetypeCard
                      key={cluster.cluster_id}
                      cluster={cluster}
                      color={CLUSTER_COLORS[cluster.cluster_id % CLUSTER_COLORS.length]}
                      isActive={activeCluster === cluster.cluster_id}
                      onClick={() => handleCardClick(cluster.cluster_id)}
                    />
                  ))}
              </div>

              {/* Ingest footer */}
              {data.ingest && (
                <div className="shrink-0 border-t border-border px-4 py-2 flex justify-between text-[10px] text-slate-700">
                  <span>{data.ingest.total_fetched} fetched</span>
                  <span>{data.ingest.total_after_dedup} deduped</span>
                  <span>{data.ingest.total_after_drop} analysed</span>
                </div>
              )}
            </aside>
          </>
        )}
      </div>
    </div>
  )
}
