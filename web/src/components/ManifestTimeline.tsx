import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { Link } from 'react-router-dom'
import type { ManifestIdDto } from '../api/types'
import { useDbPath } from '../lib/dbroute'
import { ESCAPE_SOFT, useEscape } from '../lib/escape'
import { formatDuration } from '../lib/format'
import {
  layoutTimeline, manifestTimes, timelineWindow, type ManifestTime, type TimeRange,
} from '../lib/timeline'

const dateTime: Intl.DateTimeFormatOptions = {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
}
const stamp = new Intl.DateTimeFormat(undefined, dateTime)
const preciseStamp = new Intl.DateTimeFormat(undefined, { ...dateTime, fractionalSecondDigits: 3 })
const preciseTime = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
})
const ranges: TimeRange[] = [5, 15, 'All']

export function ManifestTimeline({
  ids,
  current,
  requested,
  onChange,
}: {
  ids: ManifestIdDto[]
  current: number
  requested?: number
  onChange: (id?: number) => void
}) {
  const dbPath = useDbPath()
  const [range, setRange] = useState<TimeRange>(15)
  const [pinnedEnd, setPinnedEnd] = useState<number>()
  const live = requested === undefined
  const points = useMemo(() => manifestTimes(ids), [ids])
  // The summary and listing refresh independently. Always mark the tree
  // actually on screen, even while a newer version is loading.
  const index = points.findIndex((p) => p.id === current)
  const time = points[index]?.time
  const sameSecond = time !== undefined && [points[index - 1], points[index + 1]].some(
    (p) => p && Math.floor(p.time / 1000) === Math.floor(time / 1000),
  )
  const { start, end } = timelineWindow(points, range, time, live ? undefined : pinnedEnd)

  // Arrow keys step over gaps in version IDs, including a cached selection
  // that is no longer in the retained listing.
  const cursor = requested ?? current
  const i = ids.findIndex((m) => m.id >= cursor)
  const previous = ids[(i < 0 ? ids.length : i) - 1]?.id
  const next = i < 0 ? undefined : ids[ids[i].id === cursor ? i + 1 : i]?.id
  const first = ids[0]?.id
  const last = ids.at(-1)?.id
  function select(id: number | undefined) {
    if (id === undefined) return
    if (id === last && id >= current) {
      if (!live || id !== current) onChange()
    } else if (id !== requested) {
      setPinnedEnd(end)
      onChange(id)
    }
  }

  return (
    <div className="px-4 py-3 tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              className="group inline-flex items-center gap-2 text-[15px] font-semibold hover:text-accent-high"
              to={dbPath(`/manifests/${current}`)}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="text-ink-4" aria-hidden="true">
                <path d="M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2" />
              </svg>
              <span>Manifest <span className="font-mono text-sm text-accent-high group-hover:underline">#{current}</span></span>
            </Link>
            {live ? (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                <span className="size-1.5 rounded-full bg-emerald-600" />Live
              </span>
            ) : (
              <button onClick={() => onChange()} className="cursor-pointer rounded-full bg-accent-low px-2 py-0.5 text-[11px] font-semibold text-accent-high hover:underline">
                Go live
              </button>
            )}
          </div>
          {ids.length > 0 && (
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-ink-4">
              {time !== undefined ? (
                <time dateTime={new Date(time).toISOString()}>
                  {(sameSecond ? preciseStamp : stamp).format(time)}
                </time>
              ) : <span>Time unavailable</span>}
              <span aria-hidden="true">·</span>
              <span>{ids.length.toLocaleString()} retained</span>
            </div>
          )}
        </div>
        {points.length > 1 && (
          <div className="flex items-center justify-between gap-4 max-sm:w-full">
            <div role="group" aria-label="Visible time span" className="flex gap-px rounded-lg bg-surface-2 p-[3px]">
              {ranges.map((value) => (
                <button
                  key={value}
                  aria-pressed={range === value}
                  onClick={() => { setRange(value); setPinnedEnd(undefined) }}
                  className="h-7 min-w-10 cursor-pointer rounded-md px-2.5 text-xs font-medium text-ink-4 hover:text-ink-1 aria-pressed:bg-surface-1 aria-pressed:font-semibold aria-pressed:text-ink-1 aria-pressed:shadow-sm"
                >
                  {value === 'All' ? value : `${value}m`}
                </button>
              ))}
            </div>
            <div className="flex divide-x divide-ink-7 overflow-hidden rounded-lg border border-ink-7">
              {([previous, next] as const).map((id, direction) => (
                <button
                  key={direction}
                  className="grid h-8 w-9 cursor-pointer place-items-center text-ink-2 enabled:hover:bg-surface-2 focus-visible:-outline-offset-2 disabled:cursor-default disabled:opacity-35"
                  aria-label={direction === 0 ? 'Previous manifest' : 'Next manifest'}
                  disabled={id === undefined}
                  onClick={() => select(id)}
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d={direction === 0 ? 'M10 3 5 8l5 5' : 'm6 3 5 5-5 5'} />
                  </svg>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      {points.length > 1 && last !== undefined && (
        <TimeRail
          points={points}
          start={start}
          end={end}
          time={time}
          current={current}
          first={first}
          last={last}
          previous={previous}
          next={next}
          onSelect={select}
        />
      )}
    </div>
  )
}

const inset = 8

function TimeRail({
  points, start, end, time, current, first, last, previous, next, onSelect,
}: {
  points: ManifestTime[]
  start: number
  end: number
  time?: number
  current: number
  first: number
  last: number
  previous?: number
  next?: number
  onSelect: (id?: number) => void
}) {
  const rail = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [pointer, setPointer] = useState<number>()
  useLayoutEffect(() => {
    const el = rail.current!
    const measure = () => setWidth(Math.max(1, el.clientWidth - 2 * inset))
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [])
  const layout = useMemo(
    () => layoutTimeline(points, start, end, width),
    [points, start, end, width],
  )
  // A live poll between press and release must not change the target.
  const [drag, setDrag] = useState<typeof layout>()
  const { position, ticks, gaps, labels, nearest } = drag ?? layout
  const selected = time !== undefined ? position(time) : undefined
  const hit = pointer !== undefined ? nearest(pointer) : undefined
  const x = (e: PointerEvent<HTMLDivElement>) => e.clientX - e.currentTarget.getBoundingClientRect().left - inset
  function dismiss() {
    setPointer(undefined)
    setDrag(undefined)
  }
  useEscape(!!hit || !!drag, dismiss, ESCAPE_SOFT)

  return (
    <div
      ref={rail}
      role="slider"
      tabIndex={0}
      aria-label="Manifest version"
      aria-valuemin={Math.min(first, current)}
      aria-valuemax={Math.max(last, current)}
      aria-valuenow={current}
      aria-valuetext={`Manifest #${current}${time !== undefined ? ' at ' + preciseStamp.format(time) : ''}`}
      className="relative mt-2 h-[79px] cursor-crosshair touch-pan-y rounded select-none focus-visible:outline-2 focus-visible:outline-accent"
      onKeyDown={(e) => {
        const keys: Record<string, number | undefined> = {
          ArrowLeft: previous, ArrowDown: previous, ArrowRight: next, ArrowUp: next, Home: first, End: last,
        }
        if (!Object.hasOwn(keys, e.key)) return
        e.preventDefault()
        dismiss()
        onSelect(keys[e.key])
      }}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        setDrag(layout)
        setPointer(x(e))
      }}
      onPointerMove={(e) => {
        if (e.isPrimary && (!e.buttons || drag)) setPointer(x(e))
      }}
      onPointerUp={(e) => {
        if (!drag || !e.currentTarget.hasPointerCapture(e.pointerId)) return
        dismiss()
        onSelect(nearest(x(e))?.point.id)
      }}
      onPointerLeave={() => { if (!drag) setPointer(undefined) }}
      onLostPointerCapture={dismiss}
      onPointerCancel={dismiss}
    >
      <svg className="pointer-events-none size-full overflow-visible" aria-hidden="true">
        <g transform={`translate(${inset})`}>
          <line x1="0" x2={width} y1="50.5" y2="50.5" className="stroke-ink-7" />
          {labels.map(({ x, text }) => (
            <g key={x} transform={`translate(${x})`}>
              <line y1="49" y2="56" className="stroke-ink-6" />
              <text y="71" textAnchor="middle" className="fill-ink-4 text-[11px]">{text}</text>
            </g>
          ))}
          {ticks.map(({ x, first, count }) => {
            const height = [0, 14, 21, 28, 33, 36][Math.min(5, count)]
            return (
              <rect
                key={first} x={x - 1.15} y={49 - height} width="2.3" height={height} rx="1.15"
                className="fill-ink-4" opacity={Math.min(1, 0.6 + (count - 1) * 0.13)}
              />
            )
          })}
          {gaps.map(({ x, ms }) => (
            <text key={x} x={x} y="37" textAnchor="middle" className="fill-ink-4 text-[11px]">
              {gapLabel(ms)} gap
            </text>
          ))}
          {selected !== undefined && selected >= 0 && selected <= width && (
            <g transform={`translate(${selected})`}>
              <line y1="8" y2="52" strokeWidth="5" className="stroke-surface-1" />
              <line y1="8" y2="52" strokeWidth="2.5" className="stroke-accent" />
              <circle cy="8" r="7.25" className="fill-accent/20" />
              <circle cy="8" r="4.8" strokeWidth="1.4" className="fill-accent stroke-surface-1" />
            </g>
          )}
          {hit && hit.point.id !== current && (
            <g transform={`translate(${position(hit.point.time)})`}>
              <line y1="8" y2="52" strokeWidth="1.5" className="stroke-ink-1" />
              <circle cy="8" r="3" className="fill-ink-1" />
            </g>
          )}
        </g>
      </svg>
      {hit && (
        <TimeTip x={position(hit.point.time) + inset} width={width + 2 * inset}>
          <strong className="font-mono">#{hit.point.id}</strong>
          <span>{(end - start >= 86_400_000 ? preciseStamp : preciseTime).format(hit.point.time)}</span>
          {hit.count > 1 && <span className="text-ink-6">· {hit.index + 1} of {hit.count} here</span>}
        </TimeTip>
      )}
    </div>
  )
}

function gapLabel(ms: number) {
  if (ms >= 3_600_000) return formatDuration(ms)
  const seconds = Math.round(ms / 1000)
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

function TimeTip({ x, width, children }: { x: number; width: number; children: React.ReactNode }) {
  const tip = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = tip.current!
    const left = Math.max(0, Math.min(width - el.offsetWidth, x - el.offsetWidth / 2))
    el.style.left = left + 'px'
    el.style.setProperty('--tip-x', x - left + 'px')
  })
  return (
    <div
      ref={tip}
      role="tooltip"
      className="pointer-events-none absolute bottom-[calc(100%-2px)] z-10 flex w-max max-w-full flex-wrap items-center gap-x-2 rounded-md bg-ink-1 px-2.5 py-1.5 text-[11px] text-white shadow-md"
    >
      {children}
      <span className="absolute -bottom-1 left-(--tip-x) size-2 -translate-x-1/2 rotate-45 bg-ink-1" />
    </div>
  )
}
