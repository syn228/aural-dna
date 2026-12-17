import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import * as d3 from 'd3'

/**
 * Interactive UMAP scatter plot with zoom/pan.
 *
 * Props:
 *   points        — array of track points { x, y, cluster, track_name, artist_name, genres, time_ranges }
 *   clusters      — array of cluster objects (for label lookup)
 *   clusterColors — array of hex strings indexed by cluster_id
 *   activeCluster — number | null  (highlights one cluster, dims others)
 *   onHoverTrack  — called with hovered point (or null on leave)
 *   onClickTrack  — called with clicked point (distinguished from drag via movement threshold)
 */
export default function UMAPScatterPlot({
  points,
  clusters,
  clusterColors,
  activeCluster,
  onHoverTrack,
  onClickTrack,
}) {
  const containerRef = useRef(null)
  const svgRef = useRef(null)
  const zoomRef = useRef(null)        // D3 zoom behaviour
  const onClickTrackRef = useRef(onClickTrack) // latest callback, without redrawing
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 })
  const [tooltip, setTooltip] = useState(null)
  const [isZoomed, setIsZoomed] = useState(false)

  // Memoised so hover/tooltip re-renders don't trigger a full D3 redraw
  const labelMap = useMemo(
    () => Object.fromEntries(
      (clusters || []).map(c => [
        c.cluster_id,
        c.label || (c.label_pending ? 'Naming…' : `Aural Archetype ${c.cluster_id}`),
      ])
    ),
    [clusters]
  )
  // Names arrive after the map is drawn: the D3 render reads them from this
  // ref, and the effect below only updates the label texts (no redraw, so
  // the zoom and pan the user has are kept).
  const labelMapRef = useRef(labelMap)

  useEffect(() => {
    onClickTrackRef.current = onClickTrack
    labelMapRef.current = labelMap
  })

  useEffect(() => {
    if (!svgRef.current) return
    d3.select(svgRef.current)
      .selectAll('g.centroid-labels text')
      .text(function () {
        const cid = +this.getAttribute('data-cluster')
        return labelMap[cid] || `Aural Archetype ${cid}`
      })
  }, [labelMap])

  // Watch container size
  useEffect(() => {
    if (!containerRef.current) return
    const ro = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect
      setDimensions({ width, height })
    })
    ro.observe(containerRef.current)
    return () => ro.disconnect()
  }, [])

  const handleMouseLeave = useCallback(() => {
    setTooltip(null)
    onHoverTrack?.(null)
  }, [onHoverTrack])

  // Reset zoom to fit all data
  const resetZoom = useCallback(() => {
    if (!svgRef.current || !zoomRef.current) return
    d3.select(svgRef.current)
      .transition()
      .duration(400)
      .call(zoomRef.current.transform, d3.zoomIdentity)
    setIsZoomed(false)
  }, [])

  // D3 render
  useEffect(() => {
    if (!svgRef.current || dimensions.width === 0 || !points?.length) return

    const { width, height } = dimensions
    // Leave space for axis labels
    const margin = { top: 28, right: 24, bottom: 44, left: 52 }
    const innerW = width - margin.left - margin.right
    const innerH = height - margin.top - margin.bottom

    const svg = d3.select(svgRef.current)
    svg.selectAll('*').remove()
    svg.attr('width', width).attr('height', height)

    // Clip path so zoomed points don't spill outside axes
    svg.append('defs').append('clipPath')
      .attr('id', 'plot-clip')
      .append('rect')
      .attr('width', innerW)
      .attr('height', innerH)

    const root = svg.append('g')
      .attr('transform', `translate(${margin.left},${margin.top})`)

    // Base scales
    const xScale = d3.scaleLinear()
      .domain(d3.extent(points, d => d.x)).nice()
      .range([0, innerW])

    const yScale = d3.scaleLinear()
      .domain(d3.extent(points, d => d.y)).nice()
      .range([innerH, 0])

    // ── Axis labels ──────────────────────────────────────────────────────────
    // X axis label
    root.append('text')
      .attr('x', innerW / 2)
      .attr('y', innerH + 36)
      .attr('text-anchor', 'middle')
      .attr('font-size', 11)
      .attr('fill', '#475569')
      .text('UMAP Dimension 1  (genre similarity, horizontal)')

    // Y axis label (rotated)
    root.append('text')
      .attr('transform', `translate(-38, ${innerH / 2}) rotate(-90)`)
      .attr('text-anchor', 'middle')
      .attr('font-size', 11)
      .attr('fill', '#475569')
      .text('UMAP Dimension 2  (genre similarity, vertical)')

    // ── Axes (tick marks only, no domain line) ───────────────────────────────
    const xAxisG = root.append('g')
      .attr('class', 'x-axis')
      .attr('transform', `translate(0,${innerH})`)

    const yAxisG = root.append('g')
      .attr('class', 'y-axis')

    const renderAxes = (xSc, ySc) => {
      xAxisG.call(
        d3.axisBottom(xSc).ticks(6).tickSize(4).tickFormat(d3.format('.0f'))
      )
        .call(g => g.select('.domain').attr('stroke', '#1e2340'))
        .call(g => g.selectAll('line').attr('stroke', '#1e2340'))
        .call(g => g.selectAll('text').attr('fill', '#334155').attr('font-size', 10))

      yAxisG.call(
        d3.axisLeft(ySc).ticks(6).tickSize(4).tickFormat(d3.format('.0f'))
      )
        .call(g => g.select('.domain').attr('stroke', '#1e2340'))
        .call(g => g.selectAll('line').attr('stroke', '#1e2340'))
        .call(g => g.selectAll('text').attr('fill', '#334155').attr('font-size', 10))
    }

    renderAxes(xScale, yScale)

    // ── Zoomable inner group ──────────────────────────────────────────────────
    const plotArea = root.append('g').attr('clip-path', 'url(#plot-clip)')
    const inner = plotArea.append('g')

    const drawGrid = (xSc, ySc) => {
      inner.selectAll('.grid-h').remove()
      inner.selectAll('.grid-v').remove()
      inner.selectAll('.grid-h')
        .data(ySc.ticks(6))
        .join('line')
        .attr('class', 'grid-h')
        .attr('x1', 0).attr('x2', innerW)
        .attr('y1', d => ySc(d)).attr('y2', d => ySc(d))
        .attr('stroke', '#13132a').attr('stroke-width', 1)
      inner.selectAll('.grid-v')
        .data(xSc.ticks(6))
        .join('line')
        .attr('class', 'grid-v')
        .attr('x1', d => xSc(d)).attr('x2', d => xSc(d))
        .attr('y1', 0).attr('y2', innerH)
        .attr('stroke', '#13132a').attr('stroke-width', 1)
    }

    drawGrid(xScale, yScale)

    // ── Cluster centroid labels ──────────────────────────────────────────────
    const centroidMap = {}
    points.forEach(p => {
      if (!centroidMap[p.cluster]) centroidMap[p.cluster] = { xs: [], ys: [] }
      centroidMap[p.cluster].xs.push(p.x)
      centroidMap[p.cluster].ys.push(p.y)
    })

    const labelLayer = inner.append('g').attr('class', 'centroid-labels')

    const renderCentroidLabels = (xSc, ySc) => {
      labelLayer.selectAll('text').remove()
      Object.entries(centroidMap).forEach(([cid, { xs, ys }]) => {
        const cx = d3.mean(xs)
        const cy = d3.mean(ys)
        const color = clusterColors[+cid % clusterColors.length]
        const label = labelMapRef.current[+cid] || `Aural Archetype ${cid}`
        labelLayer.append('text')
          .attr('data-cluster', cid)
          .attr('x', xSc(cx))
          .attr('y', ySc(cy) - 13)
          .attr('text-anchor', 'middle')
          .attr('font-size', 10)
          .attr('font-weight', '600')
          .attr('fill', color)
          .attr('opacity', activeCluster === null || activeCluster === +cid ? 0.7 : 0.12)
          .attr('pointer-events', 'none')
          .text(label)
      })
    }

    renderCentroidLabels(xScale, yScale)

    // ── Track points ─────────────────────────────────────────────────────────
    const pointLayer = inner.append('g').attr('class', 'points')

    const sortedPoints = [...points].sort((a, b) => {
      const aA = activeCluster === null || a.cluster === activeCluster ? 1 : 0
      const bA = activeCluster === null || b.cluster === activeCluster ? 1 : 0
      return aA - bA
    })

    const renderPoints = (xSc, ySc) => {
      pointLayer.selectAll('circle.tp').remove()
      pointLayer.selectAll('circle.tp')
        .data(sortedPoints, d => d.track_id)
        .join('circle')
        .attr('class', 'tp')
        .attr('cx', d => xSc(d.x))
        .attr('cy', d => ySc(d.y))
        .attr('r', d => (activeCluster === null || d.cluster === activeCluster ? 6 : 4))
        .attr('fill', d => clusterColors[d.cluster % clusterColors.length])
        .attr('fill-opacity', d =>
          activeCluster === null ? 0.78 : d.cluster === activeCluster ? 1 : 0.1
        )
        .attr('stroke', d =>
          activeCluster === null || d.cluster === activeCluster
            ? 'rgba(255,255,255,0.22)'
            : 'none'
        )
        .attr('stroke-width', 1.5)
        .style('cursor', 'pointer')
        .on('mouseenter', function (event, d) {
          d3.select(this).raise().attr('r', 9)
          const [mx, my] = d3.pointer(event, svgRef.current)
          setTooltip({ x: mx, y: my, point: d })
          onHoverTrack?.(d)
        })
        .on('mouseleave', function (_, d) {
          d3.select(this).attr('r', activeCluster === null || d.cluster === activeCluster ? 6 : 4)
          setTooltip(null)
          onHoverTrack?.(null)
        })
        // d3-zoom swallows mousedown/mouseup, so listen for the click itself;
        // clickDistance below suppresses clicks that were really drags.
        .on('click', (_, d) => onClickTrackRef.current?.(d))
    }

    renderPoints(xScale, yScale)

    // ── D3 Zoom ──────────────────────────────────────────────────────────────
    const zoom = d3.zoom()
      .clickDistance(5)
      .scaleExtent([0.5, 20])
      .translateExtent([
        [-innerW * 0.5, -innerH * 0.5],
        [innerW * 1.5, innerH * 1.5],
      ])
      .on('zoom', event => {
        const t = event.transform
        setIsZoomed(t.k !== 1 || t.x !== 0 || t.y !== 0)

        const xScaled = t.rescaleX(xScale)
        const yScaled = t.rescaleY(yScale)

        renderAxes(xScaled, yScaled)
        drawGrid(xScaled, yScaled)
        renderCentroidLabels(xScaled, yScaled)
        renderPoints(xScaled, yScaled)
      })

    zoomRef.current = zoom
    svg.call(zoom)
    // prevent double-click zoom (we use it for nothing)
    svg.on('dblclick.zoom', null)
  }, [dimensions, points, activeCluster, clusterColors, onHoverTrack])

  return (
    <div
      ref={containerRef}
      className="relative w-full h-full"
      onMouseLeave={handleMouseLeave}
    >
      <svg ref={svgRef} className="w-full h-full" />

      {/* Zoom controls */}
      <div className="absolute top-3 right-3 flex flex-col gap-1">
        <button
          onClick={() => {
            if (!svgRef.current || !zoomRef.current) return
            d3.select(svgRef.current).transition().duration(250)
              .call(zoomRef.current.scaleBy, 1.5)
            setIsZoomed(true)
          }}
          className="w-7 h-7 flex items-center justify-center bg-card border border-border rounded text-slate-400 hover:text-white hover:border-slate-500 text-lg leading-none transition-colors"
          title="Zoom in"
        >+</button>
        <button
          onClick={() => {
            if (!svgRef.current || !zoomRef.current) return
            d3.select(svgRef.current).transition().duration(250)
              .call(zoomRef.current.scaleBy, 0.67)
          }}
          className="w-7 h-7 flex items-center justify-center bg-card border border-border rounded text-slate-400 hover:text-white hover:border-slate-500 text-lg leading-none transition-colors"
          title="Zoom out"
        >−</button>
        {isZoomed && (
          <button
            onClick={resetZoom}
            className="w-7 h-7 flex items-center justify-center bg-card border border-border rounded text-slate-500 hover:text-white hover:border-slate-500 transition-colors"
            title="Reset zoom"
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M1 6a5 5 0 1 0 5-5" strokeLinecap="round"/>
              <path d="M1 2v4h4" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </button>
        )}
      </div>

      {/* Scroll hint — only shown while at default zoom */}
      {!isZoomed && (
        <div className="absolute top-3 left-3 text-[10px] text-slate-700 pointer-events-none">
          Scroll to zoom · Drag to pan
        </div>
      )}

      {tooltip && (
        <TrackTooltip
          tooltip={tooltip}
          clusterLabel={labelMap[tooltip.point.cluster]}
          color={clusterColors[tooltip.point.cluster % clusterColors.length]}
          containerWidth={dimensions.width}
        />
      )}
    </div>
  )
}

