import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { useEscape, ESCAPE_SOFT } from '../lib/escape'
import { formatDuration } from '../lib/format'
import type { ChartRange } from '../lib/timeBars'
import { ChartTooltip } from './ChartTooltip'
import { SegmentedControl } from './SegmentedControl'

const clock = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
})
export const dateClock = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
})
const left = 38
const bottom = 161
const height = 135
const y = (fraction: number) => bottom - Math.max(1.5, fraction * height)

export function useChartWidth() {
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
  return { plot, width }
}

export const rangeLabel = (s: ChartRange) => s === 'All' ? s : s < 60 ? `${s}s` : `${s / 60}m`

export function ChartRangeControl({ label, value, onChange, seconds = [30, 60, 180] }: {
  label: string
  value: ChartRange
  onChange: (value: ChartRange) => void
  seconds?: number[]
}) {
  return <SegmentedControl<ChartRange> label={label} options={[...seconds, 'All']} value={value} format={rangeLabel} onChange={onChange} />
}

interface Bar {
  id: number
  time: number
  x: number
  width: number
}

interface ChartLayout<T extends Bar> {
  bars: T[]
  labels: { x: number; text: string }[]
  ticks: { value: string | number; fraction: number }[]
  gaps: { x: number; width: number; ms: number }[]
  unit: string
  nearest: (x: number) => number | undefined
}

