import type { ManifestIdDto } from '../api/types'

export type TimeRange = 5 | 15 | 'All'
export interface ManifestTime {
  id: number
  time: number
}

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

// Object modification times needn't follow version order. The arrows use the
// original ID listing, while the time axis and pointer use chronological order.
export function manifestTimes(ids: ManifestIdDto[]): ManifestTime[] {
  return ids
    .map(({ id, last_modified }) => ({ id, time: Date.parse(last_modified) }))
    .filter(({ time }) => Number.isFinite(time))
    .sort((a, b) => a.time - b.time || a.id - b.id)
}

export function timelineWindow(
  points: ManifestTime[],
  range: TimeRange,
  selected?: number,
  pinnedEnd?: number,
) {
  const earliest = points[0]?.time ?? 0
  const latest = points.at(-1)?.time ?? 0
  if (range === 'All') {
    // Some stores timestamp a whole batch at the same instant.
    return { start: earliest === latest ? latest - MINUTE : earliest, end: latest }
  }
  const duration = range * MINUTE
  let end = pinnedEnd ?? latest
  // Keep the scale stationary while stepping through history. Recenter only
  // when the selected version falls outside it (including a direct URL).
  if (selected !== undefined && (selected < end - duration || selected > end)) {
    end = Math.min(latest, Math.max(earliest + duration, selected + duration / 2))
  }
  return { start: end - duration, end }
}

const intervals = [
  100, 200, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000,
  ...[1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720].map((n) => n * MINUTE),
  ...[1, 2, 7, 14, 30, 90, 180, 365].map((n) => n * DAY),
]

export function clockText(format: Intl.DateTimeFormat, time: number, showPeriod: boolean) {
  return format.formatToParts(time)
    .filter((part) => part.type !== 'dayPeriod' || showPeriod)
    .map((part) => part.value).join('').trim()
}

export function clockLabels(start: number, end: number, width: number, spacing = 74) {
  const desired = (end - start) / Math.max(1, Math.floor(width / spacing))
  const step = intervals.find((n) => n >= desired) ?? Math.ceil(desired / DAY) * DAY
  const options: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' }
  if (step < MINUTE) options.second = '2-digit'
  if (step < 1000) options.fractionalSecondDigits = 3
  if (end - start >= DAY) {
    options.month = 'short'
    options.day = 'numeric'
    delete options.minute
    if (step >= DAY) delete options.hour
  }
  const format = new Intl.DateTimeFormat(undefined, options)
  const offset = new Date(start).getTimezoneOffset() * MINUTE
  const first = Math.ceil((start - offset) / step) * step + offset
  const labels = []
  let right = -Infinity
  for (let t = first; t <= end; t += step) {
    const x = Math.round(width * (t - start) / (end - start))
    const text = clockText(format, t, end - start >= 12 * 60 * MINUTE)
    const half = text.length * 3.25
    if (x - half < Math.max(0, right) || x + half > width) continue
    labels.push({ x, text })
    right = x + half + 8
  }
  return labels
}

interface Tick {
  x: number
  first: number
  count: number
}

/** Keep the number of SVG marks bounded by the rail width. Hit testing still
 * uses the exact time of every visible manifest, including clustered ones. */
export function layoutTimeline(points: ManifestTime[], start: number, end: number, width: number) {
  const position = (time: number) => width * (time - start) / (end - start)
  const ticks: Tick[] = []
  const gaps = []
  let previous: ManifestTime | undefined
  for (const [i, point] of points.entries()) {
    if (point.time < start) continue
    if (point.time > end) break
    const x = position(point.time)
    if (previous && point.time - previous.time > 2 * MINUTE && x - position(previous.time) > 150) {
      gaps.push({ x: (x + position(previous.time)) / 2, ms: point.time - previous.time })
    }
    previous = point
    const tick = ticks.at(-1)
    if (tick && x - position(points[tick.first].time) < 4) {
      tick.count++
      tick.x += (x - tick.x) / tick.count
    } else {
      ticks.push({ x, first: i, count: 1 })
    }
  }

  function nearest(x: number) {
    const last = ticks.at(-1)
    if (!last) return
    let lo = ticks[0].first
    let hi = last.first + last.count - 1
    // Midpoints between actual times make gaps snap to the closest endpoint.
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (x < (position(points[mid].time) + position(points[mid + 1].time)) / 2) hi = mid
      else lo = mid + 1
    }
    const tick = ticks.find((t) => lo < t.first + t.count)!
    return { point: points[lo], index: lo - tick.first, count: tick.count }
  }

  return { position, ticks, gaps, labels: clockLabels(start, end, width), nearest }
}
