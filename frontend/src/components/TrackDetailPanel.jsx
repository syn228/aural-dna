/**
 * TrackDetailPanel
 *
 * A persistent floating card shown when the user clicks a dot on the scatter
 * plot. Displays album art, track metadata, archetype label, genre tags, time
 * range indicators, and a link to open the track in Spotify.
 *
 * Props:
 *   track        — the clicked point object from the scatter plot
 *   clusterLabel — human-readable archetype name
 *   color        — hex colour for this cluster
 *   onClose      — callback to dismiss the panel
 */
export default function TrackDetailPanel({ track, clusterLabel, color, onClose }) {
  if (!track) return null

  const timeRangeLabel = r =>
    r === 'short_term' ? 'Recent' : r === 'medium_term' ? '6 months' : 'All time'

  return (
    <div
      className="absolute bottom-16 left-4 z-30 w-72 bg-card border border-border rounded-2xl shadow-2xl shadow-black/80 overflow-hidden"
      style={{ borderColor: `${color}33` }}
    >
      {/* Album art header */}
      <div className="relative w-full h-36 bg-surface overflow-hidden">
        {track.album_art_url ? (
          <img
            src={track.album_art_url}
            alt={track.track_name}
            className="w-full h-full object-cover"
          />
        ) : (
          /* Placeholder when no art is available */
          <div
            className="w-full h-full flex items-center justify-center"
            style={{ background: `linear-gradient(135deg, ${color}22, ${color}55)` }}
          >
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.5" opacity="0.6">
              <circle cx="12" cy="12" r="10" />
              <circle cx="12" cy="12" r="3" />
              <line x1="12" y1="2" x2="12" y2="9" />
            </svg>
          </div>
        )}

        {/* Gradient overlay so text sits on top of art */}
        <div className="absolute inset-0 bg-gradient-to-t from-card via-card/60 to-transparent" />

        {/* Close button */}
        <button
          onClick={onClose}
          className="absolute top-2 right-2 w-6 h-6 flex items-center justify-center rounded-full bg-black/50 text-slate-400 hover:text-white hover:bg-black/80 transition-colors text-sm leading-none"
          aria-label="Close"
        >
          ×
        </button>

        {/* Track name + artist overlaid on the art */}
        <div className="absolute bottom-0 left-0 right-0 px-3 pb-2">
          <p className="text-white text-sm font-bold leading-tight line-clamp-1">
            {track.track_name}
          </p>
          <p className="text-slate-300 text-xs mt-0.5 line-clamp-1">
            {track.artist_name}
          </p>
        </div>
      </div>

      {/* Body */}
      <div className="px-3 pt-2.5 pb-3 space-y-2.5">

        {/* Archetype badge */}
        <div className="flex items-center gap-2">
          <div
            className="w-2 h-2 rounded-full shrink-0"
            style={{ backgroundColor: color, boxShadow: `0 0 6px ${color}` }}
          />
          <span className="text-xs font-semibold" style={{ color }}>
            {clusterLabel}
          </span>
        </div>

        {/* Genre tags */}
        {track.genres?.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {track.genres.map(g => (
              <span
                key={g}
                className="text-[10px] px-2 py-0.5 rounded-full border"
                style={{
                  borderColor: `${color}44`,
                  color: `${color}cc`,
                  backgroundColor: `${color}11`,
                }}
              >
                {g}
              </span>
            ))}
          </div>
        )}

        {/* Time range indicators */}
        {track.time_ranges?.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {track.time_ranges.map(r => (
              <span
                key={r}
                className="text-[9px] px-2 py-0.5 rounded-full bg-surface border border-border text-slate-500"
              >
                {timeRangeLabel(r)}
              </span>
            ))}
          </div>
        )}

        {/* Open in Spotify button */}
        {track.spotify_url && (
          <a
            href={track.spotify_url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center gap-2 w-full py-2 rounded-xl text-xs font-semibold text-black transition-opacity hover:opacity-90 active:opacity-75"
            style={{ backgroundColor: '#1db954' }}
          >
            {/* Spotify logo mark */}
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 0C5.373 0 0 5.373 0 12s5.373 12 12 12 12-5.373 12-12S18.627 0 12 0zm5.518 17.31c-.213.35-.668.46-1.017.247C13.773 15.8 10.38 15.44 6.3 16.37c-.4.09-.8-.16-.89-.55-.09-.4.16-.8.55-.89 4.46-1.02 8.27-.58 11.32 1.38.35.21.46.67.247 1.017v-.007zm1.472-3.27c-.267.437-.835.574-1.272.307-2.889-1.776-7.293-2.292-10.709-1.253-.443.137-.91-.113-1.046-.553-.135-.44.115-.91.553-1.045 3.9-1.183 8.746-.61 12.066 1.427.44.268.578.835.31 1.272l.098-.154zm.126-3.41c-3.462-2.056-9.17-2.245-12.47-1.24-.532.163-1.094-.136-1.257-.668-.163-.532.136-1.094.668-1.257 3.793-1.15 10.098-.929 14.085 1.433.479.283.636.9.352 1.38-.284.478-.9.636-1.38.352z"/>
            </svg>
            Open in Spotify
          </a>
        )}
      </div>
    </div>
  )
}