export function TimeBarChart<T extends Bar>({
  plot, width, layout, label, empty, all, focus, onFocus, onSelect,
  fraction, appearance, tooltip, marker, markerText, compare, tooltipWidth,
}: {
  plot: RefObject<HTMLDivElement>
  width: number
  layout: ChartLayout<T>
  label: string
  empty: string
  all: boolean
  focus?: number
  onFocus: (id?: number) => void
  onSelect: (bar: T) => void
  fraction: (bar: T) => number
  appearance: (bar: T, active: boolean) => { className: string; opacity?: number }
  tooltip: (bar: T) => { value: string; label: string }
  marker?: number
  markerText: string
  compare?: { from: number; to: number }
  tooltipWidth?: number
}) {
  const { bars, labels, ticks, unit, gaps, nearest } = layout
  const active = bars.findIndex(bar => bar.id === focus)
  const hit = bars[active]
  const cursor = hit ?? bars.at(-1)
  const timeFormat = all ? dateClock : clock
  const fromLeft = marker !== undefined && marker < width / 2
  const a = compare && bars.find(bar => bar.id === compare.from)
  const b = compare && bars.find(bar => bar.id === compare.to)
  function atPointer(e: PointerEvent<HTMLDivElement>) {
    // Some touch browsers truncate the coordinate to a whole CSS pixel.
    // Use its center so dense bars don't favor the previous write.
    const x = e.pointerType === 'touch' && Number.isInteger(e.clientX) ? e.clientX + 0.5 : e.clientX
    return nearest(x - e.currentTarget.getBoundingClientRect().left - left)
  }

  // Keep the exact bar and snapshot if a poll lands between press and release.
  const pressed = useRef<() => void>()
  function dismiss() {
    pressed.current = undefined
    onFocus()
  }
  useEscape(!!hit, dismiss, ESCAPE_SOFT)

  return (
    <div
      ref={plot}
      className="relative mt-2 h-[185px] touch-pan-y rounded select-none focus-visible:outline-2 focus-visible:outline-accent sm:mt-3"
      role={cursor ? 'slider' : undefined}
      tabIndex={cursor ? 0 : undefined}
      aria-label={cursor ? `${label}. Use arrow keys to inspect and Enter to open details.` : undefined}
      aria-valuemin={cursor && 1}
      aria-valuemax={cursor && bars.length}
      aria-valuenow={cursor && (hit ? active + 1 : bars.length)}
      aria-valuetext={cursor && `#${cursor.id}, ${tooltip(cursor).value}, ${timeFormat.format(cursor.time)}, ${tooltip(cursor).label}`}
      onFocus={e => {
        if (e.currentTarget.matches(':focus-visible')) onFocus(cursor?.id)
      }}
      onBlur={dismiss}
      onKeyDown={e => {
        if (!cursor) return
        const index = hit ? active : bars.length - 1
        const keys: Record<string, number> = {
          Home: 0, End: bars.length - 1, ArrowLeft: index - 1, ArrowRight: index + 1,
          ArrowDown: index - 1, ArrowUp: index + 1,
        }
        if (Object.hasOwn(keys, e.key)) {
          e.preventDefault()
          onFocus(bars[Math.max(0, Math.min(bars.length - 1, keys[e.key]))].id)
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          dismiss()
          onSelect(cursor)
        }
      }}
      onPointerMove={e => {
        if (e.isPrimary && !e.buttons && e.pointerType !== 'touch') onFocus(atPointer(e))
      }}
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0) return
        const id = atPointer(e)
        const bar = bars.find(bar => bar.id === id)
        pressed.current = bar && (() => onSelect(bar))
        onFocus(id)
      }}
      onClick={() => {
        // Wait for click so a touch cannot also activate a link in the new drawer.
        pressed.current?.()
        dismiss()
      }}
      onPointerCancel={dismiss}
      onPointerLeave={e => { if (e.pointerType !== 'touch') dismiss() }}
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
            {a && b && (
              <rect x={Math.min(a.x, b.x)} width={Math.abs(b.x - a.x)} y={bottom - height} height={height} className="fill-accent/7" />
            )}
            {gaps.map(gap => (
              <g key={gap.x} transform={`translate(${gap.x})`}>
                <rect y="27" width={gap.width} height={height - 1} className="fill-surface-0" />
                <path d={`M0 27V${bottom}M${gap.width} 27V${bottom}`} strokeDasharray="3 3" className="stroke-ink-6" />
                <text x={gap.width / 2} y="92" textAnchor="middle">{formatDuration(gap.ms)}</text>
                <text x={gap.width / 2} y="106" textAnchor="middle">gap</text>
              </g>
            ))}
            {bars.map(bar => {
              const top = y(fraction(bar))
              return (
                <rect key={bar.id} x={bar.x - bar.width / 2} y={top} width={bar.width}
                  height={bottom - top} rx={Math.min(bar.width / 2, 2)} {...appearance(bar, bar === hit)} />
              )
            })}
            {[a, b].map(bar => bar && (
              <circle key={bar.id} cx={bar.x} cy={y(fraction(bar)) - 6} r="3" strokeWidth="1.25"
                className={`stroke-ink-1 ${bar === a ? 'fill-surface-1' : 'fill-ink-1'}`} />
            ))}
            {marker !== undefined && (
              <g transform={`translate(${marker})`}>
                <line y1="13" y2={bottom + 1} strokeDasharray="3 3" className="stroke-accent-high" />
                <circle cy="13" r="3" className="fill-accent" />
              </g>
            )}
            <text x={marker === undefined ? width : marker + (fromLeft ? 8 : -8)}
              y="17" textAnchor={fromLeft ? 'start' : 'end'} className="fill-accent-high text-xs font-semibold">
              {markerText}
            </text>
          </g>
        </svg>
      ) : (
        <p className="grid h-full place-items-center text-center text-sm text-ink-4">{empty}</p>
      )}
      {hit && (
        <ChartTooltip
          x={left + hit.x}
          bottom={185 - y(fraction(hit)) + 7}
          id={hit.id}
          time={timeFormat.format(hit.time)}
          widthRem={tooltipWidth}
          {...tooltip(hit)}
        />
      )}
    </div>
  )
}

export function ChartLegend({ children, lastWrite }: { children: ReactNode; lastWrite?: ReactNode }) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-3 sm:gap-x-4 sm:text-xs">
      {children}
      {lastWrite && (
        <span className="ml-auto inline-flex items-center gap-1.5 text-ink-4">
          <svg className="hidden sm:block" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <circle cx="12" cy="12" r="9" /><path d="M12 6v6l4 2" />
          </svg>
          Last write {lastWrite}
        </span>
      )}
    </div>
  )
}