function TrackTooltip({ tooltip, clusterLabel, color, containerWidth }) {
  const { x, y, point } = tooltip
  const PAD = 14
  const BOX_W = 230
  const left = x + PAD + BOX_W > containerWidth ? x - BOX_W - PAD : x + PAD
  const top = Math.max(8, y - 60)

  return (
    <div
      className="absolute pointer-events-none z-20 bg-card border border-border rounded-xl p-3 shadow-2xl shadow-black/80"
      style={{ left, top, width: BOX_W }}
    >
      <div className="flex items-start gap-2.5">
        <div
          className="w-2.5 h-2.5 rounded-full mt-1 shrink-0"
          style={{ backgroundColor: color, boxShadow: `0 0 6px ${color}` }}
        />
        <div className="min-w-0 flex-1">
          <p className="text-white text-sm font-semibold leading-tight truncate">{point.track_name}</p>
          <p className="text-slate-400 text-xs truncate mt-0.5">{point.artist_name}</p>
          <p className="text-xs font-medium mt-1.5" style={{ color }}>{clusterLabel}</p>
          {point.genres?.length > 0 && (
            <div className="flex flex-wrap gap-1 mt-1.5">
              {point.genres.slice(0, 3).map(g => (
                <span key={g} className="text-[10px] px-1.5 py-0.5 rounded bg-surface text-slate-500">{g}</span>
              ))}
            </div>
          )}
          {point.time_ranges?.length > 0 && (
            <div className="flex gap-1 mt-1.5">
              {point.time_ranges.map(r => (
                <span key={r} className="text-[9px] px-1.5 py-0.5 rounded-full border border-border text-slate-600">
                  {r === 'short_term' ? 'recent' : r === 'medium_term' ? '6 mo' : 'all time'}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
