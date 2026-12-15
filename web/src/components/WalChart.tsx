import { memo, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import type { WalDto, WalSstDto, WalWriteStatsDto } from '../api/types'
import { useEscape, ESCAPE_SOFT } from '../lib/escape'
import { formatBytes, formatDuration } from '../lib/format'
import { walLayout } from '../lib/wal'

const clock = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
})
const dateClock = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
})
const left = 38
const bottom = 161
const height = 135

export const WalChart = memo(function WalChart({
  wal, stats, onSelect,
}: {
  wal: WalDto
  stats?: WalWriteStatsDto
  onSelect: (file: WalSstDto) => void
}) {
  const plot = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(1)
  useLayoutEffect(() => {
    const el = plot.current!
    const measure = () => setWidth(Math.max(1, el.clientWidth - left - 4))
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [])

  const all = !stats
  const layout = useMemo(() => walLayout(
    stats ? wal.entries : wal.history ?? wal.entries,
    wal.replay_after_wal_id, Date.parse(wal.observed_at), stats?.seconds ?? 'All', width,
  ), [wal, stats, width])
  const { bars, labels, ticks, unit, marker, fraction, log, gaps, nearest } = layout
  const [focus, setFocus] = useState<number>()
  const active = bars.findIndex((bar) => bar.file.id === focus)
  const hit = bars[active]
  const cursor = hit ?? bars.at(-1)
  const fromLeft = marker !== undefined && marker < width / 2
  const y = (bytes: number) => bottom - Math.max(1.5, fraction(bytes) * height)
  const atPointer = (e: PointerEvent<HTMLDivElement>) =>
    nearest(e.clientX - e.currentTarget.getBoundingClientRect().left - left)

  // A poll landing between pointer down and up must not select a different file.
  const pressed = useRef<WalSstDto>()
  function dismiss() {
    pressed.current = undefined
    setFocus(undefined)
  }
  useEscape(!!hit, dismiss, ESCAPE_SOFT)

  return (
    <>
      <div
        ref={plot}
        className="relative mt-2 h-[185px] touch-pan-y rounded select-none focus-visible:outline-2 focus-visible:outline-accent sm:mt-3"
        role={cursor ? 'slider' : undefined}
        tabIndex={cursor ? 0 : undefined}
        aria-label={cursor ? 'WAL file by write time. Use arrow keys to inspect and Enter to open details.' : undefined}
        aria-valuemin={cursor && 1}
        aria-valuemax={cursor && bars.length}
        aria-valuenow={cursor && (hit ? active + 1 : bars.length)}
        aria-valuetext={cursor && `#${cursor.file.id}, ${formatBytes(cursor.file.size_bytes)}, ${clock.format(cursor.time)}, ${cursor.pending ? 'to replay' : 'in LSM'}`}
        onFocus={(e) => {
          if (e.currentTarget.matches(':focus-visible')) setFocus(cursor?.file.id)
        }}
        onBlur={dismiss}
        onKeyDown={(e) => {
          if (!cursor) return
          const index = hit ? active : bars.length - 1
          const keys: Record<string, number> = {
            Home: 0, End: bars.length - 1, ArrowLeft: index - 1, ArrowRight: index + 1,
            ArrowDown: index - 1, ArrowUp: index + 1,
          }
          if (Object.hasOwn(keys, e.key)) {
            e.preventDefault()
            setFocus(bars[Math.max(0, Math.min(bars.length - 1, keys[e.key]))].file.id)
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            dismiss()
            onSelect(cursor.file)
          }
        }}
        onPointerMove={(e) => {
          if (e.isPrimary && !e.buttons && e.pointerType !== 'touch') setFocus(atPointer(e))
        }}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0) return
          const id = atPointer(e)
          pressed.current = bars.find((bar) => bar.file.id === id)?.file
          setFocus(id)
        }}
        onClick={() => {
          // Opening on pointerup lets the following touch click land on a
          // link inside the newly opened drawer at the same coordinates.
          const file = pressed.current
          dismiss()
          if (file) onSelect(file)
        }}
        onPointerCancel={dismiss}
        onPointerLeave={() => setFocus(undefined)}
      >
        {cursor ? (
          <svg className="size-full cursor-crosshair overflow-visible fill-ink-4 text-[11px]" aria-hidden="true">
            <g transform={`translate(${left})`}>
              <text x="-7" y="16" textAnchor="end">{unit}</text>
              {ticks.map(({ value, fraction }) => (
                <g key={value} transform={`translate(0 ${bottom - fraction * height})`}>
                  <text x="-7" y="4" textAnchor="end">{value}</text>
                  <line x2={width} className="stroke-ink-7/70" />
                </g>
              ))}
              {labels.map(({ x, text }) => (
                <g key={x} transform={`translate(${x} ${bottom})`}>
                  <line y2="5" className="stroke-ink-6" />
                  <text y="20" textAnchor="middle">{text}</text>
                </g>
              ))}
              {gaps.map((gap) => (
                <g key={gap.x} transform={`translate(${gap.x})`}>
                  <rect y="27" width={gap.width} height={height - 1} className="fill-surface-0" />
                  <path d={`M0 27V${bottom}M${gap.width} 27V${bottom}`} strokeDasharray="3 3" className="stroke-ink-6" />
                  <text x={gap.width / 2} y="92" textAnchor="middle">{formatDuration(gap.ms)}</text>
                  <text x={gap.width / 2} y="106" textAnchor="middle">gap</text>
                </g>
              ))}
              {bars.map(({ file, pending, x, width: w }) => (
                <rect key={file.id} x={x - w / 2} y={y(file.size_bytes)} width={w}
                  height={bottom - y(file.size_bytes)} rx={Math.min(w / 2, 2)}
                  className={file.id === focus
                    ? pending ? 'fill-accent-high' : 'fill-ink-1'
                    : pending ? 'fill-accent' : 'fill-ink-5/85'}
                />
              ))}
              {marker !== undefined && (
                <g transform={`translate(${marker})`}>
                  <line y1="13" y2={bottom + 1} strokeDasharray="3 3" className="stroke-accent-high" />
                  <circle cy="13" r="3" className="fill-accent" />
                </g>
              )}
              <text x={marker === undefined ? width : marker + (fromLeft ? 8 : -8)}
                y="17" textAnchor={fromLeft ? 'start' : 'end'} className="fill-accent-high text-xs font-semibold">
                Replay after #{wal.replay_after_wal_id}
              </text>
            </g>
          </svg>
        ) : (
          <p className="grid h-full place-items-center text-center text-sm text-ink-4">
            No listed WAL files in this time range.
          </p>
        )}
        {hit && (
          <div
            role="tooltip"
            className="pointer-events-none absolute z-10 w-46 max-w-full rounded-lg bg-ink-1 px-3 py-2 text-xs text-white shadow-lg"
            style={{
              left: `clamp(0px, ${left + hit.x}px - 5.75rem, 100% - 11.5rem)`,
              bottom: 185 - y(hit.file.size_bytes) + 7,
            }}
          >
            <div className="flex justify-between gap-2 font-semibold">
              <span className="font-mono">#{hit.file.id}</span>
              <span>{formatBytes(hit.file.size_bytes)}</span>
            </div>
            <div className="mt-1 flex flex-wrap justify-between gap-x-2 text-[11px] text-ink-7">
              <span>{(all ? dateClock : clock).format(hit.time)}</span><span>{hit.pending ? 'To replay' : 'In LSM'}</span>
            </div>
          </div>
        )}
      </div>
      {all && bars.length > 0 && (
        <p className="mt-2 text-[11px] text-ink-4 sm:text-xs">
          {dateClock.formatRange(bars[0].time, bars[bars.length - 1].time)}
          {gaps.length > 0 && ' · Gaps between retained files shortened'}
          {log && ' · Log scale'}
          {wal.history && ' · Peak file per interval plus first and last files'}
        </p>
      )}
      {stats && stats.count > bars.length && (
        <p className="mt-2 text-xs text-ink-4">
          Chart shows {bars.length.toLocaleString()} of {stats.count.toLocaleString()} files in this range.
        </p>
      )}
    </>
  )
})
