/**
 * A card representing one sonic archetype (KMeans cluster).
 *
 * Props:
 *   cluster   — cluster object from the API (label_pending: its name is on its way)
 *   color     — hex colour string for this cluster
 *   isActive  — whether this card is currently selected/highlighted
 *   onClick   — toggle selection
 */
export default function ArchetypeCard({ cluster, color, isActive, onClick }) {
  const topGenres = cluster.top_genres?.slice(0, 5) || []
  const { short_term = 0, medium_term = 0, long_term = 0 } = cluster.range_counts || {}
  const total = cluster.track_count || 0

  return (
    <button
      onClick={onClick}
      className="text-left rounded-xl border transition-all duration-200 w-full p-4 group"
      style={{
        backgroundColor: isActive ? `${color}0d` : '#11111c',
        borderColor: isActive ? color : '#1c1c2e',
        boxShadow: isActive ? `0 0 24px ${color}1a, inset 0 0 0 1px ${color}33` : 'none',
      }}
    >
      {/* Header row */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          {/* Colour indicator */}
          <div
            className="w-2.5 h-2.5 rounded-full shrink-0 transition-all duration-200"
            style={{
              backgroundColor: color,
              boxShadow: isActive ? `0 0 10px ${color}` : `0 0 4px ${color}66`,
            }}
          />
          {cluster.label_pending && !cluster.label ? (
            <span className="text-sm font-semibold text-slate-500 leading-tight animate-pulse">
              Naming this archetype…
            </span>
          ) : (
            <span className="text-sm font-semibold text-white leading-tight">
              {cluster.label || `Aural Archetype ${cluster.cluster_id}`}
            </span>
          )}
        </div>
        <span className="text-xs text-slate-500 shrink-0 mt-0.5 font-medium">
          {total} {total === 1 ? 'track' : 'tracks'}
        </span>
      </div>

      {/* Description */}
      {cluster.description && (
        <p className="mt-2.5 text-xs text-slate-400 leading-relaxed line-clamp-3">
          {cluster.description}
        </p>
      )}

      {/* Genre tags */}
      {topGenres.length > 0 && (
        <div className="flex flex-wrap gap-1 mt-3">
          {topGenres.map(genre => (
            <span
              key={genre}
              className="text-[10px] px-2 py-0.5 rounded-full border text-slate-500 transition-colors duration-200"
              style={{
                borderColor: isActive ? `${color}44` : '#1c1c2e',
                backgroundColor: isActive ? `${color}0a` : 'transparent',
                color: isActive ? `${color}cc` : undefined,
              }}
            >
              {genre}
            </span>
          ))}
        </div>
      )}

      {/* Time-range breakdown */}
      <div className="mt-3 grid grid-cols-3 gap-1.5 text-center">
        {[
          { count: short_term, label: 'Recent' },
          { count: medium_term, label: '6 months' },
          { count: long_term, label: 'All time' },
        ].map(({ count, label }) => (
          <div
            key={label}
            className="rounded-lg py-2 px-1 transition-colors duration-200"
            style={{ backgroundColor: isActive ? `${color}0d` : '#0a0a12' }}
          >
            <div
              className="text-sm font-semibold"
              style={{ color: isActive ? color : '#94a3b8' }}
            >
              {count}
            </div>
            <div className="text-[9px] text-slate-600 mt-0.5 leading-none">{label}</div>
          </div>
        ))}
      </div>

      {/* Expand hint */}
      <div className="mt-2.5 text-[10px] text-slate-600 text-right transition-opacity duration-200 opacity-0 group-hover:opacity-100">
        {isActive ? 'Click to deselect' : 'Click to highlight'}
      </div>
    </button>
  )
}
