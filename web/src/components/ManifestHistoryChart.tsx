import { useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { ESCAPE_SOFT, useEscape } from '../lib/escape'
import { historyLayout, metrics, type ChangeKind, type HistoryRow, type Metric } from '../lib/manifestHistory'
import { ChartTooltip } from './ChartTooltip'

export const changes = {
  flush: {
    label: 'Flush', plural: 'Flushes', color: 'text-teal-700',
    icon: 'M12 3v12m-5-5 5 5 5-5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3',
  },
  compaction: {
    label: 'Compaction', plural: 'Compactions', color: 'text-accent',
    icon: 'M4 4h3c5 0 4 8 9 8h4m-4-4 4 4-4 4M4 20h3c3 0 4-3 5-5',
  },
  checkpoint: {
    label: 'Checkpoint', plural: 'Checkpoints', color: 'text-violet-600',
    icon: 'M6 5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16l-6-4-6 4Z',
  },
  other: {
    label: 'Other', plural: 'Other', color: 'text-ink-4',
    icon: 'M5 6h14M5 12h14M5 18h9',
  },
}

const clock = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
})
const height = 194
const bottom = 140
const y = (fraction: number) => bottom - fraction * 116

export function ManifestHistoryChart({
  rows, metric, from, to, filter, focus, onFocus, onSelect,
}: {
  rows: HistoryRow[]
  metric: Metric
  from?: number
  to?: number
  filter?: ChangeKind
  focus?: number
  onFocus: (id?: number) => void
  onSelect: (row: HistoryRow) => void
}) {
  const plot = useRef<HTMLDivElement>(null)
  const gradient = useId()
  const [width, setWidth] = useState(1)
  useLayoutEffect(() => {
    const node = plot.current!
    const measure = () => setWidth(node.clientWidth)
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    measure()
    return () => observer.disconnect()
  }, [])
  const { points, labels, ticks, left, right, slot, nearest, unit } = useMemo(
    () => historyLayout(rows.map(r => r.version), metric, width), [rows, metric, width],
  )
  const first = points.at(-1)!
  const path = `M${left} ${y(first.fraction)}` + points.slice().reverse()
    .map(p => `H${p.x - slot / 2}V${y(p.fraction)}`).join('') + `H${right}`
  const start = points.find(p => p.version.id === from)
  const end = points.find(p => p.version.id === to)
  // The extra baseline for the oldest visible row sits just off the left edge.
  const rangeLeft = start ? start.x - slot / 2 : left
  const index = points.findIndex(p => p.version.id === focus)
  const hit = points[index]
  const cursor = hit ?? end ?? points[0]
  const mark = Math.min(9, slot * 0.66)
  const value = (p: typeof cursor) => `${p.value} ${unit || metrics[metric]}`
  const atPointer = (e: PointerEvent<HTMLDivElement>) =>
    nearest(e.clientX - e.currentTarget.getBoundingClientRect().left)
  // A live poll between press and release must not change the opened manifest.
  const pressed = useRef<() => void>()
  function dismiss() {
    pressed.current = undefined
    onFocus()
  }
  useEscape(!!hit, dismiss, ESCAPE_SOFT)

  return (
    <div
      ref={plot}
      className="relative mt-3 h-[194px] cursor-crosshair touch-pan-y rounded select-none focus-visible:outline-2 focus-visible:outline-accent"
      role="slider"
      tabIndex={0}
      aria-label="Manifest version. Use arrow keys to inspect and Enter to open details."
      aria-valuemin={first.version.id}
      aria-valuemax={points[0].version.id}
      aria-valuenow={cursor.version.id}
      aria-valuetext={`Manifest #${cursor.version.id}, ${value(cursor)}, ${rows[points.indexOf(cursor)].title}`}
      onFocus={e => { if (e.currentTarget.matches(':focus-visible')) onFocus(cursor.version.id) }}
      onBlur={dismiss}
      onKeyDown={e => {
        const i = points.indexOf(cursor)
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect(rows[i])
          return
        }
        const keys: Record<string, number> = {
          Home: points.length - 1, End: 0, ArrowLeft: i + 1, ArrowDown: i + 1,
          ArrowRight: i - 1, ArrowUp: i - 1,
        }
        if (!Object.hasOwn(keys, e.key)) return
        e.preventDefault()
        const id = points[Math.min(points.length - 1, Math.max(0, keys[e.key]))].version.id
        onFocus(id)
      }}
      onPointerMove={e => {
        if (e.isPrimary && !e.buttons && e.pointerType !== 'touch') onFocus(atPointer(e).version.id)
      }}
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0) return
        const point = atPointer(e)
        const row = rows[points.indexOf(point)]
        pressed.current = () => onSelect(row)
        onFocus(point.version.id)
      }}
      onClick={() => {
        pressed.current?.()
        dismiss()
      }}
      onPointerLeave={e => { if (e.pointerType !== 'touch') dismiss() }}
      onPointerCancel={dismiss}
    >
      <svg className="pointer-events-none size-full overflow-visible fill-ink-4 text-[11px]" aria-hidden="true">
        <defs>
          <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
            <stop stopColor="var(--color-ink-5)" stopOpacity=".22" />
            <stop offset="1" stopColor="var(--color-ink-5)" stopOpacity=".035" />
          </linearGradient>
        </defs>
        {unit && <text x={left - 7} y="11" textAnchor="end">{unit}</text>}
        {ticks.map(t => (
          <g key={t.label} transform={`translate(0 ${y(t.fraction)})`}>
            <line x1={left} x2={right} className="stroke-ink-7/70" />
            <text x={left - 7} y="4" textAnchor="end">{t.label}</text>
          </g>
        ))}
        {end && end.x - rangeLeft > slot * 1.6 && (
          <rect x={rangeLeft} width={end.x - rangeLeft + slot / 2} y={y(1)} height={bottom - y(1)} className="fill-accent/7" />
        )}
        <path d={`${path}V${bottom}H${left}Z`} fill={`url(#${gradient})`} />
        <path d={path} className="fill-none stroke-ink-4" strokeWidth="2" strokeLinejoin="round" />
        {points.map(({ x, version, fraction }, i) => (
          <g key={version.id}>
            {(version.id === from || version.id === to) && (
              <>
                <line x1={x} x2={x} y1={y(fraction)} y2={bottom} strokeDasharray="3 3" className="stroke-accent/70" />
                <circle
                  cx={x} cy={y(fraction)} r={Math.min(slot * 0.37, 3.8)} strokeWidth="1.75"
                  className={`stroke-accent-high ${version.id === from ? 'fill-surface-1' : 'fill-accent'}`}
                />
              </>
            )}
            <rect
              x={x - mark / 2} y={bottom + 10} width={mark} height="6" rx={Math.min(1.5, mark / 3)}
              className={`fill-current ${changes[rows[i].kind].color}`}
              opacity={filter && filter !== rows[i].kind ? 0.13 : 0.8}
            />
          </g>
        ))}
        {labels.map(p => (
          <text
            key={p.version.id}
            x={p === first ? left : p === points[0] ? right : p.x}
            textAnchor={p === first ? 'start' : p === points[0] ? 'end' : 'middle'}
            y={bottom + 37}
            className={p === end ? 'fill-accent-high font-semibold' : ''}
          >#{p.version.id}</text>
        ))}
        {hit && (
          <>
            <line x1={hit.x} x2={hit.x} y1={y(hit.fraction)} y2={bottom + 18} className="stroke-ink-1/60" />
            <circle cx={hit.x} cy={y(hit.fraction)} r="4.5" className="fill-ink-1 stroke-surface-1" strokeWidth="1.5" />
          </>
        )}
      </svg>
      {hit && (
        <ChartTooltip
          widthRem={13}
          x={hit.x}
          bottom={height - y(hit.fraction) + 9}
          id={hit.version.id}
          value={value(hit)}
          time={hit.version.last_modified ? clock.format(Date.parse(hit.version.last_modified)) : '—'}
          label={changes[rows[index].kind].label}
        />
      )}
    </div>
  )
}
