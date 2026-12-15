import type { WalSstDto } from '../api/types'
import { clockLabels, clockText } from './timeline.ts'

export type WalRange = number | 'All'
const shortTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

interface Gap {
  x: number
  width: number
  ms: number
}

// A few checkpoint files can be hours away from the continuous part of
// the WAL. Give long gaps a marked break instead of rendering the entire
// recent workload in the last few pixels. Keep clock time within each run.
function timeAxis(times: number[], end: number, range: WalRange, width: number) {
  const all = range === 'All'
  const slot = Math.min(32, all ? Math.max(4, width / Math.max(1, times.length)) : width / range)
  const start = all ? times[0] ?? end : end - range * 1000
  const last = all ? times.at(-1) ?? end : end
  const gaps: Gap[] = []
  const labels: { x: number; text: string }[] = []
  const positions: number[] = []
  const breaks = all ? times
    .map((time, i) => ({ i, ms: time - times[i - 1] }))
    .filter(({ ms }) => ms > 120_000 && ms > (last - start) * 0.05)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, Math.max(1, Math.floor(width / 100)))
    .sort((a, b) => a.i - b.i) : []
  const duration = last - start - breaks.reduce((n, gap) => n + gap.ms, 0)
  const gapWidth = Math.min(80, width * 0.36 / Math.max(1, breaks.length))
  const available = width - breaks.length * gapWidth
  const minimum = Math.min(32, available / (breaks.length + 1))
  const free = available - (breaks.length + 1) * minimum
  let left = 0
  let first = 0
  for (const { i, ms } of [...breaks, { i: times.length, ms: 0 }]) {
    const from = first ? times[first] : start
    const to = ms ? times[i - 1] : last
    const run = minimum + (duration ? free * (to - from) / duration : free / (breaks.length + 1))
    const span = Math.max(0, run - slot)
    const origin = left + (run - span) / 2
    const ticks = to > from ? clockLabels(from, to, span, 60) : []
    if (all && !ticks.length && run >= 30) {
      labels.push({ x: left + run / 2, text: clockText(shortTime, from, false) })
    } else {
      for (const { x, text } of ticks) labels.push({ x: origin + x, text })
    }
    for (let j = first; j < i; j++) {
      positions.push(origin + span * (to === from ? 0.5 : (times[j] - from) / (to - from)))
    }
    if (ms) gaps.push({ x: left + run, width: gapWidth, ms })
    left += run + gapWidth
    first = i
  }
  return { slot, labels, gaps, positions }
}

interface WalBar {
  file: WalSstDto
  time: number
  pending: boolean
  x: number
  width: number
}

// Keep a reader on the same files across live polls. An unanchored list
// follows new writes. GC can remove the anchor or even the whole page.
export function walPageStart(entries: WalSstDto[], anchor: number | undefined, pageSize: number) {
  if (anchor === undefined) return 0
  const index = entries.findIndex((file) => file.id <= anchor)
  return index < 0 ? Math.max(0, entries.length - pageSize) : index
}

export function walLayout(
  entries: WalSstDto[], replayAfter: number, end: number, range: WalRange, width: number,
) {
  const points = entries
    .map((file) => ({ file, time: Date.parse(file.last_modified) }))
    .filter(({ time }) => Number.isFinite(time) &&
      (range === 'All' || (time > end - range * 1000 && time <= end)))
    .sort((a, b) => a.time - b.time || a.file.id - b.file.id)

  const { slot, labels, gaps, positions } = timeAxis(points.map(p => p.time), end, range, width)
  const bars: WalBar[] = []
  // Some object stores only resolve timestamps to the second. Share a
  // slot between ties so each file is still selectable in ID order.
  for (let i = 0; i < points.length;) {
    const time = points[i].time
    let j = i + 1
    while (points[j]?.time === time) j++
    const x = positions[i]
    const space = Math.min(
      slot,
      i ? x - positions[i - 1] : slot,
      j < points.length ? positions[j] - x : slot,
    )
    const step = space / (j - i)
    for (let k = i; k < j; k++) {
      const point = points[k]
      bars.push({
        ...point, pending: point.file.id > replayAfter,
        x: x - space / 2 + (k - i + 0.5) * step,
        width: Math.max(0.8, step * 0.72),
      })
    }
    i = j
  }

  // There is no single dividing time if uploads finished out of order.
  // In that case the bar colors and ID-sorted table still show the split.
  const split = bars.findIndex((b) => b.pending)
  let marker: number | undefined
  if (split > 0 && bars.slice(split).every((b) => b.pending)) {
    const previous = Math.max(bars[split - 1].x, bars[split].x - slot)
    marker = (previous + bars[split].x) / 2
  } else if (split === -1 && bars.at(-1)?.file.id === replayAfter) {
    const last = bars[bars.length - 1]
    marker = last.x + last.width / 2
  }

  // Binary steps keep labels simple across B, KiB, MiB and GiB files.
  const max = bars.reduce((n, b) => Math.max(n, b.file.size_bytes), 1)
  const step = Math.max(1, 2 ** Math.round(Math.log2(max / 3)))
  const top = Math.max(step * 3.5, max * 1.08)
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  // A large seed file can otherwise hide every subsequent write.
  const log = range === 'All' && step >= 64 && bars.filter(b => b.file.size_bytes < max / 10).length > bars.length / 2
  const unit = Math.min(units.length - 1, Math.floor(Math.log2(log ? step / 16 : max) / 10))
  const fraction = (bytes: number) => log ? Math.log1p(bytes / step * 64) / Math.log1p(top / step * 64) : bytes / top
  const levels = log
    ? [0, step / 64, step / 16, step / 4, step, step * 4].filter(n => n <= top)
    : Array.from({ length: Math.floor(top / step) + 1 }, (_, i) => i * step)
  const ticks = levels.map(bytes => ({ value: bytes / 1024 ** unit, fraction: fraction(bytes) }))

  function nearest(x: number) {
    if (gaps.some(g => x > g.x && x < g.x + g.width)) return
    let lo = 0
    let hi = bars.length - 1
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (x < (bars[mid].x + bars[mid + 1].x) / 2) hi = mid
      else lo = mid + 1
    }
    const hit = bars[lo]
    return hit && Math.abs(hit.x - x) <= Math.max(12, slot / 2) ? hit.file.id : undefined
  }

  return { bars, ticks, unit: units[unit], top, fraction, log, marker, labels, gaps, nearest }
}

export function walAge(iso: string, now: number) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) {
    const remainder = seconds % 60
    return `${Math.floor(seconds / 60)}m${remainder ? ' ' + remainder + 's' : ''} ago`
  }
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}
